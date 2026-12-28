# 变式练习 · 本地原型

安装 Node.js 24 和 pnpm，在解压目录打开 PowerShell，执行以下命令。

```powershell
pnpm install
pnpm test
pnpm build
pnpm start
```

浏览器访问 http://127.0.0.1:3000 。开发时可另开终端运行 pnpm dev。默认本地规则演示，仅支持内置和倍题句式。调整数字时保留标点。

## 连接真实模型

已封装 DeepSeek 调用（server/deepseek.mjs）：默认地址 https://api.deepseek.com/chat/completions、模型 deepseek-flash（支持文字、图片和思考模式）；deepseek-v4-pro 不支持图片。复制 .env.example 为 .env，在 MODEL_KEY 填 DeepSeek API Key（也可用 DEEPSEEK_API_KEY），重新启动 Node。可选：MODEL_THINKING=enabled 开启思考模式（默认 disabled，更慢更贵）；MODEL_TIMEOUT_MS 改单次超时（默认 60000）；MODEL_URL 指向其他 Chat Completions 兼容服务；IMAGE_GENERATE_MODEL 指定生图生成节点专用模型（如 deepseek-v4-pro；配置后原题图片不随请求发送，靠分析节点的文字描述，看图校验仍走视觉模型）。请求启用 JSON 输出模式并附带 JSON Schema，结构化结果按 message.content 的 JSON 文本解析。密钥只存本机，勿提交。图片采用 image_url 数据 URI。只上传脱敏题目，输入会发送到所配置的服务。

## 实现边界

后端读取 prompts 和 schemas，Ajv 校验结构。analyze 若识别到输入中明显包含多道独立题目（同一道题的多个小问仍算一道题），会直接停止，提示老师裁剪成单题重新上传或在输入框中只输入其中一道题；首次生成执行四节点；同一道题的后续调整复用已有的原题分析，重跑策略、生成、校验（自由输入的调整要求会先调用一次模型判断意图：指出上一版错误则沿用策略修正上一版，指出原题有误则带上教师反馈重新分析原题后再生成，其余按调整方向处理；判断不明确则提示教师补充说明、不生成；判断失败按调整方向兜底。调整要求最多保留 6 条、快捷按钮按难度/场景覆盖，并由同一个意图步骤整理成互不矛盾的有效要求——同一维度冲突以最新为准；没有自由输入但要求 ≥2 条时也会调用它，只做整理），普通调整会把上一版变式题作为参考传给模型。局部失败先修正；第 2 次失败会重选策略，但仍以上一版为基础修正；最多三轮。三轮都没完全通过时，如果中间有可带提示展示的版本（warn），就退回最近一次该版本并提示复核，只有三轮都是拦截级别（block）才不出题。每节点技术异常最多再试一次。测试使用模拟响应。当前任务保存在本地，点「清空重来」重置。切勿在共享电脑保留敏感数据。

需要配图的题走生图分支：analyze 判定 `needs_image`（几何图形、函数图像、统计图表、数轴等「有图才完整」的题）后，策略只选一次，随后由独立的生图流程处理——模型直接生成 SVG 配图 + 题干/答案/解析（由模型判断纯图题还是图+文），服务端把 SVG 渲染成 PNG 交给视觉模型做整体校验（五项轻检查：整体通顺、图文一致、可解性、要求一致、变式有效性；宽松标准，明显问题才不通过），不通过时变式无效 / 要求不一致或第 2 次失败 → 沿用同一策略重新生成，其余修正上一版，最多 3 轮，第 3 轮仍不通过直接抛错（不返回题目）。生图生成节点固定开启思考模式（较慢），配图在页面以图片形式展示。

目前未接真实模型评测（已有 `pnpm eval` 评测脚本：固定评测集 → 流水线批跑 → 规则自动校验 → AI 裁判七维度评分 → 汇总报告 + 人工抽样复核表，见 `evals/cases.jsonl`，仍在扩充样本）。配图由模型直接生成 SVG，本版未做结构化渲染，复杂图形的图质量受模型能力限制（实测见 docs/产品问题记录 P-002/P-011）；无节点级中断续跑，无跨轮结构化纠错库。历史反馈重放由模型理解。仅供本机测试，公开部署前需增加访问控制、用量限制和数据保护。docs 保留原始设计，尚未实现部分以本说明为准。

## V0.2 本地联调（无需模型账号）

执行 pnpm install 和 pnpm build 后，选一种模式启动。切换前按 Ctrl+C 停止旧服务。

- pnpm mock 同时启动前后端和本机模拟模型。访问 http://127.0.0.1:3000，上传图片或输入文本。预期依次显示四步进度，终端按序打印四个节点，固定返回 2x+1=5，答案为 2。任何题目或调整都返回同一个样例，专用于检查接口。该模式覆盖模型地址，不调用外部服务。
- pnpm start 未配置密钥时体验和倍题交互，配置后走真实服务。
- pnpm demo 以本地演示模式打开 Vite 开发页（自动打开浏览器，默认 http://localhost:5173），不启动后端、不调模型，只支持内置和倍题句式。正常 build / start / dev 不启用演示逻辑。

手机窄屏下可选择拍照或相册，桌面支持截图粘贴。浏览器先缩放并重新编码图片。图片仅在提交时发送。模拟手机视口可在 Chrome 开发者工具中启用，服务默认仅本机访问。开发依据仅为工作流 V1.1 和四节点 V0.1。

## 进程守护（PM2，可选）

先停掉 `pnpm start` 起的服务（避免 3000 端口占用），再执行 `pnpm pm2:start`。配置见 `ecosystem.config.cjs`：单实例，进程异常退出自动拉起，内存超过 300M 自动重启，5 秒内连续崩溃 10 次停止。端口可用 `PORT=3100 pnpm pm2:start` 覆盖。

常用命令：`pnpm pm2:status` 看状态，`pnpm pm2:restart` 改代码后重启，`pnpm pm2:logs` 看标准输出日志，`pnpm pm2:stop` 停止，`pnpm pm2:delete` 移除。Windows 不支持开机自启；Linux 可用 `pm2 startup` + `pm2 save`。

## 一键部署到阿里云服务器

使用 Node 脚本 + 系统自带 SSH/SCP（无 Docker/CI/数据库）：本地配置 `deploy.config.json`（模板 `deploy.config.example.json`，已 gitignore，不保存密码），SSH 交互式输入密码。

```powershell
pnpm run deploy:init      # 首次：初始化 mathapp 用户、/var/www/math、/etc/math-variant、PM2 开机自启、Nginx 配置（不启用）
# 然后 ssh -t root@<服务器IP> "nano /etc/math-variant/app.env" 填写 MODEL_KEY（-t 为 nano 分配终端）
pnpm run deploy           # 日常：本地构建 → 打包 → SCP → 远程安装生产依赖 → 非 root PM2 启动 → 健康检查（失败自动回滚）
pnpm run deploy:status    # 远程状态
pnpm run deploy:logs      # 远程日志
pnpm run deploy:rollback  # 手动回滚
```

服务器上 Node 仅监听 127.0.0.1，用 SSH 隧道访问：`ssh -N -L 13000:127.0.0.1:3000 root@<服务器IP>` 后打开 http://127.0.0.1:13000。完整的首次部署、日常更新、SSH 密钥（可选）、日志、回滚、Nginx 启用与 SSH 隧道说明见 `docs/部署说明.md`。
