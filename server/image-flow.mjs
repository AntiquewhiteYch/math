/**
 * 生图流程（独立于文本流程）：需要配图的变式题专用分支。
 * [入口]   runImageFlow()：策略已由主流程选好且不再改变，这里做 生成（image_generate）→ 渲染 PNG → 视觉整体校验（image_validate）
 * [循环]   最多 3 轮；校验不通过（或配图渲染失败）退回生成节点，带上一版题目和累计错误重试；第 3 轮仍不通过直接抛错
 * [失败后] 变式无效 / 要求不一致，或第 2 次失败 → 沿用同一策略、带 errors 按 mode='重新生成' 重新设计一道；
 *          其余情况（图涂反、答案与解析不一致等细节问题）→ 沿用同一策略、按 mode='修正' 修上一版
 * [决策]   imageDecision()：五项轻检查全 pass 且 overall pass 才通过（宽松标准，只有明显问题才不通过）
 * [校验看图] 模型生成的 SVG 先在服务端渲染成 PNG，再作为图片发给视觉模型校验——与教师把图片贴给模型看的过程一致
 * 与文本流程共用 nodes.mjs 的 provider / ask（同一次调用一次节点、Schema 不通过重试一次、事件日志一致）。
 * 不在主 workflow.mjs 里混写：分支内逻辑、错误处理、回退策略与文本循环相互独立，互不干扰。
 */
import {loadNodes, makeProvider, makeAsk, imgMeta} from './nodes.mjs'
import {renderSvgToPng, sanitizeSvg} from './svg-render.mjs'
import {modelConfig} from './deepseek.mjs'

// [加载] 生图两个节点的 Prompt + JSON Schema（provider 在 runImageFlow 里按模型覆盖配置构建）
const nodes = loadNodes(['image_generate', 'image_validate'])

const LABELS = {
  image_generate: '生成带配图的变式题，需要久一点',
  image_validate: '校验配图与题目'
}
const MAX_ROUNDS = 3
const ERROR_NAMES = {image_generate: '生图生成', image_validate: '生图校验'}
// 只有生图生成节点固定开思考模式（更慢但几何设计更可靠）；校验节点和其他节点仍按 .env 的 MODEL_THINKING
const IMAGE_THINKING = true
// 思考模式下 image_generate 实测 110s+，默认 60s 会超时：该节点单次超时至少 300s（MODEL_TIMEOUT_MS 更大时用更大的）
const IMAGE_THINKING_TIMEOUT_MS = 300000
// 校验项：五项全 pass 才算通过
const CHECK_KEYS = ['overall_coherence', 'figure_text_consistency', 'solvability', 'requirement_alignment', 'variation_effectiveness']

/** 生图版题目结构校验器：主流程用它判断 previous.question 是不是生图版（决定是否用于 fix_variant / 参考） */
export const checkImageQuestion = nodes.image_generate.check

/** [决策] 生图整体校验：五项轻检查全 pass 且 overall pass 才通过；没有 warn 档（宽松标准，明显问题才拦） */
export function imageDecision(v) {
  return v.overall_result === 'pass' && CHECK_KEYS.every(k => v.checks?.[k]?.status === 'pass')
}

/** 配图渲染失败时的合成校验结果：等同校验不通过，退回生成节点重画 */
const renderFailedValidation = () => ({
  checks: {
    overall_coherence: {status: 'fail', issue: '配图无法渲染（SVG 代码不合法或结构损坏）', suggestion: '修正 SVG 代码，确保输出一个合法完整的 <svg> 元素'},
    figure_text_consistency: {status: 'fail', issue: '配图无法渲染，图文一致性无法检查', suggestion: '同上'},
    solvability: {status: 'pass', issue: '', suggestion: ''},
    requirement_alignment: {status: 'pass', issue: '', suggestion: ''},
    variation_effectiveness: {status: 'pass', issue: '', suggestion: ''}
  },
  overall_result: 'fail',
  summary: '配图渲染失败，视为校验不通过'
})

/**
 * [入口] 生图分支：生成 → 渲染 PNG → 视觉整体校验，最多 3 轮。
 * 返回最终结果 {analysis, strategy, question, notice}（由主流程 finish 补充 requests 并记 run:end）；3 轮未通过抛错。
 * previous：上一版生图题（fix_variant 时作为修正基础，adjust 时仅作参考）；image：原题图片（如有，生成时随消息给模型看）。
 * imageGenerateModel：生图生成节点的模型覆盖（env.IMAGE_GENERATE_MODEL，如 deepseek-v4-pro）。配置后原图不传给生成节点
 *   （v4-pro 不支持图片输入），图形信息靠分析节点的题干与 figure_note 文字描述；校验节点仍走视觉模型看图。
 * call / render / imageGenerateModel 可注入，测试不需要真实模型和渲染器。
 */
export async function runImageFlow({analysis, strategy, requests, previous, mode, image, imageGenerateModel = modelConfig().imageGenerateModel, call = null, progress = () => {}, onEvent = () => {}, render = renderSvgToPng}) {
  const emit = (type, data = {}) => {
    try { onEvent({type, ...data}) } catch {}
  }
  // call 只接受注入（测试/联调用假实现）；未注入时用本模块自己的 provider（认识 image_generate / image_validate 两个节点）
  const modelOf = n => n === 'image_generate' && imageGenerateModel ? imageGenerateModel : ''
  // 只有 image_generate 开思考并放宽超时；image_validate 走默认（不开思考、按 MODEL_TIMEOUT_MS）
  const callOptions = n => n === 'image_generate' ? {thinking: IMAGE_THINKING, timeoutMs: Math.max(modelConfig().timeoutMs, IMAGE_THINKING_TIMEOUT_MS)} : {}
  const ask = makeAsk({nodes, labels: LABELS, errorName: ERROR_NAMES, call: call || makeProvider(nodes, modelOf, callOptions), progress, emit})
  const errors = []
  const context = {analysis, strategy, requests, errors}
  let question = previous || null
  // 下一轮是否按原策略「重新生成」（变式无效 / 要求不一致，或第 2 次失败）；否则按「修正」改上一版
  let regenerate = false
  emit('image:start', {mode, hasPrevious: !!previous, image: imgMeta(image), ...(imageGenerateModel ? {imageGenerateModel} : {})})
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const round = i + 1
    // 首轮按入口 mode；之后按原策略重新生成（重新设计），或修正上一版
    const roundMode = i === 0 ? mode : regenerate ? '重新生成' : '修正'
    emit('round:start', {round, redo: false, image: true, mode: roundMode})
    // [节点1] 生图生成：原图图片随消息附带（模型能看到原图再变式），输出题干/SVG/答案/解析；配置了专用模型时不带原图（该模型不支持图片输入）
    const genImage = imageGenerateModel ? null : image
    const q = await ask('image_generate', {...context, previous: question, mode: roundMode}, genImage, round)
    q.figure.svg = sanitizeSvg(q.figure.svg)
    // [渲染] SVG → PNG：渲染失败等同校验不通过（图本身就是坏的，直接退回生成）
    let png = null
    try {
      png = await render(q.figure.svg)
    } catch (e) {
      emit('render:error', {round, error: e.message})
    }
    // [节点2] 视觉整体校验：把渲染出的 PNG 作为图片发给视觉模型，与题、答案、解析作为整体判断
    const v = png ? await ask('image_validate', {...context, question: q}, png, round) : renderFailedValidation()
    const pass = png ? imageDecision(v) : false
    emit('decision', {round, status: pass ? 'pass' : 'fail', validation: v})
    if (pass) return {analysis, strategy, question: q, notice: ''}
    // [回退] 未通过：累计错误；下一轮按 regenerate 决定按原策略重新生成，还是带上一版按 errors 修正
    errors.push(v)
    question = q
    regenerate = i === 1 || ['variation_effectiveness', 'requirement_alignment'].some(k => v.checks?.[k]?.status != 'pass')
    if (i < MAX_ROUNDS - 1) emit('retry', {round, nextRound: round + 1, redo: false, image: true, mode: regenerate ? '重新生成' : '修正', errors: errors.length})
  }
  // [兜底] 3 轮都没通过：与文本流程的 warn 回退不同，生图流程按约定硬失败（含「节点」字样，服务端原样返回给前端）
  const last = errors.at(-1)
  throw Error('生图生成 节点异常：连续 3 次未通过整体校验，请调整要求后重试。' + (last?.summary ? '（最后一次校验：' + last.summary + '）' : ''))
}
