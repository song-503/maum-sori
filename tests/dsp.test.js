// index.html 안의 timeStretch(WSOLA)를 그대로 꺼내 수치 검증: 길이는 factor배, 피치(주파수)는 유지
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const src = /function timeStretch\(x, factor, sr\) \{[\s\S]*?\n  \}\n/.exec(html)[0];
const timeStretch = new Function(src + '; return timeStretch;')();

// 영교차 횟수로 주파수 추정
function freq(d, sr) {
  let z = 0;
  for (let i = 1; i < d.length; i++) if ((d[i - 1] < 0) !== (d[i] < 0)) z++;
  return (z / 2) / (d.length / sr);
}

test('WSOLA: 0.6~1.8배 늘려도 길이는 정확, 주파수는 ±3% 이내 유지', () => {
  const sr = 24000;
  const x = new Float32Array(sr * 2);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * 200 * i / sr);
  for (const f of [0.6, 0.8, 1.25, 1.5, 1.8]) {
    const y = timeStretch(x, f, sr);
    assert.equal(y.length, Math.ceil(x.length * f));
    const mid = y.subarray(Math.floor(y.length * 0.1), Math.floor(y.length * 0.9));
    const hz = freq(mid, sr);
    assert.ok(Math.abs(hz - 200) / 200 < 0.03, 'factor ' + f + ' → ' + hz.toFixed(1) + 'Hz');
  }
});

test('WSOLA: 10초 음성 처리 시간이 충분히 짧다', () => {
  const sr = 24000;
  const x = new Float32Array(sr * 10).map(() => Math.random() * 2 - 1);
  const t = Date.now();
  timeStretch(x, 1.6, sr);
  assert.ok(Date.now() - t < 1500, (Date.now() - t) + 'ms');
});

test('렉 걸림(stutter): 일부 조각이 반복돼 길어지고, 같은 입력은 매번 같은 결과', () => {
  const src = /function stutter\(d, sr, opt\) \{[\s\S]*?\n  \}\n/.exec(html)[0];
  const stutter = new Function(src + '; return stutter;')();
  const sr = 24000;
  const x = new Float32Array(sr * 3).map((_, i) => Math.sin(2 * Math.PI * 200 * i / sr));
  const opt = { grain: 0.09, prob: 0.3, maxRep: 3 };
  const a = stutter(x, sr, opt), b = stutter(x, sr, opt);
  assert.ok(a.length > x.length * 1.2 && a.length < x.length * 2, String(a.length / x.length));
  assert.deepEqual(Array.from(a.subarray(0, 5000)), Array.from(b.subarray(0, 5000)));
  assert.ok(a.every((v) => Number.isFinite(v) && Math.abs(v) <= 1));
});
