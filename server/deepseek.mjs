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
    // 生图生成节点专用模型（可选，如 deepseek-v4-pro）：留空时走默认选择。
    // 注意：不传图给该模型（v4-pro 不支持图片输入），原题图形信息靠分析节点的文字描述。
    imageGenerateModel: env.IMAGE_GENERATE_MODEL || '',
    thinking: env.MODEL_THINKING === 'enabled', // 默认关闭思考：更快更省；设 enabled 开启
    timeoutMs: Number(env.MODEL_TIMEOUT_MS) || DEFAULTS.timeoutMs
  }
}

/** 有 API Key 才算接入真实模型（地址和模型名有默认值） */
export function isConfigured(env = process.env) {
  return !!modelConfig(env).key
}

/** 规范化 Chat Completions 返回里的 usage（缺字段按 0 处理；整个 usage 缺失返回 null） */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens) || 0
  const completion = Number(u.completion_tokens) || 0
  return {prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens) || prompt + completion}
}

/** 累加两份 usage（任一方为 null/undefined 时返回另一方；都为 null 时返回 null） */
export function addUsage(a, b) {
  if (!a) return b ? {...b} : null
  if (!b) return {...a}
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    total_tokens: a.total_tokens + b.total_tokens
  }
}

/** [模型调用] 发一次 Chat Completions 请求，返回 choices[0].message.content 文本（要求是 JSON）。
 *  model 参数可覆盖单次调用的模型（如生图生成节点用 IMAGE_GENERATE_MODEL）；留空时按是否带图选视觉模型/文本模型。
 *  thinking / timeoutMs 可按单次调用覆盖（如生图分支固定开思考并放宽超时）；不传时用 modelConfig 的全局值。
 *  onUsage 可选回调：响应带 usage 时上报 {prompt_tokens, completion_tokens, total_tokens}（截断/空内容等已计费的失败也会上报） */
export async function chat(messages, {image = false, env = process.env, model = '', thinking, timeoutMs, onUsage} = {}) {
  const cfg = modelConfig(env)
  if (!cfg.key) throw Error('模型请求失败：未配置 MODEL_KEY')
  const useThinking = thinking ?? cfg.thinking
  const timeout = timeoutMs ?? cfg.timeoutMs
  let res
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeout),
      headers: {Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        model: model || (image ? cfg.visionModel : cfg.model),
        messages,
        stream: false,
        response_format: {type: 'json_object'}, // JSON 模式：prompt 里必须带 JSON 字样和格式说明
        thinking: {type: useThinking ? 'enabled' : 'disabled'}
      })
    })
  } catch (e) {
    if (e.name === 'TimeoutError') throw Error('模型请求超时（' + Math.round(timeout / 1000) + ' 秒）')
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
  const body = await res.json()
  const usage = normalizeUsage(body.usage)
  if (usage && typeof onUsage === 'function') {
    try { onUsage(usage) } catch {}
  }
  const choice = body.choices?.[0]
  if (choice?.finish_reason === 'length') throw Error('模型请求失败：输出被截断')
  if (choice?.finish_reason === 'content_filter') throw Error('模型请求失败：内容被安全策略拦截')
  const content = (choice?.message?.content || '').trim()
  if (!content) throw Error('模型请求失败：返回内容为空')
  return content
}
