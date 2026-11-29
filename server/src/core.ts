import type { NextFunction, Request, Response } from 'express'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { pool, type Q } from './db.js'
import type { Mailer } from './mail.js'

export type Role = 'admin' | 'manager' | 'agent' | 'accountant' | 'owner' | 'tenant' | 'contractor'
export const STAFF: Role[] = ['admin', 'manager', 'agent', 'accountant']
/** property_ids: the properties this person may see. null means "all of the account's properties" (staff with no restriction). */
export type U = { id: string; account_id: string; role: Role; name: string; email: string; is_platform: boolean; must_change_password: boolean; property_ids: string[] | null; owner_id: string | null; tenant_id: string | null; contractor_id: string | null; password_changed_at?: Date }
export class HttpError extends Error { constructor(public status: number, message: string, public details?: string[]) { super(message) } }
export const me = (res: Response) => res.locals.user as U
export const isStaff = (u: U) => STAFF.includes(u.role)
export const money = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100
export const GRACE_DAYS = 7
export const appUrl = () => (process.env.APP_URL ?? '').replace(/\/$/, '')
export const hashTok = (t: string) => crypto.createHash('sha256').update(t).digest('hex')
export const secret = () => {
  const s = process.env.JWT_SECRET
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be set to 32+ characters')
  return s
}
export const sign = (id: string, pv: Date) => jwt.sign({ uid: id, pv: pv.getTime() }, secret(), { expiresIn: '15m' })
export const audit = (q: Q, u: { id: string; account_id: string }, action: string, entity: string, id: string, detail: object = {}) =>
  q.query('INSERT INTO audit_logs(account_id,actor_id,action,entity,entity_id,detail) VALUES($1,$2,$3,$4,$5,$6)', [u.account_id, u.id, action, entity, id, JSON.stringify(detail)])
export const need = (...roles: Role[]) => (_q: Request, res: Response, next: NextFunction) =>
  roles.includes(me(res).role) ? next() : next(new HttpError(403, 'You do not have permission for this action'))

/** Which properties a person may see: null = all. Owners see what they own; tenants and contractors use their own portal endpoints. */
export function scopeIds(u: U): string[] | null {
  if (u.role === 'tenant' || u.role === 'contractor') return []
  return u.property_ids
}
export function assertProperty(u: U, propertyId: string) {
  const s = scopeIds(u)
  if (s !== null && !s.includes(propertyId)) throw new HttpError(403, 'You do not have access to this property')
}
/** Loads a property of this account and checks the caller may see it. */
export async function propertyOf(u: U, id: string, q: Q = pool) {
  const p = (await q.query('SELECT * FROM properties WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]
  if (!p) throw new HttpError(404, 'Property not found')
  assertProperty(u, p.id)
  return p
}
export async function unitOf(u: U, id: string, q: Q = pool) {
  const x = (await q.query('SELECT * FROM units WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]
  if (!x) throw new HttpError(404, 'Unit not found')
  assertProperty(u, x.property_id)
  return x
}

export function subState(o: { period_end: Date | string; paid: boolean }, now = new Date()) {
  const end = new Date(o.period_end).getTime(), t = now.getTime()
  if (t <= end) return o.paid ? 'active' : 'trialing'
  return t <= end + GRACE_DAYS * 864e5 ? 'grace' : 'suspended'
}
export async function assertUnitSlot(accountId: string, q: Q = pool) {
  const r = (await q.query(`SELECT p.max_units, (SELECT count(*)::int FROM units WHERE account_id=$1 AND active) AS used FROM accounts a JOIN plans p ON p.code=a.plan_code WHERE a.id=$1`, [accountId])).rows[0]
  if (r.used >= r.max_units) throw new HttpError(402, `Your plan allows ${r.max_units} units. Upgrade your plan to add more.`)
}
export async function assertOwnerSlot(accountId: string, q: Q = pool) {
  const r = (await q.query(`SELECT p.max_owners, (SELECT count(*)::int FROM owners WHERE account_id=$1 AND active) AS used FROM accounts a JOIN plans p ON p.code=a.plan_code WHERE a.id=$1`, [accountId])).rows[0]
  if (r.used >= r.max_owners) throw new HttpError(402, `Your plan allows ${r.max_owners} owners. Upgrade your plan to add more.`)
}

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  if (!token) throw new HttpError(401, 'Sign in required')
  let p: { uid: string; pv: number }
  try { p = jwt.verify(token, secret()) as { uid: string; pv: number } } catch { throw new HttpError(401, 'Session expired, sign in again') }
  const { rows } = await pool.query(`SELECT u.id,u.account_id,u.role,u.name,u.email,u.is_platform,u.must_change_password,u.password_changed_at,u.owner_id,u.tenant_id,u.contractor_id,
    a.period_end,a.paid,a.plan_code,a.name AS account_name,a.is_demo,
    CASE WHEN u.role='owner' THEN coalesce((SELECT array_agg(po.property_id) FROM property_owners po WHERE po.owner_id=u.owner_id),'{}')
         WHEN u.role IN ('manager','agent','accountant') THEN (SELECT array_agg(up.property_id) FROM user_properties up WHERE up.user_id=u.id) ELSE NULL END AS property_ids
    FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.active`, [p.uid])
  const r = rows[0]
  if (!r || p.pv !== new Date(r.password_changed_at).getTime()) throw new HttpError(401, 'Session expired, sign in again')
  const state = subState(r)
  res.locals.user = { id: r.id, account_id: r.account_id, role: r.role, name: r.name, email: r.email, is_platform: r.is_platform, must_change_password: r.must_change_password,
    property_ids: r.property_ids, owner_id: r.owner_id, tenant_id: r.tenant_id, contractor_id: r.contractor_id }
  res.locals.sub = { state, plan: r.plan_code, periodEnd: r.period_end, account: r.account_name, demo: r.is_demo }
  if (r.must_change_password && !['/me', '/auth/change-password'].includes(req.path)) throw new HttpError(403, 'Please choose a new password first')
  if (state === 'suspended' && !r.is_platform && req.method !== 'GET' && !req.path.startsWith('/billing') && !req.path.startsWith('/auth/'))
    throw new HttpError(402, 'This account\'s subscription has expired. The administrator can renew it under Billing.')
  next()
}

export function makeNotifier(mail: Mailer) {
  const send = (to: string[], subject: string, text: string) => {
    const list = [...new Set(to)].filter(Boolean)
    if (list.length) mail(list, subject, text).catch(e => console.error('email failed:', (e as Error).message))
  }
  const sendNow = async (to: string[], subject: string, text: string): Promise<{ ok: boolean; error?: string }> => {
    const list = [...new Set(to)].filter(Boolean)
    try { await mail(list, subject, text); return { ok: true } } catch (e) { console.error('email failed:', (e as Error).message); return { ok: false, error: (e as Error).message } }
  }
  return { send, sendNow }
}
export type Notifier = ReturnType<typeof makeNotifier>
/** Sends now and tells the truth: if the email fails, the caller gets the link so it can be passed on by hand. */
export async function emailOrLink(notify: Notifier, to: string, subject: string, text: string, link: string) {
  const r = await notify.sendNow([to], subject, text)
  return r.ok ? { emailSent: true } : { emailSent: false, emailError: r.error, link }
}
/** In-app notification (the bell) for one or more users. */
export async function pushNotification(q: Q, userIds: string[], title: string, body: string | null, link: string | null) {
  for (const id of new Set(userIds)) await q.query('INSERT INTO notifications(user_id,title,body,link) VALUES($1,$2,$3,$4)', [id, title, body, link])
}
export const staffUsers = async (accountId: string, roles: Role[] = ['admin', 'manager'], q: Q = pool) =>
  (await q.query('SELECT id,email,name FROM users WHERE account_id=$1 AND active AND role=ANY($2::text[]) AND NOT is_platform', [accountId, roles])).rows as { id: string; email: string; name: string }[]

export async function makeToken(c: Q, purpose: 'invite' | 'reset', email: string, accountId: string, role: string | null, userId: string | null, hours: number, detail: object = {}) {
  const raw = crypto.randomBytes(32).toString('base64url')
  await c.query(`INSERT INTO auth_tokens(purpose,email,account_id,role,user_id,detail,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+make_interval(hours=>$8::int))`,
    [purpose, email, accountId, role, userId, JSON.stringify(detail), hashTok(raw), hours])
  return raw
}
const COOKIE = 'rf_session', SESSION_DAYS = 180
export const cookieOf = (req: Request) => (req.headers.cookie ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
const cookieOpts = (req: Request) => ({ httpOnly: true, sameSite: 'strict' as const, secure: req.secure, path: '/api/auth', maxAge: SESSION_DAYS * 864e5 })
export const SESSION = { COOKIE, SESSION_DAYS, cookieOpts }
/** Long-lived login: random token in an httpOnly cookie; only its hash is stored. */
export async function startSession(req: Request, res: Response, userId: string) {
  const raw = crypto.randomBytes(32).toString('base64url')
  await pool.query('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+make_interval(days=>$3::int))', [userId, hashTok(raw), SESSION_DAYS])
  res.cookie(COOKIE, raw, cookieOpts(req))
}
