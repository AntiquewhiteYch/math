/**
 * 一键部署到阿里云服务器（Node 脚本 + 系统自带 ssh/scp；不使用 Docker / CI / 数据库）
 * 用法：pnpm run deploy:init | deploy | deploy:logs | deploy:status | deploy:rollback
 *       node scripts/deploy.mjs <init|deploy|status|logs|rollback> [选项]（--help 查看）
 * 配置：deploy.config.json（本地独立配置，已 gitignore；模板 deploy.config.example.json）
 * 安全：不保存任何密码（SSH/SCP 由系统客户端交互式提示输入，或由你自行配置的 SSH 密钥认证）；
 *       不关闭 SSH 主机指纹校验；不上传本地 .env；检查 dist/ 不包含本地 .env 里的密钥。
 * 流程：本地构建前端 → 打包（dist、server 含 prompts/schemas、package.json、pnpm-lock.yaml、ecosystem.config.cjs）
 *       → SCP 上传 → 远端非 root 用户安装生产依赖、切换 current、PM2 启动/重启 → 健康检查；失败自动回滚上一版本。
 * 远程脚本在 deploy/remote/ 下，经 bash -c "$(printf %s <base64> | base64 -d)" 发送执行（不依赖 stdin 传脚本）。
 */
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, readdirSync, copyFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {join, dirname, resolve, relative, extname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {homedir} from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_FILE = join(ROOT, 'deploy.config.json')
const EXAMPLE_FILE = join(ROOT, 'deploy.config.example.json')
const TMP_DIR = join(ROOT, '.deploy-tmp')

const KNOWN_CONFIG_KEYS = ['host', 'port', 'user', 'identityFile', 'appName', 'appUser', 'remoteDir', 'envDir', 'envFile', 'appPort', 'keepReleases', 'serverName']
const DEFAULTS = {
  port: 22,
  user: 'root',
  identityFile: '',
  appName: 'math-variant',
  appUser: 'mathapp',
  remoteDir: '/var/www/math',
  envDir: '/etc/math-variant',
  envFile: 'app.env',
  appPort: 3000,
  keepReleases: 5
}

const HELP = `用法：pnpm run deploy:init | deploy | deploy:logs | deploy:status | deploy:rollback
（等价于 node scripts/deploy.mjs <命令> [选项]）

命令：
  init       首次初始化服务器：创建非 root 应用用户、/var/www/math 目录、独立环境变量目录、
             PM2 开机自启、Nginx 配置（只生成不启用）。可重复执行，不覆盖已有配置
  deploy     日常一键部署：本地构建 → 打包 → SCP 上传 → 远程安装生产依赖 → 非 root 用户 PM2 启动/重启
             → 健康检查；失败自动回滚到上一版本
  status     查看远程服务状态（版本、PM2、端口、健康检查、Nginx 启用状态、资源）
  logs       查看远程日志（默认 PM2 标准输出/错误日志）
  rollback   手动回滚（默认回退到上一版本）

选项：
  --dry-run         只打印将执行的远程脚本，不连接服务器（deploy 仍会本地构建与打包，便于检查）
  --lines N         logs：显示最近 N 行（默认 50）
  --follow, -f      logs：持续跟踪输出，Ctrl+C 退出
  --runs            logs：查看业务过程日志 logs/runs.jsonl（而不是 PM2 日志）
  --list            rollback：列出保留的版本
  --to <版本号>     rollback：回滚到指定版本（格式 YYYYMMDD-HHmmss）
  -h, --help        显示帮助

配置：deploy.config.json（模板 deploy.config.example.json，已加入 .gitignore；不要写密码）
文档：docs/部署说明.md`

function fail(msg) {
  throw Error(msg)
}

function expandHome(p) {
  if (!p) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

function loadConfig() {
  if (!existsSync(CONFIG_FILE)) {
    if (!existsSync(EXAMPLE_FILE)) fail('缺少 deploy.config.example.json，无法生成部署配置')
    copyFileSync(EXAMPLE_FILE, CONFIG_FILE)
    console.error(`已根据模板生成 ${CONFIG_FILE}，请先填写服务器 host 等配置，再重新执行命令。`)
    process.exit(1)
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch (e) {
    fail(`deploy.config.json 解析失败：${e.message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('deploy.config.json 必须是 JSON 对象')
  if (Object.hasOwn(raw, 'password')) fail('deploy.config.json 不允许保存密码，请删除 password 字段（SSH 会交互式提示输入密码）')
  const unknown = Object.keys(raw).filter(k => !KNOWN_CONFIG_KEYS.includes(k))
  if (unknown.length) fail(`deploy.config.json 有未知配置项：${unknown.join(', ')}（可用项：${KNOWN_CONFIG_KEYS.join(', ')}）`)

  const cfg = {...DEFAULTS, ...raw}
  const str = (v, name) => {
    if (typeof v !== 'string' || !v.trim()) fail(`deploy.config.json：${name} 必须是非空字符串`)
    return v.trim()
  }
  const int = (v, name, min, max) => {
    if (!Number.isInteger(v) || v < min || v > max) fail(`deploy.config.json：${name} 必须是 ${min}~${max} 的整数`)
    return v
  }
  const absPath = (v, name) => {
    const s = str(v, name).replace(/\/+$/, '')
    if (!/^\/[A-Za-z0-9._/-]+$/.test(s) || s.includes('..') || s === '') fail(`deploy.config.json：${name} 必须是绝对路径且只含字母数字 . _ - /（不能含空格或 ..）`)
    return s
  }

  cfg.host = str(cfg.host, 'host')
  if (!/^[A-Za-z0-9._:-]+$/.test(cfg.host)) fail('deploy.config.json：host 格式不正确')
  cfg.port = int(cfg.port, 'port', 1, 65535)
  cfg.user = str(cfg.user, 'user')
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(cfg.user)) fail('deploy.config.json：user 不是合法用户名')
  cfg.identityFile = typeof cfg.identityFile === 'string' ? cfg.identityFile.trim() : ''
  if (cfg.identityFile) {
    cfg.identityFile = expandHome(cfg.identityFile)
    if (!existsSync(cfg.identityFile)) fail(`deploy.config.json：identityFile 不存在：${cfg.identityFile}（不使用密钥登录时请留空字符串）`)
  }
  cfg.appName = str(cfg.appName, 'appName')
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(cfg.appName)) fail('deploy.config.json：appName 只能含字母数字 . _ -')
  cfg.appUser = str(cfg.appUser, 'appUser')
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(cfg.appUser)) fail('deploy.config.json：appUser 不是合法用户名')
  if (cfg.appUser === 'root') fail('deploy.config.json：appUser 不能是 root（必须使用独立非 root 用户）')
  cfg.remoteDir = absPath(cfg.remoteDir, 'remoteDir')
  cfg.envDir = absPath(cfg.envDir, 'envDir')
  cfg.envFile = str(cfg.envFile, 'envFile')
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.envFile)) fail('deploy.config.json：envFile 只能含字母数字 . _ -')
  cfg.appPort = int(cfg.appPort, 'appPort', 1, 65535)
  cfg.keepReleases = int(cfg.keepReleases, 'keepReleases', 2, 50)
  cfg.serverName = raw.serverName == null ? cfg.host : str(cfg.serverName, 'serverName')
  if (!/^[A-Za-z0-9.*_-]+$/.test(cfg.serverName)) fail('deploy.config.json：serverName 只能含字母数字 . * _ -')
  return cfg
}

// 查找系统自带 ssh/scp：Windows 优先使用 System32\OpenSSH，其余走 PATH
function openSshBin(name) {
  if (process.platform === 'win32') {
    const p = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', name + '.exe')
    if (existsSync(p)) return p
  }
  return name
}

function sshOpts(cfg) {
  const opts = ['-p', String(cfg.port), '-o', 'ConnectTimeout=15']
  if (cfg.identityFile) opts.push('-i', cfg.identityFile)
  // 不添加 StrictHostKeyChecking=no / UserKnownHostsFile=/dev/null：保留 SSH 主机指纹校验
  return opts
}

function scpOpts(cfg) {
  const opts = ['-P', String(cfg.port), '-o', 'ConnectTimeout=15']
  if (cfg.identityFile) opts.push('-i', cfg.identityFile)
  return opts
}

function targetOf(cfg) {
  return `${cfg.user}@${cfg.host}`
}

function runSpawn(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {cwd: ROOT, stdio: 'inherit', ...opts})
  if (res.error) {
    if (res.error.code === 'ENOENT') fail(`找不到命令 ${cmd}，请确认系统已安装 OpenSSH 客户端（Windows 11 自带）`)
    fail(`执行 ${cmd} 失败：${res.error.message}`)
  }
  return res.status ?? 1
}

// 把远程脚本 base64 后通过一次 SSH 执行（脚本走 bash -c 参数，不占用 stdin，不影响交互式密码输入）
function remoteExec(cfg, script) {
  const b64 = Buffer.from(script, 'utf8').toString('base64')
  const cmd = `bash -c "$(printf %s ${b64} | base64 -d)"`
  if (cmd.length > 30000) fail(`远程脚本过长（${cmd.length} 字符），超过 Windows 命令行限制`)
  return runSpawn(openSshBin('ssh'), [...sshOpts(cfg), targetOf(cfg), cmd])
}

function render(tpl, vars) {
  return tpl.replace(/@@([A-Z0-9_]+)@@/g, (m, key) => {
    if (!(key in vars)) fail(`模板占位符未提供：${key}`)
    return String(vars[key])
  })
}

// 嵌在单引号 shell 常量里的值做转义
const sq = v => String(v).replace(/'/g, `'\\''`)
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

function commonVars(cfg) {
  return {
    APP_NAME: sq(cfg.appName),
    APP_USER: sq(cfg.appUser),
    REMOTE_DIR: sq(cfg.remoteDir),
    ENV_DIR: sq(cfg.envDir),
    ENV_FILE: sq(cfg.envFile),
    APP_PORT: sq(cfg.appPort)
  }
}

function nginxConf(cfg) {
  return render(read('deploy/nginx.conf.template'), {
    APP_NAME: cfg.appName,
    SERVER_NAME: cfg.serverName,
    APP_PORT: cfg.appPort
  })
}

function envTemplate(cfg) {
  const example = read('.env.example')
  return [
    `# ${cfg.appName} 服务器环境变量（独立存放于 ${cfg.envDir}/${cfg.envFile}，部署不会覆盖）`,
    '# 由 pnpm run deploy:init 生成；只有 root 与应用运行用户可读（建议保持 640）。',
    '# 请只在本文件填写真实密钥，不要写进代码、deploy.config.json，也不要提交到 git。',
    '# 修改后执行 pnpm run deploy 重新部署生效（或 SSH 登录后重启 PM2 进程）。',
    '',
    example.trimEnd(),
    ''
  ].join('\n')
}

function releaseId() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// 从本地 .env 提取疑似密钥的值（不打印），用于检查是否被误打进 dist
function localSecrets() {
  const envPath = join(ROOT, '.env')
  if (!existsSync(envPath)) return []
  const out = []
  for (const raw of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let val = m[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    if (val.length >= 6 && /(KEY|TOKEN|SECRET|PASSWORD)/i.test(m[1])) out.push({name: m[1], value: val})
  }
  return out
}

function walkFiles(dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) files.push(...walkFiles(p))
    else files.push(p)
  }
  return files
}

function checkDistHasNoSecrets() {
  const secrets = localSecrets()
  if (!secrets.length) {
    console.log('  - 本地 .env 未发现需检查的密钥（或文件不存在），跳过密钥泄漏检查')
    return
  }
  const files = walkFiles(join(ROOT, 'dist'))
  for (const f of files) {
    if (!['.html', '.js', '.css', '.json', '.svg', '.map', '.txt'].includes(extname(f).toLowerCase())) continue
    const buf = readFileSync(f)
    for (const s of secrets) {
      if (buf.includes(Buffer.from(s.value))) {
        fail(`构建产物 dist/${relative(join(ROOT, 'dist'), f)} 中出现了本地 .env 的 ${s.name} 值，已中止部署；请检查前端是否引用了非 VITE_ 前缀变量`)
      }
    }
  }
  console.log(`  - 构建产物检查通过：dist/ 中未出现本地 .env 的密钥（${secrets.map(s => s.name).join(', ')}）`)
}

function tarBin() {
  if (process.platform === 'win32') {
    const p = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(p)) return p
  }
  return 'tar'
}

function createBundle(bundleRel) {
  const args = [
    '-czf', bundleRel,
    '--exclude=node_modules', '--exclude=.git', '--exclude=.env', '--exclude=*.env',
    '--exclude=logs', '--exclude=evals', '--exclude=*.test.mjs', '--exclude=server/*.test.mjs',
    'dist', 'server', 'package.json', 'pnpm-lock.yaml', 'ecosystem.config.cjs'
  ]
  return runSpawn(tarBin(), args, {stdio: 'inherit'})
}

function verifyBundle(bundleRel) {
  const res = spawnSync(tarBin(), ['-tzf', bundleRel], {cwd: ROOT, encoding: 'utf8'})
  if (res.error) fail(`无法读取发布包列表：${res.error.message}`)
  if (res.status !== 0) fail(`读取发布包列表失败：${(res.stderr || '').trim()}`)
  const entries = res.stdout.split(/\r?\n/).map(s => s.trim().replace(/^\.\//, '')).filter(Boolean)
  const forbidden = entries.filter(e =>
    /(^|\/)(node_modules|\.git|logs|evals)(\/|$)/.test(e) || /(^|\/)\.env$/.test(e) || /\.test\.mjs$/.test(e)
  )
  if (forbidden.length) fail(`发布包包含不应上传的文件：${forbidden.slice(0, 5).join(', ')}`)
  const required = ['dist/index.html', 'server/server.mjs', 'server/prompts/analyze.md', 'server/schemas/analyze.json', 'package.json', 'pnpm-lock.yaml', 'ecosystem.config.cjs']
  const missing = required.filter(f => !entries.includes(f))
  if (missing.length) fail(`发布包缺少必要文件：${missing.join(', ')}`)
  const sizeMb = (statSync(join(ROOT, bundleRel)).size / 1024 / 1024).toFixed(2)
  console.log(`  - 发布包检查通过：${entries.length} 个文件，${sizeMb} MB（含 dist/ 与 server/ prompts、schemas；已排除 node_modules/.git/.env/日志/评测数据/测试文件）`)
  return entries
}

function runLocal(cmd, args) {
  const res = spawnSync(cmd, args, {cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32'})
  if (res.error) fail(`本地命令 ${cmd} 执行失败：${res.error.message}`)
  if (res.status !== 0) fail(`本地命令 ${cmd} ${args.join(' ')} 失败（退出码 ${res.status ?? '未知'}）`)
}

function cmdInit(cfg, flags) {
  const script = render(read('deploy/remote/init.sh'), {
    ...commonVars(cfg),
    ENV_TEMPLATE: envTemplate(cfg),
    NGINX_CONF: nginxConf(cfg)
  })
  if (flags.dryRun) {
    console.log('== 干跑（dry-run）：不连接服务器，仅打印将执行的远程初始化脚本 ==\n')
    console.log(script)
    console.log('\n== 干跑结束：未对服务器做任何修改 ==')
    return 0
  }
  console.log(`== 初始化服务器 ${targetOf(cfg)}（SSH 会提示输入密码，不会保存密码）==`)
  console.log('   首次连接需要确认服务器主机指纹（SSH 主机指纹校验保持开启）')
  const code = remoteExec(cfg, script)
  if (code !== 0) {
    console.error(`\n初始化失败（退出码 ${code}），请根据上方输出排查；未连接上的情况请检查网络与密码。`)
    return code
  }
  console.log(`\n初始化完成。接下来：
  1. 在服务器填写环境变量（本地 .env 不会上传；会提示输入一次密码；-t 为 nano 分配终端）：
       ssh -t -p ${cfg.port} ${targetOf(cfg)} "nano ${cfg.envDir}/${cfg.envFile}"
     填写 MODEL_KEY=你的真实密钥，保存退出（Ctrl+O 回车保存，Ctrl+X 退出）。
  2. 首次部署：
       pnpm run deploy
  3. 本机访问（另开终端保持运行，通过 SSH 隧道访问服务器上的 127.0.0.1:${cfg.appPort}）：
       ssh -N -L 13000:127.0.0.1:${cfg.appPort} -p ${cfg.port} ${targetOf(cfg)}
     浏览器打开 http://127.0.0.1:13000
  说明：Nginx 配置已生成但未启用，不会开放公网业务访问；完整说明见 docs/部署说明.md`)
  return 0
}

function cmdDeploy(cfg, flags) {
  console.log('== [1/6] 本地构建前端（pnpm build，避免占用服务器内存）==')
  runLocal('pnpm', ['build'])
  if (!existsSync(join(ROOT, 'dist', 'index.html'))) fail('构建失败：未生成 dist/index.html')
  checkDistHasNoSecrets()

  console.log('\n== [2/6] 本地打包（含后端运行所需 prompts、schemas）==')
  const id = releaseId()
  const tmp = join(TMP_DIR, id)
  mkdirSync(tmp, {recursive: true})
  const keepTmp = flags.dryRun
  try {
    const bundleRel = `.deploy-tmp/${id}/math-variant-${id}.tar.gz`
    const code = createBundle(bundleRel)
    if (code !== 0) fail(`打包失败（tar 退出码 ${code}）`)
    verifyBundle(bundleRel)
    const remoteBundle = `/tmp/math-variant-deploy-${id}.tar.gz`
    const script = render(read('deploy/remote/deploy.sh'), {
      ...commonVars(cfg),
      KEEP_RELEASES: sq(cfg.keepReleases),
      RELEASE_ID: id,
      BUNDLE_PATH: remoteBundle,
      HEALTH_JS: read('deploy/remote/health-check.mjs')
    })
    if (flags.dryRun) {
      console.log('\n== 干跑（dry-run）：不连接服务器，仅打印将执行的远程部署脚本 ==\n')
      console.log(script)
      console.log(`\n== 干跑（dry-run）完成：未上传、未连接服务器 ==\n发布包保留在：${join(ROOT, bundleRel)}`)
      return 0
    }

    console.log(`\n== [3/6] SCP 上传发布包（会提示输入第 1 次密码）==`)
    const scpCode = runSpawn(openSshBin('scp'), [...scpOpts(cfg), join(ROOT, bundleRel), `${targetOf(cfg)}:${remoteBundle}`])
    if (scpCode !== 0) {
      console.error(`\n上传失败（退出码 ${scpCode}），服务器未做任何修改。`)
      return scpCode
    }

    console.log(`\n== [4/6]~[6/6] SSH 远程部署：安装生产依赖 → 切换版本 → 非 root 用户 PM2 启动 → 健康检查（会提示输入第 2 次密码）==`)
    const remoteCode = remoteExec(cfg, script)
    if (remoteCode !== 0) {
      console.error(`\n部署失败（退出码 ${remoteCode}）。远程脚本已保留上一版本并自动回滚/清理；可执行 pnpm run deploy:status、pnpm run deploy:logs 排查，或 pnpm run deploy:rollback 手动回滚。`)
      return remoteCode
    }
    console.log(`\n部署成功：版本 ${id}`)
    console.log('查看状态：pnpm run deploy:status')
    console.log(`本机访问：ssh -N -L 13000:127.0.0.1:${cfg.appPort} -p ${cfg.port} ${targetOf(cfg)}（另开终端保持运行），浏览器打开 http://127.0.0.1:13000`)
    return 0
  } finally {
    if (!keepTmp) rmSync(tmp, {recursive: true, force: true})
  }
}

function cmdStatus(cfg, flags) {
  const script = render(read('deploy/remote/status.sh'), {
    ...commonVars(cfg),
    HEALTH_JS: read('deploy/remote/health-check.mjs')
  })
  if (flags.dryRun) {
    console.log('== 干跑（dry-run）：不连接服务器，仅打印将执行的远程状态脚本 ==\n')
    console.log(script)
    return 0
  }
  console.log(`== 查询服务器状态 ${targetOf(cfg)}（SSH 会提示输入密码）==`)
  return remoteExec(cfg, script)
}

function cmdLogs(cfg, flags) {
  const lines = flags.lines ?? 50
  if (!Number.isInteger(lines) || lines < 1 || lines > 10000) fail('--lines 必须是 1~10000 的整数')
  const script = render(read('deploy/remote/logs.sh'), {
    ...commonVars(cfg),
    LINES: String(lines),
    FOLLOW: flags.follow ? '1' : '0',
    SOURCE: flags.runs ? 'runs' : 'pm2'
  })
  if (flags.dryRun) {
    console.log('== 干跑（dry-run）：不连接服务器，仅打印将执行的远程日志脚本 ==\n')
    console.log(script)
    return 0
  }
  console.log(`== 查看远程${flags.runs ? '业务过程日志 runs.jsonl' : ' PM2 日志'}（最近 ${lines} 行${flags.follow ? '，持续跟踪，Ctrl+C 退出' : ''}；SSH 会提示输入密码）==`)
  return remoteExec(cfg, script)
}

function cmdRollback(cfg, flags) {
  if (flags.to != null && !/^\d{8}-\d{6}$/.test(flags.to)) fail('--to 版本号格式应为 YYYYMMDD-HHmmss（可用 pnpm run deploy:rollback -- --list 查看）')
  const script = render(read('deploy/remote/rollback.sh'), {
    ...commonVars(cfg),
    LIST: flags.list ? '1' : '0',
    REQUESTED_ID: flags.to || '',
    HEALTH_JS: read('deploy/remote/health-check.mjs')
  })
  if (flags.dryRun) {
    console.log('== 干跑（dry-run）：不连接服务器，仅打印将执行的远程回滚脚本 ==\n')
    console.log(script)
    return 0
  }
  console.log(`== ${flags.list ? '列出远程保留版本' : '手动回滚'} ${targetOf(cfg)}（SSH 会提示输入密码）==`)
  return remoteExec(cfg, script)
}

function parseArgs(argv) {
  const command = argv[0]
  const flags = {dryRun: false, lines: null, follow: false, runs: false, list: false, to: null, help: false}
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    // pnpm run <script> -- <args> 在部分版本会把分隔符 "--" 原样传给脚本，这里忽略
    if (a === '--') continue
    if (a === '--dry-run') flags.dryRun = true
    else if (a === '--follow' || a === '-f') flags.follow = true
    else if (a === '--runs') flags.runs = true
    else if (a === '--list') flags.list = true
    else if (a === '--help' || a === '-h') flags.help = true
    else if (a === '--lines') {
      const v = argv[++i]
      if (v == null || !/^\d+$/.test(v)) fail('--lines 需要一个整数，例如 --lines 200')
      flags.lines = Number(v)
    } else if (a.startsWith('--lines=')) {
      const v = a.slice('--lines='.length)
      if (!/^\d+$/.test(v)) fail('--lines 需要一个整数，例如 --lines=200')
      flags.lines = Number(v)
    } else if (a === '--to') {
      const v = argv[++i]
      if (v == null || !v) fail('--to 需要版本号，例如 --to 20261228-153000')
      flags.to = v
    } else if (a.startsWith('--to=')) {
      flags.to = a.slice('--to='.length) || null
    } else {
      fail(`未知参数：${a}（--help 查看用法）`)
    }
  }
  if (flags.lines != null && command !== 'logs') fail('--lines 只用于 logs 命令')
  if ((flags.follow || flags.runs) && command !== 'logs') fail('--follow / --runs 只用于 logs 命令')
  if ((flags.list || flags.to != null) && command !== 'rollback') fail('--list / --to 只用于 rollback 命令')
  return {command, flags}
}

function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP)
    return 0
  }
  const {command, flags} = parseArgs(argv)
  if (flags.help) {
    console.log(HELP)
    return 0
  }
  if (!['init', 'deploy', 'status', 'logs', 'rollback'].includes(command)) {
    fail(`未知命令：${command}（可用：init / deploy / status / logs / rollback）`)
  }
  const cfg = loadConfig()
  if (command === 'init') return cmdInit(cfg, flags)
  if (command === 'deploy') return cmdDeploy(cfg, flags)
  if (command === 'status') return cmdStatus(cfg, flags)
  if (command === 'logs') return cmdLogs(cfg, flags)
  return cmdRollback(cfg, flags)
}

try {
  const code = main()
  process.exit(code ?? 0)
} catch (e) {
  console.error(`\n[错误] ${e.message}`)
  process.exit(1)
}
