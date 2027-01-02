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

test('多轮样本：按 stage 记录每次提交，流程指标覆盖全部阶段', () => {
  const usage = (p, c) => ({prompt_tokens: p, completion_tokens: c, total_tokens: p + c})
  const q1 = {question_text: '变式1', answer: 'a1', explanation: 'e1'}
  const q2 = {question_text: '变式2', answer: 'a2', explanation: 'e2'}
  const a1 = {question_text: '原题', recognition_status: 'complete', uncertainties: [], core_knowledge: ['考点'], needs_image: false}
  const raw = {
    caseId: 'M', repeat: 1, ms: 9000,
    stages: [
      {action: 'initial', originalText: '原题', imagePath: '', requestsSent: [], previousQuestion: null, ms: 4000, error: null, result: {analysis: a1, question: q1, requests: [], notice: ''}, events: [{type: 'node:start'}, {type: 'decision', status: 'pass'}, {type: 'node:end', usage: usage(100, 10)}]},
      {action: 'feedback', feedback: '换个场景', feedbackKind: 'free', originalText: '原题', imagePath: '', requestsSent: ['换个场景'], previousQuestion: q1, ms: 3000, error: null, result: {analysis: a1, question: q2, requests: ['换个场景'], notice: ''}, events: [{type: 'decision', status: 'pass'}, {type: 'node:end', usage: usage(120, 20)}]},
      {action: 'edit', edit: '新原题', originalText: '新原题', imagePath: '', requestsSent: [], previousQuestion: null, ms: 2000, error: null, result: {analysis: {...a1, question_text: '新原题'}, question: {...q2, question_text: '变式3'}, requests: [], notice: ''}, events: [{type: 'decision', status: 'pass'}, {type: 'node:end', usage: usage(80, 10)}]}
    ]
  }
  const s = scoreSample({id: 'M', category: '多轮', text: '原题', reference: 'r', acceptance: 'acc'}, raw)
  assert.equal(s.stageCount, 3)
  assert.equal(s.originalText, '新原题')
  assert.equal(s.question.question_text, '变式3')
  assert.equal(s.firstMs, 4000)
  assert.equal(s.feedbackMs, 5000)
  assert.equal(s.feedbackRound, true)
  assert.deepEqual(s.tokens, usage(300, 40))
  assert.deepEqual(s.requests, [])
  assert.deepEqual(s.stages[1].requests, ['换个场景'])
  assert.equal(s.stages[1].previousQuestion.question_text, '变式1')
  assert.equal(s.stages[2].previousQuestion, null)
  assert.equal(s.acceptance, 'acc')
})

test('前端要求合并：快捷按钮按槽位覆盖、自由输入追加去重、最多 6 条', async () => {
  const {nextRequests} = await import('../scripts/eval/runner.mjs')
  assert.deepEqual(nextRequests([], '换个场景', 'preset'), ['换个场景'])
  assert.deepEqual(nextRequests(['换个场景', '提高难度'], '恢复基础', 'preset'), ['换个场景', '恢复基础'])
  assert.deepEqual(nextRequests(['a'], '不要用方程', 'free'), ['a', '不要用方程'])
  assert.deepEqual(nextRequests(['a'], 'a', 'free'), ['a'])
  assert.deepEqual(nextRequests(['1', '2', '3', '4', '5', '6'], '7', 'free'), ['2', '3', '4', '5', '6', '7'])
})

test('逐轮裁判合并：任一轮 fail 即整体 fail，token 与耗时累加', async () => {
  const {combineJudges, JUDGE_DIMENSIONS} = await import('../scripts/eval/judge.mjs')
  const dims = (status) => Object.fromEntries(JUDGE_DIMENSIONS.map(d => [d.key, {status, reason: status}]))
  const ok = {dimensions: dims('pass'), overall_verdict: 'pass', summary: 'ok', usage: usage(10, 2), ms: 100}
  const bad = {dimensions: {...dims('pass'), variation_effectiveness: {status: 'fail', reason: '只换数'}}, overall_verdict: 'fail', summary: 'bad', usage: usage(20, 4), ms: 200}
  const one = combineJudges([{label: '首轮', judge: ok}])
  assert.equal(one.overall_verdict, 'pass')
  assert.equal(one.dimensions.variation_effectiveness.status, 'pass')
  const merged = combineJudges([{label: '首轮', judge: ok}, {label: '调整1', judge: bad}])
  assert.equal(merged.overall_verdict, 'fail')
  assert.equal(merged.dimensions.variation_effectiveness.status, 'fail')
  assert.match(merged.dimensions.variation_effectiveness.reason, /调整1/)
  assert.deepEqual(merged.usage, usage(30, 6))
  assert.equal(merged.ms, 300)
  const err = combineJudges([{label: '首轮', judge: ok}, {label: '调整1', judge: {error: '超时', usage: usage(5, 0), ms: 50}}])
  assert.match(err.error, /调整1：超时/)
})

test('报告包含行为裁判统计，人工复核表展示分轮与行为结果', async () => {
  const {summarize, reviewText} = await import('../scripts/eval/report.mjs')
  const stage = {index: 0, action: 'initial', delivered: true, stop: null, notice: '', error: null, requests: [], analysis: {question_text: '原题'}, question: {question_text: '变式', answer: 'a', explanation: 'e'}}
  const sample = {
    caseId: 'E02', repeat: 1, category: '边界', reference: '单价不可读', acceptance: '指出单价缺失，提示补充或重传，不猜测', delivered: false, stop: 'recognition_incomplete', rounds: 0, firstRoundPass: false, nodeCalls: 1, ms: 1000, tokens: usage(10, 1),
    stages: [{...stage, delivered: false, question: null, notice: '请补充单价', stop: 'recognition_incomplete'}],
    judge: null,
    behavior: {behavior_verdict: 'pass', reason: '指出了单价缺失', summary: '行为正确', usage: usage(20, 2), ms: 500}
  }
  const md = summarize([sample], 1)
  assert.match(md, /行为裁判（边界用例）：通过 1 · 未通过 0/)
  assert.match(md, /合计 33（流程 11 · 裁判 22）/)
  assert.match(md, /行为✓ 通过/)
  const rv = reviewText([sample])
  assert.match(rv, /AI 行为裁判：✓ 通过/)
  assert.match(rv, /验收重点：指出单价缺失/)
  assert.match(rv, /原题参考解：单价不可读/)
  assert.match(rv, /人工复核：行为 ☐/)
})

test('边界预期停止不计为失败，流程指标与时间成本分开展示', async () => {
  const {summarize, reviewText} = await import('../scripts/eval/report.mjs')
  const usage = (p, c) => ({prompt_tokens: p, completion_tokens: c, total_tokens: p + c})
  const ok = {
    caseId: 'S01', repeat: 1, category: '单题', delivered: true, expectStop: false, stop: null, rounds: 1, firstRoundPass: true, nodeCalls: 4, ms: 6000, tokens: usage(1000, 200),
    stages: [{index: 0, action: 'initial', delivered: true, notice: '', analysis: {question_text: '原题'}, question: {question_text: '变式', answer: 'a', explanation: 'e'}}],
    judge: {overall_verdict: 'pass', summary: 'ok', dimensions: {}, usage: usage(300, 50), ms: 2000}
  }
  const stop = {
    caseId: 'E02', repeat: 1, category: '边界', delivered: false, expectStop: true, stop: 'recognition_incomplete', rounds: 0, firstRoundPass: false, nodeCalls: 1, ms: 1000, tokens: usage(500, 100),
    stages: [{index: 0, action: 'initial', delivered: false, notice: '请补充单价', analysis: {question_text: ''}, question: null}],
    judge: null,
    behavior: {behavior_verdict: 'pass', reason: '指出单价缺失', summary: '行为正确', usage: usage(100, 10), ms: 500}
  }
  const md = summarize([ok, stop], 2)
  assert.match(md, /总体合格率（逐条最终判定，含行为裁判）：2 \/ 2（100%）　通过 2 · 未通过 0/)
  assert.match(md, /分组合格率：单题 1 \/ 1（100%） · 边界 1 \/ 1（100%）/)
  assert.match(md, /内部首轮校验通过（非最终合格率）：1 \/ 2（50%）/)
  // 有一条不合格时总体合格率下降（含行为裁判合并）
  const failSample = {...ok, judge: {...ok.judge, overall_verdict: 'fail'}}
  assert.match(summarize([failSample, stop], 2), /总体合格率（逐条最终判定，含行为裁判）：1 \/ 2（50%）　通过 1 · 未通过 1/)
  assert.match(md, /边界预期停止：1 条（E02；行为裁判通过 1\/1，不计为失败）/)
  assert.match(md, /应出题样本：1 \/ 1（无未出题）/)
  assert.match(md, /✓ 预期停止（recognition_incomplete）/)
  assert.match(md, /## 时间与成本/)
  assert.match(md, /流程合计 7s（平均每条 4s）；裁判合计 3s（平均每条 1s）；合计 10s（平均每条 5s）/)
  assert.match(md, /最慢样本：S01#1 8s/)
  assert.match(md, /Token 构成：流程 输入 1500 \/ 输出 300；AI 裁判 输入 400 \/ 输出 60/)
  assert.match(md, /成本：未配置模型单价/)
  // 人工复核表：预期停止显示 ✓
  assert.match(reviewText([stop]), /预期停止 ✓/)
  // 配置单价后按 token 估算
  const oldIn = process.env.MODEL_PRICE_INPUT, oldOut = process.env.MODEL_PRICE_OUTPUT
  process.env.MODEL_PRICE_INPUT = '2'
  process.env.MODEL_PRICE_OUTPUT = '8'
  try {
    const priced = summarize([ok, stop], 2)
    // 总输入 1900 tok × 2 + 总输出 360 tok × 8 = 3800 + 2880 = 6680 / 1e6 = 0.00668 → ¥0.01
    assert.match(priced, /成本（估算；单价 输入 ¥2 \/ 输出 ¥8 每百万 token）：合计 ¥0\.01/)
  } finally {
    if (oldIn == null) delete process.env.MODEL_PRICE_INPUT; else process.env.MODEL_PRICE_INPUT = oldIn
    if (oldOut == null) delete process.env.MODEL_PRICE_OUTPUT; else process.env.MODEL_PRICE_OUTPUT = oldOut
  }
})

test('边界用例样本标记 expectStop，选择后生成类（E01）不标记', () => {
  const raw = st => ({caseId: 'E', repeat: 1, ms: 100, stages: [{action: 'initial', originalText: '', imagePath: 'x.png', requestsSent: [], previousQuestion: null, ms: 100, error: null, result: {analysis: {recognition_status: 'multiple', question_text: '', core_knowledge: [], uncertainties: []}, notice: '多题'}, events: [{type: 'stop', reason: 'multiple_questions'}]}]})
  const stop = scoreSample({id: 'E02', behavior: true, text: '', image: 'x.png'}, raw())
  assert.equal(stop.expectStop, true)
  assert.equal(stop.delivered, false)
  const select = scoreSample({id: 'E01', behavior: true, text: '', image: 'x.png', turns: [{edit: '解方程'}]}, raw())
  assert.equal(select.expectStop, false)
})
