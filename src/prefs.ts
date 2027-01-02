/**
 * 利用者の設定・ウォッチリスト（お気に入りの都市・ウォッチする日・印を付けたイベント）。端末（localStorage）に保存し、ログイン中は Google ドライブの HotelYoho/prefs.json にも保存して、
 * 同じアカウントの端末で共通にする（別々の端末で変えたものは、前に同期した時の内容と比べて両方を残す）。
 */
import { isCityId, type CityId } from './cities.ts'
import type { Lang } from './i18n/context.ts'
import type { ThemePreference } from './theme.ts'

export interface Trip {
  id: string
  city: CityId
  /** チェックイン */
  checkin: string
  /** 泊数 */
  nights: number
  note: string
  /**
   * 最後にウォッチリストで見た時の顔（泊のうちいちばん困った顔。0〜4）。
   * いまの予報と違えば「悪化・改善」を知らせる。まだ予報の範囲外なら null
   */
  seen: number | null
}

export interface Prefs {
  /** 地図・一覧で上に出す都市 */
  favorites: CityId[]
  /** カレンダーで最初に開く都市 */
  homeCity: CityId | null
  trips: Trip[]
  /** 印を付けたイベント */
  starred: string[]
  /** 自分で選んだ言語（選んでいなければ null = 端末の言語）。同じアカウントの端末で共通 */
  lang: Lang | null
  /** 配色。同じアカウントの端末で共通 */
  theme: ThemePreference
  /**
   * 利用者が自分で取った、楽天ウェブサービスのアプリ ID・アクセスキー（access.ts の own）。
   * 利用者の端末と、利用者自身の Google ドライブにだけ保存し、楽天の API にだけ送る
   */
  rakuten: { appId: string; accessKey: string } | null
  /** 作者のキーでのお試しを始めた時刻（ミリ秒）。初めてログインした時に入れる */
  trialStart: number | null
  /** 最後に変えた時刻（ミリ秒）。端末とドライブのどちらが新しいかの判定に使う */
  updatedAt: number
}

export const PREFS_KEY = 'hotelyoho-prefs'
export const PREFS_FILE = 'prefs.json'

export const EMPTY_PREFS: Prefs = {
  favorites: [],
  homeCity: null,
  trips: [],
  starred: [],
  lang: null,
  theme: 'auto',
  rakuten: null,
  trialStart: null,
  updatedAt: 0,
}

function isTrip(t: unknown): t is Trip {
  if (typeof t !== 'object' || t === null) return false
  const v = t as Partial<Trip>
  return (
    typeof v.id === 'string' &&
    isCityId(v.city) &&
    typeof v.checkin === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(v.checkin) &&
    typeof v.nights === 'number' &&
    v.nights >= 1 &&
    v.nights <= 14
  )
}

/** 読み込んだもの（古い形・壊れたものを含む）を、使える形にそろえる */
export function normalizePrefs(raw: unknown): Prefs {
  if (typeof raw !== 'object' || raw === null) return { ...EMPTY_PREFS }
  const v = raw as Record<string, unknown>
  const favorites = Array.isArray(v.favorites) ? [...new Set(v.favorites.filter(isCityId))] : []
  const trips = Array.isArray(v.trips)
    ? v.trips.filter(isTrip).map((t) => ({
        ...t,
        note: typeof t.note === 'string' ? t.note.slice(0, 200) : '',
        seen: typeof t.seen === 'number' && t.seen >= 0 && t.seen <= 4 ? t.seen : null,
      }))
    : []
  const rk = v.rakuten as { appId?: unknown; accessKey?: unknown } | null | undefined
  const appId = typeof rk?.appId === 'string' ? rk.appId.trim().slice(0, 200) : ''
  const accessKey = typeof rk?.accessKey === 'string' ? rk.accessKey.trim().slice(0, 200) : ''
  const starred = Array.isArray(v.starred) ? [...new Set(v.starred.filter((s): s is string => typeof s === 'string'))] : []
  return {
    favorites,
    homeCity: isCityId(v.homeCity) ? v.homeCity : null,
    trips,
    starred,
    lang: v.lang === 'ja' || v.lang === 'en' ? v.lang : null,
    theme: v.theme === 'light' || v.theme === 'dark' ? v.theme : 'auto',
    rakuten: appId ? { appId, accessKey } : null,
    trialStart: typeof v.trialStart === 'number' && Number.isFinite(v.trialStart) && v.trialStart > 0 ? v.trialStart : null,
    updatedAt: typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
  }
}

/** 変えた時刻を除いて、同じ内容か（どちらも normalizePrefs を通したもの） */
export function samePrefs(a: Prefs, b: Prefs): boolean {
  const body = (p: Prefs) =>
    JSON.stringify([
      p.favorites,
      p.homeCity,
      p.trips.map((t) => [t.id, t.city, t.checkin, t.nights, t.note, t.seen]),
      p.starred,
      p.lang,
      p.theme,
      p.rakuten && [p.rakuten.appId, p.rakuten.accessKey],
      p.trialStart,
    ])
  return body(a) === body(b)
}

/** 並びの合わせ込み: 片方だけで足したものは足し、片方だけで消したものは消す */
function mergeList<T>(base: T[], local: T[], remote: T[], keyOf: (v: T) => string): T[] {
  const inBase = new Set(base.map(keyOf))
  const inLocal = new Set(local.map(keyOf))
  const inRemote = new Set(remote.map(keyOf))
  return [
    ...remote.filter((v) => inLocal.has(keyOf(v)) || !inBase.has(keyOf(v))),
    ...local.filter((v) => !inRemote.has(keyOf(v)) && !inBase.has(keyOf(v))),
  ]
}

/**
 * 端末とドライブの両方で変わっていても、どちらの変更も残るように合わせる。
 * base は前に同期した時の内容。null（初めて合わせる時）なら、一覧は両方のものをすべて残し、ほかは新しいほうの選んだ値を使う
 */
export function mergePrefs(base: Prefs | null, local: Prefs, remote: Prefs): Prefs {
  const b = base ?? EMPTY_PREFS
  const newer = remote.updatedAt > local.updatedAt ? remote : local
  const older = newer === local ? remote : local
  const pick = <K extends 'homeCity' | 'lang' | 'theme' | 'rakuten'>(k: K): Prefs[K] => {
    const same = (x: Prefs, y: Prefs) => JSON.stringify(x[k]) === JSON.stringify(y[k])
    return same(newer, b) ? older[k] : newer[k]
  }
  const baseTrips = new Map(b.trips.map((t) => [t.id, t]))
  const localTrips = new Map(local.trips.map((t) => [t.id, t]))
  // 同じ日を両方の端末で ★ にした時は、1 つにまとめる（2 つ残ると、★ を外しても片方が残るため）
  const plan = (t: Trip) => `${t.city}|${t.checkin}|${t.nights}|${t.note}`
  const added = new Set(remote.trips.filter((t) => !localTrips.has(t.id)).map(plan))
  const trips = mergeList(
    b.trips,
    local.trips.filter((t) => baseTrips.has(t.id) || remote.trips.some((r) => r.id === t.id) || !added.has(plan(t))),
    remote.trips,
    (t) => t.id,
  ).map((t) => {
    const mine = localTrips.get(t.id)
    const before = baseTrips.get(t.id)
    return mine && (!before || mine.seen !== before.seen) ? mine : t
  })
  const starts = [local.trialStart, remote.trialStart].filter((v) => v !== null)
  const merged: Prefs = {
    favorites: mergeList(b.favorites, local.favorites, remote.favorites, String),
    homeCity: pick('homeCity'),
    trips,
    starred: mergeList(b.starred, local.starred, remote.starred, String),
    lang: pick('lang'),
    theme: pick('theme'),
    rakuten: pick('rakuten'),
    trialStart: starts.length > 0 ? Math.min(...starts) : null,
    updatedAt: 0,
  }
  // ドライブと同じ内容なら、時刻もドライブに合わせる。違えば、どちらよりも古くならないようにする
  merged.updatedAt = samePrefs(merged, remote) ? remote.updatedAt : Math.max(local.updatedAt, remote.updatedAt + 1)
  return merged
}

/** 前に同期した時の内容と、そのアカウント（分からない時は null） */
export interface SyncBase {
  account: string | null
  prefs: Prefs
}

/**
 * ドライブの prefs.json（なければ null）と端末の設定から、両方に残す内容を決める。
 * legacy: この仕組みの前の版で、ログインして使っていた端末か（base がなくても、ドライブと同期していた）
 */
export function reconcilePrefs(local: Prefs, remote: Prefs | null, base: SyncBase | null, account: string | null, legacy = false): Prefs {
  // 別のアカウントに切り替えた: 前のアカウントのもの（楽天のキーなど）は持ち込まず、その後に変えた分だけを足す
  if (base && base.account !== null && account !== null && base.account !== account) {
    const next = mergePrefs(base.prefs, { ...local, trialStart: null }, remote ?? EMPTY_PREFS)
    return remote ? next : { ...next, lang: local.lang, theme: local.theme, updatedAt: local.updatedAt }
  }
  if (!remote) return local
  if (!base && legacy && remote.updatedAt >= local.updatedAt) return remote
  return mergePrefs(base?.prefs ?? null, local, remote)
}

/** この画面が最後に読み書きした、端末の保存の中身。違っていれば、別のタブで変えたもの */
let lastRaw: string | null = null

export function loadLocalPrefs(): Prefs {
  try {
    lastRaw = localStorage.getItem(PREFS_KEY)
    return normalizePrefs(lastRaw ? JSON.parse(lastRaw) : null)
  } catch {
    return { ...EMPTY_PREFS }
  }
}

/** 別のタブで変えられていれば、その内容。変わっていなければ null */
export function changedElsewhere(): Prefs | null {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    return raw === null || raw === lastRaw ? null : loadLocalPrefs()
  } catch {
    return null
  }
}

export function saveLocalPrefs(prefs: Prefs) {
  try {
    const raw = JSON.stringify(prefs)
    localStorage.setItem(PREFS_KEY, raw)
    lastRaw = raw
  } catch {
    // 保存できなくても、その回は使える
  }
}

const BASE_KEY = 'hotelyoho-prefs-base'

export function loadSyncBase(): SyncBase | null {
  try {
    const v = JSON.parse(localStorage.getItem(BASE_KEY) ?? 'null') as { account?: unknown; prefs?: unknown } | null
    return v && typeof v.prefs === 'object' && v.prefs !== null
      ? { account: typeof v.account === 'string' ? v.account : null, prefs: normalizePrefs(v.prefs) }
      : null
  } catch {
    return null
  }
}

export function saveSyncBase(base: SyncBase) {
  try {
    localStorage.setItem(BASE_KEY, JSON.stringify(base))
  } catch {
    // 保存できなければ、次は初めて合わせる時と同じ扱いになる（消えることはない）
  }
}

/** 予定の泊ごとの日付 */
export function tripNights(trip: Trip): string[] {
  const out: string[] = []
  const [y, m, d] = trip.checkin.split('-').map(Number)
  for (let i = 0; i < trip.nights; i++) {
    const date = new Date(Date.UTC(y, m - 1, d + i))
    out.push(date.toISOString().slice(0, 10))
  }
  return out
}
