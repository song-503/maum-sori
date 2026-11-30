// Playwright E2E: 실제 index.html + 실제 Code.gs(vm 목)로 주요 흐름 검증
// 흐름: 작성(임시저장 복원) → 제출 → 새로고침 복원 → 오프라인 제출/복구 → 진행자 목록/재생/읽음/삭제 → GAS 모드
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { chromium, devices } = require('playwright');
const { start } = require('./dev-server');

const SHOTS = path.join(__dirname, 'screenshots');
const iphone = Object.assign({}, devices['iPhone 13']);
delete iphone.defaultBrowserType;

let browser, server;
const pageErrors = [];

async function newPage(opts = {}) {
  const ctx = await browser.newContext(Object.assign({}, iphone, opts));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  return { ctx, page };
}
// 서버(vm 목) 상태가 조건을 만족할 때까지 대기
async function until(fn, ms = 10000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout: ' + label);
}
const rowsWith = (text) => server.gas.rows().filter((r) => r[1] === text);

test.before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  server = await start();
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
});
test.after(async () => {
  await browser.close();
  await server.close();
});

test('참가자: 작성 중인 글은 새로고침해도 복원된다', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.fill('#msg', '임시 저장 테스트\n두 번째 줄');
  await page.reload();
  assert.equal(await page.inputValue('#msg'), '임시 저장 테스트\n두 번째 줄');
  assert.equal(await page.textContent('#counter'), '16 / 300');
  await ctx.close();
});

test('참가자: 제출 → 서버 저장 → 새로고침 후에도 "도착" 기록 유지', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.fill('#msg', '첫 번째 사연이에요. 다들 고마워요!');
  await page.click('#send');
  await page.waitForSelector('#sent-list li[data-status="sent"]');
  assert.equal(rowsWith('첫 번째 사연이에요. 다들 고마워요!').length, 1);
  assert.equal(await page.inputValue('#msg'), '');
  await page.reload();
  await page.waitForSelector('#sent-list li[data-status="sent"]');
  assert.equal(await page.inputValue('#msg'), '');
  await page.screenshot({ path: path.join(SHOTS, 'guest.png') });
  await ctx.close();
});

test('참가자: 오프라인 제출은 큐에 백업 → 앱을 다시 열면 자동 전송(중복 없음)', async () => {
  const { ctx, page } = await newPage();
  await ctx.route(server.apiOrigin + '/**', (r) => r.abort());
  await page.goto(server.baseUrl);
  await page.fill('#msg', '오프라인에서 보낸 사연');
  await page.click('#send');
  // 디바운스 0.6s → 실패 → 1.5s 후 재시도 → 실패 → "전송 대기"
  await page.waitForFunction(() => /전송 대기/.test(document.getElementById('sync').textContent), null, { timeout: 8000 });
  const backup = await page.evaluate(() => JSON.parse(localStorage.getItem('msb.v1.ops.guest')));
  assert.equal(backup.dirty, true);
  assert.equal(backup.ops.length, 1);
  assert.equal(rowsWith('오프라인에서 보낸 사연').length, 0);
  await page.close();

  await ctx.unroute(server.apiOrigin + '/**');
  const page2 = await ctx.newPage();
  page2.on('pageerror', (e) => pageErrors.push(e.message));
  await page2.goto(server.baseUrl);
  await page2.waitForSelector('#sent-list li[data-status="sent"]');
  await until(() => rowsWith('오프라인에서 보낸 사연').length === 1, 5000, 'offline row');
  const after = await page2.evaluate(() => JSON.parse(localStorage.getItem('msb.v1.ops.guest')));
  assert.equal(after.dirty, false);
  await ctx.close();
});

test('참가자: 수식 시작 글은 클라이언트에서 차단, XSS 문자열은 그대로 제출', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  const before = server.gas.rows().length;
  await page.fill('#msg', '=HYPERLINK("http://evil","x")');
  await page.click('#send');
  assert.match(await page.textContent('#form-error'), /=, \+, -, @/);
  await page.waitForTimeout(800);
  assert.equal(server.gas.rows().length, before);

  await page.fill('#msg', '<img src=x onerror="window.__xss=1">진짜 사연');
  await page.click('#send');
  await page.waitForSelector('#sent-list li[data-status="sent"]');
  assert.equal(rowsWith('<img src=x onerror="window.__xss=1">진짜 사연').length, 1);
  await ctx.close();
});

test('진행자: 잘못된 키는 진입 불가', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl + '#host=' + 'x'.repeat(24));
  await page.waitForSelector('#auth:not([hidden])');
  assert.match(await page.textContent('#auth-msg'), /키가 맞지 않아요/);
  assert.equal(await page.evaluate(() => localStorage.getItem('msb.v1.hostKey')), null);
  await ctx.close();
});

let host;   // 이후 테스트들이 공유하는 진행자 페이지
test('진행자: 목록 표시 + XSS 무력화 + 변조 재생 → 자동 읽음 처리', async () => {
  host = await newPage();
  const { page } = host;
  await page.goto(server.baseUrl + '#host=' + server.gas.hostKey);
  await page.waitForSelector('#msg-list li[data-id]');
  const n = await page.locator('#msg-list li[data-id]').count();
  assert.equal(n, server.gas.rows().length);

  // XSS 문자열이 글자로만 보이고 실행되지 않음
  const xssItem = page.locator('#msg-list li', { hasText: '<img src=x' });
  assert.equal(await xssItem.count(), 1);
  assert.equal(await page.locator('#msg-list img').count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);

  // 로봇 목소리로 첫 사연 재생
  await page.click('[data-preset="robot"]');
  assert.equal(await page.getAttribute('[data-preset="robot"]', 'aria-pressed'), 'true');
  const first = page.locator('#msg-list li[data-id]').first();
  const id = await first.getAttribute('data-id');
  await first.locator('[data-act="play"]').click();
  await page.waitForSelector('#player[data-status="playing"]', { timeout: 15000 });
  await page.screenshot({ path: path.join(SHOTS, 'host-playing.png') });
  // 재생이 끝나면 자동 읽음 → 디바운스 후 서버 반영
  await until(() => server.gas.rows().some((r) => r[0] === id && r[2] === 'read'), 20000, 'auto read');
  await page.waitForSelector('#player', { state: 'hidden' });
});

test('진행자: 모든 프리셋이 오류 없이 렌더링된다', async () => {
  const { page } = host;
  const presets = await page.$$eval('[data-preset]', (els) => els.map((e) => e.getAttribute('data-preset')));
  assert.ok(presets.length >= 10);
  for (const p of presets) {
    await page.click('[data-preset="' + p + '"]');
    await page.click('#preview');
    await page.waitForSelector('#player[data-status="playing"]', { timeout: 15000 });
    await page.click('#stop');
    await page.waitForSelector('#player', { state: 'hidden' });
  }
  // 피치/속도 미세조정 반영
  await page.fill('#pitch', '3');
  await page.fill('#speed', '1.2');
  assert.equal(await page.textContent('#pitch + output'), '+3');
  assert.equal(await page.textContent('#speed + output'), '1.20x');
  await page.click('#preview');
  await page.waitForSelector('#player[data-status="playing"]', { timeout: 15000 });
  await page.click('#stop');
  assert.deepEqual(pageErrors, []);
});

test('진행자: 오프라인 읽음 처리 → 즉시 반영(낙관적) → 새로고침해도 유지 → 온라인 복귀 시 저장', async () => {
  const { ctx, page } = host;
  await page.click('[data-filter="all"]');
  const target = server.gas.rows().find((r) => r[2] === 'new');
  const id = target[0];
  await ctx.route(server.apiOrigin + '/**', (r) => r.abort());
  try {
    await page.click('#msg-list li[data-id="' + id + '"] [data-act="toggle"]');
    assert.equal(await page.getAttribute('#msg-list li[data-id="' + id + '"]', 'data-status'), 'read');
    await page.reload();   // 오프라인 재시작: 캐시된 목록 + 복구된 대기 작업이 겹쳐 보여야 함
    await page.waitForSelector('#msg-list li[data-id="' + id + '"][data-status="read"]');
    assert.equal(server.gas.rows().find((r) => r[0] === id)[2], 'new');   // 아직 서버엔 안 감
  } finally {
    await ctx.unroute(server.apiOrigin + '/**');
  }
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(() => server.gas.rows().find((r) => r[0] === id)[2] === 'read', 10000, 'flush after online');
});

test('진행자: 화면 복귀(visibilitychange) 시 새 사연 즉시 반영', async () => {
  const { page } = host;
  const guest = await newPage();
  await guest.page.goto(server.baseUrl);
  await guest.page.fill('#msg', '방금 도착한 사연');
  await guest.page.click('#send');
  await until(() => rowsWith('방금 도착한 사연').length === 1, 8000, 'new row');
  await guest.ctx.close();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForSelector('#msg-list li:has-text("방금 도착한 사연")', { timeout: 5000 });
});

test('진행자: 삭제(확인 대화상자) → 목록/서버에서 제거', async () => {
  const { page } = host;
  const before = server.gas.rows().length;
  const li = page.locator('#msg-list li', { hasText: '방금 도착한 사연' });
  page.once('dialog', (d) => d.accept());
  await li.locator('[data-act="remove"]').click();
  await page.waitForSelector('#msg-list li:has-text("방금 도착한 사연")', { state: 'detached' });
  await until(() => server.gas.rows().length === before - 1, 8000, 'removed');
});

test('진행자: TTS 서버 실패 → 오류 표시 + 기기 음성 폴백 버튼', async () => {
  const { page } = host;
  server.gas.env.ttsMode = 'fail';
  await page.fill('#free', '캐시에 없는 새 문장으로 실패 유도');
  await page.click('#free-play');
  await page.waitForSelector('#player[data-status="error"]');
  assert.match(await page.textContent('#player'), /음성 서버가 응답하지 않아요/);
  assert.equal(await page.isVisible('#fallback'), true);
  server.gas.env.ttsMode = 'ok';
  await page.screenshot({ path: path.join(SHOTS, 'host-error.png') });
  await page.click('#player .btn-ghost');
  await host.ctx.close();
});

test('레이아웃: 폰 폭에서 가로 스크롤 없음, 입력 16px 이상, 버튼 44px 이상', async () => {
  for (const url of [server.baseUrl, server.baseUrl + '#host=' + server.gas.hostKey]) {
    const { ctx, page } = await newPage({ viewport: { width: 320, height: 640 } });
    await page.goto(url);
    await page.waitForTimeout(1200);
    const r = await page.evaluate(() => {
      const fs = [...document.querySelectorAll('textarea, input[type=text]')].map((e) => parseFloat(getComputedStyle(e).fontSize));
      const small = [...document.querySelectorAll('button')]
        .filter((b) => b.offsetParent !== null)
        .map((b) => ({ t: b.textContent, h: b.getBoundingClientRect().height }))
        .filter((b) => b.h < 44);
      return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, fs, small };
    });
    assert.ok(r.sw <= r.cw, 'horizontal overflow ' + r.sw + '>' + r.cw);
    assert.ok(r.fs.every((f) => f >= 16), 'font ' + r.fs);
    assert.deepEqual(r.small, []);
    if (url.includes('host')) await page.screenshot({ path: path.join(SHOTS, 'host-320.png'), fullPage: true });
    await ctx.close();
  }
});

// GAS(HtmlService) 모드: google.script.run 을 흉내 내서 실제 Code.gs의 api()로 연결
async function gasPage(params) {
  const { ctx, page } = await newPage();
  await ctx.exposeBinding('__gasApi', (src, fn, arg) => JSON.stringify(server.gas.ctx.api(fn, arg)));
  await ctx.addInitScript((p) => {
    function runner() {
      let ok = null, bad = null;
      const o = {
        withSuccessHandler(cb) { ok = cb; return o; },
        withFailureHandler(cb) { bad = cb; return o; },
        api(fn, arg) { window.__gasApi(fn, arg).then((t) => ok && ok(JSON.parse(t)), (e) => bad && bad(e)); }
      };
      return o;
    }
    window.google = { script: { get run() { return runner(); }, url: { getLocation(cb) { setTimeout(() => cb({ hash: '', parameter: p }), 0); } } } };
  }, params);
  return { ctx, page };
}

test('GAS 모드: google.script.run 경로로 제출/진행자 조회 동작, fetch 미사용', async () => {
  const posts = server.stats.posts;
  const g = await gasPage({});
  await g.page.goto(server.baseUrl + 'gas');
  await g.page.fill('#msg', 'GAS 화면에서 보낸 사연');
  await g.page.click('#send');
  await g.page.waitForSelector('#sent-list li[data-status="sent"]');
  assert.equal(rowsWith('GAS 화면에서 보낸 사연').length, 1);
  await g.ctx.close();

  const h = await gasPage({ host: server.gas.hostKey });
  await h.page.goto(server.baseUrl + 'gas');
  await h.page.click('[data-filter="all"]');
  await h.page.waitForSelector('#msg-list li:has-text("GAS 화면에서 보낸 사연")');
  await h.ctx.close();
  assert.equal(server.stats.posts, posts);    // fetch(/exec)는 한 번도 안 씀
  assert.deepEqual(pageErrors, []);
});
