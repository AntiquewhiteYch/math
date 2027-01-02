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
  assert.match(md, /Token\*\*：合计 175（平均每条 175）= 流程 输入 100 \/ 输出 20 \+ 裁判 输入 50 \/ 输出 5/)
  assert.match(md, /耗时\*\*：合计 3s（平均每条 3s）= 流程 2s（均 2s）\+ 裁判 1s（均 1s）；最慢 c#1 3s/)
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
  assert.deepEqual(s.stages[0].tokens, usage(100, 10))
  assert.deepEqual(s.stages[0].roundTokens, [{round: null, tokens: usage(100, 10), nodeCalls: 1, nodes: []}])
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
  assert.match(md, /行为裁判 通过 1\/1/)
  assert.match(md, /Token\*\*：合计 33（平均每条 33）= 流程 输入 10 \/ 输出 1 \+ 裁判 输入 20 \/ 输出 2/)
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
  assert.match(md, /总体合格率\*\*：2 \/ 2（100%）　通过 2 · 未通过 0（逐条最终判定，含行为裁判）/)
  assert.match(md, /分组合格率\*\*：单题 1 \/ 1（100%） · 边界 1 \/ 1（100%）/)
  assert.match(md, /流程内部指标\*\*：首轮校验直接通过 1 \/ 2（50%，非最终合格率）/)
  // 有一条不合格时总体合格率下降（含行为裁判合并）
  const failSample = {...ok, judge: {...ok.judge, overall_verdict: 'fail'}}
  assert.match(summarize([failSample, stop], 2), /总体合格率\*\*：1 \/ 2（50%）　通过 1 · 未通过 1/)
  assert.match(md, /出题情况\*\*：应出题 1 \/ 1 已出题（无未出题）；边界 1 条按预期停止（E02，recognition_incomplete；行为通过 1\/1，不计为失败）/)
  assert.match(md, /✓ 预期停止（recognition_incomplete）/)
  assert.match(md, /## 耗时与成本/)
  assert.match(md, /耗时\*\*：合计 10s（平均每条 5s）= 流程 7s（均 4s）\+ 裁判 3s（均 1s）；最慢 S01#1 8s/)
  assert.match(md, /Token\*\*：合计 2260（平均每条 1130）= 流程 输入 1500 \/ 输出 300 \+ 裁判 输入 400 \/ 输出 60/)
  // 旧数据没有缓存明细时按全部未命中估算（默认 deepseek-flash 空闲价：命中 0.02 / 未命中 1 / 输出 4）
  assert.match(md, /输入缓存\*\*：命中 0 \/ 未命中 1900（命中率 0%）/)
  assert.match(md, /成本（空闲时段估算）\*\*：按 输入命中 ¥0\.02 \/ 未命中 ¥1 \/ 输出 ¥4 每百万 token，合计 ¥0\.0033/)
  // 带缓存命中明细：成本按 命中/未命中/输出 分开计算
  const cacheSample = {
    ...ok,
    tokens: {...usage(1000, 200), prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200},
    judge: {...ok.judge, usage: {...usage(300, 50), prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 200}}
  }
  const mdCache = summarize([cacheSample], 1)
  assert.match(mdCache, /输入缓存\*\*：命中 900 \/ 未命中 400（命中率 69\.2%）/)
  // 900×0.02 + 400×1 + 250×4 = 18 + 400 + 1000 = 1418 → ¥0.0014
  assert.match(mdCache, /成本（空闲时段估算）\*\*：按 输入命中 ¥0\.02 \/ 未命中 ¥1 \/ 输出 ¥4 每百万 token，合计 ¥0\.0014/)
  // 人工复核表：预期停止显示 ✓
  assert.match(reviewText([stop]), /预期停止 ✓/)
  // 环境变量覆盖单价
  const oldVars = ['MODEL_PRICE_INPUT_HIT', 'MODEL_PRICE_INPUT_MISS', 'MODEL_PRICE_OUTPUT'].map(k => [k, process.env[k]])
  process.env.MODEL_PRICE_INPUT_HIT = '2'
  process.env.MODEL_PRICE_INPUT_MISS = '4'
  process.env.MODEL_PRICE_OUTPUT = '8'
  try {
    const priced = summarize([ok, stop], 2)
    // 全部按未命中：1900×4 + 360×8 = 7600 + 2880 = 10480 / 1e6 = 0.01048 → ¥0.010
    assert.match(priced, /成本（空闲时段估算）\*\*：按 输入命中 ¥2 \/ 未命中 ¥4 \/ 输出 ¥8 每百万 token，合计 ¥0\.010/)
  } finally {
    for (const [k, v] of oldVars) {
      if (v == null) delete process.env[k]; else process.env[k] = v
    }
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

test('多轮/内部多轮样本列出单轮 Token 消耗与成本', async () => {
  const {summarize} = await import('../scripts/eval/report.mjs')
  const usage = (p, c) => ({prompt_tokens: p, completion_tokens: c, total_tokens: p + c})
  const judgeOf = u => ({overall_verdict: 'pass', summary: 'ok', dimensions: {}, usage: u, ms: 500})
  const sample = {
    caseId: 'M01', repeat: 1, category: '多轮', delivered: true, expectStop: false, stop: null, rounds: 1, stageCount: 2,
    firstRoundPass: true, nodeCalls: 4, ms: 3000, tokens: usage(300, 60),
    stages: [
      {
        index: 0, action: 'initial', feedback: null, delivered: true, rounds: 2, tokens: usage(200, 40),
        roundTokens: [
          {round: null, tokens: usage(50, 5), nodeCalls: 1},
          {round: 1, tokens: usage(70, 15), nodeCalls: 2},
          {round: 2, tokens: usage(80, 20), nodeCalls: 2}
        ],
        requests: [], analysis: {question_text: '原题'}, question: {question_text: '变式1', answer: 'a', explanation: 'e'}
      },
      {
        index: 1, action: 'feedback', feedback: '换个场景', delivered: true, rounds: 1, tokens: usage(100, 20),
        roundTokens: [{round: 1, tokens: usage(100, 20), nodeCalls: 3}],
        requests: ['换个场景'], analysis: {question_text: '原题'}, question: {question_text: '变式2', answer: 'a', explanation: 'e'}
      }
    ],
    roundJudges: [
      {stageIndex: 0, label: '首轮', action: 'initial', judge: judgeOf(usage(50, 5))},
      {stageIndex: 1, label: '调整1', action: 'feedback', judge: judgeOf(usage(40, 5))}
    ],
    judge: judgeOf(usage(90, 10))
  }
  const md = summarize([sample], 1)
  assert.match(md, /## 多轮与边界明细/)
  // 首轮：前置 55 · 第1轮 85 · 第2轮 100 = 240 + 裁判 55；调整1：120 + 裁判 45；合计 460 tok；无缓存明细按未命中估算成本
  assert.match(md, /M01#1（2 段）：首轮 ✓ 通过，前置 55 · 第1轮 85 · 第2轮 100 = 240 \+ 裁判 55；调整1「换个场景」 ✓ 通过，120 \+ 裁判 45；合计 460 tok \/ ¥0\.0007/)
})
