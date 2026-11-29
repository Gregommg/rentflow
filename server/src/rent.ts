import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, money, scopeIds, unitOf, type U } from './core.js'
import { dateStr } from './time.js'
import { createInvoice, dueDateFor, prorateFactor, rentForPeriod, tenantBalance, type Line } from './ledger.js'
import { tenantOf } from './tenants.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const ymd = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 10)

/** Creates the month's invoices (rent + the lease's regular charges) for active leases. Safe to run twice: a lease is billed once per month. */
export async function generateInvoices(c: Q, accountId: string, month: string, scope: string[] | null, by: string | null) {
  const set = (await c.query('SELECT prorate_first_month FROM account_settings WHERE account_id=$1', [accountId])).rows[0] ?? { prorate_first_month: true }
  const first = `${month}-01`, [y, m] = month.split('-').map(Number), last = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`
  const leases = (await c.query(`SELECT l.*, un.code AS unit_code FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.account_id=$1 AND l.status='active' AND l.start_date <= $2 AND (l.end_date IS NULL OR l.end_date >= $3)
    AND ($4::uuid[] IS NULL OR un.property_id=ANY($4)) ORDER BY un.code`, [accountId, last, first, scope])).rows
  const numbers: number[] = []; let skipped = 0
  for (const l of leases) {
    if ((await c.query("SELECT 1 FROM invoices WHERE lease_id=$1 AND period=$2 AND kind='rent'", [l.id, first])).rowCount) { skipped++; continue }
    const f = set.prorate_first_month ? prorateFactor(l, month) : 1
    const lines: Line[] = [{ kind: 'rent', description: `Rent ${month}${f < 1 ? ' (part month)' : ''}`, amount: money(rentForPeriod(l, month) * f) }]
    for (const ch of (await c.query('SELECT description,amount FROM lease_charges WHERE lease_id=$1 AND active', [l.id])).rows) lines.push({ kind: 'service', description: ch.description, amount: money(ch.amount * f) })
    const inv = await createInvoice(c, { accountId, tenantId: l.tenant_id, kind: 'rent', leaseId: l.id, unitId: l.unit_id, period: first, dueDate: dueDateFor(l.due_day, month), lines, createdBy: by })
    numbers.push(inv.number)
  }
  return { created: numbers.length, skipped, numbers }
}
export async function lateFeeCandidates(c: Q, accountId: string, scope: string[] | null, ids?: string[]) {
  const rows = (await c.query(`SELECT i.id,i.number,i.tenant_id,i.due_date,i.total,i.paid,l.late_fee_type,l.late_fee_value,l.grace_days,t.name AS tenant,un.code AS unit,(current_date - i.due_date) AS days_overdue
    FROM invoices i JOIN leases l ON l.id=i.lease_id JOIN tenants t ON t.id=i.tenant_id JOIN units un ON un.id=i.unit_id
    WHERE i.account_id=$1 AND i.kind='rent' AND i.status='open' AND NOT i.disputed AND l.late_fee_type<>'none' AND (current_date - i.due_date) > l.grace_days
    AND NOT EXISTS (SELECT 1 FROM invoice_lines x WHERE x.invoice_id=i.id AND x.kind='penalty') AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::uuid[] IS NULL OR i.id=ANY($3)) ORDER BY i.due_date`, [accountId, scope, ids ?? null])).rows
  return rows.map(r => ({ ...r, fee: money(r.late_fee_type === 'fixed' ? r.late_fee_value : (r.total - r.paid) * r.late_fee_value / 100) })).filter(r => r.fee > 0)
}
export async function applyLateFees(c: Q, accountId: string, scope: string[] | null, by: string | null, ids?: string[]) {
  const cands = await lateFeeCandidates(c, accountId, scope, ids)
  for (const x of cands) {
    await c.query("INSERT INTO invoice_lines(invoice_id,kind,description,amount) VALUES($1,'penalty',$2,$3)", [x.id, `Late payment fee (${x.late_fee_type === 'percent' ? x.late_fee_value + '%' : 'fixed'})`, x.fee])
    await c.query('UPDATE invoices SET total=total+$2 WHERE id=$1', [x.id, x.fee])
    await c.query('INSERT INTO audit_logs(account_id,actor_id,action,entity,entity_id,detail) VALUES($1,$2,$3,$4,$5,$6)', [accountId, by, 'late_fee.apply', 'invoice', x.id, JSON.stringify({ fee: x.fee })])
  }
  return cands
}

export function registerRent(app: Express) {
  const read = need('admin', 'manager', 'agent', 'accountant'), money_ = need('admin', 'manager', 'accountant'), build = need('admin', 'manager', 'agent')
  const invoiceOf = async (u: U, id: string) => {
    const i = (await pool.query(`SELECT i.*, un.property_id, un.code AS unit, p.name AS property, t.name AS tenant FROM invoices i LEFT JOIN units un ON un.id=i.unit_id LEFT JOIN properties p ON p.id=un.property_id JOIN tenants t ON t.id=i.tenant_id WHERE i.id=$1 AND i.account_id=$2`, [id, u.account_id])).rows[0]
    const s = scopeIds(u)
    if (!i || (s !== null && !s.includes(i.property_id))) throw new HttpError(404, 'Invoice not found')
    return i
  }
  app.post('/api/rent-charges/generate', money_, async (req, res) => {
    const u = me(res), b = z.object({ month: monthStr, propertyId: uuid.optional() }).parse(req.body)
    if (b.month > new Date(Date.now() + 366 * 864e5).toISOString().slice(0, 7)) throw new HttpError(400, 'That month is too far ahead')
    const scope = b.propertyId ? [b.propertyId] : scopeIds(u)
    if (b.propertyId && scopeIds(u) !== null && !scopeIds(u)!.includes(b.propertyId)) throw new HttpError(403, 'You do not have access to this property')
    const r = await tx(async c => { const out = await generateInvoices(c, u.account_id, b.month, scope, u.id); await audit(c, u, 'invoices.generate', 'account', u.account_id, { month: b.month, created: out.created }); return out })
    res.json(r)
  })
  app.get('/api/invoices', read, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['open', 'paid', 'void']).optional(), tenantId: uuid.optional(), unitId: uuid.optional(), propertyId: uuid.optional(), month: monthStr.optional(), overdue: z.enum(['1']).optional(), kind: z.enum(['rent', 'deposit', 'utility', 'other']).optional(), limit: z.coerce.number().int().min(1).max(1000).catch(300) }).parse(req.query)
    res.json((await pool.query(`SELECT i.id,i.number,i.kind,i.period,i.issue_date,i.due_date,i.status,i.disputed,i.total,i.paid,(i.total-i.paid) AS balance,t.id AS tenant_id,t.name AS tenant,un.code AS unit,p.name AS property,
      CASE WHEN i.status='open' AND i.due_date < current_date THEN current_date - i.due_date ELSE 0 END AS days_overdue
      FROM invoices i JOIN tenants t ON t.id=i.tenant_id LEFT JOIN units un ON un.id=i.unit_id LEFT JOIN properties p ON p.id=un.property_id
      WHERE i.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::text IS NULL OR i.status=$3) AND ($4::uuid IS NULL OR i.tenant_id=$4) AND ($5::uuid IS NULL OR i.unit_id=$5) AND ($6::uuid IS NULL OR p.id=$6)
      AND ($7::text IS NULL OR to_char(i.period,'YYYY-MM')=$7) AND ($8::boolean IS NOT TRUE OR (i.status='open' AND i.due_date < current_date)) AND ($9::text IS NULL OR i.kind=$9) ORDER BY i.issue_date DESC, i.number DESC LIMIT $10`,
      [u.account_id, scopeIds(u), q.status ?? null, q.tenantId ?? null, q.unitId ?? null, q.propertyId ?? null, q.month ?? null, q.overdue === '1', q.kind ?? null, q.limit])).rows)
  })
  app.get('/api/invoices/:id', read, async (req, res) => {
    const u = me(res), i = await invoiceOf(u, uuid.parse(req.params.id))
    const lines = (await pool.query('SELECT id,kind,description,amount FROM invoice_lines WHERE invoice_id=$1 ORDER BY kind,description', [i.id])).rows
    const allocations = (await pool.query(`SELECT a.id,a.amount,a.created_at,p.id AS payment_id,p.method,p.reference,p.received_on FROM payment_allocations a JOIN payments p ON p.id=a.payment_id WHERE a.invoice_id=$1 ORDER BY a.created_at`, [i.id])).rows
    res.json({ ...i, lines, allocations, balance: money(i.total - i.paid) })
  })
  app.post('/api/invoices', money_, async (req, res) => {
    const u = me(res), b = z.object({ tenantId: uuid, unitId: uuid, dueDate: dateStr, lines: z.array(z.object({ kind: z.enum(['service', 'other']).default('other'), description: text(160).min(1), amount: z.number().positive().max(1e9) })).min(1).max(20) }).parse(req.body)
    await tenantOf(u, b.tenantId); await unitOf(u, b.unitId)
    const id = await tx(async c => { const inv = await createInvoice(c, { accountId: u.account_id, tenantId: b.tenantId, kind: 'other', unitId: b.unitId, dueDate: b.dueDate, lines: b.lines, createdBy: u.id }); await audit(c, u, 'invoice.create', 'invoice', inv.id, { number: inv.number }); return inv })
    res.status(201).json(id)
  })
  app.post('/api/invoices/:id/void', money_, async (req, res) => {
    const u = me(res), i = await invoiceOf(u, uuid.parse(req.params.id)), b = z.object({ reason: text(200).min(3) }).parse(req.body)
    if (i.status === 'void') throw new HttpError(400, 'This invoice is already void')
    await tx(async c => {
      const al = (await c.query('SELECT id FROM payment_allocations WHERE invoice_id=$1', [i.id])).rows
      if (al.length) await c.query('DELETE FROM deposit_ledger WHERE ref_id=ANY($1::uuid[])', [al.map(a => a.id)])
      await c.query('DELETE FROM payment_allocations WHERE invoice_id=$1', [i.id])
      await c.query("UPDATE invoices SET status='void', paid=0 WHERE id=$1", [i.id])
      await audit(c, u, 'invoice.void', 'invoice', i.id, { reason: b.reason, number: i.number })
    })
    res.json({ ok: true })
  })
  app.post('/api/invoices/:id/dispute', need('admin', 'manager', 'accountant', 'agent'), async (req, res) => {
    const u = me(res), i = await invoiceOf(u, uuid.parse(req.params.id)), b = z.object({ disputed: z.boolean(), note: text(300).optional() }).parse(req.body)
    await pool.query('UPDATE invoices SET disputed=$2, dispute_note=$3 WHERE id=$1', [i.id, b.disputed, b.disputed ? b.note ?? null : null])
    await audit(pool, u, b.disputed ? 'invoice.dispute' : 'invoice.undispute', 'invoice', i.id, { note: b.note }); res.json({ ok: true })
  })
  app.get('/api/tenants/:id/statement', read, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id)), q = z.object({ from: dateStr.optional(), to: dateStr.optional() }).parse(req.query)
    res.json(await statementFor(pool, t.id, t.name, q.from, q.to))
  })

  // ---- late fees: only where the lease allows them ----
  app.get('/api/late-fees/preview', money_, async (_q, res) => { res.json(await lateFeeCandidates(pool, me(res).account_id, scopeIds(me(res)))) })
  app.post('/api/late-fees/apply', money_, async (req, res) => {
    const u = me(res), b = z.object({ invoiceIds: z.array(uuid).max(500).optional() }).parse(req.body)
    const applied = await tx(c => applyLateFees(c, u.account_id, scopeIds(u), u.id, b.invoiceIds))
    res.json({ applied: applied.length, total: money(applied.reduce((a, x) => a + x.fee, 0)) })
  })

  // ---- water and electricity from meter readings ----
  app.post('/api/meter-readings', build, async (req, res) => {
    const u = me(res), b = z.object({ unitId: uuid, kind: z.enum(['water', 'electricity']), reading: z.number().min(0).max(1e9), readOn: dateStr, note: text(200).optional() }).parse(req.body)
    await unitOf(u, b.unitId)
    const prev = (await pool.query('SELECT reading FROM meter_readings WHERE unit_id=$1 AND kind=$2 ORDER BY read_on DESC, created_at DESC LIMIT 1', [b.unitId, b.kind])).rows[0]
    if (prev && b.reading < prev.reading) throw new HttpError(400, `The reading cannot be lower than the last one (${prev.reading})`)
    res.status(201).json((await pool.query('INSERT INTO meter_readings(account_id,unit_id,kind,reading,read_on,note,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, b.unitId, b.kind, b.reading, b.readOn, b.note ?? null, u.id])).rows[0])
  })
  app.get('/api/meter-readings', read, async (req, res) => {
    const u = me(res), q = z.object({ unitId: uuid }).parse(req.query); await unitOf(u, q.unitId)
    res.json((await pool.query('SELECT id,kind,reading,read_on,note,billed_invoice_id FROM meter_readings WHERE unit_id=$1 ORDER BY read_on DESC, created_at DESC LIMIT 100', [q.unitId])).rows)
  })
  app.post('/api/utilities/bill', money_, async (req, res) => {
    const u = me(res), b = z.object({ readingId: uuid }).parse(req.body)
    const r = (await pool.query('SELECT * FROM meter_readings WHERE id=$1 AND account_id=$2', [b.readingId, u.account_id])).rows[0]
    if (!r) throw new HttpError(404, 'Reading not found')
    const unit = await unitOf(u, r.unit_id)
    if (r.billed_invoice_id) throw new HttpError(409, 'This reading has already been billed')
    const prev = (await pool.query('SELECT reading FROM meter_readings WHERE unit_id=$1 AND kind=$2 AND (read_on, created_at) < ($3::date, $4::timestamptz) ORDER BY read_on DESC, created_at DESC LIMIT 1', [r.unit_id, r.kind, r.read_on, r.created_at])).rows[0]
    if (!prev) throw new HttpError(400, 'This is the first reading for the meter, so it is only a starting point. Bill from the next reading.')
    const rate = (await pool.query('SELECT rate,fixed_charge FROM utility_rates WHERE property_id=$1 AND kind=$2', [unit.property_id, r.kind])).rows[0]
    if (!rate) throw new HttpError(400, `Set the ${r.kind} rate for this property first`)
    const lease = (await pool.query(`SELECT id,tenant_id FROM leases WHERE unit_id=$1 AND status IN ('active','ended') AND start_date <= $2 ORDER BY start_date DESC LIMIT 1`, [r.unit_id, r.read_on])).rows[0]
    if (!lease) throw new HttpError(400, 'No tenant was in this unit on the reading date')
    const used = money(r.reading - prev.reading), amount = money(used * rate.rate + rate.fixed_charge)
    const set = (await pool.query('SELECT utility_due_days FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]?.utility_due_days ?? 14
    const inv = await tx(async c => {
      const i = await createInvoice(c, { accountId: u.account_id, tenantId: lease.tenant_id, kind: 'utility', leaseId: lease.id, unitId: r.unit_id, dueDate: new Date(Date.now() + set * 864e5).toISOString().slice(0, 10),
        lines: [{ kind: 'utility', description: `${r.kind === 'water' ? 'Water' : 'Electricity'}: ${used} units x ${rate.rate}${rate.fixed_charge ? ' + fixed ' + rate.fixed_charge : ''}`, amount }], createdBy: u.id })
      await c.query('UPDATE meter_readings SET billed_invoice_id=$2 WHERE id=$1', [r.id, i.id]); await audit(c, u, 'utility.bill', 'invoice', i.id, { used, amount }); return i
    })
    res.status(201).json({ ...inv, units: used, amount })
  })
}

/** A tenant's account: invoices (what they owe) and payments (what they paid) in date order, with a running balance. */
export async function statementFor(c: Q, tenantId: string, name: string, from?: string, to?: string) {
  const inv = (await c.query(`SELECT i.issue_date AS date,'invoice' AS type,'Invoice #'||i.number||' '||coalesce(to_char(i.period,'Mon YYYY'),i.kind) AS description,i.total AS debit,0::numeric AS credit,i.created_at FROM invoices i WHERE i.tenant_id=$1 AND i.status<>'void'`, [tenantId])).rows
  const pay = (await c.query(`SELECT p.received_on AS date,'payment' AS type,'Payment '||p.method||coalesce(' '||p.reference,'') AS description,0::numeric AS debit,p.amount AS credit,p.created_at FROM payments p WHERE p.tenant_id=$1 AND p.status<>'void'`, [tenantId])).rows
  const ref = (await c.query(`SELECT coalesce(paid_on,created_at::date) AS date,'refund' AS type,'Refund: '||reason AS description,amount AS debit,0::numeric AS credit,created_at FROM refunds WHERE tenant_id=$1 AND kind='overpayment' AND status IN ('approved','paid')`, [tenantId])).rows
  const all = [...inv, ...pay, ...ref].sort((a, b) => ymd(a.date).localeCompare(ymd(b.date)) || new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
  let run = 0; const rows: { date: string; type: string; description: string; debit: number; credit: number; balance: number }[] = []; let opening = 0
  for (const r of all) {
    run = money(run + r.debit - r.credit)
    const d = ymd(r.date)
    if (from && d < from) { opening = run; continue }
    if (to && d > to) continue
    rows.push({ date: d, type: r.type, description: r.description, debit: r.debit, credit: r.credit, balance: run })
  }
  return { tenant: name, opening, rows, balance: await tenantBalance(c, tenantId) }
}
