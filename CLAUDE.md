# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目是什么

面向数学教师的「错题变式题」本地原型：输入一道题（文本或图片）→ AI 四节点流水线（原题识别分析 → 变式策略 → 生成一道变式题+答案解析 → 独立质量校验）→ 教师可继续提调整要求。只分析题目本身，不诊断学生错因。需要配图的题（几何/函数图像/统计图表等）在策略之后走独立生图分支：模型直接生成 SVG 配图，服务端渲染成图后由视觉模型整体校验。

- 这是 AI 产品经理学习作品，上级目录 `../../AGENTS.md` 的规则同样适用：不编造指标/运行结果、只用公开或合成数据、不改学习笔记。
- Git：个人项目，用户要求**改完代码不要自动提交或推送**，等用户明确说提交时再直接在 `main` 上提交并推送到 `origin/main`，不需要切分支。
- 设计基线文档：`docs/AI错题变式出题系统_AI工作流设计方案_V1.1.md`（产品边界与流程）、`docs/AI错题变式出题系统_四节点Schema与Prompt_V0.1.md`（字段与 Prompt 初稿）。**设计与实现有差异时，以 README「实现边界」和代码为准**（比如设计里的反馈路由未实现，见下）。
- `docs/产品问题记录.md`：从 AI 产品经理面试价值角度记录的产品问题清单（现状/方案/验证/面试价值）；有新问题、教师反馈或评测证据时更新，不编造数据。
- `docs/面试案例.md`：把问题清单里的高价值案例整理成 STAR 口述稿 + 追问预演；数字必须来自日志/评测，未验证的标注“待验证”。

## 常用命令

命令都在项目根目录执行（Node 24+、pnpm 9）。服务端按相对路径读取 `.env`、`dist/`、`server/prompts`，必须从根目录启动。

- `pnpm test`：`node --test server/`，59 个测试，不访问网络
- 单文件：`node --test server/workflow.test.mjs`；按名称：`node --test --test-name-pattern "连续失败" server/`
- `pnpm build`：Vite 构建前端到 `dist/`（服务端直接托管它）
- `pnpm start`：启动 `server/server.mjs`，http://127.0.0.1:3000；`.env` 里有 `MODEL_KEY` 走真实模型，否则前端显示未配置模型并禁用生成（本地演示用 `pnpm demo`）
- `pnpm mock`：同时起模拟模型（:3219，固定返回 `2x+1=5`）和服务端，验证接口链路，不调外部服务
- `pnpm pm2:start` / `pm2:restart` / `pm2:stop` / `pm2:delete` / `pm2:status` / `pm2:logs`：PM2 进程守护（`ecosystem.config.cjs`，fork 单实例、`cwd` 项目根、异常退出 2s 后自动拉起、300M 内存重启、`PORT` 可覆盖；PM2 的 stdout 日志在 `~/.pm2/logs`，业务过程日志仍是 `logs/runs.jsonl`）。3000 被占用时先停掉 `pnpm start` 的进程
- `pnpm logs [runId前缀]`：读 `logs/runs.jsonl`，默认打印最近 1 次运行的每轮摘要（策略/理由、生成题干/答案/解析、校验未通过项、重试、下一步动作），`-n 数量` 看最近多次；`--list` 只看索引列表；`--detail` 追加节点级过程明细，`--verbose` 再含完整入参/输出与 `stage`；`--json` 输出格式化原始事件；`--figure` 导出该 run 生图节点每轮的配图到 `logs/figures/`（SVG 原文 + sharp 渲染的 PNG，即校验节点看到的样子）（脚本 `scripts/logs.mjs`）
- `pnpm eval [--only <id前缀,逗号分隔>] [--no-image] [--repeat N] [--sample N|all] [--out <名称>]`：跑评测集 `evals/cases.jsonl`（每行 `{id, category, text?, image?, reference?, acceptance?, turns?, behavior?}`：`reference`/`acceptance` 只用于人工复核、不传给模型；`turns` 是首次提交后的操作序列——`{feedback, feedbackKind?}` 模拟调整（按前端 `nextRequests` 合并 requests、复用 analysis、带上一版 previous）或 `{edit}` 模拟改原题（同前端 onChange 清空 requests/result/recognized/image 后重新分析）；`behavior:true` 是边界用例；无期望标签；真实模型调用、会计费；图片题开思考单条约 2–5 分钟）。流程：批跑真实流水线 `run()`（每个 stage 记录首次/多轮/改原题）→ 记录流程指标（出题与否、首轮通过、轮数、节点调用数、耗时、停止/异常）→ **AI 裁判全量七维度评分**（独立 Prompt `evals/judge_prompt.md` + `evals/judge_schema.json`，`scripts/eval/judge.mjs` 调用；以原题为准——原题文字/原题图片都附给裁判，原题分析与策略只作参考；带 `previous_question` 供「题目不动/只换解法」类调整核对；生图题附配图 PNG；输出 `pass/fail/na/uncertain`，`uncertain` 待人工复核、不计入通过率分母；多轮任务**逐轮裁判**，`combineJudges` 合并为任一不合格即整体不合格）→ **行为裁判**（`evals/behavior_judge_prompt.md` + `evals/behavior_judge_schema.json`，`behavior:true` 的 E 组首次提交判断是否正确请求补充/拒绝越界/等待选择；输出 `behavior_verdict`）→ 初步报告 `summary.md`（总览 + 逐条结果 + 耗时与成本 + 多轮与边界明细；含总体/分组合格率、输入缓存命中与人民币估算成本、各阶段/内部各轮 token）→ 人工抽样复核 `review.md`（默认 20% 向上取整，未出题/裁判或行为未通过或待复核必选，可 `--sample all`；含原题参考解/验收重点与各阶段结果）。**不做规则比对**：质量结论全部来自 AI 裁判（七个维度：数学正确性/考点一致性/变式有效性/难度合理性/命题规范性/指令遵循/图文一致性，以 AI 裁判为准）。结果目录 `evals/results/<时间戳>/`：samples.jsonl / summary.md / review.md / figures/。样本记录每题的耗时（`ms` 流程各阶段合计、`firstMs`/`feedbackMs`、`judge.ms` 裁判、`behavior.ms`）与 token（`tokens` 流程各节点累计；各 stage 的 `tokens` 与 `roundTokens` 按内部轮次拆分；`judge.usage`/`behavior.usage`；来自模型响应 `usage`，经 `deepseek.mjs` 的 `onUsage` → `node:end` 事件 → 样本），summary 汇总平均/合计并逐条列出。代码：`scripts/eval.mjs` + `scripts/eval/{runner,sample,judge,report}.mjs`
- `pnpm dev`：Vite 开发服务器，`/api` 代理到 :3000（需服务端在运行，否则前端显示未配置模型）
- `pnpm run deploy:init` / `deploy` / `deploy:status` / `deploy:logs` / `deploy:rollback`：阿里云服务器一键部署（`scripts/deploy.mjs` + `deploy/remote/*.sh`，本地配置 `deploy.config.json` 已 gitignore；SSH 交互式密码认证、不保存密码；`--dry-run` 本地预检；详见 `docs/部署说明.md`）。`deploy` 本地构建 → 打包（排除 node_modules/.git/.env/logs/evals）→ SCP → 远端 `releases/<时间戳>` 安装生产依赖 → `current` 符号链接切换 → `mathapp` 用户 PM2 启动 → 健康检查，失败自动回滚上一版本；服务器环境变量独立存于 `/etc/math-variant/app.env`（经 `ENV_FILE` 环境变量传给服务端），共享日志在 `/var/www/math/shared/logs`；Nginx 配置只生成不启用（`deploy/nginx.conf.template`）
- `pnpm demo`：Vite 开发服务器以 `--mode demo` 启动本地演示（不调模型、不需要后端，仅支持 `src/demo.ts` 内置和倍题句式；`App.tsx` 里 `DEMO = import.meta.env.MODE === 'demo'` 控制，正常 `build`/`start`/`dev` 下 `DEMO=false` 不启用）
- 无 lint / 类型检查脚本；`pnpm exec tsc --noEmit` 只检查 `src/`

## 架构

核心文件，改逻辑前先读：

| 文件 | 职责 |
|---|---|
| `server/workflow.mjs` | 文本流程四节点编排 + 业务决策（无 HTTP），文件顶部有方括号标记的索引注释 |
| `server/image-flow.mjs` | 生图分支：`image_generate` → 渲染 PNG → `image_validate` 视觉整体校验（五项含变式有效性），失败后沿同一策略重新生成或修正，最多 3 轮，第 3 轮不通过抛错（与文本流程相互独立） |
| `server/nodes.mjs` | 节点公共设施：`loadNodes()` / `makeProvider()` / `makeAsk()`（两个流程共用同一套调用与日志行为） |
| `server/svg-render.mjs` | `sanitizeSvg()` 清洗模型 SVG；`renderSvgToPng()` 用 sharp 渲染成 PNG data URL 供视觉校验 |
| `server/deepseek.mjs` | Chat Completions 调用封装：`chat()`、`modelConfig()`、`isConfigured()` |
| `server/server.mjs` | HTTP 入口：`/api/variant-tasks` + 托管 `dist/`；启动时读取 `.env`（或 `ENV_FILE` 指向的文件） |
| `scripts/deploy.mjs` | 一键部署本地控制器（init/deploy/status/logs/rollback），远程脚本在 `deploy/remote/` |
| `deploy/` | 部署用远程 shell 脚本、健康检查、Nginx 模板；`deploy.config.json` 本地配置已 gitignore |
| `src/App.tsx` | 单页 React 前端（两栏：原题 / 变式题） |

数据流（live 模式）：`App.go()` → POST `/api/variant-tasks`（`{text, image, requests, analysis, feedbackKind, previous}`）→ `run()` → 若请求头 `Accept: application/x-ndjson`，先逐行推 `{stage}`，最后推结果（含 `requests`：intent 整理后的有效要求）→ 前端把 `{text, requests, recognized?, result}` 存 localStorage。

### 四节点与生图分支（Prompt 与 Schema 是单一来源）

`server/prompts/<n>.md` + `server/schemas/<n>.json`（核心四节点 `n` = `analyze / strategy / generate / validate`，外加 `intent` 节点：自由输入时判断意图并整理有效要求；没有自由输入但 `requests` ≥ 2 条时只整理要求；生图分支的 `image_generate / image_validate` 两个节点）。`nodes.mjs` 的 `loadNodes()` 读入、Ajv 编译校验；`provider()` 把 prompt + 通用约束 + 序列化 Schema 拼成 system 消息，输入 JSON 放 user 消息。改 Prompt/Schema 只改这两处文件。变式策略枚举 `A–E`（A 改数字 / B 改场景 / C 改条件 / D 改切入点 / E 改数学表达结构）在 `strategy.json` 和 `generate.json` 同步；`strategy.md` 按题型限定适用范围并默认保持原题题型，`generate.md` 带 A–E 定义与执行规则（改枚举时同步 `scripts/logs.mjs` 的 `STRATEGY_NAMES`）。

`workflow.mjs` 关键行为：

1. **ask()**：单节点 Schema 不通过或调用异常，最多再试 1 次（共 2 次）；仍失败抛 `"<节点> 节点异常…"`。
2. **节点 1 analyze**：唯一接收图片的节点（走 `VISION_MODEL`）；后续节点只吃识别出的文本。`run()` 若收到前端带回的有效 `analysis`（通过 analyze Schema 校验，且 `recognition_status=complete`、题干非空、`core_knowledge` 非空）→ 直接复用并 emit `analysis:reused`，不调用模型；不合法/未传则调用 analyze：若 `recognition_status='multiple'`（明显是多道独立题目，同一道题的多个小问仍算一道题）→ emit `stop {reason:'multiple_questions'}` 并返回 `{analysis, notice}` 提示裁剪成单题或只在输入框输入其中一道题，不进入后续节点；否则若 `recognition_status != 'complete'`、题干为空或无 `core_knowledge` → 立即返回 `{analysis, notice}`。analyze 输出含 `needs_image`（是否需要配图的判定）与 `figure_note`（配图要点）。
3. **循环**：`strategy → generate → validate` 最多 3 轮（i = 0,1,2）。
   - `generate` 输入 `{analysis, requests, errors, strategy, previous, mode}`：只有第 1 轮且需要重选策略时 `mode='重新生成'`（`adjust` 时 `previous` 仅作参考）；其余轮次——修正轮、第 2 次失败后重选策略的第 3 轮、`fix_variant` 首轮——一律 `mode='修正'` 并带上一版 `previous`（即使第 3 轮重选了策略，也以上一版为基础按 errors 修正，避免丢掉接近正确的上一版、换一套数据重新踩坑）。
   - `errors` 逐轮累积未通过的校验结果，下游节点据此纠错。
   - 下一轮是否重跑 `strategy`（`redo`）：第 2 轮失败（`i===1`），或 `core_knowledge_consistency` / `question_type_consistency` / `key_ability_consistency` / `variation_effectiveness` 未 pass；否则沿用策略只做修正。
   - 第 3 轮仍 `warn` → 带提示放行；3 轮都没 `pass` 但中间出现过 `warn` → 退回最近一次 `warn` 那版的 `strategy/question` + 提示「后续尝试未通过，已回退到第 N 轮结果…」，emit `fallback {reason:'use_warn', round, errors}`；3 轮全是 `block` → 拦截，只返回 `{analysis, notice}`，不返回 `question`（emit `fallback {reason:'max_rounds', errors}`）。
4. **decision(v)**（后端业务规则，比模型的 `display_decision` 更严）：
   - `block`：关键五项 `mathematical_correctness` / `core_knowledge_consistency` / `question_type_consistency` / `key_ability_consistency` / `question_completeness` 任一非 pass 或 severity 非 none；或任一 `critical`；或 `failure_type` ∈ {`mathematical_error`, `core_knowledge_deviation`, `question_type_deviation`, `key_ability_deviation`, `incomplete_or_ambiguous`}。
   - `pass`：七项全 `pass`+`none`，且 `overall_result=pass`、`display_decision=display`、`failure_type=none`。
   - `warn`：`variation_effectiveness` 或 `difficulty_alignment` 未 pass，且 `failure_type` ∈ {`none`, `variation_insufficient`, `difficulty_mismatch`, `multiple_issues`}；其余 `block`。
5. **教师要求**：前端把每次调整（快捷按钮「换个场景/提高难度/恢复基础」调 `go(r, 'preset')`，自定义输入调 `go(r, 'free')`）合并进 `task.requests`：`nextRequests()` 快捷按钮按槽位覆盖（提高难度/恢复基础互斥、换个场景覆盖）、自由输入追加（连续重复不记）、最多保留最近 6 条（DEMO 模式仍简单累加）。请求带 `analysis`（已有原题分析）、`feedbackKind`（`preset`/`free`）、`previous`（`{strategy, question}` 上一版结果）。服务端 `intent` 节点整理出的有效要求（见下条）作为后续节点使用的 requests，并通过结果 `requests` 字段返回；前端非 clarify 时把它存回 `task.requests`（下次在这份不矛盾列表上追加）。服务端复用 analysis 后重跑 `strategy → generate → validate`（首次生成或原题变化才跑 analyze）；`adjust` 第一轮把上一版题目作为 `previous` 参考传入 `generate`（`mode` 仍为 `重新生成`，见 `generate.md` 第 7 条）。`reset()`（清空重来/载入示例）清空 `requests` 与 `result`。
6. **意图路由与要求整理**：满足任一条件调用 `intent` 节点（`intent.md`/`intent.json`，输出 `intent` + `effective_requests`）：①`feedbackKind='free'` 且 `requests` 非空 → 判断意图并整理要求；②没有自由输入但 `requests` ≥ 2 条 → 只整理要求（输入 `latest: null`，不采用模型给的 intent，`source` 仍为 `preset`/`default`）；只有 1 条时不调用。`effective_requests` 规则：按时间从旧到新、同一维度冲突以最新为准删旧的、不冲突的保留原话（快捷按钮原文不改写）、上限 6 条；`fix_original`/`unclear` 的最新反馈不放入，更早的"指出错误"类反馈不保留（最新的 `fix_variant` 保留）。结果 emit `intent {intent, source: model|preset|default|fallback|none, reason, classified?, effective?}`（`effective` 仅在与原始 requests 不同时带）。`effective_requests` 仅在 `length <= requests.length` 时采用并替换后续 `strategy/generate/validate` 的 `requests`（`fix_original` 重新分析仍用原始最新反馈）；调用失败时退回原始 requests（自由输入时 `source='fallback'`）。意图分支：
   - `adjust` → 复用 analysis，`strategy → generate → validate`（原路径）
   - `unclear` → 不自动生成：返回提示请教师补充说明（保留上一版 `strategy/question`），结果带 `clarify: true`，emit `stop {reason:'unclear'}`；前端据此不把这条反馈记入 `requests`、保留反馈输入框文字方便改写
   - `fix_variant`（需 `previous.strategy` / `previous.question` 均通过对应 Schema）→ 跳过 strategy，第一轮 `redo=false`：沿用上一版策略、把上一版题目作为 `previous`、`mode='修正'` 生成并校验；失败后的轮次沿用原回退逻辑
   - `fix_original` → 不沿用旧分析：带上最新反馈重新调用 `analyze`（输入 `{text, feedback: 最新反馈, previous: 旧分析}` + 随请求发送的原图，分析 Prompt 的 `feedback`/`previous` 约定见 `analyze.md`），校验完整后按新分析重新 `strategy → generate → validate`（`redo=true`，不沿用上一版策略/题目）；重析后若为 `multiple` 同样按 `multiple_questions` 停止；识别不完整则走原有 `recognition_incomplete` 停止分支
   - `intent` 节点调用失败、`fix_variant` 但缺有效 `previous` → 一律兜底按 `adjust` 处理（不会让请求失败）
7. **onEvent**：`run(input, call, progress, onEvent)` 第 4 个可选参数，默认为空函数；在所有关键位置 emit 结构化事件（见「过程日志」），测试也用它验证流程。
8. **生图分支**：`analysis.needs_image=true` 时，strategy 选一次（`fix_variant` 且上一版是生图题时沿用上一版策略），随后交给 `image-flow.mjs` 的 `runImageFlow()`，文本循环不参与。生图流程：`image_generate`（原图随消息附带，模型看到原图再变式；输出 `presentation`（`image_only` 纯图 / `image_with_text` 图+文）、`question_text`、`figure{kind:'svg', svg, description}`、`answer`、`explanation`）→ `sanitizeSvg` 清洗 → sharp 渲染 PNG（失败等同校验不通过，不调用校验节点）→ `image_validate`（PNG 作为图片发给视觉模型，把题、图、答案、解析当整体做五项轻检查：整体通顺 / 图文一致 / 可解性 / 要求一致 / 变式有效性；`imageDecision` 五项全 pass 且 `overall_result=pass` 才通过）→ 不通过累计 errors。下一轮是否按原策略重新生成 `regenerate`：第 2 次失败（`i===1`），或 `variation_effectiveness` / `requirement_alignment` 未 pass → 沿用同一策略（strategy 不再重跑）、带 errors 按 `mode='重新生成'` 重新设计（上一版作参考）；否则沿用策略 `mode='修正'` 带上一版修正；最多 3 轮，第 3 轮仍不通过抛 `"生图生成 节点异常…"`（消息带最后一轮校验 summary；硬失败，与文本流程 warn 回退不同）。`previous.question` 校验同时接受文本版 `VariantQuestion` 和生图版 `ImageVariantQuestion`（`checkImageQuestion`），保证生图题的调整/指出错误路径能复用上一版。

### 模型调用 `server/deepseek.mjs`

- 默认 `https://api.deepseek.com/chat/completions`、`deepseek-flash`。`.env` 变量：`MODEL_KEY`（或 `DEEPSEEK_API_KEY`，有 key 才算 `live`）、`MODEL_NAME`、`VISION_MODEL`（留空复用 `MODEL_NAME`）、`IMAGE_GENERATE_MODEL`（生图生成节点专用模型，可选，如 deepseek-v4-pro；配置后该节点不传原图——v4-pro 不支持图片输入，靠分析节点的文字描述）、`MODEL_URL`、`MODEL_THINKING=enabled`（默认 disabled）、`MODEL_TIMEOUT_MS`（默认 60000）；`MODEL_PRICE_INPUT_HIT` / `MODEL_PRICE_INPUT_MISS` / `MODEL_PRICE_OUTPUT`（元/百万 token，仅评测报告估算成本；默认按 deepseek-flash 空闲时段价 0.02 / 1 / 4；`normalizeUsage` 保留 API 返回的 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`）。`chat()` 的 `thinking` / `timeoutMs` 可按单次调用覆盖：生图分支只有 `image_generate` 固定开思考（`image-flow.mjs` 的 `IMAGE_THINKING = true`），单次超时至少 300000ms（思考模式下实测 110s+，默认 60s 会超时）；`image_validate` 和其他节点仍按 `MODEL_THINKING`。
- 请求体含 `response_format: {type:'json_object'}` 和 `thinking: {type: ...}`（DeepSeek 特有参数；`MODEL_URL` 指向其他兼容服务时可能不认）。处理 `finish_reason` 为 `length` / `content_filter`、空内容、非 2xx（`STATUS_HINTS` 中文提示）。`provider()` 会先去掉 markdown 代码围栏，再用 `fixLatexEscapes()` 修复模型漏转义的 LaTeX 反斜杠（`\circ` 这类非法转义直接修复；`\triangle`、`\times` 这类会被静默解析成控制字符的也修复；`\n`、`\"`、`\\`、合法 `\uXXXX` 不动），最后 `JSON.parse`。
- 带图片的调用（`image` 参数为 data URL）走 `VISION_MODEL`：analyze 的原图、`image_generate` 的原图（配置了 `IMAGE_GENERATE_MODEL` 时改为不传图、走该专用模型）、`image_validate` 的配图渲染 PNG（由 `svg-render.mjs` 的 sharp 渲染，依赖 sharp）。
- `server/mock.mjs` 靠 system prompt 末尾 Schema 的 `title`（`QuestionAnalysis` 等）判断是哪个节点并返回固定样例——改 schema `title` 会破坏 mock 模式。mock 的 analyze 样例含 `needs_image:false`，因此 mock 模式不会进入生图分支。

### 服务端 `server/server.mjs`

- 只监听 `127.0.0.1:${PORT:-3000}`（`PORT` 环境变量可改，用于避开已占用的端口）。`GET /api/variant-tasks` 返回 `{live, mock}`（`mock` = `LOCAL_FIXTURE==='1'`，由 `server/local.mjs` 设置）。非 live 的 POST 返回 `{error:'请先配置模型'}`。
- 过程日志：每次 POST 生成一个 `runId`，把全过程事件追加到 `logs/runs.jsonl`（JSONL，一行一个事件 `{ts, runId, seq, type, ...}`，`logs/` 已 gitignore，仅在服务端，不返回前端）。事件类型：`run:start`（输入 text/requests、图片只记 chars/mime，复用分析时带 `reusedAnalysis: true`，有反馈类型时带 `feedbackKind`）、`stage`（推给前端的进度文案）、`analysis:reused`（复用了哪份原题分析，含 `output`）、`intent`（意图路由结果 `intent`、`source`、`reason`，模型分类与最终路由不一致时带 `classified`；整理后的有效要求与原始不同时带 `effective`）、`round:start`（round 从 1 起、redo）、`node:start` / `node:end`（node、round、attempt 1-2、输入、输出、耗时 ms、模型返回 usage 时带 `usage`（prompt/completion/total_tokens）、`ok`、`schemaErrors` 或 `error`，原始返回不是合法 JSON 时额外带 `raw`；调用抛错和 Schema 不通过都会各记一条 `node:end`）、`decision`（round、status、完整校验输出）、`retry`（nextRound、redo、errors 数）、`stop`（识别不完整）、`fallback`（3 轮兜底：`reason:'use_warn'` 退回最近一次 warn 结果，带 `round`；`reason:'max_rounds'` 拦截）、`run:end`（总耗时 + 最终结果）、`run:error`（异常）、`request:error`（HTTP 层原始异常 + stack，前端看不到的细节在这里）。按 `runId` 过滤即可还原一次完整请求（含每一轮、每次重试）。
- POST 校验：Content-Type 为 JSON；请求体 ≤ 6,500,000 字符（超了 `throw '图片过大'`）；`text` ≤ 20000 且 text/image 至少有一个；`image` 必须匹配 `data:image/(png|jpeg|webp);base64,...`；`requests` ≤ 50 条且每条 ≤ 2000 字符；可选 `analysis` 与 `previous`（前端带回的已有分析/上一版结果，只接受普通对象，具体是否可用由 `workflow.mjs` 按对应 Schema 校验，不合法回退）；可选 `feedbackKind`（只认 `preset` / `free`）。
- 其余路径只放行 `/`、`/index.html`、`/assets/*`，从 `dist/` 读取。
- 注意：catch 里**只有 message 含“节点”的错误会原样返回**，其他异常（包括上面校验 throw 的中文提示）都变成「请求失败，请检查输入和图片大小。」；错误响应 HTTP 仍是 200，前端靠 `result.error` 识别。

### 前端 `src/`

- 模式：`DEMO`（`import.meta.env.MODE === 'demo'`，仅 `pnpm demo`）→ 不请求 `/api`、不调模型，走 `src/demo.ts`（只认内置和倍题句式：页数 1–999、倍数 2–20，调整词「难/提高」「简单/基础」「换/场景」），默认填示例题、显示「载入示例」按钮，localStorage key `math-demo`。否则启动时 `GET /api/variant-tasks` 决定：`mock`（固定响应） / `live`（已配置 key） / 都不是则显示「未配置模型」且禁用生成。
- localStorage：任务存 `math-<mode>`（`demo` | `mock` | `true` | `false`），内容 `{text, requests, recognized?, result}`；压缩后的原图（base64 data URL）单独存 `math-image-<mode>`，只在上传/清空/改文字时读写，超配额 try/catch 忽略（只保留本次页面预览）。图片仍只在提交时随请求发送。
- 图片：粘贴/拖入/上传/拍照 → canvas 压成最长边 ≤2400 的 JPEG，`toDataURL` 超 5.8M 字符再降质；DEMO 且有图片时禁止提交（演示模式只能预览），非 DEMO 未配置模型时生成按钮禁用。
- 成功返回后不改动输入框文本、不移除图片预览：识别 `complete` 时把 `analysis.question_text` 记到 `task.recognized`（存 localStorage），后续提交用 `text=recognized`；图片仍随预览一起随请求发送，但常规调整复用 `analysis` 不会调用 `analyze`，只有首次生成或 `fix_original` 重新分析时才会用到图片（走 `VISION_MODEL`）。用户编辑输入框或重新上传图片会重置它。
- `src/MathText.tsx` 用 KaTeX 渲染 `$...$` / `$$...$$`（`throwOnError: false`）。`src/types.ts` 对 `result` 用 `any`，字段以 schema 为准。样式在 `src/style.css`。
- 生图题的配图：`q.figure.svg` 经 blob URL 放进 `<img>` 展示（`Figure` 组件；SVG 内的脚本在 `<img>` 上下文不执行，服务端也已 `sanitizeSvg` 清洗）。`image_only` 纯图题没有题干文字（`question_text` 为空），只显示配图；图+文题先显示题干再显示配图。
- 生图分支的 stage 文案提示耗时（`image-flow.mjs` 的 `LABELS`：生成节点「需要久一点」、校验节点不带时间）；前端在 `stage` 含「配图」时在进度条下显示「这道题需要配图，生成会慢一些，请耐心等待，不要关闭页面。」。

## 已知边界（README 为准）

- 未接真实模型评测；配图由模型直接生成 SVG，本版未做结构化渲染，复杂图形的图质量受模型能力限制（实测证据见 `docs/产品问题记录.md` P-002/P-011）；无节点级中断续跑；无跨轮结构化纠错库（历史纠错靠 `previous` / `errors` 传给模型）；仅本机使用，公网部署前需加访问控制、用量限制、数据保护。
- 真实调用会把题目（含图片）发到所配置的服务，只用脱敏题；`.env` 不进 git。
- 测试覆盖 `decision` 的数学失败路径（0/1/3 次失败）、题型/关键考查能力偏离的拦截与重选策略、策略 E 的 Schema 校验、生图分支（分支路由、fix_variant/adjust 复用、3 次失败抛错、渲染失败、SVG 清洗）等；改 `decision()`、循环逻辑或生图分支时在 `server/workflow.test.mjs` / `server/image-flow.test.mjs` 用 `run({}, 假call)` / `runImageFlow({..., call: 假call})` 补用例（无需网络）。
