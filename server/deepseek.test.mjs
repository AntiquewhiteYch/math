import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {chat, modelConfig, isConfigured} from './deepseek.mjs'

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
  assert.equal(cfg.thinking, false)
  assert.equal(isConfigured({}), false)
  assert.equal(isConfigured({MODEL_KEY: 'k'}), true)
  assert.equal(isConfigured({DEEPSEEK_API_KEY: 'k'}), true)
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
    // 思考默认关闭；VISION_MODEL 留空时图片复用 MODEL_NAME
    const textEnv = {MODEL_KEY: 'test-key', MODEL_URL: url, MODEL_NAME: 'custom-model'}
    await chat(messages, {env: textEnv})
    assert.equal(received[2].body.thinking.type, 'disabled')
    assert.equal(received[2].body.model, 'custom-model')
    await chat(messages, {image: true, env: textEnv})
    assert.equal(received[3].body.model, 'custom-model')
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
