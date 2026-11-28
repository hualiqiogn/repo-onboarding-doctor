# Repo Doctor · Git 仓库接入体检工具

> 48 小时实战题：输入一个公开 Git 仓库链接，自动评估 README / 依赖清单 / 启动脚本完整度，识别 Windows 专用脚本、硬编码路径与密钥泄露风险，输出**接入就绪度评分**、**主要风险清单**和**AI 接入建议**，全部结果在 Web 页面可视化展示。

![score](https://img.shields.io/badge/score-0--100-blue) ![node](https://img.shields.io/badge/node-%3E%3D18-green) ![deps](https://img.shields.io/badge/deps-zero-orange) ![license](https://img.shields.io/badge/license-MIT-blue)

## 一、快速开始

零第三方依赖，只要 Node.js 18+ 和 Git（用于兜底抓取），`git clone` 后直接启动：

```bash
node server.js
# 打开 http://localhost:3000
```

可选环境变量：

| 变量 | 说明 | 默认 |
|------|------|------|
| `PORT` | 服务端口 | `3000` |
| `ALLOWED_HOSTS` | 允许抓取的主机白名单（防 SSRF） | `github.com,www.github.com,api.github.com,codeload.github.com` |
| `GITHUB_TOKEN` | 可选，提高 GitHub API 限流额度 | 无（匿名可用） |
| `DISABLE_CACHE` | 设为 `1` 关闭 commit 级缓存 | 未设置 |
| `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL` | 可选，接入 OpenAI 兼容大模型生成 AI 建议 | 未设置时用内置启发式引擎 |

## 二、功能对照（题目要求 → 实现）

| 要求 | 实现位置 | 说明 |
|------|----------|------|
| Web 页面输入公开仓库链接 | `public/index.html` | 支持 GitHub，带安全白名单校验 |
| README 完整度 | `lib/analyzer.js#analyzeReadme` | 长度 + 安装/使用/配置/功能/许可证 5 个章节 |
| 依赖清单完整度 | `lib/analyzer.js#analyzeDependencies` | 识别 npm/Maven/Gradle/pip/Go/Cargo 等 14 种清单，检查 lockfile |
| 启动脚本完整度 | `lib/analyzer.js#analyzeStartup` | Dockerfile / compose / Makefile / sh / wrapper / npm scripts / CI |
| Windows 专用脚本 | `lib/analyzer.js#analyzeWindowsScripts` | `.bat` `.cmd` `.ps1` `.vbs` `.wsf`，JS 仅在含 wscript/cscript 时计入 |
| 硬编码路径 | `lib/analyzer.js#analyzeHardcodedPaths` | 盘符路径、`/Users/`、`/home/`、`/tmp/`、`/var/`、`/opt/`、UNC，带误报抑制 |
| 密钥与敏感信息 | `lib/analyzer.js#analyzeSecrets` | `sk-`、`AKID/LTAI`、`AKIA`、Bearer、PEM 私钥、GitHub/Slack Token、JWT、通用凭据、`.env` 入库 |
| 可视化展示 | `public/app.js` | SVG 环形评分仪表 + 三维加权进度条 + 检查卡片 + 命中详情分页 |
| 接入就绪度评分 | `lib/scorer.js` | 完整度 65% + 安全 20% + 可移植性 15%，0–100 分四档 |
| 主要风险清单 | `lib/scorer.js#buildRiskList` | 按严重度排序，每条含「问题 / 说明 / 修复建议」 |
| AI 加分项 | `lib/ai.js` | 真实 LLM（可选）+ 内置启发式建议引擎（默认、离线可用） |
| 更新跟踪 | 见下文第四节 | 设计说明 + 已实现的 commit 级缓存 |

## 三、评分模型

```
总分 = 完整度 × 0.65 + 安全性 × 0.20 + 可移植性 × 0.15

完整度 = README × 0.50 + 依赖清单 × 0.32 + 启动脚本 × 0.18
安全性 = 100 - 严重密钥×25 - (命中数-严重数)×6 - .env入库×10
可移植性 = 100 - Windows脚本×4 - 高危路径×5 - 其它路径×1.5

档位：≥85 优秀 / ≥70 良好 / ≥50 一般 / <50 高风险
```

评分是**确定性规则计算**，AI 只能追加建议文本、不能修改分数——避免大模型幻觉污染客观结论。

## 四、更新跟踪设计（题目第 5 点）

需求：原仓库后续有代码更新时，工具如何发现并更新报告？

### 4.1 怎么发现更新

- **拉取前探测**：每次体检先调用 `GET /repos/{owner}/{repo}/commits`（轻量，不下载代码）取得当前 HEAD SHA；把它与 `.cache/` 中该仓库最近一次报告的 commit SHA 比对。
- **SHA 即版本**：只要 SHA 不同，就认为仓库有更新，触发重新分析；SHA 相同直接返回缓存报告（报告内 `cacheHit: true`）。
- **主动轮询（建议实现，非强制）**：对已接入的仓库建立一个轻量调度器，每 N 分钟执行一次上面的“探测 SHA”动作；发现变化才把仓库加入重算队列。也可用 GitHub Webhook `push` 事件替代轮询，实时性更好、请求量更少。
- **限流保护**：探测走 GitHub API，带 `GITHUB_TOKEN` 提升限额；失败时不误判为“无更新”，而是保留上次报告并标记 `stale`。

### 4.2 怎么避免全量重算

三层去重，从粗到细：

1. **commit 级（已实现）**：`lib/report.js` 用 `{owner}/{repo}__{sha}.json` 作缓存 key，同一 commit 的任何重复请求都直接命中缓存，零下载零扫描。
2. **文件级（设计）**：把每个文件的内容做 SHA-256，与上次该文件的哈希比对；只有变更文件才重新跑规则。
3. **规则级（设计）**：对未变文件，复用其上次的 findings（含行号、片段），新报告只合并增量部分并重算总分。

另外抓取阶段已做「智能筛选」：大仓库只解压与体检相关的文件（文档/清单/脚本/源码/配置），跳过测试证书、二进制资源、超大仓库只取前 1200 个相关文件——从源头减少计算量。

### 4.3 报告如何标注所基于的 commit

每份报告顶部都有完整的 `commit` 对象，前端概览区展示短 SHA / 分支 / 日期：

```json
{
  "commit": {
    "sha": "43fca52d28a422c8be48fd489cbd4f2d6152bab6",
    "shortSha": "43fca52",
    "branch": "HEAD",
    "date": "2026-11-02T20:15:26Z",
    "message": "deps: body-parser@^2.4.0 (#7563)",
    "source": "api"
  },
  "generatedAt": "2026-11-28T...",
  "tool": { "name": "repo-onboarding-doctor", "version": "1.0.0" }
}
```

因此任何一份报告都能回答「这是基于哪个版本算出来的」，便于回归比对与审计。

### 4.4 失败或限流时怎么兜底

| 场景 | 兜底策略 |
|------|----------|
| GitHub API 限流（403/429） | 读取 `Retry-After` 等待后重试；仍失败则跳过 commit 探测，直接进入抓取并记录 `source: tarball` |
| tarball 下载失败 | 自动回退 `git clone --depth 1` 通道；两条都失败才返回明确错误 |
| 探测网络抖动 | 不把“探测失败”当作“无更新”，保留上次报告并标记 `stale: true` |
| 仓库过大 / 文件过多 | 智能筛选 + 1200 文件上限 + 512KB 单文件上限，保证有界计算 |
| 服务重启 | 缓存落盘在 `.cache/`（已 `.gitignore`），重启后仍可命中 |
| AI 服务不可用 | 自动回退内置启发式建议引擎，核心评分不受影响（见 `AI_USAGE.md`） |

## 五、目录结构

```
.
├── server.js              # HTTP 服务与路由
├── lib/
│   ├── fetcher.js         # 链接校验、tarball/git 双通道抓取、commit 元信息、文件筛选
│   ├── analyzer.js        # 6 类检查的正则规则与误报抑制
│   ├── scorer.js          # 加权评分 + 风险清单
│   ├── ai.js              # AI 建议（LLM / 启发式双模式）
│   └── report.js          # 编排 + commit 级缓存
├── public/                # Web 前端（原生 HTML/CSS/JS，无构建步骤）
├── test/analyzer.test.js  # 6 个单元测试（node:test）
├── AI_USAGE.md            # AI 工具使用与验证说明
└── README.md
```

## 六、验证

```bash
npm test        # 6 个单元测试
node server.js  # 启动后访问 http://localhost:3000
```

已实测：`expressjs/express`（70 分，基本就绪）、`octocat/Hello-World`（37 分，高风险）、`spring-projects/spring-boot`（大仓库，1152 文件）均正常出报告；同一 commit 二次请求命中缓存，耗时从 4 秒降到 0.15 秒。
