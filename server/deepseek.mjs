// DeepSeek 模型调用封装（Chat Completions 兼容接口）
// 文档：https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/

const DEFAULTS = {
  url: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-flash', // 当前支持文本、图片和思考模式；deepseek-v4-pro 不支持图片
  timeoutMs: 60000
}

const STATUS_HINTS = {
  400: '请求格式错误',
  401: '认证失败，请检查 API Key',
  402: '账户余额不足',
  422: '请求参数错误',
  429: '请求频率达到上限，请稍后重试',
  500: '服务器故障，请稍后重试',
  503: '服务器繁忙，请稍后重试',
  504: '网关超时，请稍后重试'
}

/** 读取模型配置：.env 里的 MODEL_* 优先，缺省落到 DeepSeek 官方地址和 deepseek-flash */
export function modelConfig(env = process.env) {
  const model = env.MODEL_NAME || DEFAULTS.model
  return {
    url: env.MODEL_URL || DEFAULTS.url,
    key: env.MODEL_KEY || env.DEEPSEEK_API_KEY || '',
    model,
    visionModel: env.VISION_MODEL || model, // 视觉模型留空时复用 MODEL_NAME
    thinking: env.MODEL_THINKING === 'enabled', // 默认关闭思考：更快更省；设 enabled 开启
    timeoutMs: Number(env.MODEL_TIMEOUT_MS) || DEFAULTS.timeoutMs
  }
}

/** 有 API Key 才算接入真实模型（地址和模型名有默认值） */
export function isConfigured(env = process.env) {
  return !!modelConfig(env).key
}

/** [模型调用] 发一次 Chat Completions 请求，返回 choices[0].message.content 文本（要求是 JSON） */
export async function chat(messages, {image = false, env = process.env} = {}) {
  const cfg = modelConfig(env)
  if (!cfg.key) throw Error('模型请求失败：未配置 MODEL_KEY')
  let res
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: {Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        model: image ? cfg.visionModel : cfg.model,
        messages,
        stream: false,
        response_format: {type: 'json_object'}, // JSON 模式：prompt 里必须带 JSON 字样和格式说明
        thinking: {type: cfg.thinking ? 'enabled' : 'disabled'}
      })
    })
  } catch (e) {
    if (e.name === 'TimeoutError') throw Error('模型请求超时（' + Math.round(cfg.timeoutMs / 1000) + ' 秒）')
    throw Error('模型请求失败：' + (e.cause?.code || e.message))
  }
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    let reason = STATUS_HINTS[res.status] || res.statusText
    try {
      reason = JSON.parse(raw).error?.message || reason
    } catch {}
    throw Error('模型请求失败 ' + res.status + '：' + reason)
  }
  const choice = (await res.json()).choices?.[0]
  if (choice?.finish_reason === 'length') throw Error('模型请求失败：输出被截断')
  if (choice?.finish_reason === 'content_filter') throw Error('模型请求失败：内容被安全策略拦截')
  const content = (choice?.message?.content || '').trim()
  if (!content) throw Error('模型请求失败：返回内容为空')
  return content
}
