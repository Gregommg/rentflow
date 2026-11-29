import type { Express } from 'express'
import crypto from 'node:crypto'
import { z } from 'zod'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, scopeIds, appUrl, type Notifier } from './core.js'
import { encrypt, decrypt } from './secrets.js'
import { normalisePhone } from './billing.js'
import { recordPayment, announcePayment } from './payments.js'
import { tenantOf } from './tenants.js'
import type { Creds } from './mpesa.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const credsOf = (m: any): Creds => ({ env: m.env, consumerKey: decrypt(m.consumer_key_enc), consumerSecret: decrypt(m.consumer_secret_enc), shortcode: m.shortcode, partyB: m.party_b, passkey: decrypt(m.passkey_enc), txType: m.tx_type })
const urls = (secret: string) => ({ stk: `${appUrl()}/api/pay-hook/stk/${secret}`, confirm: `${appUrl()}/api/pay-hook/c2b-confirm/${secret}`, validate: `${appUrl()}/api/pay-hook/c2b-check/${secret}` })
const httpsOk = () => /^https:\/\//.test(appUrl()) && !/localhost|127\.0\.0\.1/.test(appUrl())
const parseTime = (t: unknown) => { const m = String(t ?? '').match(/^(\d{4})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined }

/** Public endpoints Safaricom calls. They are unsigned, so each is guarded by a long random secret in its address, and the amounts and receipt codes are checked. */
export function registerRentPayPublic(app: Express, notify: Notifier) {
  const settingsBySecret = async (s: string) => (await pool.query('SELECT * FROM mpesa_settings WHERE callback_secret=$1 AND enabled', [s])).rows[0]
  app.post('/api/pay-hook/stk/:secret', async (req, res) => {
    const m = await settingsBySecret(String(req.params.secret)); if (!m) return void res.status(404).json({ error: 'Not found' })
    const cb = req.body?.Body?.stkCallback
    if (cb?.CheckoutRequestID) {
      let paymentId: string | null = null
      try {
        paymentId = await tx(async c => {
          const r = (await c.query("SELECT * FROM stk_requests WHERE checkout_request_id=$1 AND account_id=$2 AND status='pending' FOR UPDATE", [String(cb.CheckoutRequestID), m.account_id])).rows[0]
          if (!r) return null
          if (cb.ResultCode !== 0) { await c.query("UPDATE stk_requests SET status='failed', updated_at=now() WHERE id=$1", [r.id]); return null }
          const it = Object.fromEntries((cb.CallbackMetadata?.Item ?? []).map((i: any) => [i.Name, i.Value]))
          const amount = Number(it.Amount), receipt = String(it.MpesaReceiptNumber ?? '')
          if (!(amount > 0) || !receipt) { await c.query("UPDATE stk_requests SET status='failed', updated_at=now() WHERE id=$1", [r.id]); return null }
          const invOpen = r.invoice_id && (await c.query("SELECT 1 FROM invoices WHERE id=$1 AND status='open'", [r.invoice_id])).rowCount
          let pid: string | null = null
          try { const out = await recordPayment(c, { accountId: r.account_id, tenantId: r.tenant_id, unitId: r.unit_id, amount, method: 'mpesa', reference: receipt, source: 'stk', payerPhone: String(it.PhoneNumber ?? r.phone), invoiceId: invOpen ? r.invoice_id : null }); pid = out.id }
          catch (e: any) { if (e?.code !== '23505') throw e }
          await c.query("UPDATE stk_requests SET status='paid', receipt=$2, paid_amount=$3, payment_id=$4, updated_at=now() WHERE id=$1", [r.id, receipt, amount, pid]); return pid
        })
      } catch (e) { console.error('STK callback failed:', (e as Error).message) }
      if (paymentId) announcePayment(notify, paymentId).catch(() => {})
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' })
  })
  // Paybill payments typed in by tenants: matched by the account number (the unit's payment number). Unknown numbers are kept as unmatched payments, never lost.
  app.post('/api/pay-hook/c2b-check/:secret', async (req, res) => { const m = await settingsBySecret(String(req.params.secret)); if (!m) return void res.status(404).json({ error: 'Not found' }); res.json({ ResultCode: '0', ResultDesc: 'Accepted' }) })
  app.post('/api/pay-hook/c2b-confirm/:secret', async (req, res) => {
    const m = await settingsBySecret(String(req.params.secret)); if (!m) return void res.status(404).json({ error: 'Not found' })
    const b = req.body ?? {}, amount = Number(b.TransAmount), ref = String(b.TransID ?? '')
    if (amount > 0 && ref) {
      let pid: string | null = null
      try { pid = await tx(async c => (await recordPayment(c, { accountId: m.account_id, amount, method: 'mpesa', reference: ref, receivedOn: parseTime(b.TransTime), source: 'c2b', billRef: b.BillRefNumber ? String(b.BillRefNumber) : null, payerPhone: b.MSISDN ? String(b.MSISDN) : null, note: [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' ') || null })).id) }
      catch (e: any) { if (e?.code !== '23505') console.error('C2B confirmation failed:', (e as Error).message) }
      if (pid) announcePayment(notify, pid).catch(() => {})
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' })
  })
}

export function registerRentPay(app: Express, d: Deps) {
  const admin = need('admin')
  app.get('/api/settings/mpesa', admin, async (_q, res) => {
    const m = (await pool.query('SELECT env,shortcode,party_b,tx_type,enabled,c2b_registered_at,callback_secret FROM mpesa_settings WHERE account_id=$1', [me(res).account_id])).rows[0]
    const host = appUrl().replace(/^https?:\/\//, '').split('/')[0]
    res.json({ configured: !!m, ...(m ? { env: m.env, shortcode: m.shortcode, party_b: m.party_b, tx_type: m.tx_type, enabled: m.enabled, c2b_registered_at: m.c2b_registered_at, urls: urls(m.callback_secret) } : {}),
      app_url: appUrl(), app_url_ok: httpsOk(), app_url_warning: /mpesa|safaricom/i.test(host) ? 'Safaricom may refuse addresses containing "mpesa" or "safaricom". Use a different domain.' : null })
  })
  app.put('/api/settings/mpesa', admin, async (req, res) => {
    const u = me(res), b = z.object({ env: z.enum(['sandbox', 'production']), shortcode: z.string().trim().regex(/^\d{5,7}$/, 'The shortcode is 5 to 7 digits'), partyB: z.string().trim().regex(/^\d{5,7}$/).optional(), txType: z.enum(['CustomerPayBillOnline', 'CustomerBuyGoodsOnline']),
      consumerKey: z.string().trim().min(5).max(200).optional(), consumerSecret: z.string().trim().min(5).max(200).optional(), passkey: z.string().trim().min(20).max(400).optional(), enabled: z.boolean().default(true) }).parse(req.body)
    const cur = (await pool.query('SELECT * FROM mpesa_settings WHERE account_id=$1', [u.account_id])).rows[0]
    if (!cur && !(b.consumerKey && b.consumerSecret && b.passkey)) throw new HttpError(400, 'Enter the consumer key, consumer secret and passkey from your Daraja app')
    if (b.txType === 'CustomerBuyGoodsOnline' && !b.partyB) throw new HttpError(400, 'For a Buy Goods till, enter both the store number (shortcode) and the till number')
    await pool.query(`INSERT INTO mpesa_settings(account_id,env,shortcode,party_b,tx_type,consumer_key_enc,consumer_secret_enc,passkey_enc,callback_secret,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (account_id) DO UPDATE SET env=$2,shortcode=$3,party_b=$4,tx_type=$5,consumer_key_enc=$6,consumer_secret_enc=$7,passkey_enc=$8,enabled=$10,updated_at=now()`,
      [u.account_id, b.env, b.shortcode, b.txType === 'CustomerBuyGoodsOnline' ? b.partyB : b.shortcode, b.txType, b.consumerKey ? encrypt(b.consumerKey) : cur.consumer_key_enc, b.consumerSecret ? encrypt(b.consumerSecret) : cur.consumer_secret_enc, b.passkey ? encrypt(b.passkey) : cur.passkey_enc, cur?.callback_secret ?? crypto.randomBytes(24).toString('base64url'), b.enabled])
    await audit(pool, u, 'mpesa.settings', 'account', u.account_id, { env: b.env, shortcode: b.shortcode, txType: b.txType }); res.json({ ok: true })
  })
  app.post('/api/settings/mpesa/test', admin, async (_q, res) => {
    const m = (await pool.query('SELECT * FROM mpesa_settings WHERE account_id=$1', [me(res).account_id])).rows[0]; if (!m) throw new HttpError(400, 'Save your M-Pesa details first')
    try { await d.mpesa.check(credsOf(m)) } catch (e) { throw new HttpError(502, (e as Error).message) }
    res.json({ ok: true, message: 'Safaricom accepted the key and secret. This does not prove the passkey or shortcode are right; the first payment prompt will.' })
  })
  app.post('/api/settings/mpesa/register-c2b', admin, async (_q, res) => {
    const u = me(res), m = (await pool.query('SELECT * FROM mpesa_settings WHERE account_id=$1', [u.account_id])).rows[0]; if (!m) throw new HttpError(400, 'Save your M-Pesa details first')
    if (!httpsOk()) throw new HttpError(400, 'APP_URL must be your public https address before Safaricom can be told where to send payments')
    const x = urls(m.callback_secret)
    try { await d.mpesa.registerC2B(credsOf(m), { confirmationUrl: x.confirm, validationUrl: x.validate }) } catch (e) { throw new HttpError(502, (e as Error).message) }
    await pool.query('UPDATE mpesa_settings SET c2b_registered_at=now() WHERE account_id=$1', [u.account_id]); await audit(pool, u, 'mpesa.c2b_register', 'account', u.account_id); res.json({ ok: true })
  })

  // ---- send a payment prompt to a tenant's phone (money goes straight into the landlord's own paybill/till) ----
  app.post('/api/pay/stk', need('admin', 'manager', 'accountant', 'tenant'), async (req, res) => {
    const u = me(res), b = z.object({ tenantId: uuid.optional(), invoiceId: uuid.nullable().optional(), amount: z.number().min(1).max(250000).optional(), phone: z.string().max(20) }).parse(req.body)
    const m = (await pool.query('SELECT * FROM mpesa_settings WHERE account_id=$1 AND enabled', [u.account_id])).rows[0]
    if (!m) throw new HttpError(400, 'M-Pesa is not set up yet. The administrator can add the paybill or till under Settings.')
    if (!httpsOk()) throw new HttpError(400, 'APP_URL is not a public https address, so Safaricom cannot confirm payments. Set APP_URL on the server and restart.')
    const tenantId = u.role === 'tenant' ? u.tenant_id! : b.tenantId
    if (!tenantId) throw new HttpError(400, 'Choose the tenant')
    if (u.role !== 'tenant') await tenantOf(u, tenantId)
    const inv = b.invoiceId ? (await pool.query("SELECT id,unit_id,total-paid AS balance FROM invoices WHERE id=$1 AND tenant_id=$2 AND status='open'", [b.invoiceId, tenantId])).rows[0] : null
    if (b.invoiceId && !inv) throw new HttpError(400, 'That invoice is not open for this tenant')
    const amount = b.amount ?? (inv ? Number(inv.balance) : undefined)
    if (!amount) throw new HttpError(400, 'Enter the amount')
    const unit = (await pool.query("SELECT un.id,un.pay_ref FROM leases l JOIN units un ON un.id=l.unit_id WHERE l.tenant_id=$1 AND l.status='active' LIMIT 1", [tenantId])).rows[0]
    const phone = normalisePhone(b.phone)
    const r = (await pool.query('INSERT INTO stk_requests(account_id,tenant_id,unit_id,invoice_id,phone,amount,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, tenantId, unit?.id ?? inv?.unit_id ?? null, inv?.id ?? null, phone, amount, u.id])).rows[0]
    try {
      const x = await d.mpesa.stkPushFor(credsOf(m), { phone, amount, ref: unit?.pay_ref ?? 'RENT', callbackUrl: urls(m.callback_secret).stk, desc: 'Rent' })
      await pool.query('UPDATE stk_requests SET checkout_request_id=$2 WHERE id=$1', [r.id, x.checkoutRequestId])
    } catch (e) {
      await pool.query("UPDATE stk_requests SET status='failed' WHERE id=$1", [r.id])
      throw new HttpError(502, `Could not send the M-Pesa prompt: ${(e as Error).message}`)
    }
    await audit(pool, u, 'stk.request', 'stk', r.id, { amount }); res.status(201).json({ id: r.id, amount })
  })
  app.get('/api/pay/stk/:id', need('admin', 'manager', 'accountant', 'tenant'), async (req, res) => {
    const u = me(res), r = (await pool.query(`SELECT s.id,s.status,s.amount,s.receipt,s.tenant_id,un.property_id FROM stk_requests s LEFT JOIN units un ON un.id=s.unit_id WHERE s.id=$1 AND s.account_id=$2`, [uuid.parse(req.params.id), u.account_id])).rows[0]
    const sc = scopeIds(u)
    if (!r || (u.role === 'tenant' ? r.tenant_id !== u.tenant_id : sc !== null && !sc.includes(r.property_id))) throw new HttpError(404, 'Not found')
    res.json({ id: r.id, status: r.status, amount: r.amount, receipt: r.receipt })
  })
}
