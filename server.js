'use strict';

/**
 * Repo Onboarding Doctor —— HTTP 服务入口（零第三方依赖，仅用 Node 内置模块）。
 * 启动：node server.js   然后访问 http://localhost:3000
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { runCheck, parseRepoUrl } = require('./lib/report');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  let filePath = path.join(PUBLIC_DIR, path.normalize(decodeURIComponent(rel)).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    const ext = path.extname(filePath).toLowerCase();
    send(res, 200, data, MIME[ext] || 'application/octet-stream');
  });
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handleAnalyze(req, res) {
  try {
    const raw = await readBody(req);
    let body;
    try { body = JSON.parse(raw); } catch { return send(res, 400, { error: '请求体必须是合法 JSON' }); }
    if (!body.repoUrl) return send(res, 400, { error: '缺少 repoUrl 字段' });

    // 先做一次链接校验，给出友好错误
    try { parseRepoUrl(body.repoUrl); } catch (e) { return send(res, 400, { error: e.message }); }

    const report = await runCheck(body.repoUrl, { noCache: !!body.noCache });
    send(res, 200, report);
  } catch (err) {
    send(res, 500, { error: err.message || '体检过程出现未知错误' });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, service: 'repo-onboarding-doctor', time: new Date().toISOString() });
  }
  if (req.method === 'POST' && url.pathname === '/api/analyze') {
    return handleAnalyze(req, res);
  }
  if (req.method === 'GET' && (url.pathname === '/' || !url.pathname.startsWith('/api/'))) {
    return serveStatic(req, res, url.pathname);
  }
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`Repo Onboarding Doctor 已启动: http://localhost:${PORT}`);
});
