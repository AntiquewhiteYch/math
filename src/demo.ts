import type {TaskState} from './types'

/** 内置示例题（和倍关系） */
export const sample = '一本书已经读了 18 页，剩下的页数是已读页数的 3 倍。这本书共有多少页？'

/**
 * 本地演示出题：只支持内置和倍题句式，不调用模型。
 * 返回结构与后端四节点输出一致，由 App 在未接模型时调用。
 */
export function demo({text, requests}: TaskState) {
  const m = text.match(/^一本书已经读了\s*(\d+)\s*页，剩下的页数是已读页数的\s*(\d+)\s*倍。这本书共有多少页？$/)
  if (!m || +m[1] < 1 || +m[1] > 999 || +m[2] < 2 || +m[2] > 20) {
    throw Error('本地演示仅支持示例句式。请修改页数（1–999）或倍数（2–20），其他题型需接入模型。')
  }
  let hard = false, k = 0
  for (const r of requests) {
    if (/难|提高/.test(r)) hard = true
    else if (/简单|基础/.test(r)) hard = false
    else if (/换|场景/.test(r)) k++
    else throw Error('演示支持“换个场景”“提高难度”“恢复基础”。')
  }
  const [place, a, b, u] = [['花店', '百合', '玫瑰', '枝'], ['果园', '梨树', '桃树', '棵'], ['体育室', '篮球', '足球', '个']][k % 3]
  const x = +m[1] + 4 + k
  const y = +m[2]
  const total = x * (1 + y)
  const diff = x * (y - 1)
  return {
    analysis: {
      core_knowledge: ['和倍关系'],
      grade: '小学数学',
      solution_approach: hard ? '先根据相差的份数和数量求出 1 份，再求总数。' : '把一份量看作 1 份，找出总份数，先求 1 份再求总数。',
      original_answer: (+m[1] * (1 + +m[2])) + ' 页',
      original_explanation: '把已读页数看作 1 份，剩下的页数是 ' + m[2] + ' 份，共 ' + (1 + +m[2]) + ' 份，' + m[1] + ' × ' + (1 + +m[2]) + ' = ' + (+m[1] * (1 + +m[2])) + '（页）。'
    },
    strategy: {
      target_difficulty: hard ? '提高' : '基础',
      reason: hard ? '把已知数量改为两者的差，先求一份量。' : '换到新的生活场景，仍需找出一份量和总份数。'
    },
    question: {
      question_text: place + '里，' + (hard ? b + '比' + a + '多 ' + diff + ' ' + u : '有 ' + x + ' ' + u + a) + '，' + b + '的数量是' + a + '的 ' + y + ' 倍。' + a + '和' + b + '一共有多少' + u + '？',
      answer: total + ' ' + u,
      explanation: (hard ? '两者相差 ' + (y - 1) + ' 份，' + a + '有 ' + diff + ' ÷ ' + (y - 1) + ' = ' + x + ' ' + u + '。\n' : '') + '把' + a + '的数量看作 1 份，' + b + '就有 ' + y + ' 份。\n总数为 ' + x + ' × (1 + ' + y + ') = ' + total + '（' + u + '）。'
    }
  }
}
