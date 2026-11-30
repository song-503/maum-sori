// icons/icon.svg → PNG 아이콘(180/192/512 + maskable 512). Playwright(Chromium)로 렌더링.
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  const dir = path.join(__dirname, '..', 'icons');
  const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
  // maskable: 안전영역(지름 80%) 안에 들어가도록 마크를 축소
  const maskable = svg.replace('<g id="mark">', '<g id="mark" transform="translate(256 256) scale(0.72) translate(-256 -270)">');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const jobs = [['icon-180.png', 180, svg], ['icon-192.png', 192, svg], ['icon-512.png', 512, svg], ['icon-maskable-512.png', 512, maskable]];
  for (const [name, size, s] of jobs) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0">${s.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: path.join(dir, name), omitBackground: false });
    console.log('생성', name);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
