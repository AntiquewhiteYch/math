/**
 * 评测报告：summary.md（流程指标 + AI 裁判七维度 + 失败分布）、review.md（人工抽样复核表）、
 * samples.jsonl（原始样本）、figures/（复核样本的生图题配图）。
 * 质量结论全部来自 AI 裁判（judge.mjs，evals/judge_prompt.md）；这里不做规则判定。
 * 维度通过率 = pass / (pass + fail)，na / uncertain（待人工复核）不计入分母、单列。
 */
import {mkdirSync, writeFileSync, appendFileSync} from 'node:fs'
import {addUsage} from '../../server/deepseek.mjs'
import {JUDGE_DIMENSIONS} from './judge.mjs'

const pct = (p, n) => n ? (Math.round(p / n * 1000) / 10) + '%' : '—'
const mark = st => st === 'pass' ? '✓' : st === 'fail' ? '✗' : st === 'uncertain' ? '?' : (st === '-' || st === 'na') ? '·' : '?'
/** 一条样本的总 token（流程 + 裁判）；没有 usage 时为 null */
const totalUsage = s => addUsage(s.tokens || null, s.judge?.usage || null)
const fmtTok = u => u ? String(u.total_tokens) : '—'
const fmtSec = ms => typeof ms === 'number' ? (ms / 1000).toFixed(0) + 's' : '—'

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

/** 汇总所有样本 → 文本报告（也打到控制台） */
export function summarize(samples, reviewCount = samples.length) {
  const n = samples.length
  const delivered = samples.filter(s => s.delivered).length
  const firstPass = samples.filter(s => s.firstRoundPass).length
  const avg = f => Math.round(samples.reduce((a, s) => a + f(s), 0) / n)
  const stops = {}, errors = {}
  for (const s of samples) {
    if (s.stop) stops[s.stop] = (stops[s.stop] || 0) + 1
    if (s.error) {
      const key = s.error.split('：')[0] || s.error
      errors[key] = (errors[key] || 0) + 1
    }
  }
  const j = judgeStats(samples)
  const esc = v => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  const caseRows = samples.map(s => {
    const outcome = s.delivered ? '✓ 出题' : s.error ? '✗ 异常' : s.stop ? `✗ 停止（${s.stop}）` : '✗ 未出题'
    const ov = s.judge?.overall_verdict
    const judgeCell = s.judge ? (s.judge.error ? '裁判异常' : ov === 'pass' ? '✓ 通过' : ov === 'uncertain' ? '? 待复核' : '✗ 未通过') : '—'
    const dimsOf = status => s.judge && !s.judge.error
      ? JUDGE_DIMENSIONS.filter(d => s.judge.dimensions?.[d.key]?.status === status).map(d => d.label).join('、')
      : ''
    const failDims = dimsOf('fail')
    const uncertainDims = dimsOf('uncertain')
    const dimCell = [failDims, uncertainDims ? `待复核：${uncertainDims}` : ''].filter(Boolean).join('；')
    const note = s.judge && !s.judge.error ? s.judge.summary : (s.judge?.error || s.error || s.notice || '')
    const msCell = fmtSec((s.ms || 0) + (s.judge?.ms || 0))
    return `| ${esc(s.caseId)}#${s.repeat} | ${esc(s.category)} | ${outcome} | ${s.rounds} | ${msCell} | ${fmtTok(totalUsage(s))} | ${judgeCell} | ${esc(dimCell) || '—'} | ${esc(note) || '—'} |`
  })
  // token 汇总：流程 = 各节点调用累计；裁判 = AI 裁判调用累计（含重试）
  const flowTok = samples.reduce((a, s) => addUsage(a, s.tokens || null), null)
  const judgeTok = samples.reduce((a, s) => addUsage(a, s.judge?.usage || null), null)
  const allTok = addUsage(flowTok, judgeTok)
  const tokSamples = samples.filter(s => totalUsage(s)).length
  const judgeMsList = samples.map(s => s.judge?.ms).filter(x => typeof x === 'number')
  const avgTok = key => tokSamples ? Math.round(allTok[key] / tokSamples) : '—'
  const tokLine = allTok
    ? `- Token：平均每条 ${avgTok('total_tokens')}（输入 ${avgTok('prompt_tokens')} / 输出 ${avgTok('completion_tokens')}）　合计 ${allTok.total_tokens}（流程 ${flowTok?.total_tokens ?? 0} · 裁判 ${judgeTok?.total_tokens ?? 0}）`
    : '- Token：—（模型未返回 usage）'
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
    `- 首轮通过：${firstPass} / ${n}（${pct(firstPass, n)}）`,
    `- 平均轮数：${(samples.reduce((a, s) => a + s.rounds, 0) / n).toFixed(1)}　平均节点调用：${avg(s => s.nodeCalls)}　平均耗时：${(avg(s => s.ms) / 1000).toFixed(0)}s（流程首次+调整，不含裁判）　平均裁判耗时：${judgeMsList.length ? fmtSec(Math.round(judgeMsList.reduce((a, b) => a + b, 0) / judgeMsList.length)) : '—'}`,
    tokLine,
    '',
    '## AI 裁判评分（七维度合格标准，评测结论）',
    '',
    `- 裁判完成：${j.judged} / ${n} 条（未出题不评；裁判异常 ${j.errors}）`,
    `- 整体：通过 ${j.overall.pass} · 未通过 ${j.overall.fail} · 待复核 ${j.overall.uncertain}（通过率 ${j.overallRate}，待复核不计入）`,
    '',
    '| 维度 | 判定数 | pass | fail | 待复核 | 通过率 |',
    '|---|---|---|---|---|---|',
    ...j.rows.map(r => `| ${r.label} | ${r.total} | ${r.pass} | ${r.fail} | ${r.uncertain} | ${r.rate} |`),
    '',
    '## 未出题 / 失败分布',
    '',
    Object.keys(stops).length ? '停止原因：' + Object.entries(stops).map(([k, v]) => `${k} ×${v}`).join('；') : '停止原因：无',
    Object.keys(errors).length ? '异常：' + Object.entries(errors).map(([k, v]) => `${k} ×${v}`).join('；') : '异常：无',
    '',
    `> 人工抽样复核：${reviewCount} / ${n} 条写入 review.md（优先未出题 / 裁判未通过或待复核，其余按顺序补足）。`
  ]
  return lines.join('\n')
}

/** 抽样：未出题 / 裁判异常 / 裁判未通过或待复核全部纳入，再从通过的里按顺序补足（至少 1 条通过样本，保持原顺序） */
export function pickReviewSamples(samples, n) {
  const priority = samples.filter(s => !s.delivered || !s.judge || s.judge.error || s.judge.overall_verdict !== 'pass')
  const rest = samples.filter(s => !priority.includes(s))
  const target = Math.max(n, priority.length + (rest.length ? 1 : 0))
  const picked = new Set(priority)
  for (const s of rest) {
    if (picked.size >= target) break
    picked.add(s)
  }
  return samples.filter(s => picked.has(s))
}

/** 生图题配图导出（SVG 原文 + sharp 渲染 PNG，供人工复核） */
async function exportFigures(outDir, samples) {
  let sharp = null
  try { sharp = (await import('sharp')).default } catch {}
  for (const s of samples) {
    const svg = s.question?.figure?.svg
    if (!svg) continue
    const base = `${outDir}/figures/${s.caseId}-${s.repeat}`
    writeFileSync(base + '.svg', svg)
    if (sharp) {
      try { await sharp(Buffer.from(svg), {density: 144}).flatten({background: '#ffffff'}).png().toFile(base + '.png') } catch {}
    }
  }
}

/** 人工复核表：每题信息 + AI 裁判判定和理由 + 空着的复核勾选 */
export function reviewText(samples) {
  const lines = ['# 人工抽样复核表', '', '> 质量结论以 AI 裁判为准，请逐题核对并勾选、补充备注。配图在 figures/ 下。', '']
  for (const s of samples) {
    lines.push(`## ${s.caseId} #${s.repeat}　${s.delivered ? '出题 ✓' : '未出题 ✗'}　${s.rounds} 轮${s.feedbackRound ? '（调整轮）' : ''}`)
    if (s.notice) lines.push(`- 提示：${s.notice}`)
    if (s.error) lines.push(`- 异常：${s.error}`)
    if (s.analysis?.question_text) lines.push(`- 识别题干：${s.analysis.question_text}`)
    if (s.question) {
      lines.push(`- 变式题：${s.question.question_text || '（纯图题）'}`)
      if (s.question.figure) lines.push(`- 配图：![](figures/${s.caseId}-${s.repeat}.png)（${s.question.figure.description || '—'}）`)
      lines.push(`- 答案：${s.question.answer}`, `- 解析：${s.question.explanation}`)
    }
    if (s.judge && !s.judge.error) {
      const marks = JUDGE_DIMENSIONS.map(d => `${d.label}${mark(s.judge.dimensions[d.key]?.status)}`).join('　')
      const ov = s.judge.overall_verdict === 'pass' ? '✓ 通过' : s.judge.overall_verdict === 'uncertain' ? '? 待人工复核' : '✗ 未通过'
      lines.push(`- AI 裁判：${ov}　${marks}`)
      lines.push(`  裁判说明：${s.judge.summary}`)
      for (const d of JUDGE_DIMENSIONS) {
        const c = s.judge.dimensions[d.key]
        if (c?.status === 'fail') lines.push(`  - ${d.label} ✗：${c.reason}`)
        else if (c?.status === 'uncertain') lines.push(`  - ${d.label} ？待复核：${c.reason}`)
      }
    } else if (s.judge?.error) {
      lines.push(`- AI 裁判异常：${s.judge.error}`)
    }
    lines.push('- 人工复核：数学正确 ☐　考点一致 ☐　变式有效 ☐　难度合理 ☐　命题规范 ☐　指令遵循 ☐　图文一致 ☐　可直接用 ☐　备注：', '')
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
