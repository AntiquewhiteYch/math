/** 一次变式任务的状态（随输入保存在浏览器 localStorage） */
export interface TaskState {
  text: string
  requests: string[]
  recognized?: string // 图片识别出的题目文本：只供后续提交使用，不改页面输入框、不移除图片预览
  result: VariantResult | null
}

/** 后端 workflow.run 的返回结构；字段细节由 server/schemas/*.json 约束，这里保持宽松 */
export interface VariantResult {
  analysis?: any
  strategy?: any
  question?: any
  notice?: string
  error?: string
}
