// Code.gs(TTS 중계 서버) 검증 — 실제 Code.gs를 Node vm + GAS 목으로 실행
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createGas } = require('./gas-mock');

test('설정값 없이 바로 동작: 스프레드시트/키 변수가 아예 없다', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'Code.src.gs'), 'utf8');
  for (const v of ['SPREADSHEET_ID', 'HOST_KEY', 'SpreadsheetApp']) assert.ok(!src.includes(v), v);
  const g = createGas();
  assert.equal(g.post('ping', {}).data.pong, true);
});

test('tts: base64 오디오 청크 반환 + 요청 URL/옵션', () => {
  const g = createGas();
  const r = g.post('tts', { text: '안녕하세요. =수식처럼 보여도 읽기는 가능', clientId: 'client0001' });
  assert.equal(r.ok, true);
  assert.equal(r.data.mime, 'audio/mpeg');
  assert.equal(r.data.chunks.length, 1);
  assert.equal(Buffer.from(r.data.chunks[0], 'base64').subarray(0, 4).toString(), 'RIFF');
  assert.match(g.env.fetchLog[0].url, /translate_tts\?.*tl=ko/);
  assert.equal(g.env.fetchLog[0].muteHttpExceptions, true);
});

test('tts: 같은 문장은 캐시 적중 → 외부 요청 없음, 레이트리밋에도 안 셈', () => {
  const g = createGas();
  g.post('tts', { text: '캐시 테스트', clientId: 'client0001' });
  const n = g.env.fetchLog.length;
  for (let i = 0; i < 50; i++) assert.equal(g.post('tts', { text: '캐시 테스트', clientId: 'client0001' }).ok, true);
  assert.equal(g.env.fetchLog.length, n);
});

test('tts: 긴 글은 180자 이하 청크로 손실 없이 분할, 공백 없으면 강제 절단', () => {
  const g = createGas();
  const long = ('가나다라마바사 아자차카타파하. ').repeat(19).slice(0, 300);
  assert.ok(g.post('tts', { text: long }).data.chunks.length >= 2);
  const chunks = Array.from(g.run('splitForTts_(' + JSON.stringify(long) + ', 180)'));
  assert.ok(chunks.every((c) => c.length <= 180 && c.length > 0));
  assert.equal(chunks.join('').replace(/\s+/g, ''), long.replace(/\s+/g, ''));
  const nospace = g.run('splitForTts_(' + JSON.stringify('가'.repeat(300)) + ', 180)');
  assert.deepEqual(Array.from(nospace, (c) => c.length), [180, 120]);
});

test('tts: 입력 검증(빈 값, 타입, 길이, 줄 수, 읽을 글자 없음), 제어문자 제거', () => {
  const g = createGas();
  assert.equal(g.post('tts', { text: '   ' }).error, 'TEXT_EMPTY');
  assert.equal(g.post('tts', { text: 42 }).error, 'TEXT_EMPTY');
  assert.equal(g.post('tts', {}).error, 'TEXT_EMPTY');
  assert.equal(g.post('tts', { text: 'a'.repeat(301) }).error, 'TEXT_TOO_LONG');
  assert.equal(g.post('tts', { text: Array(22).fill('줄').join('\n') }).error, 'TOO_MANY_LINES');
  assert.equal(g.post('tts', { text: '😀😀 !!!' }).error, 'TTS_EMPTY');
  g.post('tts', { text: '안\u0000녕\u0007하세요' });
  assert.match(decodeURIComponent(g.env.fetchLog.at(-1).url), /q=안녕하세요$/);
});

test('tts: 구글 TTS 실패/예외 → TTS_FAILED', () => {
  const g = createGas();
  g.env.ttsMode = 'fail';
  assert.equal(g.post('tts', { text: '실패 테스트' }).error, 'TTS_FAILED');
  g.env.ttsMode = 'throw';
  assert.equal(g.post('tts', { text: '예외 테스트' }).error, 'TTS_FAILED');
});

test('레이트리밋: 기기당 40회, 다른 기기는 별도, 전체 상한, 잠금은 항상 해제', () => {
  const g = createGas();
  for (let i = 0; i < 40; i++) assert.equal(g.post('tts', { text: '문장 ' + i, clientId: 'clientaaaa' }).ok, true);
  assert.equal(g.post('tts', { text: '초과', clientId: 'clientaaaa' }).error, 'RATE_LIMIT');
  assert.equal(g.post('tts', { text: '다른 기기', clientId: 'clientbbbb' }).ok, true);
  g.run('LIMITS.RATE_GLOBAL = 41;');   // 지금까지 성공 41건(초과 요청은 세지 않음)
  assert.equal(g.post('tts', { text: '전체 상한', clientId: 'clientcccc' }).error, 'RATE_LIMIT');
  assert.equal(g.env.lockReleases, 43);
  // 잠금을 못 얻어도 서비스는 계속(가용성 우선)
  g.run('LIMITS.RATE_GLOBAL = 1000;');
  g.env.lockBusy = true;
  assert.equal(g.post('tts', { text: '잠금 실패에도 동작', clientId: 'clientdddd' }).ok, true);
});

test('doPost: 본문/JSON/함수명/arg 형식 오류, 항상 JSON 응답', () => {
  const g = createGas();
  const p = (body) => JSON.parse(g.postRaw(body).text);
  assert.equal(p('').error, 'EMPTY_BODY');
  assert.equal(p('{bad json').error, 'BAD_JSON');
  assert.equal(p('[1,2]').error, 'BAD_JSON');
  assert.equal(p(JSON.stringify({ fn: 'nope', arg: {} })).error, 'UNKNOWN_FN');
  assert.equal(p(JSON.stringify({ fn: 'toString', arg: {} })).error, 'UNKNOWN_FN');
  assert.equal(p(JSON.stringify({ fn: 'setup', arg: {} })).error, 'UNKNOWN_FN');
  assert.equal(p(JSON.stringify({ fn: 'tts', arg: [1] })).error, 'BAD_ARG');
  assert.equal(p(JSON.stringify({ fn: 'tts', arg: { text: 'x'.repeat(6000) } })).error, 'BODY_TOO_LARGE');
  assert.equal(JSON.parse(g.ctx.doPost(undefined).getContent()).error, 'EMPTY_BODY');
  assert.equal(g.postRaw('').mime, 'application/json');
});

test('예상 못 한 예외는 SERVER_ERROR로 숨김', () => {
  const g = createGas();
  g.ctx.Utilities.base64Encode = () => { throw new Error('내부 비밀 경로 /x/y'); };
  const r = g.post('tts', { text: '숨김 테스트' });
  assert.equal(r.error, 'SERVER_ERROR');
  assert.ok(!JSON.stringify(r).includes('비밀'));
  assert.equal(g.env.errors.length, 1);
});

test('google.script.run 경로(api)도 같은 봉투 + 크기 제한', () => {
  const g = createGas();
  assert.equal(g.call('tts', { text: '안녕' }).ok, true);
  assert.equal(g.call('tts', { text: 'x'.repeat(6000) }).error, 'BODY_TOO_LARGE');
  assert.equal(g.call('nope', {}).error, 'UNKNOWN_FN');
});

test('doGet: index.html 내용을 그대로 제공 + viewport 메타', () => {
  const g = createGas();
  const out = g.ctx.doGet({ parameter: {} });
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.equal(out.getContent(), html);
  assert.equal(out.title, '마음의 소리함');
  assert.match(out.meta.viewport, /viewport-fit=cover/);
});

test('setup: TTS 서버 점검 로그', () => {
  const g = createGas();
  g.ctx.setup();
  assert.ok(g.env.logs.some((l) => l.includes('✓ TTS 서버 응답 HTTP 200')));
  g.env.ttsMode = 'throw';
  g.ctx.setup();
  assert.ok(g.env.logs.some((l) => l.includes('✗ TTS 서버 요청 실패')));
});
