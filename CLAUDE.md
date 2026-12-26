# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目是什么

面向数学教师的「错题变式题」本地原型：输入一道题（文本或图片）→ AI 四节点流水线（原题识别分析 → 变式策略 → 生成一道变式题+答案解析 → 独立质量校验）→ 教师可继续提调整要求。只分析题目本身，不诊断学生错因。

- 这是 AI 产品经理学习作品，上级目录 `../../AGENTS.md` 的规则同样适用：不编造指标/运行结果、只用公开或合成数据、不改学习笔记。
- Git：个人项目，用户要求直接在 `main` 上提交并推送到 `origin/main`，不需要切分支。
- 设计基线文档：`docs/AI错题变式出题系统_AI工作流设计方案_V1.1.md`（产品边界与流程）、`docs/AI错题变式出题系统_四节点Schema与Prompt_V0.1.md`（字段与 Prompt 初稿）。**设计与实现有差异时，以 README「实现边界」和代码为准**（比如设计里的反馈路由未实现，见下）。
- `docs/产品问题记录.md`：从 AI 产品经理面试价值角度记录的产品问题清单（现状/方案/验证/面试价值）；有新问题、教师反馈或评测证据时更新，不编造数据。

## 常用命令

命令都在项目根目录执行（Node 24+、pnpm 9）。服务端按相对路径读取 `.env`、`dist/`、`server/prompts`，必须从根目录启动。

- `pnpm test`：`node --test server/`，8 个测试，不访问网络
- 单文件：`node --test server/workflow.test.mjs`；按名称：`node --test --test-name-pattern "连续失败" server/`
- `pnpm build`：Vite 构建前端到 `dist/`（服务端直接托管它）
- `pnpm start`：启动 `server/server.mjs`，http://127.0.0.1:3000；`.env` 里有 `MODEL_KEY` 走真实模型，否则前端显示未配置模型并禁用生成（本地演示用 `pnpm demo`）
- `pnpm mock`：同时起模拟模型（:3219，固定返回 `2x+1=5`）和服务端，验证接口链路，不调外部服务
- `pnpm pm2:start` / `pm2:restart` / `pm2:stop` / `pm2:delete` / `pm2:status` / `pm2:logs`：PM2 进程守护（`ecosystem.config.cjs`，fork 单实例、`cwd` 项目根、异常退出 2s 后自动拉起、300M 内存重启、`PORT` 可覆盖；PM2 的 stdout 日志在 `~/.pm2/logs`，业务过程日志仍是 `logs/runs.jsonl`）。3000 被占用时先停掉 `pnpm start` 的进程
- `pnpm logs [runId前缀]`：读 `logs/runs.jsonl`，默认打印最近 1 次运行的每轮摘要（策略/理由、生成题干/答案/解析、校验未通过项、重试、下一步动作），`-n 数量` 看最近多次；`--list` 只看索引列表；`--detail` 追加节点级过程明细，`--verbose` 再含完整入参/输出与 `stage`；`--json` 输出格式化原始事件（脚本 `scripts/logs.mjs`）
- `pnpm dev`：Vite 开发服务器，`/api` 代理到 :3000（需服务端在运行，否则前端显示未配置模型）
- `pnpm demo`：Vite 开发服务器以 `--mode demo` 启动本地演示（不调模型、不需要后端，仅支持 `src/demo.ts` 内置和倍题句式；`App.tsx` 里 `DEMO = import.meta.env.MODE === 'demo'` 控制，正常 `build`/`start`/`dev` 下 `DEMO=false` 不启用）
- 无 lint / 类型检查脚本；`pnpm exec tsc --noEmit` 只检查 `src/`

## 架构

核心只有 4 个文件，改逻辑前先读：

| 文件 | 职责 |
|---|---|
| `server/workflow.mjs` | 四节点编排 + 业务决策（无 HTTP），文件顶部有方括号标记的索引注释 |
| `server/deepseek.mjs` | Chat Completions 调用封装：`chat()`、`modelConfig()`、`isConfigured()` |
| `server/server.mjs` | HTTP 入口：`/api/variant-tasks` + 托管 `dist/` |
| `src/App.tsx` | 单页 React 前端（两栏：原题 / 变式题） |

数据流（live 模式）：`App.go()` → POST `/api/variant-tasks`（`{text, image, requests}`）→ `run()` → 若请求头 `Accept: application/x-ndjson`，先逐行推 `{stage}`，最后推结果 → 前端把 `{text, requests, result}` 存 localStorage。

### 四节点（Prompt 与 Schema 是单一来源）

`server/prompts/<n>.md` + `server/schemas/<n>.json`（`n` = `analyze / strategy / generate / validate`）。`workflow.mjs` 启动时读入、Ajv 编译校验；`provider()` 把 prompt + 通用约束 + 序列化 Schema 拼成 system 消息，输入 JSON 放 user 消息。改 Prompt/Schema 只改这两处文件。

`workflow.mjs` 关键行为：

1. **ask()**：单节点 Schema 不通过或调用异常，最多再试 1 次（共 2 次）；仍失败抛 `"<节点> 节点异常…"`。
2. **节点 1 analyze**：唯一接收图片的节点（走 `VISION_MODEL`）；后续节点只吃识别出的文本。`run()` 若收到前端带回的有效 `analysis`（通过 analyze Schema 校验，且 `recognition_status=complete`、题干非空、`core_knowledge` 非空）→ 直接复用并 emit `analysis:reused`，不调用模型；不合法/未传则调用 analyze，若 `recognition_status != 'complete'`、题干为空或无 `core_knowledge` → 立即返回 `{analysis, notice}`。
3. **循环**：`strategy → generate → validate` 最多 3 轮（i = 0,1,2）。
   - `generate` 输入 `{analysis, requests, errors, strategy, previous, mode}`：首轮 `mode='重新生成'`，修正轮 `mode='修正'` 并带上一版 `previous`。
   - `errors` 逐轮累积未通过的校验结果，下游节点据此纠错。
   - 下一轮是否重跑 `strategy`（`redo`）：第 2 轮失败（`i===1`），或 `core_knowledge_consistency` / `variation_effectiveness` 未 pass；否则沿用策略只做修正。
   - 第 3 轮仍 `warn` → 带提示放行；仍不通过 → 只返回 `{analysis, notice}`，不返回 `question`。
4. **decision(v)**（后端业务规则，比模型的 `display_decision` 更严）：
   - `block`：关键三项 `mathematical_correctness` / `core_knowledge_consistency` / `question_completeness` 任一非 pass 或 severity 非 none；或任一 `critical`；或 `failure_type` ∈ {`mathematical_error`, `core_knowledge_deviation`, `incomplete_or_ambiguous`}。
   - `pass`：五项全 `pass`+`none`，且 `overall_result=pass`、`display_decision=display`、`failure_type=none`。
   - `warn`：`variation_effectiveness` 或 `difficulty_alignment` 未 pass，且 `failure_type` ∈ {`none`, `variation_insufficient`, `difficulty_mismatch`, `multiple_issues`}；其余 `block`。
5. **教师要求**：前端把每次调整（快捷按钮「换个场景/提高难度/恢复基础」或自定义输入）追加进 `task.requests`，请求带上已有 `task.result.analysis`；服务端复用 analysis 后重跑 `strategy → generate → validate`（首次生成或原题变化才跑 analyze）。仍不做设计文档里的反馈路由（按反馈类型决定是否跳过 strategy）、节点级续跑、持久纠错库（跨请求的 errors），冲突以最新为准靠模型理解。`reset()`（清空重来/载入示例）清空 `requests` 与 `result`。
6. **onEvent**：`run(input, call, progress, onEvent)` 第 4 个可选参数，默认为空函数；在所有关键位置 emit 结构化事件（见「过程日志」），测试也用它验证流程。

### 模型调用 `server/deepseek.mjs`

- 默认 `https://api.deepseek.com/chat/completions`、`deepseek-flash`。`.env` 变量：`MODEL_KEY`（或 `DEEPSEEK_API_KEY`，有 key 才算 `live`）、`MODEL_NAME`、`VISION_MODEL`（留空复用 `MODEL_NAME`）、`MODEL_URL`、`MODEL_THINKING=enabled`（默认 disabled）、`MODEL_TIMEOUT_MS`（默认 60000）。
- 请求体含 `response_format: {type:'json_object'}` 和 `thinking: {type: ...}`（DeepSeek 特有参数；`MODEL_URL` 指向其他兼容服务时可能不认）。处理 `finish_reason` 为 `length` / `content_filter`、空内容、非 2xx（`STATUS_HINTS` 中文提示）。`provider()` 会先去掉 markdown 代码围栏再 `JSON.parse`。
- `server/mock.mjs` 靠 system prompt 末尾 Schema 的 `title`（`QuestionAnalysis` 等）判断是哪个节点并返回固定样例——改 schema `title` 会破坏 mock 模式。

### 服务端 `server/server.mjs`

- 只监听 `127.0.0.1:${PORT:-3000}`（`PORT` 环境变量可改，用于避开已占用的端口）。`GET /api/variant-tasks` 返回 `{live, mock}`（`mock` = `LOCAL_FIXTURE==='1'`，由 `server/local.mjs` 设置）。非 live 的 POST 返回 `{error:'请先配置模型'}`。
- 过程日志：每次 POST 生成一个 `runId`，把全过程事件追加到 `logs/runs.jsonl`（JSONL，一行一个事件 `{ts, runId, seq, type, ...}`，`logs/` 已 gitignore，仅在服务端，不返回前端）。事件类型：`run:start`（输入 text/requests、图片只记 chars/mime，复用分析时带 `reusedAnalysis: true`）、`stage`（推给前端的进度文案）、`analysis:reused`（复用了哪份原题分析，含 `output`）、`round:start`（round 从 1 起、redo）、`node:start` / `node:end`（node、round、attempt 1-2、输入、输出、耗时 ms、`ok`、`schemaErrors` 或 `error`，原始返回不是合法 JSON 时额外带 `raw`；调用抛错和 Schema 不通过都会各记一条 `node:end`）、`decision`（round、status、完整校验输出）、`retry`（nextRound、redo、errors 数）、`stop`（识别不完整）、`fallback`（3 轮兜底）、`run:end`（总耗时 + 最终结果）、`run:error`（异常）、`request:error`（HTTP 层原始异常 + stack，前端看不到的细节在这里）。按 `runId` 过滤即可还原一次完整请求（含每一轮、每次重试）。
- POST 校验：Content-Type 为 JSON；请求体 ≤ 6,500,000 字符（超了 `throw '图片过大'`）；`text` ≤ 20000 且 text/image 至少有一个；`image` 必须匹配 `data:image/(png|jpeg|webp);base64,...`；`requests` ≤ 50 条且每条 ≤ 2000 字符；可选 `analysis`（前端带回的已有分析，只接受普通对象，具体是否复用由 `workflow.mjs` 按 analyze Schema 校验，不合法回退重新分析）。
- 其余路径只放行 `/`、`/index.html`、`/assets/*`，从 `dist/` 读取。
- 注意：catch 里**只有 message 含“节点”的错误会原样返回**，其他异常（包括上面校验 throw 的中文提示）都变成「请求失败，请检查输入和图片大小。」；错误响应 HTTP 仍是 200，前端靠 `result.error` 识别。

### 前端 `src/`

- 模式：`DEMO`（`import.meta.env.MODE === 'demo'`，仅 `pnpm demo`）→ 不请求 `/api`、不调模型，走 `src/demo.ts`（只认内置和倍题句式：页数 1–999、倍数 2–20，调整词「难/提高」「简单/基础」「换/场景」），默认填示例题、显示「载入示例」按钮，localStorage key `math-demo`。否则启动时 `GET /api/variant-tasks` 决定：`mock`（固定响应） / `live`（已配置 key） / 都不是则显示「未配置模型」且禁用生成。
- localStorage：任务存 `math-<mode>`（`demo` | `mock` | `true` | `false`），内容 `{text, requests, recognized?, result}`；压缩后的原图（base64 data URL）单独存 `math-image-<mode>`，只在上传/清空/改文字时读写，超配额 try/catch 忽略（只保留本次页面预览）。图片仍只在提交时随请求发送。
- 图片：粘贴/拖入/上传/拍照 → canvas 压成最长边 ≤2400 的 JPEG，`toDataURL` 超 5.8M 字符再降质；DEMO 且有图片时禁止提交（演示模式只能预览），非 DEMO 未配置模型时生成按钮禁用。
- 成功返回后不改动输入框文本、不移除图片预览：识别 `complete` 时把 `analysis.question_text` 记到 `task.recognized`（存 localStorage），后续提交用 `text=recognized` 且不再传 `image`（避免重复识图）；用户编辑输入框或重新上传图片会重置它。
- `src/MathText.tsx` 用 KaTeX 渲染 `$...$` / `$$...$$`（`throwOnError: false`）。`src/types.ts` 对 `result` 用 `any`，字段以 schema 为准。样式在 `src/style.css`。

## 已知边界（README 为准）

- 未接真实模型评测；无几何图绘制；无节点级中断续跑；无跨轮结构化纠错库（历史纠错靠 `previous` / `errors` 传给模型）；仅本机使用，公网部署前需加访问控制、用量限制、数据保护。
- 真实调用会把题目（含图片）发到所配置的服务，只用脱敏题；`.env` 不进 git。
- 测试只覆盖 `decision` 的数学失败路径（0/1/3 次失败）与 `chat()` 的请求格式/异常；改 `decision()` 或循环逻辑时在 `server/workflow.test.mjs` 用 `run({}, 假call)` 补用例（无需网络）。
