import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, scopeIds, propertyOf, unitOf, assertProperty, assertUnitSlot, assertOwnerSlot } from './core.js'
import { encrypt, decrypt } from './secrets.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const opt = (n: number) => text(n).optional().transform(v => (v ? v : null))
export const normRef = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')
const esc = (q: string) => '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%'
const shares = z.array(z.object({ ownerId: uuid, sharePct: z.number().gt(0).max(100) })).max(20)

export function registerProperties(app: Express) {
  const mgr = need('admin', 'manager'), read = need('admin', 'manager', 'agent', 'accountant'), build = need('admin', 'manager', 'agent')

  // ---------------- owners ----------------
  const ownerBody = z.object({ name: text(120).min(1), email: opt(200), phone: opt(40), kraPin: text(11).regex(/^([AP]\d{9}[A-Z])?$/i, 'A KRA PIN looks like A123456789Z').optional(), bankDetails: opt(300), mgmtFeePct: z.number().min(0).max(100).default(0), notes: opt(500) })
  app.get('/api/owners', read, async (_q, res) => {
    res.json((await pool.query(`SELECT o.id,o.name,o.email,o.phone,o.mgmt_fee_pct,o.notes,o.active,(o.kra_pin_enc IS NOT NULL) AS has_kra_pin,(o.bank_details_enc IS NOT NULL) AS has_bank_details,
      (SELECT count(*)::int FROM property_owners po WHERE po.owner_id=o.id) AS properties FROM owners o WHERE o.account_id=$1 ORDER BY o.name`, [me(res).account_id])).rows)
  })
  app.post('/api/owners', mgr, async (req, res) => {
    const u = me(res), b = ownerBody.parse(req.body)
    await assertOwnerSlot(u.account_id)
    const r = (await pool.query('INSERT INTO owners(account_id,name,email,phone,kra_pin_enc,bank_details_enc,mgmt_fee_pct,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [u.account_id, b.name, b.email, b.phone, b.kraPin ? encrypt(b.kraPin.toUpperCase()) : null, b.bankDetails ? encrypt(b.bankDetails) : null, b.mgmtFeePct, b.notes])).rows[0]
    await audit(pool, u, 'owner.create', 'owner', r.id); res.status(201).json(r)
  })
  app.patch('/api/owners/:id', mgr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), b = ownerBody.partial().extend({ active: z.boolean().optional() }).parse(req.body)
    const r = await pool.query(`UPDATE owners SET name=COALESCE($1,name),email=COALESCE($2,email),phone=COALESCE($3,phone),mgmt_fee_pct=COALESCE($4,mgmt_fee_pct),notes=COALESCE($5,notes),active=COALESCE($6,active),
      kra_pin_enc=CASE WHEN $7::text IS NULL THEN kra_pin_enc ELSE $7 END, bank_details_enc=CASE WHEN $8::text IS NULL THEN bank_details_enc ELSE $8 END WHERE id=$9 AND account_id=$10 RETURNING id`,
      [b.name ?? null, b.email ?? null, b.phone ?? null, b.mgmtFeePct ?? null, b.notes ?? null, b.active ?? null, b.kraPin ? encrypt(b.kraPin.toUpperCase()) : null, b.bankDetails ? encrypt(b.bankDetails) : null, id, u.account_id])
    if (!r.rowCount) throw new HttpError(404, 'Owner not found')
    await audit(pool, u, 'owner.update', 'owner', id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  // Sensitive details are shown only on request, to managers, and every reveal is logged.
  app.post('/api/owners/:id/reveal', mgr, async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id)
    const o = (await pool.query('SELECT kra_pin_enc,bank_details_enc FROM owners WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]
    if (!o) throw new HttpError(404, 'Owner not found')
    await audit(pool, u, 'owner.reveal', 'owner', id)
    res.json({ kraPin: o.kra_pin_enc ? decrypt(o.kra_pin_enc) : null, bankDetails: o.bank_details_enc ? decrypt(o.bank_details_enc) : null })
  })

  // ---------------- properties ----------------
  const propBody = z.object({ name: text(120).min(1), kind: z.enum(['residential', 'commercial', 'mixed']).default('residential'), address: opt(200), town: opt(80), county: opt(80), description: opt(500), amenities: opt(500),
    value: z.number().min(0).max(1e12).nullable().optional(), mgmtFeePct: z.number().min(0).max(100).nullable().optional() })
  const checkShares = async (accountId: string, s: z.infer<typeof shares>) => {
    if (!s.length) return
    if (Math.abs(s.reduce((a, x) => a + x.sharePct, 0) - 100) > 0.01) throw new HttpError(400, 'Owner shares must add up to 100%')
    const n = (await pool.query('SELECT count(*)::int AS n FROM owners WHERE account_id=$1 AND id=ANY($2::uuid[])', [accountId, s.map(x => x.ownerId)])).rows[0].n
    if (n !== new Set(s.map(x => x.ownerId)).size) throw new HttpError(400, 'Unknown owner')
  }
  const setShares = async (c: { query: Function }, propertyId: string, s: z.infer<typeof shares>) => {
    await c.query('DELETE FROM property_owners WHERE property_id=$1', [propertyId])
    for (const x of s) await c.query('INSERT INTO property_owners(property_id,owner_id,share_pct) VALUES($1,$2,$3)', [propertyId, x.ownerId, x.sharePct])
  }
  app.get('/api/properties', read, async (_q, res) => {
    const u = me(res)
    res.json((await pool.query(`SELECT p.id,p.name,p.kind,p.address,p.town,p.county,p.description,p.amenities,p.value,p.mgmt_fee_pct,p.active,
      (SELECT count(*)::int FROM units x WHERE x.property_id=p.id AND x.active) AS units, (SELECT count(*)::int FROM units x WHERE x.property_id=p.id AND x.active AND x.status='occupied') AS occupied,
      coalesce((SELECT json_agg(json_build_object('ownerId',o.id,'name',o.name,'sharePct',po.share_pct)) FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=p.id),'[]') AS owners
      FROM properties p WHERE p.account_id=$1 AND ($2::uuid[] IS NULL OR p.id=ANY($2)) ORDER BY p.name`, [u.account_id, scopeIds(u)])).rows)
  })
  app.post('/api/properties', mgr, async (req, res) => {
    const u = me(res), b = propBody.extend({ owners: shares.default([]) }).parse(req.body)
    await checkShares(u.account_id, b.owners)
    const id = await tx(async c => {
      const r = (await c.query('INSERT INTO properties(account_id,name,kind,address,town,county,description,amenities,value,mgmt_fee_pct) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
        [u.account_id, b.name, b.kind, b.address, b.town, b.county, b.description, b.amenities, b.value ?? null, b.mgmtFeePct ?? null])).rows[0]
      await setShares(c, r.id, b.owners); await audit(c, u, 'property.create', 'property', r.id, { name: b.name }); return r.id
    })
    res.status(201).json({ id })
  })
  app.get('/api/properties/:id', read, async (req, res) => {
    const u = me(res), p = await propertyOf(u, uuid.parse(req.params.id))
    const owners = (await pool.query('SELECT o.id AS owner_id,o.name,po.share_pct FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=$1', [p.id])).rows
    const buildings = (await pool.query('SELECT id,name,floors FROM buildings WHERE property_id=$1 ORDER BY name', [p.id])).rows
    const rates = (await pool.query('SELECT kind,rate,fixed_charge FROM utility_rates WHERE property_id=$1', [p.id])).rows
    res.json({ ...p, owners, buildings, utility_rates: rates })
  })
  app.patch('/api/properties/:id', mgr, async (req, res) => {
    const u = me(res), p = await propertyOf(u, uuid.parse(req.params.id)), b = propBody.partial().extend({ active: z.boolean().optional() }).parse(req.body)
    await pool.query(`UPDATE properties SET name=COALESCE($1,name),kind=COALESCE($2,kind),address=COALESCE($3,address),town=COALESCE($4,town),county=COALESCE($5,county),description=COALESCE($6,description),amenities=COALESCE($7,amenities),
      value=CASE WHEN $8 THEN $9 ELSE value END, mgmt_fee_pct=CASE WHEN $10 THEN $11 ELSE mgmt_fee_pct END, active=COALESCE($12,active) WHERE id=$13`,
      [b.name ?? null, b.kind ?? null, b.address ?? null, b.town ?? null, b.county ?? null, b.description ?? null, b.amenities ?? null, 'value' in b, b.value ?? null, 'mgmtFeePct' in b, b.mgmtFeePct ?? null, b.active ?? null, p.id])
    await audit(pool, u, 'property.update', 'property', p.id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  app.put('/api/properties/:id/owners', mgr, async (req, res) => {
    const u = me(res), p = await propertyOf(u, uuid.parse(req.params.id)), s = shares.min(1).parse(req.body?.owners)
    await checkShares(u.account_id, s)
    await tx(async c => { await setShares(c, p.id, s); await audit(c, u, 'property.owners', 'property', p.id, { owners: s }) })
    res.json({ ok: true })
  })
  app.post('/api/properties/:id/buildings', mgr, async (req, res) => {
    const u = me(res), p = await propertyOf(u, uuid.parse(req.params.id)), b = z.object({ name: text(80).min(1), floors: z.number().int().min(1).max(200).optional() }).parse(req.body)
    res.status(201).json((await pool.query('INSERT INTO buildings(property_id,name,floors) VALUES($1,$2,$3) RETURNING id', [p.id, b.name, b.floors ?? null])).rows[0])
  })
  app.put('/api/properties/:id/utility-rates', mgr, async (req, res) => {
    const u = me(res), p = await propertyOf(u, uuid.parse(req.params.id)), b = z.object({ kind: z.enum(['water', 'electricity']), rate: z.number().min(0).max(1e6), fixedCharge: z.number().min(0).max(1e8).default(0) }).parse(req.body)
    await pool.query(`INSERT INTO utility_rates(property_id,kind,rate,fixed_charge) VALUES($1,$2,$3,$4) ON CONFLICT (property_id,kind) DO UPDATE SET rate=$3,fixed_charge=$4`, [p.id, b.kind, b.rate, b.fixedCharge])
    await audit(pool, u, 'utility_rate.set', 'property', p.id, b); res.json({ ok: true })
  })

  // ---------------- units ----------------
  const unitBody = z.object({ propertyId: uuid, buildingId: uuid.nullable().optional(), code: text(30).min(1), kind: text(40).default('apartment'), floor: z.number().int().min(-5).max(200).nullable().optional(), bedrooms: z.number().int().min(0).max(30).nullable().optional(),
    bathrooms: z.number().int().min(0).max(30).nullable().optional(), sizeSqm: z.number().min(0).max(1e6).nullable().optional(), baseRent: z.number().min(0).max(1e9).default(0), depositAmount: z.number().min(0).max(1e9).default(0), amenities: opt(300), payRef: text(30).optional() })
  app.post('/api/units', build, async (req, res) => {
    const u = me(res), b = unitBody.parse(req.body), p = await propertyOf(u, b.propertyId)
    await assertUnitSlot(u.account_id)
    if (b.buildingId && !(await pool.query('SELECT 1 FROM buildings WHERE id=$1 AND property_id=$2', [b.buildingId, p.id])).rowCount) throw new HttpError(400, 'Unknown building')
    const payRef = normRef(b.payRef || `${p.name.slice(0, 3)}${b.code}`)
    if (payRef.length < 3) throw new HttpError(400, 'The payment account number must be at least 3 letters or digits')
    const r = (await pool.query(`INSERT INTO units(account_id,property_id,building_id,code,kind,floor,bedrooms,bathrooms,size_sqm,base_rent,deposit_amount,amenities,pay_ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id,pay_ref`,
      [u.account_id, p.id, b.buildingId ?? null, b.code, b.kind, b.floor ?? null, b.bedrooms ?? null, b.bathrooms ?? null, b.sizeSqm ?? null, b.baseRent, b.depositAmount, b.amenities, payRef])).rows[0]
    await audit(pool, u, 'unit.create', 'unit', r.id, { code: b.code }); res.status(201).json(r)
  })
  app.get('/api/units', read, async (req, res) => {
    const u = me(res), q = z.object({ propertyId: uuid.optional(), status: z.enum(['vacant', 'occupied', 'maintenance']).optional(), q: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(1000).catch(500) }).parse(req.query)
    if (q.propertyId) assertProperty(u, q.propertyId)
    res.json((await pool.query(`SELECT x.id,x.property_id,p.name AS property,x.code,x.kind,x.floor,x.bedrooms,x.bathrooms,x.size_sqm,x.base_rent,x.deposit_amount,x.status,x.amenities,x.pay_ref,x.active,
      t.id AS tenant_id,t.name AS tenant,l.id AS lease_id,l.rent_amount FROM units x JOIN properties p ON p.id=x.property_id
      LEFT JOIN leases l ON l.unit_id=x.id AND l.status='active' LEFT JOIN tenants t ON t.id=l.tenant_id
      WHERE x.account_id=$1 AND ($2::uuid[] IS NULL OR x.property_id=ANY($2)) AND ($3::uuid IS NULL OR x.property_id=$3) AND ($4::text IS NULL OR x.status=$4) AND ($5::text IS NULL OR x.code ILIKE $5 OR t.name ILIKE $5)
      ORDER BY p.name, x.code LIMIT $6`, [u.account_id, scopeIds(u), q.propertyId ?? null, q.status ?? null, q.q ? esc(q.q) : null, q.limit])).rows)
  })
  app.get('/api/units/:id', read, async (req, res) => {
    const u = me(res), x = await unitOf(u, uuid.parse(req.params.id))
    const leases = (await pool.query(`SELECT l.id,l.status,l.start_date,l.end_date,l.rent_amount,t.id AS tenant_id,t.name AS tenant FROM leases l JOIN tenants t ON t.id=l.tenant_id WHERE l.unit_id=$1 ORDER BY l.start_date DESC`, [x.id])).rows
    const meters = (await pool.query(`SELECT DISTINCT ON (kind) kind,reading,read_on FROM meter_readings WHERE unit_id=$1 ORDER BY kind, read_on DESC, created_at DESC`, [x.id])).rows
    res.json({ ...x, leases, meters })
  })
  app.patch('/api/units/:id', build, async (req, res) => {
    const u = me(res), x = await unitOf(u, uuid.parse(req.params.id))
    const b = unitBody.omit({ propertyId: true, code: true }).partial().extend({ status: z.enum(['vacant', 'maintenance']).optional(), active: z.boolean().optional() }).parse(req.body)
    if (b.status === 'vacant' || b.status === 'maintenance') if ((await pool.query("SELECT 1 FROM leases WHERE unit_id=$1 AND status='active'", [x.id])).rowCount) throw new HttpError(400, 'This unit has an active lease; end the lease first')
    if (b.active === false && (await pool.query("SELECT 1 FROM leases WHERE unit_id=$1 AND status='active'", [x.id])).rowCount) throw new HttpError(400, 'This unit has an active lease; end the lease first')
    if (b.active === true && !x.active) await assertUnitSlot(u.account_id)
    await pool.query(`UPDATE units SET kind=COALESCE($1,kind),floor=CASE WHEN $2 THEN $3 ELSE floor END,bedrooms=CASE WHEN $4 THEN $5 ELSE bedrooms END,bathrooms=CASE WHEN $6 THEN $7 ELSE bathrooms END,size_sqm=CASE WHEN $8 THEN $9 ELSE size_sqm END,
      base_rent=COALESCE($10,base_rent),deposit_amount=COALESCE($11,deposit_amount),amenities=COALESCE($12,amenities),status=COALESCE($13,status),active=COALESCE($14,active) WHERE id=$15`,
      [b.kind ?? null, 'floor' in b, b.floor ?? null, 'bedrooms' in b, b.bedrooms ?? null, 'bathrooms' in b, b.bathrooms ?? null, 'sizeSqm' in b, b.sizeSqm ?? null, b.baseRent ?? null, b.depositAmount ?? null, b.amenities ?? null, b.status ?? null, b.active ?? null, x.id])
    await audit(pool, u, 'unit.update', 'unit', x.id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
}
