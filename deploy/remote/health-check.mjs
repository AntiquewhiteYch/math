// 健康检查：前端页面 + 首页引用的 JS 资源 + 后端接口，任一失败退出码 1
// 用法：node health-check.mjs [port]（默认 3000），在服务器本机请求 127.0.0.1
const port = process.argv[2] || '3000'
const base = `http://127.0.0.1:${port}`
const get = async (path, ms = 5000) => {
  const res = await fetch(base + path, {signal: AbortSignal.timeout(ms)})
  return {status: res.status, type: res.headers.get('content-type') || '', text: await res.text()}
}

try {
  const html = await get('/')
  if (html.status !== 200 || !html.type.includes('text/html')) {
    throw Error(`首页异常（HTTP ${html.status}，${html.type || '无 Content-Type'}）`)
  }
  if (!html.text.includes('<div id="root">')) throw Error('首页内容缺少 <div id="root">')
  const asset = html.text.match(/\/assets\/[\w.-]+\.js/)
  if (!asset) throw Error('首页未引用 /assets/*.js 构建产物')
  const js = await get(asset[0])
  if (js.status !== 200 || !js.type.includes('javascript')) {
    throw Error(`静态资源 ${asset[0]} 异常（HTTP ${js.status}）`)
  }
  const api = await get('/api/variant-tasks')
  if (api.status !== 200) throw Error(`后端接口 /api/variant-tasks 异常（HTTP ${api.status}）`)
  let data
  try {
    data = JSON.parse(api.text)
  } catch {
    throw Error('后端接口返回不是合法 JSON')
  }
  if (typeof data.live !== 'boolean') throw Error('后端接口返回缺少 live 字段')
  console.log(`健康检查通过：http://127.0.0.1:${port} 前端页面、静态资源、后端接口（live=${data.live}）均正常`)
} catch (e) {
  console.error(`健康检查失败：${e.message}`)
  process.exit(1)
}
