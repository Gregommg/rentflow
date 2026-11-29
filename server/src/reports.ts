import type { Express, Response } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, money, scopeIds, type U } from './core.js'
import { dateStr } from './time.js'
import { rentForPeriod } from './ledger.js'
import { arrearsRows } from './arrears.js'
import { depositHeld } from './leases.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
type Scope = { account_id: string; property_ids: string[] | null }

export async function dashboard(u: Scope) {
  const a = u.account_id, s = u.property_ids
  const q = async (sql: string) => (await pool.query(sql, [a, s])).rows
  const units = (await q(`SELECT count(*) FILTER (WHERE active)::int AS units, count(*) FILTER (WHERE active AND status='occupied')::int AS occupied, count(*) FILTER (WHERE active AND status='vacant')::int AS vacant, count(*) FILTER (WHERE active AND status='maintenance')::int AS in_maintenance,
    coalesce(sum(base_rent) FILTER (WHERE active AND status='vacant'),0) AS vacancy_loss FROM units WHERE account_id=$1 AND ($2::uuid[] IS NULL OR property_id=ANY($2))`))[0]
  const month = (await q(`SELECT (SELECT coalesce(sum(i.total),0) FROM invoices i JOIN units un ON un.id=i.unit_id WHERE i.account_id=$1 AND i.status<>'void' AND i.kind<>'deposit' AND date_trunc('month',i.due_date)=date_trunc('month',current_date) AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))) AS billed,
    (SELECT coalesce(sum(al.amount),0) FROM payment_allocations al JOIN payments p ON p.id=al.payment_id JOIN invoices i ON i.id=al.invoice_id JOIN units un ON un.id=i.unit_id WHERE p.account_id=$1 AND p.status<>'void' AND i.kind<>'deposit' AND date_trunc('month',p.received_on)=date_trunc('month',current_date) AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))) AS collected`))[0]
  const arrears = (await q(`SELECT coalesce(sum(i.total-i.paid),0) AS total, count(*)::int AS invoices, count(DISTINCT i.tenant_id)::int AS tenants FROM invoices i JOIN units un ON un.id=i.unit_id WHERE i.account_id=$1 AND i.status='open' AND i.due_date < current_date AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))`))[0]
  const maint = (await q(`SELECT count(*) FILTER (WHERE r.status NOT IN ('completed','closed','rejected','cancelled'))::int AS open, count(*) FILTER (WHERE r.status NOT IN ('completed','closed','rejected','cancelled') AND r.resolve_due < now())::int AS overdue FROM maintenance_requests r JOIN units un ON un.id=r.unit_id WHERE r.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))`))[0]
  const expiring = (await q(`SELECT count(*)::int AS n FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.account_id=$1 AND l.status='active' AND l.end_date IS NOT NULL AND l.end_date <= current_date + 60 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))`))[0].n
  const trend = (await q(`SELECT to_char(m,'YYYY-MM') AS month,
    (SELECT coalesce(sum(i.total),0) FROM invoices i JOIN units un ON un.id=i.unit_id WHERE i.account_id=$1 AND i.status<>'void' AND i.kind<>'deposit' AND date_trunc('month',i.due_date)=m AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))) AS billed,
    (SELECT coalesce(sum(al.amount),0) FROM payment_allocations al JOIN payments p ON p.id=al.payment_id JOIN invoices i ON i.id=al.invoice_id JOIN units un ON un.id=i.unit_id WHERE p.account_id=$1 AND p.status<>'void' AND i.kind<>'deposit' AND date_trunc('month',p.received_on)=m AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))) AS collected
    FROM generate_series(date_trunc('month',current_date)-interval '5 months', date_trunc('month',current_date), interval '1 month') m ORDER BY m`)).map(r => ({ month: r.month, billed: Number(r.billed), collected: Number(r.collected) }))
  const byProperty = (await q(`SELECT p.id,p.name,count(un.*) FILTER (WHERE un.active)::int AS units, count(un.*) FILTER (WHERE un.active AND un.status='occupied')::int AS occupied,
    coalesce((SELECT sum(i.total-i.paid) FROM invoices i JOIN units x ON x.id=i.unit_id WHERE x.property_id=p.id AND i.status='open' AND i.due_date < current_date),0) AS arrears
    FROM properties p LEFT JOIN units un ON un.property_id=p.id WHERE p.account_id=$1 AND p.active AND ($2::uuid[] IS NULL OR p.id=ANY($2)) GROUP BY p.id,p.name ORDER BY p.name`)).map(r => ({ ...r, arrears: Number(r.arrears) }))
  const billed = Number(month.billed), collected = Number(month.collected)
  return { units: units.units, occupied: units.occupied, vacant: units.vacant, in_maintenance: units.in_maintenance, occupancy_pct: units.units ? Math.round(units.occupied / units.units * 1000) / 10 : 0, vacancy_loss_monthly: Number(units.vacancy_loss),
    month: { billed, collected, rate: billed > 0 ? Math.round(collected / billed * 1000) / 10 : null }, arrears: { total: Number(arrears.total), invoices: arrears.invoices, tenants: arrears.tenants }, maintenance: maint, expiring_leases: expiring, trend, by_property: byProperty }
}

/** What an owner earned from their share of each property: rent collected, less their share of expenses and the management fee. */
export async function ownerStatement(accountId: string, ownerId: string, from: string, to: string, scope: string[] | null) {
  const owner = (await pool.query('SELECT id,name,mgmt_fee_pct FROM owners WHERE id=$1 AND account_id=$2', [ownerId, accountId])).rows[0]
  if (!owner) throw new HttpError(404, 'Owner not found')
  const props = (await pool.query(`SELECT p.id,p.name,p.value,p.mgmt_fee_pct,po.share_pct FROM property_owners po JOIN properties p ON p.id=po.property_id WHERE po.owner_id=$1 AND p.account_id=$2 AND ($3::uuid[] IS NULL OR p.id=ANY($3)) ORDER BY p.name`, [ownerId, accountId, scope])).rows
  const rows = []
  for (const p of props) {
    const c = Number((await pool.query(`SELECT coalesce(sum(al.amount),0) AS s FROM payment_allocations al JOIN payments pay ON pay.id=al.payment_id JOIN invoices i ON i.id=al.invoice_id JOIN units un ON un.id=i.unit_id
      WHERE un.property_id=$1 AND pay.status<>'void' AND i.kind<>'deposit' AND pay.received_on BETWEEN $2 AND $3`, [p.id, from, to])).rows[0].s)
    const e = Number((await pool.query('SELECT coalesce(sum(amount),0) AS s FROM expenses WHERE property_id=$1 AND spent_on BETWEEN $2 AND $3', [p.id, from, to])).rows[0].s)
    const sh = Number(p.share_pct) / 100, feePct = Number(p.mgmt_fee_pct ?? owner.mgmt_fee_pct)
    const oc = money(c * sh), oe = money(e * sh), fee = money(oc * feePct / 100)
    const yearly = Number((await pool.query(`SELECT coalesce(sum(al.amount),0) AS s FROM payment_allocations al JOIN payments pay ON pay.id=al.payment_id JOIN invoices i ON i.id=al.invoice_id JOIN units un ON un.id=i.unit_id WHERE un.property_id=$1 AND pay.status<>'void' AND i.kind<>'deposit' AND pay.received_on > current_date - 365`, [p.id])).rows[0].s)
    const yearlyExp = Number((await pool.query('SELECT coalesce(sum(amount),0) AS s FROM expenses WHERE property_id=$1 AND spent_on > current_date - 365', [p.id])).rows[0].s)
    rows.push({ property_id: p.id, property: p.name, share_pct: Number(p.share_pct), collected: c, owner_collected: oc, owner_expenses: oe, fee_pct: feePct, fee, net: money(oc - oe - fee), annual_yield_pct: p.value ? Math.round((yearly - yearlyExp) / Number(p.value) * 1000) / 10 : null })
  }
  const totals = rows.reduce((a, r) => ({ collected: a.collected + r.owner_collected, expenses: a.expenses + r.owner_expenses, fee: a.fee + r.fee, net: a.net + r.net }), { collected: 0, expenses: 0, fee: 0, net: 0 })
  const paid = Number((await pool.query('SELECT coalesce(sum(amount),0) AS s FROM owner_payouts WHERE owner_id=$1 AND paid_on BETWEEN $2 AND $3', [ownerId, from, to])).rows[0].s)
  const payouts = (await pool.query('SELECT id,amount,method,reference,paid_on,period_from,period_to,note FROM owner_payouts WHERE owner_id=$1 ORDER BY paid_on DESC LIMIT 50', [ownerId])).rows
  return { owner: owner.name, from, to, rows, totals: { collected: money(totals.collected), expenses: money(totals.expenses), fee: money(totals.fee), net: money(totals.net) }, paid_in_period: paid, payouts }
}
async function rentRoll(u: Scope) {
  const now = new Date().toISOString().slice(0, 7)
  const rows = (await pool.query(`SELECT un.id AS unit_id,un.code,un.status,un.base_rent,p.name AS property,t.name AS tenant,l.id AS lease_id,l.start_date,l.end_date,l.rent_amount,l.escalation_type,l.escalation_value,l.escalation_months,
      coalesce((SELECT sum(i.total-i.paid) FROM invoices i WHERE i.tenant_id=t.id AND i.status='open'),0) AS balance FROM units un JOIN properties p ON p.id=un.property_id LEFT JOIN leases l ON l.unit_id=un.id AND l.status='active' LEFT JOIN tenants t ON t.id=l.tenant_id
      WHERE un.account_id=$1 AND un.active AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) ORDER BY p.name,un.code`, [u.account_id, u.property_ids])).rows
  const out = []
  for (const r of rows) out.push({ property: r.property, unit: r.code, status: r.status, tenant: r.tenant, rent: r.lease_id ? rentForPeriod(r, now) : Number(r.base_rent), lease_end: r.end_date ? String(r.end_date instanceof Date ? r.end_date.toISOString() : r.end_date).slice(0, 10) : null, balance: Number(r.balance), deposit_held: r.lease_id ? (await depositHeld(pool, r.lease_id)).held : 0 })
  return out
}
const csvCell = (v: unknown) => { let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
export const toCsv = (rows: Record<string, unknown>[]) => rows.length ? [Object.keys(rows[0]).join(','), ...rows.map(r => Object.values(r).map(csvCell).join(','))].join('\n') : 'No data'

export function registerReports(app: Express) {
  const read = need('admin', 'manager', 'agent', 'accountant'), money_ = need('admin', 'manager', 'accountant')
  app.get('/api/dashboard', need('admin', 'manager', 'agent', 'accountant', 'owner'), async (_q, res) => { res.json(await dashboard(me(res))) })
  app.get('/api/reports/rent-roll', read, async (_q, res) => { res.json(await rentRoll(me(res))) })
  app.get('/api/reports/owner-statement', need('admin', 'manager', 'accountant', 'owner'), async (req, res) => {
    const u = me(res), q = z.object({ ownerId: uuid.optional(), from: dateStr.optional(), to: dateStr.optional() }).parse(req.query)
    const ownerId = u.role === 'owner' ? u.owner_id! : q.ownerId
    if (!ownerId) throw new HttpError(400, 'Choose the owner')
    const to = q.to ?? new Date().toISOString().slice(0, 10), from = q.from ?? to.slice(0, 8) + '01'
    if (from > to) throw new HttpError(400, 'The start date is after the end date')
    res.json(await ownerStatement(u.account_id, ownerId, from, to, u.role === 'owner' ? null : scopeIds(u)))
  })
  app.post('/api/owner-payouts', money_, async (req, res) => {
    const u = me(res), b = z.object({ ownerId: uuid, periodFrom: dateStr, periodTo: dateStr, amount: z.number().positive().max(1e10), method: z.enum(['bank', 'mpesa', 'cash', 'cheque', 'other']), reference: text(60).optional(), paidOn: dateStr, note: text(300).optional() }).parse(req.body)
    if (scopeIds(u) !== null) throw new HttpError(403, 'Only staff with access to every property can record owner payouts')
    if (!(await pool.query('SELECT 1 FROM owners WHERE id=$1 AND account_id=$2', [b.ownerId, u.account_id])).rowCount) throw new HttpError(404, 'Owner not found')
    const r = (await pool.query('INSERT INTO owner_payouts(account_id,owner_id,period_from,period_to,amount,method,reference,paid_on,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id', [u.account_id, b.ownerId, b.periodFrom, b.periodTo, b.amount, b.method, b.reference ?? null, b.paidOn, b.note ?? null, u.id])).rows[0]
    await audit(pool, u, 'payout.record', 'owner', b.ownerId, { amount: b.amount }); res.status(201).json(r)
  })
  // ---- expenses (maintenance costs flow in automatically; other costs are entered here) ----
  app.post('/api/expenses', money_, async (req, res) => {
    const u = me(res), b = z.object({ propertyId: uuid, unitId: uuid.nullable().optional(), category: text(60).min(1), amount: z.number().positive().max(1e10), spentOn: dateStr, vendor: text(120).optional(), note: text(300).optional() }).parse(req.body)
    const s = scopeIds(u); if (s !== null && !s.includes(b.propertyId)) throw new HttpError(403, 'You do not have access to this property')
    if (!(await pool.query('SELECT 1 FROM properties WHERE id=$1 AND account_id=$2', [b.propertyId, u.account_id])).rowCount) throw new HttpError(404, 'Property not found')
    if (b.unitId && !(await pool.query('SELECT 1 FROM units WHERE id=$1 AND property_id=$2', [b.unitId, b.propertyId])).rowCount) throw new HttpError(400, 'That unit is not in this property')
    const r = (await pool.query('INSERT INTO expenses(account_id,property_id,unit_id,category,amount,spent_on,vendor,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', [u.account_id, b.propertyId, b.unitId ?? null, b.category, b.amount, b.spentOn, b.vendor ?? null, b.note ?? null, u.id])).rows[0]
    await audit(pool, u, 'expense.create', 'expense', r.id, { amount: b.amount }); res.status(201).json(r)
  })
  app.get('/api/expenses', read, async (req, res) => {
    const u = me(res), q = z.object({ propertyId: uuid.optional(), from: dateStr.optional(), to: dateStr.optional() }).parse(req.query)
    res.json((await pool.query(`SELECT e.id,e.category,e.amount,e.spent_on,e.vendor,e.note,p.name AS property,un.code AS unit,e.work_order_id FROM expenses e JOIN properties p ON p.id=e.property_id LEFT JOIN units un ON un.id=e.unit_id
      WHERE e.account_id=$1 AND ($2::uuid[] IS NULL OR e.property_id=ANY($2)) AND ($3::uuid IS NULL OR e.property_id=$3) AND ($4::date IS NULL OR e.spent_on >= $4) AND ($5::date IS NULL OR e.spent_on <= $5) ORDER BY e.spent_on DESC LIMIT 500`, [u.account_id, scopeIds(u), q.propertyId ?? null, q.from ?? null, q.to ?? null])).rows)
  })
  app.delete('/api/expenses/:id', need('admin'), async (req, res) => {
    const u = me(res), r = await pool.query('DELETE FROM expenses WHERE id=$1 AND account_id=$2 AND work_order_id IS NULL RETURNING id', [uuid.parse(req.params.id), u.account_id])
    if (!r.rowCount) throw new HttpError(404, 'Expense not found (costs from completed work orders cannot be deleted)'); await audit(pool, u, 'expense.delete', 'expense', String(req.params.id)); res.json({ ok: true })
  })
  // ---- CSV exports (cells starting with = + - @ are neutralised so a spreadsheet cannot run them) ----
  const send = (res: Response, name: string, rows: Record<string, unknown>[]) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); res.send('\ufeff' + toCsv(rows)) }
  app.get('/api/export/:kind', money_, async (req, res) => {
    const u = me(res), kind = String(req.params.kind), s = scopeIds(u)
    const q = z.object({ from: dateStr.optional(), to: dateStr.optional(), ownerId: uuid.optional() }).parse(req.query)
    let rows: Record<string, unknown>[]
    if (kind === 'rent-roll') rows = (await rentRoll(u)) as any
    else if (kind === 'arrears') rows = (await arrearsRows(u)).rows.map(r => ({ tenant: r.tenant, units: r.units, properties: r.properties, '1-30': r.d1_30, '31-60': r.d31_60, '61-90': r.d61_90, '90+': r.d90_plus, total: r.total, oldest_days: r.oldest_days }))
    else if (kind === 'invoices') rows = (await pool.query(`SELECT i.number,i.kind,to_char(i.period,'YYYY-MM') AS period,i.issue_date,i.due_date,i.status,t.name AS tenant,un.code AS unit,i.total,i.paid,i.total-i.paid AS balance FROM invoices i JOIN tenants t ON t.id=i.tenant_id LEFT JOIN units un ON un.id=i.unit_id
      WHERE i.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::date IS NULL OR i.issue_date >= $3) AND ($4::date IS NULL OR i.issue_date <= $4) ORDER BY i.number`, [u.account_id, s, q.from ?? null, q.to ?? null])).rows
    else if (kind === 'payments') rows = (await pool.query(`SELECT rc.number AS receipt,p.received_on,p.method,p.reference,p.amount,p.status,t.name AS tenant,un.code AS unit FROM payments p LEFT JOIN receipts rc ON rc.payment_id=p.id LEFT JOIN tenants t ON t.id=p.tenant_id LEFT JOIN units un ON un.id=p.unit_id
      WHERE p.account_id=$1 AND ($2::uuid[] IS NULL OR (un.property_id=ANY($2))) AND ($3::date IS NULL OR p.received_on >= $3) AND ($4::date IS NULL OR p.received_on <= $4) ORDER BY p.received_on,p.created_at`, [u.account_id, s, q.from ?? null, q.to ?? null])).rows
    else if (kind === 'expenses') rows = (await pool.query(`SELECT e.spent_on,p.name AS property,un.code AS unit,e.category,e.vendor,e.amount,e.note FROM expenses e JOIN properties p ON p.id=e.property_id LEFT JOIN units un ON un.id=e.unit_id WHERE e.account_id=$1 AND ($2::uuid[] IS NULL OR e.property_id=ANY($2)) ORDER BY e.spent_on`, [u.account_id, s])).rows
    else if (kind === 'owner-statement') { if (!q.ownerId) throw new HttpError(400, 'Choose the owner'); const to = q.to ?? new Date().toISOString().slice(0, 10); rows = (await ownerStatement(u.account_id, q.ownerId, q.from ?? to.slice(0, 8) + '01', to, s)).rows as any }
    else throw new HttpError(404, 'Unknown export')
    await audit(pool, u, 'export', 'report', kind); send(res, `rentflow-${kind}-${new Date().toISOString().slice(0, 10)}`, rows)
  })
}
