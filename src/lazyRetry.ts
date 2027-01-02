import { lazy, type ComponentType } from 'react'

const RETRY_MS = [1000, 3000, 8000, 20_000]

/** 読み込めなかった CSS を読み直す（部品の読み込みは、2 回目には CSS を確かめないため） */
function reloadStyles() {
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (!link.href.startsWith(location.origin)) continue
    let ok = false
    try {
      ok = (link.sheet?.cssRules.length ?? 0) > 0
    } catch {
      // 読み込めなかった CSS は、中身を見られないことがある
    }
    if (!ok) link.replaceWith(link.cloneNode())
  }
}

/**
 * 分けて読み込む画面・地図。電波が悪くて読み込めなかった時は、間を置いてやり直す
 * （React の lazy は 1 度失敗すると、アプリ全体が消えて真っ白になるため。待つ間は Suspense の fallback が出る）
 */
export function lazyRetry<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy(async () => {
    for (let i = 0; ; i++) {
      try {
        return { default: await load() }
      } catch (e) {
        console.error('[lazy]', e)
        await new Promise((r) => setTimeout(r, RETRY_MS[Math.min(i, RETRY_MS.length - 1)]))
        reloadStyles()
      }
    }
  })
}
