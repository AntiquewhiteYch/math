import test from 'node:test'
import assert from 'node:assert/strict'
import {run, decision} from './workflow.mjs'

const analysis = {question_text: '2x=4', subject: '数学', recognition_status: 'complete', grade: null, question_type: null, core_knowledge: ['方程'], auxiliary_knowledge: [], solution_approach: '两边同除以 2', original_answer: 'x=2', difficulty: '基础', original_explanation: '两边同除以 2，得 x=2。', uncertainties: [], needs_image: false, figure_note: ''}
const strategy = {target_difficulty: '基础', selected_strategies: ['C'], core_knowledge: ['方程'], reason: '改变条件'}
const generate = {question_text: '2x+1=5', answer: '2', explanation: '2x=4', applied_strategies: ['C'], generation_notes: ''}
const CHECK_KEYS = ['mathematical_correctness', 'core_knowledge_consistency', 'question_type_consistency', 'key_ability_consistency', 'question_completeness', 'variation_effectiveness', 'difficulty_alignment']
const passChecks = () => Object.fromEntries(CHECK_KEYS.map(k => [k, {status: 'pass', severity: 'none', issue: '', suggestion: ''}]))

for (const fails of [0, 1, 3]) {
  test('连续失败 ' + fails + ' 次', async () => {
    let count = 0
    const output = await run({}, async n => {
      if (n != 'validate') return {analyze: analysis, strategy, generate}[n]
      const checks = passChecks()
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

const multipleAnalysis = {...analysis, recognition_status: 'multiple', question_text: '', question_type: null, core_knowledge: [], auxiliary_knowledge: [], solution_approach: null, original_answer: null, difficulty: null, original_explanation: null, uncertainties: ['检测到多道独立题目']}

test('明显是多道独立题目时停止，提示裁剪或只输入一道题', async () => {
  const called = [], events = []
  const output = await run({text: '1. 解方程 2x=4\n2. 计算 3+5'}, async n => {
    called.push(n)
    return multipleAnalysis
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['analyze']) // 不进入策略/生成/校验
  assert.equal(output.question, undefined)
  assert.match(output.notice, /裁剪/)
  assert.match(output.notice, /输入框/)
  assert.ok(events.some(e => e.type == 'stop' && e.reason == 'multiple_questions'))
})

test('fix_original 重新分析发现多道题时同样停止', async () => {
  const called = [], events = []
  const output = await run({text: '2x=4', requests: ['你识别错了'], analysis, feedbackKind: 'free', previous: {strategy, question: generate}}, async n => {
    called.push(n)
    if (n == 'intent') return {intent: 'fix_original', reason: '指出原题有误', effective_requests: []}
    if (n == 'analyze') return multipleAnalysis
    throw Error('不应继续调用 ' + n)
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['intent', 'analyze'])
  assert.equal(output.question, undefined)
  assert.match(output.notice, /裁剪/)
  assert.ok(events.some(e => e.type == 'stop' && e.reason == 'multiple_questions'))
})

const passValidation = () => ({checks: passChecks(), overall_result: 'pass', display_decision: 'display', failure_type: 'none', summary: ''})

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

test('自由输入 fix_variant：复用策略并带上一版题目修正', async () => {
  const called = [], events = []
  const seen = {}
  const output = await run({text: '2x=4', requests: ['答案不对，应该是 3'], analysis, feedbackKind: 'free', previous: {strategy, question: generate}}, async (n, d) => {
    called.push(n)
    if (n == 'intent') {
      seen.latest = d.latest
      return {intent: 'fix_variant', reason: '指出答案错误', effective_requests: ['答案不对，应该是 3']}
    }
    if (n == 'generate') {
      seen.mode = d.mode
      seen.previous = d.previous
      seen.strategy = d.strategy
      return {...generate, answer: '3'}
    }
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['intent', 'generate', 'validate']) // 跳过 analyze 与 strategy
  assert.equal(seen.latest, '答案不对，应该是 3')
  assert.equal(seen.mode, '修正')
  assert.deepEqual(seen.previous, generate)
  assert.deepEqual(seen.strategy, strategy)
  assert.equal(output.question.answer, '3')
  const ie = events.find(e => e.type == 'intent')
  assert.equal(ie.intent, 'fix_variant')
  assert.equal(ie.source, 'model')
  assert.equal(events.find(e => e.type == 'round:start').redo, false)
})

test('快捷按钮不调用意图分类，按调整方向走完整三轮', async () => {
  const called = []
  await run({text: '2x=4', requests: ['提高难度'], analysis, feedbackKind: 'preset', previous: {strategy, question: generate}}, async n => {
    called.push(n)
    if (n == 'strategy') return strategy
    if (n == 'generate') return generate
    return passValidation()
  })
  assert.deepEqual(called, ['strategy', 'generate', 'validate'])
})

test('自由输入时用 intent 整理后的有效要求，原始 requests 留在日志', async () => {
  const events = []
  const seen = {}
  const output = await run({text: '2x=4', requests: ['出个题干简单点的呗', '提高难度'], analysis, feedbackKind: 'free'}, async (n, d) => {
    if (n == 'intent') {
      seen.latest = d.latest
      return {intent: 'adjust', reason: '难度要求冲突，取最新', effective_requests: ['提高难度']}
    }
    if (n == 'strategy') {
      seen.strategyRequests = d.requests
      return strategy
    }
    if (n == 'generate') {
      seen.generateRequests = d.requests
      return generate
    }
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.equal(seen.latest, '提高难度')
  assert.deepEqual(seen.strategyRequests, ['提高难度'])
  assert.deepEqual(seen.generateRequests, ['提高难度'])
  assert.deepEqual(output.requests, ['提高难度'])
  assert.deepEqual(events.find(e => e.type == 'run:start').input.requests, ['出个题干简单点的呗', '提高难度'])
  const ie = events.find(e => e.type == 'intent')
  assert.equal(ie.source, 'model')
  assert.deepEqual(ie.effective, ['提高难度'])
})

test('快捷按钮且要求 ≥2 条时只整理要求、不判意图', async () => {
  const events = [], called = []
  let intentInput = null
  const output = await run({text: '2x=4', requests: ['出个题干简单点的呗', '提高难度'], analysis, feedbackKind: 'preset'}, async (n, d) => {
    called.push(n)
    if (n == 'intent') {
      intentInput = d
      return {intent: 'unclear', reason: '不应被采用', effective_requests: ['提高难度']}
    }
    if (n == 'strategy') return strategy
    if (n == 'generate') return generate
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.equal(called[0], 'intent')
  assert.equal(intentInput.latest, null)
  assert.deepEqual(intentInput.requests, ['出个题干简单点的呗', '提高难度'])
  assert.deepEqual(output.requests, ['提高难度']) // 采用整理后的要求
  const ie = events.find(e => e.type == 'intent')
  assert.equal(ie.intent, 'adjust') // 快捷按钮不按模型分类走
  assert.equal(ie.source, 'preset')
  assert.deepEqual(ie.effective, ['提高难度'])
})

test('intent 整理失败时退回原始 requests，不影响出题', async () => {
  const seen = {}
  const output = await run({text: '2x=4', requests: ['换个场景', '提高难度'], analysis, feedbackKind: 'preset'}, async (n, d) => {
    if (n == 'intent') throw Error('模型请求失败 500')
    if (n == 'strategy') {
      seen.requests = d.requests
      return strategy
    }
    if (n == 'generate') return generate
    return passValidation()
  })
  assert.deepEqual(seen.requests, ['换个场景', '提高难度'])
  assert.deepEqual(output.requests, ['换个场景', '提高难度'])
})

test('adjust：第一轮把上一版题目作为 previous 参考，mode 仍为重新生成', async () => {
  const seen = {}
  await run({text: '2x=4', requests: ['再难一点'], analysis, feedbackKind: 'free', previous: {strategy, question: generate}}, async (n, d) => {
    if (n == 'intent') return {intent: 'adjust', reason: '调整难度', effective_requests: ['再难一点']}
    if (n == 'strategy') return strategy
    if (n == 'generate') {
      if (!('previous' in seen)) {
        seen.previous = d.previous
        seen.mode = d.mode
      }
      return generate
    }
    return passValidation()
  })
  assert.deepEqual(seen.previous, generate)
  assert.equal(seen.mode, '重新生成')
})

test('第 2 次失败重选策略后，第 3 轮仍以修正上一版为主（mode=修正）', async () => {
  const modes = [], prevs = [], errorCounts = []
  let strategies = 0, validated = 0, generated = 0
  const output = await run({text: '2x=4', requests: ['提高难度'], analysis}, async (n, d) => {
    if (n == 'strategy') {
      strategies++
      return strategy
    }
    if (n == 'generate') {
      generated++
      modes.push(d.mode)
      prevs.push(d.previous)
      errorCounts.push(d.errors.length)
      return {...generate, question_text: '2x+' + generated + '=4'}
    }
    if (validated++ < 2) {
      const v = passValidation()
      Object.assign(v.checks.mathematical_correctness, {status: 'fail', severity: 'major', issue: '答案与解析不一致', suggestion: '改为 2'})
      Object.assign(v, {overall_result: 'fail', display_decision: 'do_not_display', failure_type: 'mathematical_error'})
      return v
    }
    return passValidation()
  })
  assert.deepEqual(modes, ['重新生成', '修正', '修正'])
  assert.equal(prevs[0], undefined)
  assert.equal(prevs[1].question_text, '2x+1=4')
  assert.equal(prevs[2].question_text, '2x+2=4') // 第 3 轮带着上一版，不丢弃
  assert.deepEqual(errorCounts, [0, 1, 2])
  assert.equal(strategies, 2) // 第 3 轮仍重选策略
  assert.equal(output.question.question_text, '2x+3=4')
})

test('3 轮都没 pass 但出现过 warn：退回最近一次 warn 结果，不拦截', async () => {
  const events = []
  let generated = 0
  const warnV = (key, failureType, summary) => {
    const v = passValidation()
    Object.assign(v.checks[key], {status: 'warning', severity: 'minor', issue: summary, suggestion: ''})
    Object.assign(v, {overall_result: 'warning', display_decision: 'display_with_warning', failure_type: failureType, summary})
    return v
  }
  const output = await run({text: '2x=4', analysis}, async n => {
    if (n == 'strategy') return strategy
    if (n == 'generate') return {...generate, question_text: '2x+' + ++generated + '=4'}
    if (generated == 1) return warnV('variation_effectiveness', 'variation_insufficient', '变式偏浅')
    if (generated == 2) return warnV('difficulty_alignment', 'difficulty_mismatch', '难度略高')
    return warnV('question_completeness', 'incomplete_or_ambiguous', '冗余条件') // 关键项 warning/minor → block
  }, () => {}, e => events.push(e))
  assert.deepEqual(events.filter(e => e.type == 'decision').map(e => e.status), ['warn', 'warn', 'block'])
  assert.equal(output.question.question_text, '2x+2=4') // 退回第 2 轮（最近一次 warn）的结果
  assert.match(output.notice, /回退到第 2 轮/)
  const fb = events.find(e => e.type == 'fallback')
  assert.equal(fb.reason, 'use_warn')
  assert.equal(fb.round, 2)
})

test('3 轮全是 block 时仍然拦截', async () => {
  const events = []
  const output = await run({text: '2x=4', analysis}, async n => {
    if (n == 'strategy') return strategy
    if (n == 'generate') return generate
    const v = passValidation()
    Object.assign(v.checks.mathematical_correctness, {status: 'fail', severity: 'critical', issue: '答案错误', suggestion: ''})
    Object.assign(v, {overall_result: 'fail', display_decision: 'do_not_display', failure_type: 'mathematical_error'})
    return v
  }, () => {}, e => events.push(e))
  assert.equal(output.question, undefined)
  assert.match(output.notice, /拦截/)
  assert.equal(events.find(e => e.type == 'fallback').reason, 'max_rounds')
})

test('fix_original：带教师反馈重新分析原题后继续生成', async () => {
  const called = [], events = []
  const seen = {}
  const corrected = {...analysis, question_text: 'x=3', core_knowledge: ['一元一次方程（修正）']}
  const output = await run({text: '2x=4', requests: ['你识别错了，原题是 x=3'], analysis, feedbackKind: 'free', previous: {strategy, question: generate}}, async (n, d) => {
    called.push(n)
    if (n == 'intent') return {intent: 'fix_original', reason: '指出原题有误', effective_requests: []}
    if (n == 'analyze') {
      seen.feedback = d.feedback
      seen.previous = d.previous
      return corrected
    }
    if (n == 'strategy') {
      seen.strategyAnalysis = d.analysis
      seen.strategyRequests = d.requests
      return strategy
    }
    if (n == 'generate') return generate
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['intent', 'analyze', 'strategy', 'generate', 'validate'])
  assert.equal(seen.feedback, '你识别错了，原题是 x=3')
  assert.equal(seen.previous.question_text, '2x=4')
  assert.equal(seen.strategyAnalysis.question_text, 'x=3')
  assert.deepEqual(seen.strategyRequests, []) // fix_original 的最新反馈不进有效要求（已用于重新分析）
  assert.equal(output.analysis.question_text, 'x=3')
  assert.equal(events.some(e => e.type == 'stop'), false)
  assert.equal(events.find(e => e.type == 'round:start').redo, true) // 原题可能变了 → 重选策略
})

test('unclear：提示澄清、不生成、保留上一版结果', async () => {
  const called = [], events = []
  const output = await run({text: '2x=4', requests: ['今天天气不错'], analysis, feedbackKind: 'free', previous: {strategy, question: generate}}, async n => {
    called.push(n)
    return {intent: 'unclear', reason: '与出题无关', effective_requests: []}
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['intent'])
  assert.equal(output.clarify, true)
  assert.match(output.notice, /具体一点/)
  assert.equal(output.question.question_text, '2x+1=5') // 保留上一版
  assert.ok(events.some(e => e.type == 'stop' && e.reason == 'unclear'))
  assert.equal(events.find(e => e.type == 'intent').intent, 'unclear')
})

test('fix_variant 缺少上一版或分类失败时回退按调整方向处理', async () => {
  // 1) fix_variant 但没有 previous → 按调整方向；2) intent 调用异常 → 兜底按调整方向
  const replies = [
    async () => ({intent: 'fix_variant', reason: '指出错误', effective_requests: ['随便说点']}),
    async () => { throw Error('模型请求失败 500：服务器故障') }
  ]
  for (let i = 0; i < replies.length; i++) {
    const called = [], events = []
    const output = await run({text: '2x=4', requests: ['随便说点'], analysis, feedbackKind: 'free', ...(i === 1 ? {previous: {strategy, question: generate}} : {})}, async n => {
      called.push(n)
      if (n == 'intent') return replies[i]()
      if (n == 'strategy') return strategy
      if (n == 'generate') return generate
      return passValidation()
    }, () => {}, e => events.push(e))
    assert.equal(output.question.question_text, '2x+1=5')
    assert.equal(called[0], 'intent')
    assert.ok(called.includes('strategy'))
    const ie = events.find(e => e.type == 'intent')
    assert.equal(ie.intent, 'adjust')
    if (i == 0) assert.equal(ie.classified, 'fix_variant')
    if (i == 1) assert.equal(ie.source, 'fallback')
  }
})

test('过程事件：记录节点重试、每轮决策与回退', async () => {
  const events = []
  let generated = 0
  const output = await run({text: '2x=4', requests: ['提高难度']}, async n => {
    if (n == 'generate') return ++generated == 1 ? {question_text: ''} : generate // 第一次 Schema 不通过，触发同节点重试
    if (n != 'validate') return {analyze: analysis, strategy, generate}[n]
    const checks = passChecks()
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

test('策略 E 通过 Strategy 与 Generate Schema 校验', async () => {
  const strategyE = {...strategy, selected_strategies: ['E']}
  const generateE = {...generate, applied_strategies: ['E']}
  const output = await run({text: '2x=4', analysis}, async n => {
    if (n == 'strategy') return strategyE
    if (n == 'generate') return generateE
    return passValidation()
  })
  assert.deepEqual(output.strategy.selected_strategies, ['E'])
  assert.deepEqual(output.question.applied_strategies, ['E'])
})

test('题型或关键考查能力不一致：拦截并重选策略', async () => {
  const events = []
  let validated = 0, strategies = 0
  const output = await run({text: '2x=4', analysis}, async n => {
    if (n == 'strategy') {
      strategies++
      return strategy
    }
    if (n == 'generate') return generate
    if (validated++ === 0) {
      const v = passValidation()
      Object.assign(v.checks.question_type_consistency, {status: 'fail', severity: 'critical', issue: '把解方程改成了列方程应用题', suggestion: '保持解方程题型'})
      Object.assign(v.checks.key_ability_consistency, {status: 'fail', severity: 'major', issue: '新增了列方程建模', suggestion: '保持去括号、移项、合并同类项能力'})
      Object.assign(v, {overall_result: 'fail', display_decision: 'do_not_display', failure_type: 'question_type_deviation', summary: '题型偏离'})
      return v
    }
    return passValidation()
  }, () => {}, e => events.push(e))
  assert.deepEqual(events.filter(e => e.type == 'decision').map(e => e.status), ['block', 'pass'])
  assert.equal(events.find(e => e.type == 'retry').redo, true) // 题型/关键能力偏离 → 第 2 轮重选策略
  assert.equal(strategies, 2)
  assert.equal(output.question.question_text, '2x+1=5')
})

// —— 生图分支（analysis.needs_image=true 时策略选一次后进入独立生图流程） ——
const imageAnalysis = {...analysis, needs_image: true, figure_note: '直角三角形 ABC，直角在 C，直角边 3 和 4'}
const IMG_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200" width="300" height="200"><text x="10" y="20">A</text></svg>'
const imageQuestion = {
  presentation: 'image_with_text',
  question_text: '如图，Rt△ABC 中，∠C=90°，AC=6，BC=8，求 AB。',
  figure: {kind: 'svg', svg: IMG_SVG, description: '直角三角形，直角在 C，直角边 6 和 8'},
  answer: '10',
  explanation: '由勾股定理 AB=√(6²+8²)=10。',
  applied_strategies: ['A'],
  generation_notes: '直角边改为 6 和 8'
}
const imageChecks = () => ({checks: Object.fromEntries(['overall_coherence', 'figure_text_consistency', 'solvability', 'requirement_alignment', 'variation_effectiveness'].map(k => [k, {status: 'pass', issue: '', suggestion: ''}])), overall_result: 'pass', summary: '整体通过'})

test('生图题：策略选一次后进入独立生图流程，文本生成/校验不参与', async () => {
  const called = [], events = []
  const output = await run({text: '2x=4', analysis: imageAnalysis}, async n => {
    called.push(n)
    if (n == 'strategy') return strategy
    if (n == 'image_generate') return imageQuestion
    if (n == 'image_validate') return imageChecks()
    throw Error('不应调用 ' + n)
  }, () => {}, e => events.push(e))
  assert.deepEqual(called, ['strategy', 'image_generate', 'image_validate'])
  assert.equal(output.question.figure.kind, 'svg')
  assert.equal(output.notice, '')
  assert.equal(events.filter(e => e.type == 'round:start')[0].image, true)
  assert.ok(events.some(e => e.type == 'image:start'))
  assert.equal(events.at(-1).type, 'run:end')
})

test('生图题 fix_variant：复用上一版生图题目与策略，首轮 mode=修正且跳过 strategy', async () => {
  const called = [], seen = {}
  const output = await run({text: '2x=4', requests: ['图上数字错了'], analysis: imageAnalysis, feedbackKind: 'free', previous: {strategy, question: imageQuestion}}, async (n, d) => {
    called.push(n)
    if (n == 'intent') return {intent: 'fix_variant', reason: '指出图上数字错', effective_requests: ['图上数字错了']}
    if (n == 'image_generate') {
      seen.mode = d.mode
      seen.previous = d.previous
      seen.strategy = d.strategy
      return {...imageQuestion, question_text: '…'}
    }
    if (n == 'image_validate') return imageChecks()
    throw Error('不应调用 ' + n)
  }, () => {})
  assert.deepEqual(called, ['intent', 'image_generate', 'image_validate'])
  assert.equal(seen.mode, '修正')
  assert.deepEqual(seen.previous, imageQuestion)
  assert.deepEqual(seen.strategy, strategy)
  assert.equal(output.question.question_text, '…')
})

test('生图题 adjust：mode=重新生成，上一版生图题目仅作参考', async () => {
  const seen = {}
  await run({text: '2x=4', requests: ['换个场景'], analysis: imageAnalysis, feedbackKind: 'preset', previous: {strategy, question: imageQuestion}}, async (n, d) => {
    if (n == 'strategy') return strategy
    if (n == 'image_generate') {
      seen.mode = d.mode
      seen.previous = d.previous
      return imageQuestion
    }
    return imageChecks()
  }, () => {})
  assert.equal(seen.mode, '重新生成')
  assert.deepEqual(seen.previous, imageQuestion)
})

test('生图题 3 次整体校验不通过：整单抛错（含「节点」字样，服务端原样返回）', async () => {
  await assert.rejects(
    run({text: '2x=4', analysis: imageAnalysis}, async n => {
      if (n == 'strategy') return strategy
      if (n == 'image_generate') return imageQuestion
      const v = imageChecks()
      v.checks.figure_text_consistency = {status: 'fail', issue: '图文矛盾', suggestion: ''}
      v.overall_result = 'fail'
      return v
    }, () => {}),
    /生图生成 节点异常/
  )
})

test('上一版是文本题而本次分析判定 needs_image 时，不把文本题当生图 previous', async () => {
  const seen = {}
  await run({text: '2x=4', requests: ['换个场景'], analysis: imageAnalysis, feedbackKind: 'preset', previous: {strategy, question: generate}}, async (n, d) => {
    if (n == 'strategy') return strategy
    if (n == 'image_generate') {
      seen.previous = d.previous
      return imageQuestion
    }
    return imageChecks()
  }, () => {})
  assert.equal(seen.previous, null)
})

test('decision：题型/关键能力检查未通过或失败类型属于偏离时拦截', () => {
  for (const key of ['question_type_consistency', 'key_ability_consistency']) {
    const v = passValidation()
    Object.assign(v.checks[key], {status: 'warning', severity: 'minor', issue: '偏离'})
    assert.equal(decision(v), 'block')
  }
  for (const failureType of ['question_type_deviation', 'key_ability_deviation']) {
    const v = {...passValidation(), failure_type: failureType}
    assert.equal(decision(v), 'block')
  }
})
