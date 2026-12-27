/**
 * 工作流关键位置索引（在文件内搜索方括号标记即可跳转）
 * [加载]   文本流程五个节点（analyze / strategy / generate / validate / intent）的 Prompt / Schema / Ajv 校验器；生图流程两个节点在 image-flow.mjs 加载
 * [单节点] provider()：一次模型调用 = 执行一个节点的全部工作（共享设施在 nodes.mjs）
 * [决策]   decision()：校验结果 → pass / warn / block 三档；关键项含数学正确性、核心考点、题型、关键考查能力、题目完整性
 * [重试]   ask()：单节点 Schema 不通过或调用异常，最多再试 1 次（共享设施在 nodes.mjs）
 * [复用]   调整时前端带回已有 analysis，校验通过则跳过 analyze 调用
 * [节点1]  原题识别与分析（唯一接收图片的节点）；识别不完整或多道独立题目（multiple）时停止，多题提示裁剪成单题或只输入其中一道题
 * [意图]   调用 intent 节点：自由输入时判断意图（adjust / fix_variant / fix_original / unclear）+ 整理有效要求 effective_requests；没有自由输入但要求 ≥2 条时只整理要求；失败兜底 adjust / 原始请求；fix_original 带反馈重新分析原题再生成；unclear 提示澄清不生成
 * [生图分支] 分析判定需要配图（needs_image）时：strategy 只选一次，随后交给独立的生图流程（image-flow.mjs：生图生成 → 渲染 PNG → 视觉整体校验，最多 3 轮，第 3 次仍不通过抛错）
 * [循环]   策略 → 生成 → 校验，最多 3 轮（仅文本流程）
 * [节点2]  变式策略决策（仅 redo 时重跑；fix_variant 第一轮沿用上一版策略）
 * [节点3]  变式题生成（重新生成 / 带上一版题目修正）
 * [节点4]  独立质量校验
 * [回退]   未通过时累积错误，决定下一轮只修正还是重选策略
 * [兜底]   3 轮都没 pass：中间有过 warn 就退回最近一次 warn 那版（带提示展示）；全是 block 才拦截
 */
import {loadNodes, makeProvider, makeAsk, imgMeta} from './nodes.mjs'
import {runImageFlow, checkImageQuestion} from './image-flow.mjs'

// [加载] 文本流程五个节点的 Prompt + JSON Schema；Ajv 编译校验器。生图流程两个节点由其独立模块加载
const nodes = loadNodes(['analyze', 'strategy', 'generate', 'validate', 'intent'])

const STAGE_LABELS = {
  analyze: '识别与分析原题',
  strategy: '选择变式策略',
  generate: '生成变式题',
  validate: '独立校验',
  intent: '理解调整要求'
}
const MULTI_QUESTION_NOTICE = '检测到多道独立题目，请裁剪成一道题后重新上传，或在输入框中只输入其中一道题（同一道题的多个小问可以一起保留）。'

/** [单节点] 调用模型执行一个节点：拼系统提示（Prompt + Schema）→ 等模型返回 → 解析 JSON */
export const provider = makeProvider(nodes)

/** [决策] 根据校验结果决定：pass 通过 / warn 放行但提醒复核 / block 拦截 */
export function decision(v) {
  const c = v.checks
  // 任一关键项（数学正确性 / 核心考点一致性 / 题型一致性 / 关键考查能力一致性 / 题目完整性）未通过、出现 critical、或属于关键失败类型 → 拦截
  if (
    [c.mathematical_correctness, c.core_knowledge_consistency, c.question_type_consistency, c.key_ability_consistency, c.question_completeness].some(x => x.status != 'pass' || x.severity != 'none') ||
    Object.values(c).some(x => x.severity == 'critical') ||
    ['mathematical_error', 'core_knowledge_deviation', 'question_type_deviation', 'key_ability_deviation', 'incomplete_or_ambiguous'].includes(v.failure_type)
  ) return 'block'
  // 全部校验项 pass、overall pass、display、failure_type=none → 通过
  if (Object.values(c).every(x => x.status == 'pass' && x.severity == 'none') && v.overall_result == 'pass' && v.display_decision == 'display' && v.failure_type == 'none') return 'pass'
  // 仅变式有效性 / 难度合理性未通过，且失败类型属于这两类 → 放行但提醒复核；其余一律拦截
  return [c.variation_effectiveness, c.difficulty_alignment].some(x => x.status != 'pass') && ['none', 'variation_insufficient', 'difficulty_mismatch', 'multiple_issues'].includes(v.failure_type) ? 'warn' : 'block'
}

/** 完整流程：分析 → 策略 → 生成 → 校验，最多 3 轮。onEvent 记录全过程事件（每节点尝试、每轮决策、重试/回退、异常），默认不记录。
 *  传入有效 analysis（前端带回的已有原题分析）时跳过 analyze 调用直接复用；intent 节点整理有效要求，feedbackKind=free 时判断意图并路由。
 *  previous（{strategy, question}）是上一版变式题的结果：fix_variant 复用策略和题目，adjust 第一轮作为参考传入 generate，intent 也用它做上下文。 */
export async function run({text, image, requests = [], analysis: prior, feedbackKind, previous}, call = null, progress = () => {}, onEvent = () => {}) {
  const emit = (type, data = {}) => {
    try { onEvent({type, ...data}) } catch {}
  }
  // call 只接受注入（测试/联调用假实现）；未注入时用本文件的 provider（只认识文本流程的 5 个节点）。
  // 生图流程有自己的 provider，因此把原始 call 传给它，由其内部决定用注入还是自己的 provider。
  const callNode = call || provider
  const started = Date.now()
  // intent 节点整理后的有效要求（去掉互相矛盾的旧要求）；未调用或失败时保持原始 requests。随结果返回前端存回
  let effectiveRequests = requests
  const finish = result => {
    const out = {...result, requests: effectiveRequests}
    emit('run:end', {ms: Date.now() - started, result: out})
    return out
  }
  // 复用条件：通过 analyze Schema 校验，且识别完整、有题干、有核心考点；不合法就回退到重新分析
  const reuse = prior && nodes.analyze.check(prior) && prior.recognition_status == 'complete' && prior.question_text.trim() && prior.core_knowledge.length ? prior : null
  // 上一版结果：策略按 VariantStrategy 校验；题目按文本版 VariantQuestion 或生图版 ImageVariantQuestion 校验，不合法就不用于意图路由与修正
  const prevStrategy = previous?.strategy && nodes.strategy.check(previous.strategy) ? previous.strategy : null
  const prevQuestion = previous?.question && nodes.generate.check(previous.question) ? previous.question : null
  const prevImageQuestion = previous?.question && checkImageQuestion(previous.question) ? previous.question : null
  emit('run:start', {input: {text, requests, image: imgMeta(image), ...(reuse ? {reusedAnalysis: true} : {}), ...(feedbackKind ? {feedbackKind} : {})}})
  try {
    // [重试] 单节点调用：Schema 不通过或调用异常时最多重试一次（共 2 次机会），仍失败则抛错
    const ask = makeAsk({nodes, labels: STAGE_LABELS, call: callNode, progress, emit})
    // [节点1] 原题识别与分析：图片只在这里传给模型，后续节点只用识别出的文本；调整要求等场景直接复用带回的 analysis
    let analysis = reuse
    if (analysis) {
      emit('analysis:reused', {output: analysis})
    } else {
      analysis = await ask('analyze', {text}, image)
      // [节点1] 明显是多道独立题目：不合并分析，请教师裁剪成单题或只输入其中一道题
      if (analysis.recognition_status === 'multiple') {
        emit('stop', {reason: 'multiple_questions', analysis})
        return finish({analysis, notice: MULTI_QUESTION_NOTICE})
      }
      // [节点1] 识别不完整 / 没有题目 / 没有核心考点 → 直接停止，要求教师修正原题
      if (analysis.recognition_status != 'complete' || !analysis.question_text.trim() || !analysis.core_knowledge.length) {
        emit('stop', {reason: 'recognition_incomplete', analysis})
        return finish({analysis, notice: '请修正原题后再提交。' + analysis.uncertainties.join(' ')})
      }
    }
    // [意图] 自由输入时调用 intent 节点判断意图并整理有效要求；没有自由输入但要求 ≥2 条时也调用，只整理要求（不判意图）；仅 1 条时直接使用
    let intent = 'adjust', intentSource = requests.length ? (feedbackKind === 'preset' ? 'preset' : 'default') : 'none', classified = null, intentReason = ''
    const classify = requests.length > 0 && feedbackKind === 'free'
    if (classify || requests.length >= 2) {
      if (classify) intentSource = 'model'
      try {
        const r = await ask('intent', {
          latest: classify ? requests[requests.length - 1] : null,
          requests,
          original: analysis.question_text,
          previous: (prevQuestion || prevImageQuestion) ? {question_text: (prevQuestion || prevImageQuestion).question_text, answer: (prevQuestion || prevImageQuestion).answer} : null
        })
        // 归并结果只在数量不变多时采用，避免模型凭空新增要求；否则保留原始 requests
        if (Array.isArray(r.effective_requests) && r.effective_requests.length <= requests.length) effectiveRequests = r.effective_requests
        if (classify) {
          classified = r.intent
          intentReason = r.reason
          // unclear 保持原样 → 下方提示澄清不生成；只有 fix_variant 缺上一版结果时才降级为 adjust
          intent = r.intent === 'fix_variant' && !(prevStrategy && (prevQuestion || prevImageQuestion)) ? 'adjust' : r.intent
        }
      } catch (e) {
        if (classify) {
          intentSource = 'fallback'
          intentReason = e.message // 分类失败不让请求失败，回退按调整方向处理，要求用原始列表
        }
      }
    }
    const merged = JSON.stringify(effectiveRequests) !== JSON.stringify(requests)
    if (requests.length) emit('intent', {intent, source: intentSource, ...(classified && classified !== intent ? {classified} : {}), ...(intentReason ? {reason: intentReason} : {}), ...(merged ? {effective: effectiveRequests} : {})})
    // [意图] 不明确：不自动生成，请教师补充说明；保留上一版结果
    if (intent === 'unclear') {
      emit('stop', {reason: 'unclear'})
      return finish({analysis, ...(prevStrategy ? {strategy: prevStrategy} : {}), ...(prevQuestion || prevImageQuestion ? {question: prevQuestion || prevImageQuestion} : {}), notice: '没太理解这条调整要求，请再说具体一点（例如：换个场景 / 提高难度 / 不要用二次函数 / 答案不对 / 原题识别错了）。', clarify: true})
    }
    // [意图] 指出原题有误：带上教师反馈重新分析原题（不沿用旧分析），校验完整后再按新分析重新选策略、生成、校验
    if (intent === 'fix_original') {
      analysis = await ask('analyze', {text, feedback: requests[requests.length - 1], previous: analysis}, image)
      if (analysis.recognition_status === 'multiple') {
        emit('stop', {reason: 'multiple_questions', analysis})
        return finish({analysis, notice: MULTI_QUESTION_NOTICE})
      }
      if (analysis.recognition_status != 'complete' || !analysis.question_text.trim() || !analysis.core_knowledge.length) {
        emit('stop', {reason: 'recognition_incomplete', analysis})
        return finish({analysis, notice: '请修正原题后再提交。' + analysis.uncertainties.join(' ')})
      }
    }
    // 后续三个节点共享的上下文：原题分析 + 有效要求（intent 归并后）+ 本轮内纠错记录（校验失败结果）
    const context = {analysis, requests: effectiveRequests, errors: []}
    // [生图分支] 分析判定需要配图的题：strategy 只选一次，随后交给独立的生图流程（生成 → 渲染 PNG → 视觉整体校验，最多 3 轮），文本循环不参与
    if (analysis.needs_image) {
      const branchStrategy = intent === 'fix_variant' && prevStrategy ? prevStrategy : await ask('strategy', context, undefined, null)
      const out = await runImageFlow({
        analysis,
        strategy: branchStrategy,
        requests: effectiveRequests,
        previous: prevImageQuestion,
        mode: intent === 'fix_variant' && prevImageQuestion ? '修正' : '重新生成',
        image,
        call, // 未注入时为 null，生图流程内部回落到自己的 provider
        progress,
        onEvent
      })
      return finish(out)
    }
    let strategy, question, redo = true
    // [意图] fix_variant：沿用上一版策略和题目，第一轮直接按「修正」处理（redo=false 跳过 strategy）
    if (intent === 'fix_variant') {
      strategy = prevStrategy
      question = prevQuestion
      redo = false
    } else if (intent === 'adjust' && prevQuestion) {
      // [意图] adjust：第一轮把上一版题目作为 previous 参考（mode 仍为「重新生成」），让模型知道上一版是什么
      question = prevQuestion
    }
    // [循环] 生成 → 校验，最多 3 轮；redo=true 表示下一轮要重新选策略
    let warnFallback = null // 最近一次 warn 的结果：3 轮都没 pass 时退回它（带提示展示），不整单拦截
    for (let i = 0; i < 3; i++) {
      const round = i + 1
      emit('round:start', {round, redo})
      // [节点2] 变式策略决策：仅在 redo 时重跑，局部修正沿用上一轮策略
      if (redo) strategy = await ask('strategy', context, undefined, round)
      // [节点3] 变式题生成：第 1 轮需要重选策略时 mode=重新生成（adjust 时 previous 仅作参考）；其余轮次（修正轮、重选策略后的第 3 轮、fix_variant 首轮）一律 mode=修正，带上上一版题目，避免丢掉接近正确的上一版重新换数据踩坑
      question = await ask('generate', {...context, strategy, previous: question, mode: i === 0 && redo ? '重新生成' : '修正'}, undefined, round)
      // [节点4] 独立质量校验：输入原题/分析/策略/生成的题目，关键项不确定判失败
      const v = await ask('validate', {...context, strategy, question}, undefined, round)
      const status = decision(v)
      emit('decision', {round, status, validation: v})
      // [回退] 记录最近一次 warn 结果：3 轮都没 pass 时退回它（带提示展示），不整单拦截
      if (status == 'warn') warnFallback = {round, strategy, question, summary: v.summary}
      // [决策] pass 立即返回；第 3 轮仍为 warn 则带复核提示放行
      if (status == 'pass' || (i === 2 && status == 'warn')) {
        return finish({analysis, strategy, question, notice: status == 'warn' ? '请复核变式或难度。' + v.summary : ''})
      }
      // [回退] 未通过：把本轮校验结果记入 errors，带着历史错误进入下一轮
      context.errors.push(v)
      // [回退] 第 2 次失败强制重选策略；核心考点 / 题型 / 关键考查能力偏离或变式无效也要重选策略，否则只做修正
      redo = i === 1 || ['core_knowledge_consistency', 'question_type_consistency', 'key_ability_consistency', 'variation_effectiveness'].some(k => v.checks[k].status != 'pass')
      if (i < 2) emit('retry', {round, nextRound: round + 1, redo, errors: context.errors.length})
    }
    // [兜底] 3 轮都没 pass：中间有过 warn 就退回最近一次 warn 那版（带提示展示）
    if (warnFallback) {
      emit('fallback', {reason: 'use_warn', round: warnFallback.round, errors: context.errors.length})
      return finish({analysis, strategy: warnFallback.strategy, question: warnFallback.question, notice: `后续尝试未通过，已回退到第 ${warnFallback.round} 轮结果，请复核变式或难度。` + warnFallback.summary})
    }
    // [兜底] 3 轮全是 block：拦截题目，不返回 question，只提示教师调整要求后重试
    emit('fallback', {reason: 'max_rounds', errors: context.errors.length})
    return finish({analysis, notice: '关键检查未通过，已拦截题目。请调整要求后重试。'})
  } catch (e) {
    emit('run:error', {ms: Date.now() - started, error: e.message})
    throw e
  }
}
