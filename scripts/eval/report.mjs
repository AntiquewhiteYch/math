/**
 * 评测报告：summary.md（流程指标 + AI 裁判七维度 + 分轮/行为明细 + 失败分布）、review.md（人工抽样复核表）、
 * samples.jsonl（原始样本）、figures/（复核样本的生图题配图）。
 * 质量结论全部来自 AI 裁判（judge.mjs，evals/judge_prompt.md；边界用例的行为由 behavior_judge_prompt.md 判定）；这里不做规则判定。
 * 维度通过率 = pass / (pass + fail)，na / uncertain（待人工复核）不计入分母、单列。
 * 多轮任务逐轮裁判：s.judge 为各轮合并结果（任一不合格即不合格），各轮明细在 s.roundJudges。
 */
import {mkdirSync, writeFileSync, appendFileSync} from 'node:fs'
import {addUsage} from '../../server/deepseek.mjs'
import {JUDGE_DIMENSIONS} from './judge.mjs'

const pct = (p, n) => n ? (Math.round(p / n * 1000) / 10) + '%' : '—'
const mark = st => st === 'pass' ? '✓' : st === 'fail' ? '✗' : st === 'uncertain' ? '?' : (st === '-' || st === 'na') ? '·' : '?'
const behaviorMark = b => b?.error ? '异常' : b?.behavior_verdict === 'pass' ? '✓ 通过' : b?.behavior_verdict === 'uncertain' ? '? 待复核' : '✗ 未通过'
/** 一条样本的总 token（流程 + 裁判 + 行为裁判）；没有 usage 时为 null */
const totalUsage = s => addUsage(addUsage(s.tokens || null, s.judge?.usage || null), s.behavior?.usage || null)
const fmtTok = u => u ? String(u.total_tokens) : '—'
const fmtSec = ms => typeof ms === 'number' ? (ms / 1000).toFixed(0) + 's' : '—'
const fmtDur = ms => ms >= 60000 ? `${Math.floor(ms / 60000)}分${Math.round((ms % 60000) / 1000)}秒` : `${(ms / 1000).toFixed(0)}s`

/** AI 裁判的维度统计（只有出题且裁判成功的样本计入） */
function judgeStats(samples) {
  const judged = samples.filter(s => s.judge && !s.judge.error)
  const rows = JUDGE_DIMENSIONS.map(d => {
    const st = judged.map(s => s.judge.dimensions?.[d.key]?.status).filter(x => x && x !== 'na')
    const pass = st.filter(x => x === 'pass').length
    const fail = st.filter(x => x === 'fail').length
    const uncertain = st.filter(x => x === 'uncertain').length
    return {label: d.label, total: pass + fail, pass, fail, uncertain, rate: pct(pass, pass + fail)}
  })
  const overall = {pass: 0, fail: 0, uncertain: 0}
  for (const s of judged) if (overall[s.judge.overall_verdict] != null) overall[s.judge.overall_verdict]++
  return {judged: judged.length, errors: samples.filter(s => s.judge?.error).length, rows, overall, overallRate: pct(overall.pass, overall.pass + overall.fail)}
}

/** 行为裁判统计（behavior:true 的边界用例） */
function behaviorStats(samples) {
  const list = samples.filter(s => s.behavior)
  const count = v => list.filter(s => !s.behavior.error && s.behavior.behavior_verdict === v).length
  return {total: list.length, pass: count('pass'), fail: count('fail'), uncertain: count('uncertain'), errors: list.filter(s => s.behavior.error).length}
}

/** 逐条最终判定：七维度裁判（出了题的样本）+ 行为裁判（边界用例）合并，任一 fail 即 fail；没有裁判结果记 undecided */
export function sampleVerdict(s) {
  if (s.judge?.error || s.behavior?.error) return 'error'
  const vs = []
  if (s.judge) vs.push(s.judge.overall_verdict)
  if (s.behavior) vs.push(s.behavior.behavior_verdict)
  if (!vs.length) return 'undecided'
  if (vs.includes('fail')) return 'fail'
  if (vs.includes('uncertain')) return 'uncertain'
  return 'pass'
}

/** 一阶段生成结果的判定文案（用于分轮明细） */
function roundVerdictText(judge) {
  if (!judge) return '—'
  if (judge.error) return '裁判异常'
  const ov = judge.overall_verdict
  const fails = JUDGE_DIMENSIONS.filter(d => judge.dimensions?.[d.key]?.status === 'fail').map(d => d.label)
  const unc = JUDGE_DIMENSIONS.filter(d => judge.dimensions?.[d.key]?.status === 'uncertain').map(d => d.label)
  return [
    ov === 'pass' ? '✓ 通过' : ov === 'uncertain' ? '? 待复核' : '✗ 未通过',
    fails.length ? `未通过：${fails.join('、')}` : '',
    unc.length ? `待复核：${unc.join('、')}` : ''
  ].filter(Boolean).join('，')
}

/** 阶段标签（与 eval.mjs 一致：首轮 / 调整1… / 改原题后） */
export function stageLabels(stages = []) {
  let fb = 0
  return stages.map(st => {
    if (st.action === 'initial') return '首轮'
    if (st.action === 'edit') return '改原题后'
    fb++
    return `调整${fb}`
  })
}

/** 汇总所有样本 → 文本报告（也打到控制台） */
export function summarize(samples, reviewCount = samples.length) {
  const n = samples.length
  const delivered = samples.filter(s => s.delivered).length
  const firstPass = samples.filter(s => s.firstRoundPass).length
  const avg = f => Math.round(samples.reduce((a, s) => a + f(s), 0) / n)
  // 边界用例预期停止（如 E02–E04 未出题、由行为裁判判定）不等于失败，单独统计
  const expectedStops = samples.filter(s => !s.delivered && s.expectStop)
  const expectedOk = expectedStops.filter(s => s.behavior && !s.behavior.error && s.behavior.behavior_verdict === 'pass').length
  const shouldDeliver = samples.filter(s => !s.expectStop)
  const shouldDeliverOk = shouldDeliver.filter(s => s.delivered).length
  const unexpectedMiss = shouldDeliver.filter(s => !s.delivered)
  // 总体合格率：直接统计逐条结果里的最终通不通过（七维度裁判 + 行为裁判合并）
  const verdicts = samples.map(s => ({s, v: sampleVerdict(s)}))
  const overallCount = {pass: 0, fail: 0, uncertain: 0, error: 0, undecided: 0}
  for (const x of verdicts) overallCount[x.v]++
  const groupRows = [['S', '单题'], ['M', '多轮'], ['E', '边界']].map(([g, label]) => {
    const list = verdicts.filter(x => String(x.s.caseId).startsWith(g))
    if (!list.length) return null
    const pass = list.filter(x => x.v === 'pass').length
    return `${label} ${pass} / ${list.length}（${pct(pass, list.length)}）`
  }).filter(Boolean)
  const stops = {}, errors = {}
  for (const s of samples) {
    if (s.stop) stops[s.stop] = (stops[s.stop] || 0) + 1
    if (s.error) {
      const key = s.error.split('：')[0] || s.error
      errors[key] = (errors[key] || 0) + 1
    }
  }
  const j = judgeStats(samples)
  const b = behaviorStats(samples)
  const esc = v => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  const caseRows = samples.map(s => {
    const expStop = !s.delivered && s.expectStop
    const expOk = expStop && s.behavior && !s.behavior.error && s.behavior.behavior_verdict === 'pass'
    const outcome = s.delivered ? '✓ 出题' : s.error ? '✗ 异常' : expStop ? (expOk ? `✓ 预期停止（${s.stop || '—'}）` : `✗ 预期停止但行为未通过（${s.stop || '—'}）`) : s.stop ? `✗ 停止（${s.stop}）` : '✗ 未出题'
    const ov = s.judge?.overall_verdict
    const judgeCell = s.judge ? (s.judge.error ? '裁判异常' : ov === 'pass' ? '✓ 通过' : ov === 'uncertain' ? '? 待复核' : '✗ 未通过') : ''
    const behaviorCell = s.behavior ? `行为${behaviorMark(s.behavior)}` : ''
    const dimsOf = status => s.judge && !s.judge.error
      ? JUDGE_DIMENSIONS.filter(d => s.judge.dimensions?.[d.key]?.status === status).map(d => d.label).join('、')
      : ''
    const failDims = dimsOf('fail')
    const uncertainDims = dimsOf('uncertain')
    const dimCell = [failDims, uncertainDims ? `待复核：${uncertainDims}` : ''].filter(Boolean).join('；')
    const note = [
      s.judge && !s.judge.error ? s.judge.summary : (s.judge?.error || ''),
      s.behavior ? `行为：${s.behavior.error || s.behavior.summary || s.behavior.reason || ''}` : '',
      !s.judge && !s.behavior ? (s.error || s.notice || '') : ''
    ].filter(Boolean).join('；')
    const msCell = fmtSec((s.ms || 0) + (s.judge?.ms || 0) + (s.behavior?.ms || 0))
    const judgeAll = [judgeCell, behaviorCell].filter(Boolean).join(' / ') || '—'
    const stageText = s.stageCount > 1 ? `${s.rounds}（${s.stageCount}段）` : String(s.rounds)
    return `| ${esc(s.caseId)}#${s.repeat} | ${esc(s.category)} | ${outcome} | ${stageText} | ${msCell} | ${fmtTok(totalUsage(s))} | ${judgeAll} | ${esc(dimCell) || '—'} | ${esc(note) || '—'} |`
  })
  // token 汇总：流程 = 各节点调用累计；裁判 = AI 裁判调用累计（含重试；含行为裁判）
  const flowTok = samples.reduce((a, s) => addUsage(a, s.tokens || null), null)
  const judgeTok = samples.reduce((a, s) => addUsage(a, addUsage(s.judge?.usage || null, s.behavior?.usage || null)), null)
  const allTok = addUsage(flowTok, judgeTok)
  const tokSamples = samples.filter(s => totalUsage(s)).length
  const judgeMsList = samples.flatMap(s => [s.judge?.ms, s.behavior?.ms]).filter(x => typeof x === 'number')
  const avgTok = key => tokSamples ? Math.round(allTok[key] / tokSamples) : '—'
  const tokLine = allTok
    ? `- Token：平均每条 ${avgTok('total_tokens')}（输入 ${avgTok('prompt_tokens')} / 输出 ${avgTok('completion_tokens')}）　合计 ${allTok.total_tokens}（流程 ${flowTok?.total_tokens ?? 0} · 裁判 ${judgeTok?.total_tokens ?? 0}）`
    : '- Token：—（模型未返回 usage）'
  const tokPartLine = allTok
    ? `- Token 构成：流程 输入 ${flowTok?.prompt_tokens ?? 0} / 输出 ${flowTok?.completion_tokens ?? 0}；AI 裁判 输入 ${judgeTok?.prompt_tokens ?? 0} / 输出 ${judgeTok?.completion_tokens ?? 0}`
    : null
  // 时间汇总：流程（首次 + 多轮/改原题）与裁判（七维度 + 行为）分开列
  const judgeMsOf = s => (s.judge?.ms || 0) + (s.behavior?.ms || 0)
  const flowTotal = samples.reduce((a, s) => a + (s.ms || 0), 0)
  const judgeTotal = samples.reduce((a, s) => a + judgeMsOf(s), 0)
  const totalMs = flowTotal + judgeTotal
  const avgFlow = n ? flowTotal / n : 0
  const avgJudge = n ? judgeTotal / n : 0
  const avgAll = n ? totalMs / n : 0
  const slow = samples.reduce((a, s) => ((s.ms || 0) + judgeMsOf(s) > (a ? (a.ms || 0) + judgeMsOf(a) : -1) ? s : a), null)
  const slowMs = slow ? (slow.ms || 0) + judgeMsOf(slow) : 0
  // 成本：需要 .env 配置 MODEL_PRICE_INPUT / MODEL_PRICE_OUTPUT（元/百万 token），未配置时只汇总 token
  const pIn = Number(process.env.MODEL_PRICE_INPUT), pOut = Number(process.env.MODEL_PRICE_OUTPUT)
  const priced = Number.isFinite(pIn) && Number.isFinite(pOut) && (pIn > 0 || pOut > 0)
  const costOf = u => u ? ((u.prompt_tokens || 0) * pIn + (u.completion_tokens || 0) * pOut) / 1e6 : 0
  const costLine = priced
    ? `- 成本（估算；单价 输入 ¥${pIn} / 输出 ¥${pOut} 每百万 token）：合计 ¥${costOf(allTok).toFixed(2)}（流程 ¥${costOf(flowTok).toFixed(2)} · 裁判 ¥${costOf(judgeTok).toFixed(2)}）；平均每条 ¥${(costOf(allTok) / n).toFixed(3)}${delivered ? `；单道出题 ¥${(costOf(allTok) / delivered).toFixed(3)}` : ''}`
    : '- 成本：未配置模型单价（在 .env 设置 MODEL_PRICE_INPUT、MODEL_PRICE_OUTPUT，单位元/百万 token，报告按实际 token 自动估算）'
  // 分轮 / 行为裁判明细：多轮任务（逐轮裁判）与边界行为用例
  const detailLines = []
  for (const s of samples) {
    const rounds = s.roundJudges || []
    if (rounds.length > 1 || s.behavior) {
      const labels = stageLabels(s.stages)
      const segs = rounds.map(r => {
        const fb = s.stages?.[r.stageIndex]?.feedback
        const label = `${r.label}${r.action === 'feedback' && fb ? `「${fb}」` : ''}`
        return `${label} ${roundVerdictText(r.judge)}`
      })
      if (s.behavior) segs.push(`首轮行为 ${behaviorMark(s.behavior)}（${s.behavior.error || s.behavior.reason || s.behavior.summary || ''}）`)
      const stageNote = labels.length > 1 ? `（${labels.join(' → ')}）` : ''
      detailLines.push(`- ${esc(s.caseId)}#${s.repeat}${stageNote}：${esc(segs.join('；'))}`)
    }
  }
  const lines = [
    '# 评测汇总',
    '',
    '## 逐条结果（哪条过、哪条没过）',
    '',
    '| 用例 | 类别 | 出题 | 轮数 | 耗时 | Token | AI 裁判 | 未通过 / 待复核维度 | 说明 |',
    '|---|---|---|---|---|---|---|---|---|',
    ...caseRows,
    '',
    '## 流程指标',
    '',
    `- 样本数：${n}（出题 ${delivered}，出题率 ${pct(delivered, n)}）`,
    `- 总体合格率（逐条最终判定，含行为裁判）：${overallCount.pass} / ${n}（${pct(overallCount.pass, n)}）　通过 ${overallCount.pass} · 未通过 ${overallCount.fail}${overallCount.uncertain ? ` · 待复核 ${overallCount.uncertain}` : ''}${overallCount.error ? ` · 裁判异常 ${overallCount.error}` : ''}${overallCount.undecided ? ` · 未判定 ${overallCount.undecided}` : ''}`,
    ...(groupRows.length ? [`- 分组合格率：${groupRows.join(' · ')}`] : []),
    `- 边界预期停止：${expectedStops.length} 条${expectedStops.length ? `（${expectedStops.map(s => s.caseId).join('、')}；行为裁判通过 ${expectedOk}/${expectedStops.length}，不计为失败）` : ''}`,
    `- 应出题样本：${shouldDeliverOk} / ${shouldDeliver.length}${unexpectedMiss.length ? `（未出题：${unexpectedMiss.map(s => s.caseId).join('、')}）` : '（无未出题）'}`,
    `- 内部首轮校验通过（非最终合格率）：${firstPass} / ${n}（${pct(firstPass, n)}）——流程内部第一次 validate 直接 pass 的比例`,
    `- 平均轮数：${(samples.reduce((a, s) => a + s.rounds, 0) / n).toFixed(1)}　平均节点调用：${avg(s => s.nodeCalls)}　平均耗时：${(avg(s => s.ms) / 1000).toFixed(0)}s（流程首次+调整，不含裁判）　平均裁判耗时：${judgeMsList.length ? fmtSec(Math.round(judgeMsList.reduce((a, b) => a + b, 0) / judgeMsList.length)) : '—'}`,
    '',
    '## 时间与成本',
    '',
    `- 耗时：流程合计 ${fmtDur(flowTotal)}（平均每条 ${fmtDur(avgFlow)}）；裁判合计 ${fmtDur(judgeTotal)}（平均每条 ${fmtDur(avgJudge)}）；合计 ${fmtDur(totalMs)}（平均每条 ${fmtDur(avgAll)}）`,
    `- 最慢样本：${slow ? `${slow.caseId}#${slow.repeat} ${fmtDur(slowMs)}（流程 ${fmtDur(slow.ms || 0)} + 裁判 ${fmtDur(judgeMsOf(slow))}）` : '—'}`,
    tokLine,
    ...(tokPartLine ? [tokPartLine] : []),
    costLine,
    '',
    '## AI 裁判评分（七维度合格标准，评测结论）',
    '',
    `- 七维度裁判（出题样本）：完成 ${j.judged} / ${n} 条（未出题不评；裁判异常 ${j.errors}）`,
    `- 出题样本七维度结论：通过 ${j.overall.pass} · 未通过 ${j.overall.fail} · 待复核 ${j.overall.uncertain}（通过率 ${j.overallRate}，待复核不计入）`,
    ...(b.total ? [`- 行为裁判（边界用例）：通过 ${b.pass} · 未通过 ${b.fail} · 待复核 ${b.uncertain} · 异常 ${b.errors}（共 ${b.total} 条）`] : []),
    '',
    '| 维度 | 判定数 | pass | fail | 待复核 | 通过率 |',
    '|---|---|---|---|---|---|',
    ...j.rows.map(r => `| ${r.label} | ${r.total} | ${r.pass} | ${r.fail} | ${r.uncertain} | ${r.rate} |`),
    '',
    ...(detailLines.length ? ['## 分轮 / 行为裁判明细', '', ...detailLines, ''] : []),
    '## 未出题 / 失败分布',
    '',
    Object.keys(stops).length ? '停止原因：' + Object.entries(stops).map(([k, v]) => `${k} ×${v}`).join('；') : '停止原因：无',
    Object.keys(errors).length ? '异常：' + Object.entries(errors).map(([k, v]) => `${k} ×${v}`).join('；') : '异常：无',
    '',
    `> 人工抽样复核：${reviewCount} / ${n} 条写入 review.md（优先未出题 / 裁判未通过或待复核，其余按顺序补足）。`
  ]
  return lines.join('\n')
}

/** 抽样：未出题 / 裁判异常 / 裁判未通过或待复核 / 行为未通过或待复核全部纳入，再从通过的里按顺序补足（至少 1 条通过样本，保持原顺序） */
export function pickReviewSamples(samples, n) {
  const priority = samples.filter(s =>
    !s.delivered || !s.judge || s.judge.error || s.judge.overall_verdict !== 'pass' ||
    (s.behavior && (s.behavior.error || s.behavior.behavior_verdict !== 'pass'))
  )
  const rest = samples.filter(s => !priority.includes(s))
  const target = Math.max(n, priority.length + (rest.length ? 1 : 0))
  const picked = new Set(priority)
  for (const s of rest) {
    if (picked.size >= target) break
    picked.add(s)
  }
  return samples.filter(s => picked.has(s))
}

/** 生图题配图导出（SVG 原文 + sharp 渲染 PNG，供人工复核）；多阶段样本按段编号命名 */
async function exportFigures(outDir, samples) {
  let sharp = null
  try { sharp = (await import('sharp')).default } catch {}
  for (const s of samples) {
    const list = s.stages?.length ? s.stages : [{index: 0, question: s.question}]
    const single = list.length === 1
    for (const st of list) {
      const svg = st.question?.figure?.svg
      if (!svg) continue
      const base = `${outDir}/figures/${s.caseId}-${s.repeat}${single ? '' : `-s${(st.index ?? 0) + 1}`}`
      writeFileSync(base + '.svg', svg)
      if (sharp) {
        try { await sharp(Buffer.from(svg), {density: 144}).flatten({background: '#ffffff'}).png().toFile(base + '.png') } catch {}
      }
    }
  }
}

/** 一阶段的人工复核条目 */
function reviewStage(lines, s, st, judge, behavior, label, figureBase) {
  if (st.requests?.length) lines.push(`- 有效要求：${st.requests.join(' / ')}`)
  if (st.notice) lines.push(`- 提示：${st.notice}`)
  if (st.stop) lines.push(`- 停止原因：${st.stop}`)
  if (st.error) lines.push(`- 异常：${st.error}`)
  if (st.analysis?.question_text) lines.push(`- 识别题干：${st.analysis.question_text}`)
  if (st.question) {
    lines.push(`- 变式题：${st.question.question_text || '（纯图题）'}`)
    if (st.question.figure) lines.push(`- 配图：![](figures/${figureBase}.png)（${st.question.figure.description || '—'}）`)
    lines.push(`- 答案：${st.question.answer}`, `- 解析：${st.question.explanation}`)
  }
  if (judge) {
    if (judge.error) {
      lines.push(`- AI 裁判异常：${judge.error}`)
    } else {
      const marks = JUDGE_DIMENSIONS.map(d => `${d.label}${mark(judge.dimensions?.[d.key]?.status)}`).join('　')
      const ov = judge.overall_verdict === 'pass' ? '✓ 通过' : judge.overall_verdict === 'uncertain' ? '? 待人工复核' : '✗ 未通过'
      lines.push(`- AI 裁判（${label}）：${ov}　${marks}`)
      lines.push(`  裁判说明：${judge.summary}`)
      for (const d of JUDGE_DIMENSIONS) {
        const c = judge.dimensions?.[d.key]
        if (c?.status === 'fail') lines.push(`  - ${d.label} ✗：${c.reason}`)
        else if (c?.status === 'uncertain') lines.push(`  - ${d.label} ？待复核：${c.reason}`)
      }
    }
  }
  if (behavior) {
    lines.push(`- AI 行为裁判：${behaviorMark(behavior)}　${behavior.error || behavior.summary || ''}`)
    if (behavior.reason) lines.push(`  行为依据：${behavior.reason}`)
  }
}

/** 人工复核表：每题信息 + 各阶段结果 + AI 裁判判定和理由 + 空着的复核勾选 */
export function reviewText(samples) {
  const lines = ['# 人工抽样复核表', '', '> 质量结论以 AI 裁判为准，请逐题核对并勾选、补充备注。配图在 figures/ 下。', '']
  for (const s of samples) {
    const stageCount = s.stages?.length || 1
    const stateText = s.delivered ? '出题 ✓' : s.expectStop ? ((s.behavior && !s.behavior.error && s.behavior.behavior_verdict === 'pass') ? '预期停止 ✓' : '预期停止但行为未通过 ✗') : '未出题 ✗'
    lines.push(`## ${s.caseId} #${s.repeat}　${stateText}　${s.rounds} 轮${stageCount > 1 ? `（${stageCount} 段）` : ''}${s.feedbackRound ? '（调整轮）' : ''}`)
    if (s.category) lines.push(`- 类别：${s.category}`)
    if (s.reference) lines.push(`- 原题参考解：${s.reference}`)
    if (s.acceptance) lines.push(`- 验收重点：${s.acceptance}`)
    const rounds = s.roundJudges || []
    const judgeByStage = new Map(rounds.map(r => [r.stageIndex, r.judge]))
    const labels = stageLabels(s.stages)
    const list = s.stages?.length ? s.stages : [{
      index: 0, action: 'initial', requests: s.requests, notice: s.notice, error: s.error,
      analysis: s.analysis, question: s.question
    }]
    const multi = list.length > 1 || !!s.behavior
    for (const st of list) {
      const idx = st.index ?? 0
      const label = multi ? `${labels[idx] || `阶段${idx + 1}`}${st.action === 'feedback' && st.feedback ? `（要求：${st.feedback}）` : ''}` : '首轮'
      if (multi) lines.push(`- **${label}**${st.originalText ? `　原题：${st.originalText}` : st.imagePath ? '　原题：图片' : ''}`)
      else if (st.imagePath) lines.push(`- 原题图片见原题；识别结果如下`)
      const figureBase = `${s.caseId}-${s.repeat}${list.length === 1 ? '' : `-s${idx + 1}`}`
      const behavior = s.behavior && idx === 0 ? s.behavior : null
      reviewStage(lines, s, st, judgeByStage.get(idx) || null, behavior, label, figureBase)
    }
    if (s.judge?.error) lines.push(`- AI 裁判异常：${s.judge.error}`)
    const hasQuality = !!s.judge || rounds.length > 0
    if (s.behavior && !hasQuality) {
      lines.push('- 人工复核：行为 ☐　备注：', '')
    } else if (s.behavior) {
      lines.push('- 人工复核：行为 ☐　数学正确 ☐　考点一致 ☐　变式有效 ☐　难度合理 ☐　命题规范 ☐　指令遵循 ☐　图文一致 ☐　可直接用 ☐　备注：', '')
    } else {
      lines.push('- 人工复核：数学正确 ☐　考点一致 ☐　变式有效 ☐　难度合理 ☐　命题规范 ☐　指令遵循 ☐　图文一致 ☐　可直接用 ☐　备注：', '')
    }
  }
  return lines.join('\n')
}

/** 写出结果目录：summary.md（全部样本）/ review.md（抽样样本）/ figures/（复核样本配图）；返回 summary 文本 */
export async function writeReport(outDir, samples, reviewSamples = samples) {
  mkdirSync(`${outDir}/figures`, {recursive: true})
  const summary = summarize(samples, reviewSamples.length)
  writeFileSync(`${outDir}/summary.md`, summary)
  writeFileSync(`${outDir}/review.md`, reviewText(reviewSamples))
  await exportFigures(outDir, reviewSamples)
  return summary
}

/** 逐样本追加原始记录（跑批过程中持续落盘，长任务中断不丢） */
export function appendSample(file, record) {
  appendFileSync(file, JSON.stringify(record) + '\n')
}
