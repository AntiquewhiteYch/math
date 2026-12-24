import test from 'node:test'
import assert from 'node:assert/strict'
import {run} from './workflow.mjs'

const analysis = {question_text: '2x=4', subject: '数学', recognition_status: 'complete', grade: null, question_type: null, core_knowledge: ['方程'], auxiliary_knowledge: [], solution_approach: null, difficulty: '基础', original_explanation: null, uncertainties: []}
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
