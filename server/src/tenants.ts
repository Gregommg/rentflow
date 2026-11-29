import type { Express } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, scopeIds, type U } from './core.js'
import { encrypt, decrypt } from './secrets.js'
import { tenantBalance } from './ledger.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const opt = (n: number) => text(n).optional().transform(v => (v ? v : null))
const esc = (q: string) => '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%'
/** SQL that limits tenants to those a restricted staff member may see: people with no lease yet, or a lease in one of their properties. */
export const TENANT_VISIBLE = (p: number) => `($${p}::uuid[] IS NULL OR NOT EXISTS (SELECT 1 FROM leases l0 WHERE l0.tenant_id=t.id) OR EXISTS (SELECT 1 FROM leases l1 JOIN units u1 ON u1.id=l1.unit_id WHERE l1.tenant_id=t.id AND u1.property_id=ANY($${p})))`
export async function tenantOf(u: U, id: string) {
  const t = (await pool.query(`SELECT t.* FROM tenants t WHERE t.id=$1 AND t.account_id=$2 AND ${TENANT_VISIBLE(3)}`, [id, u.account_id, scopeIds(u)])).rows[0]
  if (!t) throw new HttpError(404, 'Tenant not found')
  return t
}
const PUBLIC_COLS = `t.id,t.name,t.phone,t.email,t.id_type,t.id_last3,(t.id_number_enc IS NOT NULL) AS has_id,t.emergency_name,t.emergency_phone,t.emergency_relation,t.employer,t.status,t.screening_status,t.screening_notes,
  t.consent_at,t.consent_purpose,t.notice_accepted_at,t.email_ok,t.sms_ok,t.created_at`

export function registerTenants(app: Express) {
  const read = need('admin', 'manager', 'agent', 'accountant'), build = need('admin', 'manager', 'agent'), mgr = need('admin', 'manager')
  const body = z.object({ name: text(120).min(1), phone: opt(40), email: z.string().trim().toLowerCase().email().max(200).optional().or(z.literal('').transform(() => undefined)), idType: z.enum(['national_id', 'passport', 'alien_id', 'other']).nullable().optional(), idNumber: text(40).optional(),
    emergencyName: opt(120), emergencyPhone: opt(40), emergencyRelation: opt(60), employer: opt(120), emailOk: z.boolean().default(true), smsOk: z.boolean().default(true),
    consent: z.object({ given: z.boolean(), purpose: text(300).min(1) }).optional() })
  app.post('/api/tenants', build, async (req, res) => {
    const u = me(res), b = body.parse(req.body)
    const id = (await pool.query(`INSERT INTO tenants(account_id,name,phone,email,id_type,id_number_enc,id_last3,emergency_name,emergency_phone,emergency_relation,employer,email_ok,sms_ok,consent_at,consent_by,consent_purpose)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [u.account_id, b.name, b.phone, b.email ?? null, b.idType ?? null, b.idNumber ? encrypt(b.idNumber) : null, b.idNumber ? b.idNumber.slice(-3) : null, b.emergencyName, b.emergencyPhone, b.emergencyRelation, b.employer, b.emailOk, b.smsOk,
        b.consent?.given ? new Date() : null, b.consent?.given ? u.id : null, b.consent?.given ? b.consent.purpose : null])).rows[0].id
    await audit(pool, u, 'tenant.create', 'tenant', id, { consent: !!b.consent?.given }); res.status(201).json({ id })
  })
  app.get('/api/tenants', read, async (req, res) => {
    const u = me(res), q = z.object({ status: z.enum(['prospect', 'active', 'former']).optional(), q: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(500).catch(200) }).parse(req.query)
    res.json((await pool.query(`SELECT ${PUBLIC_COLS}, (SELECT string_agg(un.code, ', ') FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.tenant_id=t.id AND l.status='active') AS units
      FROM tenants t WHERE t.account_id=$1 AND ${TENANT_VISIBLE(2)} AND ($3::text IS NULL OR t.status=$3) AND ($4::text IS NULL OR t.name ILIKE $4 OR t.phone ILIKE $4 OR t.email ILIKE $4 OR t.id_last3=$5) ORDER BY t.name LIMIT $6`,
      [u.account_id, scopeIds(u), q.status ?? null, q.q ? esc(q.q) : null, q.q ?? '', q.limit])).rows)
  })
  app.get('/api/tenants/:id', read, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id))
    const pub = (await pool.query(`SELECT ${PUBLIC_COLS} FROM tenants t WHERE t.id=$1`, [t.id])).rows[0]
    const refs = (await pool.query('SELECT id,name,phone,relation,contacted,outcome FROM tenant_references WHERE tenant_id=$1 ORDER BY name', [t.id])).rows
    const leases = (await pool.query(`SELECT l.id,l.status,l.start_date,l.end_date,l.rent_amount,un.code AS unit,p.name AS property FROM leases l JOIN units un ON un.id=l.unit_id JOIN properties p ON p.id=un.property_id WHERE l.tenant_id=$1 ORDER BY l.start_date DESC`, [t.id])).rows
    const hasLogin = !!(await pool.query('SELECT 1 FROM users WHERE tenant_id=$1', [t.id])).rowCount
    res.json({ ...pub, references: refs, leases, balance: await tenantBalance(pool, t.id), has_login: hasLogin })
  })
  app.patch('/api/tenants/:id', build, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id))
    const b = body.partial().extend({ screeningStatus: z.enum(['not_started', 'in_progress', 'cleared', 'declined']).optional(), screeningNotes: opt(1000) }).parse(req.body)
    if (b.screeningStatus && b.screeningStatus !== 'not_started' && !t.consent_at) throw new HttpError(400, 'Record the tenant\'s consent before screening')
    await pool.query(`UPDATE tenants SET name=COALESCE($1,name),phone=COALESCE($2,phone),email=COALESCE($3,email),id_type=COALESCE($4,id_type),
      id_number_enc=CASE WHEN $5::text IS NULL THEN id_number_enc ELSE $5 END, id_last3=CASE WHEN $6::text IS NULL THEN id_last3 ELSE $6 END, emergency_name=COALESCE($7,emergency_name),emergency_phone=COALESCE($8,emergency_phone),
      emergency_relation=COALESCE($9,emergency_relation),employer=COALESCE($10,employer),email_ok=COALESCE($11,email_ok),sms_ok=COALESCE($12,sms_ok),screening_status=COALESCE($13,screening_status),screening_notes=COALESCE($14,screening_notes) WHERE id=$15`,
      [b.name ?? null, b.phone ?? null, b.email ?? null, b.idType ?? null, b.idNumber ? encrypt(b.idNumber) : null, b.idNumber ? b.idNumber.slice(-3) : null, b.emergencyName ?? null, b.emergencyPhone ?? null, b.emergencyRelation ?? null, b.employer ?? null, b.emailOk ?? null, b.smsOk ?? null, b.screeningStatus ?? null, b.screeningNotes ?? null, t.id])
    await audit(pool, u, 'tenant.update', 'tenant', t.id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  app.post('/api/tenants/:id/consent', build, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id)), b = z.object({ purpose: text(300).min(1) }).parse(req.body)
    await pool.query('UPDATE tenants SET consent_at=now(), consent_by=$2, consent_purpose=$3 WHERE id=$1', [t.id, u.id, b.purpose])
    await audit(pool, u, 'tenant.consent', 'tenant', t.id, { purpose: b.purpose }); res.json({ ok: true })
  })
  // The ID number is shown only on request, to managers, and each reveal is logged.
  app.post('/api/tenants/:id/reveal-id', mgr, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id))
    await audit(pool, u, 'tenant.reveal_id', 'tenant', t.id)
    res.json({ idType: t.id_type, idNumber: t.id_number_enc ? decrypt(t.id_number_enc) : null })
  })
  app.post('/api/tenants/:id/references', build, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id)), b = z.object({ name: text(120).min(1), phone: opt(40), relation: opt(60) }).parse(req.body)
    res.status(201).json((await pool.query('INSERT INTO tenant_references(tenant_id,name,phone,relation) VALUES($1,$2,$3,$4) RETURNING id', [t.id, b.name, b.phone, b.relation])).rows[0])
  })
  app.patch('/api/tenants/:id/references/:rid', build, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id)), b = z.object({ contacted: z.boolean().optional(), outcome: opt(300) }).parse(req.body)
    const r = await pool.query('UPDATE tenant_references SET contacted=COALESCE($1,contacted),outcome=COALESCE($2,outcome) WHERE id=$3 AND tenant_id=$4 RETURNING id', [b.contacted ?? null, b.outcome ?? null, uuid.parse(req.params.rid), t.id])
    if (!r.rowCount) throw new HttpError(404, 'Reference not found'); res.json({ ok: true })
  })
}
