import type { Express } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, scopeIds } from './core.js'
import { storageStatus } from './storage.js'
import { tenantOf } from './tenants.js'
import { tenantBalance } from './ledger.js'
import { emailStatus } from './mail.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)

export function registerSettings(app: Express, d: Deps) {
  const admin = need('admin'), mgr = need('admin', 'manager')
  app.get('/api/settings', mgr, async (_q, res) => {
    const u = me(res), s = (await pool.query('SELECT * FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]
    res.json({ ...s, sla: (await pool.query("SELECT priority,response_min,resolve_min FROM sla_policies WHERE account_id=$1 ORDER BY CASE priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END", [u.account_id])).rows,
      storage: storageStatus(d.storage), email: emailStatus(), sms_configured: !!(process.env.AT_USERNAME && process.env.AT_API_KEY) })
  })
  app.patch('/api/settings', admin, async (req, res) => {
    const u = me(res), b = z.object({ legalName: text(160).optional(), address: text(300).optional(), phone: text(40).optional(), email: z.string().trim().email().max(200).optional().or(z.literal('')), receiptFooter: text(300).optional(), privacyNotice: text(5000).optional(),
      invoiceLeadDays: z.number().int().min(0).max(28).optional(), prorateFirstMonth: z.boolean().optional(), autoInvoices: z.boolean().optional(), autoReminders: z.boolean().optional(), reminderPreDays: z.number().int().min(0).max(30).optional(),
      reminderOverdueDays: z.array(z.number().int().min(1).max(365)).max(10).optional(), escalateAfterDays: z.number().int().min(1).max(365).optional(), autoLateFees: z.boolean().optional(), ownerApprovalThreshold: z.number().min(0).max(1e9).optional(),
      smsEnabled: z.boolean().optional(), utilityDueDays: z.number().int().min(0).max(90).optional() }).parse(req.body)
    await pool.query(`UPDATE account_settings SET legal_name=COALESCE($1,legal_name),address=COALESCE($2,address),phone=COALESCE($3,phone),email=COALESCE($4,email),receipt_footer=COALESCE($5,receipt_footer),privacy_notice=COALESCE($6,privacy_notice),
      invoice_lead_days=COALESCE($7,invoice_lead_days),prorate_first_month=COALESCE($8,prorate_first_month),auto_invoices=COALESCE($9,auto_invoices),auto_reminders=COALESCE($10,auto_reminders),reminder_pre_days=COALESCE($11,reminder_pre_days),
      reminder_overdue_days=COALESCE($12,reminder_overdue_days),escalate_after_days=COALESCE($13,escalate_after_days),auto_late_fees=COALESCE($14,auto_late_fees),owner_approval_threshold=COALESCE($15,owner_approval_threshold),sms_enabled=COALESCE($16,sms_enabled),utility_due_days=COALESCE($17,utility_due_days) WHERE account_id=$18`,
      [b.legalName ?? null, b.address ?? null, b.phone ?? null, b.email ?? null, b.receiptFooter ?? null, b.privacyNotice ?? null, b.invoiceLeadDays ?? null, b.prorateFirstMonth ?? null, b.autoInvoices ?? null, b.autoReminders ?? null, b.reminderPreDays ?? null,
        b.reminderOverdueDays ?? null, b.escalateAfterDays ?? null, b.autoLateFees ?? null, b.ownerApprovalThreshold ?? null, b.smsEnabled ?? null, b.utilityDueDays ?? null, u.account_id])
    await audit(pool, u, 'settings.update', 'account', u.account_id, { fields: Object.keys(b) }); res.json({ ok: true })
  })
  app.put('/api/sla/:priority', admin, async (req, res) => {
    const u = me(res), p = z.enum(['low', 'medium', 'high', 'urgent']).parse(req.params.priority), b = z.object({ responseMin: z.number().int().min(1).max(100000), resolveMin: z.number().int().min(1).max(1000000) }).parse(req.body)
    if (b.resolveMin < b.responseMin) throw new HttpError(400, 'The resolution time cannot be shorter than the response time')
    await pool.query('UPDATE sla_policies SET response_min=$3,resolve_min=$4 WHERE account_id=$1 AND priority=$2', [u.account_id, p, b.responseMin, b.resolveMin]); await audit(pool, u, 'sla.update', 'account', u.account_id, { priority: p, ...b }); res.json({ ok: true })
  })

  // Saves a small test file, reads it back, deletes it: proves the file storage really works with your account.
  app.post('/api/settings/storage/test', admin, async (_q, res) => {
    const u = me(res), key = `${u.account_id}/storage-test-${Date.now()}`, body = Buffer.from('RentFlow storage test ' + new Date().toISOString()), t0 = Date.now()
    try {
      await d.storage.put(key, body, 'text/plain')
      const back = await d.storage.get(key)
      if (!back.equals(body)) throw new Error('The file that came back was not the same as the one saved')
      await d.storage.del(key)
    } catch (e) { await d.storage.del(key).catch(() => undefined); throw new HttpError(502, `File storage test failed: ${(e as Error).message}`) }
    res.json({ ok: true, ...storageStatus(d.storage), ms: Date.now() - t0 })
  })

  // ---- Data Protection Act, 2019: tenants can ask to see, correct or erase their information ----
  app.get('/api/dsr', mgr, async (_q, res) => {
    res.json((await pool.query(`SELECT r.id,r.kind,r.detail,r.status,r.response,r.created_at,r.handled_at,t.id AS tenant_id,t.name AS tenant FROM dsr_requests r JOIN tenants t ON t.id=r.tenant_id WHERE r.account_id=$1 ORDER BY (r.status='open') DESC, r.created_at DESC LIMIT 200`, [me(res).account_id])).rows)
  })
  app.patch('/api/dsr/:id', mgr, async (req, res) => {
    const u = me(res), b = z.object({ status: z.enum(['done', 'declined']), response: text(1000).min(3) }).parse(req.body)
    const r = await pool.query("UPDATE dsr_requests SET status=$3,response=$4,handled_by=$5,handled_at=now() WHERE id=$1 AND account_id=$2 AND status='open' RETURNING id", [uuid.parse(req.params.id), u.account_id, b.status, b.response, u.id])
    if (!r.rowCount) throw new HttpError(404, 'Request not found or already handled'); await audit(pool, u, 'dsr.handle', 'dsr', String(req.params.id), { status: b.status }); res.json({ ok: true })
  })
  // Everything held about one tenant (access request). Sensitive numbers are shown only as the last three characters.
  app.get('/api/tenants/:id/export', mgr, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id))
    const q = async (sql: string) => (await pool.query(sql, [t.id])).rows
    await audit(pool, u, 'tenant.export', 'tenant', t.id)
    res.json({ profile: { name: t.name, phone: t.phone, email: t.email, id_type: t.id_type, id_last3: t.id_last3, emergency: [t.emergency_name, t.emergency_phone, t.emergency_relation], employer: t.employer, consent_at: t.consent_at, consent_purpose: t.consent_purpose },
      leases: await q('SELECT id,status,start_date,end_date,rent_amount,deposit_amount FROM leases WHERE tenant_id=$1'), invoices: await q('SELECT number,kind,issue_date,due_date,total,paid,status FROM invoices WHERE tenant_id=$1 ORDER BY number'),
      payments: await q('SELECT amount,method,reference,received_on,status FROM payments WHERE tenant_id=$1'), maintenance: await q('SELECT number,title,status,created_at FROM maintenance_requests WHERE tenant_id=$1'), messages: await q('SELECT body,from_tenant,created_at FROM messages WHERE tenant_id=$1'),
      documents: await q('SELECT name,created_at FROM documents WHERE entity_type=\'tenant\' AND entity_id=$1') })
  })
  // Erasure: personal details are removed. Invoices and payments stay (without a name they cannot identify the person) because tax and accounting records must be kept.
  app.post('/api/tenants/:id/erase', admin, async (req, res) => {
    const u = me(res), t = await tenantOf(u, uuid.parse(req.params.id)), b = z.object({ confirm: z.literal(true) }).parse(req.body)
    void b
    if ((await pool.query("SELECT 1 FROM leases WHERE tenant_id=$1 AND status='active'", [t.id])).rowCount) throw new HttpError(400, 'This tenant has an active lease. End the lease first.')
    const bal = await tenantBalance(pool, t.id); if (bal.due > 0.004) throw new HttpError(400, 'This tenant still owes money. Settle or void the open invoices first.')
    const docs = (await pool.query("SELECT id,storage_key FROM documents WHERE entity_type IN ('tenant') AND entity_id=$1", [t.id])).rows
    await tx(async c => {
      await c.query("UPDATE tenants SET name='Erased tenant', phone=NULL, email=NULL, id_type=NULL, id_number_enc=NULL, id_last3=NULL, emergency_name=NULL, emergency_phone=NULL, emergency_relation=NULL, employer=NULL, screening_notes=NULL, consent_purpose=NULL, status='former', email_ok=false, sms_ok=false WHERE id=$1", [t.id])
      await c.query('DELETE FROM tenant_references WHERE tenant_id=$1', [t.id]); await c.query('DELETE FROM messages WHERE tenant_id=$1', [t.id]); await c.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [docs.map(x => x.id)])
      await c.query('UPDATE users SET active=false, email=$2, name=$3 WHERE tenant_id=$1', [t.id, `erased-${t.id}@invalid.local`, 'Erased']); await c.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id=$1)', [t.id])
      await audit(c, u, 'tenant.erase', 'tenant', t.id)
    })
    for (const x of docs) await d.storage.del(x.storage_key).catch(() => {})
    res.json({ ok: true })
  })
  void scopeIds
}
