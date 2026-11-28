'use strict';

/**
 * AI 加分项：为仓库生成接入建议。
 *
 * 两种模式：
 *  1) 若配置了 LLM_API_URL + LLM_API_KEY（兼容 OpenAI Chat Completions），调用真实大模型；
 *  2) 否则使用内置的「启发式建议引擎」——基于分析结论生成结构化、可解释的接入建议，
 *     保证完全离线可用、零密钥、零成本，核心功能不受外部服务影响。
 *
 * 无论哪种模式，AI 输出都无法改变确定性评分（score.js），只能追加建议文本，
 * 避免大模型幻觉污染客观评分——这一点在 AI_USAGE.md 中有专门说明。
 */

const https = require('node:https');
const http = require('node:http');

function heuristicAdvice(analysis, scoring, risks) {
  const advice = [];
  const { completeness, risks: r } = analysis;

  if (!completeness.readme.present) {
    advice.push('把 README 当作接入文档来写：一句话说明项目做什么，再给出 3 步以内的最小启动路径。');
  } else if (completeness.readme.score < 70) {
    advice.push('README 已有但章节偏薄。建议补一段「本地接入清单」，列出端口、环境变量、健康检查地址。');
  }

  if (!completeness.dependencies.present) {
    advice.push('依赖清单缺失会让接入方无法复现环境。优先补上对应生态的清单文件与 lockfile。');
  } else if (!completeness.dependencies.hasLock) {
    advice.push('已有依赖清单但缺 lockfile。建议固定版本，避免接入时因依赖漂移导致构建失败。');
  }

  if (!completeness.startup.present) {
    advice.push('提供一个 Dockerfile 或 start.sh，能显著降低接入成本——这是接入体检里权重最高的工程信号之一。');
  }

  if (r.secrets.count > 0) {
    advice.push('敏感信息问题要先于功能接入处理：轮换密钥、清理历史、改用密钥管理服务，再进入联调。');
  }
  if (r.hardcodedPaths.highCount > 0) {
    advice.push('硬编码路径会直接导致跨机器接入失败。把这些路径抽成配置/env，并给出默认值与示例。');
  }
  if (r.windowsScripts.count > 0) {
    advice.push('存在 Windows 专用脚本。若接入环境是 Linux 容器，需要准备等价的 shell 脚本，或在 CI 中验证兼容性。');
  }

  if (scoring.total >= 85) {
    advice.push('整体接入条件良好，可直接进入联调；建议接入后用本报告记录的 commit 作为基线做回归。');
  } else if (scoring.total >= 60) {
    advice.push('先按上面的高优先级项整改，再复检评分；预计处理完密钥与启动脚本后评分会有明显提升。');
  } else {
    advice.push('当前风险较集中，建议先做一次「安全 + 可移植性」专项清理，再评估接入排期。');
  }

  return advice.slice(0, 8);
}

function buildPrompt(analysis, scoring, risks) {
  const c = analysis.completeness;
  const r = analysis.risks;
  const riskTitles = risks.slice(0, 6).map((x) => `- [${x.severity}] ${x.title}`).join('\n') || '- 无重大风险';
  return [
    { role: 'system', content: '你是资深平台接入评审专家。用简体中文，给出简明、可执行的接入建议，不要空话，不超过 8 条，每条一句话。' },
    {
      role: 'user',
      content: [
        `仓库：${analysis.meta.fullName || 'unknown'}，commit ${analysis.meta.commit?.shortSha || 'n/a'}`,
        `接入就绪度评分：${scoring.total}/100（${scoring.levelLabel}）`,
        `README: ${c.readme.score}/100，依赖清单: ${c.dependencies.score}/100，启动脚本: ${c.startup.score}/100`,
        `Windows 脚本 ${r.windowsScripts.count} 个，硬编码路径 ${r.hardcodedPaths.count} 处，敏感信息 ${r.secrets.count} 处`,
        '主要风险：\n' + riskTitles,
        '请给出接入建议。',
      ].join('\n'),
    },
  ];
}

function postJson(urlString, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlString); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const req = mod.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Authorization: `Bearer ${process.env.LLM_API_KEY}` },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error(`LLM 返回非 JSON: ${data.slice(0, 120)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('LLM 请求超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function advise(analysis, scoring, risks) {
  const apiUrl = process.env.LLM_API_URL;
  const apiKey = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';

  if (apiUrl && apiKey) {
    try {
      const resp = await postJson(apiUrl, { model, messages: buildPrompt(analysis, scoring, risks), temperature: 0.3 });
      const text = resp.choices?.[0]?.message?.content;
      if (text) {
        return {
          mode: 'llm',
          model,
          advice: String(text).split('\n').map((s) => s.replace(/^\s*\d+[.、)]\s*/, '').replace(/^[-*]\s*/, '').trim()).filter(Boolean),
        };
      }
    } catch (err) {
      return {
        mode: 'heuristic-fallback',
        reason: `LLM 调用失败，已回退到本地建议引擎：${err.message}`,
        advice: heuristicAdvice(analysis, scoring, risks),
      };
    }
  }
  return { mode: 'heuristic', advice: heuristicAdvice(analysis, scoring, risks) };
}

module.exports = { advise, heuristicAdvice };
