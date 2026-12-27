import {createServer} from 'node:http'

// 固定响应：任何输入都返回同一道样例题 2x+1=5，用于验证前后端接口链路
const analysis = {question_text: '2x=4', subject: '数学', recognition_status: 'complete', grade: null, question_type: null, core_knowledge: ['方程'], auxiliary_knowledge: [], solution_approach: '两边同时除以 2', original_answer: 'x=2', difficulty: '基础', original_explanation: '两边同时除以 2，得 $x=2$。', uncertainties: [], needs_image: false, figure_note: ''}
const strategy = {target_difficulty: '基础', selected_strategies: ['C'], core_knowledge: ['方程'], reason: '改变条件'}
const generate = {question_text: '2x+1=5', answer: '2', explanation: '2x=4', applied_strategies: ['C'], generation_notes: ''}
const checks = {}
for (const k of ['mathematical_correctness', 'core_knowledge_consistency', 'question_type_consistency', 'key_ability_consistency', 'question_completeness', 'variation_effectiveness', 'difficulty_alignment']) {
  checks[k] = {status: 'pass', severity: 'none', issue: '', suggestion: ''}
}
const validate = {checks, overall_result: 'pass', display_decision: 'display', failure_type: 'none', summary: '模拟校验'}
const data = {QuestionAnalysis: analysis, VariantStrategy: strategy, VariantQuestion: generate, QuestionValidation: validate, FeedbackIntent: {intent: 'adjust', reason: '模拟固定响应', effective_requests: []}}

createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const {messages} = JSON.parse(raw)
  // 从 system prompt 末尾取节点名，返回对应固定结果
  const {title} = JSON.parse(messages[0].content.split('JSON Schema ').at(-1))
  console.log(title, Array.isArray(messages[1].content) ? '图片' : '文本')
  await new Promise(resolve => setTimeout(resolve, 350))
  // intent 节点：原样返回请求里的 requests 作为有效要求，便于联调时保留要求列表
  const reply = title === 'FeedbackIntent'
    ? {...data.FeedbackIntent, effective_requests: JSON.parse(messages[1].content).requests || []}
    : data[title]
  res.end(JSON.stringify({choices: [{message: {content: JSON.stringify(reply)}}]}))
}).listen(3219, '127.0.0.1')
