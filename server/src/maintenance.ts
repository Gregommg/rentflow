import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, scopeIds, unitOf, pushNotification, money, type U, type Notifier } from './core.js'
import { dateStr } from './time.js'
import { createInvoice, nextNo } from './ledger.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const PRI = z.enum(['low', 'medium', 'high', 'urgent'])
const OPEN = "('completed','closed','rejected','cancelled')"
const MOVES: Record<string, string[]> = { submitted: ['approved', 'rejected', 'cancelled'], approved: ['in_progress', 'rejected', 'cancelled'], assigned: ['in_progress', 'approved', 'cancelled'], in_progress: ['completed'], completed: ['closed', 'in_progress'] }

export const event = (c: Q, requestId: string, accountId: string, actorId: string | null, type: string, detail: object = {}) =>
  c.query('INSERT INTO maintenance_events(request_id,account_id,actor_id,type,detail) VALUES($1,$2,$3,$4,$5)', [requestId, accountId, actorId, type, JSON.stringify(detail)])

/** Marks requests whose response or resolution deadline has passed, remembering who held them, and tells managers. */
export async function slaSweep(accountId: string | null, notify?: Notifier) {
  await pool.query(`UPDATE maintenance_requests SET response_breached=true, response_breach_assignee_id=assignee_id WHERE status NOT IN ${OPEN} AND first_response_at IS NULL AND response_due < now() AND NOT response_breached AND ($1::uuid IS NULL OR account_id=$1)`, [accountId])
  const rows = (await pool.query(`UPDATE maintenance_requests SET breached=true, breached_assignee_id=assignee_id WHERE status NOT IN ${OPEN} AND resolve_due < now() AND NOT breached AND ($1::uuid IS NULL OR account_id=$1) RETURNING id,number,title,account_id,unit_id`, [accountId])).rows
  for (const r of rows) {
    const who = (await pool.query("SELECT id,email FROM users WHERE account_id=$1 AND role IN ('admin','manager') AND active", [r.account_id])).rows
    await pushNotification(pool, who.map(w => w.id), `Overdue: request #${r.number}`, `${r.title} passed its resolution deadline.`, '#/maintenance')
    notify?.send(who.map(w => w.email), `Maintenance request #${r.number} is overdue`, `"${r.title}" has passed its resolution deadline.`)
  }
  return rows.length
}
async function notifyStaff(accountId: string, propertyId: string, title: string, body: string, notify: Notifier) {
  const who = (await pool.query(`SELECT u.id,u.email FROM users u WHERE u.account_id=$1 AND u.active AND u.role IN ('admin','manager') AND NOT u.is_platform
    AND (NOT EXISTS (SELECT 1 FROM user_properties x WHERE x.user_id=u.id) OR EXISTS (SELECT 1 FROM user_properties x WHERE x.user_id=u.id AND x.property_id=$2))`, [accountId, propertyId])).rows
  await pushNotification(pool, who.map(w => w.id), title, body, '#/maintenance'); notify.send(who.map(w => w.email), title, body)
}
async function notifyTenant(tenantId: string | null, title: string, body: string, notify: Notifier) {
  if (!tenantId) return
  const t = (await pool.query('SELECT email,email_ok FROM tenants WHERE id=$1', [tenantId])).rows[0]
  const users = (await pool.query('SELECT id FROM users WHERE tenant_id=$1 AND active', [tenantId])).rows.map(x => x.id as string)
  if (users.length) await pushNotification(pool, users, title, body, '#/portal'); if (t?.email && t.email_ok) notify.send([t.email], title, body)
}

export function registerMaintenance(app: Express, notify: Notifier) {
  const staffR = need('admin', 'manager', 'agent', 'accountant'), staffW = need('admin', 'manager', 'agent'), mgr = need('admin', 'manager')
  const REQ_SQL = `SELECT r.*, un.code AS unit, un.property_id, p.name AS property, t.name AS tenant, a.name AS assignee FROM maintenance_requests r JOIN units un ON un.id=r.unit_id JOIN properties p ON p.id=un.property_id
    LEFT JOIN tenants t ON t.id=r.tenant_id LEFT JOIN users a ON a.id=r.assignee_id`
  const requestOf = async (u: U, id: string) => {
    const r = (await pool.query(`${REQ_SQL} WHERE r.id=$1 AND r.account_id=$2`, [id, u.account_id])).rows[0]
    if (!r) throw new HttpError(404, 'Request not found')
    if (u.role === 'tenant') { if (r.tenant_id !== u.tenant_id) throw new HttpError(404, 'Request not found') }
    else if (u.role === 'contractor') { if (!(await pool.query('SELECT 1 FROM work_orders WHERE request_id=$1 AND contractor_id=$2', [id, u.contractor_id])).rowCount) throw new HttpError(404, 'Request not found') }
    else { const s = scopeIds(u); if (s !== null && !s.includes(r.property_id)) throw new HttpError(404, 'Request not found') }
    return r
  }
  const touch = (c: Q, r: { id: string; first_response_at: Date | null; response_due: Date | null }) =>
    r.first_response_at ? Promise.resolve() : c.query('UPDATE maintenance_requests SET first_response_at=now(), response_breached=(response_breached OR (response_due IS NOT NULL AND now() > response_due)), response_breach_assignee_id=CASE WHEN response_due IS NOT NULL AND now() > response_due THEN coalesce(assignee_id,$2) ELSE response_breach_assignee_id END WHERE id=$1', [r.id, null])

  // ---- contractors ----
  app.get('/api/contractors', staffR, async (_q, res) => { res.json((await pool.query('SELECT id,name,phone,email,trade,notes,active,(SELECT count(*)::int FROM users WHERE contractor_id=c.id) AS logins FROM contractors c WHERE account_id=$1 ORDER BY name', [me(res).account_id])).rows) })
  app.post('/api/contractors', mgr, async (req, res) => {
    const u = me(res), b = z.object({ name: text(120).min(1), phone: text(40).optional(), email: z.string().trim().toLowerCase().email().optional().or(z.literal('').transform(() => undefined)), trade: text(60).optional(), notes: text(300).optional() }).parse(req.body)
    const r = (await pool.query('INSERT INTO contractors(account_id,name,phone,email,trade,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, b.name, b.phone ?? null, b.email ?? null, b.trade ?? null, b.notes ?? null])).rows[0]
    await audit(pool, u, 'contractor.create', 'contractor', r.id); res.status(201).json(r)
  })
  app.patch('/api/contractors/:id', mgr, async (req, res) => {
    const u = me(res), b = z.object({ name: text(120).min(1).optional(), phone: text(40).optional(), email: z.string().trim().toLowerCase().email().optional(), trade: text(60).optional(), active: z.boolean().optional() }).parse(req.body)
    const r = await pool.query('UPDATE contractors SET name=COALESCE($1,name),phone=COALESCE($2,phone),email=COALESCE($3,email),trade=COALESCE($4,trade),active=COALESCE($5,active) WHERE id=$6 AND account_id=$7 RETURNING id', [b.name ?? null, b.phone ?? null, b.email ?? null, b.trade ?? null, b.active ?? null, uuid.parse(req.params.id), u.account_id])
    if (!r.rowCount) throw new HttpError(404, 'Contractor not found'); res.json({ ok: true })
  })

  // ---- requests ----
  app.post('/api/maintenance', need('admin', 'manager', 'agent', 'tenant'), async (req, res) => {
    const u = me(res), b = z.object({ unitId: uuid.optional(), title: text(150).min(3), description: text(3000).min(3), category: text(40).default('General'), priority: PRI.default('medium'), location: text(120).optional() }).parse(req.body)
    let unitId = b.unitId, tenantId: string | null = null, propertyId: string
    if (u.role === 'tenant') {
      const l = (await pool.query("SELECT unit_id FROM leases WHERE tenant_id=$1 AND status='active' LIMIT 1", [u.tenant_id])).rows[0]
      if (!l) throw new HttpError(400, 'You do not have an active lease, so a request cannot be raised')
      unitId = l.unit_id; tenantId = u.tenant_id
    } else {
      if (!unitId) throw new HttpError(400, 'Choose the unit')
      tenantId = (await pool.query("SELECT tenant_id FROM leases WHERE unit_id=$1 AND status='active'", [unitId])).rows[0]?.tenant_id ?? null
    }
    const unit = await (u.role === 'tenant' ? pool.query('SELECT * FROM units WHERE id=$1', [unitId]).then(r => r.rows[0]) : unitOf(u, unitId!)); propertyId = unit.property_id
    const sla = (await pool.query('SELECT response_min,resolve_min FROM sla_policies WHERE account_id=$1 AND priority=$2', [u.account_id, b.priority])).rows[0]
    const id = await tx(async c => {
      const n = await nextNo(c, u.account_id, 'request_seq')
      const r = (await c.query(`INSERT INTO maintenance_requests(account_id,number,unit_id,tenant_id,title,description,category,priority,location,requested_by,response_due,resolve_due)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now()+make_interval(mins=>$11::int), now()+make_interval(mins=>$12::int)) RETURNING id,number`, [u.account_id, n, unit.id, tenantId, b.title, b.description, b.category, b.priority, b.location ?? null, u.id, sla?.response_min ?? 1440, sla?.resolve_min ?? 7200])).rows[0]
      await event(c, r.id, u.account_id, u.id, 'created', { by: u.name, priority: b.priority }); return r
    })
    await notifyStaff(u.account_id, propertyId, `New maintenance request #${id.number}`, `${unit.code}: ${b.title}`, notify)
    res.status(201).json(id)
  })
  app.get('/api/maintenance', need('admin', 'manager', 'agent', 'accountant', 'tenant', 'owner'), async (req, res) => {
    const u = me(res), q = z.object({ status: z.string().max(20).optional(), open: z.enum(['1']).optional(), priority: PRI.optional(), unitId: uuid.optional(), propertyId: uuid.optional(), mine: z.enum(['1']).optional(), limit: z.coerce.number().int().min(1).max(500).catch(200) }).parse(req.query)
    await slaSweep(u.account_id, notify)
    res.json((await pool.query(`${REQ_SQL} WHERE r.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::uuid IS NULL OR r.tenant_id=$3) AND ($4::text IS NULL OR r.status=$4) AND ($5::boolean IS NOT TRUE OR r.status NOT IN ${OPEN})
      AND ($6::text IS NULL OR r.priority=$6) AND ($7::uuid IS NULL OR r.unit_id=$7) AND ($8::uuid IS NULL OR un.property_id=$8) AND ($9::boolean IS NOT TRUE OR r.assignee_id=$10) ORDER BY (r.status IN ${OPEN}), r.created_at DESC LIMIT $11`,
      [u.account_id, u.role === 'tenant' ? null : scopeIds(u), u.role === 'tenant' ? u.tenant_id : null, q.status ?? null, q.open === '1', q.priority ?? null, q.unitId ?? null, q.propertyId ?? null, q.mine === '1', u.id, q.limit])).rows.map(r => ({ ...r, property_id: undefined })))
  })
  app.get('/api/maintenance/analytics', staffR, async (_q, res) => {
    const u = me(res); await slaSweep(u.account_id, notify)
    const s = scopeIds(u), base = `FROM maintenance_requests r JOIN units un ON un.id=r.unit_id WHERE r.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2))`
    const by = (await pool.query(`SELECT r.status, count(*)::int AS n ${base} GROUP BY r.status`, [u.account_id, s])).rows
    const cat = (await pool.query(`SELECT r.category, count(*)::int AS n ${base} GROUP BY r.category ORDER BY n DESC LIMIT 8`, [u.account_id, s])).rows
    const t = (await pool.query(`SELECT count(*) FILTER (WHERE r.resolved_at IS NOT NULL)::int AS resolved, count(*) FILTER (WHERE r.resolved_at IS NOT NULL AND NOT r.breached)::int AS on_time,
      avg(extract(epoch FROM (r.resolved_at - r.created_at))/3600) FILTER (WHERE r.resolved_at IS NOT NULL) AS avg_hours, count(*) FILTER (WHERE r.breached)::int AS breached, count(*) FILTER (WHERE r.response_breached)::int AS response_breached ${base}`, [u.account_id, s])).rows[0]
    const staff = (await pool.query(`SELECT a.name, count(*) FILTER (WHERE r.breached_assignee_id=a.id)::int AS missed_resolution, count(*) FILTER (WHERE r.response_breach_assignee_id=a.id)::int AS missed_response
      FROM users a JOIN maintenance_requests r ON (r.breached_assignee_id=a.id OR r.response_breach_assignee_id=a.id) JOIN units un ON un.id=r.unit_id WHERE a.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) GROUP BY a.id,a.name ORDER BY 2 DESC`, [u.account_id, s])).rows
    res.json({ by_status: by, by_category: cat, resolved: t.resolved, on_time: t.on_time, sla_attainment: t.resolved ? Math.round(t.on_time / t.resolved * 100) : null, avg_resolution_hours: t.avg_hours === null ? null : Math.round(Number(t.avg_hours) * 10) / 10, breached: t.breached, response_breached: t.response_breached, by_staff: staff })
  })
  app.get('/api/maintenance/:id', need('admin', 'manager', 'agent', 'accountant', 'tenant', 'owner', 'contractor'), async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)); delete r.property_id
    const events = (await pool.query(`SELECT e.id,e.type,e.detail,e.created_at,a.name AS actor FROM maintenance_events e LEFT JOIN users a ON a.id=e.actor_id WHERE e.request_id=$1 AND ($2::boolean OR NOT coalesce((e.detail->>'internal')::boolean,false)) ORDER BY e.id`, [r.id, !['tenant'].includes(u.role)])).rows
    const wos = u.role === 'tenant' ? [] : (await pool.query(`SELECT w.id,w.status,w.quote_amount,w.quote_note,w.approval_required,w.scheduled_on,w.final_cost,w.cost_bearer,w.completion_note,c.name AS contractor,c.trade FROM work_orders w JOIN contractors c ON c.id=w.contractor_id WHERE w.request_id=$1 AND ($2::uuid IS NULL OR w.contractor_id=$2) ORDER BY w.created_at`, [r.id, u.role === 'contractor' ? u.contractor_id : null])).rows
    res.json({ ...r, events, work_orders: wos })
  })
  app.post('/api/maintenance/:id/status', staffW, async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ status: z.enum(['approved', 'in_progress', 'completed', 'closed', 'rejected', 'cancelled']), reason: text(300).optional() }).parse(req.body)
    if (!(MOVES[r.status] ?? []).includes(b.status)) throw new HttpError(400, `A request that is ${r.status.replace('_', ' ')} cannot be moved to ${b.status.replace('_', ' ')}`)
    if (b.status === 'rejected' && !b.reason) throw new HttpError(400, 'Give the tenant a reason')
    await tx(async c => {
      await c.query(`UPDATE maintenance_requests SET status=$2, reject_reason=CASE WHEN $2='rejected' THEN $3 ELSE reject_reason END, resolved_at=CASE WHEN $2='completed' THEN now() WHEN $2='in_progress' THEN NULL ELSE resolved_at END,
        breached=CASE WHEN $2='completed' AND resolve_due IS NOT NULL AND now() > resolve_due THEN true ELSE breached END, breached_assignee_id=CASE WHEN $2='completed' AND resolve_due IS NOT NULL AND now() > resolve_due AND NOT breached THEN assignee_id ELSE breached_assignee_id END WHERE id=$1`, [r.id, b.status, b.reason ?? null])
      await touch(c, r); await event(c, r.id, u.account_id, u.id, 'status', { from: r.status, to: b.status, reason: b.reason ?? null }); await audit(c, u, 'maintenance.status', 'maintenance_request', r.id, { to: b.status })
    })
    await notifyTenant(r.tenant_id, `Request #${r.number}: ${b.status.replace('_', ' ')}`, `Your request "${r.title}" is now ${b.status.replace('_', ' ')}.${b.reason ? ' ' + b.reason : ''}`, notify)
    res.json({ ok: true })
  })
  app.post('/api/maintenance/:id/assign', staffW, async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ assigneeId: uuid.nullable() }).parse(req.body)
    if (b.assigneeId) {
      const a = (await pool.query(`SELECT id FROM users WHERE id=$1 AND account_id=$2 AND active AND role IN ('admin','manager','agent') AND (NOT EXISTS (SELECT 1 FROM user_properties x WHERE x.user_id=users.id) OR EXISTS (SELECT 1 FROM user_properties x WHERE x.user_id=users.id AND x.property_id=$3))`, [b.assigneeId, u.account_id, r.property_id])).rows[0]
      if (!a) throw new HttpError(400, 'That person cannot take this request')
    }
    await tx(async c => {
      await c.query("UPDATE maintenance_requests SET assignee_id=$2, status=CASE WHEN $2::uuid IS NOT NULL AND status IN ('submitted','approved') THEN 'assigned' WHEN $2::uuid IS NULL AND status='assigned' THEN 'approved' ELSE status END WHERE id=$1", [r.id, b.assigneeId])
      await touch(c, r); await event(c, r.id, u.account_id, u.id, 'assigned', { assignee: b.assigneeId }); await audit(c, u, 'maintenance.assign', 'maintenance_request', r.id, { to: b.assigneeId })
    })
    if (b.assigneeId && b.assigneeId !== u.id) await pushNotification(pool, [b.assigneeId], `Request #${r.number} assigned to you`, `${r.unit}: ${r.title}`, '#/maintenance')
    res.json({ ok: true })
  })
  app.patch('/api/maintenance/:id', staffW, async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ priority: PRI.optional(), category: text(40).optional() }).parse(req.body)
    if (b.priority && b.priority !== r.priority) {
      const sla = (await pool.query('SELECT response_min,resolve_min FROM sla_policies WHERE account_id=$1 AND priority=$2', [u.account_id, b.priority])).rows[0]
      await pool.query('UPDATE maintenance_requests SET priority=$2, response_due=created_at+make_interval(mins=>$3::int), resolve_due=created_at+make_interval(mins=>$4::int) WHERE id=$1', [r.id, b.priority, sla.response_min, sla.resolve_min])
      await event(pool, r.id, u.account_id, u.id, 'priority', { from: r.priority, to: b.priority })
    }
    if (b.category) await pool.query('UPDATE maintenance_requests SET category=$2 WHERE id=$1', [r.id, b.category])
    res.json({ ok: true })
  })
  app.post('/api/maintenance/:id/comments', need('admin', 'manager', 'agent', 'tenant'), async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ body: text(2000).min(1), internal: z.boolean().default(false) }).parse(req.body)
    const internal = u.role !== 'tenant' && b.internal
    await tx(async c => { if (u.role !== 'tenant' && !internal) await touch(c, r); await event(c, r.id, u.account_id, u.id, 'comment', { body: b.body, internal, role: u.role }) })
    if (u.role === 'tenant') await notifyStaff(u.account_id, r.property_id, `Request #${r.number}: new message`, b.body.slice(0, 200), notify)
    else if (!internal) await notifyTenant(r.tenant_id, `Request #${r.number}: update`, b.body, notify)
    res.status(201).json({ ok: true })
  })
  // The tenant confirms the work is done, or says it is not.
  app.post('/api/maintenance/:id/confirm', need('tenant'), async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ fixed: z.boolean(), note: text(500).optional() }).parse(req.body)
    if (r.status !== 'completed') throw new HttpError(400, 'This request is not waiting for your confirmation')
    await tx(async c => { await c.query("UPDATE maintenance_requests SET status=$2, resolved_at=CASE WHEN $2='in_progress' THEN NULL ELSE resolved_at END WHERE id=$1", [r.id, b.fixed ? 'closed' : 'in_progress']); await event(c, r.id, u.account_id, u.id, 'status', { from: 'completed', to: b.fixed ? 'closed' : 'in_progress', note: b.note ?? null }) })
    if (!b.fixed) await notifyStaff(u.account_id, r.property_id, `Request #${r.number} reopened`, b.note ?? 'The tenant says the problem is not fixed.', notify)
    res.json({ ok: true })
  })
  app.post('/api/maintenance/:id/cancel', need('tenant'), async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id))
    if (r.status !== 'submitted') throw new HttpError(400, 'Only a request nobody has started can be cancelled')
    await tx(async c => { await c.query("UPDATE maintenance_requests SET status='cancelled' WHERE id=$1", [r.id]); await event(c, r.id, u.account_id, u.id, 'status', { from: 'submitted', to: 'cancelled' }) }); res.json({ ok: true })
  })

  // ---- work orders (a contractor doing a job, with a quote and an approval) ----
  const woOf = async (u: U, id: string) => {
    const w = (await pool.query(`SELECT w.*, r.number AS req_number, r.title, r.tenant_id, r.unit_id, r.status AS req_status, un.property_id, un.code AS unit, c.name AS contractor FROM work_orders w JOIN maintenance_requests r ON r.id=w.request_id JOIN units un ON un.id=r.unit_id JOIN contractors c ON c.id=w.contractor_id WHERE w.id=$1 AND w.account_id=$2`, [id, u.account_id])).rows[0]
    if (!w) throw new HttpError(404, 'Work order not found')
    if (u.role === 'contractor') { if (w.contractor_id !== u.contractor_id) throw new HttpError(404, 'Work order not found') }
    else { const s = scopeIds(u); if (s !== null && !s.includes(w.property_id)) throw new HttpError(404, 'Work order not found') }
    return w
  }
  app.post('/api/maintenance/:id/work-orders', staffW, async (req, res) => {
    const u = me(res), r = await requestOf(u, uuid.parse(req.params.id)), b = z.object({ contractorId: uuid, scheduledOn: dateStr.optional(), note: text(300).optional() }).parse(req.body)
    if (['closed', 'rejected', 'cancelled'].includes(r.status)) throw new HttpError(400, 'This request is closed')
    if (!(await pool.query('SELECT 1 FROM contractors WHERE id=$1 AND account_id=$2 AND active', [b.contractorId, u.account_id])).rowCount) throw new HttpError(400, 'Unknown contractor')
    const id = await tx(async c => {
      const w = (await c.query('INSERT INTO work_orders(account_id,request_id,contractor_id,scheduled_on,quote_note,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [u.account_id, r.id, b.contractorId, b.scheduledOn ?? null, b.note ?? null, u.id])).rows[0]
      await c.query("UPDATE maintenance_requests SET status=CASE WHEN status IN ('submitted','approved') THEN 'assigned' ELSE status END WHERE id=$1", [r.id])
      await touch(c, r); await event(c, r.id, u.account_id, u.id, 'work_order', { contractor: b.contractorId, internal: true }); await audit(c, u, 'workorder.create', 'work_order', w.id); return w.id
    })
    const cu = (await pool.query('SELECT id FROM users WHERE contractor_id=$1 AND active', [b.contractorId])).rows.map(x => x.id as string)
    if (cu.length) await pushNotification(pool, cu, `New job: ${r.title}`, `${r.property}, unit ${r.unit}`, '#/portal')
    res.status(201).json({ id })
  })
  app.get('/api/work-orders', need('admin', 'manager', 'agent', 'accountant', 'owner', 'contractor'), async (req, res) => {
    const u = me(res), q = z.object({ status: z.string().max(20).optional(), needsApproval: z.enum(['1']).optional() }).parse(req.query)
    res.json((await pool.query(`SELECT w.id,w.status,w.quote_amount,w.quote_note,w.approval_required,w.scheduled_on,w.final_cost,w.cost_bearer,w.created_at,r.id AS request_id,r.number,r.title,r.description,un.code AS unit,p.name AS property,c.name AS contractor
      FROM work_orders w JOIN maintenance_requests r ON r.id=w.request_id JOIN units un ON un.id=r.unit_id JOIN properties p ON p.id=un.property_id JOIN contractors c ON c.id=w.contractor_id
      WHERE w.account_id=$1 AND ($2::uuid[] IS NULL OR un.property_id=ANY($2)) AND ($3::uuid IS NULL OR w.contractor_id=$3) AND ($4::text IS NULL OR w.status=$4) AND ($5::boolean IS NOT TRUE OR (w.status='quoted' AND w.approval_required)) ORDER BY w.created_at DESC LIMIT 300`,
      [u.account_id, u.role === 'contractor' ? null : scopeIds(u), u.role === 'contractor' ? u.contractor_id : null, q.status ?? null, q.needsApproval === '1'])).rows)
  })
  app.post('/api/work-orders/:id/quote', need('admin', 'manager', 'agent', 'contractor'), async (req, res) => {
    const u = me(res), w = await woOf(u, uuid.parse(req.params.id)), b = z.object({ amount: z.number().positive().max(1e9), note: text(500).optional() }).parse(req.body)
    if (!['assigned', 'quoted'].includes(w.status)) throw new HttpError(400, 'A quote can only be given before the work is approved')
    const th = (await pool.query('SELECT owner_approval_threshold FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]?.owner_approval_threshold ?? 0
    await tx(async c => {
      await c.query("UPDATE work_orders SET status='quoted', quote_amount=$2, quote_note=$3, approval_required=$4 WHERE id=$1", [w.id, b.amount, b.note ?? null, th > 0 && b.amount > th])
      await event(c, w.request_id, u.account_id, u.id, 'quote', { amount: b.amount, internal: true })
    })
    const who = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('admin','manager')", [u.account_id])).rows.map(x => x.id as string)
    await pushNotification(pool, who, `Quote for request #${w.req_number}`, `${w.contractor} quoted KSh ${b.amount.toLocaleString('en-KE')}`, '#/maintenance'); res.json({ ok: true, approval_required: th > 0 && b.amount > th })
  })
  const decide = (kind: 'approve' | 'reject') => async (req: any, res: any) => {
    const u = me(res), w = await woOf(u, uuid.parse(req.params.id)), b = z.object({ reason: text(300).optional() }).parse(req.body ?? {})
    if (w.status !== 'quoted') throw new HttpError(400, 'There is no quote waiting for a decision')
    if (u.role === 'owner' && !w.approval_required) throw new HttpError(403, 'Only managers decide on this quote')
    if (u.role === 'manager' && w.approval_required) throw new HttpError(403, 'This quote is above the limit and needs the property owner (or the administrator)')
    if (!['admin', 'manager', 'owner'].includes(u.role)) throw new HttpError(403, 'You do not have permission for this action')
    if (kind === 'reject' && !b.reason) throw new HttpError(400, 'Give the contractor a reason')
    await tx(async c => {
      await c.query(kind === 'approve' ? "UPDATE work_orders SET status='approved', approved_by=$2, approved_at=now() WHERE id=$1" : "UPDATE work_orders SET status='rejected', approved_by=$2, approved_at=now() WHERE id=$1", [w.id, u.id])
      await event(c, w.request_id, u.account_id, u.id, 'quote_' + kind, { reason: b.reason ?? null, internal: true }); await audit(c, u, 'workorder.' + kind, 'work_order', w.id, { amount: w.quote_amount, by: u.role })
    })
    const cu = (await pool.query('SELECT id FROM users WHERE contractor_id=$1 AND active', [w.contractor_id])).rows.map(x => x.id as string)
    if (cu.length) await pushNotification(pool, cu, `Quote ${kind === 'approve' ? 'approved' : 'rejected'}: ${w.title}`, b.reason ?? '', '#/portal'); res.json({ ok: true })
  }
  app.post('/api/work-orders/:id/approve', need('admin', 'manager', 'owner'), decide('approve'))
  app.post('/api/work-orders/:id/reject', need('admin', 'manager', 'owner'), decide('reject'))
  app.post('/api/work-orders/:id/start', need('admin', 'manager', 'agent', 'contractor'), async (req, res) => {
    const u = me(res), w = await woOf(u, uuid.parse(req.params.id))
    if (!['approved', 'assigned'].includes(w.status) || (w.status === 'assigned' && false)) throw new HttpError(400, 'The work can start once the quote is approved')
    await tx(async c => { await c.query("UPDATE work_orders SET status='in_progress' WHERE id=$1", [w.id]); await c.query("UPDATE maintenance_requests SET status='in_progress' WHERE id=$1 AND status IN ('assigned','approved')", [w.request_id]); await event(c, w.request_id, u.account_id, u.id, 'work_started', { internal: true }) })
    await notifyTenant(w.tenant_id, `Work started: ${w.title}`, `${w.contractor} has started work on your request.`, notify); res.json({ ok: true })
  })
  app.post('/api/work-orders/:id/complete', need('admin', 'manager', 'agent', 'contractor'), async (req, res) => {
    const u = me(res), w = await woOf(u, uuid.parse(req.params.id)), b = z.object({ finalCost: z.number().min(0).max(1e9), note: text(500).optional(), costBearer: z.enum(['landlord', 'tenant']).default('landlord') }).parse(req.body)
    if (!['in_progress', 'approved', 'assigned'].includes(w.status)) throw new HttpError(400, 'This job is not in progress')
    const bearer = u.role === 'contractor' ? 'landlord' : b.costBearer
    if (bearer === 'tenant' && !w.tenant_id) throw new HttpError(400, 'There is no tenant to charge')
    await tx(async c => {
      await c.query("UPDATE work_orders SET status='completed', final_cost=$2, completion_note=$3, cost_bearer=$4, completed_at=now() WHERE id=$1", [w.id, b.finalCost, b.note ?? null, bearer])
      if (b.finalCost > 0) {
        if (bearer === 'landlord') await c.query("INSERT INTO expenses(account_id,property_id,unit_id,category,amount,spent_on,vendor,note,work_order_id,created_by) VALUES($1,$2,$3,'Maintenance',$4,current_date,$5,$6,$7,$8)", [u.account_id, w.property_id, w.unit_id, b.finalCost, w.contractor, `Request #${w.req_number}: ${w.title}`, w.id, u.id])
        else await createInvoice(c, { accountId: u.account_id, tenantId: w.tenant_id, kind: 'other', unitId: w.unit_id, dueDate: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10), lines: [{ kind: 'other', description: `Repair charge: ${w.title}`, amount: money(b.finalCost) }], createdBy: u.id })
      }
      const left = (await c.query("SELECT count(*)::int AS n FROM work_orders WHERE request_id=$1 AND status NOT IN ('completed','rejected','cancelled')", [w.request_id])).rows[0].n
      if (left === 0) await c.query("UPDATE maintenance_requests SET status='completed', resolved_at=now(), breached=(breached OR (resolve_due IS NOT NULL AND now() > resolve_due)), breached_assignee_id=CASE WHEN NOT breached AND resolve_due IS NOT NULL AND now() > resolve_due THEN assignee_id ELSE breached_assignee_id END WHERE id=$1 AND status NOT IN ('closed','cancelled','rejected')", [w.request_id])
      await event(c, w.request_id, u.account_id, u.id, 'work_completed', { cost: b.finalCost, bearer, internal: true }); await audit(c, u, 'workorder.complete', 'work_order', w.id, { cost: b.finalCost, bearer })
    })
    await notifyTenant(w.tenant_id, `Work finished: ${w.title}`, 'Please confirm in your portal that the problem is fixed.', notify); res.json({ ok: true })
  })
}
