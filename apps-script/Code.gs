/**
 * 마음의 소리함 — Google Apps Script 백엔드 (V8 런타임)
 *
 * 배포: 배포 → 새 배포 → 유형 "웹 앱", 실행 사용자 "나", 액세스 권한 "모든 사용자"
 * 업데이트: 배포 관리 → (연필) 편집 → 버전 "새 버전" → 배포   ← URL이 유지된다. "새 배포"를 또 누르면 URL이 바뀜!
 *
 * API: POST 본문 {"fn": "...", "arg": {...}}
 *      응답 {"ok": true, "data": ...} | {"ok": false, "error": "CODE", "message": "..."}
 *
 *   공개  : submit(사연 제출), myStatus(내 사연 읽힘 여부), info
 *   진행자: list, setStatus, remove, tts   ← arg.key 가 HOST_KEY 와 같아야 함
 *
 * 데이터: 스프레드시트의 "messages" 탭, 첫 행 헤더 id | text | status | createdAt | readAt
 *         모든 셀은 '@'(일반 텍스트) 서식으로 고정해서 날짜/숫자/수식 자동 변환을 막는다.
 *
 * 함수명이 _ 로 끝나면 google.script.run 으로 호출할 수 없는 비공개 함수다(GAS 규칙).
 * 이 파일은 tools/build-gas.js 가 index.html 을 INDEX_HTML 상수로 넣어서 만든다.
 */

// ============================================================================
// 1. 설정 — 여기 세 개만 채우면 된다
// ============================================================================
var SPREADSHEET_ID = '';   // 시트 주소 https://docs.google.com/spreadsheets/d/<이 부분>/edit
var HOST_KEY = '';         // 진행자 비밀 키(16자 이상). setup() 실행하면 로그에 추천값이 찍힌다.
var APP_URL = '';          // GitHub Pages 주소, 예) https://아이디.github.io/maum-sori/

var LIMITS = {
  MAX_BODY: 20000,         // 요청 본문 최대 길이(문자)
  MAX_TEXT: 300,           // 사연 최대 글자 수
  MAX_LINES: 20,           // 사연 최대 줄 수
  MAX_MESSAGES: 1000,      // 시트에 저장할 최대 사연 수
  MAX_STATUS_IDS: 50,      // myStatus 한 번에 조회할 최대 ID 수
  RATE_WINDOW_SEC: 600,    // 레이트리밋 창(10분)
  RATE_PER_CLIENT: 10,     // 기기당 10분에 10건
  RATE_GLOBAL: 300,        // 전체 10분에 300건(clientId 위조 대비)
  LOCK_MS: 10000,          // 쓰기 잠금 대기
  TTS_CHUNK: 180,          // 구글 번역 TTS는 요청당 약 200자 제한 → 180자로 분할
  TTS_MAX_CHUNKS: 4,
  TTS_CACHE_SEC: 21600     // TTS 결과 캐시 6시간
};

var SHEET_NAME = 'messages';
var HEADERS = ['id', 'text', 'status', 'createdAt', 'readAt'];
var COL = { id: 1, text: 2, status: 3, createdAt: 4, readAt: 5 };

var ID_RE = /^[a-z0-9]{8,40}$/;
var FORMULA_RE = /^[=+\-@]/;                                  // 수식 주입 차단
var CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
var LETTER_RE = /[\p{L}\p{N}]/u;                              // TTS로 읽을 글자가 있는지

// ============================================================================
// 2. 진입점
// ============================================================================

/** GET: 같은 화면을 HtmlService로 제공(이때 프런트는 google.script.run 사용) */
function doGet(e) {
  return HtmlService.createHtmlOutput(INDEX_HTML)
    .setTitle('마음의 소리함')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

/** POST: JSON API. 어떤 예외가 나도 항상 JSON 봉투로 응답한다. */
function doPost(e) {
  var out;
  try {
    var raw = e && e.postData && e.postData.contents;
    if (typeof raw !== 'string' || !raw) throw err_('EMPTY_BODY', '요청 본문이 비어 있어요');
    if (raw.length > LIMITS.MAX_BODY) throw err_('BODY_TOO_LARGE', '요청이 너무 커요');
    var req;
    try { req = JSON.parse(raw); } catch (x) { throw err_('BAD_JSON', 'JSON 형식이 아니에요'); }
    if (!req || typeof req !== 'object' || Array.isArray(req)) throw err_('BAD_JSON', '요청 형식이 아니에요');
    out = route_(req.fn, req.arg);
  } catch (x) {
    out = fail_(x);
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** google.script.run.api(fn, arg) 용. doPost와 같은 봉투를 객체로 돌려준다. */
function api(fn, arg) {
  try {
    var size = JSON.stringify(arg === undefined ? {} : arg).length;
    if (size > LIMITS.MAX_BODY) throw err_('BODY_TOO_LARGE', '요청이 너무 커요');
    return route_(fn, arg);
  } catch (x) {
    return fail_(x);
  }
}

/**
 * 최초 1회 에디터에서 직접 실행: 권한 승인 + 시트 탭 생성 + 설정 점검.
 * 실행 로그(보기 → 로그)에서 결과를 확인한다.
 */
function setup() {
  if (!SPREADSHEET_ID) { Logger.log('✗ SPREADSHEET_ID를 먼저 채우세요.'); return; }
  var sh = openSheet_(true);
  sh.getRange(1, 1, sh.getMaxRows(), HEADERS.length).setNumberFormat('@');
  Logger.log('✓ 시트 준비 완료: ' + sh.getName() + ' (사연 ' + Math.max(0, sh.getLastRow() - 1) + '건)');
  if (!HOST_KEY || HOST_KEY.length < 16) {
    Logger.log('✗ HOST_KEY가 비었거나 짧아요. 추천값: ' + (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  } else {
    Logger.log('✓ HOST_KEY 설정됨');
  }
  Logger.log(APP_URL ? '✓ APP_URL: ' + APP_URL : '△ APP_URL이 비었어요(GAS 화면에서 참가 링크 복사가 안 됨)');
  try {
    var code = UrlFetchApp.fetch(ttsUrl_('테스트', 0, 1), { muteHttpExceptions: true }).getResponseCode();
    Logger.log((code === 200 ? '✓' : '✗') + ' TTS 서버 응답 HTTP ' + code);
  } catch (x) {
    Logger.log('✗ TTS 서버 요청 실패: ' + x.message);
  }
}

// ============================================================================
// 3. 라우팅 / 에러 봉투
// ============================================================================
var ROUTES_ = {
  submit: submit_,
  myStatus: myStatus_,
  info: info_,
  list: list_,
  setStatus: setStatus_,
  remove: remove_,
  tts: tts_
};

function route_(fn, arg) {
  if (typeof fn !== 'string' || !Object.prototype.hasOwnProperty.call(ROUTES_, fn)) {
    throw err_('UNKNOWN_FN', '알 수 없는 기능이에요');
  }
  if (arg === undefined || arg === null) arg = {};
  if (typeof arg !== 'object' || Array.isArray(arg)) throw err_('BAD_ARG', 'arg는 객체여야 해요');
  return { ok: true, data: ROUTES_[fn](arg) };
}

function err_(code, message) {
  var e = new Error(message || code);
  e.appCode = code;
  return e;
}

/** 예상한 오류는 코드 그대로, 예상 못 한 오류는 내부 정보를 숨기고 SERVER_ERROR로 */
function fail_(x) {
  if (x && x.appCode) return { ok: false, error: x.appCode, message: x.message };
  console.error((x && x.stack) || x);
  return { ok: false, error: 'SERVER_ERROR', message: '서버 내부 오류' };
}

// ============================================================================
// 4. 검증 헬퍼 — 프런트 검증은 믿지 않고 서버에서 전부 다시 검사
// ============================================================================
function normalizeText_(v, max, allowFormula) {
  if (typeof v !== 'string') throw err_('TEXT_EMPTY', '내용이 비었어요');
  var t = v.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(CONTROL_RE, '')
    .trim().replace(/\n{3,}/g, '\n\n');
  if (!t) throw err_('TEXT_EMPTY', '내용이 비었어요');
  if (t.length > max) throw err_('TEXT_TOO_LONG', max + '자를 넘었어요');
  if (t.split('\n').length > LIMITS.MAX_LINES) throw err_('TOO_MANY_LINES', '줄이 너무 많아요');
  if (!allowFormula && FORMULA_RE.test(t)) throw err_('FORMULA_BLOCKED', '=,+,-,@ 로 시작할 수 없어요');
  return t;
}

function requireId_(v) {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw err_('BAD_ID', '잘못된 ID예요');
  return v;
}

/** 진행자 전용 기능 보호. 키 비교는 길이 노출 외에는 시간 차가 없도록 비교 */
function requireHost_(arg) {
  if (typeof HOST_KEY !== 'string' || HOST_KEY.length < 16) throw err_('HOST_KEY_NOT_SET', 'HOST_KEY 미설정');
  var k = arg.key;
  if (typeof k !== 'string' || k.length !== HOST_KEY.length) throw err_('FORBIDDEN', '진행자 키 불일치');
  var diff = 0;
  for (var i = 0; i < k.length; i++) diff |= k.charCodeAt(i) ^ HOST_KEY.charCodeAt(i);
  if (diff !== 0) throw err_('FORBIDDEN', '진행자 키 불일치');
}

// ============================================================================
// 5. 시트 접근
// ============================================================================
function openSheet_(create) {
  if (!SPREADSHEET_ID) throw err_('NOT_CONFIGURED', 'SPREADSHEET_ID가 비어 있어요');
  var ss;
  try {
    ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  } catch (x) {
    throw err_('SHEET_ACCESS', '스프레드시트를 열 수 없어요(ID/권한 확인)');
  }
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    if (!create) return null;
    sh = ss.insertSheet(SHEET_NAME);
  }
  if (sh.getLastRow() === 0) {
    // 빈 탭이면 헤더 작성
    sh.getRange(1, 1, 1, HEADERS.length).setNumberFormat('@').setValues([HEADERS]);
    sh.setFrozenRows(1);
    return sh;
  }
  var head = sh.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  for (var i = 0; i < HEADERS.length; i++) {
    if (String(head[i]).trim() !== HEADERS[i]) {
      throw err_('SHEET_SCHEMA', '헤더가 달라요: ' + HEADERS.join(', ') + ' 순서여야 해요');
    }
  }
  return sh;
}

function isDate_(v) { return Object.prototype.toString.call(v) === '[object Date]'; }

/** 셀 값을 문자열로. 누가 서식을 바꿔 Date 객체가 와도 처리 */
function cellText_(v) {
  if (v === null || v === undefined) return '';
  if (isDate_(v)) return isNaN(v.getTime()) ? '' : v.toISOString();
  return String(v);
}

/** 시각 셀 → ISO 문자열. Date 객체 / 시트 날짜 일련번호 / 문자열 모두 처리 */
function cellTime_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (isDate_(v)) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'number' && isFinite(v)) {
    // 시트 일련번호(1899-12-30 기준 일수) → 밀리초. 25569 = 1970-01-01
    return new Date(Math.round((v - 25569) * 86400000)).toISOString();
  }
  var s = String(v).trim();
  var d = new Date(s);
  return isNaN(d.getTime()) ? s : d.toISOString();
}

function readRows_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  var vals = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var id = cellText_(r[0]).trim();
    if (!id) continue;                    // 빈 행/수동 삭제 흔적 무시
    out.push({
      row: i + 2,
      id: id,
      text: cellText_(r[1]),
      status: cellText_(r[2]).trim() === 'read' ? 'read' : 'new',
      createdAt: cellTime_(r[3]),
      readAt: cellTime_(r[4])
    });
  }
  return out;
}

/** id로 행 번호 찾기(없으면 -1). id 열만 읽어서 빠르게 */
function findRow_(sh, id) {
  var last = sh.getLastRow();
  if (last < 2) return -1;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (cellText_(ids[i][0]).trim() === id) return i + 2;
  return -1;
}

/** 쓰기 직렬화. 잠금을 못 얻으면 BUSY(클라이언트가 재시도) */
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LIMITS.LOCK_MS)) throw err_('BUSY', '서버가 바빠요');
  try {
    return fn();
  } finally {
    try { lock.releaseLock(); } catch (x) { /* 이미 해제됨 */ }
  }
}

/** 기기당 + 전체 레이트리밋. 캐시 장애 시에는 막지 않는다(가용성 우선) */
function checkRate_(clientId) {
  var cache;
  try { cache = CacheService.getScriptCache(); } catch (x) { return; }
  var keys = ['rl:all'];
  var limits = [LIMITS.RATE_GLOBAL];
  if (clientId) { keys.push('rl:c:' + clientId); limits.push(LIMITS.RATE_PER_CLIENT); }
  var counts = [];
  for (var i = 0; i < keys.length; i++) {
    var v = null;
    try { v = cache.get(keys[i]); } catch (x) { v = null; }
    counts[i] = parseInt(v, 10) || 0;
    if (counts[i] >= limits[i]) throw err_('RATE_LIMIT', '잠시 후 다시 보내 주세요');
  }
  for (var j = 0; j < keys.length; j++) {
    try { cache.put(keys[j], String(counts[j] + 1), LIMITS.RATE_WINDOW_SEC); } catch (x) { /* 무시 */ }
  }
}

// ============================================================================
// 6. 공개 API
// ============================================================================

/** 사연 제출. 같은 id로 다시 오면(재전송) 중복 저장하지 않는다. */
function submit_(arg) {
  var id = requireId_(arg.id);
  var text = normalizeText_(arg.text, LIMITS.MAX_TEXT, false);
  var clientId = (typeof arg.clientId === 'string' && ID_RE.test(arg.clientId)) ? arg.clientId : '';
  return withLock_(function () {
    var sh = openSheet_(true);
    if (findRow_(sh, id) > 0) return { id: id, duplicate: true };   // 재시도는 레이트리밋에 안 셈
    var count = Math.max(0, sh.getLastRow() - 1);
    if (count >= LIMITS.MAX_MESSAGES) throw err_('BOX_FULL', '소리함이 가득 찼어요');
    checkRate_(clientId);
    var now = new Date().toISOString();
    var rng = sh.getRange(sh.getLastRow() + 1, 1, 1, HEADERS.length);
    rng.setNumberFormat('@');                   // 쓰기 전에 텍스트 서식 고정
    rng.setValues([[id, text, 'new', now, '']]);
    SpreadsheetApp.flush();
    // 개인정보 보호: clientId는 시트에 저장하지 않는다(레이트리밋 캐시에만 10분)
    return { id: id, createdAt: now };
  });
}

/** 참가자가 보낸 사연들의 읽힘 여부. id를 모르면 조회할 수 없다(추측 불가한 랜덤 id). */
function myStatus_(arg) {
  var ids = arg.ids;
  if (!Array.isArray(ids) || ids.length > LIMITS.MAX_STATUS_IDS) throw err_('BAD_ARG', 'ids는 50개 이하 배열');
  var want = {};
  for (var i = 0; i < ids.length; i++) want[requireId_(ids[i])] = true;
  var sh = openSheet_(false);
  var statuses = {};
  if (!sh || sh.getLastRow() < 2) return { statuses: statuses };
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, COL.status).getValues();
  for (var j = 0; j < vals.length; j++) {
    var id = cellText_(vals[j][0]).trim();
    if (want[id] === true) statuses[id] = cellText_(vals[j][2]).trim() === 'read' ? 'read' : 'new';
  }
  return { statuses: statuses };
}

function info_() {
  return { appUrl: APP_URL, maxText: LIMITS.MAX_TEXT };
}

// ============================================================================
// 7. 진행자 API
// ============================================================================
function list_(arg) {
  requireHost_(arg);
  var sh = openSheet_(false);
  var rows = sh ? readRows_(sh) : [];
  var messages = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    messages.push({ id: r.id, text: r.text, status: r.status, createdAt: r.createdAt, readAt: r.readAt });
  }
  return { messages: messages, serverTime: new Date().toISOString() };
}

/** 읽음/안읽음. 이미 삭제된 사연이면 오류 대신 missing:true (멱등) */
function setStatus_(arg) {
  requireHost_(arg);
  var id = requireId_(arg.id);
  var status = arg.status;
  if (status !== 'new' && status !== 'read') throw err_('BAD_STATUS', 'status는 new 또는 read');
  return withLock_(function () {
    var sh = openSheet_(true);
    var row = findRow_(sh, id);
    if (row < 0) return { id: id, missing: true };
    var readAt = status === 'read' ? new Date().toISOString() : '';
    sh.getRange(row, COL.status).setNumberFormat('@').setValue(status);
    sh.getRange(row, COL.readAt).setNumberFormat('@').setValue(readAt);
    SpreadsheetApp.flush();
    return { id: id, status: status, readAt: readAt };
  });
}

function remove_(arg) {
  requireHost_(arg);
  var id = requireId_(arg.id);
  return withLock_(function () {
    var sh = openSheet_(true);
    var row = findRow_(sh, id);
    if (row < 0) return { id: id, removed: false };
    sh.deleteRow(row);
    SpreadsheetApp.flush();
    return { id: id, removed: true };
  });
}

/**
 * TTS 프록시. 브라우저에서 직접 부르면 CORS에 막히므로 서버가 대신 받아 base64로 넘긴다.
 * 구글 번역 TTS는 비공식 엔드포인트라 언제든 막힐 수 있다 → 실패 시 TTS_FAILED, 프런트는 기기 TTS로 폴백.
 * 남용(무료 TTS 프록시로 악용) 방지를 위해 진행자만 호출 가능.
 */
function tts_(arg) {
  requireHost_(arg);
  var text = normalizeText_(arg.text, LIMITS.MAX_TEXT, true);   // 시트에 안 쓰므로 수식 문자 허용
  var chunks = splitForTts_(text, LIMITS.TTS_CHUNK);
  if (!chunks.length) throw err_('TTS_EMPTY', '읽을 글자가 없어요');
  if (chunks.length > LIMITS.TTS_MAX_CHUNKS) throw err_('TEXT_TOO_LONG', '너무 길어요');

  var cache = null;
  try { cache = CacheService.getScriptCache(); } catch (x) { cache = null; }
  var result = [];
  var need = [];
  for (var i = 0; i < chunks.length; i++) {
    var ck = 'tts:' + md5_(chunks[i]);
    var hit = null;
    if (cache) { try { hit = cache.get(ck); } catch (x) { hit = null; } }
    if (hit) result[i] = hit; else need.push({ i: i, ck: ck });
  }

  if (need.length) {
    var reqs = need.map(function (n) {
      return {
        url: ttsUrl_(chunks[n.i], n.i, chunks.length),
        method: 'get',
        muteHttpExceptions: true,
        followRedirects: true,
        headers: { Referer: 'https://translate.google.com/' }
      };
    });
    var resps;
    try {
      resps = UrlFetchApp.fetchAll(reqs);          // 청크 병렬 요청
    } catch (x) {
      throw err_('TTS_FAILED', 'TTS 요청 실패: ' + x.message);
    }
    for (var j = 0; j < resps.length; j++) {
      var r = resps[j];
      var code = r.getResponseCode();
      var headers = r.getHeaders() || {};
      var ct = String(headers['Content-Type'] || headers['content-type'] || '');
      var bytes = r.getContent();
      if (code !== 200 || ct.indexOf('audio') === -1 || !bytes || bytes.length < 200) {
        throw err_('TTS_FAILED', 'TTS 응답 이상(HTTP ' + code + ')');
      }
      var b64 = Utilities.base64Encode(bytes);
      result[need[j].i] = b64;
      // CacheService 값 한도 100KB
      if (cache && b64.length < 95000) {
        try { cache.put(need[j].ck, b64, LIMITS.TTS_CACHE_SEC); } catch (x) { /* 캐시 실패 무시 */ }
      }
    }
  }
  return { mime: 'audio/mpeg', chunks: result };
}

function ttsUrl_(text, idx, total) {
  return 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ko' +
    '&total=' + total + '&idx=' + idx + '&textlen=' + text.length + '&q=' + encodeURIComponent(text);
}

/** 문장 경계 우선으로 max자 이하 청크로 나눈다. 긴 문장은 공백, 그래도 안 되면 강제 절단 */
function splitForTts_(text, max) {
  var sentences = text.match(/[^.!?…~\n]+[.!?…~\n]*|[.!?…~\n]+/g) || [text];
  var chunks = [];
  var cur = '';
  for (var i = 0; i < sentences.length; i++) {
    var s = sentences[i].replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if ((cur ? cur.length + 1 : 0) + s.length <= max) {
      cur = cur ? cur + ' ' + s : s;
      continue;
    }
    if (cur) { chunks.push(cur); cur = ''; }
    while (s.length > max) {
      var cut = s.lastIndexOf(' ', max);
      if (cut < max * 0.5) cut = max;
      chunks.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    cur = s;
  }
  if (cur) chunks.push(cur);
  return chunks.filter(function (c) { return c && LETTER_RE.test(c); });
}

function md5_(s) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = (bytes[i] + 256) % 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

// ============================================================================
// 8. 화면 HTML (tools/build-gas.js 가 index.html 내용으로 채움 — 직접 수정 금지)
// ============================================================================
var INDEX_HTML = "<!doctype html>\n<html lang=\"ko\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#000000\">\n<meta name=\"color-scheme\" content=\"dark\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<meta name=\"apple-mobile-web-app-title\" content=\"소리함\">\n<meta name=\"format-detection\" content=\"telephone=no\">\n<title>마음의 소리함</title>\n<link rel=\"manifest\" href=\"manifest.webmanifest\">\n<link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"icons/icon-180.png\">\n<link rel=\"icon\" type=\"image/png\" sizes=\"192x192\" href=\"icons/icon-192.png\">\n<style>\n  /* ===== 디자인 토큰: 모든 색/크기 값은 여기서만 바꾼다 ===== */\n  :root {\n    --bg: #000000;               /* iOS 다크 배경 */\n    --elev: #1c1c1e;             /* 입력창/그룹 배경 */\n    --elev2: #2c2c2e;            /* 보조 버튼 */\n    --line: rgba(84, 84, 88, 0.65);\n    --text: #ffffff;\n    --sub: rgba(235, 235, 245, 0.62);\n    --faint: rgba(235, 235, 245, 0.32);\n    --accent: #ff5c8a;           /* 포인트 색 1개 */\n    --accent-ink: #000000;       /* 포인트 위 글자색 */\n    --danger: #ff453a;\n    --r: 12px;\n    --tap: 44px;                 /* 최소 터치 영역 */\n    --gut: 16px;                 /* 좌우 여백 */\n    --maxw: 520px;\n    --fs: 17px;                  /* 본문/입력 글자(16px 이상이어야 iOS 확대 안 됨) */\n    --fs-s: 15px;\n    --fs-xs: 13px;\n    --fs-title: 34px;\n    --font: -apple-system, BlinkMacSystemFont, \"Apple SD Gothic Neo\", \"Noto Sans KR\", \"Malgun Gothic\", system-ui, sans-serif;\n    --sa-t: env(safe-area-inset-top, 0px);\n    --sa-r: env(safe-area-inset-right, 0px);\n    --sa-b: env(safe-area-inset-bottom, 0px);\n    --sa-l: env(safe-area-inset-left, 0px);\n  }\n  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }\n  [hidden] { display: none !important; }\n  html, body { margin: 0; background: var(--bg); color: var(--text); }\n  body {\n    font-family: var(--font); font-size: var(--fs); line-height: 1.45;\n    -webkit-text-size-adjust: 100%; text-size-adjust: 100%;\n    overflow-x: hidden; -webkit-font-smoothing: antialiased;\n  }\n  button, input, textarea { font: inherit; color: inherit; }\n  .app {\n    max-width: var(--maxw); margin: 0 auto;\n    padding: calc(var(--sa-t) + 12px) calc(var(--sa-r) + var(--gut)) calc(var(--sa-b) + 128px) calc(var(--sa-l) + var(--gut));\n  }\n\n  /* ----- 헤더 ----- */\n  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: var(--tap); }\n  .eyebrow { font-size: var(--fs-xs); color: var(--sub); letter-spacing: 0.02em; }\n  .title { font-size: var(--fs-title); font-weight: 700; letter-spacing: -0.02em; margin: 2px 0 6px; line-height: 1.15; }\n  .lead { color: var(--sub); font-size: var(--fs-s); margin: 0 0 20px; }\n  .top-actions { display: flex; gap: 4px; }\n\n  /* ----- 섹션 헤더(iOS 그룹 헤더 느낌) ----- */\n  .sec { margin-top: 28px; }\n  .sec-h { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 0 0 8px; }\n  .sec-t { font-size: var(--fs-xs); color: var(--sub); text-transform: uppercase; letter-spacing: 0.04em; margin: 0; font-weight: 600; }\n\n  /* ----- 입력 ----- */\n  .field {\n    display: block; width: 100%; min-height: 168px; resize: none;\n    background: var(--elev); border: 0; border-radius: var(--r);\n    padding: 14px; font-size: var(--fs); line-height: 1.5; outline: none;\n    -webkit-appearance: none; appearance: none;\n  }\n  .field.short { min-height: 96px; }\n  .field:focus { box-shadow: 0 0 0 2px var(--accent); }\n  .field::placeholder { color: var(--faint); }\n  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 8px; }\n  .meta { font-size: var(--fs-xs); color: var(--sub); }\n  .danger { color: var(--danger); }\n  .err { color: var(--danger); font-size: var(--fs-s); margin: 8px 0 0; }\n\n  /* ----- 버튼 ----- */\n  .btn {\n    min-height: var(--tap); min-width: var(--tap); padding: 0 16px;\n    border: 0; border-radius: var(--r); background: var(--elev2);\n    font-size: var(--fs); font-weight: 600; cursor: pointer;\n    display: inline-flex; align-items: center; justify-content: center; gap: 6px;\n    -webkit-user-select: none; user-select: none; touch-action: manipulation;\n  }\n  .btn:active { opacity: 0.7; }\n  .btn:disabled { opacity: 0.35; cursor: default; }\n  .btn-primary { background: var(--accent); color: var(--accent-ink); }\n  .btn-block { width: 100%; margin-top: 12px; }\n  .btn-ghost { background: transparent; color: var(--accent); padding: 0 10px; font-weight: 500; }\n  .btn-ghost.muted { color: var(--sub); }\n  .btn-sm { font-size: var(--fs-s); padding: 0 12px; }\n\n  /* ----- 목록(카드 대신 구분선) ----- */\n  .list { list-style: none; margin: 0; padding: 0; border-top: 0.5px solid var(--line); }\n  .item { padding: 14px 0; border-bottom: 0.5px solid var(--line); }\n  .item-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; word-break: keep-all; }\n  .item[data-status=\"read\"] .item-text { color: var(--sub); }\n  .item-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; flex-wrap: wrap; }\n  .actions { display: flex; gap: 6px; margin-left: auto; }\n  .badge { font-size: var(--fs-xs); color: var(--sub); display: inline-flex; align-items: center; gap: 6px; }\n  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); display: inline-block; }\n  .dot.on { background: var(--accent); }\n  .dot.bad { background: var(--danger); }\n  .empty { color: var(--sub); font-size: var(--fs-s); padding: 24px 0; text-align: center; }\n\n  /* ----- 세그먼트 ----- */\n  .seg { display: flex; background: var(--elev); border-radius: 10px; padding: 2px; margin-bottom: 4px; }\n  .seg button {\n    flex: 1; min-height: var(--tap); border: 0; background: transparent; border-radius: 8px;\n    font-size: var(--fs-s); font-weight: 600; color: var(--sub); cursor: pointer;\n  }\n  .seg button[aria-pressed=\"true\"] { background: var(--elev2); color: var(--text); }\n\n  /* ----- 목소리 프리셋 ----- */\n  .presets { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }\n  .preset {\n    min-height: 60px; border: 0; border-radius: var(--r); background: var(--elev);\n    padding: 8px 6px; text-align: center; cursor: pointer; display: flex; flex-direction: column;\n    align-items: center; justify-content: center; gap: 2px;\n  }\n  .preset b { font-size: var(--fs-s); font-weight: 600; }\n  .preset span { font-size: 11px; color: var(--sub); line-height: 1.2; }\n  .preset[aria-pressed=\"true\"] { background: var(--accent); color: var(--accent-ink); }\n  .preset[aria-pressed=\"true\"] span { color: rgba(0, 0, 0, 0.65); }\n\n  /* ----- 슬라이더/스위치 ----- */\n  .ctl { display: flex; align-items: center; gap: 12px; min-height: var(--tap); }\n  .ctl label { font-size: var(--fs-s); color: var(--sub); width: 74px; flex: none; }\n  .ctl output { font-size: var(--fs-s); width: 52px; text-align: right; flex: none; font-variant-numeric: tabular-nums; }\n  input[type=\"range\"] { flex: 1; min-width: 0; height: var(--tap); accent-color: var(--accent); margin: 0; }\n  .switch { display: flex; align-items: center; justify-content: space-between; min-height: var(--tap); font-size: var(--fs-s); color: var(--sub); cursor: pointer; }\n  .switch input { width: 51px; height: 31px; accent-color: var(--accent); margin: 0; }\n\n  /* ----- 하단 플레이어(노치/홈바 대응) ----- */\n  .player {\n    position: fixed; left: 0; right: 0; bottom: 0; z-index: 10;\n    background: rgba(28, 28, 30, 0.94); border-top: 0.5px solid var(--line);\n    -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px);\n    padding: 10px calc(var(--sa-r) + var(--gut)) calc(var(--sa-b) + 10px) calc(var(--sa-l) + var(--gut));\n  }\n  .player-in { max-width: var(--maxw); margin: 0 auto; display: flex; align-items: center; gap: 10px; }\n  .player-txt { flex: 1; min-width: 0; }\n  .player-txt b { display: block; font-size: var(--fs-s); }\n  .player-txt span { display: block; font-size: var(--fs-xs); color: var(--sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n  .player[data-status=\"error\"] .player-txt b { color: var(--danger); }\n\n  /* ----- 토스트 ----- */\n  .toast {\n    position: fixed; left: 50%; top: calc(var(--sa-t) + 10px); z-index: 20;\n    transform: translateX(-50%); max-width: calc(100% - 32px);\n    background: var(--elev2); color: var(--text); border-radius: 999px;\n    padding: 10px 16px; font-size: var(--fs-s); box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);\n  }\n  .center { text-align: center; padding-top: 30vh; color: var(--sub); }\n</style>\n</head>\n<body>\n<div id=\"app\" class=\"app\"><p class=\"center\">불러오는 중…</p></div>\n<div id=\"toast\" class=\"toast\" role=\"status\" aria-live=\"polite\" hidden></div>\n<noscript><p class=\"center\">자바스크립트를 켜야 사용할 수 있어요.</p></noscript>\n<script>\n/*\n * 마음의 소리함 — 프런트엔드 (index.html 한 파일)\n *\n * [구조]\n *   상태(S) 변경 → render() → DOM 갱신. DOM에서 상태를 거꾸로 읽지 않는다(입력창의 input 이벤트만 예외).\n *   사용자 입력은 모두 textContent / createTextNode로만 화면에 넣는다(innerHTML 사용 금지 → XSS 차단).\n *\n * [역할]\n *   참가자(기본): 익명 사연 작성 → 제출. 내가 보낸 사연의 \"읽힘\" 여부를 15초마다 확인.\n *   진행자(#host=키): 사연 목록 폴링, 변조 음성으로 재생, 읽음/삭제 처리.\n *\n * [통신]\n *   IN_GAS(Apps Script HtmlService 안에서 실행 중)이면 google.script.run,\n *   아니면(GitHub Pages) fetch POST(text/plain → CORS 사전요청 없음, redirect:'follow').\n *\n * [쓰기 동기화]\n *   쓰기 작업은 ops 큐에 넣고 0.6초 디바운스 후 1개씩만 전송(동시 쓰기 1개).\n *   네트워크성 실패는 1회 재시도, 그래도 실패하면 큐에 남겨 두고 다음 폴링/화면 복귀/online 때 다시 보낸다.\n *   큐는 localStorage에 dirty 플래그와 함께 백업 → 앱을 꺼도 다음 실행 때 복구.\n *\n * [음성]\n *   서버(GAS)가 구글 번역 TTS mp3를 받아 base64로 전달 → Web Audio로 디코딩 → 이펙트 체인을\n *   OfflineAudioContext로 렌더링 → 재생. 실패하면 기기 내장 TTS(speechSynthesis, 피치/속도만) 폴백.\n *\n * ES5 문법만 사용(카카오톡 인앱 브라우저 호환). Promise/fetch/TypedArray는 런타임 기능으로만 사용.\n */\n(function () {\n  'use strict';\n\n  // ======================================================================\n  // 1. 설정\n  // ======================================================================\n  // Apps Script \"웹앱\" 배포 후 받은 /exec 주소를 넣는다.\n  var API_URL = 'https://script.google.com/macros/s/AKfycbxIhnB4xZJ2G23zMbhbNTaq_KLzO0qqg71g1iQNNoIcuczItr-1IuNA6KFHRt4weBoR/exec';\n\n  var CONFIG = {\n    TIMEOUT_MS: 15000,      // 요청 타임아웃\n    POLL_MS: 15000,         // 폴링 주기\n    DEBOUNCE_MS: 600,       // 쓰기 디바운스\n    RETRY_DELAY_MS: 1500,   // 1회 재시도 전 대기\n    MAX_TEXT: 300,          // 사연 최대 글자 수(서버와 동일)\n    MAX_LINES: 20,          // 최대 줄 수(서버와 동일)\n    MAX_SENT: 50,           // 이 기기에 남길 \"보낸 사연\" 개수\n    STATUS_WINDOW_MS: 3 * 60 * 60 * 1000, // 3시간 지난 사연은 읽힘 확인 폴링 중단(서버 부하 절감)\n    TTS_SR: 24000,          // 음성 처리 샘플레이트(구글 TTS 원본과 같음, 연산량 절반)\n    RAW_CACHE: 30,          // 디코딩된 원본 음성 캐시 개수\n    RENDER_CACHE: 12,       // 변조 결과 캐시 개수\n    PREFIX: 'msb.v1.'       // localStorage 키 접두어\n  };\n\n  // Apps Script HtmlService 안에서는 google.script.run 이 주입된다.\n  var IN_GAS = !!(typeof google !== 'undefined' && google && google.script && google.script.run);\n\n  var ID_RE = /^[a-z0-9]{8,40}$/;\n  var FORMULA_RE = /^[=+\\-@]/;                                   // 시트 수식 주입 차단(서버와 동일 규칙)\n  var CONTROL_RE = /[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]/g;\n\n  // ======================================================================\n  // 2. 에러 코드 → 사용자 메시지\n  // ======================================================================\n  var ERR = {\n    TIMEOUT: '서버가 15초 넘게 응답하지 않아요.',\n    NETWORK: '네트워크에 연결할 수 없어요.',\n    BAD_RESPONSE: '서버 응답을 해석하지 못했어요.',\n    PERMISSION: '서버 권한 오류예요. Apps Script 배포의 액세스를 \"모든 사용자\"로 설정했는지 확인하세요.',\n    NOT_CONFIGURED: '서버(Code.gs)의 SPREADSHEET_ID가 비어 있어요. 값을 넣은 뒤 \"배포 관리 → 새 버전\"으로 다시 배포하세요.',\n    API_URL_NOT_SET: '이 페이지의 API_URL이 비어 있어요. GitHub Pages 주소로 열었는지 확인하세요.',\n    SHEET_ACCESS: '스프레드시트에 접근할 수 없어요. ID와 권한을 확인하세요.',\n    SHEET_SCHEMA: '스프레드시트의 messages 탭 헤더가 달라요.',\n    FORBIDDEN: '진행자 키가 맞지 않아요.',\n    HOST_KEY_NOT_SET: '서버(Code.gs)에 HOST_KEY가 설정되지 않았어요.',\n    RATE_LIMIT: '너무 많이 보냈어요. 10분쯤 뒤에 다시 보내 주세요.',\n    BOX_FULL: '소리함이 가득 찼어요. 진행자에게 알려 주세요.',\n    BUSY: '서버가 바빠요. 잠시 후 자동으로 다시 보낼게요.',\n    FORMULA_BLOCKED: '=, +, -, @ 로 시작하는 글은 보낼 수 없어요. 첫 글자를 바꿔 주세요.',\n    TEXT_EMPTY: '내용을 입력해 주세요.',\n    TEXT_TOO_LONG: CONFIG.MAX_TEXT + '자까지 보낼 수 있어요.',\n    TOO_MANY_LINES: '줄바꿈은 ' + CONFIG.MAX_LINES + '줄까지만 돼요.',\n    TTS_FAILED: '음성 서버가 응답하지 않아요.',\n    TTS_EMPTY: '읽을 수 있는 글자가 없어요.',\n    DECODE_FAILED: '음성 데이터를 해석하지 못했어요.',\n    RENDER_FAILED: '음성 변조 처리에 실패했어요.',\n    NO_AUDIO: '이 브라우저는 Web Audio를 지원하지 않아요.',\n    NO_SPEECH: '이 브라우저에는 기기 음성(TTS)이 없어요.',\n    BODY_TOO_LARGE: '요청이 너무 커요.',\n    SERVER_ERROR: '서버 내부 오류가 발생했어요.'\n  };\n  // 네트워크성(일시적) 오류만 재시도한다. 검증 오류는 재시도해도 결과가 같다.\n  var RETRYABLE = { TIMEOUT: 1, NETWORK: 1, BAD_RESPONSE: 1, BUSY: 1, SERVER_ERROR: 1 };\n\n  function makeErr(code, detail) {\n    var e = new Error(detail || code);\n    e.code = code;\n    return e;\n  }\n  function errMsg(e) {\n    var c = e && e.code;\n    if (c && ERR[c]) return ERR[c];\n    if (e && e.serverMessage) return String(e.serverMessage);\n    return '알 수 없는 오류가 발생했어요.' + (c ? ' (' + c + ')' : '');\n  }\n\n  // ======================================================================\n  // 3. localStorage 래퍼 — 시크릿 모드/저장공간 초과/차단 시 예외가 나므로 전부 try/catch\n  // ======================================================================\n  var store = {\n    get: function (k, fallback) {\n      try {\n        var raw = window.localStorage.getItem(CONFIG.PREFIX + k);\n        if (raw === null || raw === undefined) return fallback;\n        return JSON.parse(raw);\n      } catch (e) { return fallback; }\n    },\n    set: function (k, v) {\n      try { window.localStorage.setItem(CONFIG.PREFIX + k, JSON.stringify(v)); return true; }\n      catch (e) { return false; }\n    },\n    del: function (k) {\n      try { window.localStorage.removeItem(CONFIG.PREFIX + k); } catch (e) { /* 무시 */ }\n    }\n  };\n\n  // ======================================================================\n  // 4. 유틸\n  // ======================================================================\n  function isArray(v) { return Object.prototype.toString.call(v) === '[object Array]'; }\n  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }\n  function pad2(n) { return (n < 10 ? '0' : '') + n; }\n\n  // 서버 ID 규칙(/^[a-z0-9]{8,40}$/)에 맞는 랜덤 ID. 재전송 시 서버가 이 ID로 중복을 거른다.\n  function randId() {\n    var s = 'm' + Date.now().toString(36);\n    var c = window.crypto || window.msCrypto;\n    var i;\n    if (c && c.getRandomValues) {\n      var buf = new Uint32Array(3);\n      c.getRandomValues(buf);\n      for (i = 0; i < buf.length; i++) s += buf[i].toString(36);\n    } else {\n      for (i = 0; i < 3; i++) s += Math.floor(Math.random() * 2176782336).toString(36);\n    }\n    return s.slice(0, 32);\n  }\n\n  // 서버 normalizeText_ 와 같은 규칙으로 정규화 + 검증. 서버에서 다시 검증하므로 여기선 UX용.\n  function normalizeText(v) {\n    if (typeof v !== 'string') return '';\n    return v.replace(/\\r\\n?/g, '\\n').replace(/[\\u2028\\u2029]/g, '\\n').replace(CONTROL_RE, '')\n      .replace(/^\\s+|\\s+$/g, '').replace(/\\n{3,}/g, '\\n\\n');\n  }\n  function validateText(v, allowFormula) {\n    var t = normalizeText(v);\n    if (!t) return { ok: false, error: 'TEXT_EMPTY' };\n    if (t.length > CONFIG.MAX_TEXT) return { ok: false, error: 'TEXT_TOO_LONG' };\n    if (t.split('\\n').length > CONFIG.MAX_LINES) return { ok: false, error: 'TOO_MANY_LINES' };\n    if (!allowFormula && FORMULA_RE.test(t)) return { ok: false, error: 'FORMULA_BLOCKED' };\n    return { ok: true, text: t };\n  }\n\n  // ISO 문자열 → \"14:05\" 또는 \"11/30 14:05\". 잘못된 값이면 빈 문자열.\n  function fmtTime(iso) {\n    if (!iso) return '';\n    var d = new Date(iso);\n    if (isNaN(d.getTime())) return '';\n    var now = new Date();\n    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());\n    if (d.toDateString() === now.toDateString()) return hm;\n    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;\n  }\n\n  function parseParams(str) {\n    var out = {};\n    if (!str) return out;\n    var parts = String(str).split('&');\n    for (var i = 0; i < parts.length; i++) {\n      if (!parts[i]) continue;\n      var eq = parts[i].indexOf('=');\n      var k = eq < 0 ? parts[i] : parts[i].slice(0, eq);\n      var v = eq < 0 ? '' : parts[i].slice(eq + 1);\n      try { out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\\+/g, ' ')); }\n      catch (e) { /* 깨진 % 인코딩은 무시 */ }\n    }\n    return out;\n  }\n\n  // ======================================================================\n  // 5. API 호출 — 환경에 따라 google.script.run / fetch 자동 선택\n  //    성공: data 로 resolve,  실패: Error(code) 로 reject\n  // ======================================================================\n  function api(fn, arg) {\n    return new Promise(function (resolve, reject) {\n      var done = false;\n      var timer = null;\n      function finish(err, data) {\n        if (done) return;          // 타임아웃과 늦은 응답이 겹쳐도 한 번만 처리\n        done = true;\n        if (timer) clearTimeout(timer);\n        if (err) reject(err); else resolve(data);\n      }\n      // 서버 응답 봉투 {ok, data} / {ok:false, error} 해석\n      function handleEnvelope(env) {\n        if (!env || typeof env !== 'object' || typeof env.ok !== 'boolean') {\n          finish(makeErr('BAD_RESPONSE'));\n          return;\n        }\n        if (env.ok) { finish(null, env.data); return; }\n        var e = makeErr(String(env.error || 'SERVER_ERROR'));\n        e.serverMessage = env.message;\n        finish(e);\n      }\n\n      // --- Apps Script(HtmlService) 경로 ---\n      if (IN_GAS) {\n        timer = setTimeout(function () { finish(makeErr('TIMEOUT')); }, CONFIG.TIMEOUT_MS);\n        try {\n          google.script.run\n            .withSuccessHandler(handleEnvelope)\n            .withFailureHandler(function (err) {\n              var m = String((err && err.message) || err);\n              finish(makeErr(/permission|authoriz|권한/i.test(m) ? 'PERMISSION' : 'NETWORK', m));\n            })\n            .api(fn, arg || {});\n        } catch (e) {\n          finish(makeErr('NETWORK', String(e && e.message)));\n        }\n        return;\n      }\n\n      // --- GitHub Pages(fetch) 경로 ---\n      if (!API_URL || API_URL.indexOf('PASTE_') !== -1) { finish(makeErr('API_URL_NOT_SET')); return; }\n      if (typeof fetch !== 'function') { finish(makeErr('NETWORK', 'fetch 미지원 브라우저')); return; }\n\n      var ctrl = null;\n      try { ctrl = typeof AbortController === 'function' ? new AbortController() : null; } catch (e) { ctrl = null; }\n      timer = setTimeout(function () {\n        if (ctrl) { try { ctrl.abort(); } catch (e) { /* 무시 */ } }\n        finish(makeErr('TIMEOUT'));\n      }, CONFIG.TIMEOUT_MS);\n\n      var opts = {\n        method: 'POST',\n        // application/json 이면 CORS 사전요청(OPTIONS)이 발생하는데 Apps Script는 이를 처리하지 못한다.\n        headers: { 'Content-Type': 'text/plain;charset=utf-8' },\n        body: JSON.stringify({ fn: fn, arg: arg || {} }),\n        redirect: 'follow',   // /exec 는 302로 googleusercontent.com 에 결과를 넘긴다\n        cache: 'no-store'\n      };\n      if (ctrl) opts.signal = ctrl.signal;\n\n      fetch(API_URL, opts).then(function (res) {\n        return res.text().then(function (text) {\n          if (!res.ok) {\n            finish(makeErr(res.status === 401 || res.status === 403 ? 'PERMISSION' : 'NETWORK', 'HTTP ' + res.status));\n            return;\n          }\n          var t = String(text || '').replace(/^\\s+/, '');\n          // JSON 대신 HTML이 오면 구글 로그인/권한 페이지다(배포 액세스 설정 오류).\n          if (t.charAt(0) === '<') { finish(makeErr('PERMISSION')); return; }\n          var env;\n          try { env = JSON.parse(t); } catch (e) { finish(makeErr('BAD_RESPONSE')); return; }\n          handleEnvelope(env);\n        });\n      }).then(null, function (e) {\n        finish(makeErr(e && e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', String(e && e.message)));\n      });\n    });\n  }\n\n  // ======================================================================\n  // 6. 목소리 프리셋 — 이펙트 체인을 데이터로 정의(코드 수정 없이 추가 가능)\n  //    semis: 반음 단위 피치, speed: 말 속도(피치와 독립), crush: 비트크러시, reverse: 거꾸로\n  //    fx 타입: lowpass/highpass/bandpass(f,q) dist(k,wet) ring(f,wet) vibrato(rate,depth)\n  //             echo(time,fb,wet) reverb(sec,wet)\n  // ======================================================================\n  var PRESETS = [\n    { id: 'raw', name: '원본', desc: '변조 없음', semis: 0, speed: 1, fx: [] },\n    { id: 'anon', name: '익명 제보자', desc: '방송 음성변조', semis: -6, speed: 0.95,\n      fx: [{ t: 'lowpass', f: 3400 }, { t: 'dist', k: 3, wet: 0.4 }] },\n    { id: 'helium', name: '헬륨', desc: '풍선 먹은 목소리', semis: 8, speed: 1.12, fx: [] },\n    { id: 'monster', name: '괴물', desc: '낮고 거칠게', semis: -9, speed: 0.88,\n      fx: [{ t: 'dist', k: 12, wet: 0.6 }, { t: 'lowpass', f: 2600 }, { t: 'reverb', sec: 1.2, wet: 0.22 }] },\n    { id: 'robot', name: '로봇', desc: '금속성 기계음', semis: -1, speed: 0.95, crush: { bits: 6, hold: 2 },\n      fx: [{ t: 'ring', f: 55, wet: 0.9 }, { t: 'echo', time: 0.03, fb: 0.3, wet: 0.25 }] },\n    { id: 'alien', name: '외계인', desc: '떨리는 고음', semis: 4, speed: 1,\n      fx: [{ t: 'vibrato', rate: 9, depth: 0.0025 }, { t: 'ring', f: 420, wet: 0.25 }, { t: 'echo', time: 0.11, fb: 0.35, wet: 0.3 }] },\n    { id: 'phone', name: '전화', desc: '옛날 수화기', semis: 0, speed: 1,\n      fx: [{ t: 'highpass', f: 450 }, { t: 'lowpass', f: 2800 }, { t: 'dist', k: 6, wet: 0.5 }] },\n    { id: 'cave', name: '동굴', desc: '울리는 메아리', semis: -2, speed: 0.95,\n      fx: [{ t: 'echo', time: 0.32, fb: 0.4, wet: 0.35 }, { t: 'reverb', sec: 2.6, wet: 0.45 }] },\n    { id: 'drunk', name: '취한 아저씨', desc: '느리고 흔들림', semis: -4, speed: 0.8,\n      fx: [{ t: 'vibrato', rate: 1.3, depth: 0.009 }] },\n    { id: 'rapper', name: '속사포', desc: '엄청 빠르게', semis: 2, speed: 1.6, fx: [] },\n    { id: 'reverse', name: '거꾸로', desc: '알아듣기 도전', semis: 0, speed: 1, reverse: true, fx: [] }\n  ];\n  function getPreset(id) {\n    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i];\n    return PRESETS[1];\n  }\n\n  // ======================================================================\n  // 7. 상태 — 화면은 이 객체만 보고 그린다\n  // ======================================================================\n  var S = {\n    role: 'guest',          // 'guest' | 'host'\n    hostKey: '',\n    clientId: '',\n    appUrl: '',             // GAS 모드에서 참가 링크 생성용(Code.gs APP_URL)\n    ops: [],                // 대기 중인 쓰기 작업 큐 [{opId, fn, arg, retried}]\n    inFlight: null,         // 현재 전송 중인 op(최대 1개)\n    syncError: '',          // 마지막 동기화 실패 메시지\n    // 참가자\n    draft: '',\n    formError: '',\n    sent: [],               // [{id, text, at, status:'pending'|'sent'|'read'|'failed', error}]\n    // 진행자\n    messages: [],           // 서버 원본 목록\n    loaded: false,\n    loadError: '',\n    authError: '',\n    lastSync: 0,\n    filter: 'new',\n    presetId: 'anon',\n    tune: { pitch: 0, speed: 1 },\n    autoRead: true,\n    player: { status: 'idle', id: null, text: '', label: '', error: '', canFallback: false }\n  };\n  var R = {};               // DOM 참조\n\n  function persistOps() {\n    store.set('ops.' + S.role, { dirty: S.ops.length > 0, ops: S.ops, ts: Date.now() });\n  }\n  function persistSent() { store.set('sent', S.sent.slice(0, CONFIG.MAX_SENT)); }\n  function persistDraft() {\n    if (S.draft) store.set('draft', { dirty: true, text: S.draft, ts: Date.now() });\n    else store.del('draft');\n  }\n  function persistPrefs() {\n    store.set('prefs', { presetId: S.presetId, tune: S.tune, autoRead: S.autoRead, filter: S.filter });\n  }\n\n  var toastTimer = null;\n  function toast(text) {\n    if (!R.toast) return;\n    R.toast.textContent = text;\n    R.toast.hidden = false;\n    clearTimeout(toastTimer);\n    toastTimer = setTimeout(function () { R.toast.hidden = true; }, 2400);\n  }\n\n  // ======================================================================\n  // 8. 쓰기 큐 — 디바운스 0.6s, 동시 1개, 1회 재시도, localStorage 백업\n  // ======================================================================\n  var flushTimer = null;\n  function scheduleFlush(delay) {\n    clearTimeout(flushTimer);\n    flushTimer = setTimeout(flush, delay === undefined ? CONFIG.DEBOUNCE_MS : delay);\n  }\n\n  function enqueue(fn, arg) {\n    // 같은 사연에 대한 상태 변경이 여러 번 쌓이면 마지막 것만 남긴다(전송 중인 것은 건드리지 않음).\n    if (fn === 'setStatus' || fn === 'remove') {\n      var keep = [];\n      for (var i = 0; i < S.ops.length; i++) {\n        var o = S.ops[i];\n        if (o !== S.inFlight && o.fn === 'setStatus' && o.arg.id === arg.id) continue;\n        keep.push(o);\n      }\n      S.ops = keep;\n    }\n    S.ops.push({ opId: randId(), fn: fn, arg: arg, retried: false });\n    persistOps();            // 전송 전에 먼저 백업 → 지금 앱을 꺼도 복구됨\n    scheduleFlush();\n  }\n\n  function flush() {\n    if (S.inFlight || !S.ops.length) return;\n    var op = S.ops[0];\n    S.inFlight = op;\n    render();\n\n    // 진행자 키는 큐/localStorage에 넣지 않고 보낼 때만 붙인다.\n    var arg = {};\n    for (var k in op.arg) if (Object.prototype.hasOwnProperty.call(op.arg, k)) arg[k] = op.arg[k];\n    if (S.role === 'host') arg.key = S.hostKey;\n\n    api(op.fn, arg).then(function (data) {\n      S.inFlight = null;\n      if (S.ops[0] === op) S.ops.shift();\n      S.syncError = '';\n      persistOps();\n      onOpDone(op, data, null);\n      render();\n      if (S.ops.length) scheduleFlush(0);\n    }, function (err) {\n      S.inFlight = null;\n      if (RETRYABLE[err.code]) {\n        if (!op.retried) {\n          op.retried = true;               // 1회 재시도\n          persistOps();\n          scheduleFlush(CONFIG.RETRY_DELAY_MS);\n        } else {\n          op.retried = false;              // 다음 트리거(폴링/복귀/online)에서 다시 1회 재시도 기회\n          S.syncError = errMsg(err);\n          persistOps();\n        }\n      } else {\n        // 검증/권한 오류: 재시도해도 같으므로 큐에서 버리고 결과를 알린다.\n        if (S.ops[0] === op) S.ops.shift();\n        persistOps();\n        onOpDone(op, null, err);\n        if (S.ops.length) scheduleFlush(0);\n      }\n      render();\n    });\n  }\n\n  function onOpDone(op, data, err) {\n    if (op.fn === 'submit') {\n      var item = findSent(op.arg.id);\n      if (item) {\n        if (err) { item.status = 'failed'; item.error = errMsg(err); }\n        else if (item.status !== 'read') { item.status = 'sent'; item.error = ''; }\n        persistSent();\n      }\n      if (err) toast(errMsg(err));\n      return;\n    }\n    // 진행자 작업 실패 → 낙관적 업데이트를 되돌리기 위해 서버 상태를 다시 받는다.\n    if (err) {\n      if (err.code === 'FORBIDDEN' || err.code === 'HOST_KEY_NOT_SET') S.authError = errMsg(err);\n      toast(errMsg(err));\n      refresh();\n      return;\n    }\n    // 성공 → 서버 원본 목록에도 반영(다음 폴링 전까지 일관성 유지)\n    for (var i = 0; i < S.messages.length; i++) {\n      var m = S.messages[i];\n      if (m.id !== op.arg.id) continue;\n      if (op.fn === 'remove') { S.messages.splice(i, 1); break; }\n      if (op.fn === 'setStatus' && data) { m.status = data.status || op.arg.status; m.readAt = data.readAt || ''; }\n      break;\n    }\n  }\n\n  // 서버 목록 + 아직 서버에 안 간 작업(전송 중 포함)을 겹쳐서 보여준다 → 폴링이 낙관적 업데이트를 덮어쓰지 않음.\n  function visibleMessages() {\n    var list = [];\n    var i, j;\n    for (i = 0; i < S.messages.length; i++) {\n      var src = S.messages[i];\n      list.push({ id: src.id, text: src.text, status: src.status, createdAt: src.createdAt, readAt: src.readAt });\n    }\n    for (i = 0; i < S.ops.length; i++) {\n      var op = S.ops[i];\n      for (j = 0; j < list.length; j++) {\n        if (list[j].id !== op.arg.id) continue;\n        if (op.fn === 'remove') { list.splice(j, 1); }\n        else if (op.fn === 'setStatus') {\n          list[j].status = op.arg.status;\n          list[j].readAt = op.arg.status === 'read' ? (list[j].readAt || new Date().toISOString()) : '';\n        }\n        break;\n      }\n    }\n    return list;\n  }\n\n  function findSent(id) {\n    for (var i = 0; i < S.sent.length; i++) if (S.sent[i].id === id) return S.sent[i];\n    return null;\n  }\n  function findVisible(id) {\n    var list = visibleMessages();\n    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];\n    return null;\n  }\n\n  // ======================================================================\n  // 9. 읽기(폴링)\n  // ======================================================================\n  var refreshing = false;\n  function refresh() {\n    if (refreshing) return;\n    if (S.role === 'host') {\n      if (S.authError) return;\n      refreshing = true;\n      api('list', { key: S.hostKey }).then(function (d) {\n        refreshing = false;\n        S.loaded = true;\n        S.loadError = '';\n        S.messages = sanitizeMessages(d && d.messages);\n        S.lastSync = Date.now();\n        // 마지막 목록을 백업 → 오프라인에서 앱을 다시 열어도 목록과 대기 중인 변경이 보인다\n        store.set('hostList', { messages: S.messages, ts: S.lastSync });\n        render();\n      }, function (e) {\n        refreshing = false;\n        if (e.code === 'FORBIDDEN' || e.code === 'HOST_KEY_NOT_SET') {\n          S.authError = errMsg(e);\n          if (e.code === 'FORBIDDEN') { store.del('hostKey'); store.del('hostList'); }\n        } else {\n          S.loadError = errMsg(e);\n        }\n        render();\n      });\n      return;\n    }\n    // 참가자: 최근 보낸 사연 중 아직 안 읽힌 것만 상태 확인\n    var ids = [];\n    var now = Date.now();\n    for (var i = 0; i < S.sent.length && ids.length < 50; i++) {\n      var it = S.sent[i];\n      var age = now - new Date(it.at).getTime();\n      if (it.status === 'sent' && !(age > CONFIG.STATUS_WINDOW_MS)) ids.push(it.id);\n    }\n    if (!ids.length) return;\n    refreshing = true;\n    api('myStatus', { ids: ids }).then(function (d) {\n      refreshing = false;\n      var st = (d && d.statuses) || {};\n      var changed = false;\n      for (var j = 0; j < S.sent.length; j++) {\n        var s = S.sent[j];\n        if (st[s.id] === 'read' && s.status !== 'read') { s.status = 'read'; changed = true; }\n      }\n      if (changed) { persistSent(); render(); }\n    }, function () { refreshing = false; /* 상태 확인 실패는 조용히 다음 폴링에서 재시도 */ });\n  }\n\n  // 서버 데이터도 신뢰하지 않고 형태를 검사한다.\n  function sanitizeMessages(arr) {\n    var out = [];\n    if (!isArray(arr)) return out;\n    for (var i = 0; i < arr.length; i++) {\n      var m = arr[i];\n      if (!m || typeof m.id !== 'string' || typeof m.text !== 'string') continue;\n      out.push({\n        id: m.id,\n        text: m.text,\n        status: m.status === 'read' ? 'read' : 'new',\n        createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',\n        readAt: typeof m.readAt === 'string' ? m.readAt : ''\n      });\n    }\n    return out;\n  }\n\n  function startPolling() {\n    setInterval(function () {\n      if (document.hidden) return;   // 백그라운드에서는 쉬고, 복귀 시 즉시 갱신\n      refresh();\n      if (S.ops.length) flush();\n    }, CONFIG.POLL_MS);\n    document.addEventListener('visibilitychange', function () {\n      if (document.hidden) { persistOps(); return; }\n      refresh();\n      if (S.ops.length) scheduleFlush(0);\n    });\n    window.addEventListener('online', function () { if (S.ops.length) scheduleFlush(0); });\n    window.addEventListener('pageshow', function (e) { if (e && e.persisted) refresh(); }); // bfcache 복귀\n    window.addEventListener('pagehide', function () { persistOps(); persistDraft(); });\n  }\n\n  // ======================================================================\n  // 10. 참가자 동작\n  // ======================================================================\n  var lastSubmitAt = 0;\n  function submit() {\n    if (Date.now() - lastSubmitAt < 800) return;       // 더블탭 방지\n    var v = validateText(S.draft, false);\n    if (!v.ok) { S.formError = ERR[v.error]; render(); return; }\n    lastSubmitAt = Date.now();\n    var id = randId();\n    // 낙관적 업데이트: 서버 응답 전에 \"보낸 사연\"에 먼저 표시\n    S.sent.unshift({ id: id, text: v.text, at: new Date().toISOString(), status: 'pending', error: '' });\n    if (S.sent.length > CONFIG.MAX_SENT) S.sent.length = CONFIG.MAX_SENT;\n    persistSent();\n    enqueue('submit', { id: id, text: v.text, clientId: S.clientId });\n    S.draft = '';\n    S.formError = '';\n    persistDraft();\n    toast('보냈어요');\n    render();\n  }\n\n  function rewrite(id) {\n    var it = findSent(id);\n    if (!it) return;\n    S.draft = it.text;\n    S.sent.splice(S.sent.indexOf(it), 1);\n    persistSent();\n    persistDraft();\n    render();\n    try { R.textarea.focus(); } catch (e) { /* 무시 */ }\n  }\n\n  // ======================================================================\n  // 11. 진행자 동작\n  // ======================================================================\n  function toggleRead(id) {\n    var m = findVisible(id);\n    if (!m) return;\n    enqueue('setStatus', { id: id, status: m.status === 'read' ? 'new' : 'read' });\n    render();\n  }\n  function markRead(id) {\n    var m = findVisible(id);\n    if (m && m.status !== 'read') { enqueue('setStatus', { id: id, status: 'read' }); render(); }\n  }\n  function removeMsg(id) {\n    var ok = true;\n    try { ok = window.confirm('이 사연을 삭제할까요? 되돌릴 수 없어요.'); } catch (e) { ok = true; }\n    if (!ok) return;\n    if (S.player.id === id) stopPlayback(true);\n    enqueue('remove', { id: id });\n    render();\n  }\n\n  function guestLink() {\n    if (!IN_GAS) return location.href.split('#')[0].split('?')[0];\n    return S.appUrl || '';\n  }\n  function legacyCopy(text) {\n    var ta = document.createElement('textarea');\n    ta.value = text;\n    ta.setAttribute('readonly', '');\n    ta.style.position = 'fixed';\n    ta.style.opacity = '0';\n    document.body.appendChild(ta);\n    var ok = false;\n    try { ta.select(); ta.setSelectionRange(0, text.length); ok = document.execCommand('copy'); } catch (e) { ok = false; }\n    document.body.removeChild(ta);\n    return ok;\n  }\n  function copyLink() {\n    var link = guestLink();\n    if (!link) { toast('Code.gs의 APP_URL을 설정하세요.'); return; }\n    function fallback() {\n      if (legacyCopy(link)) toast('참가 링크를 복사했어요');\n      else { try { window.prompt('아래 링크를 복사하세요', link); } catch (e) { toast(link); } }\n    }\n    try {\n      if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {\n        navigator.clipboard.writeText(link).then(function () { toast('참가 링크를 복사했어요'); }, fallback);\n        return;\n      }\n    } catch (e) { /* 아래 폴백 */ }\n    fallback();\n  }\n  function leaveHost() {\n    stopPlayback(true);\n    store.del('hostKey');\n    store.del('hostList');\n    try { if (!IN_GAS && window.history && history.replaceState) history.replaceState(null, '', guestLink()); } catch (e) { /* 무시 */ }\n    S.role = 'guest';\n    S.hostKey = '';\n    S.authError = '';\n    S.ops = [];\n    S.inFlight = null;\n    loadRoleState();\n    mount();\n    render();\n    refresh();\n  }\n\n  // ======================================================================\n  // 12. 음성 엔진 (Web Audio)\n  // ======================================================================\n  var AC = window.AudioContext || window.webkitAudioContext;\n  var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;\n  var audio = { ctx: null, src: null, token: 0, decodeCtx: null, raw: {}, rawKeys: [], rendered: {}, renderedKeys: [] };\n\n  function cachePut(map, keys, key, val, max) {\n    if (!Object.prototype.hasOwnProperty.call(map, key)) keys.push(key);\n    map[key] = val;\n    while (keys.length > max) delete map[keys.shift()];\n  }\n\n  // 반드시 탭(사용자 제스처) 핸들러 안에서 동기적으로 호출 → iOS 오디오 잠금 해제\n  function ensureCtx() {\n    if (!AC) return null;\n    if (!audio.ctx) {\n      try { audio.ctx = new AC(); } catch (e) { return null; }\n    }\n    // iOS 17+: 무음 스위치가 켜져 있어도 재생되도록 세션을 playback으로(미지원이면 무시)\n    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* 무시 */ }\n    try {\n      if (audio.ctx.state !== 'running' && audio.ctx.resume) {\n        var p = audio.ctx.resume();\n        if (p && p.then) p.then(null, function () {});\n      }\n      // 1샘플 무음 재생(구형 iOS 잠금 해제 트릭)\n      var b = audio.ctx.createBuffer(1, 1, 22050);\n      var s = audio.ctx.createBufferSource();\n      s.buffer = b;\n      s.connect(audio.ctx.destination);\n      s.start(0);\n    } catch (e) { /* 무시 */ }\n    return audio.ctx;\n  }\n\n  function getDecodeCtx() {\n    if (audio.decodeCtx) return audio.decodeCtx;\n    // 24kHz 오프라인 컨텍스트로 디코딩하면 결과도 24kHz → 이후 연산량 절반\n    try { audio.decodeCtx = new OAC(1, 1, CONFIG.TTS_SR); } catch (e) { audio.decodeCtx = audio.ctx; }\n    return audio.decodeCtx;\n  }\n\n  function b64ToArrayBuffer(b64) {\n    var bin = window.atob(b64);\n    var u = new Uint8Array(bin.length);\n    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);\n    return u.buffer;\n  }\n\n  // decodeAudioData는 구형 Safari에서 콜백 형식만 지원 → 콜백 + Promise 둘 다 처리\n  function decodeAudio(ab) {\n    return new Promise(function (resolve, reject) {\n      var settled = false;\n      function ok(b) { if (!settled) { settled = true; resolve(b); } }\n      function bad() { if (!settled) { settled = true; reject(makeErr('DECODE_FAILED')); } }\n      try {\n        var p = getDecodeCtx().decodeAudioData(ab, ok, bad);\n        if (p && p.then) p.then(ok, bad);\n      } catch (e) { bad(); }\n    });\n  }\n\n  // 앞뒤 무음 제거(구글 TTS는 청크마다 앞뒤 여백이 있어 이어 붙이면 끊겨 들림)\n  function trimSilence(d, sr) {\n    var th = 0.01, margin = Math.round(sr * 0.03);\n    var s = 0, e = d.length - 1;\n    while (s < d.length && Math.abs(d[s]) < th) s++;\n    while (e > s && Math.abs(d[e]) < th) e--;\n    if (s >= e) return d;\n    return d.subarray(Math.max(0, s - margin), Math.min(d.length, e + margin));\n  }\n\n  // 텍스트 → 원본 음성 {sr, data(Float32 mono)}. 서버 TTS 청크를 디코딩해서 이어 붙인다.\n  function getRaw(text) {\n    if (Object.prototype.hasOwnProperty.call(audio.raw, text)) return Promise.resolve(audio.raw[text]);\n    return api('tts', { key: S.hostKey, text: text }).then(function (d) {\n      if (!d || !isArray(d.chunks) || !d.chunks.length) throw makeErr('TTS_FAILED');\n      var bufs = [];\n      // 순차 디코딩(동시에 하면 구형 iOS에서 실패하는 경우가 있음)\n      var chain = Promise.resolve();\n      for (var i = 0; i < d.chunks.length; i++) {\n        (function (b64) {\n          chain = chain.then(function () {\n            var ab;\n            try { ab = b64ToArrayBuffer(String(b64)); } catch (e) { throw makeErr('DECODE_FAILED'); }\n            return decodeAudio(ab).then(function (b) { bufs.push(b); });\n          });\n        })(d.chunks[i]);\n      }\n      return chain.then(function () {\n        var sr = bufs[0].sampleRate;\n        var gap = Math.round(sr * 0.12);\n        var parts = [];\n        var total = 0;\n        for (var j = 0; j < bufs.length; j++) {\n          var b = bufs[j];\n          // 스테레오면 모노로 다운믹스\n          var mono = new Float32Array(b.length);\n          for (var c = 0; c < b.numberOfChannels; c++) {\n            var ch = b.getChannelData(c);\n            for (var k = 0; k < b.length; k++) mono[k] += ch[k] / b.numberOfChannels;\n          }\n          var t = trimSilence(mono, sr);\n          parts.push(t);\n          total += t.length + (j < bufs.length - 1 ? gap : 0);\n        }\n        var data = new Float32Array(total);\n        var off = 0;\n        for (var p = 0; p < parts.length; p++) { data.set(parts[p], off); off += parts[p].length + gap; }\n        var raw = { sr: sr, data: data };\n        cachePut(audio.raw, audio.rawKeys, text, raw, CONFIG.RAW_CACHE);\n        return raw;\n      });\n    });\n  }\n\n  // --- DSP 유틸(순수 JS) ---\n  function reverseInPlace(d) {\n    for (var i = 0, j = d.length - 1; i < j; i++, j--) { var t = d[i]; d[i] = d[j]; d[j] = t; }\n  }\n  function bitcrush(d, bits, hold) {\n    var step = Math.pow(2, bits - 1), last = 0;\n    for (var i = 0; i < d.length; i++) {\n      if (i % hold === 0) last = Math.round(d[i] * step) / step;   // 샘플&홀드 + 양자화\n      d[i] = last;\n    }\n  }\n  function normalize(d, peak) {\n    var max = 0, i;\n    for (i = 0; i < d.length; i++) { var a = Math.abs(d[i]); if (a > max) max = a; }\n    if (max < 1e-4) return;\n    var g = peak / max;\n    for (i = 0; i < d.length; i++) d[i] *= g;\n  }\n\n  /*\n   * WSOLA 타임스트레치: 피치는 그대로 두고 길이만 factor배로.\n   * playbackRate만 바꾸면 피치와 속도가 같이 변하므로(다람쥐 효과),\n   *   1) 길이를 ratio/speed 배로 늘리고  2) playbackRate=ratio 로 재생\n   * 하면 피치는 ratio배, 길이는 1/speed배가 되어 둘을 독립 조절할 수 있다.\n   * 프레임 30ms, 50% 오버랩, ±6ms 범위에서 이전 프레임의 자연스러운 연속과 가장 닮은 위치를 고른다.\n   */\n  function timeStretch(x, factor, sr) {\n    var N = Math.max(256, Math.round(sr * 0.03));\n    if (N % 2) N++;\n    var Hs = N / 2;                 // 출력 홉\n    var Ha = Hs / factor;           // 입력 홉\n    var tol = Math.round(sr * 0.006);\n    var outLen = Math.ceil(x.length * factor);\n    var y = new Float32Array(outLen + N);\n    var w = new Float32Array(outLen + N);\n    var win = new Float32Array(N);\n    var i, k, d;\n    for (i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);\n    var prev = 0;\n    for (k = 0; ; k++) {\n      var op = k * Hs;\n      if (op >= outLen) break;\n      var nominal = Math.round(k * Ha);\n      if (nominal >= x.length) break;\n      var best = nominal;\n      if (k > 0) {\n        var target = prev + Hs;     // 이전 프레임을 그대로 이어갔다면 올 위치\n        var lo = Math.max(0, nominal - tol);\n        var hi = Math.min(x.length - N, nominal + tol);\n        if (target + N <= x.length && hi >= lo) {\n          var bestScore = -Infinity;\n          // 상호상관 최대 지점 탐색(연산량 절감을 위해 위치 2칸, 샘플 4칸 간격)\n          for (d = lo; d <= hi; d += 2) {\n            var s = 0;\n            for (i = 0; i < N; i += 4) s += x[target + i] * x[d + i];\n            if (s > bestScore) { bestScore = s; best = d; }\n          }\n        }\n      }\n      for (i = 0; i < N; i++) {\n        var xi = best + i;\n        if (xi >= x.length) break;\n        y[op + i] += x[xi] * win[i];\n        w[op + i] += win[i];\n      }\n      prev = best;\n    }\n    var out = new Float32Array(outLen);\n    for (i = 0; i < outLen; i++) out[i] = w[i] > 0.1 ? y[i] / w[i] : y[i];\n    return out;\n  }\n\n  // --- Web Audio 노드 체인 ---\n  function distCurve(k) {\n    var n = 2048, c = new Float32Array(n);\n    for (var i = 0; i < n; i++) { var x = i * 2 / n - 1; c[i] = (1 + k) * x / (1 + k * Math.abs(x)); }\n    return c;\n  }\n  function impulse(ctx, sec, decay) {\n    var len = Math.max(1, Math.round(ctx.sampleRate * sec));\n    var b = ctx.createBuffer(1, len, ctx.sampleRate);\n    var d = b.getChannelData(0);\n    for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);\n    return b;\n  }\n  // 입력을 dry/wet로 나눠 섞는 공통 구조\n  function wetDry(ctx, input, fxIn, fxOut, wet) {\n    var out = ctx.createGain();\n    var dg = ctx.createGain(); dg.gain.value = 1 - wet;\n    var wg = ctx.createGain(); wg.gain.value = wet;\n    input.connect(dg); dg.connect(out);\n    input.connect(fxIn); fxOut.connect(wg); wg.connect(out);\n    return out;\n  }\n  function addFx(ctx, input, fx) {\n    var wet = fx.wet === undefined ? 1 : fx.wet;\n    switch (fx.t) {\n      case 'lowpass': case 'highpass': case 'bandpass': {\n        var f = ctx.createBiquadFilter();\n        f.type = fx.t; f.frequency.value = fx.f; f.Q.value = fx.q || 0.707;\n        input.connect(f);\n        return f;\n      }\n      case 'dist': {\n        var ws = ctx.createWaveShaper();\n        ws.curve = distCurve(fx.k);\n        ws.oversample = '4x';\n        return wetDry(ctx, input, ws, ws, wet);\n      }\n      case 'ring': {\n        // 링 모듈레이션: 입력 × 사인파 → 로봇/금속성\n        var g = ctx.createGain(); g.gain.value = 0;\n        var osc = ctx.createOscillator(); osc.type = 'sine'; osc.frequency.value = fx.f;\n        osc.connect(g.gain); osc.start(0);\n        return wetDry(ctx, input, g, g, wet);\n      }\n      case 'vibrato': {\n        // 지연시간을 LFO로 흔들면 피치가 주기적으로 떨린다\n        var dl = ctx.createDelay(0.1); dl.delayTime.value = fx.depth * 1.5;\n        var lfo = ctx.createOscillator(); lfo.frequency.value = fx.rate;\n        var lg = ctx.createGain(); lg.gain.value = fx.depth;\n        lfo.connect(lg); lg.connect(dl.delayTime); lfo.start(0);\n        input.connect(dl);\n        return dl;\n      }\n      case 'echo': {\n        var de = ctx.createDelay(2); de.delayTime.value = fx.time;\n        var fb = ctx.createGain(); fb.gain.value = fx.fb;\n        de.connect(fb); fb.connect(de);\n        return wetDry(ctx, input, de, de, wet);\n      }\n      case 'reverb': {\n        var cv = ctx.createConvolver();\n        cv.buffer = impulse(ctx, fx.sec, 3);\n        return wetDry(ctx, input, cv, cv, wet);\n      }\n      default:\n        return input;\n    }\n  }\n  function fxTail(fx) {\n    var t = 0;\n    for (var i = 0; i < fx.length; i++) {\n      if (fx[i].t === 'echo') t = Math.max(t, Math.min(3, fx[i].time * 10));\n      if (fx[i].t === 'reverb') t = Math.max(t, fx[i].sec);\n    }\n    return t;\n  }\n  function renderOffline(octx) {\n    return new Promise(function (resolve, reject) {\n      var settled = false;\n      octx.oncomplete = function (e) { if (!settled) { settled = true; resolve(e.renderedBuffer); } };\n      try {\n        var p = octx.startRendering();\n        if (p && p.then) p.then(function (b) { if (!settled) { settled = true; resolve(b); } },\n          function () { if (!settled) { settled = true; reject(makeErr('RENDER_FAILED')); } });\n      } catch (e) { if (!settled) { settled = true; reject(makeErr('RENDER_FAILED')); } }\n    });\n  }\n\n  // 원본 음성 + 프리셋 → 변조된 {sr, data}\n  function renderVoice(raw, preset, tune) {\n    var key = preset.id + '|' + tune.pitch + '|' + tune.speed;\n    var cacheKey = key + '|' + raw.data.length + '|' + raw.sr;\n    var hit = audio.rendered[cacheKey];\n    if (hit && hit.raw === raw) return Promise.resolve(hit.out);\n    return new Promise(function (resolve) { setTimeout(resolve, 20); }).then(function () { // UI가 \"변조 중\"을 먼저 그리도록 양보\n      var sr = raw.sr;\n      var data = new Float32Array(raw.data);   // 캐시 원본 보호용 복사\n      if (preset.reverse) reverseInPlace(data);\n      if (preset.crush) bitcrush(data, preset.crush.bits, preset.crush.hold);\n      var semis = (preset.semis || 0) + tune.pitch;\n      var ratio = Math.pow(2, semis / 12);\n      var speed = (preset.speed || 1) * tune.speed;\n      var stretch = ratio / speed;\n      if (Math.abs(stretch - 1) > 0.01) data = timeStretch(data, stretch, sr);\n\n      var fx = preset.fx || [];\n      var outLen = Math.ceil(data.length / ratio + fxTail(fx) * sr) + 1;\n      var octx;\n      try { octx = new OAC(1, outLen, sr); } catch (e) { throw makeErr('RENDER_FAILED', String(e && e.message)); }\n      var buf = octx.createBuffer(1, data.length, sr);\n      buf.getChannelData(0).set(data);\n      var src = octx.createBufferSource();\n      src.buffer = buf;\n      src.playbackRate.value = ratio;\n      var node = src;\n      for (var i = 0; i < fx.length; i++) node = addFx(octx, node, fx[i]);\n      node.connect(octx.destination);\n      src.start(0);\n      return renderOffline(octx).then(function (rb) {\n        var out = new Float32Array(rb.getChannelData(0));\n        normalize(out, 0.89);   // 디스토션 등으로 바뀐 음량을 맞춤\n        var res = { sr: rb.sampleRate, data: out };\n        cachePut(audio.rendered, audio.renderedKeys, cacheKey, { raw: raw, out: res }, CONFIG.RENDER_CACHE);\n        return res;\n      });\n    });\n  }\n\n  function setPlayer(p) {\n    S.player = {\n      status: p.status || 'idle', id: p.id === undefined ? null : p.id, text: p.text || '',\n      label: p.label || '', error: p.error || '', canFallback: !!p.canFallback\n    };\n    render();\n  }\n\n  function stopPlayback(silent) {\n    audio.token++;   // 진행 중인 비동기 작업 결과를 무효화\n    if (audio.src) {\n      audio.src.onended = null;\n      try { audio.src.stop(0); } catch (e) { /* 이미 끝남 */ }\n      try { audio.src.disconnect(); } catch (e) { /* 무시 */ }\n      audio.src = null;\n    }\n    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { /* 무시 */ }\n    if (!silent) setPlayer({ status: 'idle' });\n  }\n\n  function hasSpeech() {\n    return !!(window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function');\n  }\n\n  // 탭 핸들러에서 호출. text: 읽을 내용, id: 사연 ID(즉석 읽기면 null)\n  function play(text, id) {\n    stopPlayback(true);\n    var token = audio.token;\n    var preset = getPreset(S.presetId);\n    var tune = { pitch: S.tune.pitch, speed: S.tune.speed };\n    var ctx = ensureCtx();                     // 제스처 안에서 동기 호출(중요)\n    var base = { id: id, text: text, label: preset.name };\n    if (!ctx || !OAC) {\n      setPlayer({ status: 'error', id: id, text: text, label: preset.name, error: ERR.NO_AUDIO, canFallback: hasSpeech() });\n      return;\n    }\n    setPlayer({ status: 'loading', id: id, text: text, label: preset.name });\n    getRaw(text).then(function (raw) {\n      if (token !== audio.token) return null;\n      setPlayer({ status: 'rendering', id: base.id, text: base.text, label: base.label });\n      return renderVoice(raw, preset, tune);\n    }).then(function (res) {\n      if (!res || token !== audio.token) return;\n      var b = ctx.createBuffer(1, res.data.length, res.sr);\n      b.getChannelData(0).set(res.data);\n      var src = ctx.createBufferSource();\n      src.buffer = b;\n      src.connect(ctx.destination);\n      src.onended = function () {\n        if (token !== audio.token) return;\n        audio.src = null;\n        setPlayer({ status: 'idle' });\n        if (id && S.autoRead) markRead(id);\n      };\n      audio.src = src;\n      src.start(0);\n      setPlayer({ status: 'playing', id: base.id, text: base.text, label: base.label });\n    }).then(null, function (err) {\n      if (token !== audio.token) return;\n      setPlayer({ status: 'error', id: base.id, text: base.text, label: base.label, error: errMsg(err), canFallback: hasSpeech() });\n    });\n  }\n\n  // 폴백: 기기 내장 TTS. 오디오 스트림을 가로챌 수 없어서 피치/속도만 적용된다.\n  // iOS는 speak()도 제스처 안에서만 허용 → \"기기 음성으로 듣기\" 버튼을 한 번 더 누르게 한다.\n  function speakFallback() {\n    var p = S.player;\n    if (!hasSpeech()) { setPlayer({ status: 'error', id: p.id, text: p.text, label: p.label, error: ERR.NO_SPEECH }); return; }\n    stopPlayback(true);\n    var token = audio.token;\n    var preset = getPreset(S.presetId);\n    var semis = (preset.semis || 0) + S.tune.pitch;\n    try {\n      var u = new window.SpeechSynthesisUtterance(preset.reverse ? p.text.split('').reverse().join('') : p.text);\n      u.lang = 'ko-KR';\n      u.pitch = clamp(1 + semis / 12, 0.1, 2);\n      u.rate = clamp((preset.speed || 1) * S.tune.speed, 0.5, 2);\n      var voices = window.speechSynthesis.getVoices() || [];\n      for (var i = 0; i < voices.length; i++) {\n        if (/^ko/i.test(voices[i].lang)) { u.voice = voices[i]; break; }\n      }\n      var id = p.id;\n      u.onend = function () {\n        if (token !== audio.token) return;\n        setPlayer({ status: 'idle' });\n        if (id && S.autoRead) markRead(id);\n      };\n      u.onerror = function () {\n        if (token !== audio.token) return;\n        setPlayer({ status: 'error', id: id, text: p.text, label: p.label, error: ERR.NO_SPEECH });\n      };\n      window.speechSynthesis.cancel();\n      window.speechSynthesis.speak(u);\n      setPlayer({ status: 'speaking', id: id, text: p.text, label: preset.name + ' · 기기 음성' });\n    } catch (e) {\n      setPlayer({ status: 'error', id: p.id, text: p.text, label: p.label, error: ERR.NO_SPEECH });\n    }\n  }\n\n  // ======================================================================\n  // 13. DOM 헬퍼 — innerHTML 없이 요소 생성. 문자열은 전부 텍스트 노드로 들어간다.\n  // ======================================================================\n  function h(tag, props, children) {\n    var el = document.createElement(tag);\n    if (props) {\n      for (var k in props) {\n        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;\n        var v = props[k];\n        if (v === null || v === undefined || v === false) continue;\n        if (k === 'text') el.textContent = v;\n        else if (k === 'class') el.className = v;\n        else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v);\n        else el.setAttribute(k, v === true ? '' : String(v));\n      }\n    }\n    add(el, children);\n    return el;\n  }\n  function add(el, c) {\n    if (c === null || c === undefined || c === false) return;\n    if (isArray(c)) { for (var i = 0; i < c.length; i++) add(el, c[i]); return; }\n    if (typeof c === 'string' || typeof c === 'number') {\n      var span = document.createElement('span');\n      span.textContent = String(c);\n      el.appendChild(span);\n      return;\n    }\n    el.appendChild(c);\n  }\n  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }\n\n  // ======================================================================\n  // 14. 마운트(정적 골격 1회 생성) — 입력창은 다시 만들지 않아야 포커스/커서가 유지된다\n  // ======================================================================\n  function mount() {\n    clear(R.root);\n    // 역할이 바뀌면(진행자 → 참가자) body에 붙은 플레이어도 정리\n    if (R.player && R.player.parentNode) R.player.parentNode.removeChild(R.player);\n    if (S.role === 'host') mountHost(); else mountGuest();\n  }\n\n  function mountGuest() {\n    R.textarea = h('textarea', {\n      class: 'field', id: 'msg', maxlength: CONFIG.MAX_TEXT, rows: 6,\n      placeholder: '예) 사실 그때 그 말, 정말 고마웠어요.', 'aria-label': '사연 내용',\n      oninput: function () {\n        S.draft = R.textarea.value;\n        S.formError = '';\n        persistDraft();      // 매 입력마다 임시 저장 → 실수로 닫아도 복구\n        render();\n      }\n    });\n    R.counter = h('span', { 'class': 'meta', id: 'counter' });\n    R.formError = h('p', { 'class': 'err', id: 'form-error', role: 'alert' });\n    R.sendBtn = h('button', { 'class': 'btn btn-primary btn-block', id: 'send', type: 'button', text: '보내기', onclick: submit });\n    R.sync = h('p', { 'class': 'meta', id: 'sync' });\n    R.sentList = h('ul', { 'class': 'list', id: 'sent-list' });\n    R.sentSection = h('section', { 'class': 'sec' }, [\n      h('div', { 'class': 'sec-h' }, [\n        h('h2', { 'class': 'sec-t', text: '내가 보낸 사연' }),\n        h('button', { 'class': 'btn btn-ghost muted btn-sm', type: 'button', text: '기록 지우기', onclick: function () {\n          var ok = true;\n          try { ok = window.confirm('이 기기에 남은 보낸 기록을 지울까요? (서버의 사연은 지워지지 않아요)'); } catch (e) { ok = true; }\n          if (!ok) return;\n          var keep = [];\n          for (var i = 0; i < S.sent.length; i++) if (S.sent[i].status === 'pending') keep.push(S.sent[i]);\n          S.sent = keep;\n          persistSent();\n          render();\n        } })\n      ]),\n      R.sentList,\n      h('p', { 'class': 'meta', text: '이 목록은 이 기기에만 저장돼요. 이름이나 기기 정보는 서버에 남지 않아요.' })\n    ]);\n    add(R.root, [\n      h('div', { 'class': 'top' }, [h('span', { 'class': 'eyebrow', text: '익명 · 로그인 없음' })]),\n      h('h1', { 'class': 'title', text: '마음의 소리함' }),\n      h('p', { 'class': 'lead', text: '하고 싶은 말을 적어 보내세요. 보낸 사람은 남지 않고, 진행자가 변조된 목소리로 읽어 드려요.' }),\n      R.textarea,\n      h('div', { 'class': 'row' }, [R.sync, R.counter]),\n      R.formError,\n      R.sendBtn,\n      R.sentSection\n    ]);\n  }\n\n  function mountHost() {\n    var i;\n    R.stats = h('p', { 'class': 'lead', id: 'stats' });\n    R.syncLine = h('p', { 'class': 'meta', id: 'host-sync' });\n\n    // 프리셋 버튼(정적) — render에서 선택 상태만 바꾼다\n    R.presetBtns = [];\n    var grid = h('div', { 'class': 'presets', id: 'presets', role: 'group', 'aria-label': '목소리 선택' });\n    for (i = 0; i < PRESETS.length; i++) {\n      (function (p) {\n        var b = h('button', { 'class': 'preset', type: 'button', 'data-preset': p.id, onclick: function () {\n          S.presetId = p.id; persistPrefs(); render();\n        } }, [h('b', { text: p.name }), h('span', { text: p.desc })]);\n        R.presetBtns.push(b);\n        grid.appendChild(b);\n      })(PRESETS[i]);\n    }\n\n    R.pitch = h('input', { type: 'range', id: 'pitch', min: -6, max: 6, step: 1, oninput: function () {\n      S.tune.pitch = parseInt(R.pitch.value, 10) || 0; persistPrefs(); render();\n    } });\n    R.pitchOut = h('output', { 'for': 'pitch' });\n    R.speed = h('input', { type: 'range', id: 'speed', min: 0.7, max: 1.4, step: 0.05, oninput: function () {\n      var v = parseFloat(R.speed.value);\n      S.tune.speed = isNaN(v) ? 1 : clamp(v, 0.7, 1.4); persistPrefs(); render();\n    } });\n    R.speedOut = h('output', { 'for': 'speed' });\n    R.autoRead = h('input', { type: 'checkbox', id: 'auto-read', onchange: function () {\n      S.autoRead = !!R.autoRead.checked; persistPrefs(); render();\n    } });\n\n    R.segBtns = [];\n    var seg = h('div', { 'class': 'seg', role: 'group', 'aria-label': '사연 필터' });\n    var segs = [['new', '새 사연'], ['read', '읽음'], ['all', '전체']];\n    for (i = 0; i < segs.length; i++) {\n      (function (s) {\n        var b = h('button', { type: 'button', 'data-filter': s[0], onclick: function () { S.filter = s[0]; persistPrefs(); render(); } });\n        R.segBtns.push({ el: b, key: s[0], label: s[1] });\n        seg.appendChild(b);\n      })(segs[i]);\n    }\n    R.list = h('ul', { 'class': 'list', id: 'msg-list' });\n\n    R.free = h('textarea', { 'class': 'field short', id: 'free', maxlength: CONFIG.MAX_TEXT, rows: 3,\n      placeholder: '쪽지로 받은 사연을 직접 입력해서 읽을 수도 있어요.', 'aria-label': '즉석 읽기' });\n    var freeBtn = h('button', { 'class': 'btn btn-block', type: 'button', id: 'free-play', text: '이 목소리로 읽기', onclick: function () {\n      var v = validateText(R.free.value, true);\n      if (!v.ok) { toast(ERR[v.error]); return; }\n      play(v.text, null);\n    } });\n\n    // 하단 플레이어\n    R.playerTitle = h('b');\n    R.playerSub = h('span');\n    R.stopBtn = h('button', { 'class': 'btn btn-sm', type: 'button', id: 'stop', text: '정지', onclick: function () { stopPlayback(false); } });\n    R.fallbackBtn = h('button', { 'class': 'btn btn-primary btn-sm', type: 'button', id: 'fallback', text: '기기 음성으로 듣기', onclick: speakFallback });\n    R.closeBtn = h('button', { 'class': 'btn btn-ghost muted btn-sm', type: 'button', text: '닫기', onclick: function () { stopPlayback(false); } });\n    R.player = h('div', { 'class': 'player', id: 'player', role: 'status', 'aria-live': 'polite' }, [\n      h('div', { 'class': 'player-in' }, [h('div', { 'class': 'player-txt' }, [R.playerTitle, R.playerSub]), R.fallbackBtn, R.stopBtn, R.closeBtn])\n    ]);\n\n    R.authMsg = h('p', { 'class': 'lead danger', id: 'auth-msg' });\n    R.authPanel = h('section', { id: 'auth' }, [\n      R.authMsg,\n      h('p', { 'class': 'meta', text: '진행자 링크(#host=키)를 다시 확인하세요. Code.gs의 HOST_KEY와 같아야 해요.' }),\n      h('button', { 'class': 'btn btn-block', type: 'button', text: '참가자 화면으로', onclick: leaveHost })\n    ]);\n\n    R.hostMain = h('div', { id: 'host-main' }, [\n      R.stats,\n      h('section', { 'class': 'sec' }, [\n        h('div', { 'class': 'sec-h' }, [\n          h('h2', { 'class': 'sec-t', text: '목소리' }),\n          h('button', { 'class': 'btn btn-ghost btn-sm', type: 'button', id: 'preview', text: '미리 듣기', onclick: function () {\n            play('안녕하세요. 마음의 소리함입니다. 지금부터 사연을 읽어 드릴게요.', null);\n          } })\n        ]),\n        grid,\n        h('div', { 'class': 'ctl' }, [h('label', { 'for': 'pitch', text: '피치 조절' }), R.pitch, R.pitchOut]),\n        h('div', { 'class': 'ctl' }, [h('label', { 'for': 'speed', text: '속도 조절' }), R.speed, R.speedOut]),\n        h('label', { 'class': 'switch', 'for': 'auto-read' }, [h('span', { text: '다 읽으면 자동으로 읽음 처리' }), R.autoRead])\n      ]),\n      h('section', { 'class': 'sec' }, [h('div', { 'class': 'sec-h' }, [h('h2', { 'class': 'sec-t', text: '사연' }), R.syncLine]), seg, R.list]),\n      h('section', { 'class': 'sec' }, [h('h2', { 'class': 'sec-t sec-h', text: '즉석 읽기' }), R.free, freeBtn])\n    ]);\n\n    add(R.root, [\n      h('div', { 'class': 'top' }, [\n        h('span', { 'class': 'eyebrow', text: '진행자 모드' }),\n        h('div', { 'class': 'top-actions' }, [\n          h('button', { 'class': 'btn btn-ghost btn-sm', type: 'button', id: 'copy-link', text: '참가 링크 복사', onclick: copyLink }),\n          h('button', { 'class': 'btn btn-ghost muted btn-sm', type: 'button', id: 'leave', text: '나가기', onclick: function () {\n            var ok = true;\n            try { ok = window.confirm('진행자 모드를 끌까요? 다시 들어오려면 진행자 링크가 필요해요.'); } catch (e) { ok = true; }\n            if (ok) leaveHost();\n          } })\n        ])\n      ]),\n      h('h1', { 'class': 'title', text: '마음의 소리함' }),\n      R.authPanel,\n      R.hostMain\n    ]);\n    document.body.appendChild(R.player);\n  }\n\n  // ======================================================================\n  // 15. 렌더 — 상태 → DOM\n  // ======================================================================\n  function render() {\n    if (!R.root || !R.mounted) return;\n    if (S.role === 'host') renderHost(); else renderGuest();\n  }\n\n  var GUEST_STATUS = { pending: '전송 중', sent: '도착', read: '진행자가 읽었어요', failed: '전송 실패' };\n\n  function renderGuest() {\n    if (R.textarea.value !== S.draft) R.textarea.value = S.draft;\n    R.counter.textContent = S.draft.length + ' / ' + CONFIG.MAX_TEXT;\n    R.formError.textContent = S.formError;\n    R.formError.hidden = !S.formError;\n    R.sendBtn.disabled = !normalizeText(S.draft);\n\n    var n = S.ops.length;\n    R.sync.textContent = n ? (S.syncError ? '전송 대기 ' + n + '건 · ' + S.syncError : '전송 중… ' + n + '건') : '';\n    R.sync.className = 'meta' + (S.syncError && n ? ' danger' : '');\n\n    clear(R.sentList);\n    R.sentSection.hidden = !S.sent.length;\n    for (var i = 0; i < S.sent.length; i++) {\n      (function (it) {\n        var label = GUEST_STATUS[it.status] || '';\n        if (it.status === 'pending' && S.syncError) label = '전송 대기';\n        var dotCls = 'dot' + (it.status === 'read' ? ' on' : (it.status === 'failed' ? ' bad' : ''));\n        R.sentList.appendChild(h('li', { 'class': 'item', 'data-id': it.id, 'data-status': it.status }, [\n          h('p', { 'class': 'item-text', text: it.text }),\n          h('div', { 'class': 'item-foot' }, [\n            h('span', { 'class': 'badge' }, [h('i', { 'class': dotCls }), label + ' · ' + fmtTime(it.at)]),\n            it.status === 'failed' ? h('div', { 'class': 'actions' }, [\n              h('button', { 'class': 'btn btn-sm', type: 'button', text: '고쳐서 다시 쓰기', onclick: function () { rewrite(it.id); } })\n            ]) : null\n          ]),\n          it.status === 'failed' && it.error ? h('p', { 'class': 'err', text: it.error }) : null\n        ]));\n      })(S.sent[i]);\n    }\n  }\n\n  function playerText(p) {\n    switch (p.status) {\n      case 'loading': return '음성 받아오는 중…';\n      case 'rendering': return '목소리 변조 중…';\n      case 'playing': return '재생 중';\n      case 'speaking': return '재생 중';\n      case 'error': return p.error || '재생 실패';\n      default: return '';\n    }\n  }\n\n  function renderHost() {\n    var i;\n    R.authPanel.hidden = !S.authError;\n    R.hostMain.hidden = !!S.authError;\n    R.player.hidden = S.player.status === 'idle' || !!S.authError;\n    if (S.authError) { R.authMsg.textContent = S.authError; return; }\n\n    var msgs = visibleMessages();\n    var nNew = 0, nRead = 0;\n    for (i = 0; i < msgs.length; i++) { if (msgs[i].status === 'read') nRead++; else nNew++; }\n    R.stats.textContent = S.loaded ? ('새 사연 ' + nNew + ' · 읽음 ' + nRead) : '사연을 불러오는 중…';\n\n    var syncTxt = '';\n    if (S.ops.length) syncTxt = S.syncError ? '저장 대기 ' + S.ops.length + '건' : '저장 중…';\n    else if (S.loadError) syncTxt = S.loadError;\n    else if (S.lastSync) syncTxt = '15초마다 갱신 · ' + fmtTime(new Date(S.lastSync).toISOString());\n    R.syncLine.textContent = syncTxt;\n    R.syncLine.className = 'meta' + ((S.loadError && !S.ops.length) || S.syncError ? ' danger' : '');\n\n    for (i = 0; i < R.presetBtns.length; i++) {\n      var b = R.presetBtns[i];\n      b.setAttribute('aria-pressed', b.getAttribute('data-preset') === S.presetId ? 'true' : 'false');\n    }\n    if (String(R.pitch.value) !== String(S.tune.pitch)) R.pitch.value = S.tune.pitch;\n    if (Math.abs(parseFloat(R.speed.value) - S.tune.speed) > 1e-6) R.speed.value = S.tune.speed;\n    R.pitchOut.textContent = (S.tune.pitch > 0 ? '+' : '') + S.tune.pitch;\n    R.speedOut.textContent = S.tune.speed.toFixed(2) + 'x';\n    R.autoRead.checked = S.autoRead;\n\n    for (i = 0; i < R.segBtns.length; i++) {\n      var sb = R.segBtns[i];\n      var cnt = sb.key === 'new' ? nNew : (sb.key === 'read' ? nRead : msgs.length);\n      sb.el.textContent = sb.label + ' ' + cnt;\n      sb.el.setAttribute('aria-pressed', S.filter === sb.key ? 'true' : 'false');\n    }\n\n    // 필터 + 정렬: 새 사연은 먼저 온 순서(진행 순서), 읽음은 최근 읽은 순서\n    var shown = [];\n    for (i = 0; i < msgs.length; i++) {\n      if (S.filter === 'all' || (S.filter === 'read') === (msgs[i].status === 'read')) shown.push(msgs[i]);\n    }\n    shown.sort(function (a, b2) {\n      if (S.filter === 'read') return (b2.readAt || '') < (a.readAt || '') ? -1 : 1;\n      return (a.createdAt || '') < (b2.createdAt || '') ? -1 : ((a.createdAt || '') > (b2.createdAt || '') ? 1 : 0);\n    });\n\n    clear(R.list);\n    if (!shown.length) {\n      R.list.appendChild(h('li', { 'class': 'empty', text: !S.loaded ? '불러오는 중…' :\n        (S.filter === 'new' ? '새 사연이 없어요. 참가 링크를 공유해 보세요.' : '해당하는 사연이 없어요.') }));\n    }\n    var p = S.player;\n    var busy = p.status === 'loading' || p.status === 'rendering' || p.status === 'playing' || p.status === 'speaking';\n    for (i = 0; i < shown.length; i++) {\n      (function (m) {\n        var mine = busy && p.id === m.id;\n        R.list.appendChild(h('li', { 'class': 'item', 'data-id': m.id, 'data-status': m.status }, [\n          h('p', { 'class': 'item-text', text: m.text }),\n          h('div', { 'class': 'item-foot' }, [\n            h('span', { 'class': 'badge' }, [h('i', { 'class': 'dot' + (m.status === 'read' ? '' : ' on') }), fmtTime(m.createdAt)]),\n            h('div', { 'class': 'actions' }, [\n              h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', 'data-act': 'play', text: mine ? '정지' : '재생',\n                onclick: function () { if (mine) stopPlayback(false); else play(m.text, m.id); } }),\n              h('button', { 'class': 'btn btn-sm', type: 'button', 'data-act': 'toggle', text: m.status === 'read' ? '안 읽음' : '읽음',\n                onclick: function () { toggleRead(m.id); } }),\n              h('button', { 'class': 'btn btn-sm btn-ghost muted', type: 'button', 'data-act': 'remove', text: '삭제', 'aria-label': '사연 삭제',\n                onclick: function () { removeMsg(m.id); } })\n            ])\n          ])\n        ]));\n      })(shown[i]);\n    }\n\n    R.player.setAttribute('data-status', p.status);\n    R.playerTitle.textContent = playerText(p);\n    R.playerSub.textContent = p.label + (p.text ? ' · ' + p.text : '');\n    R.stopBtn.hidden = !busy;\n    R.fallbackBtn.hidden = !(p.status === 'error' && p.canFallback);\n    R.closeBtn.hidden = p.status !== 'error';\n  }\n\n  // ======================================================================\n  // 16. 부팅\n  // ======================================================================\n  function readLocation(cb) {\n    if (IN_GAS && google.script.url && google.script.url.getLocation) {\n      try {\n        google.script.url.getLocation(function (loc) {\n          cb(parseParams((loc && loc.hash) || ''), (loc && loc.parameter) || {});\n        });\n        return;\n      } catch (e) { /* 아래 기본 경로 */ }\n    }\n    cb(parseParams(location.hash.replace(/^#/, '')), parseParams(location.search.replace(/^\\?/, '')));\n  }\n\n  function validOp(o) {\n    if (!o || typeof o !== 'object' || !o.arg || typeof o.arg !== 'object' || typeof o.arg.id !== 'string') return false;\n    if (S.role === 'guest') return o.fn === 'submit';\n    return o.fn === 'setStatus' || o.fn === 'remove';\n  }\n\n  // 역할별 저장본 복구(dirty 플래그가 있을 때만)\n  function loadRoleState() {\n    var restored = 0;\n    var saved = store.get('ops.' + S.role, null);\n    S.ops = [];\n    if (saved && saved.dirty && isArray(saved.ops)) {\n      for (var i = 0; i < saved.ops.length; i++) {\n        if (validOp(saved.ops[i])) { saved.ops[i].retried = false; S.ops.push(saved.ops[i]); }\n      }\n      restored = S.ops.length;\n    }\n    if (S.role === 'guest') {\n      var d = store.get('draft', null);\n      S.draft = (d && d.dirty && typeof d.text === 'string') ? d.text.slice(0, CONFIG.MAX_TEXT) : '';\n      var sent = store.get('sent', []);\n      S.sent = [];\n      if (isArray(sent)) {\n        for (var j = 0; j < sent.length; j++) {\n          var s = sent[j];\n          if (s && typeof s.id === 'string' && typeof s.text === 'string' && GUEST_STATUS[s.status]) S.sent.push(s);\n        }\n      }\n      // \"전송 중\" 상태인데 큐에 없는 사연(저장 도중 종료 등)은 다시 큐에 넣는다. 서버가 ID로 중복 제거.\n      for (var k = 0; k < S.sent.length; k++) {\n        var it = S.sent[k];\n        if (it.status !== 'pending') continue;\n        var queued = false;\n        for (var q = 0; q < S.ops.length; q++) if (S.ops[q].arg.id === it.id) queued = true;\n        if (!queued) { S.ops.push({ opId: randId(), fn: 'submit', arg: { id: it.id, text: it.text, clientId: S.clientId }, retried: false }); restored++; }\n      }\n      if (S.draft) toast('작성 중이던 글을 복구했어요');\n    }\n    if (S.role === 'host') {\n      var cached = store.get('hostList', null);\n      if (cached && isArray(cached.messages)) {\n        S.messages = sanitizeMessages(cached.messages);\n        S.loaded = true;\n        S.lastSync = typeof cached.ts === 'number' ? cached.ts : 0;\n      }\n    }\n    if (restored) {\n      persistOps();\n      toast('저장되지 않은 작업 ' + restored + '건을 이어서 보낼게요');\n    }\n    return restored;\n  }\n\n  function boot() {\n    R.root = document.getElementById('app');\n    R.toast = document.getElementById('toast');\n\n    var cid = store.get('clientId', '');\n    if (typeof cid !== 'string' || !ID_RE.test(cid)) { cid = randId(); store.set('clientId', cid); }\n    S.clientId = cid;\n\n    var prefs = store.get('prefs', null);\n    if (prefs && typeof prefs === 'object') {\n      if (typeof prefs.presetId === 'string') S.presetId = getPreset(prefs.presetId).id;\n      if (prefs.tune && typeof prefs.tune === 'object') {\n        S.tune.pitch = clamp(parseInt(prefs.tune.pitch, 10) || 0, -6, 6);\n        var sp = parseFloat(prefs.tune.speed);\n        S.tune.speed = isNaN(sp) ? 1 : clamp(sp, 0.7, 1.4);\n      }\n      if (typeof prefs.autoRead === 'boolean') S.autoRead = prefs.autoRead;\n      if (prefs.filter === 'new' || prefs.filter === 'read' || prefs.filter === 'all') S.filter = prefs.filter;\n    }\n\n    readLocation(function (hashP, queryP) {\n      // 진행자 키는 #host= 로 받는다(해시는 서버로 전송되지 않아 GitHub 로그/Referer에 남지 않음).\n      var key = hashP.host || queryP.host || '';\n      if (key) store.set('hostKey', key);\n      else key = store.get('hostKey', '');\n      if (typeof key === 'string' && key.length >= 16 && key.length <= 128) {\n        S.role = 'host';\n        S.hostKey = key;\n      } else if (key) {\n        S.role = 'host';\n        S.authError = ERR.FORBIDDEN;\n        store.del('hostKey');\n      }\n\n      loadRoleState();\n      mount();\n      R.mounted = true;\n      render();\n      refresh();\n      if (S.ops.length) scheduleFlush(0);\n      startPolling();\n\n      if (S.role === 'host' && IN_GAS) {\n        api('info', {}).then(function (d) { S.appUrl = (d && typeof d.appUrl === 'string') ? d.appUrl : ''; }, function () {});\n      }\n    });\n  }\n\n  // 예기치 못한 스크립트 오류도 사용자에게 알린다(화면이 조용히 멈추는 것 방지)\n  window.addEventListener('error', function (e) {\n    if (e && e.message && R.toast) toast('오류: ' + e.message);\n  });\n\n  try { boot(); }\n  catch (e) {\n    var app = document.getElementById('app');\n    if (app) { app.textContent = '앱을 시작하지 못했어요: ' + (e && e.message); }\n  }\n})();\n</script>\n</body>\n</html>\n";
