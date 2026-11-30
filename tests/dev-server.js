// E2E용 로컬 서버 2개
//  - 정적 서버: GitHub Pages 역할. index.html 의 API_URL 을 로컬 API 주소로 바꿔서 제공
//  - API 서버: Apps Script /exec 역할. 실제 Code.gs(doPost)를 vm 목으로 실행하고,
//    진짜 GAS처럼 302 리다이렉트 → GET 으로 결과를 돌려준다(redirect:'follow' 검증)
// 단독 실행: node tests/dev-server.js  → 브라우저로 직접 확인 가능
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createGas } = require('./gas-mock');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

function listen(server) {
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
}

async function start(gas = createGas()) {
  const results = new Map();
  const stats = { posts: 0 };

  const api = http.createServer((req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (req.method === 'POST' && req.url.startsWith('/exec')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        stats.posts++;
        const out = gas.ctx.doPost({ postData: { contents: body, type: req.headers['content-type'] } });
        const token = crypto.randomUUID();
        results.set(token, out.getContent());
        res.writeHead(302, Object.assign({ Location: '/echo?t=' + token }, cors));
        res.end();
      });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/echo')) {
      const t = new URL(req.url, 'http://x').searchParams.get('t');
      const body = results.get(t);
      results.delete(t);
      if (!body) { res.writeHead(404, cors); res.end('gone'); return; }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
      res.end(body);
      return;
    }
    if (req.method === 'OPTIONS') {         // 진짜 GAS는 OPTIONS를 처리하지 못한다 → 사전요청이 오면 실패해야 함
      res.writeHead(405); res.end(); return;
    }
    res.writeHead(404, cors); res.end();
  });
  const apiPort = await listen(api);
  const apiUrl = 'http://127.0.0.1:' + apiPort + '/exec';

  const stat = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    // GAS 모드 화면: doGet 결과를 그대로 제공
    if (url.pathname === '/gas') {
      res.writeHead(200, { 'Content-Type': TYPES['.html'] });
      res.end(gas.ctx.doGet({ parameter: {} }).getContent());
      return;
    }
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(ROOT, p));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    let data = fs.readFileSync(file);
    if (p === '/index.html') {
      data = data.toString('utf8').replace(/var API_URL = '[^']*';/, "var API_URL = '" + apiUrl + "';");
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
  const staticPort = await listen(stat);

  return {
    gas,
    stats,
    apiUrl,
    apiOrigin: 'http://127.0.0.1:' + apiPort,
    baseUrl: 'http://127.0.0.1:' + staticPort + '/',
    close: () => Promise.all([new Promise((r) => api.close(r)), new Promise((r) => stat.close(r))])
  };
}

module.exports = { start };

if (require.main === module) {
  start().then((s) => {
    console.log('참가자 화면:', s.baseUrl);
    console.log('진행자 화면:', s.baseUrl + '#host=' + s.gas.hostKey);
    console.log('GAS 모드  :', s.baseUrl + 'gas');
  });
}
