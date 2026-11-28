'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const analyzer = require('../lib/analyzer');
const scorer = require('../lib/scorer');
const report = require('../lib/report');

function f(relPath, content) {
  return { relPath, absPath: relPath, size: content.length, content, truncated: false };
}

test('链接校验：非法主机被拒绝', () => {
  assert.throws(() => report.parseRepoUrl('https://127.0.0.1/foo/bar'), /仅允许/);
  assert.throws(() => report.parseRepoUrl('file:///etc/passwd'), /http/);
  assert.throws(() => report.parseRepoUrl('not a url'), /不合法/);
});

test('链接校验：正常 GitHub 链接被解析', () => {
  const p = report.parseRepoUrl('https://github.com/owner/repo.git');
  assert.equal(p.fullName, 'owner/repo');
  assert.equal(p.owner, 'owner');
  assert.equal(p.repo, 'repo');
});

test('完整仓库：README + 依赖 + 启动脚本齐全，无风险', () => {
  const files = [
    f('README.md', '# Demo\n\n## Installation\nnpm install\n\n## Usage\nnpm start\n\n## Configuration\nset PORT\n\n## License\nMIT'),
    f('package.json', '{"scripts":{"start":"node index.js"},"dependencies":{}}'),
    f('package-lock.json', '{}'),
    f('Dockerfile', 'FROM node:20'),
    f('src/index.js', 'console.log("hello")'),
  ];
  const a = analyzer.analyze(files, {});
  const s = scorer.score(a);
  assert.equal(a.completeness.readme.present, true);
  assert.equal(a.completeness.dependencies.present, true);
  assert.equal(a.completeness.startup.present, true);
  assert.equal(a.risks.secrets.count, 0);
  assert.equal(a.risks.hardcodedPaths.count, 0);
  assert.ok(s.total >= 90, `expected high score, got ${s.total}`);
});

test('风险仓库：密钥 + 硬编码路径 + Windows 脚本被识别', () => {
  const files = [
    f('README.md', 'hi'),
    f('config.py', 'KEY = "sk-abcdefghijklmnopqrstuvwxyz"\nPATH = "C:\\\\Users\\\\admin\\\\data"\nHOME = "/Users/zhangsan/project"'),
    f('deploy.bat', '@echo off\necho deploy'),
    f('.env', 'OPENAI_API_KEY=sk-realkey12345678901234'),
  ];
  const a = analyzer.analyze(files, {});
  const s = scorer.score(a);
  assert.ok(a.risks.secrets.count >= 2, `secrets: ${a.risks.secrets.count}`);
  assert.equal(a.risks.secrets.envFileCount, 1);
  assert.ok(a.risks.hardcodedPaths.count >= 2, `paths: ${a.risks.hardcodedPaths.count}`);
  assert.equal(a.risks.windowsScripts.count, 1);
  assert.ok(s.total < 70, `expected low score, got ${s.total}`);
});

test('空仓库：评分低且风险清单有条目', () => {
  const a = analyzer.analyze([f('hello.txt', 'hello')], {});
  const s = scorer.score(a);
  const risks = scorer.buildRiskList(a);
  assert.equal(a.completeness.readme.present, false);
  assert.ok(s.total < 40);
  assert.ok(risks.length >= 3);
});

test('PEM 私钥与 Bearer 令牌被识别', () => {
  const files = [
    f('docs.md', '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----'),
    f('api.js', 'headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.xxxx.yyyy" }'),
  ];
  const a = analyzer.analyze(files, {});
  const ids = a.risks.secrets.findings.map((x) => x.ruleId);
  assert.ok(ids.includes('private-key'));
  assert.ok(ids.includes('bearer'));
});
