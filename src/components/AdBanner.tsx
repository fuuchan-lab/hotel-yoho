import { useEffect, useRef } from 'react'
import { useAdsOff } from '../adsOff.ts'
import { ADSENSE_CLIENT, ADSENSE_SLOT, adsEnabled, loadAdsense } from '../ads.ts'

declare global {
  interface Window {
    adsbygoogle?: unknown[]
  }
}

/** Web 版だけの広告（Google AdSense）。Android アプリの中や、未設定の時は何も出さない */
export function AdBanner() {
  const adsOff = useAdsOff()
  const enabled = adsEnabled() && !adsOff
  const ref = useRef<HTMLModElement>(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    loadAdsense()
      .then(() => {
        if (cancelled || !ref.current || ref.current.dataset.adsbygoogleStatus) return
        ;(window.adsbygoogle ??= []).push({})
      })
      .catch(() => {}) // 広告ブロックなどで読み込めなくても、アプリには影響しない
    return () => {
      cancelled = true
    }
  }, [enabled])
  if (!enabled) return null
  return (
    <aside className="ad-slot" aria-label="Advertisement">
      <ins ref={ref} className="adsbygoogle" style={{ display: 'inline-block', width: 320, height: 50 }} data-ad-client={ADSENSE_CLIENT} data-ad-slot={ADSENSE_SLOT} />
    </aside>
  )
}
