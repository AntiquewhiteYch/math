/**
 * 样本整理：把一次 run 的事件/结果整理成评测样本（流程指标 + 给裁判/复核用的题目数据）。
 * 不做规则比对——质量结论全部交给 AI 裁判（judge.mjs）；这里只记录事实：出没出题、轮数、耗时、节点调用数、token 用量、停止/异常原因。
 * 支持多阶段样本（首次提交 + 多轮调整/原题编辑）：每个 stage 单独保留原题、要求、结果，供逐轮裁判与复核。
 */
import {addUsage} from '../../server/deepseek.mjs'

/** 汇总一次 run 内所有节点调用的 usage（来自 node:end 事件；模型未返回 usage 时为 null） */
function usageOfRun(run) {
  let total = null
  for (const e of run?.events || []) {
    if (e.type === 'node:end' && e.usage) total = addUsage(total, e.usage)
  }
  return total
}

/** 按内部轮次拆分一次 run 的 token：round=null 为循环外节点（analyze / intent 等），round=1/2/3 为「策略→生成→校验」各轮（含该轮重试） */
function roundTokensOf(run) {
  const map = new Map()
  for (const e of run?.events || []) {
    if (e.type !== 'node:end' || !e.usage) continue
    const key = typeof e.round === 'number' ? e.round : 0
    if (!map.has(key)) map.set(key, {round: key || null, tokens: null, nodeCalls: 0, nodes: []})
    const x = map.get(key)
    x.tokens = addUsage(x.tokens, e.usage)
    x.nodeCalls++
    if (e.node && !x.nodes.includes(e.node)) x.nodes.push(e.node)
  }
  return [...map.values()].sort((a, b) => (a.round || 0) - (b.round || 0))
}

function extract({events, result}) {
  const decisions = (events || []).filter(e => e.type === 'decision')
  const stop = (events || []).find(e => e.type === 'stop')
  return {
    stop: stop?.reason || null,
    decisions,
    nodeCalls: (events || []).filter(e => e.type === 'node:start').length,
    delivered: !!result?.question,
    requests: result?.requests || [],
    question: result?.question || null,
    strategy: result?.strategy || null,
    analysis: result?.analysis || null,
    notice: result?.notice || null
  }
}

const condenseAnalysis = a => a && {
  question_text: a.question_text,
  recognition_status: a.recognition_status,
  uncertainties: a.uncertainties,
  question_type: a.question_type,
  core_knowledge: a.core_knowledge,
  difficulty: a.difficulty,
  original_answer: a.original_answer,
  original_explanation: a.original_explanation,
  solution_approach: a.solution_approach,
  needs_image: a.needs_image
}

const condenseStrategy = s => s && {
  target_difficulty: s.target_difficulty,
  selected_strategies: s.selected_strategies,
  reason: s.reason
}

const condenseQuestion = q => q && {
  question_text: q.question_text,
  answer: q.answer,
  explanation: q.explanation,
  applied_strategies: q.applied_strategies,
  figure: q.figure && {description: q.figure.description, svg: q.figure.svg}
}

/** 兼容旧 raw 格式（first + feedback）与新的多阶段 stages 格式 */
function normalizeStages(c, raw) {
  if (Array.isArray(raw.stages)) return raw.stages
  const out = []
  if (raw.first) out.push({action: 'initial', originalText: c.text || '', imagePath: c.image || '', requestsSent: [], previousQuestion: null, ...raw.first})
  if (raw.feedback) out.push({
    action: 'feedback', feedback: c.feedback, feedbackKind: c.feedbackKind || 'free',
    originalText: c.text || '', imagePath: c.image || '',
    requestsSent: Array.isArray(c.feedback) ? c.feedback : [], previousQuestion: raw.first?.result?.question || null,
    ...raw.feedback
  })
  return out
}

/** 打分一个样本：流程指标取最后一次成功提交的结果，同时保留每个 stage 的明细供逐轮裁判 */
export function scoreSample(c, sample) {
  const rawStages = normalizeStages(c, sample)
  const condensed = rawStages.map((st, index) => {
    const e = extract(st)
    return {
      index,
      action: st.action || 'initial',
      feedback: st.feedback ?? null,
      edit: st.edit ?? null,
      feedbackKind: st.feedbackKind || null,
      originalText: st.originalText ?? c.text ?? '',
      imagePath: st.imagePath ?? (st.action === 'edit' ? '' : c.image || ''),
      requestsSent: st.requestsSent || [],
      previousQuestion: condenseQuestion(st.previousQuestion),
      delivered: e.delivered,
      stop: e.stop,
      rounds: e.decisions.length,
      firstRoundPass: e.decisions[0]?.status === 'pass',
      nodeCalls: e.nodeCalls,
      tokens: usageOfRun(st),
      roundTokens: roundTokensOf(st),
      ms: st.ms ?? null,
      notice: e.notice,
      error: st.error || null,
      requests: e.requests,
      analysis: condenseAnalysis(e.analysis),
      strategy: condenseStrategy(e.strategy),
      question: condenseQuestion(e.question)
    }
  })
  const usable = rawStages.filter(st => st.result)
  const targetRaw = usable.length ? usable[usable.length - 1] : rawStages[rawStages.length - 1]
  const target = extract(targetRaw || {})
  const targetStage = condensed[rawStages.indexOf(targetRaw)] || condensed[condensed.length - 1] || {}
  const firstRaw = rawStages[0] || {}
  const later = rawStages.slice(1)
  const firstMs = firstRaw.ms ?? null
  const feedbackMs = later.length ? later.reduce((a, st) => a + (st.ms || 0), 0) : null
  let tokens = null
  for (const st of rawStages) tokens = addUsage(tokens, usageOfRun(st))
  const totalNodeCalls = condensed.reduce((a, st) => a + st.nodeCalls, 0)

  return {
    caseId: c.id,
    repeat: sample.repeat,
    category: c.category || '',
    behaviorCase: !!c.behavior,
    // 边界用例且没有后续操作（如 E02–E04）：预期就是不出题、由行为裁判判定
    expectStop: !!(c.behavior && !(Array.isArray(c.turns) && c.turns.length)),
    originalText: targetStage.originalText ?? '',
    imagePath: targetStage.imagePath ?? '',
    reference: c.reference || '',
    acceptance: c.acceptance || '',
    delivered: target.delivered,
    stop: target.stop,
    rounds: target.decisions.length,
    stageCount: rawStages.length,
    firstRoundPass: target.decisions[0]?.status === 'pass',
    nodeCalls: totalNodeCalls,
    firstMs,
    feedbackMs,
    tokens,
    notice: target.notice,
    error: targetRaw?.error || null,
    feedbackRound: rawStages.length > 1 && targetRaw !== firstRaw,
    requests: target.requests,
    analysis: condenseAnalysis(target.analysis),
    strategy: condenseStrategy(target.strategy),
    question: condenseQuestion(target.question),
    stages: condensed
  }
}
