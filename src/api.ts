/** 提交任务并流式读取 NDJSON：先收到 stage 进度，最后收到结果对象 */
export async function submit(payload: object, progress: (s: string) => void) {
  const res = await fetch('/api/variant-tasks', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'Accept': 'application/x-ndjson'},
    body: JSON.stringify(payload)
  })
  if (!res.ok || !res.body) throw Error('服务不可用，请稍后重试')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  while (true) {
    const {done, value} = await reader.read()
    buffer += value || ''
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      const item = JSON.parse(line)
      if (item.stage) progress(item.stage)
      else return item
    }
    if (done) throw Error('连接中断，请重试')
  }
}
