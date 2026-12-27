import test from 'node:test'
import assert from 'node:assert/strict'
import {runImageFlow, imageDecision, checkImageQuestion} from './image-flow.mjs'
import {renderSvgToPng, sanitizeSvg} from './svg-render.mjs'

const analysis = {question_text: '如图，Rt△ABC 中，∠C=90°，AC=3，BC=4，求 AB。', subject: '数学', recognition_status: 'complete', grade: null, question_type: null, core_knowledge: ['勾股定理'], auxiliary_knowledge: [], solution_approach: '勾股定理', original_answer: '5', difficulty: '基础', original_explanation: 'AB=√(3²+4²)=5', uncertainties: [], needs_image: true, figure_note: '直角三角形 ABC，直角在 C，直角边 3 和 4'}
const strategy = {target_difficulty: '基础', selected_strategies: ['A'], core_knowledge: ['勾股定理'], reason: '改变数字'}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200" width="300" height="200"><text x="10" y="20">A</text></svg>'
const imageQuestion = {
  presentation: 'image_with_text',
  question_text: '如图，Rt△ABC 中，∠C=90°，AC=6，BC=8，求 AB。',
  figure: {kind: 'svg', svg: SVG, description: '直角三角形，直角在 C，直角边 6 和 8'},
  answer: '10',
  explanation: '由勾股定理 AB=√(6²+8²)=10。',
  applied_strategies: ['A'],
  generation_notes: '直角边改为 6 和 8'
}
const CHECKS = ['overall_coherence', 'figure_text_consistency', 'solvability', 'requirement_alignment', 'variation_effectiveness']
const imagePassValidation = () => ({checks: Object.fromEntries(CHECKS.map(k => [k, {status: 'pass', issue: '', suggestion: ''}])), overall_result: 'pass', summary: '整体通过'})
const imageFailValidation = (key = 'overall_coherence', issue = '图文矛盾') => {
  const v = imagePassValidation()
  v.checks[key] = {status: 'fail', issue, suggestion: '修正'}
  v.overall_result = 'fail'
  v.summary = '未通过'
  return v
}
const fakePng = () => 'data:image/png;base64,ZmFrZQ=='

test('imageDecision：五项全 pass 且 overall pass 才通过', () => {
  assert.equal(imageDecision(imagePassValidation()), true)
  assert.equal(imageDecision(imageFailValidation()), false)
  assert.equal(imageDecision(imageFailValidation('variation_effectiveness', '只换了数字')), false)
  assert.equal(imageDecision({...imagePassValidation(), overall_result: 'fail'}), false)
})

test('sanitizeSvg：去掉 script、事件属性、javascript 链接与 foreignObject', () => {
  const dirty = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g onclick="alert(1)" onload="x()"><a xlink:href="javascript:alert(1)">x</a><foreignObject><div>x</div></foreignObject></g></svg>'
  const clean = sanitizeSvg(dirty)
  assert.ok(!/script|onclick|onload|javascript:|foreignObject/i.test(clean))
  assert.ok(clean.startsWith('<svg'))
})

test('checkImageQuestion：只接受生图版题目结构', () => {
  assert.equal(checkImageQuestion(imageQuestion), true)
  assert.equal(checkImageQuestion({question_text: '2x+1=5', answer: '2', explanation: '', applied_strategies: ['C'], generation_notes: ''}), false)
  assert.equal(checkImageQuestion({...imageQuestion, figure: {...imageQuestion.figure, svg: '不是svg'}}), false)
})

test('首轮校验通过即返回；生成节点收到 mode 与上下文', async () => {
  const called = [], events = [], seen = {}
  const output = await runImageFlow({
    analysis, strategy, requests: ['提高难度'], previous: null, mode: '重新生成', image: null,
    call: async (n, d) => {
      called.push(n)
      if (n == 'image_generate') {
        seen.mode = d.mode
        seen.previous = d.previous
        seen.strategy = d.strategy
        return imageQuestion
      }
      return imagePassValidation()
    },
    render: fakePng,
    progress: () => {},
    onEvent: e => events.push(e)
  })
  assert.deepEqual(called, ['image_generate', 'image_validate'])
  assert.equal(seen.mode, '重新生成')
  assert.equal(seen.previous, null)
  assert.deepEqual(seen.strategy, strategy)
  assert.equal(output.question.figure.svg, SVG)
  assert.equal(output.notice, '')
  assert.equal(events[0].type, 'image:start')
  assert.equal(events.find(e => e.type == 'round:start').image, true)
  assert.equal(events.find(e => e.type == 'decision').status, 'pass')
})

test('校验失败退回生成：第 2 轮带上一版题目与累计错误按修正模式重来', async () => {
  const seen = [], events = []
  let validated = 0
  const output = await runImageFlow({
    analysis, strategy, requests: [], previous: null, mode: '重新生成', image: null,
    call: async (n, d) => {
      if (n == 'image_generate') {
        seen.push({mode: d.mode, previous: d.previous, errors: d.errors.length})
        return imageQuestion
      }
      return validated++ === 0 ? imageFailValidation('figure_text_consistency', '图上标的是 3 和 4，题干是 6 和 8') : imagePassValidation()
    },
    render: fakePng,
    progress: () => {},
    onEvent: e => events.push(e)
  })
  assert.deepEqual(seen, [
    {mode: '重新生成', previous: null, errors: 0},
    {mode: '修正', previous: imageQuestion, errors: 1}
  ])
  assert.equal(output.question.figure.svg, SVG)
  assert.deepEqual(events.filter(e => e.type == 'decision').map(e => e.status), ['fail', 'pass'])
  assert.equal(events.find(e => e.type == 'retry').round, 1)
})

test('连续 3 次校验不通过直接抛错，不再兜底放行', async () => {
  let generated = 0
  await assert.rejects(
    runImageFlow({
      analysis, strategy, requests: [], previous: null, mode: '重新生成', image: null,
      call: async n => {
        if (n == 'image_generate') { generated++; return imageQuestion }
        return imageFailValidation()
      },
      render: fakePng
    }),
    /生图生成 节点异常.*3 次/
  )
  assert.equal(generated, 3)
})

test('配图渲染失败等同校验不通过：不调用校验节点，直接退回生成，3 次后抛错', async () => {
  const called = [], events = []
  let generated = 0
  await assert.rejects(
    runImageFlow({
      analysis, strategy, requests: [], previous: null, mode: '重新生成', image: null,
      call: async n => {
        called.push(n)
        if (n == 'image_generate') {
          generated++
          return imageQuestion
        }
        throw Error('渲染失败时不应调用校验节点')
      },
      render: async () => { throw Error('SVG 解析失败') },
      progress: () => {},
      onEvent: e => events.push(e)
    }),
    /生图生成 节点异常.*3 次/
  )
  assert.equal(generated, 3)
  assert.equal(called.filter(n => n == 'image_validate').length, 0)
  assert.ok(events.filter(e => e.type == 'render:error').length >= 1)
  const decision = events.find(e => e.type == 'decision')
  assert.equal(decision.status, 'fail')
  assert.match(decision.validation.summary, /渲染失败/)
})

test('变式无效时第 2 轮沿用同一策略重新生成（不再重选策略）', async () => {
  const called = [], events = [], seen = []
  let validated = 0
  const output = await runImageFlow({
    analysis, strategy, requests: [], previous: null, mode: '重新生成', image: null,
    call: async (n, d) => {
      called.push(n)
      if (n == 'image_generate') {
        seen.push({mode: d.mode, strategy: d.strategy, previous: d.previous, errors: d.errors.length})
        return imageQuestion
      }
      return validated++ === 0 ? imageFailValidation('variation_effectiveness', '只换了边长数字，没执行 C') : imagePassValidation()
    },
    render: fakePng,
    progress: () => {},
    onEvent: e => events.push(e)
  })
  assert.deepEqual(called, ['image_generate', 'image_validate', 'image_generate', 'image_validate']) // 没有 strategy 调用
  assert.deepEqual(seen, [
    {mode: '重新生成', strategy, previous: null, errors: 0},
    {mode: '重新生成', strategy, previous: imageQuestion, errors: 1}
  ])
  assert.deepEqual(output.strategy, strategy)
  assert.equal(output.question.figure.svg, SVG)
  assert.equal(events.find(e => e.type == 'retry').mode, '重新生成')
  assert.equal(events.find(e => e.type == 'retry').redo, false)
  assert.equal(events.filter(e => e.type == 'round:start')[1].mode, '重新生成')
})

test('第 2 次失败后第 3 轮沿用同一策略重新生成；中间轮仍按修正', async () => {
  const modes = [], called = []
  let validated = 0
  const output = await runImageFlow({
    analysis, strategy, requests: [], previous: null, mode: '重新生成', image: null,
    call: async (n, d) => {
      called.push(n)
      if (n == 'image_generate') { modes.push(d.mode); return imageQuestion }
      if (validated++ < 2) return imageFailValidation('figure_text_consistency', '图上标注与题干不一致')
      return imagePassValidation()
    },
    render: fakePng
  })
  assert.deepEqual(modes, ['重新生成', '修正', '重新生成'])
  assert.equal(called.includes('strategy'), false)
  assert.deepEqual(output.strategy, strategy)
})

test('配置 imageGenerateModel 时生成节点不带原图（该模型不支持图片输入），校验节点仍收到渲染图', async () => {
  const seen = [], events = []
  await runImageFlow({
    analysis, strategy, requests: [], previous: null, mode: '重新生成', image: 'data:image/jpeg;base64,原图占位',
    imageGenerateModel: 'deepseek-v4-pro',
    call: async (n, d, img) => {
      seen.push({n, img})
      if (n == 'image_generate') return imageQuestion
      return imagePassValidation()
    },
    render: fakePng,
    progress: () => {},
    onEvent: e => events.push(e)
  })
  assert.deepEqual(seen.map(x => [x.n, !!x.img]), [['image_generate', false], ['image_validate', true]]) // 原图不传、渲染图传
  assert.equal(events.find(e => e.type == 'image:start').imageGenerateModel, 'deepseek-v4-pro')
})

test('真实渲染器：SVG 能渲染成 PNG data URL（本地渲染，不访问网络）', async () => {
  const url = await renderSvgToPng(SVG)
  assert.ok(url.startsWith('data:image/png;base64,'))
  assert.ok(url.length > 100)
})
