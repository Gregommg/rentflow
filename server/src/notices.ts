import type { Express } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, scopeIds, pushNotification, type Notifier } from './core.js'
import { dateStr } from './time.js'
import { normalisePhone } from './billing.js'
import { tenantOf } from './tenants.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)

export function registerNotices(app: Express, d: Deps, notify: Notifier) {
  const staffW = need('admin', 'manager', 'agent'), read = need('admin', 'manager', 'agent', 'accountant')
  app.post('/api/notices', staffW, async (req, res) => {
    const u = me(res), b = z.object({ scope: z.enum(['all', 'property', 'unit', 'tenant']), scopeId: uuid.optional(), kind: z.enum(['general', 'rent_increase', 'entry', 'arrears', 'maintenance']).default('general'), title: text(150).min(3), body: text(4000).min(3), effectiveOn: dateStr.optional(),
      email: z.boolean().default(true), sms: z.boolean().default(false), force: z.boolean().default(false) }).parse(req.body)
    const sc = scopeIds(u)
    if (b.scope === 'all' && sc !== null) throw new HttpError(403, 'Notices to everyone need access to every property. Choose a property.')
    if (b.scope !== 'all' && !b.scopeId) throw new HttpError(400, 'Choose who the notice is for')
    if (b.kind === 'rent_increase' && !b.effectiveOn) throw new HttpError(400, 'Enter the date the new rent starts')
    const targets = (await pool.query(`SELECT t.id,t.name,t.email,t.phone,t.email_ok,t.sms_ok,l.notice_days,un.property_id FROM leases l JOIN tenants t ON t.id=l.tenant_id JOIN units un ON un.id=l.unit_id
      WHERE l.account_id=$1 AND l.status='active' AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3='all' OR ($3='property' AND un.property_id=$4) OR ($3='unit' AND un.id=$4) OR ($3='tenant' AND t.id=$4))`, [u.account_id, sc, b.scope, b.scopeId ?? null])).rows
    if (b.scope === 'tenant') await tenantOf(u, b.scopeId!)
    if (!targets.length) throw new HttpError(400, 'No tenants with an active lease match that choice')
    if (b.kind === 'rent_increase' && !b.force) {
      const days = Math.floor((Date.parse(b.effectiveOn!) - Date.now()) / 864e5), short = targets.filter(t => days < t.notice_days)
      if (short.length) throw new HttpError(400, `Not enough notice for ${short.length} tenant(s): ${short.slice(0, 5).map(t => `${t.name} (${t.notice_days} days required)`).join(', ')}. Choose a later date, or confirm to send anyway.`)
    }
    const n = (await pool.query('INSERT INTO notices(account_id,scope,scope_id,kind,title,body,effective_on,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [u.account_id, b.scope, b.scopeId ?? null, b.kind, b.title, b.body, b.effectiveOn ?? null, u.id])).rows[0]
    const st = (await pool.query('SELECT coalesce(legal_name,$2) AS business, sms_enabled FROM account_settings WHERE account_id=$1', [u.account_id, u.name])).rows[0]
    let email = 0, sms = 0, inapp = 0, failed = 0
    for (const t of targets.slice(0, 500)) {
      const users = (await pool.query('SELECT id FROM users WHERE tenant_id=$1 AND active', [t.id])).rows.map(x => x.id as string)
      if (users.length) { await pushNotification(pool, users, b.title, b.body.slice(0, 300), '#/portal'); inapp++; await pool.query("INSERT INTO notice_deliveries(notice_id,tenant_id,channel,ok) VALUES($1,$2,'app',true)", [n.id, t.id]) }
      if (b.email && t.email && t.email_ok) { const r = await notify.sendNow([t.email], b.title, `Dear ${t.name},\n\n${b.body}${b.effectiveOn ? `\n\nEffective: ${b.effectiveOn}` : ''}\n\n${st?.business ?? ''}`); r.ok ? email++ : failed++; await pool.query("INSERT INTO notice_deliveries(notice_id,tenant_id,channel,ok,detail) VALUES($1,$2,'email',$3,$4)", [n.id, t.id, r.ok, r.error ?? null]) }
      if (b.sms && st?.sms_enabled && t.phone && t.sms_ok) { try { const r = await d.sms.send(normalisePhone(t.phone), `${b.title}: ${b.body}`.slice(0, 300)); r.ok ? sms++ : failed++; await pool.query("INSERT INTO notice_deliveries(notice_id,tenant_id,channel,ok,detail) VALUES($1,$2,'sms',$3,$4)", [n.id, t.id, r.ok, r.error ?? null]) } catch { failed++ } }
    }
    await audit(pool, u, 'notice.send', 'notice', n.id, { kind: b.kind, recipients: targets.length }); res.status(201).json({ id: n.id, recipients: targets.length, delivered: { email, sms, in_app: inapp }, failed })
  })
  app.get('/api/notices', read, async (_q, res) => {
    const u = me(res)
    res.json((await pool.query(`SELECT n.id,n.scope,n.kind,n.title,n.body,n.effective_on,n.created_at,(SELECT count(DISTINCT tenant_id)::int FROM notice_deliveries WHERE notice_id=n.id) AS recipients,(SELECT count(*)::int FROM notice_deliveries WHERE notice_id=n.id AND NOT ok) AS failures,a.name AS author
      FROM notices n LEFT JOIN users a ON a.id=n.created_by WHERE n.account_id=$1 AND ($2::uuid[] IS NULL OR n.scope<>'all') ORDER BY n.created_at DESC LIMIT 100`, [u.account_id, scopeIds(u)])).rows)
  })

  // ---- messages between staff and a tenant ----
  const notifyStaffOf = async (accountId: string, tenantId: string, tenantName: string, body: string) => {
    const who = (await pool.query(`SELECT DISTINCT u.id,u.email FROM users u WHERE u.account_id=$1 AND u.active AND u.role IN ('admin','manager','agent') AND NOT u.is_platform AND (NOT EXISTS (SELECT 1 FROM user_properties x WHERE x.user_id=u.id)
      OR EXISTS (SELECT 1 FROM user_properties x JOIN units un ON un.property_id=x.property_id JOIN leases l ON l.unit_id=un.id WHERE x.user_id=u.id AND l.tenant_id=$2))`, [accountId, tenantId])).rows
    await pushNotification(pool, who.map(w => w.id), `Message from ${tenantName}`, body.slice(0, 200), '#/messages')
  }
  app.get('/api/messages', read, async (_q, res) => {
    const u = me(res)
    res.json((await pool.query(`SELECT t.id AS tenant_id,t.name,(SELECT body FROM messages m WHERE m.tenant_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_body,(SELECT max(created_at) FROM messages m WHERE m.tenant_id=t.id) AS last_at,
      (SELECT count(*)::int FROM messages m WHERE m.tenant_id=t.id AND m.from_tenant AND m.read_by_staff_at IS NULL) AS unread FROM tenants t WHERE t.account_id=$1 AND EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id=t.id)
      AND ($2::uuid[] IS NULL OR EXISTS (SELECT 1 FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.tenant_id=t.id AND un.property_id=ANY($2))) ORDER BY last_at DESC`, [u.account_id, scopeIds(u)])).rows)
  })
  app.get('/api/messages/:tenantId', read, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.tenantId))
    await pool.query('UPDATE messages SET read_by_staff_at=now() WHERE tenant_id=$1 AND from_tenant AND read_by_staff_at IS NULL', [t.id])
    res.json({ tenant: t.name, messages: (await pool.query('SELECT m.id,m.body,m.from_tenant,m.created_at,a.name AS author FROM messages m LEFT JOIN users a ON a.id=m.author_id WHERE m.tenant_id=$1 ORDER BY m.created_at', [t.id])).rows })
  })
  app.post('/api/messages/:tenantId', staffW, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.tenantId)), b = z.object({ body: text(2000).min(1) }).parse(req.body)
    await pool.query('INSERT INTO messages(account_id,tenant_id,author_id,from_tenant,body,read_by_staff_at) VALUES($1,$2,$3,false,$4,now())', [u.account_id, t.id, u.id, b.body])
    const users = (await pool.query('SELECT id FROM users WHERE tenant_id=$1 AND active', [t.id])).rows.map(x => x.id as string)
    if (users.length) await pushNotification(pool, users, `Message from your landlord`, b.body.slice(0, 200), '#/portal/messages'); if (t.email && t.email_ok) notify.send([t.email], 'New message about your tenancy', b.body)
    res.status(201).json({ ok: true })
  })
  app.get('/api/portal/messages', need('tenant'), async (_q, res) => {
    const u = me(res); await pool.query('UPDATE messages SET read_by_tenant_at=now() WHERE tenant_id=$1 AND NOT from_tenant AND read_by_tenant_at IS NULL', [u.tenant_id])
    res.json((await pool.query('SELECT m.id,m.body,m.from_tenant,m.created_at FROM messages m WHERE m.tenant_id=$1 ORDER BY m.created_at', [u.tenant_id])).rows)
  })
  app.post('/api/portal/messages', need('tenant'), async (req, res) => {
    const u = me(res), b = z.object({ body: text(2000).min(1) }).parse(req.body)
    await pool.query('INSERT INTO messages(account_id,tenant_id,author_id,from_tenant,body,read_by_tenant_at) VALUES($1,$2,$3,true,$4,now())', [u.account_id, u.tenant_id, u.id, b.body])
    await notifyStaffOf(u.account_id, u.tenant_id!, u.name, b.body); res.status(201).json({ ok: true })
  })
}
