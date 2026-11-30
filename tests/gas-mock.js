// 실제 apps-script/Code.gs 를 Node vm 에서 그대로 실행하기 위한 GAS 목 환경.
// SpreadsheetApp 목은 실제 시트처럼 "일반" 서식 셀에 쓴 문자열을 숫자/날짜/수식으로 자동 변환한다.
// → '@' 서식 고정과 Date 객체 읽기 처리가 제대로 되는지 검증할 수 있다.
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CODE_PATH = path.join(__dirname, '..', 'apps-script', 'Code.gs');

// ---------- 테스트용 WAV(TTS 응답 대용) ----------
function makeWav(seconds, sr = 24000) {
  const n = Math.max(1, Math.round(seconds * sr));
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    // 음성 비슷한 신호: 기본음 + 배음, 음절처럼 진폭이 오르내림
    const t = i / sr;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
    const v = env * (0.5 * Math.sin(2 * Math.PI * 180 * t) + 0.25 * Math.sin(2 * Math.PI * 360 * t));
    buf.writeInt16LE(Math.round(v * 20000), 44 + i * 2);
  }
  return buf;
}

// ---------- SpreadsheetApp 목 ----------
function looksFormula(v) { return /^[=+\-@]/.test(v) && !/^[+-]?\d+(\.\d+)?$/.test(v); }

// "일반" 서식 셀에 쓰면 실제 시트처럼 자동 변환
function coerce(v, fmt) {
  if (v === null || v === undefined) return '';
  if (fmt === '@') return (v instanceof Date) ? v.toString() : String(v);
  if (typeof v !== 'string') return v;
  if (looksFormula(v)) return '#FORMULA:' + v;          // 수식이 실행됐다는 표시
  if (/^[+-]?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(v) && !isNaN(new Date(v).getTime())) return new Date(v);
  return v;
}

class MockSheet {
  constructor(name) { this.name = name; this.cells = []; this.fmt = new Map(); this.frozen = 0; }
  getName() { return this.name; }
  getLastRow() {
    for (let r = this.cells.length; r >= 1; r--) {
      const row = this.cells[r - 1];
      if (row && row.some((v) => v !== '' && v !== undefined && v !== null)) return r;
    }
    return 0;
  }
  getMaxRows() { return Math.max(1000, this.cells.length); }
  getFormat(r, c) { return this.fmt.get(r + ',' + c) || 'General'; }
  setCell(r, c, v) {
    while (this.cells.length < r) this.cells.push([]);
    this.cells[r - 1][c - 1] = coerce(v, this.getFormat(r, c));
  }
  rawCell(r, c) { const row = this.cells[r - 1]; return row ? row[c - 1] : undefined; }
  getRange(r, c, nr = 1, nc = 1) {
    if (typeof r === 'string') throw new Error('A1 표기는 목에서 미지원');
    if (r < 1 || c < 1 || nr < 1 || nc < 1) throw new Error('잘못된 범위: ' + [r, c, nr, nc]);
    return new MockRange(this, r, c, nr, nc);
  }
  deleteRow(r) {
    this.cells.splice(r - 1, 1);
    const next = new Map();
    for (const [k, f] of this.fmt) {
      const [rr, cc] = k.split(',').map(Number);
      if (rr < r) next.set(k, f); else if (rr > r) next.set((rr - 1) + ',' + cc, f);
    }
    this.fmt = next;
  }
  setFrozenRows(n) { this.frozen = n; }
}

class MockRange {
  constructor(sheet, r, c, nr, nc) { Object.assign(this, { sheet, r, c, nr, nc }); }
  getValues() {
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = [];
      for (let j = 0; j < this.nc; j++) {
        const v = this.sheet.rawCell(this.r + i, this.c + j);
        row.push(v === undefined ? '' : (v instanceof Date ? new Date(v.getTime()) : v));
      }
      out.push(row);
    }
    return out;
  }
  setValues(vals) {
    if (!Array.isArray(vals) || vals.length !== this.nr || vals.some((row) => !Array.isArray(row) || row.length !== this.nc)) {
      throw new Error('The number of rows/columns in the data does not match the range');
    }
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sheet.setCell(this.r + i, this.c + j, vals[i][j]);
    return this;
  }
  setValue(v) {
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sheet.setCell(this.r + i, this.c + j, v);
    return this;
  }
  setNumberFormat(f) {
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sheet.fmt.set((this.r + i) + ',' + (this.c + j), f);
    return this;
  }
}

class MockSpreadsheet {
  constructor() { this.sheets = new Map(); }
  getSheetByName(n) { return this.sheets.get(n) || null; }
  insertSheet(n) {
    if (this.sheets.has(n)) throw new Error('이미 있는 시트 이름');
    const s = new MockSheet(n); this.sheets.set(n, s); return s;
  }
}

// ---------- 환경 생성 ----------
function createGas(opts = {}) {
  const env = {
    sheetId: 'test-sheet-id',
    ss: new MockSpreadsheet(),
    lockBusy: false,
    lockReleases: 0,
    cache: new Map(),
    ttsMode: 'ok',        // ok | fail | throw
    fetchLog: [],
    logs: [],
    errors: []
  };

  function mockResp(req) {
    if (env.ttsMode === 'fail') {
      return { getResponseCode: () => 503, getHeaders: () => ({ 'Content-Type': 'text/html' }), getContent: () => [60, 104] };
    }
    const q = decodeURIComponent((/[?&]q=([^&]*)/.exec(req.url) || [])[1] || '');
    const wav = makeWav(0.4 + q.length * 0.05, 8000);   // 실제 mp3처럼 작게(캐시 100KB 한도 안)
    // GAS getContent()는 부호 있는 바이트(-128~127) 배열을 돌려준다
    const signed = Array.from(wav, (b) => (b > 127 ? b - 256 : b));
    return { getResponseCode: () => 200, getHeaders: () => ({ 'Content-Type': 'audio/mpeg' }), getContent: () => signed };
  }

  const sandbox = {
    console: { log() {}, warn() {}, error: (...a) => env.errors.push(a.map(String).join(' ')) },
    Logger: { log: (m) => env.logs.push(String(m)) },
    SpreadsheetApp: {
      openById(id) {
        if (id !== env.sheetId) throw new Error('Exception: You do not have permission to access the requested document.');
        return env.ss;
      },
      flush() {}
    },
    LockService: {
      getScriptLock() {
        return {
          held: false,
          tryLock() { if (env.lockBusy) return false; this.held = true; return true; },
          waitLock() { if (env.lockBusy) throw new Error('Lock timeout'); this.held = true; },
          releaseLock() { this.held = false; env.lockReleases++; },
          hasLock() { return this.held; }
        };
      }
    },
    CacheService: {
      getScriptCache() {
        return {
          get: (k) => (env.cache.has(k) ? env.cache.get(k) : null),
          put: (k, v) => { if (String(v).length > 100000) throw new Error('Argument too large'); env.cache.set(k, String(v)); },
          remove: (k) => env.cache.delete(k)
        };
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(s) {
        const o = { content: s, mime: null, setMimeType(m) { o.mime = m; return o; }, getContent() { return o.content; } };
        return o;
      }
    },
    HtmlService: {
      createHtmlOutput(html) {
        const o = { html, title: '', meta: {}, setTitle(t) { o.title = t; return o; }, addMetaTag(n, c) { o.meta[n] = c; return o; }, getContent() { return o.html; } };
        return o;
      }
    },
    UrlFetchApp: {
      fetchAll(reqs) {
        env.fetchLog.push(...reqs);
        if (env.ttsMode === 'throw') throw new Error('Address unavailable');
        return reqs.map(mockResp);
      },
      fetch(url, o) { return sandbox.UrlFetchApp.fetchAll([Object.assign({ url }, o || {})])[0]; }
    },
    Utilities: {
      DigestAlgorithm: { MD5: 'MD5' },
      Charset: { UTF_8: 'UTF-8' },
      base64Encode: (bytes) => Buffer.from(bytes.map((b) => b & 255)).toString('base64'),
      computeDigest: (alg, s) => Array.from(crypto.createHash('md5').update(String(s), 'utf8').digest(), (b) => (b > 127 ? b - 256 : b)),
      getUuid: () => crypto.randomUUID()
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CODE_PATH, 'utf8'), sandbox, { filename: 'Code.gs' });

  // 설정값 주입(Code.gs의 전역 var를 덮어씀)
  const cfg = Object.assign({ SPREADSHEET_ID: env.sheetId, HOST_KEY: 'host-key-0123456789abcdef', APP_URL: 'https://example.github.io/maum-sori/' }, opts);
  vm.runInContext(
    'SPREADSHEET_ID=' + JSON.stringify(cfg.SPREADSHEET_ID) + ';HOST_KEY=' + JSON.stringify(cfg.HOST_KEY) + ';APP_URL=' + JSON.stringify(cfg.APP_URL) + ';',
    sandbox
  );

  return {
    env,
    ctx: sandbox,
    hostKey: cfg.HOST_KEY,
    run: (code) => vm.runInContext(code, sandbox),
    // doPost를 HTTP처럼 호출: 본문 문자열 그대로 전달
    postRaw(body) {
      const out = sandbox.doPost({ postData: { contents: body, type: 'text/plain' } });
      return { text: out.getContent(), mime: out.mime };
    },
    post(fn, arg) { return JSON.parse(this.postRaw(JSON.stringify({ fn, arg })).text); },
    // google.script.run 경로
    call(fn, arg) { return JSON.parse(JSON.stringify(sandbox.api(fn, arg))); },
    sheet() { return env.ss.getSheetByName('messages'); },
    rows() {
      const sh = env.ss.getSheetByName('messages');
      if (!sh) return [];
      return sh.cells.slice(1).filter((r) => r && r[0]);
    }
  };
}

module.exports = { createGas, makeWav };
