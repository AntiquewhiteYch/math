/**
 * 样本整理：把一次 run 的事件/结果整理成评测样本（流程指标 + 给裁判/复核用的题目数据）。
 * 不做规则比对——质量结论全部交给 AI 裁判（judge.mjs）；这里只记录事实：出没出题、轮数、耗时、节点调用数、token 用量、停止/异常原因。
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

function extract({events, result}) {
  const decisions = events.filter(e => e.type === 'decision')
  const stop = events.find(e => e.type === 'stop')
  return {
    stop: stop?.reason || null,
    decisions,
    nodeCalls: events.filter(e => e.type === 'node:start').length,
    delivered: !!result?.question,
    requests: result?.requests || [],
    question: result?.question || null,
    strategy: result?.strategy || null,
    analysis: result?.analysis || null,
    notice: result?.notice || null
  }
}

/** 打分一个样本：有调整轮且出了结果就取调整轮（教师看到的最终版本），否则取首次轮 */
export function scoreSample(c, sample) {
  const target = sample.feedback?.result?.question ? sample.feedback : sample.first
  const t = extract(target)
  return {
    caseId: c.id,
    repeat: sample.repeat,
    category: c.category || '',
    originalText: c.text || '',
    imagePath: c.image || '',
    delivered: t.delivered,
    stop: t.stop,
    rounds: t.decisions.length,
    firstRoundPass: t.decisions[0]?.status === 'pass',
    nodeCalls: t.nodeCalls,
    firstMs: sample.first?.ms ?? null,
    feedbackMs: sample.feedback?.ms ?? null,
    tokens: addUsage(usageOfRun(sample.first), usageOfRun(sample.feedback)),
    notice: t.notice,
    error: target.error,
    feedbackRound: target === sample.feedback,
    requests: t.requests,
    analysis: t.analysis && {
      question_text: t.analysis.question_text,
      question_type: t.analysis.question_type,
      core_knowledge: t.analysis.core_knowledge,
      difficulty: t.analysis.difficulty,
      original_answer: t.analysis.original_answer,
      original_explanation: t.analysis.original_explanation,
      solution_approach: t.analysis.solution_approach,
      needs_image: t.analysis.needs_image
    },
    strategy: t.strategy && {
      target_difficulty: t.strategy.target_difficulty,
      selected_strategies: t.strategy.selected_strategies,
      reason: t.strategy.reason
    },
    question: t.question && {
      question_text: t.question.question_text,
      answer: t.question.answer,
      explanation: t.question.explanation,
      applied_strategies: t.question.applied_strategies,
      figure: t.question.figure && {description: t.question.figure.description, svg: t.question.figure.svg}
    }
  }
}
