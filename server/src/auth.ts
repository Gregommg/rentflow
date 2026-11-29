import type { Express } from 'express'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { encrypt, decrypt } from './secrets.js'
import { newSecret, otpauth, verifyTotp } from './totp.js'
import { emailStatus, emailProvider } from './mail.js'
import { HttpError, me, need, audit, sign, secret as jwtSecret, hashTok, makeToken, startSession, cookieOf, SESSION, appUrl, emailOrLink, type U, type Notifier } from './core.js'
import { seedDemo } from './demo.js'

const email = z.string().trim().toLowerCase().email().max(200)
const password = z.string().min(10, 'Password must be at least 10 characters').max(200)
const name = z.string().trim().min(1).max(120)
const uuid = z.string().uuid()
const staffRole = z.enum(['manager', 'agent', 'accountant'])
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12)
const recoveryHash = (c: string) => crypto.createHash('sha256').update(c.toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex')
const DEFAULT_SLA: [string, number, number][] = [['urgent', 60, 1440], ['high', 240, 2880], ['medium', 1440, 7200], ['low', 2880, 20160]]

/** Accepts a 6-digit authenticator code (once per 30-second step) or an unused recovery code. */
async function checkMfaCode(u: { id: string; mfa_secret_enc: string | null; mfa_last_step: string | number | null }, code: string) {
  if (/^\d{6}$/.test(code) && u.mfa_secret_enc) {
    const step = verifyTotp(decrypt(u.mfa_secret_enc), code, u.mfa_last_step === null ? null : Number(u.mfa_last_step))
    if (step === null) return false
    await pool.query('UPDATE users SET mfa_last_step=$2 WHERE id=$1', [u.id, step]); return true
  }
  const r = await pool.query('UPDATE mfa_recovery SET used_at=now() WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL', [u.id, recoveryHash(code)])
  return (r.rowCount ?? 0) > 0
}

export function registerAuthPublic(app: Express, notify: Notifier) {
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === 'test' ? 10000 : 30 })
  app.get('/api/health', (_q, res) => { res.json({ ok: true }) })
  app.get('/api/plans', async (_q, res) => { res.json((await pool.query('SELECT code,name,max_units,max_owners,price_month FROM plans WHERE active ORDER BY price_month')).rows) })

  app.post('/api/auth/register', limiter, async (req, res) => {
    if (process.env.ALLOW_REGISTRATION === 'false') throw new HttpError(403, 'Registration is disabled')
    const b = z.object({ accountName: name, name, email, password, planCode: z.string().max(30).default('starter'), demo: z.boolean().default(false) }).parse(req.body)
    if (!(await pool.query('SELECT 1 FROM plans WHERE code=$1 AND active', [b.planCode])).rowCount) throw new HttpError(400, 'Unknown plan')
    const hash = await bcrypt.hash(b.password, 12)
    const user = await tx(async c => {
      const a = (await c.query('INSERT INTO accounts(name,plan_code,is_demo) VALUES($1,$2,$3) RETURNING id', [b.accountName, b.planCode, b.demo])).rows[0]
      const u = (await c.query(`INSERT INTO users(account_id,name,email,password_hash,role) VALUES($1,$2,$3,$4,'admin') RETURNING id,account_id,name,email,role,password_changed_at`, [a.id, b.name, b.email, hash])).rows[0] as U
      await c.query('INSERT INTO account_settings(account_id,legal_name) VALUES($1,$2)', [a.id, b.accountName])
      for (const [p, r, s] of DEFAULT_SLA) await c.query('INSERT INTO sla_policies(account_id,priority,response_min,resolve_min) VALUES($1,$2,$3,$4)', [a.id, p, r, s])
      await audit(c, u, 'account.register', 'account', a.id)
      if (b.demo) await seedDemo(c, a.id, u.id)
      return u
    })
    await startSession(req, res, user.id)
    res.status(201).json({ token: sign(user.id, user.password_changed_at as Date) })
  })
  app.post('/api/auth/login', limiter, async (req, res) => {
    const b = z.object({ email, password: z.string().max(200) }).parse(req.body)
    const r = (await pool.query('SELECT id,password_hash,password_changed_at,mfa_enabled FROM users WHERE email=$1 AND active', [b.email])).rows[0]
    const ok = await bcrypt.compare(b.password, r?.password_hash ?? DUMMY_HASH)
    if (!r || !ok) throw new HttpError(401, 'Incorrect email or password')
    if (r.mfa_enabled) return void res.json({ mfaRequired: true, mfaToken: jwt.sign({ uid: r.id, purpose: 'mfa' }, jwtSecret(), { expiresIn: '5m' }) })
    await startSession(req, res, r.id)
    res.json({ token: sign(r.id, r.password_changed_at) })
  })
  app.post('/api/auth/mfa/verify', limiter, async (req, res) => {
    const b = z.object({ mfaToken: z.string().max(1000), code: z.string().trim().min(6).max(30) }).parse(req.body)
    let uid: string
    try { const p = jwt.verify(b.mfaToken, jwtSecret()) as { uid: string; purpose: string }; if (p.purpose !== 'mfa') throw new Error('x'); uid = p.uid } catch { throw new HttpError(401, 'Sign in again') }
    const u = (await pool.query('SELECT id,mfa_secret_enc,mfa_last_step,password_changed_at FROM users WHERE id=$1 AND active AND mfa_enabled', [uid])).rows[0]
    if (!u) throw new HttpError(401, 'Sign in again')
    if (!(await checkMfaCode(u, b.code))) throw new HttpError(401, 'That code is not correct')
    await startSession(req, res, u.id)
    res.json({ token: sign(u.id, u.password_changed_at) })
  })
  app.post('/api/auth/refresh', async (req, res) => {
    const raw = cookieOf(req)
    if (!raw) throw new HttpError(401, 'Not signed in')
    const r = (await pool.query(`UPDATE sessions s SET last_used_at=now(), expires_at=now()+make_interval(days=>$2::int) FROM users u
      WHERE s.token_hash=$1 AND s.expires_at>now() AND u.id=s.user_id AND u.active RETURNING u.id,u.password_changed_at`, [hashTok(raw), SESSION.SESSION_DAYS])).rows[0]
    if (!r) { res.clearCookie(SESSION.COOKIE, { path: '/api/auth' }); throw new HttpError(401, 'Not signed in') }
    res.cookie(SESSION.COOKIE, raw, SESSION.cookieOpts(req))
    res.json({ token: sign(r.id, r.password_changed_at) })
  })
  app.post('/api/auth/logout', async (req, res) => {
    const raw = cookieOf(req)
    if (raw) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [hashTok(raw)])
    res.clearCookie(SESSION.COOKIE, { path: '/api/auth' })
    res.json({ ok: true })
  })
  app.post('/api/auth/forgot', limiter, async (req, res) => {
    const { email: e } = z.object({ email }).parse(req.body)
    const u = (await pool.query('SELECT id,account_id FROM users WHERE email=$1 AND active', [e])).rows[0]
    if (u) {
      const t = await makeToken(pool, 'reset', e, u.account_id, null, u.id, 1)
      notify.send([e], 'Reset your RentFlow password', `Use this link within 1 hour to choose a new password:\n${appUrl()}/#/reset?token=${t}\n\nIf you did not ask for this, ignore this email.`)
    }
    res.json({ ok: true })
  })
  app.post('/api/auth/reset', limiter, async (req, res) => {
    const b = z.object({ token: z.string().min(20).max(200), password }).parse(req.body)
    const hash = await bcrypt.hash(b.password, 12)
    await tx(async c => {
      const t = (await c.query("SELECT * FROM auth_tokens WHERE token_hash=$1 AND purpose='reset' AND used_at IS NULL AND expires_at>now() FOR UPDATE", [hashTok(b.token)])).rows[0]
      if (!t) throw new HttpError(400, 'This link is invalid or has expired')
      await c.query('UPDATE users SET password_hash=$1, password_changed_at=now(), must_change_password=false WHERE id=$2', [hash, t.user_id])
      await c.query('DELETE FROM sessions WHERE user_id=$1', [t.user_id])
      await c.query('UPDATE auth_tokens SET used_at=now() WHERE id=$1', [t.id])
    })
    res.json({ ok: true })
  })
  app.post('/api/auth/accept-invite', limiter, async (req, res) => {
    const b = z.object({ token: z.string().min(20).max(200), name, password }).parse(req.body)
    const hash = await bcrypt.hash(b.password, 12)
    const user = await tx(async c => {
      const t = (await c.query("SELECT * FROM auth_tokens WHERE token_hash=$1 AND purpose='invite' AND used_at IS NULL AND expires_at>now() FOR UPDATE", [hashTok(b.token)])).rows[0]
      if (!t) throw new HttpError(400, 'This invitation is invalid or has expired')
      const ent = t.detail?.entity as { kind: string; id: string } | undefined
      const col = ent ? ({ tenant: 'tenant_id', owner: 'owner_id', contractor: 'contractor_id' } as Record<string, string>)[ent.kind] : null
      if (ent && col) {
        const tbl = ({ tenant: 'tenants', owner: 'owners', contractor: 'contractors' } as Record<string, string>)[ent.kind]
        if (!(await c.query(`SELECT 1 FROM ${tbl} WHERE id=$1 AND account_id=$2`, [ent.id, t.account_id])).rowCount) throw new HttpError(400, 'This invitation is no longer valid')
      }
      const u = (await c.query(`INSERT INTO users(account_id,name,email,password_hash,role${col ? ',' + col : ''}) VALUES($1,$2,$3,$4,$5${col ? ',$6' : ''}) RETURNING id,account_id,name,email,role,password_changed_at`,
        col ? [t.account_id, b.name, t.email, hash, t.role, ent!.id] : [t.account_id, b.name, t.email, hash, t.role])).rows[0] as U
      const ids: string[] = t.detail?.propertyIds ?? []
      if (ids.length) await c.query('INSERT INTO user_properties(user_id,property_id) SELECT $1,id FROM properties WHERE account_id=$2 AND id=ANY($3::uuid[])', [u.id, t.account_id, ids])
      await c.query('UPDATE auth_tokens SET used_at=now() WHERE id=$1', [t.id])
      await audit(c, u, 'user.join', 'user', u.id, { role: t.role })
      return u
    })
    await startSession(req, res, user.id)
    res.status(201).json({ token: sign(user.id, user.password_changed_at as Date) })
  })
}

export function registerAccount(app: Express, notify: Notifier) {
  app.get('/api/me', async (_q, res) => {
    const u = me(res)
    const flags = (await pool.query(`SELECT u.mfa_enabled, (SELECT count(*)::int FROM notifications n WHERE n.user_id=u.id AND n.read_at IS NULL) AS unread,
      EXISTS (SELECT 1 FROM mpesa_settings m WHERE m.account_id=u.account_id AND m.enabled) AS mpesa_ready FROM users u WHERE u.id=$1`, [u.id])).rows[0]
    const props = u.role === 'tenant' || u.role === 'contractor' ? [] : (await pool.query('SELECT id,name FROM properties WHERE account_id=$1 AND active AND ($2::uuid[] IS NULL OR id=ANY($2)) ORDER BY name', [u.account_id, u.property_ids])).rows
    res.json({ id: u.id, name: u.name, email: u.email, role: u.role, is_platform: u.is_platform, must_change_password: u.must_change_password, mfa_enabled: flags.mfa_enabled, mpesa_ready: flags.mpesa_ready,
      unread: flags.unread, tenant_id: u.tenant_id, owner_id: u.owner_id, contractor_id: u.contractor_id, properties: props, restricted: u.property_ids !== null && u.role !== 'owner', sub: res.locals.sub })
  })
  app.post('/api/auth/change-password', async (req, res) => {
    const u = me(res)
    const b = z.object({ current: z.string().max(200), password }).parse(req.body)
    const row = (await pool.query('SELECT password_hash FROM users WHERE id=$1', [u.id])).rows[0]
    if (!(await bcrypt.compare(b.current, row.password_hash))) throw new HttpError(400, 'Your current password is incorrect')
    if (b.current === b.password) throw new HttpError(400, 'Choose a password different from the current one')
    const n = (await pool.query('UPDATE users SET password_hash=$1, password_changed_at=now(), must_change_password=false WHERE id=$2 RETURNING password_changed_at', [await bcrypt.hash(b.password, 12), u.id])).rows[0]
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [u.id])
    await startSession(req, res, u.id)
    await audit(pool, u, 'user.password_change', 'user', u.id)
    res.json({ token: sign(u.id, n.password_changed_at) })
  })
  app.post('/api/auth/mfa/setup', async (_q, res) => {
    const u = me(res), s = newSecret()
    await pool.query('UPDATE users SET mfa_pending_enc=$2 WHERE id=$1', [u.id, encrypt(s)])
    res.json({ secret: s, otpauth: otpauth(u.email, s) })
  })
  app.post('/api/auth/mfa/enable', async (req, res) => {
    const u = me(res), b = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body)
    const row = (await pool.query('SELECT mfa_pending_enc FROM users WHERE id=$1', [u.id])).rows[0]
    if (!row?.mfa_pending_enc) throw new HttpError(400, 'Start the setup first')
    const sec = decrypt(row.mfa_pending_enc), step = verifyTotp(sec, b.code, null)
    if (step === null) throw new HttpError(400, 'That code is not correct. Check the time on your phone and try again.')
    const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').replace(/^(.{5})(.{5})$/, '$1-$2'))
    await tx(async c => {
      await c.query('UPDATE users SET mfa_enabled=true, mfa_secret_enc=$2, mfa_pending_enc=NULL, mfa_last_step=$3 WHERE id=$1', [u.id, encrypt(sec), step])
      await c.query('DELETE FROM mfa_recovery WHERE user_id=$1', [u.id])
      for (const c2 of codes) await c.query('INSERT INTO mfa_recovery(user_id,code_hash) VALUES($1,$2)', [u.id, recoveryHash(c2)])
      await audit(c, u, 'user.mfa_enable', 'user', u.id)
    })
    res.json({ recoveryCodes: codes })
  })
  app.post('/api/auth/mfa/disable', async (req, res) => {
    const u = me(res), b = z.object({ password: z.string().max(200), code: z.string().trim().min(6).max(30) }).parse(req.body)
    const row = (await pool.query('SELECT password_hash,mfa_secret_enc,mfa_last_step FROM users WHERE id=$1', [u.id])).rows[0]
    if (!(await bcrypt.compare(b.password, row.password_hash))) throw new HttpError(400, 'Your password is incorrect')
    if (!(await checkMfaCode({ id: u.id, ...row }, b.code))) throw new HttpError(400, 'That code is not correct')
    await pool.query('UPDATE users SET mfa_enabled=false, mfa_secret_enc=NULL, mfa_pending_enc=NULL WHERE id=$1', [u.id]); await pool.query('DELETE FROM mfa_recovery WHERE user_id=$1', [u.id])
    await audit(pool, u, 'user.mfa_disable', 'user', u.id)
    res.json({ ok: true })
  })

  // ---- in-app notifications (the bell) ----
  app.get('/api/notifications', async (_q, res) => {
    const u = me(res)
    const rows = (await pool.query('SELECT id,title,body,link,read_at,created_at FROM notifications WHERE user_id=$1 ORDER BY id DESC LIMIT 50', [u.id])).rows
    res.json({ unread: rows.filter(r => !r.read_at).length, items: rows })
  })
  app.post('/api/notifications/read', async (req, res) => {
    const b = z.object({ ids: z.array(z.number().int()).max(100).optional() }).parse(req.body)
    await pool.query('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL AND ($2::bigint[] IS NULL OR id=ANY($2))', [me(res).id, b.ids ?? null])
    res.json({ ok: true })
  })

  // ---- email health ----
  app.get('/api/email/status', need('admin'), (_q, res) => { res.json(emailStatus()) })
  app.post('/api/email/test', need('admin'), async (_q, res) => {
    const r = await notify.sendNow([me(res).email], 'RentFlow test email', 'If you can read this, RentFlow can send email. You can ignore this message.')
    if (!r.ok) throw new HttpError(502, `The email could not be sent: ${r.error}`)
    res.json({ ok: true, provider: emailProvider(), sentTo: me(res).email })
  })

  // ---- people ----
  app.get('/api/users', need('admin', 'manager'), async (_q, res) => {
    res.json((await pool.query(`SELECT u.id,u.name,u.email,u.role,u.active,u.tenant_id,u.owner_id,u.contractor_id,coalesce((SELECT array_agg(property_id) FROM user_properties WHERE user_id=u.id),'{}') AS property_ids
      FROM users u WHERE u.account_id=$1 AND NOT u.is_platform ORDER BY u.role,u.name`, [me(res).account_id])).rows)
  })
  const validProps = async (accountId: string, ids: string[]) => {
    const n = (await pool.query('SELECT count(*)::int AS n FROM properties WHERE account_id=$1 AND id=ANY($2::uuid[])', [accountId, ids])).rows[0].n
    if (n !== new Set(ids).size) throw new HttpError(400, 'Unknown property')
  }
  app.post('/api/invites', need('admin'), async (req, res) => {
    const u = me(res), b = z.object({ email, role: staffRole, propertyIds: z.array(uuid).max(200).default([]) }).parse(req.body)
    if (b.propertyIds.length) await validProps(u.account_id, b.propertyIds)
    if ((await pool.query('SELECT 1 FROM users WHERE email=$1', [b.email])).rowCount) throw new HttpError(409, 'That email address is already registered')
    const acc = (await pool.query('SELECT name FROM accounts WHERE id=$1', [u.account_id])).rows[0]
    const raw = await tx(async c => {
      await c.query("DELETE FROM auth_tokens WHERE purpose='invite' AND email=$1 AND used_at IS NULL", [b.email])
      const t = await makeToken(c, 'invite', b.email, u.account_id, b.role, null, 168, { propertyIds: b.propertyIds })
      await audit(c, u, 'invite.create', 'invite', b.email, { role: b.role })
      return t
    })
    res.status(201).json({ ok: true, ...(await emailOrLink(notify, b.email, `${u.name} invited you to ${acc.name} on RentFlow`, `You have been invited to ${acc.name} as ${b.role}.\nAccept and choose your password (valid 7 days):\n${appUrl()}/#/invite?token=${raw}`, `${appUrl()}/#/invite?token=${raw}`)) })
  })
  // Invite a tenant, owner or contractor to their own portal (their record must have an email address).
  app.post('/api/portal-invites', need('admin', 'manager'), async (req, res) => {
    const u = me(res), b = z.object({ kind: z.enum(['tenant', 'owner', 'contractor']), entityId: uuid }).parse(req.body)
    const tbl = ({ tenant: 'tenants', owner: 'owners', contractor: 'contractors' })[b.kind]
    const ent = (await pool.query(`SELECT id,name,email FROM ${tbl} WHERE id=$1 AND account_id=$2`, [b.entityId, u.account_id])).rows[0]
    if (!ent) throw new HttpError(404, 'Record not found')
    if (!ent.email) throw new HttpError(400, `Add an email address to ${ent.name} first`)
    if ((await pool.query('SELECT 1 FROM users WHERE email=lower($1)', [ent.email])).rowCount) throw new HttpError(409, 'That email address already has a login')
    const acc = (await pool.query('SELECT name FROM accounts WHERE id=$1', [u.account_id])).rows[0]
    const email_ = String(ent.email).toLowerCase()
    const raw = await tx(async c => {
      await c.query("DELETE FROM auth_tokens WHERE purpose='invite' AND email=$1 AND used_at IS NULL", [email_])
      const t = await makeToken(c, 'invite', email_, u.account_id, b.kind, null, 168, { entity: { kind: b.kind, id: b.entityId } })
      await audit(c, u, 'portal.invite', b.kind, b.entityId)
      return t
    })
    res.status(201).json({ ok: true, ...(await emailOrLink(notify, email_, `Your ${acc.name} portal on RentFlow`, `Hello ${ent.name},\n${acc.name} has set up an online portal for you.\nChoose your password here (valid 7 days):\n${appUrl()}/#/invite?token=${raw}`, `${appUrl()}/#/invite?token=${raw}`)) })
  })
  app.get('/api/invites', need('admin', 'manager'), async (_q, res) => {
    res.json((await pool.query("SELECT id,email,role,expires_at FROM auth_tokens WHERE account_id=$1 AND purpose='invite' AND used_at IS NULL AND expires_at>now() ORDER BY created_at DESC", [me(res).account_id])).rows)
  })
  app.delete('/api/invites/:id', need('admin'), async (req, res) => {
    await pool.query("DELETE FROM auth_tokens WHERE id=$1 AND account_id=$2 AND purpose='invite'", [uuid.parse(req.params.id), me(res).account_id])
    res.json({ ok: true })
  })
  app.patch('/api/users/:id', need('admin'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id)
    const b = z.object({ role: staffRole.optional(), active: z.boolean().optional(), propertyIds: z.array(uuid).max(200).optional() }).parse(req.body)
    if (id === u.id) throw new HttpError(400, 'You cannot change your own account here')
    const cur = (await pool.query('SELECT role FROM users WHERE id=$1 AND account_id=$2 AND NOT is_platform', [id, u.account_id])).rows[0]
    if (!cur) throw new HttpError(404, 'User not found')
    if (cur.role === 'admin') throw new HttpError(400, 'An administrator account cannot be changed here')
    const staff = ['manager', 'agent', 'accountant'].includes(cur.role)
    if ((b.role || b.propertyIds) && !staff) throw new HttpError(400, 'Roles and property access apply to staff only')
    if (b.propertyIds?.length) await validProps(u.account_id, b.propertyIds)
    await tx(async c => {
      await c.query('UPDATE users SET role=COALESCE($1,role), active=COALESCE($2,active) WHERE id=$3', [b.role ?? null, b.active ?? null, id])
      if (b.propertyIds) { await c.query('DELETE FROM user_properties WHERE user_id=$1', [id]); if (b.propertyIds.length) await c.query('INSERT INTO user_properties(user_id,property_id) SELECT $1, unnest($2::uuid[])', [id, b.propertyIds]) }
      await audit(c, u, 'user.update', 'user', id, b)
    })
    res.json({ ok: true })
  })
  const target = async (actor: U, id: string) => {
    const t = (await pool.query('SELECT id,account_id,name,email FROM users WHERE id=$1 AND account_id=$2 AND NOT is_platform', [id, actor.account_id])).rows[0]
    if (!t) throw new HttpError(404, 'User not found')
    if (t.id === actor.id) throw new HttpError(400, 'Use Change password for your own account')
    return t as { id: string; account_id: string; name: string; email: string }
  }
  app.post('/api/users/:id/password', need('admin'), async (req, res) => {
    const u = me(res), t = await target(u, uuid.parse(req.params.id)), b = z.object({ password }).parse(req.body)
    await pool.query('UPDATE users SET password_hash=$1, password_changed_at=now(), must_change_password=true WHERE id=$2', [await bcrypt.hash(b.password, 12), t.id])
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [t.id])
    await audit(pool, u, 'user.temp_password', 'user', t.id)
    notify.send([t.email], 'Your RentFlow password was reset', 'The administrator set a temporary password for your account. Sign in with it and you will be asked to choose a new password.')
    res.json({ ok: true })
  })
  app.post('/api/users/:id/reset-link', need('admin'), async (req, res) => {
    const u = me(res), t = await target(u, uuid.parse(req.params.id))
    const raw = await makeToken(pool, 'reset', t.email, t.account_id, null, t.id, 1)
    await audit(pool, u, 'user.reset_link', 'user', t.id)
    res.json({ ok: true, ...(await emailOrLink(notify, t.email, 'Reset your RentFlow password', `The administrator sent you a password reset link (valid 1 hour):\n${appUrl()}/#/reset?token=${raw}`, `${appUrl()}/#/reset?token=${raw}`)) })
  })
  app.post('/api/users/:id/mfa-reset', need('admin'), async (req, res) => {
    const u = me(res), t = await target(u, uuid.parse(req.params.id))
    await pool.query('UPDATE users SET mfa_enabled=false, mfa_secret_enc=NULL, mfa_pending_enc=NULL WHERE id=$1', [t.id]); await pool.query('DELETE FROM mfa_recovery WHERE user_id=$1', [t.id])
    await audit(pool, u, 'user.mfa_reset', 'user', t.id); res.json({ ok: true })
  })
  app.get('/api/audit', need('admin'), async (_q, res) => {
    res.json((await pool.query(`SELECT l.id,l.action,l.entity,l.entity_id,l.detail,l.created_at,u.name AS actor FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_id
      WHERE l.account_id=$1 ORDER BY l.id DESC LIMIT 200`, [me(res).account_id])).rows)
  })
}
