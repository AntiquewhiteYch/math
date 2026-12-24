import katex from 'katex'
import 'katex/dist/katex.min.css'

/** 把文本中的 $...$ / $$...$$ 渲染为 KaTeX 公式，其余内容按原文显示 */
export function MathText({s}: {s: string}) {
  return (
    <>
      {s.split(/(\$\$[^$]+\$\$|\$[^$]+\$)/g).map((v, i) =>
        i % 2 ? (
          <span
            key={i}
            dangerouslySetInnerHTML={{
              __html: katex.renderToString(
                v.replace(/^\$+|\$+$/g, ''),
                {throwOnError: false, maxExpand: 500, displayMode: v.startsWith('$$')}
              )
            }}
          />
        ) : (
          v
        )
      )}
    </>
  )
}
