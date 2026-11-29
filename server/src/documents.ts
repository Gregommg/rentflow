import type { Express } from 'express'
import multer from 'multer'
import crypto from 'node:crypto'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, scopeIds, type U } from './core.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const TYPES = ['lease', 'tenant', 'property', 'unit', 'owner', 'work_order', 'inspection', 'maintenance_request'] as const
const MAGIC: [string, (b: Buffer) => boolean][] = [['application/pdf', b => b.subarray(0, 4).toString() === '%PDF'], ['image/jpeg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], ['image/png', b => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ['image/webp', b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP']]
type Info = { propertyIds: string[]; tenantId?: string | null; contractorId?: string | null }
async function entityInfo(accountId: string, type: string, id: string): Promise<Info | null> {
  const one = async (sql: string) => (await pool.query(sql, [id, accountId])).rows[0]
  if (type === 'lease') { const r = await one('SELECT un.property_id,l.tenant_id FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.id=$1 AND l.account_id=$2'); return r && { propertyIds: [r.property_id], tenantId: r.tenant_id } }
  if (type === 'tenant') { const r = await one('SELECT t.id FROM tenants t WHERE t.id=$1 AND t.account_id=$2'); if (!r) return null; return { propertyIds: (await pool.query('SELECT DISTINCT un.property_id FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.tenant_id=$1', [id])).rows.map(x => x.property_id), tenantId: id } }
  if (type === 'property') { const r = await one('SELECT id FROM properties WHERE id=$1 AND account_id=$2'); return r && { propertyIds: [id] } }
  if (type === 'unit') { const r = await one('SELECT property_id FROM units WHERE id=$1 AND account_id=$2'); return r && { propertyIds: [r.property_id], tenantId: (await pool.query("SELECT tenant_id FROM leases WHERE unit_id=$1 AND status='active'", [id])).rows[0]?.tenant_id ?? null } }
  if (type === 'owner') { const r = await one('SELECT id FROM owners WHERE id=$1 AND account_id=$2'); if (!r) return null; return { propertyIds: (await pool.query('SELECT property_id FROM property_owners WHERE owner_id=$1', [id])).rows.map(x => x.property_id) } }
  if (type === 'work_order') { const r = await one('SELECT un.property_id,w.contractor_id,r.tenant_id FROM work_orders w JOIN maintenance_requests r ON r.id=w.request_id JOIN units un ON un.id=r.unit_id WHERE w.id=$1 AND w.account_id=$2'); return r && { propertyIds: [r.property_id], contractorId: r.contractor_id } }
  if (type === 'inspection') { const r = await one('SELECT un.property_id,l.tenant_id FROM inspections i JOIN units un ON un.id=i.unit_id LEFT JOIN leases l ON l.id=i.lease_id WHERE i.id=$1 AND i.account_id=$2'); return r && { propertyIds: [r.property_id], tenantId: r.tenant_id } }
  if (type === 'maintenance_request') { const r = await one('SELECT un.property_id,r.tenant_id FROM maintenance_requests r JOIN units un ON un.id=r.unit_id WHERE r.id=$1 AND r.account_id=$2'); return r && { propertyIds: [r.property_id], tenantId: r.tenant_id } }
  return null
}
function canSee(u: U, info: Info, doc: { visible_to: string[]; sensitive: boolean }) {
  if (['admin', 'manager', 'agent', 'accountant'].includes(u.role)) {
    if (doc.sensitive && !['admin', 'manager'].includes(u.role)) return false
    const s = scopeIds(u); return s === null || info.propertyIds.length === 0 || info.propertyIds.some(p => s.includes(p))
  }
  if (u.role === 'tenant') return doc.visible_to.includes('tenant') && !!info.tenantId && info.tenantId === u.tenant_id
  if (u.role === 'owner') return doc.visible_to.includes('owner') && info.propertyIds.some(p => (u.property_ids ?? []).includes(p))
  if (u.role === 'contractor') return doc.visible_to.includes('contractor') && !!info.contractorId && info.contractorId === u.contractor_id
  return false
}

export function registerDocuments(app: Express, d: Deps) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
  app.post('/api/documents', need('admin', 'manager', 'agent', 'tenant', 'contractor'), upload.single('file'), async (req, res) => {
    const u = me(res), b = z.object({ entityType: z.enum(TYPES), entityId: uuid, name: z.string().trim().max(160).optional(), visibleTo: z.string().max(100).default('staff'), sensitive: z.enum(['true', 'false']).default('false'), retainUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body)
    if (!req.file) throw new HttpError(400, 'Choose a file to upload')
    const mime = MAGIC.find(([, ok]) => ok(req.file!.buffer))?.[0]
    if (!mime) throw new HttpError(400, 'Only PDF, JPG, PNG and WebP files are accepted')
    const info = await entityInfo(u.account_id, b.entityType, b.entityId); if (!info) throw new HttpError(404, 'The record was not found')
    let visible = b.visibleTo.split(',').map(x => x.trim()).filter(x => ['staff', 'tenant', 'owner', 'contractor'].includes(x))
    if (u.role === 'tenant') { if (b.entityType !== 'maintenance_request' || info.tenantId !== u.tenant_id) throw new HttpError(403, 'You can only add photos to your own requests'); visible = ['staff', 'tenant'] }
    else if (u.role === 'contractor') { if (b.entityType !== 'work_order' || info.contractorId !== u.contractor_id) throw new HttpError(403, 'You can only add files to your own jobs'); visible = ['staff', 'contractor'] }
    else { const s = scopeIds(u); if (s !== null && info.propertyIds.length && !info.propertyIds.some(p => s.includes(p))) throw new HttpError(403, 'You do not have access to this record') }
    if (!visible.includes('staff')) visible.push('staff')
    const key = `${u.account_id}/${crypto.randomUUID()}`
    await d.storage.put(key, req.file.buffer, mime)
    const name = (b.name || req.file.originalname).replace(/[^\w.\- ()]/g, '_').slice(0, 160)
    const r = (await pool.query('INSERT INTO documents(account_id,entity_type,entity_id,name,mime,size,storage_key,visible_to,sensitive,retain_until,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,name', [u.account_id, b.entityType, b.entityId, name, mime, req.file.size, key, visible, b.sensitive === 'true' && u.role !== 'tenant' && u.role !== 'contractor', b.retainUntil ?? null, u.id])).rows[0]
    await audit(pool, u, 'document.upload', b.entityType, b.entityId, { name, sensitive: b.sensitive === 'true' }); res.status(201).json(r)
  })
  app.get('/api/documents', need('admin', 'manager', 'agent', 'accountant', 'tenant', 'owner', 'contractor'), async (req, res) => {
    const u = me(res), q = z.object({ entityType: z.enum(TYPES), entityId: uuid }).parse(req.query)
    const info = await entityInfo(u.account_id, q.entityType, q.entityId); if (!info) throw new HttpError(404, 'The record was not found')
    const rows = (await pool.query('SELECT id,name,mime,size,visible_to,sensitive,created_at FROM documents WHERE account_id=$1 AND entity_type=$2 AND entity_id=$3 ORDER BY created_at DESC', [u.account_id, q.entityType, q.entityId])).rows
    res.json(rows.filter(r => canSee(u, info, r)))
  })
  app.get('/api/documents/:id/download', need('admin', 'manager', 'agent', 'accountant', 'tenant', 'owner', 'contractor'), async (req, res) => {
    const u = me(res), doc = (await pool.query('SELECT * FROM documents WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0]
    const info = doc && (await entityInfo(u.account_id, doc.entity_type, doc.entity_id))
    if (!doc || !info || !canSee(u, info, doc)) throw new HttpError(404, 'Document not found')
    let body: Buffer; try { body = await d.storage.get(doc.storage_key) } catch { throw new HttpError(410, 'The file is no longer on the server (see the storage warning in Settings)') }
    if (doc.sensitive) await audit(pool, u, 'document.download_sensitive', doc.entity_type, doc.entity_id, { name: doc.name })
    res.setHeader('Content-Type', doc.mime); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `attachment; filename="${doc.name.replace(/"/g, '')}"`); res.send(body)
  })
  app.delete('/api/documents/:id', need('admin', 'manager'), async (req, res) => {
    const u = me(res), doc = (await pool.query('DELETE FROM documents WHERE id=$1 AND account_id=$2 RETURNING storage_key,name,entity_type,entity_id', [uuid.parse(req.params.id), u.account_id])).rows[0]
    if (!doc) throw new HttpError(404, 'Document not found')
    await d.storage.del(doc.storage_key).catch(() => {}); await audit(pool, u, 'document.delete', doc.entity_type, doc.entity_id, { name: doc.name }); res.json({ ok: true })
  })
}
