import { useCallback, useEffect, useRef, useState } from 'react'
import { describeError, needsUserGesture } from '../errors.ts'
import { downloadText, findFiles, hasFreshToken, hasSession, trashFile, uploadFile, type DriveFile } from '../drive.ts'
import {
  changedElsewhere,
  loadLocalPrefs,
  loadSyncBase,
  mergePrefs,
  normalizePrefs,
  PREFS_FILE,
  PREFS_KEY,
  reconcilePrefs,
  saveLocalPrefs,
  samePrefs,
  saveSyncBase,
  type Prefs,
} from '../prefs.ts'
import type { DriveAccount } from './useGoogleAuth.ts'

export type PrefsSyncStatus = 'local' | 'syncing' | 'synced' | 'error'

/** 変えてから、ドライブに保存するまで待つ時間（続けて変えた分をまとめる） */
const SAVE_DELAY_MS = 1500
/** 画面に戻った時、前に確かめてからこれより経っていれば、ほかの端末の変更を見に行く */
const RECHECK_MS = 10 * 60_000
/** 保存できなかった時に、やり直すまでの時間（続けて失敗するたびに倍にする） */
const RETRY_MIN_MS = 30_000
const RETRY_MAX_MS = 10 * 60_000

/** prefs.json を読む。壊れていれば null（端末の設定で書き直す） */
async function readPrefs(id: string): Promise<Prefs | null> {
  const text = await downloadText(id)
  try {
    return normalizePrefs(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * 設定・予定。変えたらすぐ端末に保存し、ログイン中は少し待ってから Google ドライブにも保存する。
 * 保存の前に毎回ドライブの prefs.json を確かめ、ほかの端末で変えた分と合わせる（上書きで消さない）。
 * トークンが切れて、操作なしでは取り直せない時は onAuthExpired を呼ぶ（次のタップで取り直した後に、残りを保存する）
 */
export function usePrefs(account: DriveAccount | null, onAuthExpired: () => void) {
  const [prefs, setPrefs] = useState<Prefs>(loadLocalPrefs)
  const [status, setStatus] = useState<PrefsSyncStatus>('local')
  const [error, setError] = useState<string | null>(null)
  /** ログイン直後に、ドライブの prefs.json を読み込んでそろえている間（画面に砂時計を出す） */
  const [loading, setLoading] = useState(false)
  /** いまの設定（画面の再描画を待たずに、続けて変えられるように） */
  const latest = useRef(prefs)
  /** 前の版で、ログインしたまま使っていた端末か */
  const [legacy] = useState(hasSession)
  /** ログイン中だけ入る: 少し待ってからドライブに保存する */
  const schedule = useRef<(() => void) | null>(null)

  const put = useCallback((next: Prefs, save = true) => {
    latest.current = next
    if (save) saveLocalPrefs(next)
    setPrefs(next)
  }, [])

  /** 別のタブで変えたものを取り込む */
  const pullTabs = useCallback(() => {
    const other = changedElsewhere()
    if (other) put(other, false)
  }, [put])

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === PREFS_KEY) pullTabs()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [pullTabs])

  useEffect(() => {
    if (!account) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStatus('local')
      setLoading(false)
      return
    }
    let cancelled = false
    let running = false
    let again = false
    let failures = 0
    let checkedAt = 0
    let saveTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    /** 最後に読み書きしたドライブのファイルと、その内容（変わっていなければ読み直さない） */
    let known: DriveFile | null = null
    let knownPrefs: Prefs | null = null

    const syncOnce = async (first: boolean) => {
      const files = await findFiles(account.folderId, PREFS_FILE)
      if (cancelled) return
      const file = files[0] as DriveFile | undefined
      if (!file) knownPrefs = null
      else if (file.id !== known?.id || file.modifiedTime !== known.modifiedTime) knownPrefs = await readPrefs(file.id)
      known = file ?? null
      // 同じ名前のファイルが 2 つ以上できていたら、内容を 1 つにまとめる
      let remote = knownPrefs
      const extras = first ? files.slice(1) : []
      for (const extra of extras) {
        const other = await readPrefs(extra.id)
        if (other) remote = remote ? mergePrefs(null, other, remote) : other
      }
      if (cancelled) return

      pullTabs()
      const before = latest.current
      const next = reconcilePrefs(before, remote, loadSyncBase(), account.id ?? null, legacy)
      if (!knownPrefs || !samePrefs(next, knownPrefs)) {
        const saved = await uploadFile({
          id: file?.id,
          name: PREFS_FILE,
          mimeType: 'application/json',
          blob: new Blob([JSON.stringify(next, null, 2)], { type: 'application/json' }),
          parentId: account.folderId,
        })
        if (cancelled) return
        known = saved
        knownPrefs = next
      }
      pullTabs()
      saveSyncBase({ account: account.id ?? null, prefs: next })
      // 送っている間に変えたものは、その上に重ねる（あとから schedule で保存される）
      const cur = latest.current
      const merged = cur === before ? next : mergePrefs(before, cur, next)
      if (merged.updatedAt !== cur.updatedAt || !samePrefs(merged, cur)) put(merged)
      for (const extra of extras) await trashFile(extra.id).catch((e) => console.error('[prefs-merge]', e))
    }

    const sync = async (first = false) => {
      if (running) {
        again = true
        return
      }
      running = true
      clearTimeout(saveTimer)
      clearTimeout(retryTimer)
      saveTimer = undefined
      setStatus('syncing')
      if (first) setLoading(true)
      try {
        do {
          again = false
          await syncOnce(first)
        } while (again && !cancelled)
        if (cancelled) return
        failures = 0
        checkedAt = Date.now()
        setStatus('synced')
        setError(null)
      } catch (e) {
        if (cancelled) return
        console.error('[prefs-sync]', e)
        setStatus('error')
        setError(describeError(e))
        failures++
        if (needsUserGesture(e)) onAuthExpired()
        else retryTimer = setTimeout(() => void sync(), Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1)))
      } finally {
        running = false
        // 成功しても失敗しても砂時計を消す（取り消された時は、次の読み込みかログアウトが受け持つ）
        if (!cancelled) setLoading(false)
      }
    }

    schedule.current = () => {
      clearTimeout(saveTimer)
      saveTimer = setTimeout(() => void sync(), SAVE_DELAY_MS)
    }
    const onVisible = () => {
      if (document.visibilityState === 'hidden') {
        // アプリを閉じる・切り替える時は、待たずに保存する
        if (saveTimer !== undefined) void sync()
      } else if (failures > 0 || (Date.now() - checkedAt > RECHECK_MS && hasFreshToken())) void sync()
    }
    const onOnline = () => {
      if (failures > 0) void sync()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    void sync(true)
    return () => {
      cancelled = true
      schedule.current = null
      clearTimeout(saveTimer)
      clearTimeout(retryTimer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [account, legacy, onAuthExpired, pullTabs, put])

  const update = useCallback(
    (change: (cur: Prefs) => Prefs) => {
      pullTabs()
      const cur = latest.current
      const next = change(cur)
      if (next === cur) return
      put({ ...next, updatedAt: Date.now() })
      schedule.current?.()
    },
    [pullTabs, put],
  )

  return { prefs, update, status, error, loading }
}

export type PrefsState = ReturnType<typeof usePrefs>
