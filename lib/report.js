'use strict';

/**
 * 报告编排：把 抓取 -> 分析 -> 评分 -> 风险清单 -> AI 建议 串成一次完整体检。
 * 同时实现基于 commit 的结果缓存，避免同一 commit 重复分析（对应 README「避免全量重算」）。
 */

const fs = require('node:fs');
const path = require('node:path');
const fetcher = require('./fetcher');
const analyzer = require('./analyzer');
const scorer = require('./scorer');
const ai = require('./ai');

const CACHE_DIR = path.join(__dirname, '..', '.cache');

function cachePath(fullName, sha) {
  const safe = fullName.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(CACHE_DIR, `${safe}__${sha || 'nocommit'}.json`);
}

function readCache(fullName, sha) {
  if (process.env.DISABLE_CACHE === '1' || !sha) return null;
  try {
    const p = cachePath(fullName, sha);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { /* ignore */ }
  return null;
}

function writeCache(fullName, sha, report) {
  if (process.env.DISABLE_CACHE === '1' || !sha) return;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachePath(fullName, sha), JSON.stringify(report), 'utf8');
  } catch { /* ignore */ }
}

/** 执行一次体检。@param {object} opts { noCache:boolean } */
async function runCheck(repoInput, opts = {}) {
  const parsed = fetcher.parseRepoUrl(repoInput);

  // 先向 GitHub API 拿 HEAD commit（轻量，不下载代码），命中缓存可直接返回。
  const headSha = (await fetcher.githubHead(parsed.fullName))?.sha || '';
  if (!opts.noCache) {
    const cached = readCache(parsed.fullName, headSha);
    if (cached) return { ...cached, cacheHit: true };
  }

  const { dir, commit, channel } = await fetcher.fetchRepo(parsed);
  try {
    const sha = commit.sha || headSha;
    const { files, skipped } = fetcher.readFiles(dir);
    if (files.length === 0) throw new Error('仓库中未找到可分析的文本文件');

    const analysis = analyzer.analyze(files, {
      repoUrl: `https://${parsed.host}/${parsed.owner}/${parsed.repo}`,
      fullName: parsed.fullName,
      commit,
      skippedFiles: skipped,
      fetchChannel: channel,
    });
    const scoring = scorer.score(analysis);
    const riskList = scorer.buildRiskList(analysis);
    const aiResult = await ai.advise(analysis, scoring, riskList);

    const report = {
      cacheHit: false,
      fetchChannel: channel,
      repo: { fullName: parsed.fullName, url: `https://${parsed.host}/${parsed.owner}/${parsed.repo}`, host: parsed.host },
      commit,
      scannedFiles: files.length,
      skippedFiles: skipped,
      analysis,
      scoring,
      risks: riskList,
      ai: aiResult,
      generatedAt: new Date().toISOString(),
      tool: { name: 'repo-onboarding-doctor', version: '1.0.0' },
    };

    writeCache(parsed.fullName, sha, report);
    return report;
  } finally {
    fetcher.cleanup(dir);
  }
}

module.exports = { runCheck, parseRepoUrl: fetcher.parseRepoUrl };
