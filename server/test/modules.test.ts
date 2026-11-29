import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import request from 'supertest'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

let pg: EmbeddedPostgres
let api: ReturnType<typeof request>
let db: typeof import('../src/db.js')
const S: Record<string, any> = {}
const PW = 'longenough1'
const auth = (t: string) => ({ Authorization: `Bearer ${t}` })
const mails: { to: string[]; subject: string; text: string }[] = []
const mailer = async (to: string[], subject: string, text: string) => { mails.push({ to, subject, text }) }
const stkCalls: any[] = []
const mpesa = { async stkPush() { return { checkoutRequestId: 'ws_CO_1' } },
  async stkPushFor(c: any, a: any) { if (a.phone.endsWith('0000')) throw new Error('STK push rejected: Bad Request - Invalid CallBackURL'); stkCalls.push({ c, a }); return { checkoutRequestId: 'rent_CO_' + stkCalls.length } },
  async check(c: any) { if (c.consumerKey === 'bad-key') throw new Error('Safaricom did not accept the consumer key and secret (HTTP 400).') },
  async registerC2B(c: any) { if (c.consumerKey === 'bad-key') throw new Error('Safaricom refused the paybill URLs: Invalid ValidationURL') } }
const smsSent: { to: string; message: string }[] = []
const sms = { async send(to: string, message: string) { smsSent.push({ to, message }); return { ok: true, id: 's1' } } }
const files = new Map<string, Buffer>()
const storage = { kind: 'local' as const, async put(k: string, b: Buffer) { files.set(k, b) }, async get(k: string) { const b = files.get(k); if (!b) throw new Error('missing'); return b }, async del(k: string) { files.delete(k) } }
const flush = () => new Promise(r => setTimeout(r, 250))
const ym = (k: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + k, 1)).toISOString().slice(0, 7)
const ymd = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
const get = (tok: string, url: string) => api.get(url).set(auth(tok))
const post = (tok: string, url: string, body: object = {}) => api.post(url).set(auth(tok)).send(body)
const patch = (tok: string, url: string, body: object = {}) => api.patch(url).set(auth(tok)).send(body)
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')

async function register(accountName: string, email: string, extra: object = {}) {
  const r = await api.post('/api/auth/register').send({ accountName, name: 'Admin', email, password: PW, planCode: 'standard', ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.token as string
}
async function accept(token: string, name = 'User') { const a = await api.post('/api/auth/accept-invite').send({ token, name, password: PW }); assert.equal(a.status, 201, JSON.stringify(a.body)); return { token: a.body.token as string, id: (await get(a.body.token, '/api/me')).body.id as string } }
const tokenFor = (email: string) => mails.filter(m => m.to.includes(email)).at(-1)!.text.match(/token=([\w-]+)/)![1]
async function join(admin: string, email: string, role: string, propertyIds: string[] = []) { assert.equal((await post(admin, '/api/invites', { email, role, propertyIds })).status, 201); return accept(tokenFor(email), role) }
async function portal(admin: string, kind: string, entityId: string, email: string) { const r = await post(admin, '/api/portal-invites', { kind, entityId }); assert.equal(r.status, 201, JSON.stringify(r.body)); return accept(tokenFor(email), kind) }
const inv = async (tok: string, q = '') => (await get(tok, `/api/invoices?${q}`)).body as any[]
async function lease(admin: string, unitId: string, tenantId: string, extra: object = {}) {
  const r = await post(admin, '/api/leases', { unitId, tenantId, startDate: ym(-4) + '-01', rentAmount: 20000, depositAmount: 0, dueDay: 5, noticeDays: 30, ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.equal((await post(admin, `/api/leases/${r.body.id}/approve`)).status, 200); return r.body.id as string
}

before(async () => {
  pg = new EmbeddedPostgres({ databaseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rf-pg2-')), user: 'rf', password: 'rf', port: 54351, persistent: false })
  await pg.initialise(); await pg.start(); await pg.createDatabase('rentflow')
  Object.assign(process.env, { DATABASE_URL: 'postgres://rf:rf@localhost:54351/rentflow', JWT_SECRET: 'y'.repeat(40), NODE_ENV: 'test', MPESA_CALLBACK_SECRET: 'cbsecret-123456', APP_URL: 'https://app.test', TZ: 'UTC' })
  db = await import('../src/db.js'); await db.migrate()
  api = request((await import('../src/app.js')).createApp({ mailer, mpesa, sms, storage }))
})
after(async () => { await db.pool.end(); await pg.stop() })

test('setup: owner, property, units, staff, tenants, leases, portal logins', async () => {
  S.A = await register('Acme', 'admin@acme.co')
  S.o1 = (await post(S.A, '/api/owners', { name: 'Mr Kamau', email: 'o1@x.co', mgmtFeePct: 10 })).body.id
  S.p1 = (await post(S.A, '/api/properties', { name: 'Sunrise', owners: [{ ownerId: S.o1, sharePct: 100 }] })).body.id
  for (const [k, rent, dep] of [['u1', 20000, 20000], ['u2', 10000, 0], ['u3', 8000, 20000]] as const) S[k] = (await post(S.A, '/api/units', { propertyId: S.p1, code: k.toUpperCase(), baseRent: rent, depositAmount: dep })).body.id
  S.M = await join(S.A, 'mgr@acme.co', 'manager'); S.G = await join(S.A, 'agent@acme.co', 'agent'); S.K = await join(S.A, 'acct@acme.co', 'accountant')
  for (const [k, n, e] of [['t1', 'Jane Wanjiru', 'jane@x.co'], ['t2', 'Peter Otieno', 'peter@x.co'], ['t3', 'Grace Achieng', 'grace@x.co']]) S[k] = (await post(S.G.token, '/api/tenants', { name: n, phone: k === 't1' ? '0712345678' : '0700000' + k.slice(1) + '00', email: e })).body.id
  S.l1 = await lease(S.A, S.u1, S.t1, { depositAmount: 20000, lateFeeType: 'fixed', lateFeeValue: 500, graceDays: 5 }); S.l2 = await lease(S.A, S.u2, S.t2, { rentAmount: 10000, startDate: ym(-3) + '-01' })
  for (const k of [-3, -2, -1, 0]) await post(S.K.token, '/api/rent-charges/generate', { month: ym(k) })
  const dep = (await inv(S.A, `tenantId=${S.t1}&kind=deposit`))[0]; assert.equal((await post(S.K.token, '/api/payments', { tenantId: S.t1, amount: 20000, method: 'cash', invoiceId: dep.id })).status, 201)
  S.T1 = await portal(S.A, 'tenant', S.t1, 'jane@x.co'); S.T2 = await portal(S.A, 'tenant', S.t2, 'peter@x.co'); S.O1 = await portal(S.A, 'owner', S.o1, 'o1@x.co')
  S.c1 = (await post(S.M.token, '/api/contractors', { name: 'Fix-It Ltd', email: 'fixit@x.co', trade: 'Plumbing' })).body.id; S.C1 = await portal(S.A, 'contractor', S.c1, 'fixit@x.co')
  assert.equal((await patch(S.A, '/api/settings', { ownerApprovalThreshold: 5000, smsEnabled: false })).status, 200)
})

test('maintenance: request, assignment, internal notes, contractor quote, owner approval, completion costs, tenant confirmation', async () => {
  const rq = await post(S.T1.token, '/api/maintenance', { title: 'Leaking kitchen tap', description: 'Drips all night', priority: 'high', category: 'Plumbing' }); assert.equal(rq.status, 201); S.r1 = rq.body.id
  assert.ok((await get(S.A, '/api/notifications')).body.items.some((n: any) => /New maintenance request/.test(n.title)))
  assert.equal((await get(S.T1.token, '/api/maintenance')).body.length, 1); assert.equal((await get(S.T2.token, '/api/maintenance')).body.length, 0); assert.equal((await get(S.T2.token, `/api/maintenance/${S.r1}`)).status, 404)
  assert.equal((await post(S.G.token, `/api/maintenance/${S.r1}/assign`, { assigneeId: S.K.id })).status, 400)              // accountants cannot take requests
  assert.equal((await post(S.G.token, `/api/maintenance/${S.r1}/assign`, { assigneeId: S.G.id })).status, 200); assert.equal((await get(S.A, `/api/maintenance/${S.r1}`)).body.status, 'assigned')
  assert.equal((await post(S.G.token, `/api/maintenance/${S.r1}/comments`, { body: 'Tenant gave the gate code', internal: true })).status, 201); assert.equal((await post(S.G.token, `/api/maintenance/${S.r1}/comments`, { body: 'We will send a plumber' })).status, 201)
  const tview = (await get(S.T1.token, `/api/maintenance/${S.r1}`)).body, sview = (await get(S.A, `/api/maintenance/${S.r1}`)).body
  assert.ok(!JSON.stringify(tview.events).includes('gate code')); assert.ok(JSON.stringify(sview.events).includes('gate code')); assert.equal(tview.work_orders.length, 0)
  assert.equal((await post(S.G.token, `/api/maintenance/${S.r1}/status`, { status: 'closed' })).status, 400)
  const wo = await post(S.G.token, `/api/maintenance/${S.r1}/work-orders`, { contractorId: S.c1 }); assert.equal(wo.status, 201); S.w1 = wo.body.id
  assert.equal((await get(S.C1.token, '/api/work-orders')).body.length, 1); assert.equal((await get(S.C1.token, `/api/maintenance/${S.r1}`)).status, 200); assert.equal((await get(S.C1.token, '/api/properties')).status, 403)
  const q1 = await post(S.C1.token, `/api/work-orders/${S.w1}/quote`, { amount: 3000, note: 'New washer' }); assert.equal(q1.body.approval_required, false)
  assert.equal((await post(S.O1.token, `/api/work-orders/${S.w1}/approve`)).status, 403)                                   // below the limit: the manager decides
  assert.equal((await post(S.M.token, `/api/work-orders/${S.w1}/approve`)).status, 200)
  assert.equal((await post(S.C1.token, `/api/work-orders/${S.w1}/start`)).status, 200); assert.equal((await get(S.T1.token, '/api/maintenance')).body[0].status, 'in_progress')
  assert.equal((await post(S.C1.token, `/api/work-orders/${S.w1}/complete`, { finalCost: 3000, note: 'Done', costBearer: 'tenant' })).status, 200)   // a contractor cannot bill the tenant
  const exp = (await get(S.A, '/api/expenses')).body; assert.equal(exp.length, 1); assert.equal(exp[0].amount, 3000)
  assert.equal((await get(S.T1.token, '/api/maintenance')).body[0].status, 'completed')
  assert.equal((await post(S.T1.token, `/api/maintenance/${S.r1}/confirm`, { fixed: true })).status, 200); assert.equal((await get(S.T1.token, '/api/maintenance')).body[0].status, 'closed')
  // a bigger job: above the owner-approval limit, charged to the tenant (damage)
  const r2 = (await post(S.T1.token, '/api/maintenance', { title: 'Broken window', description: 'Cracked by a ball' })).body.id
  const w2 = (await post(S.G.token, `/api/maintenance/${r2}/work-orders`, { contractorId: S.c1 })).body.id
  assert.equal((await post(S.C1.token, `/api/work-orders/${w2}/quote`, { amount: 8000 })).body.approval_required, true)
  assert.equal((await post(S.M.token, `/api/work-orders/${w2}/approve`)).status, 403); assert.equal((await post(S.O1.token, `/api/work-orders/${w2}/approve`)).status, 200)
  assert.equal((await get(S.O1.token, '/api/work-orders')).body.length, 2)
  await post(S.C1.token, `/api/work-orders/${w2}/start`); assert.equal((await post(S.G.token, `/api/work-orders/${w2}/complete`, { finalCost: 8000, costBearer: 'tenant' })).status, 200)
  assert.ok((await inv(S.A, `tenantId=${S.t1}&kind=other`)).some(i => i.total === 8000)); assert.equal((await get(S.A, '/api/expenses')).body.length, 1)
  assert.equal((await post(S.T1.token, `/api/maintenance/${r2}/confirm`, { fixed: false, note: 'Still cracked' })).status, 200); assert.equal((await get(S.A, `/api/maintenance/${r2}`)).body.status, 'in_progress')
  // overdue requests are noticed and blamed on whoever held them
  const r3 = (await post(S.T2.token, '/api/maintenance', { title: 'No power in bedroom', description: 'Sockets dead', priority: 'urgent' })).body.id
  await post(S.G.token, `/api/maintenance/${r3}/assign`, { assigneeId: S.G.id }); await db.pool.query("UPDATE maintenance_requests SET resolve_due=now()-interval '2 hours', response_due=now()-interval '3 hours' WHERE id=$1", [r3])
  const an = (await get(S.A, '/api/maintenance/analytics')).body; assert.ok(an.breached >= 1); assert.ok(an.by_staff.some((s: any) => s.missed_resolution >= 1)); assert.equal(an.by_status.find((x: any) => x.status === 'closed').n, 1)
  assert.ok((await get(S.A, '/api/notifications')).body.items.some((n: any) => /Overdue/.test(n.title)))
})

test('inspections compare move-in with move-out; deposit settlement applies arrears and damage, refunds the rest once', async () => {
  S.l3 = await lease(S.A, S.u3, S.t3, { rentAmount: 8000, depositAmount: 20000, startDate: ym(0) + '-01' }); await post(S.K.token, '/api/rent-charges/generate', { month: ym(0) })
  const dep = (await inv(S.A, `tenantId=${S.t3}&kind=deposit`))[0]; await post(S.K.token, '/api/payments', { tenantId: S.t3, amount: 20000, method: 'cash', invoiceId: dep.id })
  const mi = await post(S.G.token, '/api/inspections', { unitId: S.u3, leaseId: S.l3, kind: 'move_in', inspectedOn: ymd(-1), keysCount: 3, items: [{ area: 'Bedroom', item: 'Door', condition: 'good' }, { area: 'Kitchen', item: 'Sink', condition: 'good' }] })
  assert.equal((await post(S.G.token, `/api/inspections/${mi.body.id}/complete`)).status, 200); assert.equal((await put(S.G.token, `/api/inspections/${mi.body.id}/items`, { items: [] })).status, 400)
  const mo = await post(S.G.token, '/api/inspections', { unitId: S.u3, leaseId: S.l3, kind: 'move_out', inspectedOn: ymd(0), keysCount: 2, items: [{ area: 'Bedroom', item: 'Door', condition: 'damaged', repairCost: 3000, note: 'Kicked in' }, { area: 'Kitchen', item: 'Sink', condition: 'good' }] })
  await post(S.G.token, `/api/inspections/${mo.body.id}/complete`)
  const cmp = (await get(S.G.token, `/api/inspections/${mo.body.id}/compare`)).body; assert.equal(cmp.worse, 1); assert.equal(cmp.repair_total, 3000); assert.equal(cmp.keys_out, 2); assert.equal(cmp.move_in.keys, 3)
  assert.equal((await post(S.G.token, `/api/inspections/${mo.body.id}/acknowledge`, {})).status, 400); assert.equal((await post(S.G.token, `/api/inspections/${mo.body.id}/acknowledge`, { name: 'Grace Achieng' })).status, 200)
  assert.equal((await post(S.A, `/api/leases/${S.l3}/settlement`, {})).status, 400)                                                  // lease must be ended first
  await post(S.A, `/api/leases/${S.l3}/end`, { endedOn: ymd(0), reason: 'Tenant moved out' })
  const pv = (await get(S.A, `/api/leases/${S.l3}/settlement`)).body; assert.equal(pv.deposit.held, 20000); assert.equal(pv.owed, 8000); assert.equal(pv.suggested_damage, 3000); assert.equal(pv.suggested_refund, 9000)
  assert.equal((await post(S.G.token, `/api/leases/${S.l3}/settlement`, {})).status, 403)
  assert.equal((await post(S.A, `/api/leases/${S.l3}/settlement`, { deductions: [{ description: 'Too much', amount: 50000 }] })).status, 400)
  const st = await post(S.A, `/api/leases/${S.l3}/settlement`, { deductions: [{ description: 'Damaged bedroom door', amount: 3000 }], refundMethod: 'mpesa' }); assert.equal(st.status, 201); assert.equal(st.body.applied, 11000); assert.equal(st.body.refund, 9000)
  assert.equal((await inv(S.A, `tenantId=${S.t3}&status=open`)).length, 0); assert.equal((await get(S.A, `/api/leases/${S.l3}/deposit`)).body.held, 0)
  assert.equal((await post(S.A, `/api/leases/${S.l3}/settlement`, {})).status, 409)
  const rf = (await get(S.K.token, '/api/refunds')).body.find((r: any) => r.kind === 'deposit'); assert.equal(rf.amount, 9000)
  assert.equal((await post(S.M.token, `/api/refunds/${rf.id}/approve`)).status, 200); assert.equal((await post(S.K.token, `/api/refunds/${rf.id}/pay`, { reference: 'MPESA-REF-1' })).status, 200)
  await post(S.A, `/api/leases/${S.l2}/end`, { endedOn: ymd(0), reason: 'Left' }); const sf = await post(S.A, `/api/leases/${S.l2}/settlement`, {}); assert.equal(sf.status, 400)   // arrears 40,000 but no deposit held
  // restore the unit for later tests
  S.l2 = await lease(S.A, S.u2, S.t2, { rentAmount: 10000, startDate: ymd(0) })
})
const put = (tok: string, url: string, body: object = {}) => api.put(url).set(auth(tok)).send(body)

test('arrears bands, promises, reminders (sent once), WhatsApp link, escalations', async () => {
  const ar = (await get(S.K.token, '/api/arrears')).body; const row = ar.rows.find((r: any) => r.tenant === 'Jane Wanjiru'); assert.ok(row); assert.ok(Number(row.d31_60) + Number(row.d61_90) + Number(row.d1_30) > 0); assert.ok(ar.totals.total >= Number(row.total))
  assert.equal((await post(S.G.token, '/api/promises', { tenantId: S.t1, promisedOn: ymd(5), amount: 10000, note: 'Pays on Friday' })).status, 201); assert.equal((await get(S.G.token, `/api/promises?tenantId=${S.t1}`)).body[0].status, 'pending')
  await db.pool.query("UPDATE payment_promises SET promised_on=current_date-2")
  assert.equal((await get(S.G.token, `/api/promises?tenantId=${S.t1}`)).body[0].status, 'broken')
  const ids = (await inv(S.A, `tenantId=${S.t1}&kind=rent&overdue=1`)).slice(0, 2).map(i => i.id)
  assert.equal((await post(S.G.token, '/api/reminders/send', { invoiceIds: ids, channel: 'email' })).status, 403)
  const sent = (await post(S.K.token, '/api/reminders/send', { invoiceIds: ids, channel: 'email' })).body.results; assert.ok(sent.every((r: any) => r.ok)); await flush(); assert.ok(mails.some(m => /Rent reminder/.test(m.subject) && m.text.includes('overdue') && m.text.includes('SUNU1')))
  assert.equal((await post(S.K.token, '/api/reminders/send', { invoiceIds: ids, channel: 'sms' })).body.results[0].ok, false)
  const wa = (await get(S.K.token, `/api/reminders/whatsapp?invoiceId=${ids[0]}`)).body; assert.ok(wa.url.startsWith('https://wa.me/254712345678?text=')); assert.ok(wa.text.includes('Jane Wanjiru'))
  await post(S.K.token, '/api/invoices', { tenantId: S.t1, unitId: S.u1, dueDate: ymd(3), lines: [{ description: 'Parking', amount: 1000 }] })
  const run1 = (await post(S.M.token, '/api/reminders/run')).body; assert.ok(run1.sent >= 1); assert.ok(run1.escalated >= 1)
  assert.ok(mails.some(m => m.to.includes('jane@x.co') && /due on/.test(m.text))); const run2 = (await post(S.M.token, '/api/reminders/run')).body; assert.equal(run2.sent, 0); assert.equal(run2.escalated, 0)
  const esc = (await get(S.M.token, '/api/escalations')).body; assert.ok(esc.length >= 1); assert.equal((await post(S.M.token, `/api/escalations/${esc[0].id}/resolve`, { note: 'Called the tenant' })).status, 200)
  assert.ok((await get(S.T1.token, '/api/notifications')).body.items.some((n: any) => /overdue|due soon/i.test(n.title)))
})

test('M-Pesa rent payments: setup, honest errors, STK prompt and callback, paybill confirmation, duplicates and bad secrets', async () => {
  assert.equal((await get(S.A, '/api/settings/mpesa')).body.configured, false)
  const cfg = { env: 'sandbox', shortcode: '174379', txType: 'CustomerPayBillOnline', consumerKey: 'key-abcdef', consumerSecret: 'secret-abcdef', passkey: 'passkey-abcdefghijklmnopqrstuvwxyz' }
  assert.equal((await api.put('/api/settings/mpesa').set(auth(S.A)).send({ ...cfg, shortcode: '12' })).status, 400); assert.equal((await api.put('/api/settings/mpesa').set(auth(S.M.token)).send(cfg)).status, 403)
  assert.equal((await post(S.K.token, '/api/pay/stk', { tenantId: S.t1, phone: '0712345678', amount: 100 })).status, 400)            // not set up yet
  assert.equal((await api.put('/api/settings/mpesa').set(auth(S.A)).send(cfg)).status, 200)
  const g = (await get(S.A, '/api/settings/mpesa')).body; assert.equal(g.configured, true); assert.ok(!JSON.stringify(g).includes('key-abcdef') && !JSON.stringify(g).includes('passkey-')); assert.ok(g.urls.stk.includes('/api/pay-hook/') && !/mpesa/i.test(g.urls.stk))
  assert.ok(!(await db.pool.query('SELECT consumer_key_enc FROM mpesa_settings')).rows[0].consumer_key_enc.includes('key-abcdef'))
  assert.equal((await post(S.A, '/api/settings/mpesa/test')).status, 200)
  await api.put('/api/settings/mpesa').set(auth(S.A)).send({ ...cfg, consumerKey: 'bad-key' }); const bad = await post(S.A, '/api/settings/mpesa/test'); assert.equal(bad.status, 502); assert.match(bad.body.error, /consumer key/)
  assert.equal((await post(S.A, '/api/settings/mpesa/register-c2b')).status, 502); await api.put('/api/settings/mpesa').set(auth(S.A)).send({ ...cfg, consumerKey: 'key-abcdef' }); assert.equal((await post(S.A, '/api/settings/mpesa/register-c2b')).status, 200)
  assert.ok((await get(S.A, '/api/settings/mpesa')).body.c2b_registered_at)
  const secret = g.urls.stk.split('/').pop()
  // prompt to a phone
  assert.equal((await post(S.K.token, '/api/pay/stk', { tenantId: S.t1, phone: '0712000000', amount: 100 })).status, 502)             // Safaricom's reason is shown
  process.env.APP_URL = 'http://localhost:4000'; const http = await post(S.K.token, '/api/pay/stk', { tenantId: S.t1, phone: '0712345678', amount: 100 }); assert.equal(http.status, 400); assert.match(http.body.error, /https/); process.env.APP_URL = 'https://app.test'
  const before = (await inv(S.A, `tenantId=${S.t1}&status=open`)).reduce((a, i) => a + i.balance, 0)
  const s1 = await post(S.K.token, '/api/pay/stk', { tenantId: S.t1, phone: '0712345678', amount: 21500 }); assert.equal(s1.status, 201); assert.equal(stkCalls.at(-1).a.ref, 'SUNU1'); assert.ok(stkCalls.at(-1).a.callbackUrl.endsWith(secret))
  assert.equal((await get(S.A, `/api/pay/stk/${s1.body.id}`)).body.status, 'pending')
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'rent_CO_' + stkCalls.length, ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 21500 }, { Name: 'MpesaReceiptNumber', Value: 'RCP123ABC' }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } }
  assert.equal((await api.post('/api/pay-hook/stk/wrong-secret').send(cb)).status, 404)
  assert.equal((await api.post(`/api/pay-hook/stk/${secret}`).send(cb)).status, 200); await flush()
  assert.equal((await get(S.A, `/api/pay/stk/${s1.body.id}`)).body.status, 'paid'); assert.equal((await get(S.A, `/api/pay/stk/${s1.body.id}`)).body.receipt, 'RCP123ABC')
  assert.equal((await api.post(`/api/pay-hook/stk/${secret}`).send(cb)).status, 200)                                                  // Safaricom may repeat a callback
  const pays = (await get(S.A, `/api/payments?q=RCP123ABC`)).body; assert.equal(pays.length, 1); assert.equal(pays[0].status, 'allocated'); assert.equal(pays[0].source, 'stk')
  assert.equal((await inv(S.A, `tenantId=${S.t1}&status=open`)).reduce((a, i) => a + i.balance, 0), before - 21500)
  const s2 = await post(S.K.token, '/api/pay/stk', { tenantId: S.t1, phone: '0712345678', amount: 500 }); await api.post(`/api/pay-hook/stk/${secret}`).send({ Body: { stkCallback: { CheckoutRequestID: 'rent_CO_' + stkCalls.length, ResultCode: 1032, ResultDesc: 'Request cancelled by user' } } })
  assert.equal((await get(S.A, `/api/pay/stk/${s2.body.id}`)).body.status, 'failed'); assert.equal((await get(S.A, '/api/payments?q=RCP')).body.length, 1)
  await api.post(`/api/pay-hook/stk/${secret}`).send({ Body: { stkCallback: { CheckoutRequestID: 'unknown', ResultCode: 0 } } })
  // tenant paying for themselves; cannot see someone else's prompt
  const ts = await post(S.T1.token, '/api/pay/stk', { tenantId: S.t2, phone: '0712345678', amount: 200 }); assert.equal(ts.status, 201); assert.equal((await db.pool.query('SELECT tenant_id FROM stk_requests WHERE id=$1', [ts.body.id])).rows[0].tenant_id, S.t1)
  assert.equal((await get(S.T2.token, `/api/pay/stk/${ts.body.id}`)).status, 404)
  // tenants who pay the paybill by hand quoting their unit number
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '120000'
  const c2b = { TransID: 'C2B1AAA', TransAmount: '10000.00', BillRefNumber: 'sunu2', MSISDN: 'a1b2c3hash', TransTime: stamp, FirstName: 'Peter' }
  assert.equal((await api.post('/api/pay-hook/c2b-check/nope').send(c2b)).status, 404); assert.equal((await api.post(`/api/pay-hook/c2b-check/${secret}`).send(c2b)).body.ResultCode, '0')
  assert.equal((await api.post(`/api/pay-hook/c2b-confirm/${secret}`).send(c2b)).status, 200); assert.equal((await api.post(`/api/pay-hook/c2b-confirm/${secret}`).send(c2b)).status, 200)
  const cp = (await get(S.A, '/api/payments?q=C2B1AAA')).body; assert.equal(cp.length, 1); assert.equal(cp[0].tenant, 'Peter Otieno'); assert.equal(cp[0].source, 'c2b')
  await api.post(`/api/pay-hook/c2b-confirm/${secret}`).send({ ...c2b, TransID: 'C2B2BBB', BillRefNumber: 'WRONGREF', TransAmount: '300' })
  const un = (await get(S.K.token, '/api/payments/unallocated')).body; assert.ok(un.some((p: any) => p.reference === 'C2B2BBB'))   // never lost, waits for a person
})

test('reports: owner statement maths, payouts, expenses, dashboard, CSV exports, owner portal', async () => {
  const B = await register('Beta Estates', 'b@beta.co')
  const oa = (await post(B, '/api/owners', { name: 'Owner A', email: 'oa@x.co', mgmtFeePct: 10 })).body.id, ob = (await post(B, '/api/owners', { name: 'Owner B', mgmtFeePct: 5 })).body.id
  const p = (await post(B, '/api/properties', { name: 'Beta Court', value: 12000000, owners: [{ ownerId: oa, sharePct: 60 }, { ownerId: ob, sharePct: 40 }] })).body.id
  const u = (await post(B, '/api/units', { propertyId: p, code: 'B1', baseRent: 10000 })).body.id
  const t = (await post(B, '/api/tenants', { name: '=1+1', phone: '0711111111' })).body.id; await lease(B, u, t, { rentAmount: 10000, startDate: ym(0) + '-01' })
  await post(B, '/api/rent-charges/generate', { month: ym(0) }); assert.equal((await post(B, '/api/payments', { tenantId: t, amount: 10000, method: 'cash' })).status, 201)
  assert.equal((await post(B, '/api/expenses', { propertyId: p, category: 'Security', amount: 2000, spentOn: ymd(0), vendor: 'Guards Ltd' })).status, 201)
  const from = ym(0) + '-01', to = ymd(0)
  const a = (await get(B, `/api/reports/owner-statement?ownerId=${oa}&from=${from}&to=${to}`)).body; assert.deepEqual([a.rows[0].collected, a.rows[0].owner_collected, a.rows[0].owner_expenses, a.rows[0].fee, a.rows[0].net], [10000, 6000, 1200, 600, 4200])
  const b = (await get(B, `/api/reports/owner-statement?ownerId=${ob}&from=${from}&to=${to}`)).body; assert.deepEqual([b.rows[0].owner_collected, b.rows[0].owner_expenses, b.rows[0].fee, b.rows[0].net], [4000, 800, 200, 3000])
  assert.equal((await post(B, '/api/owner-payouts', { ownerId: oa, periodFrom: from, periodTo: to, amount: 4200, method: 'bank', reference: 'PAY1', paidOn: ymd(0) })).status, 201)
  assert.equal((await get(B, `/api/reports/owner-statement?ownerId=${oa}&from=${from}&to=${to}`)).body.paid_in_period, 4200)
  const d = (await get(B, '/api/dashboard')).body; assert.equal(d.units, 1); assert.equal(d.occupied, 1); assert.equal(d.occupancy_pct, 100); assert.equal(d.month.collected, 10000); assert.equal(d.trend.length, 6); assert.equal(d.arrears.total, 0)
  const OA = await portal(B, 'owner', oa, 'oa@x.co'); const os = (await get(OA.token, `/api/reports/owner-statement?ownerId=${ob}`)).body; assert.equal(os.owner, 'Owner A')   // an owner only ever sees their own
  assert.equal((await get(OA.token, '/api/dashboard')).body.units, 1); assert.equal((await get(OA.token, '/api/tenants')).status, 403); assert.equal((await post(OA.token, '/api/expenses', { propertyId: p, category: 'x', amount: 1, spentOn: ymd(0) })).status, 403)
  const csv = await get(B, '/api/export/invoices'); assert.match(csv.headers['content-type'], /text\/csv/); assert.match(csv.headers['content-disposition'], /attachment/); assert.ok(csv.text.includes("'=1+1")); assert.ok(!csv.text.includes(',=1+1'))
  const G2 = await join(B, 'ag@beta.co', 'agent'); assert.equal((await get(G2.token, '/api/export/invoices')).status, 403)
  assert.equal((await get(B, '/api/export/rent-roll')).status, 200); assert.equal((await get(B, '/api/export/nothing')).status, 404)
  const rr = (await get(B, '/api/reports/rent-roll')).body; assert.equal(rr[0].rent, 10000); assert.equal(rr[0].balance, 0)
  const dash = (await get(S.A, '/api/dashboard')).body; assert.ok(dash.units >= 3 && dash.arrears.total > 0 && dash.maintenance.open >= 1)
})

test('documents: type checks, who can see what, sensitive files, storage', async () => {
  const up = (tok: string, f: Record<string, string>, buf: Buffer = PDF, name = 'a.pdf') => { let r = api.post('/api/documents').set(auth(tok)); for (const [k, v] of Object.entries(f)) r = r.field(k, v); return r.attach('file', buf, { filename: name, contentType: 'application/pdf' }) }
  const d1 = await up(S.G.token, { entityType: 'lease', entityId: S.l1, visibleTo: 'staff,tenant', name: 'Signed lease' }); assert.equal(d1.status, 201)
  assert.equal((await up(S.G.token, { entityType: 'lease', entityId: S.l1 }, Buffer.from('MZ\x90\x00 evil program'), 'virus.pdf')).status, 400)
  assert.equal((await up(S.G.token, { entityType: 'lease', entityId: S.l1 }, Buffer.concat([PDF, Buffer.alloc(11 * 1024 * 1024)]))).status, 400)
  assert.equal((await get(S.T1.token, `/api/documents?entityType=lease&entityId=${S.l1}`)).body.length, 1); assert.equal((await get(S.T2.token, `/api/documents?entityType=lease&entityId=${S.l1}`)).body.length, 0); assert.equal((await get(S.T2.token, `/api/documents/${d1.body.id}/download`)).status, 404)
  const dl = await get(S.T1.token, `/api/documents/${d1.body.id}/download`); assert.equal(dl.status, 200); assert.equal(dl.headers['x-content-type-options'], 'nosniff'); assert.match(dl.headers['content-disposition'], /attachment/); assert.equal(dl.headers['content-type'], 'application/pdf')
  const hidden = await up(S.G.token, { entityType: 'lease', entityId: S.l1, visibleTo: 'staff', name: 'Internal note' }); assert.equal((await get(S.T1.token, `/api/documents?entityType=lease&entityId=${S.l1}`)).body.length, 1)
  assert.equal((await get(S.T1.token, `/api/documents/${hidden.body.id}/download`)).status, 404)
  const sens = await up(S.G.token, { entityType: 'tenant', entityId: S.t1, sensitive: 'true', name: 'ID copy' }); assert.equal(sens.status, 201)
  assert.equal((await get(S.G.token, `/api/documents/${sens.body.id}/download`)).status, 404); assert.equal((await get(S.M.token, `/api/documents/${sens.body.id}/download`)).status, 200)
  assert.ok((await get(S.A, '/api/audit')).body.some((l: any) => l.action === 'document.download_sensitive'))
  assert.equal((await up(S.T1.token, { entityType: 'lease', entityId: S.l1 })).status, 403); assert.equal((await up(S.T1.token, { entityType: 'maintenance_request', entityId: S.r1 }, PDF, 'photo.pdf')).status, 201)
  assert.equal((await up(S.T2.token, { entityType: 'maintenance_request', entityId: S.r1 })).status, 403)
  const other = await register('Other Co', 'o@other.co'); assert.equal((await get(other, `/api/documents/${d1.body.id}/download`)).status, 404)
  const before = files.size; assert.equal((await api.delete(`/api/documents/${d1.body.id}`).set(auth(S.M.token))).status, 200); assert.equal(files.size, before - 1); assert.equal((await api.delete(`/api/documents/${hidden.body.id}`).set(auth(S.G.token))).status, 403)
})

test('notices need proper notice for rent increases; messages between tenant and staff', async () => {
  const n = (b: object) => post(S.G.token, '/api/notices', { scope: 'tenant', scopeId: S.t1, kind: 'rent_increase', title: 'Rent review', body: 'Rent goes up by 10%', ...b })
  assert.equal((await n({})).status, 400); const short = await n({ effectiveOn: ymd(10) }); assert.equal(short.status, 400); assert.match(short.body.error, /Not enough notice/)
  assert.equal((await n({ effectiveOn: ymd(45) })).status, 201); const forced = await n({ effectiveOn: ymd(10), force: true }); assert.equal(forced.status, 201); assert.equal(forced.body.recipients, 1)
  await flush(); assert.ok(mails.some(m => m.to.includes('jane@x.co') && m.subject === 'Rent review')); assert.equal((await get(S.T1.token, '/api/portal/notices')).body.length >= 1, true); assert.equal((await get(S.T2.token, '/api/portal/notices')).body.length, 0)
  assert.equal((await post(S.G.token, '/api/notices', { scope: 'all', title: 'Water cut', body: 'Water off Saturday 9am to 1pm' })).body.recipients, 2)
  assert.equal((await post(S.T1.token, '/api/portal/messages', { body: 'Can I pay on the 10th?' })).status, 201)
  assert.equal((await get(S.G.token, '/api/messages')).body[0].unread, 1); assert.equal((await get(S.G.token, `/api/messages/${S.t1}`)).body.messages.length, 1); assert.equal((await get(S.G.token, '/api/messages')).body[0].unread, 0)
  assert.equal((await post(S.G.token, `/api/messages/${S.t1}`, { body: 'Yes, until the 10th.' })).status, 201); assert.equal((await get(S.T1.token, '/api/portal/messages')).body.length, 2); assert.equal((await get(S.T2.token, '/api/portal/messages')).body.length, 0)
})

test('tenant portal view, data-protection requests, erasure, demo workspace and daily jobs', async () => {
  const p = (await get(S.T1.token, '/api/portal/tenant')).body; assert.equal(p.lease.unit, 'U1'); assert.equal(p.pay.shortcode, '174379'); assert.equal(p.pay.account_ref, 'SUNU1'); assert.ok(p.balance.due > 0); assert.ok(p.open_invoices.length > 0)
  assert.equal((await get(S.T1.token, '/api/portal/statement')).status, 200); assert.ok(JSON.stringify((await get(S.T1.token, '/api/portal/invoices')).body).includes('Rent'))
  assert.equal((await post(S.T1.token, '/api/portal/accept-notice')).status, 200)
  const dsr = await post(S.T1.token, '/api/portal/dsr', { kind: 'access', detail: 'Send me my data' }); assert.equal(dsr.status, 201)
  assert.equal((await get(S.G.token, '/api/dsr')).status, 403); assert.equal((await get(S.M.token, '/api/dsr')).body[0].kind, 'access'); assert.equal((await patch(S.M.token, `/api/dsr/${dsr.body.id}`, { status: 'done', response: 'Sent by email' })).status, 200)
  const ex = (await get(S.M.token, `/api/tenants/${S.t1}/export`)).body; assert.ok(ex.invoices.length > 0 && ex.profile.name === 'Jane Wanjiru')
  assert.equal((await post(S.A, `/api/tenants/${S.t1}/erase`, { confirm: true })).status, 400)                                       // active lease
  assert.equal((await post(S.A, `/api/tenants/${S.t3}/erase`, { confirm: true })).status, 200)
  const er = (await get(S.A, `/api/tenants/${S.t3}`)).body; assert.equal(er.name, 'Erased tenant'); assert.equal(er.phone, null); assert.ok((await inv(S.A, `tenantId=${S.t3}`)).length > 0)   // money records stay, personal details go
  const demo = await api.post('/api/auth/register').send({ accountName: 'Try Me', name: 'Visitor', email: 'demo@try.co', password: PW, demo: true }); assert.equal(demo.status, 201)
  const props = (await get(demo.body.token, '/api/properties')).body; assert.ok(props[0].name.includes('(Demo)')); assert.equal(props[0].units, 6); assert.equal((await get(demo.body.token, '/api/me')).body.sub.demo, true)
  const dd = (await get(demo.body.token, '/api/dashboard')).body; assert.ok(dd.arrears.total > 0); assert.equal((await get(demo.body.token, '/api/maintenance')).body.length, 1)
  assert.equal((await patch(S.A, '/api/settings', { autoInvoices: true, autoLateFees: true })).status, 200)
  const j1 = (await post(S.A, '/api/jobs/run')).body; assert.ok(j1.invoices >= 0); const before = (await inv(S.A, 'limit=1000')).length; await post(S.A, '/api/jobs/run'); assert.equal((await inv(S.A, 'limit=1000')).length, before)   // running twice never double-bills
  assert.equal((await patch(S.A, '/api/settings', { reminderOverdueDays: [0] })).status, 400)
  assert.equal((await put(S.A, '/api/sla/urgent', { responseMin: 60, resolveMin: 30 })).status, 400); assert.equal((await put(S.A, '/api/sla/urgent', { responseMin: 30, resolveMin: 600 })).status, 200)
  assert.equal((await get(S.A, '/api/settings')).body.storage.durable, false)
  const stt = await post(S.A, '/api/settings/storage/test'); assert.equal(stt.status, 200); assert.equal(stt.body.ok, true); assert.equal((await post(S.M.token, '/api/settings/storage/test')).status, 403)   // saves, reads back and deletes a test file
})
