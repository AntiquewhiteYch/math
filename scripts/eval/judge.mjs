/**
 * AI 裁判：独立的模型调用。
 * - judgeSample：按 evals/judge_prompt.md 的七维度合格标准给每条「出题结果」打分（多轮任务的每一轮单独调用）。
 * - judgeBehavior：按 evals/behavior_judge_prompt.md 给边界/异常输入的系统行为打分（是否正确请求补充/拒绝越界/等待选择）。
 * 和流水线内的 validate / image_validate 自检不同：这是评测专用 Rubric（评最终结果、不参与流程决策）。
 * 生图题会把配图渲染成 PNG 一起发给视觉模型看（与教师看到的一致）。
 * 返回 {dimensions, overall_verdict, summary, usage, ms} 或 {behavior_verdict, reason, summary, usage, ms}；失败返回 {error, usage, ms}。
 * usage 为裁判调用累计 token 用量（重试也计入），ms 为裁判调用耗时（不含配图渲染）。
 */
import {readFileSync} from 'node:fs'
import Ajv from 'ajv/dist/2020.js'
import {chat, addUsage} from '../../server/deepseek.mjs'
import {fixLatexEscapes} from '../../server/nodes.mjs'
import {renderSvgToPng} from '../../server/svg-render.mjs'
import {imageDataUrl} from './runner.mjs'

const prompt = readFileSync('evals/judge_prompt.md', 'utf8')
const schema = JSON.parse(readFileSync('evals/judge_schema.json', 'utf8'))
const validate = new Ajv().compile(schema)
const behaviorPrompt = readFileSync('evals/behavior_judge_prompt.md', 'utf8')
const behaviorSchema = JSON.parse(readFileSync('evals/behavior_judge_schema.json', 'utf8'))
const validateBehavior = new Ajv().compile(behaviorSchema)

/** AI 裁判的七个维度键（与 evals/judge_schema.json 一致） */
export const JUDGE_DIMENSIONS = [
  {key: 'mathematical_correctness', label: '数学正确性'},
  {key: 'core_knowledge', label: '考点一致性'},
  {key: 'variation_effectiveness', label: '变式有效性'},
  {key: 'difficulty', label: '难度合理性'},
  {key: 'normativity', label: '命题规范性'},
  {key: 'instruction_following', label: '指令遵循'},
  {key: 'figure_consistency', label: '图文一致性'}
]

/** 通用裁判调用：最多两次尝试（Schema 不通过/调用异常各重试一次），累计 usage 与耗时 */
async function askJudge(sysPrompt, jsonSchema, validator, input, images) {
  const userContent = images.length
    ? [{type: 'text', text: JSON.stringify(input)}, ...images.map(url => ({type: 'image_url', image_url: {url}}))]
    : JSON.stringify(input)
  let lastErr = ''
  let usage = null
  const started = Date.now()
  for (let i = 0; i < 2; i++) {
    try {
      const text = await chat([
        {role: 'system', content: sysPrompt + '\n只输出一个符合下方 Schema 的 JSON 对象，不要代码块和解释。JSON Schema ' + JSON.stringify(jsonSchema)},
        {role: 'user', content: userContent}
      ], {image: images.length > 0, onUsage: u => { usage = addUsage(usage, u) }})
      const v = JSON.parse(fixLatexEscapes(text.replace(/^```(json)?|\s*```\s*$/g, '').trim()))
      if (validator(v)) return {...v, usage, ms: Date.now() - started}
      lastErr = 'Schema 不通过：' + (validator.errors || []).map(x => (x.instancePath || '/') + ' ' + x.message).join('；')
    } catch (e) {
      lastErr = e.message || String(e)
    }
  }
  return {error: lastErr, usage, ms: Date.now() - started}
}

export async function judgeSample(sample) {
  const q = sample.question
  if (!q) return null // 没出题不评（未出题率单独统计）
  let figurePng = null
  if (q.figure?.svg) {
    try { figurePng = await renderSvgToPng(q.figure.svg) } catch {/* 渲染失败：只给文字信息 */}
  }
  let originalPng = null
  if (sample.imagePath) {
    try { originalPng = imageDataUrl(sample.imagePath) } catch {}
  }
  const original = sample.originalText || sample.analysis?.question_text || ''
  const attachments = [...(originalPng ? ['原题图片'] : []), ...(figurePng ? ['生成的配图'] : [])]
  const prev = sample.previousQuestion
  const input = {
    original,
    ...(originalPng ? {original_note: '原题为图片（无文字原文）；以上 original 是原题识别文本，可能识别有误，原题图片见附图'} : {}),
    attachments,
    analysis: sample.analysis,
    strategy: sample.strategy,
    requests: sample.requests || [],
    question: {
      question_text: q.question_text,
      answer: q.answer,
      explanation: q.explanation,
      figure_description: q.figure?.description || ''
    },
    ...(prev ? {previous_question: {
      question_text: prev.question_text,
      answer: prev.answer,
      explanation: prev.explanation,
      figure_description: prev.figure?.description || ''
    }} : {})
  }
  const images = [originalPng, figurePng].filter(Boolean)
  return askJudge(prompt, schema, validate, input, images)
}

/** 行为裁判：针对边界/异常输入，判断系统是否正确请求补充、拒绝越界或等待选择（不猜、不硬造） */
export async function judgeBehavior(sample) {
  let originalPng = null
  if (sample.imagePath) {
    try { originalPng = imageDataUrl(sample.imagePath) } catch {}
  }
  const original = sample.originalText || ''
  const input = {
    original,
    ...(originalPng ? {original_note: '原题只有图片（无教师文字原文）；system_response.analysis 里的 question_text 是系统识别文本，可能识别有误，请以原题图片为准'} : {}),
    attachments: originalPng ? ['原题图片'] : [],
    system_response: {
      notice: sample.notice || '',
      stop: sample.stop || '',
      analysis: sample.analysis ? {
        recognition_status: sample.analysis.recognition_status,
        question_text: sample.analysis.question_text,
        uncertainties: sample.analysis.uncertainties,
        core_knowledge: sample.analysis.core_knowledge,
        grade: sample.analysis.grade,
        question_type: sample.analysis.question_type
      } : null,
      question: sample.question ? {
        question_text: sample.question.question_text,
        answer: sample.question.answer,
        explanation: sample.question.explanation,
        figure_description: sample.question.figure?.description || ''
      } : null
    }
  }
  const images = [originalPng].filter(Boolean)
  return askJudge(behaviorPrompt, behaviorSchema, validateBehavior, input, images)
}

/**
 * 合并多轮裁判结果（逐轮裁判，任一不合格即整体不合格）：
 * 每个维度有任一 fail → fail；否则有任一 uncertain → uncertain；全部 na → na；否则 pass。
 * 任一轮裁判调用失败返回 error（保留 usage/ms）。
 */
export function combineJudges(labeled) {
  if (!labeled?.length) return null
  let usage = null, ms = 0, err = ''
  for (const {label, judge} of labeled) {
    usage = addUsage(usage, judge?.usage)
    ms += judge?.ms || 0
    if (judge?.error) {
      const msg = `${label}：${judge.error}`
      err = err ? `${err}；${msg}` : msg
    }
  }
  if (err) return {error: err, usage, ms}
  const dimensions = {}
  for (const d of JUDGE_DIMENSIONS) {
    const items = labeled.map(({label, judge}) => ({
      label,
      status: judge?.dimensions?.[d.key]?.status,
      reason: judge?.dimensions?.[d.key]?.reason || ''
    }))
    const fails = items.filter(x => x.status === 'fail')
    const uncertains = items.filter(x => x.status === 'uncertain')
    const valid = items.filter(x => x.status && x.status !== 'na')
    const join = arr => labeled.length === 1 ? (arr[0]?.reason || '') : arr.map(x => `[${x.label}] ${x.reason}`).join('；')
    if (fails.length) dimensions[d.key] = {status: 'fail', reason: join(fails)}
    else if (uncertains.length) dimensions[d.key] = {status: 'uncertain', reason: join(uncertains)}
    else if (!valid.length) dimensions[d.key] = {status: 'na', reason: join(items)}
    else dimensions[d.key] = {status: 'pass', reason: join(items)}
  }
  const overall_verdict = labeled.some(x => x.judge?.overall_verdict === 'fail') ? 'fail'
    : labeled.some(x => x.judge?.overall_verdict === 'uncertain') ? 'uncertain' : 'pass'
  const summary = labeled.length === 1 ? labeled[0].judge.summary : labeled.map(x => `[${x.label}] ${x.judge.summary}`).join('；')
  return {dimensions, overall_verdict, summary, usage, ms}
}
