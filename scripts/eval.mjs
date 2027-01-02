/**
 * 评测入口：pnpm eval [选项]
 * 流程：评测集批跑（真实流水线 run，支持首次提交 + 多轮调整 / 修改原题）
 *      → AI 裁判：七维度逐轮评分（evals/judge_prompt.md；多轮任务逐轮裁判，任一不合格即整体不合格）
 *      + 行为裁判（evals/behavior_judge_prompt.md；behavior:true 的边界用例，判断是否正确请求补充/拒绝越界/等待选择）
 *      → 初步报告（summary.md：流程指标 + AI 裁判维度通过率 + 分轮/行为明细）→ 人工抽样复核表（review.md，供抽样校准裁判）
 * 不做规则比对：质量结论全部来自 AI 裁判。
 *   结果写 evals/results/<时间戳>/（samples.jsonl / summary.md / review.md / figures/）
 *   --only <id前缀,逗号分隔>   只跑指定 case
 *   --no-image                跳过图片题（图片题开思考，单条约 2–5 分钟）
 *   --repeat N                每题重复 N 次（模型输出有随机性，默认 1）
 *   --sample N|all            人工抽样复核条数（默认 20% 向上取整；未出题 / 裁判未通过的全部纳入）
 *   --out <名称>              自定义结果目录名（默认时间戳）
 * 需要 .env 配置 MODEL_KEY（真实模型调用，会计费）。
 */
import {readFileSync, mkdirSync} from 'node:fs'
import {isConfigured, addUsage} from '../server/deepseek.mjs'
import {runCase} from './eval/runner.mjs'
import {scoreSample} from './eval/sample.mjs'
import {judgeSample, judgeBehavior, combineJudges} from './eval/judge.mjs'
import {writeReport, appendSample, pickReviewSamples} from './eval/report.mjs'

// 与 server.mjs 一致：从项目根目录运行，读取 .env 配置模型
if (process.getBuiltinModule('fs').existsSync('.env')) process.loadEnvFile()

const args = process.argv.slice(2)
let only = null, noImage = false, repeat = 1, out = null, sampleArg = null, help = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--only') only = (args[++i] || '').split(',').map(s => s.trim()).filter(Boolean)
  else if (args[i] === '--no-image') noImage = true
  else if (args[i] === '--repeat') repeat = Math.max(1, Number(args[++i]) || 1)
  else if (args[i] === '--sample') sampleArg = args[++i]
  else if (args[i] === '--out') out = args[++i]
  else if (args[i] === '--help' || args[i] === '-h') help = true
}
if (help) {
  console.log(['用法：pnpm eval [选项]', '', '  --only <id前缀,逗号分隔>  只跑指定 case', '  --no-image               跳过图片题', '  --repeat N               每题重复 N 次', '  --sample N|all           人工抽样复核条数（默认 20%，未出题/裁判未通过必选）', '  --out <名称>             结果目录名（默认时间戳）'].join('\n'))
  process.exit(0)
}
if (!isConfigured()) {
  console.log('评测需要真实模型：请先在 .env 配置 MODEL_KEY（评测集里图片题会真实调用并计费）。')
  process.exit(1)
}

const cases = readFileSync('evals/cases.jsonl', 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
const picked = cases.filter(c => (!only || only.some(p => c.id.startsWith(p))) && (!noImage || !c.image))
if (!picked.length) {
  console.log('没有匹配的评测用例（--only 前缀不匹配，或 --no-image 把图片题全跳过了）。')
  process.exit(1)
}
const outDir = 'evals/results/' + (out || new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(outDir, {recursive: true})
const samplesFile = `${outDir}/samples.jsonl`
console.log(`评测 ${picked.length} 条 × ${repeat} 次 → ${outDir}\n`)

/** 阶段标签：首轮 / 调整1、调整2… / 改原题后（用于逐轮裁判与报告） */
function stageLabels(stages) {
  let fb = 0
  return stages.map(st => {
    if (st.action === 'initial') return '首轮'
    if (st.action === 'edit') return '改原题后'
    fb++
    return `调整${fb}`
  })
}

const samples = []
for (const c of picked) {
  const runSamples = await runCase(c, {repeat})
  for (const raw of runSamples) {
    const s = scoreSample(c, raw)
    s.ms = raw.ms
    const labels = stageLabels(s.stages)

    // 1) 七维度逐轮裁判：有出题结果的阶段单独评分（边界用例的首轮只做行为判定，不评质量）
    const roundJudges = []
    for (const st of s.stages) {
      if (c.behavior && st.index === 0) continue
      if (!st.delivered || !st.question) continue
      const judge = await judgeSample(st)
      roundJudges.push({stageIndex: st.index, label: labels[st.index], action: st.action, judge})
    }
    s.roundJudges = roundJudges
    // 多轮任务逐轮裁判，任一不合格即整体不合格
    s.judge = combineJudges(roundJudges.map(r => ({label: r.label, judge: r.judge})))

    // 2) 行为裁判：behavior:true 的边界用例对首次提交做行为判定
    if (c.behavior) {
      const st = s.stages[0]
      if (st) {
        const behavior = await judgeBehavior(st)
        s.behavior = {...behavior, stageIndex: 0, label: labels[0]}
      }
    }

    samples.push(s)
    appendSample(samplesFile, s)
    const j = s.judge ? (s.judge.error ? '裁判异常' : s.judge.overall_verdict === 'pass' ? '裁判✓' : s.judge.overall_verdict === 'uncertain' ? '裁判?待复核' : '裁判✗') : ''
    const b = s.behavior ? (s.behavior.error ? '行为异常' : s.behavior.behavior_verdict === 'pass' ? '行为✓' : s.behavior.behavior_verdict === 'uncertain' ? '行为?待复核' : '行为✗') : ''
    const expectedStop = !s.delivered && s.expectStop
    const behVerdict = s.behavior ? (s.behavior.error ? 'error' : s.behavior.behavior_verdict) : null
    const stopLabel = behVerdict === 'pass' ? '预期停止✓' : behVerdict === 'uncertain' ? '预期停止?待复核' : behVerdict === 'error' ? '预期停止异常' : '预期停止✗'
    const stopOrErr = s.error ? `异常:${s.error.split('：')[0]}` : s.stop ? `停止:${s.stop}` : `${s.rounds}轮`
    const tok = addUsage(addUsage(s.tokens, s.judge?.usage), s.behavior?.usage)
    const tokText = tok ? ` ${tok.total_tokens}tok` : ''
    const judgeMs = (s.judge?.ms || 0) + (s.behavior?.ms || 0)
    const msText = `${((s.ms + judgeMs) / 1000).toFixed(0)}s`
    const parts = [
      `${s.caseId}#${s.repeat}`,
      expectedStop ? stopLabel : s.delivered ? '出题✓' : '出题✗',
      ...(expectedStop ? [] : [`首轮${s.firstRoundPass ? '✓' : '✗'}`, stopOrErr, ...(s.stageCount > 1 ? [`${s.stageCount}段`] : [])]),
      msText + tokText,
      ...(roundJudges.length > 1 ? [`逐轮${roundJudges.length}次`] : []),
      j, b
    ].filter(Boolean)
    console.log(parts.join(' '))
  }
}

const reviewN = sampleArg == null
  ? Math.max(1, Math.ceil(samples.length * 0.2))
  : sampleArg === 'all' ? samples.length : Math.max(0, Number(sampleArg) || 0)
const reviewSamples = pickReviewSamples(samples, reviewN)
const summary = await writeReport(outDir, samples, reviewSamples)
console.log('\n' + summary + `\n输出：${outDir}`)
