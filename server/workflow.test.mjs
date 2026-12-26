import test from 'node:test'
import assert from 'node:assert/strict'
import {run} from './workflow.mjs'

const analysis = {question_text: '2x=4', subject: '数学', recognition_status: 'complete', grade: null, question_type: null, core_knowledge: ['方程'], auxiliary_knowledge: [], solution_approach: '两边同除以 2', original_answer: 'x=2', difficulty: '基础', original_explanation: '两边同除以 2，得 x=2。', uncertainties: []}
const strategy = {target_difficulty: '基础', selected_strategies: ['C'], core_knowledge: ['方程'], reason: '改变条件'}
const generate = {question_text: '2x+1=5', answer: '2', explanation: '2x=4', applied_strategies: ['C'], generation_notes: ''}

for (const fails of [0, 1, 3]) {
  test('连续失败 ' + fails + ' 次', async () => {
    let count = 0
    const output = await run({}, async n => {
      if (n != 'validate') return {analyze: analysis, strategy, generate}[n]
      const checks = {}
      for (const k of ['mathematical_correctness', 'core_knowledge_consistency', 'question_completeness', 'variation_effectiveness', 'difficulty_alignment']) {
        checks[k] = {status: 'pass', severity: 'none', issue: '', suggestion: ''}
      }
      if (count++ < fails) Object.assign(checks.mathematical_correctness, {status: 'fail', severity: 'critical'})
      return {checks, overall_result: 'pass', display_decision: 'display', failure_type: 'none', summary: ''}
    })
    assert.equal(count, Math.min(3, fails + 1))
    assert.equal(!!output.question, fails < 3)
  })
}

test('无法识别时暂停', async () => {
  assert.ok((await run({}, async () => ({...analysis, recognition_status: 'unreadable'}))).notice)
})

const passValidation = () => {
  const checks = {}
  for (const k of ['mathematical_correctness', 'core_knowledge_consistency', 'question_completeness', 'variation_effectiveness', 'difficulty_alignment']) {
    checks[k] = {status: 'pass', severity: 'none', issue: '', suggestion: ''}
  }
  return {checks, overall_result: 'pass', display_decision: 'display', failure_type: 'none', summary: ''}
}

test('传入有效 analysis 时复用并跳过 analyze 调用', async () => {
  const called = [], events = []
  const output = await run({text: '2x=4', requests: ['提高难度'], analysis}, async n => {
    called.push(n)
    if (n == 'strategy') return strategy
    if (n == 'generate') return generate
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['strategy', 'generate', 'validate'])
  assert.deepEqual(output.analysis, analysis)
  assert.equal(events[0].input.reusedAnalysis, true)
  assert.deepEqual(events.find(e => e.type == 'analysis:reused').output, analysis)
  assert.equal(events.some(e => e.type == 'node:start' && e.node == 'analyze'), false)
})

test('analysis 无效或不完整时回退重新分析', async () => {
  const badList = [
    {...analysis, question_text: ''},          // 结构合法但题干为空
    {...analysis, recognition_status: 'partial'}, // 结构合法但识别不完整
    {...analysis, extra: 1},                    // 不符合 Schema（additionalProperties: false）
    null
  ]
  for (const bad of badList) {
    const called = []
    await run({text: '2x=4', analysis: bad}, async n => {
      called.push(n)
      if (n == 'analyze') return analysis
      if (n == 'strategy') return strategy
      if (n == 'generate') return generate
      return passValidation()
    })
    assert.equal(called[0], 'analyze')
  }
})

test('过程事件：记录节点重试、每轮决策与回退', async () => {
  const events = []
  let generated = 0
  const output = await run({text: '2x=4', requests: ['提高难度']}, async n => {
    if (n == 'generate') return ++generated == 1 ? {question_text: ''} : generate // 第一次 Schema 不通过，触发同节点重试
    if (n != 'validate') return {analyze: analysis, strategy, generate}[n]
    const checks = {}
    for (const k of ['mathematical_correctness', 'core_knowledge_consistency', 'question_completeness', 'variation_effectiveness', 'difficulty_alignment']) {
      checks[k] = {status: 'pass', severity: 'none', issue: '', suggestion: ''}
    }
    // 第 1 轮变式有效性不通过 → warn 且 redo；第 2 轮全通过
    const first = !events.some(e => e.type == 'decision')
    if (first) Object.assign(checks.variation_effectiveness, {status: 'fail', severity: 'minor'})
    return {
      checks,
      overall_result: first ? 'warning' : 'pass',
      display_decision: first ? 'display_with_warning' : 'display',
      failure_type: first ? 'variation_insufficient' : 'none',
      summary: ''
    }
  }, () => {}, e => events.push(e))

  assert.equal(events[0].type, 'run:start')
  assert.deepEqual(events[0].input, {text: '2x=4', requests: ['提高难度'], image: null})
  assert.equal(events.at(-1).type, 'run:end')
  assert.equal(output.question.question_text, '2x+1=5')
  const ends = events.filter(e => e.type == 'node:end')
  assert.equal(ends.filter(e => !e.ok).length, 1)
  assert.ok(ends.find(e => !e.ok).schemaErrors.length > 0)
  assert.ok(ends.every(e => typeof e.ms == 'number'))
  assert.deepEqual(events.filter(e => e.type == 'decision').map(e => e.status), ['warn', 'pass'])
  assert.equal(events.filter(e => e.type == 'round:start').length, 2)
  assert.equal(events.filter(e => e.type == 'node:start' && e.node == 'strategy').length, 2) // 变式无效 → redo 重跑策略
  assert.equal(events.filter(e => e.type == 'retry')[0]?.redo, true)
})
