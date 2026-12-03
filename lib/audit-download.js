'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');

const nonPublic = new BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublic.addSubnet(base, prefix);

const failure = (status, message) => Object.assign(new Error(message), { status });
const badOrigin = () => failure(403, '剧本下载地址不在允许的来源内');
const tooLarge = () => failure(413, '剧本文件超过大小限制');
const insecureLoopback = (url) => url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);

function parseUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) ||
      /[\x00-\x20\x7f\\#]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch { return null; }
}

function isHttpsOrigin(url) {
  return url.protocol === 'https:' && !url.hostname.includes(':') &&
    (isIP(url.hostname) !== 4 || !nonPublic.check(url.hostname));
}

function parseAuditOrigins(value, { allowLoopback = false } = {}) {
  const origins = new Set();
  for (const entry of String(value || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const url = parseUrl(entry);
    if (!url || url.pathname !== '/' || entry.includes('?') ||
        !(isHttpsOrigin(url) || (allowLoopback && insecureLoopback(url)))) {
      throw new Error('审核下载来源配置无效，请填写完整的 HTTPS 来源');
    }
    origins.add(url.origin);
  }
  return origins;
}

async function downloadAuditDocx(input, { origins, maxBytes, timeoutMs = 15000 }) {
  const url = parseUrl(input);
  if (!url) throw failure(400, '请提供有效的剧本下载 URL');
  const loopback = insecureLoopback(url);
  if ((!loopback && !isHttpsOrigin(url)) || !origins.has(url.origin)) throw badOrigin();

  const signal = AbortSignal.timeout(timeoutMs);
  const request = loopback ? http.request : https.request;
  return new Promise((resolve, reject) => {
    const networkFailure = (error) => reject(signal.aborted
      ? failure(504, '下载剧本超时')
      : error?.status === 403 ? badOrigin() : failure(502, '无法下载剧本文件'));
    const req = request(url, {
      agent: false,
      family: 4,
      signal,
      headers: { 'Accept-Encoding': 'identity' },
      // The request opens the connection using this exact checked address.
      lookup(host, options, callback) {
        const done = (address) => options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4);
        if (loopback) return done('127.0.0.1');
        dns.lookup(host, { family: 4 }, (error, address) => {
          if (error) return callback(error);
          if (nonPublic.check(address)) return callback(badOrigin());
          done(address);
        });
      },
    }, (response) => {
      response.on('error', networkFailure);
      const abort = (error) => { response.destroy(); reject(error); };
      if (response.statusCode !== 200) return abort(failure(502, '剧本下载链接未直接返回文件'));
      if (Number(response.headers['content-length']) > maxBytes) return abort(tooLarge());
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) return abort(tooLarge());
        chunks.push(chunk);
      });
      response.on('end', () => {
        const bytes = Buffer.concat(chunks, size);
        if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0x504b0304) {
          return reject(failure(422, '下载内容无法读取为 Word 文档（.docx）'));
        }
        resolve(bytes);
      });
    });
    req.on('error', networkFailure);
    req.end();
  });
}

module.exports = { parseAuditOrigins, downloadAuditDocx };
