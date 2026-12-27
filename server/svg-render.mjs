/**
 * 生图流程的 SVG 工具：[清洗] sanitizeSvg() 去掉脚本/事件/外部引用等危险内容；[渲染] renderSvgToPng() 把 SVG 渲染成 PNG data URL。
 * 渲染产物只用于视觉模型整体校验时「看图」；前端展示仍用清洗后的 SVG 原文。
 */
import sharp from 'sharp'

/** [清洗] 轻量消毒：去掉 script / foreignObject / 事件属性 / javascript 链接。前端再以 <img>（blob URL）展示，SVG 内的脚本不会执行，双重防护。 */
export function sanitizeSvg(svg) {
  return String(svg)
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(\shref|\sxlink:href)\s*=\s*("|')?\s*javascript:[^"'\s>]*/gi, '')
}

/** [渲染] SVG 代码 → PNG data URL。渲染失败会抛错，由调用方视为该轮校验失败（不通过即退回生成）。 */
export async function renderSvgToPng(svg, {maxWidth = 1024} = {}) {
  const buf = await sharp(Buffer.from(svg), {density: 144})
    .flatten({background: '#ffffff'})
    .resize({width: maxWidth, withoutEnlargement: true})
    .png()
    .toBuffer()
  return 'data:image/png;base64,' + buf.toString('base64')
}
