export const TOKEN = 'rentflow_token'
export class ApiError extends Error { constructor(msg: string, public status: number) { super(msg) } }
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong')

type Refresh = 'ok' | 'denied' | 'down'
let refreshing: Promise<Refresh> | null = null
/** Renews the short-lived token from the long-lived session cookie. 'denied' means the server says the session is over; 'down' means we could not reach it (never treat that as signed out). */
function refresh(): Promise<Refresh> {
  refreshing ??= fetch('/api/auth/refresh', { method: 'POST' })
    .then(async (r): Promise<Refresh> => { if (r.ok) { localStorage.setItem(TOKEN, (await r.json()).token); return 'ok' } return r.status === 401 ? 'denied' : 'down' })
    .catch((): Refresh => 'down').finally(() => { refreshing = null })
  return refreshing
}
type Opts = { method?: string; body?: unknown; form?: FormData }
async function call(path: string, o: Opts, retried = false): Promise<Response> {
  const h: Record<string, string> = {}
  const t = localStorage.getItem(TOKEN)
  if (t) h.Authorization = 'Bearer ' + t
  if (o.body !== undefined) h['Content-Type'] = 'application/json'
  const r = await fetch('/api' + path, { method: o.method ?? (o.body !== undefined || o.form ? 'POST' : 'GET'), headers: h, body: o.form ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined) })
  if (r.status === 401 && !retried && !/^\/auth\/(login|register|refresh|logout|accept-invite|forgot|reset)/.test(path)) {
    const st = await refresh()
    if (st === 'ok') return call(path, o, true)
    if (st === 'down') throw new TypeError('Cannot reach the server')   // stay signed in; the caller shows a retry message
    localStorage.removeItem(TOKEN); window.dispatchEvent(new Event('rf-auth-lost'))
  }
  return r
}
export async function api<T = any>(path: string, o: Opts = {}): Promise<T> {
  const r = await call(path, o)
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(j.details?.length ? `${j.error}: ${j.details.join('; ')}` : j.error || 'Request failed', r.status)
  return j as T
}
export async function apiBlob(path: string): Promise<Blob> {
  const r = await call(path, {})
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new ApiError(j.error || 'Could not download the file', r.status) }
  return r.blob()
}
