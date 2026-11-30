// Playwright E2E: 실제 index.html + 실제 Code.gs(vm 목)로 주요 흐름 검증
// 흐름: 글 입력 → 새로고침 복원 → 목소리 선택 → 재생 → 정지, 모든 프리셋, TTS 실패 폴백, 레이아웃, GAS 모드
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

test.before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  server = await start();
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
});
test.after(async () => {
  await browser.close();
  await server.close();
});

test('삭제된 프리셋이 저장돼 있으면 기본 목소리로 대체', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.evaluate(() => localStorage.setItem('msb.v2.prefs', JSON.stringify({ presetId: 'drunk', tune: { pitch: 0, speed: 1 } })));
  await page.reload();
  assert.equal(await page.getAttribute('[data-preset="anon"]', 'aria-pressed'), 'true');
  for (const gone of ['drunk', 'rapper', 'clone', 'ghost', 'radio']) {
    assert.equal(await page.locator('[data-preset="' + gone + '"]').count(), 0, gone);
  }
  await ctx.close();
});

test('입력한 글과 목소리 설정은 새로고침해도 복원된다', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  assert.equal(await page.isDisabled('#play'), true);          // 빈 글이면 재생 불가
  await page.fill('#msg', '임시 저장 테스트\n두 번째 줄');
  await page.click('[data-preset="helium"]');
  await page.fill('#pitch', '2');
  await page.waitForTimeout(800);                               // 0.6초 디바운스 저장
  await page.reload();
  assert.equal(await page.inputValue('#msg'), '임시 저장 테스트\n두 번째 줄');
  assert.equal(await page.textContent('#counter'), '16 / 300');
  assert.equal(await page.getAttribute('[data-preset="helium"]', 'aria-pressed'), 'true');
  assert.equal(await page.textContent('#pitch-out'), '+2');
  // 지우기 → 저장본도 삭제
  await page.click('#clear');
  await page.waitForTimeout(800);
  await page.reload();
  assert.equal(await page.inputValue('#msg'), '');
  await ctx.close();
});

test('재생: 받아오기 → 변조 → 재생 → 끝나면 대기 상태, 같은 글 재생은 캐시 사용', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.fill('#msg', '저는 사실 수업 시간에 몰래 간식을 먹었어요.');
  await page.click('[data-preset="robot"]');
  const before = server.gas.env.fetchLog.length;
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  assert.equal(await page.textContent('#play'), '■ 정지');
  assert.match(await page.textContent('#status'), /재생 중 · 로봇/);
  await page.screenshot({ path: path.join(SHOTS, 'playing.png') });
  await page.waitForSelector('#dock[data-status="idle"]', { timeout: 20000 });
  assert.equal(await page.textContent('#play'), '▶ 재생');
  assert.equal(server.gas.env.fetchLog.length, before + 1);

  // 다른 목소리로 다시 재생 → 원본 음성은 브라우저 캐시를 써서 서버 요청 없음
  const posts = server.stats.posts;
  await page.click('[data-preset="monster"]');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  assert.equal(server.stats.posts, posts);
  await page.click('#play');                                    // 정지
  await page.waitForSelector('#dock[data-status="idle"]');
  await ctx.close();
});

test('모든 프리셋 + 피치/속도 조절이 오류 없이 렌더링된다', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.fill('#msg', '안녕하세요. 프리셋 테스트입니다.');
  const presets = await page.$$eval('[data-preset]', (els) => els.map((e) => e.getAttribute('data-preset')));
  assert.equal(presets.length, 12);
  for (const p of presets) {
    await page.click('[data-preset="' + p + '"]');
    await page.click('#play');
    await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
    await page.click('#play');
    await page.waitForSelector('#dock[data-status="idle"]');
  }
  await page.fill('#pitch', '-4');
  await page.fill('#speed', '1.3');
  assert.equal(await page.textContent('#speed-out'), '1.30x');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  assert.deepEqual(pageErrors, []);
  await ctx.close();
});

test('XSS 문자열도 글자로만 취급된다', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  await page.fill('#msg', '<img src=x onerror="window.__xss=1">');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  assert.equal(await page.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.match(await page.textContent('#status'), /재생 중/);
  await ctx.close();
});

test('TTS 서버 실패 → 오류 문구 + 기기 음성 폴백 버튼, 네트워크 끊김도 처리', async () => {
  const { ctx, page } = await newPage();
  await page.goto(server.baseUrl);
  server.gas.env.ttsMode = 'fail';
  await page.fill('#msg', '캐시에 없는 새 문장으로 실패 유도');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="error"]');
  assert.match(await page.textContent('#status'), /구글 TTS/);
  assert.equal(await page.isVisible('#fallback'), true);
  assert.equal(await page.isVisible('#kakao'), false);          // 카톡이 아니면 숨김
  server.gas.env.ttsMode = 'ok';
  await page.screenshot({ path: path.join(SHOTS, 'error.png') });

  await ctx.route(server.apiOrigin + '/**', (r) => r.abort());
  await page.fill('#msg', '오프라인 문장');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="error"]');
  assert.match(await page.textContent('#status'), /네트워크/);
  await ctx.unroute(server.apiOrigin + '/**');
  await page.click('#play');                                    // 복구 후 재시도
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  await ctx.close();
});

test('카카오톡 인앱 브라우저에서 실패하면 "다른 브라우저로 열기" 표시', async () => {
  const { ctx, page } = await newPage({ userAgent: iphone.userAgent + ' KAKAOTALK 10.4.5' });
  await page.goto(server.baseUrl);
  server.gas.env.ttsMode = 'fail';
  await page.fill('#msg', '카톡 실패 테스트');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="error"]');
  assert.equal(await page.isVisible('#kakao'), true);
  server.gas.env.ttsMode = 'ok';
  await ctx.close();
});

test('레이아웃: 320px 폭에서 가로 스크롤 없음, 입력 16px 이상, 버튼 44px 이상', async () => {
  const { ctx, page } = await newPage({ viewport: { width: 320, height: 640 } });
  await page.goto(server.baseUrl);
  await page.fill('#msg', '버튼이 다 보이도록 입력');
  const r = await page.evaluate(() => {
    const fs = [...document.querySelectorAll('textarea')].map((e) => parseFloat(getComputedStyle(e).fontSize));
    const small = [...document.querySelectorAll('button')]
      .filter((b) => b.offsetParent !== null)
      .map((b) => ({ t: b.textContent, h: b.getBoundingClientRect().height }))
      .filter((b) => b.h < 44);
    return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, fs, small };
  });
  assert.ok(r.sw <= r.cw, 'horizontal overflow ' + r.sw + '>' + r.cw);
  assert.ok(r.fs.every((f) => f >= 16));
  assert.deepEqual(r.small, []);
  await page.screenshot({ path: path.join(SHOTS, 'home-320.png'), fullPage: true });
  await ctx.close();
});

test('한 화면: 주요 폰의 실제 보이는 높이에서 세로 스크롤 없이 전부 보인다', async () => {
  // Safari/Chrome 주소창·툴바를 뺀 실제 뷰포트 크기
  const screens = [
    { name: 'iPhone SE Safari', width: 375, height: 553 },
    { name: 'iPhone 13 Safari', width: 390, height: 664 },
    { name: 'iPhone 13 홈화면 앱', width: 390, height: 844 },
    { name: 'Galaxy S 계열 Chrome', width: 360, height: 680 }
  ];
  for (const sc of screens) {
    const { ctx, page } = await newPage({ viewport: { width: sc.width, height: sc.height } });
    await page.goto(server.baseUrl);
    await page.fill('#msg', '한 화면 테스트');
    const r = await page.evaluate(() => {
      const de = document.documentElement;
      const last = document.getElementById('speed').getBoundingClientRect();
      const dock = document.getElementById('dock').getBoundingClientRect();
      return { sh: de.scrollHeight, ih: window.innerHeight, sliderBottom: last.bottom, dockTop: dock.top };
    });
    assert.ok(r.sh <= r.ih, sc.name + ': 세로 스크롤 ' + r.sh + '>' + r.ih);
    assert.ok(r.sliderBottom <= r.dockTop, sc.name + ': 슬라이더가 재생 바에 가려짐');
    if (sc.width === 375) await page.screenshot({ path: path.join(SHOTS, 'one-screen-se.png') });
    if (sc.height === 664) await page.screenshot({ path: path.join(SHOTS, 'one-screen-13.png') });
    await ctx.close();
  }
});

test('GAS 모드(/exec 직접 열기): google.script.run 경로로 재생, fetch 미사용', async () => {
  const { ctx, page } = await newPage();
  await ctx.exposeBinding('__gasApi', (src, fn, arg) => JSON.stringify(server.gas.ctx.api(fn, arg)));
  await ctx.addInitScript(() => {
    function runner() {
      let ok = null, bad = null;
      const o = {
        withSuccessHandler(cb) { ok = cb; return o; },
        withFailureHandler(cb) { bad = cb; return o; },
        api(fn, arg) { window.__gasApi(fn, arg).then((t) => ok && ok(JSON.parse(t)), (e) => bad && bad(e)); }
      };
      return o;
    }
    window.google = { script: { get run() { return runner(); } } };
  });
  const posts = server.stats.posts;
  await page.goto(server.baseUrl + 'gas');
  await page.fill('#msg', 'GAS 화면에서 재생');
  await page.click('#play');
  await page.waitForSelector('#dock[data-status="playing"]', { timeout: 15000 });
  assert.equal(server.stats.posts, posts);
  assert.deepEqual(pageErrors, []);
  await ctx.close();
});
