'use strict';

/**
 * 核心分析引擎。输入 fetcher.readFiles() 收集到的文件列表，输出结构化发现。
 * 每个检查项都返回 { present, score, evidence, detail }，便于前端可视化与评分模块消费。
 */

const path = require('node:path');

// ---------- 规则表 ----------

const README_RE = /^readme(\.[a-z0-9]+)?$/i;

const DEPENDENCY_MANIFESTS = [
  { file: /^package\.json$/i, name: 'npm / package.json', ecosystem: 'Node.js' },
  { file: /^package-lock\.json$/i, name: 'npm lockfile', ecosystem: 'Node.js' },
  { file: /^yarn\.lock$/i, name: 'yarn lockfile', ecosystem: 'Node.js' },
  { file: /^pnpm-lock\.yaml$/i, name: 'pnpm lockfile', ecosystem: 'Node.js' },
  { file: /^pom\.xml$/i, name: 'Maven / pom.xml', ecosystem: 'Java' },
  { file: /^build\.gradle(\.kts)?$/i, name: 'Gradle', ecosystem: 'Java' },
  { file: /^requirements\.txt$/i, name: 'pip / requirements.txt', ecosystem: 'Python' },
  { file: /^pyproject\.toml$/i, name: 'pyproject.toml', ecosystem: 'Python' },
  { file: /^Pipfile$/i, name: 'Pipfile', ecosystem: 'Python' },
  { file: /^go\.mod$/i, name: 'Go modules', ecosystem: 'Go' },
  { file: /^Cargo\.toml$/i, name: 'Cargo', ecosystem: 'Rust' },
  { file: /^composer\.json$/i, name: 'Composer', ecosystem: 'PHP' },
  { file: /^Gemfile$/i, name: 'Bundler', ecosystem: 'Ruby' },
];

const STARTUP_FILES = [
  { file: /^dockerfile(\..+)?$/i, label: 'Dockerfile' },
  { file: /^docker-compose(\.yml|\.yaml)$/i, label: 'docker-compose' },
  { file: /^compose(\.yml|\.yaml)$/i, label: 'compose' },
  { file: /^Makefile$/i, label: 'Makefile' },
  { file: /^start\.sh$/i, label: 'start.sh' },
  { file: /^run\.sh$/i, label: 'run.sh' },
  { file: /^mvnw(\.cmd)?$/i, label: 'Maven Wrapper' },
  { file: /^gradlew(\.bat)?$/i, label: 'Gradle Wrapper' },
  { file: /^Procfile$/i, label: 'Procfile' },
  { file: /\.(yml|yaml)$/i, label: 'CI 工作流', contentRe: /^\s*(name|on|jobs):/mi, pathRe: /\.github\/workflows\//i },
];

const WINDOWS_SCRIPT_RE = /\.(bat|cmd|ps1|vbs|wsf|js)$/i;
// .js 只在明确是 Windows 脚本宿主（wscript/cscript）时才计入，避免把所有前端 js 都算成 Windows 脚本
const WINDOWS_SCRIPT_HOST_RE = /\b(wscript|cscript|powershell|cmd\.exe)\b/i;

// 硬编码路径：盘符路径、用户主目录、Unix 绝对路径（排除 /usr /bin 等常见系统路径由调用方过滤）
const HARDCODED_PATH_RULES = [
  { id: 'win-drive', label: 'Windows 盘符绝对路径', re: /\b[A-Za-z]:\\[^\s"'`]{2,}/g, severity: 'high' },
  { id: 'win-drive-slash', label: 'Windows 盘符斜杠路径', re: /\b[A-Za-z]:\/[^\s"'`]{2,}/g, severity: 'medium' },
  { id: 'mac-home', label: 'macOS 用户目录 /Users/', re: /\/Users\/[A-Za-z0-9._-]+/g, severity: 'high' },
  { id: 'linux-home', label: 'Linux 用户目录 /home/', re: /\/home\/[A-Za-z0-9._-]+/g, severity: 'medium' },
  { id: 'tmp-abs', label: '绝对路径 /tmp/ /var/ /opt/', re: /\/(?:tmp|var|opt)\/[A-Za-z0-9._-]{2,}/g, severity: 'low' },
  { id: 'unc', label: 'UNC 网络路径', re: /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$\\-]+(\\[A-Za-z0-9._$\\-]+)*/g, severity: 'high' },
];

// 密钥 / 敏感信息。每条规则都要「宁可多报不可漏报」，但用 severity 区分确认度。
const SECRET_RULES = [
  { id: 'openai-key', label: 'OpenAI / sk- 密钥', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, severity: 'critical' },
  { id: 'aliyun-akid', label: '阿里云 AccessKey ID (AKID/LTAI)', re: /\b(?:AKID|LTAI)[A-Za-z0-9]{12,}\b/g, severity: 'critical' },
  { id: 'aws-akid', label: 'AWS AccessKey ID (AKIA/ASIA)', re: /\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/g, severity: 'critical' },
  { id: 'private-key', label: 'PEM 私钥', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g, severity: 'critical' },
  { id: 'github-token', label: 'GitHub Token (ghp_/gho_/github_pat_)', re: /\b(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{20,}\b/g, severity: 'critical' },
  { id: 'slack-token', label: 'Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, severity: 'critical' },
  { id: 'bearer', label: 'Bearer 令牌硬编码', re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/g, severity: 'high' },
  { id: 'generic-secret', label: '疑似硬编码 credential', re: /\b(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\b\s*[:=]\s*["'][^"'\n]{6,}["']/gi, severity: 'medium' },
  { id: 'jwt', label: 'JWT 令牌', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, severity: 'high' },
];

const ENV_FILE_RE = /(^|\/)\.env(?:\.[a-z0-9_-]+)?$/i;

// 示例 / 测试 / 文档目录：其中的通用凭据、示例路径默认视为低置信度噪声。
const NON_PROD_PATH_RE = /(^|\/)(examples?|test|tests|spec|docs?|demo|samples?|fixtures?)(\/|$)/i;

// 明显是占位符 / 教学示例的凭据值
const PLACEHOLDER_SECRET_RE = /\b(your[_-]?|example|sample|placeholder|dummy|fake|test|demo|shhhh|keyboard cat|foobar|some secret|manny|very secret|changeme|xxx+|todo|foo|bar)\b/i;

// ---------- 工具函数 ----------

function lineOf(content, index) {
  return content.slice(0, index).split('\n').length;
}
function snippetOf(content, index, match) {
  const start = content.lastIndexOf('\n', index) + 1;
  let end = content.indexOf('\n', index + match.length);
  if (end === -1) end = content.length;
  return content.slice(start, end).trim().slice(0, 160);
}
function evidence(file, line, text) {
  return { file, line: line || 1, text: String(text || '').slice(0, 160) };
}
function collectMatches(content, regex, transform) {
  const out = [];
  let m;
  regex.lastIndex = 0;
  while ((m = regex.exec(content)) !== null) {
    out.push(transform ? transform(m) : m[0]);
    if (m[0].length === 0) regex.lastIndex++;
  }
  return out;
}

// ---------- 各检查项 ----------

function analyzeReadme(files) {
  const readme = files.find((f) => README_RE.test(path.basename(f.relPath)));
  if (!readme) {
    return { present: false, score: 0, evidence: [], checks: {}, detail: '仓库中未发现 README 文件' };
  }
  const c = readme.content;
  const checks = {
    installation: /(install\w*|setup|安装|依赖|getting started|quick ?start|入门)/i.test(c),
    usage: /(usage|run\w*|start\w*|使用|运行|how to|example|示例|快速开始)/i.test(c),
    config: /(config\w*|配置|environment\w*|\.env|环境变量)/i.test(c),
    apiOrFeature: /(api|feature\w*|功能|接口|documentation|文档)/i.test(c),
    license: /(license|许可|协议|MIT|Apache)/i.test(c),
  };
  const filled = Object.values(checks).filter(Boolean).length;
  const lengthScore = c.length > 600 ? 25 : c.length > 200 ? 20 : c.length > 80 ? 14 : 5;
  const sectionScore = Math.round((filled / 5) * 85);
  return {
    present: true,
    file: readme.relPath,
    length: c.length,
    score: Math.min(100, lengthScore + sectionScore),
    checks,
    evidence: [evidence(readme.relPath, 1, `${path.basename(readme.relPath)} · ${c.length} 字符`)],
    detail: `README 存在（${c.length} 字符），覆盖 ${filled}/5 个关键章节`,
  };
}

function analyzeDependencies(files) {
  const found = [];
  const seen = new Set();
  for (const f of files) {
    const base = path.basename(f.relPath);
    for (const rule of DEPENDENCY_MANIFESTS) {
      if (rule.file.test(base) && !seen.has(base)) {
        seen.add(base);
        found.push({ file: f.relPath, name: rule.name, ecosystem: rule.ecosystem });
      }
    }
  }
  const ecosystems = [...new Set(found.map((f) => f.ecosystem))];
  const hasLock = found.some((f) => /lock/i.test(f.name));
  let score = 0;
  if (found.length) score += 60;
  if (hasLock) score += 25;
  if (ecosystems.length >= 1) score += 15;
  score = Math.min(100, score);
  return {
    present: found.length > 0,
    score,
    files: found,
    ecosystems,
    hasLock,
    evidence: found.map((f) => evidence(f.file, 1, `${f.name} (${f.ecosystem})`)),
    detail: found.length
      ? `发现 ${found.length} 个依赖清单（${ecosystems.join('、')}）${hasLock ? '，含 lockfile' : '，缺少 lockfile'}`
      : '未发现任何依赖清单文件',
  };
}

function analyzeStartup(files) {
  const found = [];
  for (const f of files) {
    const base = path.basename(f.relPath);
    for (const rule of STARTUP_FILES) {
      let hit = rule.file.test(base);
      if (hit && rule.pathRe && !rule.pathRe.test(f.relPath)) hit = false;
      if (hit && rule.contentRe && !rule.contentRe.test(f.content)) hit = false;
      if (hit) {
        found.push({ file: f.relPath, label: rule.label });
        break;
      }
    }
  }
  // 补充：package.json 里的 scripts.start / dev 也算启动入口
  for (const f of files) {
    if (/^package\.json$/i.test(path.basename(f.relPath))) {
      try {
        const pkg = JSON.parse(f.content);
        const scripts = pkg.scripts || {};
        const keys = ['start', 'dev', 'serve', 'run'].filter((k) => scripts[k]);
        if (keys.length) found.push({ file: f.relPath, label: `npm scripts: ${keys.join(', ')}` });
      } catch { /* 忽略解析失败的 package.json */ }
    }
  }
  const score = found.length === 0 ? 0 : found.length === 1 ? 65 : found.length === 2 ? 85 : 100;
  return {
    present: found.length > 0,
    score,
    files: found,
    evidence: found.map((f) => evidence(f.file, 1, f.label)),
    detail: found.length ? `发现 ${found.length} 处启动入口` : '未发现明确的启动脚本 / 容器配置',
  };
}

function analyzeWindowsScripts(files) {
  const found = [];
  for (const f of files) {
    const base = path.basename(f.relPath);
    if (!WINDOWS_SCRIPT_RE.test(base)) continue;
    if (/\.js$/i.test(base) && !WINDOWS_SCRIPT_HOST_RE.test(f.content)) continue;
    found.push({
      file: f.relPath,
      ext: path.extname(base).toLowerCase(),
      line: 1,
      text: `Windows 专用脚本 ${path.extname(base)}`,
    });
  }
  return {
    present: found.length > 0,
    count: found.length,
    findings: found,
    evidence: found.slice(0, 50).map((x) => evidence(x.file, x.line, x.text)),
    detail: found.length
      ? `发现 ${found.length} 个 Windows 专用脚本，跨平台接入需额外处理`
      : '未发现 Windows 专用脚本',
  };
}

function analyzeHardcodedPaths(files) {
  const found = [];
  for (const f of files) {
    const isExample = NON_PROD_PATH_RE.test(f.relPath);
    for (const rule of HARDCODED_PATH_RULES) {
      let m;
      rule.re.lastIndex = 0;
      while ((m = rule.re.exec(f.content)) !== null) {
        // /tmp /var /opt 这类通用临时路径在文档与测试中极常见，只在高置信场景报告
        if (rule.id === 'tmp-abs') {
          const snippet = snippetOf(f.content, m.index, m);
          if (isExample || /\b(cd|mkdir|touch|rm|cat|echo)\b/.test(snippet)) { if (m[0].length === 0) rule.re.lastIndex++; continue; }
        }
        // UNC 命中在 JS 正则转义里常见（\\foo\\bar），要求片段不含正则/转义特征
        if (rule.id === 'unc') {
          const snippet = snippetOf(f.content, m.index, m);
          if (/[(){}[\]|?*+]|\\\\|\\u|\/\\\\/.test(snippet) || isExample) { if (m[0].length === 0) rule.re.lastIndex++; continue; }
        }
        found.push({
          file: f.relPath,
          line: lineOf(f.content, m.index),
          ruleId: rule.id,
          label: rule.label,
          severity: rule.severity,
          text: snippetOf(f.content, m.index, m),
        });
        if (m[0].length === 0) rule.re.lastIndex++;
        if (found.length >= 400) break;
      }
    }
  }
  const high = found.filter((x) => x.severity === 'high').length;
  return {
    present: found.length > 0,
    count: found.length,
    highCount: high,
    findings: found.slice(0, 200),
    evidence: found.slice(0, 30).map((x) => evidence(x.file, x.line, x.text)),
    detail: found.length ? `发现 ${found.length} 处硬编码路径（其中高危 ${high} 处）` : '未发现硬编码路径',
  };
}

function analyzeSecrets(files) {
  const found = [];
  for (const f of files) {
    for (const rule of SECRET_RULES) {
      let m;
      rule.re.lastIndex = 0;
      while ((m = rule.re.exec(f.content)) !== null) {
        const raw = m[0];
        const isExample = NON_PROD_PATH_RE.test(f.relPath);
        // 高置信规则（真实密钥格式）在任何目录都报；通用凭据规则在示例/测试中降级跳过
        if (rule.id === 'generic-secret' && (isExample || PLACEHOLDER_SECRET_RE.test(raw))) {
          if (raw.length === 0) rule.re.lastIndex++;
          continue;
        }
        found.push({
          file: f.relPath,
          line: lineOf(f.content, m.index),
          ruleId: rule.id,
          label: rule.label,
          severity: rule.severity,
          text: snippetOf(f.content, m.index, m),
        });
        if (raw.length === 0) rule.re.lastIndex++;
        if (found.length >= 400) break;
      }
    }
  }
  const envFiles = files
    .filter((f) => ENV_FILE_RE.test(f.relPath))
    .map((f) => ({ file: f.relPath, line: 1, ruleId: 'env-committed', label: '.env 文件入库', severity: 'critical', text: '仓库中包含 .env 环境配置文件' }));
  found.push(...envFiles);

  // 去重：同文件同规则只保留前 3 条，避免刷屏
  const keyCount = new Map();
  const deduped = found.filter((x) => {
    const k = `${x.file}::${x.ruleId}`;
    const n = keyCount.get(k) || 0;
    keyCount.set(k, n + 1);
    return n < 3;
  });

  const critical = deduped.filter((x) => x.severity === 'critical').length;
  const high = deduped.filter((x) => x.severity === 'high').length;
  return {
    present: deduped.length > 0,
    count: deduped.length,
    criticalCount: critical,
    highCount: high,
    envFileCount: envFiles.length,
    findings: deduped.slice(0, 200),
    evidence: deduped.slice(0, 30).map((x) => evidence(x.file, x.line, x.text)),
    detail: deduped.length
      ? `发现 ${deduped.length} 处敏感信息（严重 ${critical} / 高危 ${high}）`
      : '未发现明显的密钥或敏感信息',
  };
}

/** 主入口 */
function analyze(files, meta = {}) {
  const completeness = {
    readme: analyzeReadme(files),
    dependencies: analyzeDependencies(files),
    startup: analyzeStartup(files),
  };
  const risks = {
    windowsScripts: analyzeWindowsScripts(files),
    hardcodedPaths: analyzeHardcodedPaths(files),
    secrets: analyzeSecrets(files),
  };
  return {
    meta: {
      ...meta,
      scannedFiles: files.length,
      generatedAt: new Date().toISOString(),
    },
    completeness,
    risks,
  };
}

module.exports = { analyze, SECRET_RULES, HARDCODED_PATH_RULES };
