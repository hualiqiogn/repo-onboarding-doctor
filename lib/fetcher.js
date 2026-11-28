'use strict';

/**
 * 仓库抓取模块：校验链接、把仓库取到临时目录、读取文件、提取 commit 元信息。
 * 只做「取数」，不做业务判断——分析逻辑在 analyzer.js。
 *
 * 两种取数通道（按优先级）：
 *  A) GitHub codeload tarball + REST API —— 无 git 依赖、无 CONNECT 隧道问题，快且稳；
 *  B) git clone --depth 1 —— 兜底，适配非 GitHub 或 A 通道失败的场景。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_FILES = 4000;
const CLONE_TIMEOUT_MS = 60000;
const HTTP_TIMEOUT_MS = 25000;

const DEFAULT_ALLOWED_HOSTS = ['github.com', 'www.github.com', 'api.github.com', 'codeload.github.com'];

/** 校验并解析仓库链接 */
function parseRepoUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请输入一个 Git 仓库链接');
  let u;
  try { u = new URL(input.trim()); } catch { throw new Error('链接格式不合法，请粘贴完整的 http(s) 仓库地址'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('只支持 http(s) 协议的仓库链接');

  const allowed = (process.env.ALLOWED_HOSTS || DEFAULT_ALLOWED_HOSTS.join(','))
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(u.hostname.toLowerCase())) {
    throw new Error(`出于安全考虑，仅允许这些主机：${allowed.join(', ')}。如需其它公开 Git 服务，请设置 ALLOWED_HOSTS 环境变量。`);
  }

  const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length < 2 || !parts[0] || !parts[1]) throw new Error('无法从链接中解析出 owner/repo，请检查地址');
  const owner = parts[0];
  let repo = parts[1];
  if (repo.endsWith('.git')) repo = repo.slice(0, -4);
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error('owner/repo 含非法字符');
  }
  return {
    url: `https://github.com/${owner}/${repo}.git`,
    host: u.hostname === 'github.com' ? 'github.com' : u.hostname,
    owner, repo, fullName: `${owner}/${repo}`,
  };
}

// ---------- HTTP 工具 ----------

function httpGet(urlString, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlString); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent': 'repo-onboarding-doctor/1.0',
      Accept: opts.accept || '*/*',
      ...(opts.headers || {}),
    };
    const req = mod.get(u, { headers, timeout: opts.timeout || HTTP_TIMEOUT_MS }, (res) => {
      // 跟随重定向（codeload 有时会跳）
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        if (opts.redirects >= 4) return reject(new Error('重定向次数过多'));
        return httpGet(next, { ...opts, redirects: (opts.redirects || 0) + 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} ${urlString}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${urlString}`)));
    req.on('error', reject);
  });
}

/** 通过 GitHub REST API 获取 HEAD commit 信息（也用于缓存 key） */
async function githubHead(fullName) {
  try {
    const buf = await httpGet(`https://api.github.com/repos/${fullName}/commits`, {
      accept: 'application/vnd.github+json',
      headers: process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {},
      timeout: 12000,
    });
    const arr = JSON.parse(buf.toString('utf8'));
    const c = Array.isArray(arr) ? arr[0] : null;
    if (!c) return null;
    return {
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      branch: '',
      date: c.commit?.committer?.date || '',
      message: (c.commit?.message || '').split('\n')[0],
      source: 'api',
    };
  } catch { return null; }
}

/** 通道 A：下载 codeload tarball 并解压到临时目录 */
function fetchViaTarball(parsed, dest) {
  const tmpFile = path.join(os.tmpdir(), `repo-doctor-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`);
  try {
    // codeload 的 HEAD 引用指向默认分支
    const urls = [
      `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/HEAD`,
      `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/refs/heads/main`,
      `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/refs/heads/master`,
    ];
    let lastErr;
    let downloaded = false;
    for (const url of urls) {
      try {
        httpGetSync(url, tmpFile);
        if (fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 100) { downloaded = true; break; }
      } catch (e) { lastErr = e; }
    }
    if (!downloaded) throw lastErr || new Error('tarball 下载失败');
    fs.mkdirSync(dest, { recursive: true });
    // 规避 Windows 盘符路径在 GNU tar 中被当成远程主机的问题：
    // 把压缩包放进目标目录，参数全用相对路径，并指定 cwd。
    const localTar = path.join(dest, '_archive.tar.gz');
    fs.copyFileSync(tmpFile, localTar);

    // 智能筛选：大仓库只解压「体检相关」文件，避免为几万个无关文件付出解压时间。
    const list = execFileSync('tar', ['-tzf', '_archive.tar.gz'], {
      cwd: dest, encoding: 'utf8', maxBuffer: 30 * 1024 * 1024, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entries = list.split('\n').filter(Boolean);
    let wanted = entries.filter(isRelevantEntry);
    if (wanted.length === 0) throw new Error('仓库中没有可分析的文件');

    // 超大仓库只取有限文件：优先顶层文档/清单/启动脚本，再按路径顺序补齐源码。
    // 体检只需要工程结构与高风险信号，不需要读完全部源码。
    const MAX_EXTRACT = 1200;
    if (wanted.length > MAX_EXTRACT) {
      const priority = [];
      const rest = [];
      for (const e of wanted) {
        const depth = e.split('/').length;
        if (depth <= 2 && RELEVANT_NAME.test(e)) priority.push(e); else rest.push(e);
      }
      wanted = priority.concat(rest).slice(0, MAX_EXTRACT);
    }

    // 用 tar 的 -T 参数从「文件清单」读取，彻底规避 Windows 命令行长度限制（ENAMETOOLONG）
    const listFile = path.join(dest, '_wanted.txt');
    fs.writeFileSync(listFile, wanted.join('\n') + '\n', 'utf8');
    execFileSync('tar', ['-xzf', '_archive.tar.gz', '--strip-components=1', '-T', '_wanted.txt'], {
      cwd: dest, timeout: 90000, stdio: 'pipe',
    });
    fs.unlinkSync(listFile);
    fs.unlinkSync(localTar);
    return true;
  } catch (e) {
    return false;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

// 下载 tarball 直接落盘：避免大仓库经 stdout 管道 + maxBuffer 造成的卡顿/超时。
function httpGetSync(url, outFile) {
  return execFileSync('curl', ['-sSL', '--fail', '--max-time', '45', '-A', 'repo-onboarding-doctor/1.0', '-o', outFile, url], {
    timeout: 50000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 通道 B：git 浅克隆兜底 */
function fetchViaGit(url, dest) {
  try {
    execFileSync('git', ['clone', '--depth', '1', '--quiet', url, dest], {
      timeout: CLONE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return true;
  } catch { return false; }
}

// 体检相关的文件：文档、依赖清单、启动脚本、源码、配置、CI、脚本。
// 测试证书（.key/.pem/.jks/.crt）与二进制资源不解压——它们既拖慢速度又制造误报。
const RELEVANT_EXT = /\.(md|markdown|rst|txt|json|ya?ml|toml|xml|properties|gradle|kts|java|kt|py|js|jsx|ts|tsx|go|rs|rb|php|cs|cpp|c|h|sh|bat|cmd|ps1|vbs|sql|html|css|scss|vue|svelte|dockerfile|makefile|lock|mod|sum|ini|cfg|conf|env|editorconfig|gitignore|npmrc|yarnrc)$/i;
const RELEVANT_NAME = /(^|\/)(readme|license|notice|changelog|contributing|dockerfile|makefile|procfile|package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|pom\.xml|build\.gradle(\.kts)?|requirements\.txt|pyproject\.toml|pipfile|go\.mod|cargo\.toml|composer\.json|gemfile|mvnw|gradlew|\.env(\.[a-z0-9_-]+)?|start\.sh|run\.sh)(\.|$)/i;
const SKIP_PATH_SEGMENT = /(^|\/)(node_modules|\.git|test-?resources?|fixtures?|target|dist|build|vendor|\.gradle|\.mvn)(\/|$)/i;

function isRelevantEntry(entry) {
  const e = entry.replace(/^\.\//, '');
  const base = e.split('/').pop();
  // 顶层文档 / 清单 / 启动脚本一律保留（即使深层路径被过滤）
  if (RELEVANT_NAME.test(e) && !SKIP_PATH_SEGMENT.test(e)) return true;
  if (SKIP_PATH_SEGMENT.test(e)) return false;
  if (/\.(key|pem|jks|crt|der|p12|pfx|jar|war|png|jpg|jpeg|gif|ico|pdf|zip|gz|woff2?|ttf|eot|mp4|mp3)$/i.test(base)) return false;
  return RELEVANT_EXT.test(base) || /^(dockerfile|makefile|procfile|\.env)/i.test(base);
}

/** 取仓库到唯一临时目录，返回 { dir, commit, channel } */
async function fetchRepo(parsed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-doctor-'));
  const apiCommit = await githubHead(parsed.fullName);

  let channel = 'tarball';
  let ok = fetchViaTarball(parsed, dir);
  if (!ok) {
    channel = 'git-clone';
    ok = fetchViaGit(parsed.url, dir);
  }
  if (!ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error('仓库获取失败：tarball 下载与 git clone 均不可用（可能不存在、私有或网络不通）');
  }

  let commit;
  if (channel === 'git-clone') {
    commit = gitCommitInfo(dir);
  } else {
    commit = apiCommit || { sha: '', shortSha: '', branch: 'HEAD', date: '', message: '', source: 'tarball' };
    commit.branch = commit.branch || 'HEAD';
  }
  return { dir, commit, channel };
}

function gitCommitInfo(dir) {
  const run = (args) => {
    try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
    catch { return ''; }
  };
  return {
    sha: run(['rev-parse', 'HEAD']),
    shortSha: run(['rev-parse', '--short', 'HEAD']),
    branch: run(['rev-parse', '--abbrev-ref', 'HEAD']),
    date: run(['log', '-1', '--format=%cI']),
    message: run(['log', '-1', '--format=%s']),
    source: 'git',
  };
}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  '.gradle', '.mvn', '__pycache__', '.venv', 'venv', 'coverage',
  'bower_components', '.next', '.nuxt', 'bin', 'obj',
]);

function readFiles(dir) {
  const files = [];
  let skipped = 0;
  function walk(current) {
    if (files.length >= MAX_TOTAL_FILES) return;
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_TOTAL_FILES) break;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(abs);
      } else if (entry.isFile()) {
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        if (stat.size > MAX_FILE_BYTES) { skipped++; continue; }
        let content;
        try { content = fs.readFileSync(abs, 'utf8'); } catch { skipped++; continue; }
        if (content.includes('\u0000')) { skipped++; continue; }
        files.push({
          relPath: path.relative(dir, abs).split(path.sep).join('/'),
          absPath: abs, size: stat.size, content,
          truncated: stat.size === MAX_FILE_BYTES,
        });
      }
    }
  }
  walk(dir);
  return { files, skipped, totalFiles: files.length };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

module.exports = {
  parseRepoUrl, fetchRepo, githubHead, readFiles, cleanup,
  MAX_FILE_BYTES, MAX_TOTAL_FILES,
};
