/**
 * 评测跑批：调用与线上同一条 run() 路径，通过 onEvent 收集全过程事件。
 * 每个样本模拟教师从首次提交到结束的完整操作序列（与 src/App.tsx 行为一致）：
 *   - 首次提交：text / image
 *   - turns 里的 feedback：调整要求（preset 按槽位覆盖 / free 追加，最多 6 条），复用 analysis，带上一版 previous
 *   - turns 里的 edit：修改原题文字（前端编辑输入框会清空 requests / result / recognized / image），重新分析
 * 每次提交记为 stage，按顺序检查（多轮任务每一轮都对应一个 stage）。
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

// 与 src/App.tsx 一致：快捷按钮按槽位覆盖（提高难度/恢复基础互斥），自由输入追加（连续重复不记），最多保留 6 条
const MAX_REQUESTS = 6
const PRESET_SLOTS = {
  提高难度: ['提高难度', '恢复基础'],
  恢复基础: ['提高难度', '恢复基础'],
  换个场景: ['换个场景']
}
export function nextRequests(prev, r, kind) {
  if (!r) return prev
  let next = [...prev]
  if (kind === 'preset') {
    const same = PRESET_SLOTS[r] || [r]
    next = next.filter(v => !same.includes(v))
  } else if (next[next.length - 1] === r) {
    return prev // 连续重复的自由输入不重复记
  }
  next.push(r)
  return next.slice(-MAX_REQUESTS)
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

/**
 * 一条 case 的样本：按 actions 依次提交，每个 action 跑一次 run，返回 stages 列表。
 * action = {feedback, feedbackKind?} 调整（仅当前出了题时可用，同前端）
 *        | {edit} 修改原题并清空旧要求/旧结果（同前端 onChange）
 * 兼容旧格式：case.feedback 数组视为一次调整，requests 直接使用该数组。
 */
export async function runCase(c, {repeat = 1} = {}) {
  const actions = Array.isArray(c.turns) ? c.turns
    : (Array.isArray(c.feedback) && c.feedback.length ? [{feedback: c.feedback, feedbackKind: c.feedbackKind || 'free'}] : [])
  const samples = []
  for (let i = 0; i < repeat; i++) {
    const started = Date.now()
    // 模拟前端 task 状态（recognized 单独记，与 App.tsx 一致）
    let state = {text: c.text || '', imagePath: c.image || '', requests: [], recognized: '', result: null}
    const stages = []

    async function doRun(action, extra = {}) {
      const originalText = state.text
      const imagePath = state.imagePath
      const sentText = state.recognized || state.text
      const payload = {
        text: sentText,
        image: imagePath ? imageDataUrl(imagePath) : '',
        requests: [...(extra.requests || state.requests)],
        feedbackKind: extra.feedbackKind,
        analysis: state.result?.analysis,
        previous: state.result ? {strategy: state.result.strategy, question: state.result.question} : undefined
      }
      const rec = await runOnce(payload)
      const stage = {
        action,
        ...(extra.feedback != null ? {feedback: extra.feedback} : {}),
        ...(extra.edit != null ? {edit: extra.edit} : {}),
        ...(action === 'feedback' ? {feedbackKind: payload.feedbackKind} : {}),
        originalText,
        imagePath,
        sentText,
        requestsSent: payload.requests,
        previousQuestion: payload.previous?.question || null,
        ...rec
      }
      stages.push(stage)
      // 与 App.go 成功分支一致：更新 recognized / requests / result；异常时不保存，状态保持上一版
      if (!rec.error) {
        const result = rec.result || {}
        const recognized = result.analysis?.recognition_status === 'complete' && result.analysis.question_text ? result.analysis.question_text : state.recognized
        const requests = Array.isArray(result.requests) ? result.requests : payload.requests
        if (result.clarify) {
          // 意图不明确：不把这条反馈记进 requests
          state = {...state, recognized, result}
        } else {
          state = {...state, requests, recognized, result}
        }
      }
    }

    await doRun('initial')

    for (const a of actions) {
      if (a.feedback != null) {
        // 前端只有出了题才显示调整入口；前序未出题则后续调整不执行
        if (!state.result?.question) break
        const kind = a.feedbackKind || 'free'
        const requests = Array.isArray(a.feedback) ? a.feedback : nextRequests(state.requests, a.feedback, kind)
        await doRun('feedback', {feedback: a.feedback, feedbackKind: kind, requests})
      } else if (a.edit != null) {
        // 前端编辑原题输入框：save({...init, text}) —— 清空 requests / result / recognized / image，然后重新提交
        state = {text: a.edit, imagePath: '', requests: [], recognized: '', result: null}
        await doRun('edit', {edit: a.edit})
      }
    }

    samples.push({caseId: c.id, repeat: i + 1, ms: Date.now() - started, stages})
  }
  return samples
}
