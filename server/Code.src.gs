/**
 * 마음의 소리함 — Google Apps Script TTS 중계 서버 (V8 런타임)
 *
 * 역할은 하나: 브라우저가 CORS 때문에 직접 받을 수 없는 구글 번역 TTS(mp3)를 대신 받아 base64로 넘긴다.
 * 사연은 저장하지 않는다 → 스프레드시트, 설정값 없음. 이 파일을 통째로 붙여넣고 배포만 하면 끝.
 *
 * 배포: 배포 → 새 배포 → 유형 "웹 앱", 실행 사용자 "나", 액세스 권한 "모든 사용자"
 * 업데이트: 배포 관리 → (연필) 편집 → 버전 "새 버전" → 배포   ← URL 유지. "새 배포"를 또 누르면 URL이 바뀜!
 *
 * API: POST 본문 {"fn": "tts", "arg": {"text": "...", "clientId": "..."}}
 *      응답 {"ok": true, "data": {"mime": "audio/mpeg", "chunks": ["base64", ...]}}
 *           {"ok": false, "error": "CODE", "message": "..."}
 *
 * 함수명이 _ 로 끝나면 google.script.run 으로 호출할 수 없는 비공개 함수다(GAS 규칙).
 * 이 파일은 tools/build-gas.js 가 index.html 을 INDEX_HTML 상수로 넣어서 만든다.
 */

var LIMITS = {
  MAX_BODY: 5000,          // 요청 본문 최대 길이(문자)
  MAX_TEXT: 300,           // 최대 글자 수
  MAX_LINES: 20,           // 최대 줄 수
  RATE_WINDOW_SEC: 600,    // 레이트리밋 창(10분)
  RATE_PER_CLIENT: 40,     // 기기당 10분에 40번 TTS 요청(캐시 적중은 안 셈)
  RATE_GLOBAL: 1500,       // 전체 10분에 1500번(clientId 위조 대비, UrlFetch 일일 한도 보호)
  TTS_CHUNK: 180,          // 구글 번역 TTS는 요청당 약 200자 제한 → 180자로 분할
  TTS_MAX_CHUNKS: 4,
  TTS_CACHE_SEC: 21600     // TTS 결과 캐시 6시간
};

var ID_RE = /^[a-z0-9]{8,40}$/;
var CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
var LETTER_RE = /[\p{L}\p{N}]/u;                              // TTS로 읽을 글자가 있는지

// ============================================================================
// 1. 진입점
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

/** (선택) 에디터에서 실행: 외부 요청 권한 승인 + TTS 서버가 살아 있는지 확인 */
function setup() {
  try {
    var code = UrlFetchApp.fetch(ttsUrl_('테스트', 0, 1), { muteHttpExceptions: true }).getResponseCode();
    Logger.log((code === 200 ? '✓' : '✗') + ' TTS 서버 응답 HTTP ' + code);
  } catch (x) {
    Logger.log('✗ TTS 서버 요청 실패: ' + x.message);
  }
}

// ============================================================================
// 2. 라우팅 / 에러 봉투
// ============================================================================
var ROUTES_ = {
  tts: tts_,
  ping: function () { return { pong: true }; }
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
// 3. 검증 / 레이트리밋
// ============================================================================
function normalizeText_(v, max) {
  if (typeof v !== 'string') throw err_('TEXT_EMPTY', '내용이 비었어요');
  var t = v.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(CONTROL_RE, '')
    .trim().replace(/\n{3,}/g, '\n\n');
  if (!t) throw err_('TEXT_EMPTY', '내용이 비었어요');
  if (t.length > max) throw err_('TEXT_TOO_LONG', max + '자를 넘었어요');
  if (t.split('\n').length > LIMITS.MAX_LINES) throw err_('TOO_MANY_LINES', '줄이 너무 많아요');
  return t;
}

/**
 * 기기당 + 전체 레이트리밋(무료 TTS 프록시 남용 방지).
 * 카운터 갱신은 LockService로 직렬화해서 동시 요청이 몰려도 숫자가 덜 세지지 않게 한다.
 * 잠금/캐시 장애 시에는 막지 않는다(가용성 우선).
 */
function checkRate_(clientId) {
  var cache;
  try { cache = CacheService.getScriptCache(); } catch (x) { return; }
  var lock = null;
  try {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) lock = null;
  } catch (x) { lock = null; }
  try {
    var keys = ['rl:all'];
    var limits = [LIMITS.RATE_GLOBAL];
    if (clientId) { keys.push('rl:c:' + clientId); limits.push(LIMITS.RATE_PER_CLIENT); }
    var counts = [];
    for (var i = 0; i < keys.length; i++) {
      var v = null;
      try { v = cache.get(keys[i]); } catch (x) { v = null; }
      counts[i] = parseInt(v, 10) || 0;
      if (counts[i] >= limits[i]) throw err_('RATE_LIMIT', '잠시 후 다시 시도해 주세요');
    }
    for (var j = 0; j < keys.length; j++) {
      try { cache.put(keys[j], String(counts[j] + 1), LIMITS.RATE_WINDOW_SEC); } catch (x) { /* 무시 */ }
    }
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (x) { /* 무시 */ } }
  }
}

// ============================================================================
// 4. TTS
// ============================================================================

/**
 * 구글 번역 TTS는 비공식 엔드포인트라 언제든 막힐 수 있다 → 실패 시 TTS_FAILED,
 * 프런트는 기기 TTS로 폴백한다. 같은 문장은 6시간 캐시해서 외부 요청을 줄인다.
 */
function tts_(arg) {
  var text = normalizeText_(arg.text, LIMITS.MAX_TEXT);
  var clientId = (typeof arg.clientId === 'string' && ID_RE.test(arg.clientId)) ? arg.clientId : '';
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
    checkRate_(clientId);     // 실제 외부 요청이 필요할 때만 셈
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
      if (cache && b64.length < 95000) {           // CacheService 값 한도 100KB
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
// 5. 화면 HTML (tools/build-gas.js 가 index.html 내용으로 채움 — 직접 수정 금지)
// ============================================================================
/*@@INDEX_HTML@@*/
