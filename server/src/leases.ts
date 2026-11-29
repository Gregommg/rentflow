import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, scopeIds, unitOf, type U } from './core.js'
import { dateStr } from './time.js'
import { createInvoice, nextEscalation, tenantBalance } from './ledger.js'
import { tenantOf } from './tenants.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const opt = (n: number) => text(n).optional().transform(v => (v ? v : null))
const ymd = (d: Date | string | null) => (d ? (typeof d === 'string' ? d : d.toISOString()).slice(0, 10) : null)
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10)
const today = () => new Date().toISOString().slice(0, 10)

/** This lease plus the leases it renewed, so a deposit paid at the start still counts after a renewal. */
export async function leaseChain(c: Q, leaseId: string) {
  const ids: string[] = []
  let cur: string | null = leaseId
  for (let i = 0; cur && i < 50; i++) { ids.push(cur); cur = (await c.query('SELECT renewal_of FROM leases WHERE id=$1', [cur])).rows[0]?.renewal_of ?? null }
  return ids
}
export async function depositHeld(c: Q, leaseId: string) {
  const ids = await leaseChain(c, leaseId)
  const r = (await c.query(`SELECT coalesce(sum(amount) FILTER (WHERE type='received'),0) AS received, coalesce(sum(amount) FILTER (WHERE type='deduction'),0) AS deducted, coalesce(sum(amount) FILTER (WHERE type='refund'),0) AS refunded
    FROM deposit_ledger WHERE lease_id=ANY($1::uuid[])`, [ids])).rows[0]
  return { received: r.received as number, deducted: r.deducted as number, refunded: r.refunded as number, held: Math.round((r.received - r.deducted - r.refunded) * 100) / 100 }
}
const leaseBody = z.object({ unitId: uuid, tenantId: uuid, startDate: dateStr, endDate: dateStr.nullable().optional(), rentAmount: z.number().min(0).max(1e9), depositAmount: z.number().min(0).max(1e9).default(0), dueDay: z.number().int().min(1).max(28).default(5),
  escalationType: z.enum(['none', 'percent', 'fixed']).default('none'), escalationValue: z.number().min(0).max(1e9).default(0), escalationMonths: z.number().int().min(1).max(120).default(12), noticeDays: z.number().int().min(0).max(365).default(30),
  lateFeeType: z.enum(['none', 'fixed', 'percent']).default('none'), lateFeeValue: z.number().min(0).max(1e9).default(0), graceDays: z.number().int().min(0).max(60).default(5), terms: opt(5000),
  charges: z.array(z.object({ kind: z.enum(['service', 'water', 'garbage', 'security', 'parking', 'other']).default('service'), description: text(120).min(1), amount: z.number().min(0).max(1e8) })).max(20).default([]), renewalOf: uuid.nullable().optional() })

export function registerLeases(app: Express) {
  const read = need('admin', 'manager', 'agent', 'accountant'), build = need('admin', 'manager', 'agent'), mgr = need('admin', 'manager')
  const leaseOf = async (u: U, id: string) => {
    const l = (await pool.query(`SELECT l.*, un.property_id, un.code AS unit_code FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.id=$1 AND l.account_id=$2`, [id, u.account_id])).rows[0]
    if (!l) throw new HttpError(404, 'Lease not found')
    const s = scopeIds(u); if (s !== null && !s.includes(l.property_id)) throw new HttpError(404, 'Lease not found')
    return l
  }
  const check = (b: z.infer<typeof leaseBody>) => {
    if (b.endDate && b.endDate <= b.startDate) throw new HttpError(400, 'The end date must be after the start date')
    if (b.lateFeeType === 'percent' && b.lateFeeValue > 100) throw new HttpError(400, 'A percentage late fee cannot be more than 100')
    if (b.escalationType === 'percent' && b.escalationValue > 100) throw new HttpError(400, 'A percentage increase cannot be more than 100')
  }
  app.post('/api/leases', build, async (req, res) => {
    const u = me(res), b = leaseBody.parse(req.body); check(b)
    const unit = await unitOf(u, b.unitId); await tenantOf(u, b.tenantId)
    if (!unit.active) throw new HttpError(400, 'This unit is not active')
    if (b.renewalOf && !(await pool.query('SELECT 1 FROM leases WHERE id=$1 AND account_id=$2 AND unit_id=$3', [b.renewalOf, u.account_id, b.unitId])).rowCount) throw new HttpError(400, 'The lease being renewed is not for this unit')
    const id = await tx(async c => {
      const l = (await c.query(`INSERT INTO leases(account_id,unit_id,tenant_id,start_date,end_date,rent_amount,deposit_amount,due_day,escalation_type,escalation_value,escalation_months,notice_days,late_fee_type,late_fee_value,grace_days,terms,renewal_of,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`, [u.account_id, b.unitId, b.tenantId, b.startDate, b.endDate ?? null, b.rentAmount, b.depositAmount, b.dueDay, b.escalationType, b.escalationValue, b.escalationMonths, b.noticeDays,
        b.lateFeeType, b.lateFeeValue, b.graceDays, b.terms, b.renewalOf ?? null, u.id])).rows[0]
      for (const ch of b.charges) await c.query('INSERT INTO lease_charges(lease_id,kind,description,amount) VALUES($1,$2,$3,$4)', [l.id, ch.kind, ch.description, ch.amount])
      await audit(c, u, 'lease.create', 'lease', l.id, { unit: unit.code }); return l.id
    })
    res.status(201).json({ id })
  })
  app.get('/api/leases', read, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['draft', 'pending_approval', 'active', 'ended', 'terminated']).optional(), unitId: uuid.optional(), tenantId: uuid.optional(), propertyId: uuid.optional(), expiringDays: z.coerce.number().int().min(1).max(730).optional() }).parse(req.query)
    res.json((await pool.query(`SELECT l.id,l.status,l.start_date,l.end_date,l.rent_amount,l.deposit_amount,l.due_day,l.renewal_of,t.id AS tenant_id,t.name AS tenant,un.id AS unit_id,un.code AS unit,p.id AS property_id,p.name AS property
      FROM leases l JOIN units un ON un.id=l.unit_id JOIN properties p ON p.id=un.property_id JOIN tenants t ON t.id=l.tenant_id
      WHERE l.account_id=$1 AND ($2::uuid[] IS NULL OR p.id=ANY($2)) AND ($3::text IS NULL OR l.status=$3) AND ($4::uuid IS NULL OR l.unit_id=$4) AND ($5::uuid IS NULL OR l.tenant_id=$5) AND ($6::uuid IS NULL OR p.id=$6)
      AND ($7::int IS NULL OR (l.status='active' AND l.end_date IS NOT NULL AND l.end_date <= current_date + $7::int)) ORDER BY l.start_date DESC LIMIT 500`,
      [u.account_id, scopeIds(u), q.status ?? null, q.unitId ?? null, q.tenantId ?? null, q.propertyId ?? null, q.expiringDays ?? null])).rows)
  })
  // Leases that need attention: ending soon, and rent increases coming up (with the date notice must go out by).
  app.get('/api/leases/alerts', read, async (_q, res) => {
    const u = me(res), t = today()
    const rows = (await pool.query(`SELECT l.*, un.code AS unit, p.name AS property, t.name AS tenant FROM leases l JOIN units un ON un.id=l.unit_id JOIN properties p ON p.id=un.property_id JOIN tenants t ON t.id=l.tenant_id
      WHERE l.account_id=$1 AND l.status='active' AND ($2::uuid[] IS NULL OR p.id=ANY($2))`, [u.account_id, scopeIds(u)])).rows
    const expiring = rows.filter(l => l.end_date && ymd(l.end_date)! <= addDays(t, 90)).map(l => ({ id: l.id, tenant: l.tenant, unit: l.unit, property: l.property, end_date: ymd(l.end_date), days_left: Math.round((Date.parse(ymd(l.end_date)!) - Date.parse(t)) / 864e5) })).sort((a, b) => a.days_left - b.days_left)
    const increases = rows.map(l => ({ l, n: nextEscalation(l, t) })).filter(x => x.n && x.n.date <= addDays(t, 120)).map(x => ({ id: x.l.id, tenant: x.l.tenant, unit: x.l.unit, property: x.l.property, current_rent: x.l.rent_amount, new_rent: x.n!.rent, effective: x.n!.date, notice_by: addDays(x.n!.date, -x.l.notice_days) })).sort((a, b) => a.effective.localeCompare(b.effective))
    res.json({ expiring, increases })
  })
  app.get('/api/leases/:id', read, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id)), t = today()
    const charges = (await pool.query('SELECT id,kind,description,amount,active FROM lease_charges WHERE lease_id=$1 ORDER BY description', [l.id])).rows
    const tenant = (await pool.query('SELECT id,name,phone,email FROM tenants WHERE id=$1', [l.tenant_id])).rows[0]
    const timeline: { date: string; what: string }[] = [{ date: ymd(l.start_date)!, what: 'Lease starts' }]
    let probe = ymd(l.start_date)!
    for (let i = 0; i < 6; i++) { const n = nextEscalation(l, probe); if (!n) break; timeline.push({ date: n.date, what: `Rent increases to ${n.rent.toLocaleString('en-KE')}` }); probe = n.date }
    if (l.end_date) { timeline.push({ date: addDays(ymd(l.end_date)!, -l.notice_days), what: `Last day to give ${l.notice_days}-day notice` }); timeline.push({ date: ymd(l.end_date)!, what: 'Lease ends' }) }
    timeline.sort((a, b) => a.date.localeCompare(b.date))
    res.json({ ...l, charges, tenant, deposit: await depositHeld(pool, l.id), next_increase: nextEscalation(l, t), timeline, balance: await tenantBalance(pool, l.tenant_id) })
  })
  app.patch('/api/leases/:id', build, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id))
    const b = leaseBody.omit({ unitId: true, tenantId: true, renewalOf: true }).partial().parse(req.body)
    const open = ['draft', 'pending_approval'].includes(l.status)
    if (!open && !(l.status === 'active' && (u.role === 'admin' || u.role === 'manager'))) throw new HttpError(400, 'This lease can no longer be edited')
    if (!open) for (const k of ['startDate', 'endDate', 'rentAmount', 'depositAmount', 'escalationType', 'escalationValue', 'escalationMonths']) if (k in b) throw new HttpError(400, 'Rent, dates and deposit of an active lease cannot be changed. Renew the lease instead.')
    await tx(async c => {
      await c.query(`UPDATE leases SET start_date=COALESCE($1,start_date),end_date=CASE WHEN $2 THEN $3::date ELSE end_date END,rent_amount=COALESCE($4,rent_amount),deposit_amount=COALESCE($5,deposit_amount),due_day=COALESCE($6,due_day),escalation_type=COALESCE($7,escalation_type),
        escalation_value=COALESCE($8,escalation_value),escalation_months=COALESCE($9,escalation_months),notice_days=COALESCE($10,notice_days),late_fee_type=COALESCE($11,late_fee_type),late_fee_value=COALESCE($12,late_fee_value),grace_days=COALESCE($13,grace_days),
        terms=COALESCE($14,terms),status=CASE WHEN status='pending_approval' THEN 'draft' ELSE status END WHERE id=$15`,
        [b.startDate ?? null, 'endDate' in b, b.endDate ?? null, b.rentAmount ?? null, b.depositAmount ?? null, b.dueDay ?? null, b.escalationType ?? null, b.escalationValue ?? null, b.escalationMonths ?? null, b.noticeDays ?? null, b.lateFeeType ?? null, b.lateFeeValue ?? null, b.graceDays ?? null, b.terms ?? null, l.id])
      if (b.charges) { await c.query('DELETE FROM lease_charges WHERE lease_id=$1', [l.id]); for (const ch of b.charges) await c.query('INSERT INTO lease_charges(lease_id,kind,description,amount) VALUES($1,$2,$3,$4)', [l.id, ch.kind, ch.description, ch.amount]) }
      await audit(c, u, 'lease.update', 'lease', l.id, { fields: Object.keys(b) })
    })
    res.json({ ok: true })
  })
  app.post('/api/leases/:id/submit', build, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id))
    if (l.status !== 'draft') throw new HttpError(400, 'Only a draft lease can be submitted for approval')
    await pool.query("UPDATE leases SET status='pending_approval' WHERE id=$1", [l.id]); await audit(pool, u, 'lease.submit', 'lease', l.id); res.json({ ok: true })
  })
  // Approving makes the lease live: the unit becomes occupied, the tenant becomes active and a deposit invoice is raised.
  app.post('/api/leases/:id/approve', mgr, async (req, res) => {
    const u = me(res), l0 = await leaseOf(u, uuid.parse(req.params.id))
    await tx(async c => {
      const l = (await c.query('SELECT * FROM leases WHERE id=$1 FOR UPDATE', [l0.id])).rows[0]
      if (!['pending_approval', 'draft'].includes(l.status)) throw new HttpError(400, 'This lease is not waiting for approval')
      if (l.status === 'draft' && u.role !== 'admin') throw new HttpError(400, 'Submit the lease for approval first')
      if (l.created_by === u.id && u.role !== 'admin') throw new HttpError(403, 'Another manager must approve a lease you created')
      let oldDeposit = 0
      if (l.renewal_of) {
        const old = (await c.query("SELECT * FROM leases WHERE id=$1 AND status='active' FOR UPDATE", [l.renewal_of])).rows[0]
        if (old) { oldDeposit = old.deposit_amount; await c.query("UPDATE leases SET status='ended', ended_on=$2, end_reason='Renewed' WHERE id=$1", [old.id, addDays(ymd(l.start_date)!, -1)]) }
      }
      if ((await c.query("SELECT 1 FROM leases WHERE unit_id=$1 AND status='active' AND id<>$2", [l.unit_id, l.id])).rowCount) throw new HttpError(409, 'This unit already has an active lease')
      await c.query("UPDATE leases SET status='active', approved_by=$2, approved_at=now() WHERE id=$1", [l.id, u.id])
      await c.query("UPDATE units SET status='occupied' WHERE id=$1", [l.unit_id]); await c.query("UPDATE tenants SET status='active' WHERE id=$1", [l.tenant_id])
      const diff = Math.max(0, l.deposit_amount - oldDeposit)
      if (diff > 0) {
        const due = ymd(l.start_date)! > today() ? ymd(l.start_date)! : today()
        await createInvoice(c, { accountId: u.account_id, tenantId: l.tenant_id, kind: 'deposit', leaseId: l.id, unitId: l.unit_id, dueDate: due, lines: [{ kind: 'deposit', description: l.renewal_of ? 'Additional security deposit' : 'Security deposit', amount: diff }], createdBy: u.id })
      }
      await audit(c, u, 'lease.approve', 'lease', l.id)
    })
    res.json({ ok: true })
  })
  app.post('/api/leases/:id/end', mgr, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id)), b = z.object({ endedOn: dateStr, reason: text(300).min(1), terminated: z.boolean().default(false) }).parse(req.body)
    if (l.status !== 'active') throw new HttpError(400, 'Only an active lease can be ended')
    await tx(async c => {
      await c.query('UPDATE leases SET status=$2, ended_on=$3, end_reason=$4 WHERE id=$1', [l.id, b.terminated ? 'terminated' : 'ended', b.endedOn, b.reason])
      await c.query("UPDATE units SET status='vacant' WHERE id=$1", [l.unit_id])
      await c.query("UPDATE tenants SET status='former' WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM leases WHERE tenant_id=$1 AND status='active')", [l.tenant_id])
      await audit(c, u, b.terminated ? 'lease.terminate' : 'lease.end', 'lease', l.id, { reason: b.reason })
    })
    res.json({ ok: true })
  })
  // A renewal is a new draft lease linked to the old one; approving it ends the old lease on the day before it starts.
  app.post('/api/leases/:id/renew', build, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id))
    const b = z.object({ startDate: dateStr.optional(), endDate: dateStr.nullable().optional(), rentAmount: z.number().min(0).max(1e9).optional(), depositAmount: z.number().min(0).max(1e9).optional() }).parse(req.body)
    if (l.status !== 'active') throw new HttpError(400, 'Only an active lease can be renewed')
    const start = b.startDate ?? (l.end_date ? addDays(ymd(l.end_date)!, 1) : null)
    if (!start) throw new HttpError(400, 'Choose the start date of the renewal')
    const id = await tx(async c => {
      const n = (await c.query(`INSERT INTO leases(account_id,unit_id,tenant_id,start_date,end_date,rent_amount,deposit_amount,due_day,escalation_type,escalation_value,escalation_months,notice_days,late_fee_type,late_fee_value,grace_days,terms,renewal_of,created_by)
        SELECT account_id,unit_id,tenant_id,$2,$3,$4,$5,due_day,escalation_type,escalation_value,escalation_months,notice_days,late_fee_type,late_fee_value,grace_days,terms,id,$6 FROM leases WHERE id=$1 RETURNING id`,
        [l.id, start, b.endDate ?? null, b.rentAmount ?? l.rent_amount, b.depositAmount ?? l.deposit_amount, u.id])).rows[0]
      await c.query('INSERT INTO lease_charges(lease_id,kind,description,amount) SELECT $2,kind,description,amount FROM lease_charges WHERE lease_id=$1 AND active', [l.id, n.id])
      await audit(c, u, 'lease.renew', 'lease', n.id, { from: l.id }); return n.id
    })
    res.status(201).json({ id })
  })
  app.get('/api/leases/:id/deposit', read, async (req, res) => {
    const u = me(res), l = await leaseOf(u, uuid.parse(req.params.id)), ids = await leaseChain(pool, l.id)
    res.json({ ...(await depositHeld(pool, l.id)), ledger: (await pool.query('SELECT id,type,amount,note,created_at FROM deposit_ledger WHERE lease_id=ANY($1::uuid[]) ORDER BY id', [ids])).rows })
  })
}
