/**
 * Googleログイン（Google Identity Services のトークン方式）と Google ドライブ操作。
 * CapLog と同じ方式: ログイン状態とアクセストークンを localStorage に保存し、
 * 再訪問時は有効なトークンを再利用、期限切れなら無言で再取得を試みる。
 */

import { checkAdsAllowlist } from './adsOff.ts'
import { createTokenWaiter } from './tokenWaiter.ts'

export const driveConfig = {
  // 保存先のフォルダー名。言語に関わらず同じ。同じアカウントでログインした全端末が、このフォルダーに集約する
  folderName: 'HotelYoho',
  legacyFolderNames: [] as string[],
  // 公開されるクライアントID（秘密ではない）。当面は LeadLog と同じ OAuth クライアント（承認済みの生成元に
  // https://fuuchan-lab.github.io が登録済み。独自ドメインを使う時は追加が必要）を使う。ホテル予報専用のクライアントを作ったら、
  // .env.local（または GitHub Actions の変数）の VITE_GOOGLE_CLIENT_ID で差し替える。
  clientId:
    (import.meta.env?.VITE_GOOGLE_CLIENT_ID as string | undefined) ||
    '942895331241-pjiplv9bi1but307aia3ansjp2d71ro0.apps.googleusercontent.com',
  scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile',
}

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

const TOKEN_KEY = 'hotelyoho-drive-token'
const SESSION_KEY = 'hotelyoho-drive-session'

let accessToken: string | null = null
let folderIdCache: string | null = null
/**
 * 前回ログインしたアカウントのメールアドレス。Google に伝えると、アカウントを選ぶ画面を飛ばせる
 * （Google にそのアカウントでログイン済みなら、ポップアップは開いてすぐ閉じる）。
 * メールアドレスを受け取る権限（userinfo.email）がないため、今は分かる時だけ使う
 */
let loginHint: string | null = null
/** ドライブへのアクセスのチェックを外された後は、次のログインで確認画面を必ず出す（チェックを入れ直せるように） */
let forceConsent = false

export function setLoginHint(email: string | null) {
  loginHint = email
}

export function isDriveConfigured(): boolean {
  return driveConfig.clientId.trim() !== '' && driveConfig.clientId.trim() !== 'YOUR_GOOGLE_CLIENT_ID'
}

export function hasSession(): boolean {
  try {
    return localStorage.getItem(SESSION_KEY) === '1'
  } catch {
    return false
  }
}

export function setSession(active: boolean) {
  try {
    if (active) localStorage.setItem(SESSION_KEY, '1')
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    // 保存できなくても、その回のログインは有効
  }
}

function storeToken(token: string, expiresInSeconds: string | number) {
  const ms = Number(expiresInSeconds) > 0 ? Number(expiresInSeconds) * 1000 : 55 * 60_000
  try {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken: token, expiresAt: Date.now() + ms }))
  } catch {
    // トークンはメモリ上でも使える
  }
}

/** 前回保存した有効なトークンがあればメモリに戻して true を返す */
export function restoreStoredToken(): boolean {
  try {
    const raw = localStorage.getItem(TOKEN_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw) as { accessToken?: string; expiresAt?: number }
    if (!parsed.accessToken || !Number.isFinite(parsed.expiresAt)) return false
    if ((parsed.expiresAt as number) <= Date.now() + 30_000) return false
    accessToken = parsed.accessToken
    return true
  } catch {
    return false
  }
}

/** 手元のトークンが、まだ使えるはずか（無駄なログイン画面を出さずに、ドライブを読みに行けるか） */
export function hasFreshToken(): boolean {
  if (!accessToken) return false
  try {
    const expiresAt = (JSON.parse(localStorage.getItem(TOKEN_KEY) ?? 'null') as { expiresAt?: number } | null)?.expiresAt
    return typeof expiresAt === 'number' && expiresAt > Date.now() + 30_000
  } catch {
    return false
  }
}

/** フォルダーを覚えたものを捨てる（ログインし直した時は、別のアカウントのことがあるため） */
export function forgetFolder() {
  folderIdCache = null
}

export function clearToken() {
  accessToken = null
  folderIdCache = null
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // 無視
  }
}

function isGisLoaded(): boolean {
  return typeof google !== 'undefined' && !!google.accounts?.oauth2
}

/** 電波がない時に開くと、index.html の Google のスクリプトは読み込めないまま残る。ネットが戻った後に、もう一度読み込む */
function reloadGis() {
  if (document.readyState !== 'complete' || navigator.onLine === false) return
  const s = document.createElement('script')
  s.async = true
  s.src = 'https://accounts.google.com/gsi/client'
  s.onload = s.onerror = () => s.remove()
  document.head.appendChild(s)
}

function waitForGis(timeoutMs = 5000): Promise<void> {
  reloadGis()
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (isGisLoaded()) resolve()
      else if (Date.now() - start > timeoutMs) reject(new Error('google-identity-not-loaded'))
      else setTimeout(tick, 100)
    }
    tick()
  })
}

/** ポップアップが閉じた通知のあと、トークンが届くのを待つ時間 */
const LOGIN_GRACE_MS = 8000
/** ログイン画面を開いたまま放置された時に、待ち続けない時間 */
const LOGIN_TIMEOUT_MS = 3 * 60_000

/**
 * アクセストークンを取得する。
 * 確認画面は、まだ許可していない時だけ Google が出す（prompt ''）。毎回 consent にすると、許可済みでも
 * ログインのたびにアカウント選択と確認画面を通ることになるため。アカウント切替は select_account。
 * ブラウザは、ユーザーの操作から離れたポップアップを止める (popup_failed_to_open)。そのため Google のスクリプトが
 * 読み込み済みなら、await を挟まずにその場で requestAccessToken を呼ぶ（呼び出し元も、操作の直後に呼ぶこと）。
 */
export function getAccessToken(interactive = true, promptOverride: string | null = null): Promise<string> {
  if (isGisLoaded()) return requestToken(interactive, promptOverride)
  return waitForGis().then(() => requestToken(interactive, promptOverride))
}

function requestToken(interactive: boolean, promptOverride: string | null): Promise<string> {
  // ポップアップが閉じた通知は、ログインが成功していても、スマホなどでトークンより先に届くことがある。
  // すぐ失敗にせず、猶予の間にトークンが届けば成功にする（詳しくは tokenWaiter.ts）
  const waiter = createTokenWaiter<string>({ graceMs: LOGIN_GRACE_MS, timeoutMs: LOGIN_TIMEOUT_MS })
  const client = google.accounts.oauth2.initTokenClient({
    client_id: driveConfig.clientId,
    scope: driveConfig.scope,
    callback: (res) => {
      if (res.error) {
        waiter.fail(res.error)
        return
      }
      // ログインの確認画面では、項目ごとにチェックを外して許可できる。ドライブへのアクセスが外されていたら失敗にする
      if (!google.accounts.oauth2.hasGrantedAllScopes(res, DRIVE_SCOPE)) {
        forceConsent = true
        waiter.fail('drive_scope_not_granted')
        return
      }
      accessToken = res.access_token
      forceConsent = false
      storeToken(res.access_token, res.expires_in)
      waiter.resolve(res.access_token)
    },
    // ログイン画面を閉じた・開けなかった場合など。これがないと処理が終わらず「接続中」のままになる
    error_callback: (err) => waiter.fail(err.type),
  })
  const prompt = promptOverride ?? (interactive && forceConsent ? 'consent' : '')
  // アカウントを選び直す時は、前回のアカウントを伝えない
  const hint = prompt === 'select_account' ? undefined : (loginHint ?? undefined)
  client.requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt })
  return waiter.promise
}

async function driveFetch(url: string, init: RequestInit = {}, allowRetry = true): Promise<Response> {
  // トークンがない（ログアウトした後・電波なしで開いた時）なら送らない。ここでログイン画面を出すこともしない
  const token = accessToken
  if (!token) throw new Error('login_required')
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
  })
  if (res.status === 401 && allowRetry) {
    if (!accessToken) throw new Error('login_required')
    // 別のタブで取り直したトークンがあれば、それを使う
    if (!restoreStoredToken() || accessToken === token) await getAccessToken(false)
    return driveFetch(url, init, false)
  }
  if (!res.ok) throw new Error(`drive-request-failed-${res.status}${await errorReason(res)}`)
  return res
}

/**
 * Google の API のエラー応答から、原因（例: accessNotConfigured = Drive API が有効になっていない、
 * insufficientPermissions = ドライブへのアクセスが許可されていない）を取り出す。画面の「詳細」で原因が分かるように
 */
async function errorReason(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { errors?: { reason?: string }[]; status?: string; message?: string } }
    const reason = data.error?.errors?.[0]?.reason ?? data.error?.status
    const message = data.error?.message?.split('\n')[0]
    return reason ? ` ${reason}${message ? `: ${message.slice(0, 160)}` : ''}` : ''
  } catch {
    return ''
  }
}

const escapeQuery = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

/**
 * 指定の名前のフォルダーを探して ID を返す（なければ null）。
 * 複数の端末が同時に初めてログインして、同じ名前のフォルダーが2つできた場合も、
 * 全端末が同じもの（いちばん古いもの）を使うように、作成日時の順で選ぶ。
 */
async function findFolder(name: string): Promise<string | null> {
  const q = encodeURIComponent(
    `name='${escapeQuery(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  )
  const list = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&orderBy=createdTime&spaces=drive`,
  )
  const { files } = (await list.json()) as { files?: { id: string }[] }
  return files && files.length > 0 ? files[0].id : null
}

/** アプリ用フォルダー(HotelYoho)の ID を返す。なければ作る */
export async function ensureFolder(): Promise<string> {
  if (folderIdCache) return folderIdCache

  const current = await findFolder(driveConfig.folderName)
  if (current) return (folderIdCache = current)

  for (const legacyName of driveConfig.legacyFolderNames) {
    const legacy = await findFolder(legacyName)
    if (!legacy) continue
    try {
      await driveFetch(`https://www.googleapis.com/drive/v3/files/${legacy}?fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: driveConfig.folderName }),
      })
    } catch (e) {
      // 名前を変えられなくても、旧フォルダーのまま使い続ける（同期は止めない）
      console.error('[folder-rename]', e)
    }
    return (folderIdCache = legacy)
  }

  const created = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: driveConfig.folderName, mimeType: 'application/vnd.google-apps.folder' }),
  })
  return (folderIdCache = ((await created.json()) as { id: string }).id)
}

export interface UserInfo {
  /** Google アカウントの番号（アカウントを切り替えたことの判定に使う） */
  id: string | null
  email: string | null
  name: string | null
  picture: string | null
}

export async function fetchUserInfo(): Promise<UserInfo> {
  try {
    const res = await driveFetch('https://www.googleapis.com/oauth2/v2/userinfo')
    const data = (await res.json()) as { id?: string; email?: string; name?: string; picture?: string }
    void checkAdsAllowlist(driveFetch, data.email) // 広告を出さない人なら、広告を消す
    return { id: data.id ?? null, email: data.email ?? null, name: data.name ?? null, picture: data.picture ?? null }
  } catch {
    return { id: null, email: null, name: null, picture: null }
  }
}

/** トークンを失効させ、保存済みのログイン状態を消す */
export function signOutDrive() {
  const token = accessToken
  setSession(false)
  clearToken()
  if (token && typeof google !== 'undefined' && google.accounts?.oauth2) {
    google.accounts.oauth2.revoke(token, () => {})
  }
}

export interface DriveFile {
  id: string
  modifiedTime: string
}

/**
 * フォルダーの中の、その名前のファイル（作った順）。
 * 同じ名前のファイルが 2 つできていても、全端末が同じもの（いちばん古いもの）を使えるように並べる
 */
export async function findFiles(folderId: string, name: string): Promise<DriveFile[]> {
  const q = encodeURIComponent(`name='${escapeQuery(name)}' and '${folderId}' in parents and trashed=false`)
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,modifiedTime)&orderBy=createdTime&spaces=drive`,
  )
  return ((await res.json()) as { files?: DriveFile[] }).files ?? []
}

/** ゴミ箱に移す（30 日間は、利用者がドライブで元に戻せる） */
export async function trashFile(fileId: string) {
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  })
}

export async function downloadText(fileId: string): Promise<string> {
  return (await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).text()
}

export interface UploadParams {
  /** 指定すると既存ファイルの内容を更新する */
  id?: string
  name: string
  mimeType: string
  blob: Blob
  parentId: string
}

export async function uploadFile({ id, name, mimeType, blob, parentId }: UploadParams): Promise<DriveFile> {
  const metadata = id ? { name } : { name, parents: [parentId] }
  const boundary = `hotelyoho-${Date.now()}`
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ])
  const base = 'https://www.googleapis.com/upload/drive/v3/files'
  const url = `${id ? `${base}/${id}` : base}?uploadType=multipart&fields=id,modifiedTime`
  const res = await driveFetch(url, {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  })
  return (await res.json()) as DriveFile
}
