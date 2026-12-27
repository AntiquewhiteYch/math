import React, {useEffect, useMemo, useState} from 'react'
import {MathText} from './MathText'
import {demo, sample} from './demo'
import {submit} from './api'
import type {TaskState} from './types'

// 只有 pnpm demo（vite --mode demo）走本地演示；pnpm start / dev / build 下为 false，走正常模型流程
const DEMO = import.meta.env.MODE === 'demo'

/** 变式题配图：模型生成的 SVG 通过 blob URL 放进 <img> 展示（SVG 内的脚本不会执行）；服务端已清洗过一次 */
function Figure({svg, description}: {svg: string, description: string}) {
  const url = useMemo(() => URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'})), [svg])
  useEffect(() => () => URL.revokeObjectURL(url), [url])
  return <figure className="figure"><img src={url} alt={description || '变式题配图'} draggable={false}/></figure>
}

/** 初始任务状态（演示模式默认填入示例题，正常模式留空） */
const init: TaskState = {text: DEMO ? sample : '', requests: [], result: null}

/** 按当前模式生成 localStorage 键后缀：demo / mock / true(live) / false(未配置) */
const modeKey = (mockMode: boolean, liveMode: boolean) => DEMO ? 'demo' : mockMode ? 'mock' : String(liveMode)

/** 调整要求只保留最近的：快捷按钮按槽位覆盖（提高难度/恢复基础互斥、换个场景覆盖），自由输入追加；最多保留 6 条（矛盾由服务端 intent 节点归并） */
const MAX_REQUESTS = 6
const PRESET_SLOTS: Record<string, string[]> = {
  提高难度: ['提高难度', '恢复基础'],
  恢复基础: ['提高难度', '恢复基础'],
  换个场景: ['换个场景']
}
function nextRequests(prev: string[], r: string, kind?: 'preset' | 'free') {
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

function App() {
  const [stage, setStage] = useState('')
  const [reading, setReading] = useState(false)
  const resultBox = React.useRef<HTMLElement>(null)

  // 支持直接粘贴截图
  useEffect(() => {
    function paste(e: ClipboardEvent) {
      const f = e.clipboardData?.files[0]
      if (f?.type.startsWith('image/')) {
        e.preventDefault()
        upload(f)
      }
    }
    document.addEventListener('paste', paste)
    return () => document.removeEventListener('paste', paste)
  })

  // 支持把图片文件直接拖进页面（桌面端）
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    function over(e: DragEvent) {
      if (hasFiles(e)) e.preventDefault() // 页面任意位置都可放下，并阻止浏览器直接打开文件
    }
    function drop(e: DragEvent) {
      const files = [...(e.dataTransfer?.files || [])]
      if (!files.length) return
      e.preventDefault()
      upload(files.find(f => f.type.startsWith('image/')) || files[0])
    }
    document.addEventListener('dragover', over)
    document.addEventListener('drop', drop)
    return () => {
      document.removeEventListener('dragover', over)
      document.removeEventListener('drop', drop)
    }
  })

  const [mock, setMock] = useState(false)
  const [live, setLive] = useState(false)
  const [task, setTask] = useState(init)
  const [image, setImage] = useState('')
  const [msg, setMsg] = useState('')
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)

  // 启动时探测服务端模式，并恢复本地保存的任务
  useEffect(() => {
    async function start() {
      let l = false, fixture = false
      if (!DEMO && location.protocol != 'file:') {
        try {
          const config = await (await fetch('/api/variant-tasks')).json()
          l = config.live
          fixture = !!config.mock
          setMock(fixture)
        } catch {/* 服务端未就绪时保持未配置状态 */}
      }
      setLive(l)
      const key = modeKey(fixture, l)
      try {
        setTask(JSON.parse(localStorage.getItem('math-' + key) || 'null') || init)
        setImage(localStorage.getItem('math-image-' + key) || '')
      } catch {/* 本地保存损坏时回到初始状态 */}
    }
    start()
  }, [])

  function save(v: TaskState) {
    setTask(v)
    try {
      localStorage.setItem('math-' + modeKey(mock, live), JSON.stringify(v))
    } catch {
      setMsg('浏览器无法保存任务。')
    }
  }

  // 压缩后的原图（base64 data URL）单独存一个 key，避免输入文字时反复重写大字符串；超配额就只保留本次页面内预览
  function storeImage(src: string) {
    try {
      const key = 'math-image-' + modeKey(mock, live)
      if (src) localStorage.setItem(key, src)
      else localStorage.removeItem(key)
    } catch {/* 超出配额不提示，页面内预览不受影响 */}
  }

  function reset(text = '') {
    setImage('')
    storeImage('')
    setMsg('')
    setFeedback('')
    save({...init, text})
  }

  // 压缩并预览上传/粘贴的图片
  async function upload(f?: File) {
    if (!f || busy || reading) return
    if (f.size > 24 * 1024 * 1024) return setMsg('请选择 24 MB 以内的图片。')
    setReading(true)
    setMsg('')
    const url = URL.createObjectURL(f)
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      const c = document.createElement('canvas')
      const scale = Math.min(1, 2400 / Math.max(img.width, img.height))
      c.width = Math.max(1, Math.round(img.width * scale))
      c.height = Math.max(1, Math.round(img.height * scale))
      const ctx = c.getContext('2d')!
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, c.width, c.height)
      ctx.drawImage(img, 0, 0, c.width, c.height)
      let src = c.toDataURL('image/jpeg', .92)
      if (src.length > 5800000) src = c.toDataURL('image/jpeg', .72)
      if (src.length > 5800000 || src.length < 100) throw Error()
      reset()
      setImage(src)
      storeImage(src)
    } catch {
      setMsg('无法读取图片，请尝试上传 JPG、PNG 或截图。')
    } finally {
      URL.revokeObjectURL(url)
      setReading(false)
    }
  }

  // [工作流入口] 生成或调整都走这里；r 为调整要求（快捷按钮或自定义输入），会追加进 requests 并重跑全流程
  // kind：'preset' 快捷按钮（不判意图，只按调整方向；要求 ≥2 条时服务端会整理要求）；'free' 自由输入（服务端调用 intent 节点判断意图并整理要求）
  async function go(r = '', kind?: 'preset' | 'free') {
    if (reading || busy) return
    setBusy(true)
    setStage('正在提交')
    setMsg('')
    ;(document.activeElement as HTMLElement)?.blur()
    // [要求收敛] 只保留最近的要求：快捷按钮按槽位覆盖、自由输入追加、最多 6 条（演示模式保持旧的累积行为）
    const data = {...task, requests: DEMO ? (r ? [...task.requests, r] : task.requests) : nextRequests(task.requests, r, kind)}
    try {
      if (!DEMO && !live) throw Error('未配置模型，请在 .env 配置 MODEL_KEY 并重启服务。')
      // 已识别过图片：后续调整用识别出的文本；图片仍随请求发送（只有重新分析时才会用到，常规调整复用 analysis 不调用 analyze）
      // 带上已有的原题分析：调整要求/重新生成时服务端直接复用，跳过 analyze 调用（原题变了会重置 task.result，自然重新分析）
      // previous 是上一版结果：自由输入被判定为「指出上一版错误」时，服务端复用策略并带上一版题目做修正
      const result = DEMO ? demo(data) : await submit({
        text: task.recognized || task.text,
        image,
        requests: data.requests,
        analysis: task.result?.analysis,
        feedbackKind: kind,
        previous: task.result ? {strategy: task.result.strategy, question: task.result.question} : undefined
      }, setStage)
      if (result.error) throw Error(result.error)
      // 识别结果只记在 task.recognized 供后续提交使用，不改输入框文本、不移除图片预览
      const recognized = result.analysis.recognition_status === 'complete' && result.analysis.question_text ? result.analysis.question_text : task.recognized
      // 服务端 intent 节点整理后的有效要求（去掉了互相矛盾的旧要求）；存回任务，下次在这份列表上继续追加
      const requests = Array.isArray(result.requests) ? result.requests as string[] : data.requests
      if (result.clarify) {
        // 意图不明确：不把这条反馈记进 requests，保留反馈输入框文字方便教师改写
        save({...task, recognized, result})
      } else {
        save({...data, requests, recognized, result})
        setFeedback('')
      }
      requestAnimationFrame(() => {
        if (matchMedia('(max-width:740px)').matches) resultBox.current?.scrollIntoView({behavior: 'smooth', block: 'start'})
      })
    } catch (e) {
      setMsg((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const {analysis: a, question: q, notice} = task.result || {}

  return (
    <>
      <header>
        <strong><i>∑</i> 变式练习</strong>
        <small>{DEMO ? '本地演示 · 未调用 AI' : mock ? '模拟联调 · 固定响应' : live ? '模型模式' : '未配置模型'}</small>
      </header>
      <main>
        <h1>从一道错题，练到举一反三。</h1>
        <p>{DEMO ? '修改示例数字，体验变式出题。也可以粘贴截图预览。' : mock ? '此模式仅验证接口。任意输入均返回固定方程示例，不执行真实识别或出题。' : live ? '输入一道数学题，生成同考点练习。上传前请遮挡学生姓名。' : '请在 .env 配置 MODEL_KEY 并重启服务。'}</p>
        <section>
          <article>
            <div>
              <b>01　原题</b>
            </div>
            {image && (
              <>
                <img alt="题目预览" src={image} draggable={false}/>
                <div>
                  <small>{DEMO ? '演示仅预览，识别需连接模型' : live ? '请确认题目清晰完整' : '未配置模型，仅预览'}</small>
                </div>
              </>
            )}
            <textarea aria-label="原题" disabled={busy} placeholder="输入题目，或粘贴 / 拖入截图" value={task.text} onChange={e => {
              setMsg('')
              if (task.result || task.recognized) {
                setImage('') // 已生成过的任务改成新文字题时，旧图不再保留
                storeImage('')
              }
              save({...init, text: e.target.value})
            }}/>
            <div className="tools">
              <label className="camera">拍照<input hidden type="file" accept="image/*" capture="environment" onChange={e => {
                upload(e.target.files?.[0])
                e.target.value = ''
              }}/></label>
              <label><span className="pc">↑ 上传图片</span><span className="camera">选相册</span><input hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={e => {
                upload(e.target.files?.[0])
                e.target.value = ''
              }}/></label>
              {DEMO && <button disabled={busy} onClick={() => reset(sample)}>载入示例</button>}
              <button disabled={busy} title="清空当前题目与结果" onClick={() => reset()}>清空重来</button>
            </div>
            <button className="primary" disabled={busy || reading || (!DEMO && !live) || (DEMO && !!image) || (!image && !task.text.trim() && !task.recognized)} onClick={() => go()}>
              {reading ? '正在处理图片…' : busy ? stage + '…' : DEMO && image ? '演示模式仅支持图片预览' : !DEMO && !live ? '请先配置模型' : '生成一道变式题　→'}
            </button>
            {busy && <progress aria-label={stage}/>}
            {busy && stage.includes('配图') && <p>这道题需要配图，生成会慢一些，请耐心等待，不要关闭页面。</p>}
            {msg && <p role="alert">{msg}</p>}
            {a && <p><MathText s={`${a.grade ?? ''}　${a.core_knowledge.join(' · ')}`}/></p>}
            {a?.original_answer && <aside><b>原题答案</b><br/><MathText s={a.original_answer}/></aside>}
            {a?.original_explanation && <aside><b>原题解析</b><br/><MathText s={a.original_explanation}/></aside>}
            {task.requests.length > 0 && <p>调整记录　{task.requests.join(' / ')}</p>}
          </article>
          <article ref={resultBox}>
            <div>
              <b>02　变式题</b>
            </div>
            {notice && <p role="alert"><MathText s={notice}/></p>}
            {q ? (
              <>
                {/* 纯图题（image_only）没有题干文字，只显示配图 */}
                {q.question_text && <h3><MathText s={q.question_text}/></h3>}
                {q.figure?.svg && <Figure svg={q.figure.svg} description={q.figure.description || ''}/>}
                <details key={(q.question_text || '') + (q.figure?.svg || '').slice(0, 200)}>
                  <summary>查看答案与解析</summary>
                  <h3><MathText s={q.answer}/></h3>
                  <MathText s={q.explanation}/>
                </details>
                <div className="choices">
                  {['换个场景', '提高难度', '恢复基础'].map(r => (
                    <button disabled={busy} key={r} onClick={() => go(r, 'preset')}>{r}</button>
                  ))}
                </div>
                <form onSubmit={e => {
                  e.preventDefault()
                  if (feedback.trim()) go(feedback.trim(), 'free')
                }}>
                  <input disabled={busy} value={feedback} placeholder="输入调整要求" onChange={e => setFeedback(e.target.value)}/>
                  <button disabled={busy}>调整 →</button>
                </form>
              </>
            ) : (
              <center>
                <em>×<sup>2</sup>　△　÷</em>
                {busy ? '正在生成并校验…' : '生成后，在这里查看新题和解析'}
              </center>
            )}
          </article>
        </section>
        {busy && <div role="status">{stage}…</div>}
        <footer>文字、结果和压缩后的原图保存在此浏览器中，请在使用前复核题目与答案；共享电脑使用后请点「清空重来」。</footer>
      </main>
    </>
  )
}

export {App}
