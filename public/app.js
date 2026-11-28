'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let currentReport = null;
let currentTab = 'secrets';

function sevLabel(sev) {
  return ({ critical: '严重', high: '高危', medium: '中危', low: '低危' })[sev] || sev;
}
function scoreColor(score) {
  if (score >= 80) return '#16a34a';
  if (score >= 60) return '#2563eb';
  if (score >= 40) return '#d97706';
  return '#dc2626';
}
function statusOf(score, present) {
  if (present && score >= 75) return { cls: 'ok', icon: '✓', soft: 'ok-soft' };
  if (present && score >= 45) return { cls: 'warn', icon: '!', soft: 'warn-soft' };
  return { cls: 'bad', icon: '×', soft: 'bad-soft' };
}

function renderGauge(total, level) {
  const arc = $('gaugeArc');
  const circumference = 2 * Math.PI * 52;
  arc.style.strokeDasharray = String(circumference);
  arc.style.strokeDashoffset = String(circumference * (1 - total / 100));
  arc.setAttribute('stroke', scoreColor(total));
  $('scoreValue').textContent = total;
  const badge = $('levelBadge');
  badge.textContent = level;
  const color = scoreColor(total);
  badge.style.color = color;
  badge.style.background = total >= 80 ? '#eafaf0' : total >= 60 ? '#eff4ff' : total >= 40 ? '#fff6e6' : '#fdecec';
}

function renderBreakdown(breakdown) {
  $('breakdown').innerHTML = breakdown.map((b) => `
    <div class="bar-row">
      <div class="bar-label" title="${esc(b.detail)}">${esc(b.label)}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${b.score}%;background:${scoreColor(b.score)}"></div></div>
      <div class="bar-value" style="color:${scoreColor(b.score)}">${b.score}<span class="muted"> / ${Math.round(b.weight * 100)}%</span></div>
    </div>
  `).join('');
}

function renderCheckItem(title, detail, score, present) {
  const st = statusOf(score, present);
  return `
    <div class="check-item ${st.soft}">
      <div class="check-icon ${st.cls}">${st.icon}</div>
      <div class="check-body">
        <div class="check-title">${esc(title)}</div>
        <div class="check-detail">${esc(detail)}</div>
      </div>
      <div class="check-score" style="color:${scoreColor(score)}">${score}</div>
    </div>`;
}

function renderCompleteness(c) {
  $('completenessCards').innerHTML = [
    renderCheckItem('README 文档', c.readme.detail, c.readme.score, c.readme.present),
    renderCheckItem('依赖清单', c.dependencies.detail, c.dependencies.score, c.dependencies.present),
    renderCheckItem('启动脚本 / 容器配置', c.startup.detail, c.startup.score, c.startup.present),
  ].join('');
}

function riskScore(finding, kind) {
  if (kind === 'secrets') {
    return finding.count === 0 ? 100 : Math.max(0, 100 - finding.criticalCount * 25 - finding.count * 5);
  }
  if (kind === 'hardcodedPaths') {
    return finding.count === 0 ? 100 : Math.max(0, 100 - finding.highCount * 12 - finding.count * 2);
  }
  if (kind === 'windowsScripts') {
    return finding.count === 0 ? 100 : Math.max(0, 100 - finding.count * 10);
  }
  return 100;
}

function renderRiskCards(r) {
  $('riskCards').innerHTML = [
    renderCheckItem('密钥与敏感信息', r.secrets.detail, riskScore(r.secrets, 'secrets'), r.secrets.count === 0),
    renderCheckItem('硬编码路径', r.hardcodedPaths.detail, riskScore(r.hardcodedPaths, 'hardcodedPaths'), r.hardcodedPaths.count === 0),
    renderCheckItem('Windows 专用脚本', r.windowsScripts.detail, riskScore(r.windowsScripts, 'windowsScripts'), r.windowsScripts.count === 0),
  ].join('');
}

function renderRisks(risks) {
  const body = $('riskTableBody');
  if (!risks.length) {
    body.innerHTML = '';
    $('noRisk').hidden = false;
    return;
  }
  $('noRisk').hidden = true;
  body.innerHTML = risks.map((r) => `
    <tr>
      <td><span class="sev sev-${r.severity}">${sevLabel(r.severity)}</span></td>
      <td>${esc(r.category)}</td>
      <td><strong>${esc(r.title)}</strong></td>
      <td class="muted">${esc(r.detail)}</td>
      <td>${esc(r.fix)}</td>
    </tr>
  `).join('');
}

function renderFindings(report, tab) {
  currentTab = tab;
  document.querySelectorAll('#findingTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const group = report.analysis.risks[tab];
  const items = group?.findings || [];
  if (!items.length) {
    $('findingsBody').innerHTML = '<p class="empty-hint">该类检查未发现命中项。</p>';
    return;
  }
  $('findingsBody').innerHTML = items.map((x) => `
    <div class="finding">
      <div class="f-file" title="${esc(x.file)}">${esc(x.file)}:${x.line}</div>
      <div><span class="sev sev-${x.severity}">${esc(x.label)}</span></div>
      <div class="f-text">${esc(x.text)}</div>
    </div>
  `).join('');
}

function renderAI(ai, report) {
  const modeMap = {
    llm: `大模型 · ${ai.model || 'LLM'}`,
    heuristic: '启发式建议引擎（离线可用）',
    'heuristic-fallback': '本地兜底建议引擎',
  };
  $('aiMode').textContent = `· ${modeMap[ai.mode] || ai.mode}`;
  $('adviceList').innerHTML = (ai.advice || []).map((a) => `<li>${esc(a)}</li>`).join('');
  if (ai.reason) { $('aiReason').textContent = ai.reason; $('aiReason').hidden = false; }
  else $('aiReason').hidden = true;
}

function render(report) {
  currentReport = report;
  renderGauge(report.scoring.total, report.scoring.levelLabel);
  $('repoName').textContent = report.repo.fullName;
  $('repoLink').href = report.repo.url;
  const c = report.commit || {};
  $('repoCommit').textContent = `commit ${c.shortSha || '—'} · ${c.branch || '—'} · ${(c.date || '').slice(0, 10)} · 扫描 ${report.scannedFiles} 个文件${report.cacheHit ? ' · 命中缓存' : ''}`;
  renderBreakdown(report.scoring.breakdown);
  renderCompleteness(report.analysis.completeness);
  renderRiskCards(report.analysis.risks);
  renderRisks(report.risks);
  renderAI(report.ai, report);
  const r = report.analysis.risks;
  const total = r.secrets.count + r.hardcodedPaths.count + r.windowsScripts.count;
  $('findingsCount').textContent = ` · 共 ${total} 处`;
  renderFindings(report, 'secrets');
  $('scanMeta').textContent = `生成于 ${new Date(report.generatedAt).toLocaleString()} · 跳过 ${report.skippedFiles} 个大文件/二进制文件 · 完整 commit ${c.sha || ''}`;
  $('result').hidden = false;
}

async function analyze() {
  const url = $('repoUrl').value.trim();
  const btn = $('analyzeBtn');
  const err = $('errorMsg');
  err.hidden = true;
  if (!url) {
    err.textContent = '请先粘贴一个仓库链接';
    err.hidden = false;
    return;
  }
  btn.disabled = true;
  btn.textContent = '体检中…';
  $('loading').hidden = false;
  $('result').hidden = true;
  $('loadingStep').textContent = '浅克隆仓库 → 扫描文件 → 分析风险 → 生成建议';
  try {
    const resp = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: url }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `请求失败 (${resp.status})`);
    render(data);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始体检';
    $('loading').hidden = true;
  }
}

// 事件绑定
$('analyzeBtn').addEventListener('click', analyze);
$('repoUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') analyze(); });
document.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => {
  $('repoUrl').value = b.dataset.url;
  analyze();
}));
$('findingTabs').addEventListener('click', (e) => {
  const t = e.target.closest('.tab');
  if (t && currentReport) renderFindings(currentReport, t.dataset.tab);
});
$('copyBtn').addEventListener('click', async () => {
  if (!currentReport) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(currentReport, null, 2));
    $('copyBtn').textContent = '已复制 ✓';
    setTimeout(() => { $('copyBtn').textContent = '复制报告 JSON'; }, 1500);
  } catch { $('copyBtn').textContent = '复制失败'; }
});
