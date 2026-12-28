import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {appendFileSync, mkdirSync} from 'node:fs'
import {extname} from 'node:path'
import {randomUUID} from 'node:crypto'
import {run} from './workflow.mjs'
import {isConfigured} from './deepseek.mjs'

// 读取环境变量文件（若存在），用于配置模型参数；本地默认读项目根目录 .env，服务器部署时由 ENV_FILE 指向独立目录的文件
const envFile = process.env.ENV_FILE || '.env'
if (process.getBuiltinModule('fs').existsSync(envFile)) process.loadEnvFile(envFile)

// 配置了 API Key 才算接入了真实模型
const live = isConfigured()

// 过程日志：每次 POST 追加到 logs/runs.jsonl（JSONL，一行一个事件，按 runId 过滤）
mkdirSync('logs', {recursive: true})
const LOG_FILE = 'logs/runs.jsonl'
function createLogger(runId) {
  let seq = 0
  return event => {
    try {
      appendFileSync(LOG_FILE, JSON.stringify({ts: new Date().toISOString(), runId, seq: seq++, ...event}) + '\n')
    } catch (e) {
      console.error('写日志失败：' + e.message)
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2'
}

const PORT = Number(process.env.PORT) || 3000

createServer(async (req, res) => {
  let stream = false
  let log = null
  const send = obj => {
    if (stream) return res.end(JSON.stringify(obj) + '\n')
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(obj))
  }
  try {
    // [接口入口] GET 查询当前模式（live / mock）；POST 提交生成或调整任务
    if (req.url === '/api/variant-tasks') {
      if (req.method === 'GET') return send({live, mock: process.env.LOCAL_FIXTURE === '1'})
      if (!live || req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return send({error: '请先配置模型'})
      log = createLogger(randomUUID())
      let raw = ''
      req.setEncoding('utf8')
      for await (const part of req) {
        raw += part
        if (raw.length > 6500000) throw Error('图片过大')
      }
      const {text, image, requests, analysis, feedbackKind, previous} = JSON.parse(raw)
      if (image && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) throw Error('请换用 JPG、PNG 或 WebP')
      if (
        typeof text !== 'string' ||
        text.length > 20000 ||
        (!text.trim() && !image) ||
        !Array.isArray(requests) ||
        requests.length > 50 ||
        requests.some(v => typeof v !== 'string' || v.length > 2000)
      ) return send({error: '请检查题目或调整要求长度'})
      // 前端带回的已有分析 / 上一版结果：只接受普通对象，具体是否可用由 workflow 按对应 Schema 校验，不合法会回退
      const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)
      const priorAnalysis = isObj(analysis) ? analysis : undefined
      const priorPrevious = isObj(previous) ? previous : undefined
      const kind = feedbackKind === 'preset' || feedbackKind === 'free' ? feedbackKind : undefined
      stream = req.headers.accept === 'application/x-ndjson'
      if (stream) res.writeHead(200, {'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'})
      // [工作流入口] 校验通过后交给 run()；stream 模式下把阶段进度逐行推给前端，全过程事件写入日志
      return send(await run({text, image, requests, analysis: priorAnalysis, feedbackKind: kind, previous: priorPrevious}, undefined, stage => {
        log({type: 'stage', stage})
        if (stream) res.write(JSON.stringify({stage}) + '\n')
      }, log))
    }
    // 其余路径只放行构建产物
    const path = req.url === '/' ? '/index.html' : req.url
    if (!/^\/(index.html|assets\/[\w.-]+)$/.test(path)) {
      res.writeHead(404)
      return res.end()
    }
    const file = await readFile('dist' + path)
    res.setHeader('Content-Type', MIME[extname(path)] || 'application/octet-stream')
    res.end(file)
  } catch (e) {
    log?.({type: 'request:error', error: e.message, stack: e.stack})
    send({error: e.message.includes('节点') ? e.message : '请求失败，请检查输入和图片大小。'})
  }
}).listen(PORT, '127.0.0.1', () => console.log('http://127.0.0.1:' + PORT))
