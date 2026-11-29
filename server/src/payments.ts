import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, scopeIds, pushNotification, unitOf, type U, type Notifier } from './core.js'
import { dateStr } from './time.js'
import { allocatePayment, creditOf, tenantBalance, voidPaymentRows } from './ledger.js'
import { tenantOf, TENANT_VISIBLE } from './tenants.js'
import { normRef } from './properties.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const esc = (q: string) => '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%'
const dstr = (d: Date | string) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)

/** Works out which tenant a payment belongs to: a given unit, a paybill account number (the unit's payment number), or the payer's phone. */
export async function matchTenant(c: Q, accountId: string, o: { unitId?: string | null; billRef?: string | null; phone?: string | null; date: string }) {
  const leaseFor = async (unitId: string) => (await c.query(`SELECT tenant_id,unit_id FROM leases WHERE unit_id=$1 AND status IN ('active','ended') AND start_date <= $2 AND (status='active' OR ended_on >= $2) ORDER BY start_date DESC LIMIT 1`, [unitId, o.date])).rows[0]
  if (o.unitId) { const l = await leaseFor(o.unitId); if (l) return { tenantId: l.tenant_id as string, unitId: l.unit_id as string, reason: 'unit' } }
  if (o.billRef) {
    const u = (await c.query('SELECT id FROM units WHERE account_id=$1 AND pay_ref=$2', [accountId, normRef(o.billRef)])).rows[0]
    if (u) { const l = await leaseFor(u.id); if (l) return { tenantId: l.tenant_id as string, unitId: l.unit_id as string, reason: 'account number' } }
  }
  if (o.phone) {
    const d = o.phone.replace(/\D/g, '').slice(-9)
    if (d.length === 9) {
      const t = (await c.query(`SELECT t.id, (SELECT l.unit_id FROM leases l WHERE l.tenant_id=t.id AND l.status='active' LIMIT 1) AS unit_id FROM tenants t WHERE t.account_id=$1 AND right(regexp_replace(coalesce(t.phone,''),'\\D','','g'),9)=$2
        AND EXISTS (SELECT 1 FROM leases l WHERE l.tenant_id=t.id AND l.status='active')`, [accountId, d])).rows
      if (t.length === 1) return { tenantId: t[0].id as string, unitId: t[0].unit_id as string, reason: 'phone number' }
    }
  }
  return null
}
export type NewPayment = { accountId: string; tenantId?: string | null; unitId?: string | null; amount: number; method: 'mpesa' | 'bank' | 'cash' | 'cheque' | 'deposit' | 'other'; reference?: string | null; receivedOn?: string; source: 'manual' | 'stk' | 'c2b' | 'import' | 'system'
  payerPhone?: string | null; billRef?: string | null; note?: string | null; invoiceId?: string | null; by?: string | null }
/** Records a payment and, if the tenant is known, puts it against their invoices (oldest first, or the chosen one) and issues a receipt. */
export async function recordPayment(c: Q, o: NewPayment) {
  const date = o.receivedOn ?? new Date().toISOString().slice(0, 10)
  let tenantId = o.tenantId ?? null, unitId = o.unitId ?? null, reason = tenantId ? 'chosen' : ''
  if (!tenantId) { const m = await matchTenant(c, o.accountId, { unitId, billRef: o.billRef, phone: o.payerPhone, date }); if (m) { tenantId = m.tenantId; unitId = m.unitId; reason = m.reason } }
  const p = (await c.query(`INSERT INTO payments(account_id,tenant_id,unit_id,amount,method,reference,received_on,source,status,payer_phone,bill_ref,note,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'unallocated',$9,$10,$11,$12) RETURNING id`,
    [o.accountId, tenantId, unitId, o.amount, o.method, o.reference ?? null, date, o.source, o.payerPhone ?? null, o.billRef ?? null, o.note ?? null, o.by ?? null])).rows[0]
  const out = { id: p.id as string, tenantId, matched: reason, allocated: 0, credit: 0 }
  if (tenantId) { const a = await allocatePayment(c, p.id, o.invoiceId ?? null, o.by ?? null); out.allocated = a.allocated; out.credit = a.credit }
  return out
}

/** Email and in-app receipt to the tenant after a payment is matched. */
export async function announcePayment(notify: Notifier, paymentId: string) {
  const r = (await pool.query(`SELECT p.amount,p.received_on,p.method,rc.number,t.id AS tenant_id,t.name,t.email,t.email_ok,un.code AS unit FROM payments p JOIN receipts rc ON rc.payment_id=p.id JOIN tenants t ON t.id=p.tenant_id LEFT JOIN units un ON un.id=p.unit_id WHERE p.id=$1`, [paymentId])).rows[0]
  if (!r) return
  const bal = await tenantBalance(pool, r.tenant_id), no = String(r.number).padStart(6, '0')
  const msg = `Receipt #${no}: we received KSh ${Number(r.amount).toLocaleString('en-KE')} (${r.method}) on ${dstr(r.received_on)}${r.unit ? ' for unit ' + r.unit : ''}. ${bal.net > 0 ? `Balance still due: KSh ${bal.net.toLocaleString('en-KE')}.` : 'Your account is up to date.'}`
  if (r.email_ok && r.email) notify.send([r.email], `Payment received: receipt #${no}`, `Hello ${r.name},\n\n${msg}\n\nThank you.`)
  const users = (await pool.query('SELECT id FROM users WHERE tenant_id=$1 AND active', [r.tenant_id])).rows.map(x => x.id as string)
  if (users.length) await pushNotification(pool, users, 'Payment received', msg, '#/portal')
}

export function registerPayments(app: Express, notify: Notifier) {
  const read = need('admin', 'manager', 'agent', 'accountant'), money_ = need('admin', 'manager', 'accountant'), mgr = need('admin', 'manager')
  const announce = (paymentId: string) => announcePayment(notify, paymentId)
  const visiblePayment = async (u: U, id: string) => {
    const p = (await pool.query(`SELECT p.* FROM payments p LEFT JOIN tenants t ON t.id=p.tenant_id WHERE p.id=$1 AND p.account_id=$2 AND ($3::uuid[] IS NULL OR (t.id IS NOT NULL AND ${TENANT_VISIBLE(3)}))`, [id, u.account_id, scopeIds(u)])).rows[0]
    if (!p) throw new HttpError(404, 'Payment not found')
    return p
  }
  const body = z.object({ tenantId: uuid.nullable().optional(), unitId: uuid.nullable().optional(), amount: z.number().positive().max(1e9), method: z.enum(['mpesa', 'bank', 'cash', 'cheque', 'other']), reference: text(60).optional(), receivedOn: dateStr.optional(),
    payerPhone: text(20).optional(), billRef: text(40).optional(), note: text(300).optional(), invoiceId: uuid.nullable().optional() })
  app.post('/api/payments', money_, async (req, res) => {
    const u = me(res), b = body.parse(req.body)
    if ((b.method === 'mpesa' || b.method === 'bank') && (b.reference?.length ?? 0) < 4) throw new HttpError(400, 'Enter the transaction reference so the payment cannot be recorded twice')
    if (b.tenantId) await tenantOf(u, b.tenantId)
    if (b.unitId) await unitOf(u, b.unitId)
    if (b.receivedOn && b.receivedOn > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) throw new HttpError(400, 'The payment date cannot be in the future')
    const r = await tx(async c => { const out = await recordPayment(c, { accountId: u.account_id, ...b, source: 'manual', by: u.id }); await audit(c, u, 'payment.record', 'payment', out.id, { amount: b.amount, method: b.method }); return out })
    if (r.tenantId) await announce(r.id)
    const rc = (await pool.query('SELECT number FROM receipts WHERE payment_id=$1', [r.id])).rows[0]
    res.status(201).json({ ...r, receipt: rc?.number ?? null })
  })
  app.get('/api/payments', read, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['allocated', 'unallocated', 'void']).optional(), tenantId: uuid.optional(), from: dateStr.optional(), to: dateStr.optional(), q: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(1000).catch(300) }).parse(req.query)
    res.json((await pool.query(`SELECT p.id,p.amount,p.method,p.reference,p.received_on,p.source,p.status,p.disputed,p.note,p.payer_phone,p.bill_ref,t.id AS tenant_id,t.name AS tenant,un.code AS unit,rc.number AS receipt,
      p.amount - coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id=p.id),0) AS unapplied
      FROM payments p LEFT JOIN tenants t ON t.id=p.tenant_id LEFT JOIN units un ON un.id=p.unit_id LEFT JOIN receipts rc ON rc.payment_id=p.id
      WHERE p.account_id=$1 AND ($2::uuid[] IS NULL OR (t.id IS NOT NULL AND ${TENANT_VISIBLE(2)})) AND ($3::text IS NULL OR p.status=$3) AND ($4::uuid IS NULL OR p.tenant_id=$4) AND ($5::date IS NULL OR p.received_on >= $5) AND ($6::date IS NULL OR p.received_on <= $6)
      AND ($7::text IS NULL OR p.reference ILIKE $7 OR t.name ILIKE $7 OR un.code ILIKE $7) ORDER BY p.received_on DESC, p.created_at DESC LIMIT $8`,
      [u.account_id, scopeIds(u), q.status ?? null, q.tenantId ?? null, q.from ?? null, q.to ?? null, q.q ? esc(q.q) : null, q.limit])).rows)
  })
  // Payments nobody could match yet, with the tenants they probably belong to.
  app.get('/api/payments/unallocated', money_, async (_q, res) => {
    const u = me(res)
    if (scopeIds(u) !== null) return void res.json([])
    const rows = (await pool.query("SELECT id,amount,method,reference,received_on,source,payer_phone,bill_ref,note FROM payments WHERE account_id=$1 AND status='unallocated' ORDER BY received_on DESC, created_at DESC LIMIT 200", [u.account_id])).rows
    const out = []
    for (const p of rows) {
      const m = await matchTenant(pool, u.account_id, { billRef: p.bill_ref ?? p.reference, phone: p.payer_phone, date: dstr(p.received_on) })
      out.push({ ...p, suggestion: m ? { ...m, ...(await pool.query('SELECT t.name AS tenant,(SELECT code FROM units WHERE id=$2) AS unit FROM tenants t WHERE t.id=$1', [m.tenantId, m.unitId])).rows[0] } : null })
    }
    res.json(out)
  })
  app.post('/api/payments/:id/allocate', money_, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), b = z.object({ tenantId: uuid, invoiceId: uuid.nullable().optional() }).parse(req.body)
    if (scopeIds(u) !== null) throw new HttpError(403, 'Only staff with access to every property can match unidentified payments')
    const p = (await pool.query("SELECT * FROM payments WHERE id=$1 AND account_id=$2", [id, u.account_id])).rows[0]
    if (!p) throw new HttpError(404, 'Payment not found')
    if (p.status !== 'unallocated') throw new HttpError(400, 'This payment has already been matched')
    await tenantOf(u, b.tenantId)
    await tx(async c => {
      const unit = (await c.query("SELECT unit_id FROM leases WHERE tenant_id=$1 AND status='active' LIMIT 1", [b.tenantId])).rows[0]?.unit_id ?? null
      await c.query('UPDATE payments SET tenant_id=$2, unit_id=$3 WHERE id=$1', [p.id, b.tenantId, unit])
      await allocatePayment(c, p.id, b.invoiceId ?? null, u.id); await audit(c, u, 'payment.allocate', 'payment', p.id, { tenantId: b.tenantId })
    })
    await announce(p.id); res.json({ ok: true })
  })
  app.post('/api/payments/:id/void', money_, async (req, res) => {
    const u = me(res), p = await visiblePayment(u, uuid.parse(req.params.id)), b = z.object({ reason: text(200).min(3) }).parse(req.body)
    if (p.status === 'void') throw new HttpError(400, 'This payment is already void')
    await tx(async c => { await voidPaymentRows(c, p.id); await audit(c, u, 'payment.void', 'payment', p.id, { reason: b.reason, amount: p.amount }) })
    res.json({ ok: true })
  })
  app.post('/api/payments/:id/dispute', money_, async (req, res) => {
    const u = me(res), p = await visiblePayment(u, uuid.parse(req.params.id)), b = z.object({ disputed: z.boolean(), note: text(300).optional() }).parse(req.body)
    await pool.query('UPDATE payments SET disputed=$2, note=CASE WHEN $2 THEN coalesce($3,note) ELSE note END WHERE id=$1', [p.id, b.disputed, b.note ?? null]); await audit(pool, u, 'payment.dispute', 'payment', p.id, b); res.json({ ok: true })
  })
  app.get('/api/receipts/:paymentId', need('admin', 'manager', 'agent', 'accountant', 'tenant'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.paymentId)
    const p = u.role === 'tenant' ? (await pool.query('SELECT * FROM payments WHERE id=$1 AND tenant_id=$2', [id, u.tenant_id])).rows[0] : await visiblePayment(u, id)
    if (!p) throw new HttpError(404, 'Receipt not found')
    const rc = (await pool.query('SELECT number,issued_at FROM receipts WHERE payment_id=$1', [p.id])).rows[0]
    if (!rc) throw new HttpError(404, 'This payment has no receipt yet because it is not matched to a tenant')
    const acc = (await pool.query('SELECT a.name,s.legal_name,s.address,s.phone,s.receipt_footer FROM accounts a LEFT JOIN account_settings s ON s.account_id=a.id WHERE a.id=$1', [p.account_id])).rows[0]
    const t = (await pool.query('SELECT name FROM tenants WHERE id=$1', [p.tenant_id])).rows[0]
    const unit = p.unit_id ? (await pool.query('SELECT un.code,pr.name AS property FROM units un JOIN properties pr ON pr.id=un.property_id WHERE un.id=$1', [p.unit_id])).rows[0] : null
    const allocations = (await pool.query(`SELECT i.number AS invoice,i.period,a.amount FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id WHERE a.payment_id=$1 ORDER BY i.due_date`, [p.id])).rows
    res.json({ number: rc.number, issued_at: rc.issued_at, business: acc.legal_name || acc.name, address: acc.address, phone: acc.phone, footer: acc.receipt_footer, tenant: t.name, unit, amount: p.amount, method: p.method, reference: p.reference,
      received_on: p.received_on, status: p.status, allocations, balance: await tenantBalance(pool, p.tenant_id) })
  })

  // ---- bank / M-Pesa statement import with automatic matching ----
  app.post('/api/payments/import', money_, async (req, res) => {
    const u = me(res), b = z.object({ method: z.enum(['bank', 'mpesa']), rows: z.array(z.object({ date: dateStr, amount: z.number().positive().max(1e9), reference: text(60).min(3), narration: text(300).optional(), phone: text(20).optional() })).min(1).max(2000) }).parse(req.body)
    if (scopeIds(u) !== null) throw new HttpError(403, 'Only staff with access to every property can import statements')
    const refs = new Map((await pool.query('SELECT id,pay_ref FROM units WHERE account_id=$1', [u.account_id])).rows.map(r => [r.pay_ref as string, r.id as string]))
    let created = 0, matched = 0, duplicates = 0; const problems: string[] = []
    for (const [i, r] of b.rows.entries()) {
      const tokens = `${r.narration ?? ''} ${r.reference}`.split(/[^A-Za-z0-9]+/).map(normRef).filter(Boolean)
      const ref = tokens.find(t => refs.has(t)) ?? null
      try {
        await tx(async c => {
          const out = await recordPayment(c, { accountId: u.account_id, amount: r.amount, method: b.method, reference: r.reference, receivedOn: r.date, source: 'import', payerPhone: r.phone, billRef: ref, note: r.narration, by: u.id })
          created++; if (out.tenantId) matched++
        })
      } catch (e: any) { if (e?.code === '23505') duplicates++; else problems.push(`Row ${i + 1}: ${e?.message ?? 'failed'}`) }
    }
    await audit(pool, u, 'payment.import', 'account', u.account_id, { created, matched, duplicates })
    res.status(201).json({ created, matched, unmatched: created - matched, duplicates, problems: problems.slice(0, 20) })
  })

  // ---- refunds (overpayments and other money returned to a tenant) need a second person to approve ----
  app.post('/api/refunds', money_, async (req, res) => {
    const u = me(res), b = z.object({ tenantId: uuid, kind: z.enum(['overpayment', 'other']), amount: z.number().positive().max(1e9), method: z.enum(['mpesa', 'bank', 'cash', 'cheque', 'other']), reason: text(200).min(3) }).parse(req.body)
    await tenantOf(u, b.tenantId)
    if (b.kind === 'overpayment' && b.amount > (await creditOf(pool, b.tenantId)) + 0.004) throw new HttpError(400, 'This is more than the tenant has in credit')
    const r = (await pool.query("INSERT INTO refunds(account_id,tenant_id,kind,amount,method,reason,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id", [u.account_id, b.tenantId, b.kind, b.amount, b.method, b.reason, u.id])).rows[0]
    await audit(pool, u, 'refund.request', 'refund', r.id, { amount: b.amount }); res.status(201).json(r)
  })
  app.get('/api/refunds', money_, async (_q, res) => {
    res.json((await pool.query(`SELECT r.id,r.kind,r.amount,r.method,r.reference,r.reason,r.status,r.created_at,r.paid_on,t.name AS tenant,u.name AS requested_by FROM refunds r JOIN tenants t ON t.id=r.tenant_id LEFT JOIN users u ON u.id=r.requested_by WHERE r.account_id=$1 ORDER BY r.created_at DESC LIMIT 200`, [me(res).account_id])).rows)
  })
  const refundOf = async (u: U, id: string) => { const r = (await pool.query('SELECT * FROM refunds WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]; if (!r) throw new HttpError(404, 'Refund not found'); return r }
  app.post('/api/refunds/:id/approve', mgr, async (req, res) => {
    const u = me(res), r = await refundOf(u, uuid.parse(req.params.id))
    if (r.status !== 'requested') throw new HttpError(400, 'This refund is not waiting for approval')
    if (r.requested_by === u.id && u.role !== 'admin') throw new HttpError(403, 'Someone else must approve a refund you requested')
    if (r.kind === 'overpayment' && r.amount > (await creditOf(pool, r.tenant_id)) + 0.004) throw new HttpError(400, 'The tenant no longer has this much credit')
    await pool.query("UPDATE refunds SET status='approved', approved_by=$2 WHERE id=$1", [r.id, u.id]); await audit(pool, u, 'refund.approve', 'refund', r.id); res.json({ ok: true })
  })
  app.post('/api/refunds/:id/reject', mgr, async (req, res) => {
    const u = me(res), r = await refundOf(u, uuid.parse(req.params.id))
    if (r.status !== 'requested') throw new HttpError(400, 'This refund is not waiting for approval')
    await pool.query("UPDATE refunds SET status='rejected', approved_by=$2 WHERE id=$1", [r.id, u.id]); await audit(pool, u, 'refund.reject', 'refund', r.id); res.json({ ok: true })
  })
  app.post('/api/refunds/:id/pay', money_, async (req, res) => {
    const u = me(res), r = await refundOf(u, uuid.parse(req.params.id)), b = z.object({ reference: text(60).optional(), paidOn: dateStr.optional() }).parse(req.body)
    if (r.status !== 'approved') throw new HttpError(400, 'Only an approved refund can be marked as paid')
    await pool.query("UPDATE refunds SET status='paid', reference=$2, paid_on=COALESCE($3::date,current_date) WHERE id=$1", [r.id, b.reference ?? null, b.paidOn ?? null]); await audit(pool, u, 'refund.pay', 'refund', r.id, { amount: r.amount }); res.json({ ok: true })
  })
}
