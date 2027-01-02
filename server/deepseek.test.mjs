import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {chat, modelConfig, isConfigured, normalizeUsage, addUsage} from './deepseek.mjs'

// 起一个本地假服务：记录收到的请求，按 reply 返回 {status?, body}
async function withServer(reply, fn) {
  const received = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    received.push({headers: req.headers, body: JSON.parse(raw)})
    const {status = 200, body} = reply()
    res.writeHead(status, {'Content-Type': 'application/json'})
    res.end(JSON.stringify(body))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const url = 'http://127.0.0.1:' + server.address().port + '/chat/completions'
  try {
    return await fn(url, received)
  } finally {
    server.close()
  }
}

const ok = (content, finish_reason = 'stop') => ({body: {choices: [{message: {role: 'assistant', content}, finish_reason}]}})
const messages = [{role: 'system', content: '只输出 JSON'}, {role: 'user', content: 'hi'}]

test('配置默认值指向 DeepSeek，有 Key 才算接入', () => {
  const cfg = modelConfig({})
  assert.equal(cfg.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(cfg.model, 'deepseek-flash')
  assert.equal(cfg.visionModel, 'deepseek-flash')
  assert.equal(cfg.imageGenerateModel, '')
  assert.equal(cfg.thinking, false)
  assert.equal(isConfigured({}), false)
  assert.equal(isConfigured({MODEL_KEY: 'k'}), true)
  assert.equal(isConfigured({DEEPSEEK_API_KEY: 'k'}), true)
  assert.equal(modelConfig({IMAGE_GENERATE_MODEL: 'deepseek-v4-pro'}).imageGenerateModel, 'deepseek-v4-pro')
})

test('请求格式：Bearer 认证、模型选择、JSON 模式、思考开关', async () => {
  await withServer(() => ok('{"a":1}'), async (url, received) => {
    const env = {MODEL_KEY: 'test-key', MODEL_URL: url, VISION_MODEL: 'vision-x', MODEL_THINKING: 'enabled'}
    assert.equal(await chat(messages, {env}), '{"a":1}')
    assert.equal(received[0].headers.authorization, 'Bearer test-key')
    assert.deepEqual(received[0].body, {
      model: 'deepseek-flash',
      messages,
      stream: false,
      response_format: {type: 'json_object'},
      thinking: {type: 'enabled'}
    })
    await chat(messages, {image: true, env})
    assert.equal(received[1].body.model, 'vision-x')
    // model 参数覆盖单次调用的模型（生图生成节点专用模型）；未覆盖时按是否有图选择
    await chat(messages, {env, model: 'deepseek-v4-pro'})
    assert.equal(received[2].body.model, 'deepseek-v4-pro')
    // 思考默认关闭；VISION_MODEL 留空时图片复用 MODEL_NAME
    const textEnv = {MODEL_KEY: 'test-key', MODEL_URL: url, MODEL_NAME: 'custom-model'}
    await chat(messages, {env: textEnv})
    assert.equal(received[3].body.thinking.type, 'disabled')
    assert.equal(received[3].body.model, 'custom-model')
    await chat(messages, {image: true, env: textEnv})
    assert.equal(received[4].body.model, 'custom-model')
    // thinking 可按单次调用覆盖（生图分支固定开思考，不受全局 MODEL_THINKING 影响）
    await chat(messages, {env: textEnv, thinking: true})
    assert.equal(received[5].body.thinking.type, 'enabled')
    await chat(messages, {env, thinking: false})
    assert.equal(received[6].body.thinking.type, 'disabled')
  })
})

test('异常处理：无 Key、HTTP 错误、截断、空内容', async () => {
  await assert.rejects(chat(messages, {env: {}}), /未配置 MODEL_KEY/)

  let reply = () => ok('')
  await withServer(() => reply(), async (url) => {
    const env = {MODEL_KEY: 'test-key', MODEL_URL: url}
    await assert.rejects(chat(messages, {env}), /返回内容为空/)
    reply = () => ok('{"a":', 'length')
    await assert.rejects(chat(messages, {env}), /输出被截断/)
    reply = () => ({status: 401, body: {error: {message: 'Authentication Fails'}}})
    await assert.rejects(chat(messages, {env}), /模型请求失败 401：Authentication Fails/)
    reply = () => ({status: 402, body: {}})
    await assert.rejects(chat(messages, {env}), /模型请求失败 402：账户余额不足/)
  })
})

test('token 用量：响应带 usage 时通过 onUsage 上报（含截断失败）；无 usage 不报错', async () => {
  const withUsage = (content, finish_reason = 'stop') => ({
    body: {choices: [{message: {role: 'assistant', content}, finish_reason}], usage: {prompt_tokens: 12, completion_tokens: 8, total_tokens: 20}}
  })
  await withServer(() => withUsage('{"a":1}'), async (url) => {
    const env = {MODEL_KEY: 'test-key', MODEL_URL: url}
    const usages = []
    assert.equal(await chat(messages, {env, onUsage: u => usages.push(u)}), '{"a":1}')
    assert.deepEqual(usages, [{prompt_tokens: 12, completion_tokens: 8, total_tokens: 20}])
  })
  // 输出被截断：已消耗的 token 仍上报
  await withServer(() => withUsage('{"a":', 'length'), async (url) => {
    const usages = []
    await assert.rejects(chat(messages, {env: {MODEL_KEY: 'k', MODEL_URL: url}, onUsage: u => usages.push(u)}), /输出被截断/)
    assert.equal(usages.length, 1)
  })
  // 响应没有 usage：不回调、正常返回内容
  await withServer(() => ok('{"a":1}'), async (url) => {
    const usages = []
    assert.equal(await chat(messages, {env: {MODEL_KEY: 'k', MODEL_URL: url}, onUsage: u => usages.push(u)}), '{"a":1}')
    assert.deepEqual(usages, [])
  })
})

test('usage 保留输入缓存命中/未命中明细，可累加（成本估算用）', () => {
  // DeepSeek 返回的缓存字段（含 prompt_tokens_details.cached_tokens 兼容）
  assert.deepEqual(
    normalizeUsage({prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40}),
    {prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40}
  )
  assert.deepEqual(
    normalizeUsage({prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: {cached_tokens: 60}}),
    {prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40}
  )
  // 不带缓存字段时保持原来的三项（兼容其他服务）
  assert.deepEqual(normalizeUsage({prompt_tokens: 100, completion_tokens: 10, total_tokens: 110}), {prompt_tokens: 100, completion_tokens: 10, total_tokens: 110})
  // 累加：一方没有缓存明细时，其 prompt 全部计为未命中（保守估算）
  const a = normalizeUsage({prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40})
  const b = {prompt_tokens: 50, completion_tokens: 5, total_tokens: 55}
  assert.deepEqual(addUsage(a, b), {prompt_tokens: 150, completion_tokens: 15, total_tokens: 165, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 90})
  assert.deepEqual(addUsage(b, a), {prompt_tokens: 150, completion_tokens: 15, total_tokens: 165, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 90})
  assert.deepEqual(addUsage(b, b), {prompt_tokens: 100, completion_tokens: 10, total_tokens: 110})
})
