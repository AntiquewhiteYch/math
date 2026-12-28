import test from 'node:test'
import assert from 'node:assert/strict'
import {fixLatexEscapes, makeAsk} from './nodes.mjs'

test('fixLatexEscapes：非法转义（\c、\a、\d）补成合法转义，解析回原样', () => {
  const fixed = fixLatexEscapes(String.raw`90^\circ，$\angle AOB$，$\dfrac{1}{2}$`)
  assert.equal(fixed, String.raw`90^\\circ，$\\angle AOB$，$\\dfrac{1}{2}$`)
  assert.equal(JSON.parse('{"x":"' + fixed + '"}').x, String.raw`90^\circ，$\angle AOB$，$\dfrac{1}{2}$`)
})

test('fixLatexEscapes：静默损坏修复——\triangle、\times、\frac 补反斜杠，不变成控制字符', () => {
  const fixed = fixLatexEscapes(String.raw`$\triangle AOB$，$2\times 6=6$，$\frac{1}{2}$`)
  assert.equal(fixed, String.raw`$\\triangle AOB$，$2\\times 6=6$，$\\frac{1}{2}$`)
  assert.equal(JSON.parse('{"x":"' + fixed + '"}').x, String.raw`$\triangle AOB$，$2\times 6=6$，$\frac{1}{2}$`)
})

test('fixLatexEscapes：合法转义保持不动——换行、引号、双反斜杠、unicode', () => {
  const keep = fixLatexEscapes(String.raw`\n 换行 \"引号\" \\dfrac \u0041`)
  assert.equal(keep, String.raw`\n 换行 \"引号\" \\dfrac \u0041`)
  assert.equal(JSON.parse('{"x":"' + keep + '"}').x, '\n 换行 "引号" \\dfrac A')
})

test('fixLatexEscapes：真实坏例（模型中 LaTeX 漏转义混写）能被修复并解析成功', () => {
  // 来自真实日志：`\angle`/`\circ` 单反斜杠 + `\\triangle` 已正确转义混写
  const raw = String.raw`{"question_text":"在 $\triangle AOB$ 中，$\angle AOB=90^\circ$，求面积。"}`
  const v = JSON.parse(fixLatexEscapes(raw))
  assert.equal(v.question_text, String.raw`在 $\triangle AOB$ 中，$\angle AOB=90^\circ$，求面积。`)
})

test('makeAsk：node:end 事件记录 call 上报的 token 用量（重试时每次各记一条）', async () => {
  const events = []
  let checks = 0
  const ask = makeAsk({
    nodes: {x: {check: () => ++checks > 1}}, // 第一次 Schema 不通过，触发同节点重试
    labels: {x: 'X'},
    call: async (n, d, img, track) => { track.usage = {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}; return {} },
    progress: () => {},
    emit: (type, data) => events.push({type, ...data})
  })
  await ask('x', {}, undefined, 1)
  const ends = events.filter(e => e.type == 'node:end')
  assert.equal(ends.length, 2)
  assert.equal(ends[0].ok, false)
  assert.equal(ends[1].ok, true)
  assert.deepEqual(ends[0].usage, {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15})
  assert.deepEqual(ends[1].usage, {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15})
})
