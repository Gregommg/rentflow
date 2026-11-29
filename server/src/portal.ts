import type { Express } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit } from './core.js'
import { dateStr } from './time.js'
import { rentForPeriod, tenantBalance } from './ledger.js'
import { statementFor } from './rent.js'
import { depositHeld } from './leases.js'

const text = (n: number) => z.string().trim().max(n)

/** What a tenant sees: only their own lease, invoices, payments and requests. */
export function registerPortal(app: Express) {
  const tenant = need('tenant')
  app.get('/api/portal/tenant', tenant, async (_q, res) => {
    const u = me(res)
    const t = (await pool.query('SELECT id,name,email,phone,notice_accepted_at FROM tenants WHERE id=$1', [u.tenant_id])).rows[0]
    const l = (await pool.query(`SELECT l.*,un.code AS unit,un.pay_ref,p.name AS property FROM leases l JOIN units un ON un.id=l.unit_id JOIN properties p ON p.id=un.property_id WHERE l.tenant_id=$1 AND l.status='active' LIMIT 1`, [u.tenant_id])).rows[0]
    const acc = (await pool.query(`SELECT coalesce(s.legal_name,a.name) AS business,s.phone,s.email,s.privacy_notice,m.shortcode,m.enabled AS stk FROM accounts a LEFT JOIN account_settings s ON s.account_id=a.id LEFT JOIN mpesa_settings m ON m.account_id=a.id WHERE a.id=$1`, [u.account_id])).rows[0]
    const open = (await pool.query(`SELECT i.id,i.number,i.kind,i.period,i.due_date,i.total,i.paid,i.total-i.paid AS balance,(i.due_date < current_date) AS overdue FROM invoices i WHERE i.tenant_id=$1 AND i.status='open' ORDER BY i.due_date`, [u.tenant_id])).rows
    const requests = (await pool.query("SELECT count(*)::int AS n FROM maintenance_requests WHERE tenant_id=$1 AND status NOT IN ('closed','rejected','cancelled')", [u.tenant_id])).rows[0].n
    res.json({ tenant: t, lease: l ? { unit: l.unit, property: l.property, rent: rentForPeriod(l, new Date().toISOString().slice(0, 7)), due_day: l.due_day, start_date: l.start_date, end_date: l.end_date, deposit_held: (await depositHeld(pool, l.id)).held, notice_days: l.notice_days } : null,
      balance: await tenantBalance(pool, u.tenant_id!), open_invoices: open, open_requests: requests,
      pay: { business: acc.business, phone: acc.phone, email: acc.email, shortcode: acc.shortcode ?? null, account_ref: l?.pay_ref ?? null, stk: !!acc.stk }, privacy_notice: acc.privacy_notice ?? null })
  })
  app.get('/api/portal/invoices', tenant, async (_q, res) => {
    res.json((await pool.query(`SELECT i.id,i.number,i.kind,i.period,i.issue_date,i.due_date,i.status,i.total,i.paid,i.total-i.paid AS balance,(SELECT json_agg(json_build_object('description',x.description,'amount',x.amount) ORDER BY x.description) FROM invoice_lines x WHERE x.invoice_id=i.id) AS lines
      FROM invoices i WHERE i.tenant_id=$1 AND i.status<>'void' ORDER BY i.issue_date DESC, i.number DESC LIMIT 200`, [me(res).tenant_id])).rows)
  })
  app.get('/api/portal/payments', tenant, async (_q, res) => {
    res.json((await pool.query(`SELECT p.id,p.amount,p.method,p.reference,p.received_on,rc.number AS receipt FROM payments p LEFT JOIN receipts rc ON rc.payment_id=p.id WHERE p.tenant_id=$1 AND p.status<>'void' ORDER BY p.received_on DESC, p.created_at DESC LIMIT 200`, [me(res).tenant_id])).rows)
  })
  app.get('/api/portal/statement', tenant, async (_q, res) => { const u = me(res); res.json(await statementFor(pool, u.tenant_id!, u.name)) })
  app.get('/api/portal/notices', tenant, async (_q, res) => {
    const u = me(res)
    res.json((await pool.query(`SELECT DISTINCT n.id,n.kind,n.title,n.body,n.effective_on,n.created_at FROM notices n JOIN notice_deliveries x ON x.notice_id=n.id WHERE x.tenant_id=$1 ORDER BY n.created_at DESC LIMIT 30`, [u.tenant_id])).rows)
  })
  app.post('/api/portal/accept-notice', tenant, async (_q, res) => {
    const u = me(res); await pool.query('UPDATE tenants SET notice_accepted_at=now() WHERE id=$1', [u.tenant_id]); await audit(pool, u, 'tenant.accept_privacy_notice', 'tenant', u.tenant_id!); res.json({ ok: true })
  })
  app.post('/api/portal/dsr', tenant, async (req, res) => {
    const u = me(res), b = z.object({ kind: z.enum(['access', 'correction', 'erasure']), detail: text(1000).optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO dsr_requests(account_id,tenant_id,kind,detail) VALUES($1,$2,$3,$4) RETURNING id', [u.account_id, u.tenant_id, b.kind, b.detail ?? null])).rows[0]
    await audit(pool, u, 'dsr.request', 'tenant', u.tenant_id!, { kind: b.kind }); res.status(201).json(r)
  })
  app.get('/api/portal/dsr', tenant, async (_q, res) => { res.json((await pool.query('SELECT id,kind,status,response,created_at,handled_at FROM dsr_requests WHERE tenant_id=$1 ORDER BY created_at DESC', [me(res).tenant_id])).rows) })
  void dateStr; void HttpError
}
