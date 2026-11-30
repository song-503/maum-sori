// Code.gs 서버 로직 검증 — 실제 Code.gs를 Node vm + GAS 목으로 실행
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createGas } = require('./gas-mock');

const ID = (n) => 'mtest' + String(n).padStart(6, '0');

test('설정 누락: SPREADSHEET_ID 없음 → NOT_CONFIGURED, 잘못된 ID → SHEET_ACCESS', () => {
  const g1 = createGas({ SPREADSHEET_ID: '' });
  assert.equal(g1.post('submit', { id: ID(1), text: '안녕' }).error, 'NOT_CONFIGURED');
  const g2 = createGas({ SPREADSHEET_ID: 'wrong-id' });
  assert.equal(g2.post('submit', { id: ID(1), text: '안녕' }).error, 'SHEET_ACCESS');
});

test('submit: 저장 + 헤더 자동 생성 + 모든 셀 텍스트 서식(@)', () => {
  const g = createGas();
  const r = g.post('submit', { id: ID(1), text: '  2024-01-01 에 있었던 일\r\n고마워  ', clientId: 'client0001' });
  assert.equal(r.ok, true);
  const sh = g.sheet();
  assert.deepEqual(sh.cells[0], ['id', 'text', 'status', 'createdAt', 'readAt']);
  assert.equal(sh.frozen, 1);
  const row = sh.cells[1];
  assert.equal(row[0], ID(1));
  assert.equal(row[1], '2024-01-01 에 있었던 일\n고마워');      // trim + CRLF 정규화
  assert.equal(row[2], 'new');
  assert.equal(typeof row[3], 'string');                         // Date로 변환되지 않음
  for (let c = 1; c <= 5; c++) assert.equal(sh.getFormat(2, c), '@');
  // clientId는 시트에 남지 않음
  assert.ok(!JSON.stringify(sh.cells).includes('client0001'));
});

test('submit: 날짜/숫자처럼 보이는 글도 문자열 그대로 보존', () => {
  const g = createGas();
  g.post('submit', { id: ID(1), text: '2026-12-25' });
  g.post('submit', { id: ID(2), text: '0101234' });
  const rows = g.rows();
  assert.equal(rows[0][1], '2026-12-25');
  assert.equal(rows[1][1], '0101234');
  const list = g.post('list', { key: g.hostKey }).data.messages;
  assert.equal(list[0].text, '2026-12-25');
  assert.equal(list[1].text, '0101234');
});

test('submit: 같은 id 재전송은 중복 저장하지 않음', () => {
  const g = createGas();
  assert.equal(g.post('submit', { id: ID(1), text: '하나' }).ok, true);
  const again = g.post('submit', { id: ID(1), text: '하나' });
  assert.equal(again.ok, true);
  assert.equal(again.data.duplicate, true);
  assert.equal(g.rows().length, 1);
});

test('submit: 수식 주입 차단(=,+,-,@ 시작, 앞 공백/제어문자 포함)', () => {
  const g = createGas();
  const bad = ['=HYPERLINK("http://x","y")', '+1+2', '-2+3', '@SUM(A1)', '   =1+1', '\u0000=1', '\t=cmd'];
  bad.forEach((t, i) => assert.equal(g.post('submit', { id: ID(i), text: t }).error, 'FORMULA_BLOCKED', t));
  assert.equal(g.rows().length, 0);
  assert.equal(g.post('submit', { id: ID(99), text: '안녕 =1+1' }).ok, true);   // 중간의 = 는 허용
  assert.equal(g.rows()[0][1], '안녕 =1+1');
});

test('submit: 입력 검증(빈 값, 길이, 줄 수, 타입, id 형식)', () => {
  const g = createGas();
  assert.equal(g.post('submit', { id: ID(1), text: '   ' }).error, 'TEXT_EMPTY');
  assert.equal(g.post('submit', { id: ID(1), text: 123 }).error, 'TEXT_EMPTY');
  assert.equal(g.post('submit', { id: ID(1), text: 'a'.repeat(301) }).error, 'TEXT_TOO_LONG');
  assert.equal(g.post('submit', { id: ID(1), text: 'a'.repeat(300) }).ok, true);
  assert.equal(g.post('submit', { id: ID(2), text: Array(22).fill('줄').join('\n') }).error, 'TOO_MANY_LINES');
  assert.equal(g.post('submit', { id: 'BAD ID!', text: '안녕' }).error, 'BAD_ID');
  assert.equal(g.post('submit', { id: 'short', text: '안녕' }).error, 'BAD_ID');
  assert.equal(g.post('submit', { text: '안녕' }).error, 'BAD_ID');
  // 빈 줄 3개 이상은 2개로 축약 → 줄 수 계산 전에 정규화
  assert.equal(g.post('submit', { id: ID(3), text: 'a\n\n\n\n\nb' }).ok, true);
  assert.equal(g.rows()[1][1], 'a\n\nb');
});

test('doPost: 본문/JSON/함수명/arg 형식 오류', () => {
  const g = createGas();
  const p = (body) => JSON.parse(g.postRaw(body).text);
  assert.equal(p('').error, 'EMPTY_BODY');
  assert.equal(p('{bad json').error, 'BAD_JSON');
  assert.equal(p('[1,2]').error, 'BAD_JSON');
  assert.equal(p(JSON.stringify({ fn: 'nope', arg: {} })).error, 'UNKNOWN_FN');
  assert.equal(p(JSON.stringify({ fn: 'toString', arg: {} })).error, 'UNKNOWN_FN');      // 프로토타입 우회 차단
  assert.equal(p(JSON.stringify({ fn: 'submit', arg: [1] })).error, 'BAD_ARG');
  assert.equal(p(JSON.stringify({ fn: 'submit', arg: { id: ID(1), text: 'x'.repeat(30000) } })).error, 'BODY_TOO_LARGE');
  const empty = g.ctx.doPost(undefined);
  assert.equal(JSON.parse(empty.getContent()).error, 'EMPTY_BODY');
  assert.equal(g.postRaw('').mime, 'application/json');
});

test('진행자 API 권한: 키 없음/틀림 → FORBIDDEN, 서버 키 미설정 → HOST_KEY_NOT_SET', () => {
  const g = createGas();
  for (const fn of ['list', 'setStatus', 'remove', 'tts']) {
    assert.equal(g.post(fn, { id: ID(1), status: 'read', text: '안녕' }).error, 'FORBIDDEN', fn);
    assert.equal(g.post(fn, { key: 'x'.repeat(25), id: ID(1), status: 'read', text: '안녕' }).error, 'FORBIDDEN', fn);
  }
  const g2 = createGas({ HOST_KEY: 'short' });
  assert.equal(g2.post('list', { key: 'short' }).error, 'HOST_KEY_NOT_SET');
});

test('list: 시트가 아직 없으면 빈 목록, Date 객체/일련번호/문자열 시각 모두 ISO로', () => {
  const g = createGas();
  assert.deepEqual(g.post('list', { key: g.hostKey }).data.messages, []);
  g.post('submit', { id: ID(1), text: '하나' });
  g.post('submit', { id: ID(2), text: '둘' });
  g.post('submit', { id: ID(3), text: '셋' });
  const sh = g.sheet();
  // 누군가 시트에서 서식을 바꿔 Date 객체/숫자가 된 상황을 흉내
  sh.cells[1][3] = new Date('2026-11-30T03:00:00Z');
  sh.cells[2][3] = 46356.5;                       // 2026-11-30 12:00 UTC 일련번호
  sh.cells[3][2] = ' read ';
  const list = g.post('list', { key: g.hostKey }).data.messages;
  assert.equal(list[0].createdAt, '2026-11-30T03:00:00.000Z');
  assert.equal(list[1].createdAt, '2026-11-30T12:00:00.000Z');
  assert.match(list[2].createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(list[2].status, 'read');
  assert.ok(!('row' in list[0]));                 // 내부 행 번호는 노출하지 않음
});

test('setStatus: read/new 전환, readAt 기록/해제, 없는 id는 missing, 잘못된 status 거부', () => {
  const g = createGas();
  g.post('submit', { id: ID(1), text: '하나' });
  const r = g.post('setStatus', { key: g.hostKey, id: ID(1), status: 'read' });
  assert.equal(r.data.status, 'read');
  assert.equal(g.rows()[0][2], 'read');
  assert.equal(typeof g.rows()[0][4], 'string');
  assert.ok(g.rows()[0][4].length > 10);
  g.post('setStatus', { key: g.hostKey, id: ID(1), status: 'new' });
  assert.equal(g.rows()[0][4], '');
  assert.equal(g.post('setStatus', { key: g.hostKey, id: ID(9), status: 'read' }).data.missing, true);
  assert.equal(g.post('setStatus', { key: g.hostKey, id: ID(1), status: 'deleted' }).error, 'BAD_STATUS');
});

test('remove: 행 삭제 + 서식 맵 이동, 반복 삭제는 removed:false', () => {
  const g = createGas();
  g.post('submit', { id: ID(1), text: '하나' });
  g.post('submit', { id: ID(2), text: '둘' });
  assert.equal(g.post('remove', { key: g.hostKey, id: ID(1) }).data.removed, true);
  assert.equal(g.post('remove', { key: g.hostKey, id: ID(1) }).data.removed, false);
  assert.deepEqual(g.rows().map((r) => r[0]), [ID(2)]);
  g.post('submit', { id: ID(3), text: '2026-01-01' });       // 삭제 후 추가해도 텍스트 서식 유지
  assert.equal(g.rows()[1][1], '2026-01-01');
});

test('잠금 실패 → BUSY, 아무것도 쓰지 않음, 잠금은 항상 해제', () => {
  const g = createGas();
  g.env.lockBusy = true;
  assert.equal(g.post('submit', { id: ID(1), text: '하나' }).error, 'BUSY');
  assert.equal(g.rows().length, 0);
  g.env.lockBusy = false;
  const before = g.env.lockReleases;
  g.post('submit', { id: ID(2), text: '=bad' });                // 검증 실패는 잠금 전에 걸러짐
  g.post('submit', { id: ID(3), text: '정상' });
  assert.equal(g.env.lockReleases, before + 1);
});

test('레이트리밋: 기기당 10건, 재전송(중복)은 세지 않음, 전체 상한', () => {
  const g = createGas();
  for (let i = 0; i < 10; i++) assert.equal(g.post('submit', { id: ID(i), text: '글' + i, clientId: 'clientaaaa' }).ok, true);
  assert.equal(g.post('submit', { id: ID(0), text: '글0', clientId: 'clientaaaa' }).data.duplicate, true);
  assert.equal(g.post('submit', { id: ID(10), text: '초과', clientId: 'clientaaaa' }).error, 'RATE_LIMIT');
  assert.equal(g.post('submit', { id: ID(11), text: '다른 기기', clientId: 'clientbbbb' }).ok, true);
  g.run('LIMITS.RATE_GLOBAL = 11;');
  assert.equal(g.post('submit', { id: ID(12), text: '전체 상한', clientId: 'clientcccc' }).error, 'RATE_LIMIT');
});

test('BOX_FULL: 최대 사연 수 초과', () => {
  const g = createGas();
  g.run('LIMITS.MAX_MESSAGES = 2;');
  g.post('submit', { id: ID(1), text: '하나', clientId: 'clienta001' });
  g.post('submit', { id: ID(2), text: '둘', clientId: 'clienta002' });
  assert.equal(g.post('submit', { id: ID(3), text: '셋', clientId: 'clienta003' }).error, 'BOX_FULL');
});

test('myStatus: 공개, id로만 조회, 개수/형식 제한', () => {
  const g = createGas();
  assert.deepEqual(g.post('myStatus', { ids: [ID(1)] }).data.statuses, {});
  g.post('submit', { id: ID(1), text: '하나' });
  g.post('submit', { id: ID(2), text: '둘' });
  g.post('setStatus', { key: g.hostKey, id: ID(2), status: 'read' });
  const st = g.post('myStatus', { ids: [ID(1), ID(2), ID(3)] }).data.statuses;
  assert.deepEqual(st, { [ID(1)]: 'new', [ID(2)]: 'read' });
  assert.equal(g.post('myStatus', { ids: Array.from({ length: 51 }, (_, i) => ID(i)) }).error, 'BAD_ARG');
  assert.equal(g.post('myStatus', { ids: 'x' }).error, 'BAD_ARG');
  assert.equal(g.post('myStatus', { ids: ['../etc'] }).error, 'BAD_ID');
});

test('tts: base64 오디오 청크, 긴 글 분할, 캐시, 실패/예외 처리, 읽을 글자 없음', () => {
  const g = createGas();
  const r = g.post('tts', { key: g.hostKey, text: '안녕하세요. =수식처럼 보여도 읽기는 가능' });
  assert.equal(r.ok, true);
  assert.equal(r.data.chunks.length, 1);
  assert.equal(Buffer.from(r.data.chunks[0], 'base64').subarray(0, 4).toString(), 'RIFF');
  const url = g.env.fetchLog[0].url;
  assert.match(url, /translate_tts\?.*tl=ko/);
  assert.equal(g.env.fetchLog[0].muteHttpExceptions, true);

  // 캐시 적중 → 추가 요청 없음
  const n = g.env.fetchLog.length;
  g.post('tts', { key: g.hostKey, text: '안녕하세요. =수식처럼 보여도 읽기는 가능' });
  assert.equal(g.env.fetchLog.length, n);

  // 300자 → 180자 이하 청크 여러 개
  const long = ('가나다라마바사 아자차카타파하. ').repeat(19).slice(0, 300);
  const r2 = g.post('tts', { key: g.hostKey, text: long });
  assert.ok(r2.data.chunks.length >= 2);
  const chunks = g.run('splitForTts_(' + JSON.stringify(long) + ', 180)');
  assert.ok(chunks.every((c) => c.length <= 180 && c.length > 0));
  assert.equal(chunks.join(' ').replace(/\s+/g, ''), long.replace(/\s+/g, ''));    // 글자 손실 없음
  // 공백 없는 긴 문자열도 강제 절단
  const nospace = g.run('splitForTts_(' + JSON.stringify('가'.repeat(300)) + ', 180)');
  assert.deepEqual(Array.from(nospace, (c) => c.length), [180, 120]);   // vm 영역 배열 → 현재 영역 배열

  g.env.ttsMode = 'fail';
  assert.equal(g.post('tts', { key: g.hostKey, text: '실패 테스트' }).error, 'TTS_FAILED');
  g.env.ttsMode = 'throw';
  assert.equal(g.post('tts', { key: g.hostKey, text: '예외 테스트' }).error, 'TTS_FAILED');
  g.env.ttsMode = 'ok';
  assert.equal(g.post('tts', { key: g.hostKey, text: '😀😀 !!!' }).error, 'TTS_EMPTY');
});

test('google.script.run 경로(api)도 같은 봉투 + 크기 제한', () => {
  const g = createGas();
  assert.equal(g.call('submit', { id: ID(1), text: '하나' }).ok, true);
  assert.equal(g.call('list', { key: g.hostKey }).data.messages.length, 1);
  assert.equal(g.call('submit', { id: ID(2), text: 'x'.repeat(30000) }).error, 'BODY_TOO_LARGE');
  assert.equal(g.call('nope', {}).error, 'UNKNOWN_FN');
  assert.equal(g.call('info').data.appUrl, 'https://example.github.io/maum-sori/');
});

test('시트 헤더가 다르면 SHEET_SCHEMA, 예상 못 한 예외는 SERVER_ERROR로 숨김', () => {
  const g = createGas();
  const sh = g.env.ss.insertSheet('messages');
  sh.setCell(1, 1, 'wrong');
  assert.equal(g.post('submit', { id: ID(1), text: '하나' }).error, 'SHEET_SCHEMA');

  const g2 = createGas();
  g2.ctx.SpreadsheetApp.flush = () => { throw new Error('내부 비밀 경로 /x/y'); };
  const r = g2.post('submit', { id: ID(1), text: '하나' });
  assert.equal(r.error, 'SERVER_ERROR');
  assert.ok(!JSON.stringify(r).includes('비밀'));
  assert.equal(g2.env.errors.length, 1);
});

test('doGet: index.html 내용을 그대로 제공 + viewport 메타', () => {
  const g = createGas();
  const out = g.ctx.doGet({ parameter: {} });
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.equal(out.getContent(), html);
  assert.equal(out.title, '마음의 소리함');
  assert.match(out.meta.viewport, /viewport-fit=cover/);
});

test('setup: 시트 생성 + 키 미설정 경고 로그', () => {
  const g = createGas({ HOST_KEY: '' });
  g.ctx.setup();
  assert.ok(g.sheet());
  assert.ok(g.env.logs.some((l) => l.includes('추천값')));
  assert.ok(g.env.logs.some((l) => l.includes('TTS 서버 응답 HTTP 200')));
});
