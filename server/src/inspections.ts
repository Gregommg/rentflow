import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, money, scopeIds, unitOf, type U } from './core.js'
import { dateStr } from './time.js'
import { createInvoice, allocatePayment, tenantBalance } from './ledger.js'
import { depositHeld, leaseChain } from './leases.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const COND = z.enum(['good', 'fair', 'poor', 'damaged', 'missing'])
const RANK: Record<string, number> = { good: 0, fair: 1, poor: 2, damaged: 3, missing: 4 }
const item = z.object({ area: text(60).min(1), item: text(80).min(1), condition: COND.default('good'), note: text(300).optional(), repairCost: z.number().min(0).max(1e9).default(0) })

export function registerInspections(app: Express) {
  const read = need('admin', 'manager', 'agent', 'accountant'), build = need('admin', 'manager', 'agent'), mgr = need('admin', 'manager')
  const inspOf = async (u: U, id: string) => {
    const i = (await pool.query(`SELECT i.*, un.code AS unit, un.property_id, p.name AS property FROM inspections i JOIN units un ON un.id=i.unit_id JOIN properties p ON p.id=un.property_id WHERE i.id=$1 AND i.account_id=$2`, [id, u.account_id])).rows[0]
    const s = scopeIds(u)
    if (!i || (u.role === 'tenant' ? false : s !== null && !s.includes(i.property_id))) throw new HttpError(404, 'Inspection not found')
    return i
  }
  app.post('/api/inspections', build, async (req, res) => {
    const u = me(res), b = z.object({ unitId: uuid, leaseId: uuid.nullable().optional(), kind: z.enum(['move_in', 'move_out', 'routine']), inspectedOn: dateStr, keysCount: z.number().int().min(0).max(50).default(0), notes: text(1000).optional(), items: z.array(item).max(200).default([]) }).parse(req.body)
    await unitOf(u, b.unitId)
    const lease = b.leaseId ?? (await pool.query("SELECT id FROM leases WHERE unit_id=$1 AND status IN ('active','ended','terminated') ORDER BY start_date DESC LIMIT 1", [b.unitId])).rows[0]?.id ?? null
    if (lease && !(await pool.query('SELECT 1 FROM leases WHERE id=$1 AND unit_id=$2 AND account_id=$3', [lease, b.unitId, u.account_id])).rowCount) throw new HttpError(400, 'That lease is not for this unit')
    const id = await tx(async c => {
      const i = (await c.query('INSERT INTO inspections(account_id,unit_id,lease_id,kind,inspected_on,inspector_id,keys_count,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [u.account_id, b.unitId, lease, b.kind, b.inspectedOn, u.id, b.keysCount, b.notes ?? null])).rows[0]
      for (const x of b.items) await c.query('INSERT INTO inspection_items(inspection_id,area,item,condition,note,repair_cost) VALUES($1,$2,$3,$4,$5,$6)', [i.id, x.area, x.item, x.condition, x.note ?? null, x.repairCost])
      await audit(c, u, 'inspection.create', 'inspection', i.id, { kind: b.kind }); return i.id
    })
    res.status(201).json({ id })
  })
  app.get('/api/inspections', read, async (req, res) => {
    const u = me(res), q = z.object({ unitId: uuid.optional(), leaseId: uuid.optional() }).parse(req.query)
    res.json((await pool.query(`SELECT i.id,i.kind,i.status,i.inspected_on,i.keys_count,un.code AS unit,p.name AS property,(SELECT coalesce(sum(repair_cost),0) FROM inspection_items WHERE inspection_id=i.id) AS repair_total,(SELECT count(*)::int FROM inspection_items WHERE inspection_id=i.id) AS items
      FROM inspections i JOIN units un ON un.id=i.unit_id JOIN properties p ON p.id=un.property_id WHERE i.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::uuid IS NULL OR i.unit_id=$3) AND ($4::uuid IS NULL OR i.lease_id=$4) ORDER BY i.inspected_on DESC, i.created_at DESC LIMIT 200`,
      [u.account_id, scopeIds(u), q.unitId ?? null, q.leaseId ?? null])).rows)
  })
  app.get('/api/inspections/:id', need('admin', 'manager', 'agent', 'accountant', 'tenant'), async (req, res) => {
    const u = me(res), i = await inspOf(u, uuid.parse(req.params.id))
    if (u.role === 'tenant' && !(await pool.query('SELECT 1 FROM leases WHERE id=$1 AND tenant_id=$2', [i.lease_id, u.tenant_id])).rowCount) throw new HttpError(404, 'Inspection not found')
    res.json({ ...i, items: (await pool.query('SELECT id,area,item,condition,note,repair_cost FROM inspection_items WHERE inspection_id=$1 ORDER BY area,item', [i.id])).rows })
  })
  app.put('/api/inspections/:id/items', build, async (req, res) => {
    const u = me(res), i = await inspOf(u, uuid.parse(req.params.id)), items = z.array(item).max(200).parse(req.body?.items)
    if (i.status !== 'draft') throw new HttpError(400, 'A completed inspection cannot be changed')
    await tx(async c => { await c.query('DELETE FROM inspection_items WHERE inspection_id=$1', [i.id]); for (const x of items) await c.query('INSERT INTO inspection_items(inspection_id,area,item,condition,note,repair_cost) VALUES($1,$2,$3,$4,$5,$6)', [i.id, x.area, x.item, x.condition, x.note ?? null, x.repairCost]) })
    res.json({ ok: true })
  })
  app.post('/api/inspections/:id/complete', build, async (req, res) => {
    const u = me(res), i = await inspOf(u, uuid.parse(req.params.id))
    if (i.status !== 'draft') throw new HttpError(400, 'This inspection is already completed')
    if (!(await pool.query('SELECT 1 FROM inspection_items WHERE inspection_id=$1', [i.id])).rowCount) throw new HttpError(400, 'Add at least one item first')
    await pool.query("UPDATE inspections SET status='completed' WHERE id=$1", [i.id]); await audit(pool, u, 'inspection.complete', 'inspection', i.id); res.json({ ok: true })
  })
  // The tenant (or staff on their behalf, with the tenant's name) signs off the condition report.
  app.post('/api/inspections/:id/acknowledge', need('admin', 'manager', 'agent', 'tenant'), async (req, res) => {
    const u = me(res), i = await inspOf(u, uuid.parse(req.params.id)), b = z.object({ name: text(120).optional() }).parse(req.body ?? {})
    if (i.status !== 'completed') throw new HttpError(400, 'The inspection must be completed first')
    let name = b.name
    if (u.role === 'tenant') { if (!(await pool.query('SELECT 1 FROM leases WHERE id=$1 AND tenant_id=$2', [i.lease_id, u.tenant_id])).rowCount) throw new HttpError(404, 'Inspection not found'); name = u.name }
    if (!name) throw new HttpError(400, 'Enter the tenant\'s name')
    await pool.query("UPDATE inspections SET status='acknowledged', ack_name=$2, ack_at=now() WHERE id=$1", [i.id, name]); await audit(pool, u, 'inspection.ack', 'inspection', i.id, { name }); res.json({ ok: true })
  })
  // Move-out compared with move-in: anything that got worse, and the repair costs noted.
  app.get('/api/inspections/:id/compare', read, async (req, res) => {
    const u = me(res), o = await inspOf(u, uuid.parse(req.params.id))
    if (o.kind !== 'move_out') throw new HttpError(400, 'Compare is for a move-out inspection')
    const ids = o.lease_id ? await leaseChain(pool, o.lease_id) : []
    const base = (await pool.query("SELECT id,inspected_on,keys_count FROM inspections WHERE unit_id=$1 AND kind='move_in' AND status<>'draft' AND ($2::uuid[] IS NULL OR cardinality($2)=0 OR lease_id=ANY($2)) ORDER BY inspected_on DESC LIMIT 1", [o.unit_id, ids])).rows[0]
    const out = (await pool.query('SELECT area,item,condition,note,repair_cost FROM inspection_items WHERE inspection_id=$1 ORDER BY area,item', [o.id])).rows
    const inn = base ? (await pool.query('SELECT area,item,condition FROM inspection_items WHERE inspection_id=$1', [base.id])).rows : []
    const was = new Map(inn.map(x => [x.area + '|' + x.item, x.condition as string]))
    const rows = out.map(x => { const w = was.get(x.area + '|' + x.item) ?? null; return { ...x, was: w, worse: w !== null && RANK[x.condition] > RANK[w] } })
    res.json({ move_in: base ? { id: base.id, date: base.inspected_on, keys: base.keys_count } : null, keys_out: o.keys_count, rows, worse: rows.filter(r => r.worse).length, repair_total: money(out.reduce((a, x) => a + Number(x.repair_cost), 0)) })
  })

  // ---- move-out money: deposit against what the tenant owes, refund of the rest ----
  const leaseFor = async (u: U, id: string) => {
    const l = (await pool.query(`SELECT l.*, un.property_id, un.code AS unit, t.name AS tenant FROM leases l JOIN units un ON un.id=l.unit_id JOIN tenants t ON t.id=l.tenant_id WHERE l.id=$1 AND l.account_id=$2`, [id, u.account_id])).rows[0]
    const s = scopeIds(u); if (!l || (s !== null && !s.includes(l.property_id))) throw new HttpError(404, 'Lease not found'); return l
  }
  app.get('/api/leases/:id/settlement', read, async (req, res) => {
    const u = me(res), l = await leaseFor(u, uuid.parse(req.params.id))
    const dep = await depositHeld(pool, l.id), bal = await tenantBalance(pool, l.tenant_id)
    const moveOut = (await pool.query("SELECT id,repair_cost_total FROM (SELECT i.id,(SELECT coalesce(sum(repair_cost),0) FROM inspection_items WHERE inspection_id=i.id) AS repair_cost_total FROM inspections i WHERE i.lease_id=$1 AND i.kind='move_out' AND i.status<>'draft' ORDER BY i.inspected_on DESC LIMIT 1) x", [l.id])).rows[0]
    const suggestedDamage = moveOut ? Number(moveOut.repair_cost_total) : 0
    res.json({ tenant: l.tenant, unit: l.unit, status: l.status, settled_at: l.settled_at, deposit: dep, owed: bal.due, credit: bal.credit, suggested_damage: suggestedDamage,
      suggested_refund: Math.max(0, money(dep.held - bal.due - suggestedDamage)), shortfall: Math.max(0, money(bal.due + suggestedDamage - dep.held)) })
  })
  app.post('/api/leases/:id/settlement', mgr, async (req, res) => {
    const u = me(res), l = await leaseFor(u, uuid.parse(req.params.id))
    const b = z.object({ applyArrears: z.boolean().default(true), deductions: z.array(z.object({ description: text(160).min(1), amount: z.number().positive().max(1e9) })).max(20).default([]), refundMethod: z.enum(['mpesa', 'bank', 'cash', 'cheque', 'other']).default('bank'), note: text(300).optional() }).parse(req.body)
    if (!['ended', 'terminated'].includes(l.status)) throw new HttpError(400, 'End the lease before settling the deposit')
    if (l.settled_at) throw new HttpError(409, 'This lease has already been settled')
    const out = await tx(async c => {
      const dep = await depositHeld(c, l.id)
      const owed = b.applyArrears ? (await tenantBalance(c, l.tenant_id)).due : 0
      const extra = money(b.deductions.reduce((a, d) => a + d.amount, 0))
      if (money(owed + extra) > dep.held + 0.004) throw new HttpError(400, `The deductions (KSh ${money(owed + extra).toLocaleString('en-KE')}) are more than the deposit held (KSh ${dep.held.toLocaleString('en-KE')}). Settle the shortfall with the tenant first.`)
      for (const d of b.deductions) await createInvoice(c, { accountId: u.account_id, tenantId: l.tenant_id, kind: 'other', leaseId: l.id, unitId: l.unit_id, dueDate: new Date().toISOString().slice(0, 10), lines: [{ kind: 'other', description: d.description, amount: d.amount }], createdBy: u.id })
      const use = money((b.applyArrears ? (await tenantBalance(c, l.tenant_id)).due : extra))
      if (use > 0) {
        const p = (await c.query("INSERT INTO payments(account_id,tenant_id,unit_id,amount,method,reference,source,status,note,recorded_by) VALUES($1,$2,$3,$4,'deposit',$5,'system','unallocated',$6,$7) RETURNING id", [u.account_id, l.tenant_id, l.unit_id, use, 'DEP-' + l.id.slice(0, 8), 'Security deposit applied at move-out', u.id])).rows[0]
        await allocatePayment(c, p.id, null, u.id)
        await c.query("INSERT INTO deposit_ledger(lease_id,type,amount,note,created_by) VALUES($1,'deduction',$2,$3,$4)", [l.id, use, 'Applied to amounts owed', u.id])
      }
      const refund = money(dep.held - use)
      let refundId: string | null = null
      if (refund > 0.004) {
        refundId = (await c.query("INSERT INTO refunds(account_id,tenant_id,lease_id,kind,amount,method,reason,requested_by) VALUES($1,$2,$3,'deposit',$4,$5,$6,$7) RETURNING id", [u.account_id, l.tenant_id, l.id, refund, b.refundMethod, 'Deposit refund' + (b.note ? ': ' + b.note : ''), u.id])).rows[0].id
        await c.query("INSERT INTO deposit_ledger(lease_id,type,amount,note,ref_id,created_by) VALUES($1,'refund',$2,'Refund due to tenant',$3,$4)", [l.id, refund, refundId, u.id])
      }
      await c.query('UPDATE leases SET settled_at=now() WHERE id=$1', [l.id]); await audit(c, u, 'lease.settle', 'lease', l.id, { applied: use, refund })
      return { applied: use, refund, refundId }
    })
    res.status(201).json(out)
  })
}
