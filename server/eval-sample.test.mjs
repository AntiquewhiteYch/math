import test from 'node:test'
import assert from 'node:assert/strict'
import {scoreSample} from '../scripts/eval/sample.mjs'
import {summarize} from '../scripts/eval/report.mjs'

const usage = (p, c) => ({prompt_tokens: p, completion_tokens: c, total_tokens: p + c})
const result = {analysis: {question_text: '原题'}, strategy: {}, question: {question_text: '变式', answer: 'a', explanation: 'e'}, requests: []}

test('评测样本记录每题 token 用量与首次/调整轮耗时', () => {
  const raw = {
    caseId: 'c', repeat: 1, ms: 3500,
    first: {ms: 2000, error: null, result, events: [{type: 'node:start'}, {type: 'node:end', usage: usage(100, 20)}, {type: 'decision', status: 'warn'}, {type: 'node:end', usage: usage(200, 30)}]},
    feedback: {ms: 1500, error: null, result: {...result, question: {question_text: '变式2', answer: 'a', explanation: 'e'}}, events: [{type: 'decision', status: 'pass'}, {type: 'node:end', usage: usage(80, 10)}]}
  }
  const s = scoreSample({id: 'c'}, raw)
  assert.equal(s.firstMs, 2000)
  assert.equal(s.feedbackMs, 1500)
  assert.deepEqual(s.tokens, usage(380, 60))
  assert.equal(s.feedbackRound, true)
  // 没返回 usage 的节点调用不计入，全无 usage 时为 null
  const noUsage = scoreSample({id: 'd'}, {caseId: 'd', repeat: 1, ms: 500, first: {ms: 500, error: null, result, events: [{type: 'node:end'}]}, feedback: null})
  assert.equal(noUsage.tokens, null)
  assert.equal(noUsage.feedbackMs, null)
})

test('汇总报告包含耗时与 Token 统计', () => {
  const sample = {caseId: 'c', repeat: 1, category: '', delivered: true, stop: null, rounds: 1, firstRoundPass: true, nodeCalls: 1, ms: 2000, tokens: usage(100, 20), requests: [], analysis: null, strategy: null, question: {question_text: 'q', answer: 'a', explanation: 'e'}, judge: {overall_verdict: 'pass', summary: 'ok', dimensions: {}, usage: usage(50, 5), ms: 1000}}
  const md = summarize([sample], 0)
  assert.match(md, /合计 175（流程 120 · 裁判 55）/)
  assert.match(md, /平均裁判耗时：1s/)
  assert.match(md, /平均耗时：2s（流程首次\+调整，不含裁判）/)
})
