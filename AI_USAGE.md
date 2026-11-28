# AI_USAGE.md · AI 工具使用与验证说明

> 这份文件按题目要求记录：用了哪些 AI 工具、如何验证其输出、以及至少 1 条「AI 答错但被我发现」的真实记录。

## 一、用了哪些 AI 工具

| 工具 | 用途 | 具体环节 |
|------|------|----------|
| WorkBuddy（Claude Opus） | 主力的 AI Coding 助手 | 需求拆解、项目脚手架、分析规则编写、Web 前端、README/本文档、逐一排查运行期 bug |
| 内置启发式建议引擎（`lib/ai.js`） | 产品内的 AI 加分项 | 根据体检结论生成可执行的接入建议；配置 LLM 环境变量后可切换为真实大模型 |

说明：产品里的 AI 建议模块与"开发这个项目用的 AI 工具"是两件事，都在本文件记录，避免混淆。

## 二、如何验证 AI 输出

AI 写出的每一块代码都经过了实测，而不是"看起来对就收下"：

1. **单元测试**（`npm test`）：6 个 `node:test` 用例覆盖链接校验、完整仓库、风险仓库、空仓库、私钥/Bearer 识别。第一个版本里 AI 给出的评分公式有"内部权重归一化"缺陷——完整仓库只拿到 66 分、空仓库白拿 40 分，测试直接暴露，随后修正为内部权重归一化 + 外层权重 0.65/0.2/0.15。
2. **端到端真实仓库验证**：用 `expressjs/express`、`octocat/Hello-World`、`spring-projects/spring-boot` 三个真实仓库跑完整链路，检查 HTTP 状态码、评分分档、风险命中数、缓存命中率。
3. **误报复核**：AI 第一版规则把 Express 示例里的 `secret: 'keyboard cat'`、文档里的 `/tmp/foo`、测试里的正则转义 `\\foo\\bar` 全报成风险。逐条查看命中详情后加入 `NON_PROD_PATH_RE` / `PLACEHOLDER_SECRET_RE` 抑制逻辑，误报从 12 处降到 0。
4. **交叉对照**：对同一仓库对比 `curl` / `git` / `gh api` 三种通道的实际响应码，确认问题不在工具逻辑而在网络通道，再据此设计双通道抓取。
5. **敏感信息排查**：推送前用 grep 全项目扫描明文密钥模式，确认 `.env` 在 `.gitignore` 中，报告 JSON 只是运行时生成、不入库。

## 三、AI 答错但被我发现的记录（至少 1 条，实际记录 4 条）

### 记录 1：GNU tar 把 Windows 盘符当成远程主机（最典型）

- **AI 的说法**：在 `execFileSync('tar', ['-xzf', tmpFile, '-C', dest, '--strip-components=1'])` 里直接传绝对路径即可解压，无需特殊处理。
- **实际结果**：命令报 `tar (child): Cannot connect to C: resolve failed`。GNU tar 把 `C:\Users\...` 中的 `C:` 解释成远程主机语法。
- **我发现的方式**：端到端测试返回"tarball 下载与 git clone 均不可用"，我把 `fetchViaTarball` 里被 `catch` 吞掉的错误单独复现，才看到 tar 的真实报错。
- **第一次修复（仍然错）**：AI 建议加 `--force-local`，结果变成 `tar: C\:\\Users\\...: Cannot open`——盘符被转义后路径失效。
- **最终修复**：把压缩包放进目标目录，参数全用相对文件名，并指定 `cwd: dest`，彻底绕开盘符路径。

### 记录 2：`refs/heads/HEAD` 不是合法的 tarball 引用

- **AI 的说法**：codeload 的默认分支可以用 `https://codeload.github.com/{owner}/{repo}/tar.gz/refs/heads/HEAD` 下载。
- **实际结果**：HTTP 404。真实可用的是 `.../tar.gz/HEAD`（不带 `refs/heads/`）或真实分支名如 `refs/heads/master`。
- **我发现的方式**：单独执行 `curl -w "%{http_code}"` 逐个测试 `refs/heads/HEAD`、`refs/heads/main`、`refs/heads/master`、`HEAD`，用响应码确定正确写法。
- **最终修复**：纠正 URL 候选顺序为 `HEAD` → `main` → `master`。

### 记录 3：评分公式双重打折

- **AI 的说法**：完整度内部用 `readme*0.30 + deps*0.18 + start*0.12`，外层再乘 0.6。
- **实际结果**：内部权重和只有 0.6，又乘外层 0.6，完整度最高只能拿 36 分，导致一个 README/依赖/启动脚本齐全的仓库只拿 66 分；而空仓库因为安全/可移植性满分反而白拿 40 分。
- **我发现的方式**：单元测试第 3、5 条失败，并打印 `breakdown` 逐项定位。
- **最终修复**：内部权重归一化到 0.50/0.32/0.18，外层调整为 0.65/0.2/0.15。

### 记录 4：大仓库解压卡死 59 秒

- **AI 的说法**：直接 `tar -xzf` 解压整个 tarball，用 `maxBuffer: 64MB` 收 stdout 即可。
- **实际结果**：Spring Boot 仓库有 21309 个条目，全量解压耗时 59 秒，且大量 `.key`/`.pem`/`.jks` 测试证书会制造密钥误报。改成筛选后批量解压又踩到 Windows `ENAMETOOLONG`（200 个路径拼成的命令行过长）。
- **我发现的方式**：分解计时（curl 2.5 秒、untar 59 秒）和复现每批解压，看到 `spawnSync tar ENAMETOOLONG`。
- **最终修复**：智能筛选相关文件 + 1200 文件上限 + tar 的 `-T _wanted.txt` 文件清单方式，Spring Boot 从 59 秒降到 23 秒，且从源头消除证书误报。

## 四、结论：AI 输出的信任边界

- **可信任**：项目结构、UI 布局、规则表等"结构性问题"，AI 一次通过率高。
- **必须验证**：涉及**本机环境差异**（Windows 路径、GNU tar、代理、命令行长度）和**数值/权重计算**的代码，AI 极易给出"在一般环境正确、在本机错误"的方案。
- **验证手段**：自动化测试 + 真实输入 + 分解计时 + 打印被吞掉的异常，比"再问一次 AI"有效得多。本项目的 4 条错误记录全部由上述手段发现，而非靠 AI 自述纠正。
