'use strict';

/**
 * 评分与风险清单模块。
 * 接入就绪度 = 完整度(60%) + 安全性(25%) + 可移植性(15%)。
 * 评分规则透明可解释，前端可展示每一项扣分原因。
 */

const WEIGHTS = { completeness: 0.65, security: 0.2, portability: 0.15 };

function clamp(n) { return Math.max(0, Math.min(100, Math.round(n))); }

function score(analysis) {
  const { completeness, risks } = analysis;

  // ---- 完整度：README / 依赖 / 启动 内部按 0.50 / 0.32 / 0.18 归一化到 100 ----
  const cReadme = completeness.readme.score * 0.50;
  const cDeps = completeness.dependencies.score * 0.32;
  const cStart = completeness.startup.score * 0.18;
  const completenessScore = clamp(cReadme + cDeps + cStart);

  // ---- 安全性 25 分：从 100 扣分，按严重度加权 ----
  const s = risks.secrets;
  let securityRaw = 100;
  securityRaw -= s.criticalCount * 25;
  securityRaw -= (s.count - s.criticalCount) * 6;
  securityRaw -= s.envFileCount * 10;
  const securityScore = clamp(securityRaw);

  // ---- 可移植性 15 分：Windows 脚本 + 硬编码路径扣分 ----
  const w = risks.windowsScripts;
  const h = risks.hardcodedPaths;
  let portabilityRaw = 100;
  portabilityRaw -= w.count * 4;
  portabilityRaw -= h.highCount * 5;
  portabilityRaw -= (h.count - h.highCount) * 1.5;
  const portabilityScore = clamp(portabilityRaw);

  const total = clamp(
    completenessScore * WEIGHTS.completeness +
    securityScore * WEIGHTS.security +
    portabilityScore * WEIGHTS.portability
  );

  const level = total >= 85 ? 'excellent'
    : total >= 70 ? 'good'
    : total >= 50 ? 'fair'
    : 'poor';

  const levelLabel = {
    excellent: '接入就绪 · 优秀',
    good: '基本就绪 · 良好',
    fair: '需要整改 · 一般',
    poor: '高风险 · 不建议直接接入',
  }[level];

  return {
    total,
    level,
    levelLabel,
    breakdown: [
      { key: 'completeness', label: '工程完整度', score: completenessScore, weight: WEIGHTS.completeness, detail: 'README / 依赖清单 / 启动脚本' },
      { key: 'security', label: '密钥与敏感信息', score: securityScore, weight: WEIGHTS.security, detail: 'sk- / AKID / Bearer / 私钥 / .env 入库' },
      { key: 'portability', label: '跨平台可移植性', score: portabilityScore, weight: WEIGHTS.portability, detail: 'Windows 专用脚本 / 硬编码路径' },
    ],
  };
}

/** 生成按优先级排序的主要风险清单（去重、限长） */
function buildRiskList(analysis) {
  const list = [];
  const { completeness, risks } = analysis;

  if (!completeness.readme.present) {
    list.push({ severity: 'high', category: '文档', title: '缺少 README', detail: '接入方无法了解项目用途与启动方式', fix: '补充 README，至少包含安装、使用、配置章节' });
  } else if (completeness.readme.score < 60) {
    list.push({ severity: 'medium', category: '文档', title: 'README 内容不完整', detail: completeness.readme.detail, fix: '补齐安装 / 使用 / 配置 / 示例章节' });
  }
  if (!completeness.dependencies.present) {
    list.push({ severity: 'high', category: '依赖', title: '未发现依赖清单', detail: '无法复现构建环境', fix: '提交 package.json / pom.xml / requirements.txt 等并包含 lockfile' });
  } else if (!completeness.dependencies.hasLock) {
    list.push({ severity: 'medium', category: '依赖', title: '依赖清单缺少 lockfile', detail: '依赖版本不可锁定，构建可能不稳定', fix: '提交 lock 文件以固定依赖版本' });
  }
  if (!completeness.startup.present) {
    list.push({ severity: 'high', category: '启动', title: '未发现启动脚本或容器配置', detail: '接入方难以一键启动', fix: '补充 Dockerfile / Makefile / start.sh / npm start' });
  }

  const s = risks.secrets;
  if (s.criticalCount) {
    list.push({ severity: 'critical', category: '安全', title: `发现 ${s.criticalCount} 处严重密钥泄露`, detail: s.detail, fix: '立即吊销并轮换相关密钥，清理 git 历史后再接入' });
  } else if (s.highCount) {
    list.push({ severity: 'high', category: '安全', title: `发现 ${s.highCount} 处高危敏感信息`, detail: s.detail, fix: '将令牌移入环境变量或密钥管理服务' });
  } else if (s.count) {
    list.push({ severity: 'medium', category: '安全', title: `发现 ${s.count} 处疑似硬编码凭据`, detail: s.detail, fix: '人工复核并改为配置注入' });
  }
  if (s.envFileCount) {
    list.push({ severity: 'critical', category: '安全', title: `${s.envFileCount} 个 .env 文件被提交入库`, detail: '环境变量文件通常包含真实密钥', fix: '从版本库移除并加入 .gitignore，轮换已泄露密钥' });
  }

  const w = risks.windowsScripts;
  if (w.count) {
    list.push({ severity: w.count > 3 ? 'high' : 'medium', category: '可移植性', title: `${w.count} 个 Windows 专用脚本`, detail: w.detail, fix: '提供跨平台的 shell / Python 替代脚本，或在接入环境准备 Windows 节点' });
  }
  const h = risks.hardcodedPaths;
  if (h.count) {
    list.push({ severity: h.highCount ? 'high' : 'medium', category: '可移植性', title: `${h.count} 处硬编码路径`, detail: h.detail, fix: '将路径改为配置项、相对路径或环境变量' });
  }

  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  list.sort((a, b) => order[a.severity] - order[b.severity]);
  return list;
}

module.exports = { score, buildRiskList, WEIGHTS };
