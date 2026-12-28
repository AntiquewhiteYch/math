/**
 * AI 裁判：独立的模型调用，按 evals/judge_prompt.md 的七维度合格标准给每条「出题结果」打分。
 * 和流水线内的 validate / image_validate 自检不同：这是评测专用 Rubric（评最终结果、不参与流程决策）。
 * 生图题会把配图渲染成 PNG 一起发给视觉模型看（与教师看到的一致）。
 * 返回 {dimensions, overall_verdict, summary, usage, ms}，或 {error, usage, ms}。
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
    }
  }
  const images = [originalPng, figurePng].filter(Boolean)
  const userContent = images.length
    ? [{type: 'text', text: JSON.stringify(input)}, ...images.map(url => ({type: 'image_url', image_url: {url}}))]
    : JSON.stringify(input)
  let lastErr = ''
  let usage = null // 两次尝试（含 Schema 不通过重试）累计
  const started = Date.now()
  for (let i = 0; i < 2; i++) {
    try {
      const text = await chat([
        {role: 'system', content: prompt + '\n只输出一个符合下方 Schema 的 JSON 对象，不要代码块和解释。JSON Schema ' + JSON.stringify(schema)},
        {role: 'user', content: userContent}
      ], {image: images.length > 0, onUsage: u => { usage = addUsage(usage, u) }})
      const v = JSON.parse(fixLatexEscapes(text.replace(/^```(json)?|\s*```\s*$/g, '').trim()))
      if (validate(v)) return {...v, usage, ms: Date.now() - started}
      lastErr = 'Schema 不通过：' + (validate.errors || []).map(x => (x.instancePath || '/') + ' ' + x.message).join('；')
    } catch (e) {
      lastErr = e.message || String(e)
    }
  }
  return {error: lastErr, usage, ms: Date.now() - started}
}
