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
/*@@INDEX_HTML@@*/
