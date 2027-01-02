import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergePrefs, normalizePrefs, reconcilePrefs, samePrefs, tripNights } from './prefs.ts'

test('壊れた・知らない値は捨てる', () => {
  const p = normalizePrefs({
    favorites: ['tokyo', 'atlantis', 'tokyo'],
    homeCity: 'mars',
    trips: [
      { id: 'a', city: 'osaka', checkin: '2026-12-24', nights: 2, note: 'x' },
      { id: 'b', city: 'osaka', checkin: 'tomorrow', nights: 2 },
    ],
    starred: ['e1', 3],
    updatedAt: 5,
  })
  assert.deepEqual(p.favorites, ['tokyo'])
  assert.equal(p.homeCity, null)
  assert.equal(p.trips.length, 1)
  assert.deepEqual(p.starred, ['e1'])
  assert.equal(normalizePrefs(null).updatedAt, 0)
})

const trip = (id: string, checkin: string, seen: number | null = 1) => ({ id, city: 'osaka', checkin, nights: 1, note: '', seen })

test('別々の端末で足した・消したものが、どちらも残る', () => {
  const base = normalizePrefs({ favorites: ['tokyo', 'kyoto'], trips: [trip('a', '2026-12-24')], starred: ['e1'], updatedAt: 10 })
  const local = normalizePrefs({ ...base, favorites: ['tokyo', 'kyoto', 'osaka'], trips: [trip('a', '2026-12-24', 3)], theme: 'dark', updatedAt: 20 })
  const remote = normalizePrefs({ ...base, favorites: ['kyoto', 'naha'], trips: [trip('a', '2026-12-24'), trip('b', '2026-12-25')], starred: [], lang: 'en', updatedAt: 30 })
  const m = mergePrefs(base, local, remote)
  assert.deepEqual(m.favorites, ['kyoto', 'naha', 'osaka'])
  assert.deepEqual(m.trips.map((t) => [t.id, t.seen]), [['a', 3], ['b', 1]])
  assert.deepEqual(m.starred, [])
  assert.equal(m.theme, 'dark')
  assert.equal(m.lang, 'en')
  assert.equal(m.updatedAt, 31)
})

test('片方だけが変わっていれば、変わったほうと同じになる', () => {
  const base = normalizePrefs({ favorites: ['tokyo'], theme: 'dark', updatedAt: 10 })
  const changed = normalizePrefs({ favorites: ['osaka', 'tokyo'], theme: 'auto', updatedAt: 20 })
  assert.deepEqual(mergePrefs(base, base, changed), changed)
  assert.ok(samePrefs(mergePrefs(base, changed, base), { ...changed, favorites: ['tokyo', 'osaka'] }))
})

test('同じ日を両方の端末で ★ にしても、1 つにまとめる', () => {
  const base = normalizePrefs({})
  const m = mergePrefs(base, normalizePrefs({ trips: [trip('a', '2026-12-24')], updatedAt: 1 }), normalizePrefs({ trips: [trip('b', '2026-12-24')], updatedAt: 2 }))
  assert.deepEqual(m.trips.map((t) => t.id), ['b'])
})

test('ゲストで使った後にログインしても、ドライブの内容が消えない', () => {
  const guest = normalizePrefs({ favorites: ['naha'], theme: 'dark', updatedAt: 100 })
  const drive = normalizePrefs({ favorites: ['tokyo'], homeCity: 'tokyo', rakuten: { appId: 'x', accessKey: 'y' }, trialStart: 5, updatedAt: 50 })
  const m = reconcilePrefs(guest, drive, null, 'u1')
  assert.deepEqual(m.favorites, ['tokyo', 'naha'])
  assert.equal(m.homeCity, 'tokyo')
  assert.equal(m.rakuten?.appId, 'x')
  assert.equal(m.trialStart, 5)
  assert.equal(m.theme, 'dark')
  // ドライブにまだない・消された時は、端末の内容を書く
  assert.equal(reconcilePrefs(guest, null, null, 'u1'), guest)
  assert.equal(reconcilePrefs(guest, null, { account: 'u1', prefs: drive }, 'u1'), guest)
})

test('別のアカウントに切り替えたら、前のアカウントのものを持ち込まない', () => {
  const a = normalizePrefs({ favorites: ['tokyo'], rakuten: { appId: 'x', accessKey: 'y' }, trialStart: 5, lang: 'en', updatedAt: 100 })
  const local = { ...a, favorites: [...a.favorites, 'naha' as const], updatedAt: 110 }
  const b = normalizePrefs({ favorites: ['osaka'], trialStart: 70, updatedAt: 60 })
  const m = reconcilePrefs(local, b, { account: 'u1', prefs: a }, 'u2')
  assert.deepEqual(m.favorites, ['osaka', 'naha'])
  assert.equal(m.rakuten, null)
  assert.equal(m.trialStart, 70)
  const fresh = reconcilePrefs(a, null, { account: 'u1', prefs: a }, 'u2')
  assert.deepEqual(fresh.favorites, [])
  assert.equal(fresh.rakuten, null)
  assert.equal(fresh.trialStart, null)
  assert.equal(fresh.lang, 'en')
})

test('前の版から使っている端末は、ドライブのほうが新しければそれに合わせる', () => {
  const local = normalizePrefs({ favorites: ['tokyo', 'naha'], updatedAt: 10 })
  const drive = normalizePrefs({ favorites: ['tokyo'], updatedAt: 20 })
  assert.equal(reconcilePrefs(local, drive, null, 'u1', true), drive)
})

test('泊ごとの日付（月をまたぐ）', () => {
  assert.deepEqual(tripNights({ id: 'x', city: 'tokyo', checkin: '2026-12-30', nights: 3, note: '' }), ['2026-12-30', '2026-12-31', '2027-01-01'])
})

test('言語・配色も残す（知らない値は既定に）', () => {
  const p = normalizePrefs({ lang: 'en', theme: 'dark' })
  assert.equal(p.lang, 'en')
  assert.equal(p.theme, 'dark')
  const q = normalizePrefs({ lang: 'fr', theme: 'pink' })
  assert.equal(q.lang, null)
  assert.equal(q.theme, 'auto')
})

test('楽天のキー・お試しの開始日（空のキーは未登録に）', () => {
  const p = normalizePrefs({ rakuten: { appId: ' abc ', accessKey: 'k' }, trialStart: 1000 })
  assert.deepEqual(p.rakuten, { appId: 'abc', accessKey: 'k' })
  assert.equal(p.trialStart, 1000)
  const q = normalizePrefs({ rakuten: { appId: '', accessKey: 'k' }, trialStart: 'x' })
  assert.equal(q.rakuten, null)
  assert.equal(q.trialStart, null)
})
