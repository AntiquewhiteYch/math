/**
 * 评测跑批：调用与线上同一条 run() 路径，通过 onEvent 收集全过程事件。
 * 每个样本 = 一次 run()（首次生成）+ 可选的一次调整轮（模拟前端 go(r, kind)）。
 * 注意：真实模型调用，生图题开思考单条约 2–5 分钟。
 */
import {readFileSync} from 'node:fs'
import {run} from '../../server/workflow.mjs'

/** 读图片转 data URL（与前端提交格式一致；HTTP 层的格式校验这里不经过） */
export function imageDataUrl(path) {
  const buf = readFileSync(path)
  const mime = path.endsWith('.png') ? 'image/png' : path.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
  return `data:${mime};base64,${buf.toString('base64')}`
}

/** 一次请求：完整跑一个 run（文本流程 / 生图流程 / 提前停止）。call 留空走真实 provider。 */
async function runOnce({text = '', image = '', requests = [], feedbackKind, analysis, previous}) {
  const events = []
  const started = Date.now()
  let result = null, error = null
  try {
    result = await run({text, image, requests, analysis, feedbackKind, previous}, null, () => {}, e => events.push(e))
  } catch (e) {
    error = e.message || String(e)
  }
  return {events, result, error, ms: Date.now() - started}
}

/** 一条 case 的样本：首次生成；若配了 feedback 且首轮出了题，再带 analysis/previous 跑调整轮（和前端行为一致） */
export async function runCase(c, {repeat = 1} = {}) {
  const img = () => c.image ? imageDataUrl(c.image) : ''
  const samples = []
  for (let i = 0; i < repeat; i++) {
    const started = Date.now()
    const first = await runOnce({text: c.text || '', image: img()})
    let feedback = null
    if (first.result?.question && Array.isArray(c.feedback) && c.feedback.length) {
      feedback = await runOnce({
        text: first.result.analysis.question_text,
        image: img(),
        requests: c.feedback,
        feedbackKind: c.feedbackKind || 'free',
        analysis: first.result.analysis,
        previous: {strategy: first.result.strategy, question: first.result.question}
      })
    }
    samples.push({caseId: c.id, repeat: i + 1, ms: Date.now() - started, first, feedback})
  }
  return samples
}
