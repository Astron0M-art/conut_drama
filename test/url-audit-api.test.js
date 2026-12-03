'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const { exportDocx } = require('../lib/format');

const apiKey = 'local-test-audit-key-with-32-characters';
const downloadSignature = 'fixture-signature-keep-out-of-response';
const docxType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const makeScript = (length) => exportDocx([
  '《测试剧本》', '正文内容', '第1集', '1-1 日 内 客厅', '人物：主角',
  '△' + '他'.repeat(length),
]);
const scripts = new Map([549, 550, 1000, 1001].map((n) => ['/script-' + n, makeScript(n)]));
scripts.set('/format-error', exportDocx(['《测试剧本》', '缺少正文标题与集号']));
scripts.set('/not-word', Buffer.from('<html>expired link</html>'));
scripts.set('/broken-docx', Buffer.from([0x50, 0x4b, 0x03, 0x04]));

let source;
let sourceOrigin;
let child;
let auditOrigin;
let downloads = 0;
const forwardedAuthorization = [];

before(async () => {
  source = http.createServer((req, res) => {
    downloads++;
    forwardedAuthorization.push(req.headers.authorization);
    const url = new URL(req.url, sourceOrigin);
    if (url.searchParams.get('sig') !== downloadSignature) {
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: '/script-550?sig=' + downloadSignature }).end();
      return;
    }
    if (url.pathname === '/oversize') {
      res.writeHead(200, { 'Content-Type': docxType, 'Content-Length': 30 * 1024 * 1024 + 1 });
      res.flushHeaders();
      return;
    }
    const body = scripts.get(url.pathname);
    if (!body) {
      res.writeHead(404).end('not found, sig=' + downloadSignature);
      return;
    }
    res.writeHead(200, { 'Content-Type': docxType, 'Content-Length': body.length }).end(body);
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  sourceOrigin = 'http://127.0.0.1:' + source.address().port;

  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH: 'local-user:local-password',
      SESSION_SECRET: 'local-test-session',
      SCRIPT_AUDIT_API_KEY: apiKey,
      SCRIPT_AUDIT_DOWNLOAD_ORIGINS: sourceOrigin,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  auditOrigin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('审核测试服务启动超时')), 8000);
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(out);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[0]);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('审核测试服务提前退出 ' + code));
    });
  });
});

after(() => {
  child?.kill();
  source?.close();
  source?.closeAllConnections();
});

const sourceUrl = (route) => sourceOrigin + route + '?sig=' + downloadSignature;

async function audit(url, { token = apiKey, wordCount } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(auditOrigin + '/api/v1/audit', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url, wordCount }),
    signal: AbortSignal.timeout(6000),
  });
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ['passed', 'reason']);
  assert.equal(typeof result.passed, 'boolean');
  assert.equal(typeof result.reason, 'string');
  assert.ok(!result.reason.includes(downloadSignature) && !result.reason.includes(apiKey));
  return { status: response.status, ...result };
}

test('下载审核复用原有字数口径，550 和 1000 字都通过', async () => {
  for (const n of [550, 1000]) {
    assert.deepEqual(await audit(sourceUrl('/script-' + n)), { status: 200, passed: true, reason: '' });
  }
  for (const n of [549, 1001]) {
    const result = await audit(sourceUrl('/script-' + n));
    assert.equal(result.status, 200);
    assert.equal(result.passed, false);
    assert.match(result.reason, /第\s*1\s*集/);
    assert.ok(result.reason.includes(String(n)) || result.reason.includes(n.toLocaleString('zh-CN')));
  }
  assert.ok(forwardedAuthorization.every((value) => value === undefined));
});

test('DOCX 可读但格式不合格时返回业务判定和具体原因', async () => {
  const result = await audit(sourceUrl('/format-error'));
  assert.equal(result.status, 200);
  assert.equal(result.passed, false);
  assert.match(result.reason, /正文/);
});

test('调用方可指定字数区间，非法口径在下载前拒绝', async () => {
  const wordCount = { min: 549, max: 1001 };
  for (const n of [549, 1001]) {
    assert.deepEqual(await audit(sourceUrl('/script-' + n), { wordCount }), {
      status: 200, passed: true, reason: '',
    });
  }
  const beforeDownload = downloads;
  for (const invalid of [550, { min: 1000, max: 550 }, { min: -1, max: 550 }]) {
    const result = await audit(sourceUrl('/script-550'), { wordCount: invalid });
    assert.equal(result.status, 400);
    assert.equal(result.passed, false);
    assert.ok(result.reason);
  }
  assert.equal(downloads, beforeDownload);
});

test('未授权或来源不在配置中时拒绝发起下载', async () => {
  const beforeDownload = downloads;
  const results = [
    [await audit(sourceUrl('/script-550'), { token: null }), 401],
    [await audit(sourceUrl('/script-550'), { token: 'wrong-key' }), 401],
    [await audit(auditOrigin + '/script-550'), 403],
  ];
  for (const [result, status] of results) {
    assert.equal(result.status, status);
    assert.equal(result.passed, false);
    assert.ok(result.reason);
  }
  assert.equal(downloads, beforeDownload);
});

test('下载失败、响应超限和无法解析文件可与格式不通过区分', async () => {
  for (const [route, status] of [
    ['/missing', 502], ['/redirect', 502], ['/oversize', 413],
    ['/not-word', 422], ['/broken-docx', 422],
  ]) {
    const beforeDownload = downloads;
    const result = await audit(sourceUrl(route));
    assert.equal(result.status, status);
    assert.equal(result.passed, false);
    assert.ok(result.reason);
    assert.equal(downloads, beforeDownload + 1);
  }
});
