// index.html 인라인 스크립트가 ES5 문법만 쓰는지(카카오톡 인앱 호환), 위험 API를 안 쓰는지 검사
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
// 주석(설명에 'innerHTML 금지' 같은 문구가 있음)을 제거한 실행 코드만 검사
function stripComments(src) {
  const ranges = [];
  acorn.parse(src, { ecmaVersion: 5, onComment: (block, text, start, end) => ranges.push([start, end]) });
  let out = '', last = 0;
  for (const [a, b] of ranges) { out += src.slice(last, a); last = b; }
  return out + src.slice(last);
}

test('인라인 스크립트는 1개이고 ES5로 파싱된다', () => {
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => acorn.parse(scripts[0], { ecmaVersion: 5, sourceType: 'script' }));
});

test('innerHTML/insertAdjacentHTML/document.write/eval 미사용', () => {
  for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!stripComments(scripts[0]).includes(bad), bad);
  }
});

test('ES6+ 내장 메서드 미사용(구형 WebView 대비)', () => {
  for (const bad of ['.includes(', '.find(', '.findIndex(', '.startsWith(', '.endsWith(', 'Object.assign', 'Array.from', '.padStart(', '.fill(']) {
    assert.ok(!stripComments(scripts[0]).includes(bad), bad);
  }
});

test('PWA 메타/manifest/아이콘 존재', () => {
  for (const s of ['apple-mobile-web-app-capable', 'rel="manifest"', 'rel="apple-touch-icon"', 'viewport-fit=cover']) assert.ok(html.includes(s), s);
  const mf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.webmanifest'), 'utf8'));
  assert.equal(mf.display, 'standalone');
  assert.ok(mf.icons.some((i) => i.purpose === 'maskable'));
  for (const f of ['icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'icons', f)), f);
  }
});
