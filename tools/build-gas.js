// index.html 을 문자열 상수(INDEX_HTML)로 넣어 Apps Script용 Code.gs 한 파일을 만든다.
// 사용: node tools/build-gas.js   → apps-script/Code.gs
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const MARK = '/*@@INDEX_HTML@@*/';

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const src = fs.readFileSync(path.join(root, 'server', 'Code.src.gs'), 'utf8');
if (!src.includes(MARK)) throw new Error('Code.src.gs에 ' + MARK + ' 마커가 없음');

// replace(문자열)은 $& 같은 패턴을 해석하므로 함수형으로 치환해야 HTML 안의 $가 안 깨진다.
const out = src.replace(MARK, () => 'var INDEX_HTML = ' + JSON.stringify(html) + ';');
fs.mkdirSync(path.join(root, 'apps-script'), { recursive: true });
fs.writeFileSync(path.join(root, 'apps-script', 'Code.gs'), out);
console.log('apps-script/Code.gs 생성 (' + Math.round(out.length / 1024) + 'KB)');
