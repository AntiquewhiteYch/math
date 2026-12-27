// 日志查看器：读取 logs/runs.jsonl，把运行过程整理成可读摘要
// 用法：pnpm logs [runId前缀] [-n 数量]    默认看最近 1 次（或指定 run）的每轮摘要
//       pnpm logs --list [-n 数量]        只看索引列表
//       pnpm logs <runId前缀> --detail    追加节点级过程明细；--verbose 再含完整入参/输出与 stage；--json 输出格式化原始事件
//       pnpm logs <runId前缀> --figure    导出该 run 生图节点每轮的配图：SVG 原文 + 渲染后的 PNG（logs/figures/ 下）
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs'

const FILE = 'logs/runs.jsonl'
const args = process.argv.slice(2)
let limit = null, prefix = '', verbose = false, json = false, listMode = false, detail = false, figure = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') json = true
  else if (args[i] === '--figure') figure = true
  else if (args[i] === '--verbose' || args[i] === '-v') verbose = true
  else if (args[i] === '--detail' || args[i] === '-d') detail = true
  else if (args[i] === '--list' || args[i] === '-l') listMode = true
  else if (args[i] === '-n') limit = Math.max(1, Number(args[++i]) || 1)
  else prefix = args[i]
}
if (verbose) detail = true

// 终端支持颜色时才着色
const paint = (code, s) => process.stdout.isTTY && !process.env.NO_COLOR ? '\x1b[' + code + 'm' + s + '\x1b[0m' : String(s)
const green = s => paint(32, s), red = s => paint(31, s), yellow = s => paint(33, s), dim = s => paint(2, s), bold = s => paint(1, s)

const CHECK_LABELS = {
  mathematical_correctness: '数学正确性',
  core_knowledge_consistency: '核心考点一致性',
  question_type_consistency: '题型一致性',
  key_ability_consistency: '关键考查能力一致性',
  question_completeness: '题目完整性',
  variation_effectiveness: '变式有效性',
  difficulty_alignment: '难度合理性',
  // 生图整体校验（无 severity 字段，宽松标准）
  overall_coherence: '整体通顺',
  figure_text_consistency: '图文一致',
  solvability: '可解性',
  requirement_alignment: '要求一致'
}
const STRATEGY_NAMES = {A: '改变数字', B: '改变场景', C: '改变条件', D: '改变解题切入点', E: '改变数学表达结构'}
const fmtStrategy = arr => (arr || []).map(s => STRATEGY_NAMES[s] ? `${s} ${STRATEGY_NAMES[s]}` : s).join('、')
const INTENT_LABELS = {adjust: '调整方向/要求', fix_variant: '指出上一版错误', fix_original: '纠正原题', unclear: '不明确（提示澄清）'}
const INTENT_SOURCES = {model: '模型判断', preset: '快捷按钮', fallback: '分类失败兜底', default: '未分类（非自由输入）', none: '无调整要求'}
const fmtIntent = e => `${INTENT_LABELS[e.intent] || e.intent}（${INTENT_SOURCES[e.source] || e.source || '-'}${e.reason ? '：' + oneLine(e.reason, 60) : ''}）${e.classified && e.classified !== e.intent ? ` [模型分类=${e.classified}]` : ''}`

const fmtTime = ts => {
  const d = new Date(ts), p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const indent = (s, pad = 2) => String(s).split('\n').map(l => ' '.repeat(pad) + l).join('\n')
const showJSON = obj => indent(JSON.stringify(obj, null, 2), 2)
const oneLine = (s, n = 40) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
const field = (label, val) => `  ${label}：${val === null || val === undefined || val === '' ? '—' : val}`

// 1. 读 JSONL，按 runId 分组（保持出现顺序）
let raw
try {
  raw = readFileSync(FILE, 'utf8')
} catch {
  console.log('还没有日志：' + FILE + ' 不存在。启动服务并生成一次后再看。')
  process.exit(0)
}
const runs = new Map()
for (const line of raw.split('\n')) {
  if (!line.trim()) continue
  try {
    const e = JSON.parse(line)
    if (!runs.has(e.runId)) runs.set(e.runId, [])
    runs.get(e.runId).push(e)
  } catch {/* 跳过坏行 */}
}
if (!runs.size) {
  console.log('日志文件是空的。')
  process.exit(0)
}

function outcomeOf(list) {
  const err = list.find(e => e.type === 'run:error') || list.find(e => e.type === 'request:error')
  if (err) return {icon: '✗', text: '异常：' + err.error}
  if (!list.some(e => e.type === 'run:end')) return {icon: '…', text: '未结束'}
  const fb = list.find(e => e.type === 'fallback')
  if (fb && fb.reason !== 'use_warn') return {icon: '✗', text: '拦截'}
  if (list.some(e => e.type === 'stop' && e.reason === 'fix_original')) return {icon: '■', text: '提示·纠正原题'}
  if (list.some(e => e.type === 'stop' && e.reason === 'unclear')) return {icon: '■', text: '待澄清'}
  if (list.some(e => e.type === 'stop' && e.reason === 'multiple_questions')) return {icon: '■', text: '提示·多道题'}
  if (list.some(e => e.type === 'stop')) return {icon: '■', text: '停止·识别不完整'}
  const result = list.find(e => e.type === 'run:end').result
  return result?.notice ? {icon: '⚠', text: '带提示通过'} : {icon: '✓', text: '通过'}
}
const paintOutcome = out => out.icon === '✓' ? green(out.icon + ' ' + out.text) : out.icon === '⚠' ? yellow(out.icon + ' ' + out.text) : red(out.icon + ' ' + out.text)

// 按前缀找 runId；找不到/多个时直接退出
function resolve(prefix) {
  const matches = [...runs.keys()].filter(id => id.startsWith(prefix))
  if (!matches.length) {
    console.log('没有匹配的 runId：' + prefix)
    process.exit(1)
  }
  if (matches.length > 1) {
    console.log('匹配到多个 run，请给更长的前缀：')
    matches.forEach(m => console.log('  ' + m))
    process.exit(1)
  }
  return matches[0]
}

// 2. 索引列表模式
if (listMode) {
  const recent = [...runs.entries()].slice(-(limit ?? 10))
  console.log(`最近 ${recent.length} 次（pnpm logs <runId前缀> 看摘要）\n`)
  for (const [id, list] of recent) {
    const start = list.find(e => e.type === 'run:start')
    const end = list.find(e => e.type === 'run:end')
    const rounds = list.filter(e => e.type === 'round:start').length
    const ms = end ? (end.ms / 1000).toFixed(1) + 's' : '-'
    console.log(`${id.slice(0, 8)}  ${fmtTime(list[0].ts)}  ${paintOutcome(outcomeOf(list))}  ${rounds}轮 ${ms}  ${oneLine(start?.input?.text, 32) || '(图片题)'}`)
  }
  process.exit(0)
}

// --json：要求指定 run，输出格式化后的原始事件
if (json) {
  if (!prefix) {
    console.log('--json 需要指定 runId 前缀，例如 pnpm logs 4dbd35dc --json')
    process.exit(1)
  }
  runs.get(resolve(prefix)).slice().sort((a, b) => a.seq - b.seq).forEach(e => console.log(JSON.stringify(e, null, 2)))
  process.exit(0)
}

// --figure：导出该 run 生图节点每轮的配图（SVG 原文来自日志；PNG 用 sharp 重新渲染，即校验节点看到的样子）
if (figure) {
  if (!prefix) {
    console.log('--figure 需要指定 runId 前缀，例如 pnpm logs 4dbd35dc --figure')
    process.exit(1)
  }
  const id = resolve(prefix)
  const list = runs.get(id).slice().sort((a, b) => a.seq - b.seq)
  const items = list.filter(e => e.type === 'node:end' && e.node === 'image_generate' && e.ok && e.output?.figure?.svg)
  if (!items.length) {
    console.log('该 run 没有生图节点输出（不是生图题，或生图节点没有成功返回）。')
    process.exit(0)
  }
  mkdirSync('logs/figures', {recursive: true})
  let sharp = null
  try { sharp = (await import('sharp')).default } catch {}
  for (const e of items) {
    const svg = e.output.figure.svg
    const base = `logs/figures/${id.slice(0, 8)}-r${e.round || 1}`
    writeFileSync(base + '.svg', svg)
    if (!sharp) { console.log(`${base}.svg（仅 SVG；sharp 不可用）`); continue }
    try {
      await sharp(Buffer.from(svg), {density: 144}).flatten({background: '#ffffff'}).png().toFile(base + '.png')
      console.log(`${base}.svg  ${base}.png`)
    } catch (err) {
      console.log(`${base}.svg（渲染失败：${err.message}）`)
    }
  }
  process.exit(0)
}

// 3. 把事件按轮次归并
function buildRounds(list) {
  const rounds = []
  let cur = null
  for (const e of list) {
    if (e.type === 'round:start') {
      cur = {round: e.round, redo: e.redo, image: !!e.image, mode: e.image ? e.mode : null, attempts: {}, failures: [], strategy: null, strategyInput: null, generate: null, validate: null, decision: null, action: null}
      rounds.push(cur)
    } else if (!cur) {
      continue
    } else if (e.type === 'node:start' && (e.node === 'generate' || e.node === 'image_generate')) {
      cur.mode = e.input?.mode
      if (e.input?.strategy) cur.strategyInput = e.input.strategy
    } else if (e.type === 'node:end') {
      cur.attempts[e.node] = (cur.attempts[e.node] || 0) + 1
      if (e.ok) {
        if (e.node === 'strategy') cur.strategy = e.output
        else if (e.node === 'generate' || e.node === 'image_generate') cur.generate = e.output
        else if (e.node === 'validate' || e.node === 'image_validate') cur.validate = e.output
      } else {
        cur.failures.push(`第${e.attempt}次 ${e.node}：${e.error || 'Schema 不通过：' + (e.schemaErrors || []).join('；')}`)
      }
    } else if (e.type === 'decision') {
      cur.decision = e
    } else if (e.type === 'retry') {
      const how = e.image ? (e.mode === '重新生成' || e.redo ? '沿用策略，重新生成' : '沿用策略，修正上一版') : e.redo ? '重选策略 + 重新生成' : '沿用策略，修正上一版'
      cur.action = `→ 第 ${e.nextRound} 轮：${how}（累计错误 ${e.errors} 条）`
    } else if (e.type === 'fallback') {
      cur.action = '✗ 3 轮未通过，拦截题目'
    }
  }
  const last = rounds.at(-1)
  if (last && !last.action && last.decision) {
    last.action = last.decision.status === 'pass' ? '✓ 通过' : last.image ? '✗ 未通过（生图流程 3 次未通过会抛错）' : last.decision.status === 'warn' ? '⚠ 带提示放行' : '✗ 拦截'
  }
  return rounds
}

// 4. 摘要模式：每轮做了什么
// redo=true 表示本轮重选策略，首轮为首次选策略；生成方式按实际 mode：修正=带上一版修正，重新生成=全新/参考上一版重出；生图轮次在独立分支内
const roundKind = r => {
  const gen = !r.mode ? '' : r.mode === '修正' ? ' · 修正上一版' : r.round === 1 ? ' · 首次生成' : ' · 重新生成'
  if (r.image) return '生图' + gen
  if (!r.redo) return '沿用策略' + gen // fix_variant 第一轮沿用上一版策略
  return (r.round === 1 ? '首次选策略' : '重选策略') + gen
}
function printRoundSummary(r, prev) {
  console.log(bold(`第 ${r.round} 轮（${roundKind(r)}）`))
  const st = r.strategy || r.strategyInput // 生图轮次策略选在分支外，从生成节点的入参里取
  if (st) {
    console.log(`  策略：${fmtStrategy(st.selected_strategies)} · 目标难度 ${st.target_difficulty} · 保持考点：${(st.core_knowledge || []).join('；')}`)
    if (st.reason) console.log(`  理由：${st.reason}`)
  } else if (prev?.strategy) {
    console.log(`  策略：沿用第 ${prev.round} 轮（${fmtStrategy(prev.strategy.selected_strategies)} · 目标难度 ${prev.strategy.target_difficulty}）`)
  }
  if (r.generate) {
    console.log(`  生成：${r.generate.question_text || '（纯图题，无题干文字）'}`)
    if (r.generate.figure) console.log(`  配图：${r.generate.figure.description || '—'}（SVG ${r.generate.figure.svg?.length || 0} 字符${r.generate.presentation === 'image_only' ? ' · 纯图' : ''}）`)
    console.log(`  答案：${r.generate.answer}`)
    console.log('  解析：' + String(r.generate.explanation ?? '').replace(/\n/g, '\n        '))
    if (r.generate.applied_strategies?.length) console.log(`  实际策略：${fmtStrategy(r.generate.applied_strategies)}`)
    if (r.generate.generation_notes) console.log(`  生成说明：${r.generate.generation_notes}`)
  }
  if (r.decision) {
    const v = r.decision.validation
    const st = r.decision.status
    const allPass = Object.values(v.checks || {}).every(c => c.status === 'pass' && (c.severity ?? 'none') === 'none')
    console.log(`  校验：${st === 'pass' ? green('pass') : st === 'warn' ? yellow('warn') : red(st)}${allPass ? `（${Object.keys(v.checks || {}).length} 项全部通过）` : ''}`)
    for (const [k, c] of Object.entries(v.checks || {})) {
      if (c.status === 'pass' && (c.severity ?? 'none') === 'none') continue
      console.log(`    ${red('✗')} ${CHECK_LABELS[k] || k} [${c.status}/${c.severity ?? 'none'}]：${c.issue}${c.suggestion ? ' → ' + c.suggestion : ''}`)
    }
    if (v.summary) console.log(`  说明：${v.summary}`)
  } else {
    console.log('  校验：本轮未产出有效校验结果')
  }
  for (const f of r.failures) console.log(`  ${red('重试')}：${f}`)
  if (r.action) console.log(`  ${r.action}`)
  console.log()
}

function printSummary(list) {
  const start = list.find(e => e.type === 'run:start')
  const end = list.find(e => e.type === 'run:end')
  const out = outcomeOf(list)
  const rounds = buildRounds(list)
  console.log(bold(`run ${list[0].runId}`))
  const imageRun = list.some(e => e.type === 'round:start' && e.image)
  console.log(`时间：${fmtTime(start.ts)}${end ? '  ·  耗时 ' + (end.ms / 1000).toFixed(1) + 's' : ''}  ·  ${rounds.length} 轮${imageRun ? '（生图）' : ''}  ·  ${out.icon} ${out.text}${start?.input?.reusedAnalysis ? '  ·  复用分析' : ''}`)
  if (start?.input?.text) console.log('原题：' + start.input.text)
  if (start?.input?.requests?.length) console.log('教师要求：' + start.input.requests.join(' / '))
  if (start?.input?.image) console.log(`图片：${start.input.image.mime || 'image'} ${start.input.image.chars} 字符`)
  const ie = list.find(e => e.type === 'intent')
  if (ie?.effective) console.log('有效要求：' + (ie.effective.join(' / ') || '（无）'))
  if (ie) console.log('意图：' + fmtIntent(ie))
  console.log()
  if (rounds.length) rounds.forEach((r, i) => printRoundSummary(r, rounds[i - 1]))
  if (list.some(e => e.type === 'stop' && e.reason === 'multiple_questions')) console.log('■ 提示：检测到多道独立题目，已请老师裁剪成单题或只输入其中一道题（未进入策略/生成）\n')
  if (list.some(e => e.type === 'stop' && !['fix_original', 'unclear', 'multiple_questions'].includes(e.reason))) console.log('■ 停止：原题识别不完整，未进入策略/生成\n')
  if (list.some(e => e.type === 'stop' && e.reason === 'unclear')) console.log('■ 待澄清：没理解调整要求，已请教师补充说明（未进入策略/生成）\n')
  if (list.some(e => e.type === 'stop' && e.reason === 'fix_original')) console.log('■ 提示：原题识别有误，已请教师修改原题输入框（未进入策略/生成）\n')
  const fb = list.find(e => e.type === 'fallback')
  if (fb?.reason === 'use_warn') console.log(`■ 回退：后续尝试未通过，返回第 ${fb.round} 轮的 warn 结果，带提示展示\n`)
  const err = list.find(e => e.type === 'run:error') || list.find(e => e.type === 'request:error')
  if (err) console.log(`✗ 异常：${err.error}\n`)
  if (end?.result?.notice) console.log('提示：' + end.result.notice)
}

// 5. 节点级过程明细（--detail）
function formatOutput(node, o) {
  if (!o || typeof o !== 'object') return showJSON(o)
  if (node === 'analyze') {
    return [
      field('识别状态', o.recognition_status),
      field('题目', o.question_text),
      field('学科/年级/题型', [o.subject, o.grade, o.question_type].filter(Boolean).join(' / ')),
      field('核心考点', (o.core_knowledge || []).join('；')),
      field('辅助考点', (o.auxiliary_knowledge || []).join('；') || '无'),
      field('原题难度', o.difficulty),
      field('解题思路', o.solution_approach),
      field('原题答案', o.original_answer),
      field('原题解析', o.original_explanation),
      field('不确定项', (o.uncertainties || []).join('；') || '无')
    ].join('\n')
  }
  if (node === 'strategy') {
    return [
      field('目标难度', o.target_difficulty),
      field('变式策略', fmtStrategy(o.selected_strategies)),
      field('保持考点', (o.core_knowledge || []).join('；')),
      field('理由', o.reason)
    ].join('\n')
  }
  if (node === 'generate') {
    return [
      `  变式题：${o.question_text}`,
      `  答案：${o.answer}`,
      '  解析：',
      indent(o.explanation, 4),
      field('实际采用策略', fmtStrategy(o.applied_strategies)),
      field('生成说明', o.generation_notes || '—')
    ].join('\n')
  }
  if (node === 'image_generate') {
    return [
      `  变式题：${o.question_text || '（纯图题，无题干文字）'}`,
      `  配图：${o.figure?.description || '—'}（SVG ${o.figure?.svg?.length || 0} 字符${o.presentation === 'image_only' ? ' · 纯图' : ''}）`,
      `  答案：${o.answer}`,
      '  解析：',
      indent(o.explanation, 4),
      field('实际采用策略', fmtStrategy(o.applied_strategies)),
      field('生成说明', o.generation_notes || '—')
    ].join('\n')
  }
  return showJSON(o)
}

function printDetail(list) {
  const inputSummary = (node, d = {}, e = {}) => {
    if (node === 'analyze') return '题目：' + oneLine(d.text, 80) + (d.feedback ? '  ·  教师反馈：' + oneLine(d.feedback, 40) : '') + (e.image ? '  ·  含原图' : '')
    if (node === 'intent') return d.latest ? '最新反馈：' + oneLine(d.latest, 40) : '只整理要求（无新输入）'
    if (node === 'strategy') return `要求：${oneLine((d.requests || []).join(' / '), 40) || '无'}${d.errors?.length ? ' + 纠错 ' + d.errors.length + ' 条' : ''}`
    if (node === 'generate' || node === 'image_generate') return `mode=${d.mode}${d.previous ? ' + 上一版题目' : ''}${d.errors?.length ? ' + 纠错 ' + d.errors.length + ' 条' : ''}${e.image ? ' + 原图' : ''}`
    if (node === 'validate' || node === 'image_validate') return '校验：' + oneLine(d.question?.question_text, 80) + (e.image ? '（含配图渲染图）' : '')
    return ''
  }
  const out = outcomeOf(list)
  console.log(bold('过程明细：'))
  for (const e of list) {
    const tag = e.round ? ` 第${e.round}轮` : ''
    if (e.type === 'stage') {
      if (verbose) console.log(dim('· ' + e.stage))
    } else if (e.type === 'analysis:reused') {
      console.log(`\n▶ ${bold('analyze')} ${dim('（复用上次分析，未调用模型）')}`)
      console.log(formatOutput('analyze', e.output))
      if (verbose) console.log(dim(showJSON(e.output)))
    } else if (e.type === 'intent') {
      console.log(`\n意图：${fmtIntent(e)}`)
      if (e.effective) console.log('有效要求：' + (e.effective.join(' / ') || '（无）'))
    } else if (e.type === 'round:start') {
      const kind = e.image ? '生图' : !e.redo ? '沿用策略，修正上一版' : e.round === 1 ? '首次选策略' : '重选策略'
      console.log('\n' + bold(`── 第 ${e.round} 轮（${kind}）──`))
    } else if (e.type === 'image:start') {
      console.log('\n' + bold('生图流程：') + (e.mode === '修正' ? '修正上一版' : '重新生成') + (e.image ? '（带原图）' : ''))
    } else if (e.type === 'node:start') {
      console.log(`\n▶ ${bold(e.node)}${tag} 第${e.attempt}次尝试  ${dim(inputSummary(e.node, e.input, e))}`)
      if (verbose) console.log(dim(showJSON(e.input)))
    } else if (e.type === 'node:end') {
      const sec = (e.ms / 1000).toFixed(1) + 's'
      if (e.ok) {
        console.log(green(`  ✓ ${sec}`))
        if (e.node === 'validate' || e.node === 'image_validate') {
          if (verbose) console.log(dim(showJSON(e.output)))
        } else {
          console.log(formatOutput(e.node, e.output))
          if (verbose) console.log(dim(showJSON(e.output)))
        }
      } else {
        console.log(red(`  ✗ ${sec}`))
        if (e.error) console.log(red('  异常：' + e.error))
        if (e.schemaErrors?.length) console.log(red('  Schema 不通过：') + '\n' + indent(e.schemaErrors.map(x => '- ' + x).join('\n'), 4))
        if (e.output !== undefined) console.log(dim('  模型返回：') + '\n' + showJSON(e.output))
        if (e.raw) console.log(dim('  原始返回：') + '\n' + indent(e.raw, 4))
      }
    } else if (e.type === 'render:error') {
      console.log(red(`\n✗ 配图渲染失败（视为校验不通过）：${e.error}`))
    } else if (e.type === 'decision') {
      const v = e.validation
      const label = e.status === 'pass' ? green(e.status) : e.status === 'warn' ? yellow(e.status) : red(e.status)
      const meta = [v.overall_result && `overall=${v.overall_result}`, v.display_decision && `display=${v.display_decision}`, v.failure_type && `failure_type=${v.failure_type}`].filter(Boolean).join(' ')
      console.log(`\n决策：${label}  ${dim(meta)}`)
      for (const [k, c] of Object.entries(v.checks)) {
        const name = CHECK_LABELS[k] || k
        if (c.status === 'pass' && (c.severity ?? 'none') === 'none') console.log(`  ${green('✓')} ${name}`)
        else console.log(`  ${red('✗')} ${name} [${c.status}/${c.severity ?? 'none'}]：${c.issue}${c.suggestion ? ' → ' + c.suggestion : ''}`)
      }
      if (v.summary) console.log(dim('  说明：' + v.summary))
    } else if (e.type === 'retry') {
      const how = e.image ? (e.mode === '重新生成' || e.redo ? '沿用策略重新生成' : '沿用策略修正') : e.redo ? '重选策略' : '沿用策略修正'
      console.log(`→ 进入第 ${e.nextRound} 轮（${how}），累计错误 ${e.errors} 条`)
    } else if (e.type === 'stop') {
      const msg = {
        fix_original: '教师指出原题有误 → 提示修改原题输入框，不进入策略/生成',
        unclear: '调整要求不明确 → 提示教师补充说明，不进入策略/生成',
        multiple_questions: '检测到多道独立题目 → 提示裁剪成单题或只输入其中一道题，不进入策略/生成'
      }[e.reason] || '原题识别不完整，不进入策略/生成'
      console.log(`\n■ ${red('停止')}：${msg}`)
    } else if (e.type === 'fallback') {
      console.log(`\n■ ${red('兜底')}：${e.reason === 'use_warn' ? `3 轮未完全通过，退回第 ${e.round} 轮的 warn 结果（带提示展示）` : '3 轮仍未通过，拦截题目'}（累计错误 ${e.errors} 条）`)
    } else if (e.type === 'run:end') {
      const r = e.result || {}
      console.log(`\nrun 结束  ${(e.ms / 1000).toFixed(1)}s  ${out.icon} ${out.text}`)
      if (r.question?.question_text) console.log('变式题：' + r.question.question_text)
      if (r.notice) console.log('提示：' + r.notice)
    } else if (e.type === 'run:error' || e.type === 'request:error') {
      console.log(red(`\n✗ ${e.type === 'run:error' ? 'run' : '请求'}异常：${e.error}`))
      if (verbose && e.stack) console.log(dim(indent(e.stack, 2)))
    }
  }
}

// 6. 对照目标 run 输出摘要（+ 可选明细）
const targets = prefix ? [resolve(prefix)] : [...runs.keys()].slice(-(limit ?? 1))
targets.forEach((id, i) => {
  if (i) console.log('\n' + '─'.repeat(60) + '\n')
  const list = runs.get(id).slice().sort((a, b) => a.seq - b.seq)
  printSummary(list)
  if (detail) printDetail(list)
})
