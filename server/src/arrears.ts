import type { Express } from 'express'
import { z } from 'zod'
import { pool, type Q } from './db.js'
import { HttpError, me, need, audit, scopeIds, pushNotification, appUrl, type U, type Notifier } from './core.js'
import { dateStr } from './time.js'
import { tenantOf } from './tenants.js'
import { normalisePhone } from './billing.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const dstr = (d: Date | string) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)
const kes = (n: number) => 'KSh ' + Number(n).toLocaleString('en-KE')

/** Overdue money by tenant, in age bands. */
export async function arrearsRows(u: { account_id: string; property_ids: string[] | null; role: string }) {
  const rows = (await pool.query(`SELECT t.id AS tenant_id,t.name AS tenant,t.phone,string_agg(DISTINCT un.code, ', ') AS units,string_agg(DISTINCT p.name, ', ') AS properties,
      coalesce(sum(i.total-i.paid) FILTER (WHERE current_date - i.due_date BETWEEN 1 AND 30),0) AS d1_30, coalesce(sum(i.total-i.paid) FILTER (WHERE current_date - i.due_date BETWEEN 31 AND 60),0) AS d31_60,
      coalesce(sum(i.total-i.paid) FILTER (WHERE current_date - i.due_date BETWEEN 61 AND 90),0) AS d61_90, coalesce(sum(i.total-i.paid) FILTER (WHERE current_date - i.due_date > 90),0) AS d90_plus,
      coalesce(sum(i.total-i.paid),0) AS total, coalesce(sum(i.total-i.paid) FILTER (WHERE i.disputed),0) AS disputed, max(current_date - i.due_date) AS oldest_days,
      (SELECT max(sent_at) FROM reminders_log r WHERE r.tenant_id=t.id) AS last_reminder,
      (SELECT jsonb_build_object('on',pp.promised_on,'amount',pp.amount) FROM payment_promises pp WHERE pp.tenant_id=t.id ORDER BY pp.created_at DESC LIMIT 1) AS last_promise
    FROM invoices i JOIN tenants t ON t.id=i.tenant_id JOIN units un ON un.id=i.unit_id JOIN properties p ON p.id=un.property_id
    WHERE i.account_id=$1 AND i.status='open' AND i.due_date < current_date AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) GROUP BY t.id,t.name,t.phone ORDER BY total DESC`, [u.account_id, u.property_ids])).rows
  const tot = rows.reduce((a, r) => ({ d1_30: a.d1_30 + Number(r.d1_30), d31_60: a.d31_60 + Number(r.d31_60), d61_90: a.d61_90 + Number(r.d61_90), d90_plus: a.d90_plus + Number(r.d90_plus), total: a.total + Number(r.total) }), { d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 })
  return { rows, totals: tot }
}
export function reminderText(o: { name: string; number: number; balance: number; due: string; unit: string; business: string; payRef: string; shortcode?: string | null; days: number }) {
  const when = o.days < 0 ? `is due on ${o.due}` : o.days === 0 ? 'is due today' : `was due on ${o.due} and is ${o.days} day${o.days === 1 ? '' : 's'} overdue`
  const pay = o.shortcode ? ` Pay by M-Pesa: Paybill ${o.shortcode}, account number ${o.payRef}.` : ` Please quote ${o.payRef} when paying.`
  return `Dear ${o.name}, invoice #${o.number} of ${kes(o.balance)} for unit ${o.unit} ${when}.${pay} Thank you. ${o.business}`
}
async function invoiceContext(c: Q, accountId: string, ids: string[] | null, scope: string[] | null) {
  return (await c.query(`SELECT i.id,i.number,i.due_date,i.total-i.paid AS balance,i.tenant_id,(current_date - i.due_date) AS days,t.name,t.phone,t.email,t.email_ok,t.sms_ok,un.code AS unit,un.pay_ref,
      coalesce(s.legal_name,a.name) AS business, m.shortcode, coalesce(s.sms_enabled,false) AS sms_enabled
    FROM invoices i JOIN tenants t ON t.id=i.tenant_id JOIN units un ON un.id=i.unit_id JOIN accounts a ON a.id=i.account_id LEFT JOIN account_settings s ON s.account_id=a.id LEFT JOIN mpesa_settings m ON m.account_id=a.id AND m.enabled
    WHERE i.account_id=$1 AND i.status='open' AND i.total-i.paid > 0.004 AND ($2::uuid[] IS NULL OR i.id=ANY($2)) AND ($3::uuid[] IS NULL OR un.property_id=ANY($3))`, [accountId, ids, scope])).rows
}
/** Sends one reminder over one channel; logs it; never throws. */
async function sendOne(d: Deps, notify: Notifier, r: any, channel: 'email' | 'sms', kind: string, key: string) {
  const claimed = (await pool.query('INSERT INTO reminders_log(account_id,tenant_id,invoice_id,channel,kind,offset_key,ok) SELECT i.account_id,$2,$1,$3,$4,$5,false FROM invoices i WHERE i.id=$1 ON CONFLICT DO NOTHING RETURNING id', [r.id, r.tenant_id, channel, kind, key])).rows[0]
  if (!claimed) return { channel, ok: false, skipped: true as const }
  const msg = reminderText({ name: r.name, number: r.number, balance: Number(r.balance), due: dstr(r.due_date), unit: r.unit, business: r.business, payRef: r.pay_ref, shortcode: r.shortcode, days: Number(r.days) })
  let ok = false, detail = ''
  if (channel === 'email') { const x = await notify.sendNow([r.email], `Rent reminder: invoice #${r.number}`, msg); ok = x.ok; detail = x.error ?? '' }
  else { try { const x = await d.sms.send(normalisePhone(r.phone), msg); ok = x.ok; detail = x.ok ? '' : String((x as any).error ?? 'failed') } catch (e) { detail = (e as Error).message } }
  await pool.query('UPDATE reminders_log SET ok=$2, detail=$3 WHERE id=$1', [claimed.id, ok, detail || null]); return { channel, ok, detail }
}
/** The daily reminder run: before due, then on chosen days overdue; escalates the long overdue to a manager. Each reminder goes out once. */
export async function runReminders(d: Deps, notify: Notifier, accountId: string) {
  const s = (await pool.query('SELECT * FROM account_settings WHERE account_id=$1', [accountId])).rows[0]
  if (!s) return { sent: 0, failed: 0, escalated: 0 }
  const rows = await invoiceContext(pool, accountId, null, null)
  const open = (await pool.query("SELECT i.id FROM invoices i WHERE i.account_id=$1 AND i.disputed", [accountId])).rows.map(x => x.id as string)
  let sent = 0, failed = 0
  for (const r of rows) {
    if (open.includes(r.id)) continue
    const days = Number(r.days)
    let kind: string | null = null, key = ''
    if (days === -s.reminder_pre_days) { kind = 'pre'; key = 'pre' + s.reminder_pre_days } else if ((s.reminder_overdue_days as number[]).includes(days)) { kind = 'overdue'; key = 'od' + days }
    if (!kind) continue
    const active = (await pool.query("SELECT 1 FROM leases WHERE tenant_id=$1 AND status='active'", [r.tenant_id])).rowCount
    if (!active) continue
    const out = []
    if (r.email && r.email_ok) out.push(await sendOne(d, notify, r, 'email', kind, key))
    if (r.sms_enabled && r.sms_ok && r.phone) out.push(await sendOne(d, notify, r, 'sms', kind, key))
    const users = (await pool.query('SELECT id FROM users WHERE tenant_id=$1 AND active', [r.tenant_id])).rows.map(x => x.id as string)
    if (users.length && out.some(o => !('skipped' in o))) await pushNotification(pool, users, kind === 'pre' ? 'Rent due soon' : 'Rent overdue', reminderText({ name: r.name, number: r.number, balance: Number(r.balance), due: dstr(r.due_date), unit: r.unit, business: r.business, payRef: r.pay_ref, shortcode: r.shortcode, days }), '#/portal')
    for (const o of out) if (!('skipped' in o)) o.ok ? sent++ : failed++
  }
  const esc = (await pool.query(`INSERT INTO escalations(account_id,tenant_id,invoice_id,days_overdue) SELECT i.account_id,i.tenant_id,i.id,(current_date - i.due_date) FROM invoices i WHERE i.account_id=$1 AND i.status='open' AND NOT i.disputed AND (current_date - i.due_date) > $2 ON CONFLICT (invoice_id) DO NOTHING RETURNING id,tenant_id,days_overdue`, [accountId, s.escalate_after_days])).rows
  if (esc.length) {
    const who = (await pool.query("SELECT id,email FROM users WHERE account_id=$1 AND active AND role IN ('admin','manager')", [accountId])).rows
    await pushNotification(pool, who.map(w => w.id), `${esc.length} account(s) need escalation`, `Rent is more than ${s.escalate_after_days} days overdue.`, '#/arrears')
    notify.send(who.map(w => w.email), `${esc.length} overdue account(s) need your attention`, `Rent has been unpaid for more than ${s.escalate_after_days} days on ${esc.length} invoice(s). Open RentFlow > Arrears to follow up.`)
  }
  return { sent, failed, escalated: esc.length }
}

export function registerArrears(app: Express, d: Deps, notify: Notifier) {
  const read = need('admin', 'manager', 'agent', 'accountant'), money_ = need('admin', 'manager', 'accountant'), mgr = need('admin', 'manager')
  app.get('/api/arrears', read, async (_q, res) => { res.json(await arrearsRows(me(res))) })
  app.post('/api/promises', need('admin', 'manager', 'agent', 'accountant'), async (req, res) => {
    const u = me(res), b = z.object({ tenantId: uuid, invoiceId: uuid.nullable().optional(), promisedOn: dateStr, amount: z.number().positive().max(1e9), note: text(300).optional() }).parse(req.body)
    await tenantOf(u, b.tenantId)
    if (b.invoiceId && !(await pool.query('SELECT 1 FROM invoices WHERE id=$1 AND tenant_id=$2', [b.invoiceId, b.tenantId])).rowCount) throw new HttpError(400, 'That invoice is not this tenant\'s')
    const r = (await pool.query('INSERT INTO payment_promises(account_id,tenant_id,invoice_id,promised_on,amount,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, b.tenantId, b.invoiceId ?? null, b.promisedOn, b.amount, b.note ?? null, u.id])).rows[0]
    await audit(pool, u, 'promise.create', 'tenant', b.tenantId, { on: b.promisedOn, amount: b.amount }); res.status(201).json(r)
  })
  app.get('/api/promises', read, async (req, res) => {
    const u = me(res), q = z.object({ tenantId: uuid.optional() }).parse(req.query)
    res.json((await pool.query(`SELECT * FROM (SELECT pp.id,pp.promised_on,pp.amount,pp.note,pp.created_at,t.id AS tenant_id,t.name AS tenant,
        CASE WHEN coalesce((SELECT sum(p.amount) FROM payments p WHERE p.tenant_id=pp.tenant_id AND p.status<>'void' AND p.created_at >= pp.created_at),0) >= pp.amount THEN 'kept' WHEN pp.promised_on < current_date THEN 'broken' ELSE 'pending' END AS status
      FROM payment_promises pp JOIN tenants t ON t.id=pp.tenant_id WHERE pp.account_id=$1 AND ($2::uuid IS NULL OR pp.tenant_id=$2) AND ($3::uuid[] IS NULL OR EXISTS (SELECT 1 FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.tenant_id=t.id AND un.property_id=ANY($3)))) x ORDER BY promised_on DESC LIMIT 200`,
      [u.account_id, q.tenantId ?? null, scopeIds(u)])).rows)
  })
  // Send reminders now. Email and SMS go out; WhatsApp returns a link to open on the manager's own phone.
  app.post('/api/reminders/send', money_, async (req, res) => {
    const u = me(res), b = z.object({ invoiceIds: z.array(uuid).min(1).max(100), channel: z.enum(['email', 'sms']) }).parse(req.body)
    const rows = await invoiceContext(pool, u.account_id, b.invoiceIds, scopeIds(u)), out = []
    for (const r of rows) {
      if (b.channel === 'email' && !(r.email && r.email_ok)) { out.push({ invoice: r.number, tenant: r.name, ok: false, detail: 'No email address, or the tenant opted out of email' }); continue }
      if (b.channel === 'sms' && !(r.sms_enabled && r.sms_ok && r.phone)) { out.push({ invoice: r.number, tenant: r.name, ok: false, detail: r.sms_enabled ? 'No phone number, or the tenant opted out of SMS' : 'SMS is not switched on in Settings' }); continue }
      const x = await sendOne(d, notify, r, b.channel, 'manual', String(Date.now()) + r.id.slice(0, 4)); out.push({ invoice: r.number, tenant: r.name, ok: x.ok, detail: (x as any).detail ?? '' })
    }
    await audit(pool, u, 'reminder.send', 'account', u.account_id, { channel: b.channel, count: out.length }); res.json({ results: out })
  })
  app.get('/api/reminders/whatsapp', money_, async (req, res) => {
    const u = me(res), q = z.object({ invoiceId: uuid }).parse(req.query), r = (await invoiceContext(pool, u.account_id, [q.invoiceId], scopeIds(u)))[0]
    if (!r) throw new HttpError(404, 'Invoice not found or already paid')
    if (!r.phone) throw new HttpError(400, 'This tenant has no phone number')
    const text = reminderText({ name: r.name, number: r.number, balance: Number(r.balance), due: dstr(r.due_date), unit: r.unit, business: r.business, payRef: r.pay_ref, shortcode: r.shortcode, days: Number(r.days) })
    res.json({ url: `https://wa.me/${normalisePhone(r.phone)}?text=${encodeURIComponent(text)}`, text })
  })
  app.post('/api/reminders/run', mgr, async (_q, res) => { res.json(await runReminders(d, notify, me(res).account_id)) })
  app.get('/api/escalations', read, async (_q, res) => {
    const u = me(res)
    res.json((await pool.query(`SELECT e.id,e.days_overdue,e.status,e.note,e.created_at,t.id AS tenant_id,t.name AS tenant,i.number,i.total-i.paid AS balance,un.code AS unit FROM escalations e JOIN tenants t ON t.id=e.tenant_id JOIN invoices i ON i.id=e.invoice_id JOIN units un ON un.id=i.unit_id
      WHERE e.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) ORDER BY (e.status='open') DESC, e.created_at DESC LIMIT 200`, [u.account_id, scopeIds(u)])).rows)
  })
  app.post('/api/escalations/:id/resolve', mgr, async (req, res) => {
    const u = me(res), b = z.object({ note: text(300).min(1) }).parse(req.body)
    const r = await pool.query("UPDATE escalations SET status='resolved', note=$3 WHERE id=$1 AND account_id=$2 RETURNING id", [uuid.parse(req.params.id), u.account_id, b.note])
    if (!r.rowCount) throw new HttpError(404, 'Not found'); res.json({ ok: true })
  })
  void appUrl
}
export type { U }
