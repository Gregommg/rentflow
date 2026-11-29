import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import request from 'supertest'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { totpAt } from '../src/totp.js'

let pg: EmbeddedPostgres
let api: ReturnType<typeof request>
let db: typeof import('../src/db.js')
const S: Record<string, any> = {}
const PW = 'longenough1'
const auth = (t: string) => ({ Authorization: `Bearer ${t}` })
const mails: { to: string[]; subject: string; text: string }[] = []
let mailFail = false
const mailer = async (to: string[], subject: string, text: string) => { if (mailFail) throw new Error('SMTP connect timeout'); mails.push({ to, subject, text }) }
const mpesa = { async stkPush() { return { checkoutRequestId: 'ws_CO_1' } }, async stkPushFor() { return { checkoutRequestId: 'rent_CO_1' } }, async check() {}, async registerC2B() {} }
const sms = { async send() { return { ok: true, id: 'sms1' } } }
const files = new Map<string, Buffer>()
const storage = { kind: 'local' as const, async put(k: string, b: Buffer) { files.set(k, b) }, async get(k: string) { const b = files.get(k); if (!b) throw new Error('missing'); return b }, async del(k: string) { files.delete(k) } }
const flush = () => new Promise(r => setTimeout(r, 200))
const ym = (k: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + k, 1)).toISOString().slice(0, 7)
const ymd = (offsetDays: number) => new Date(Date.now() + offsetDays * 864e5).toISOString().slice(0, 10)
const login = (email: string, password = PW) => api.post('/api/auth/login').send({ email, password })
const cookieOf = (r: any) => (r.headers['set-cookie'] as string[])[0].split(';')[0]
const get = (tok: string, url: string) => api.get(url).set(auth(tok))
const post = (tok: string, url: string, body: object = {}) => api.post(url).set(auth(tok)).send(body)
const patch = (tok: string, url: string, body: object = {}) => api.patch(url).set(auth(tok)).send(body)

async function register(accountName: string, email: string, planCode?: string) {
  const r = await api.post('/api/auth/register').send({ accountName, name: 'Admin', email, password: PW, ...(planCode ? { planCode } : {}) })
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.token as string
}
async function accept(token: string, name = 'User') {
  const a = await api.post('/api/auth/accept-invite').send({ token, name, password: PW }); assert.equal(a.status, 201, JSON.stringify(a.body))
  return { token: a.body.token as string, id: (await get(a.body.token, '/api/me')).body.id as string }
}
const tokenFor = (email: string) => mails.filter(m => m.to.includes(email)).at(-1)!.text.match(/token=([\w-]+)/)![1]
async function join(admin: string, email: string, role: string, propertyIds: string[] = []) {
  const r = await post(admin, '/api/invites', { email, role, propertyIds }); assert.equal(r.status, 201, JSON.stringify(r.body)); return accept(tokenFor(email), role)
}
async function portal(admin: string, kind: string, entityId: string, email: string) {
  const r = await post(admin, '/api/portal-invites', { kind, entityId }); assert.equal(r.status, 201, JSON.stringify(r.body)); return accept(tokenFor(email), kind)
}
const inv = async (tok: string, q = '') => (await get(tok, `/api/invoices?${q}`)).body as any[]
const balance = async (tok: string, tenantId: string) => (await get(tok, `/api/tenants/${tenantId}`)).body.balance

before(async () => {
  pg = new EmbeddedPostgres({ databaseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rf-pg-')), user: 'rf', password: 'rf', port: 54350, persistent: false })
  await pg.initialise(); await pg.start(); await pg.createDatabase('rentflow')
  Object.assign(process.env, { DATABASE_URL: 'postgres://rf:rf@localhost:54350/rentflow', JWT_SECRET: 'x'.repeat(40), NODE_ENV: 'test', MPESA_CALLBACK_SECRET: 'cbsecret-123456', APP_URL: 'https://app.test', TZ: 'UTC' })
  db = await import('../src/db.js'); await db.migrate()
  api = request((await import('../src/app.js')).createApp({ mailer, mpesa, sms, storage }))
})
after(async () => { await db.pool.end(); await pg.stop() })

test('accounts, sign-in, sessions and plans', async () => {
  const bad = (b: object) => api.post('/api/auth/register').send({ accountName: 'X', name: 'X', email: 'x@x.co', password: PW, ...b })
  assert.equal((await bad({ planCode: 'nope' })).status, 400); assert.equal((await bad({ password: 'short' })).status, 400)
  S.A = await register('Acme Properties', 'admin@acme.co', 'standard'); S.B = await register('Other Landlord', 'b@b.co', 'starter')
  assert.equal((await bad({ email: 'admin@acme.co' })).status, 409)
  assert.equal((await get(S.A, '/api/me')).body.sub.state, 'trialing')
  assert.equal((await login('admin@acme.co', 'wrong-password')).status, 401); assert.equal((await api.get('/api/properties')).status, 401)
  const cookie = cookieOf(await login('admin@acme.co'))
  const r = await api.post('/api/auth/refresh').set('Cookie', cookie); assert.equal(r.status, 200)
  await api.post('/api/auth/logout').set('Cookie', cookie); assert.equal((await api.post('/api/auth/refresh').set('Cookie', cookie)).status, 401)
  assert.equal((await post(S.A, '/api/invites', { email: 'x@acme.co', role: 'admin' })).status, 400)
})

test('owners and properties: shares add up, sensitive details encrypted and revealed only on request', async () => {
  const o1 = await post(S.A, '/api/owners', { name: 'Mr Kamau', email: 'kamau@owner.co', kraPin: 'A123456789Z', bankDetails: 'KCB 1234567890', mgmtFeePct: 10 }); assert.equal(o1.status, 201); S.o1 = o1.body.id
  S.o2 = (await post(S.A, '/api/owners', { name: 'Mrs Njeri', email: 'njeri@owner.co', mgmtFeePct: 8 })).body.id
  assert.equal((await post(S.A, '/api/owners', { name: 'Bad', kraPin: 'nope' })).status, 400)
  const raw = (await db.pool.query('SELECT kra_pin_enc,bank_details_enc FROM owners WHERE id=$1', [S.o1])).rows[0]; assert.ok(!raw.kra_pin_enc.includes('A123456789Z') && !raw.bank_details_enc.includes('KCB'))
  assert.ok(!JSON.stringify((await get(S.A, '/api/owners')).body).includes('A123456789Z'))
  assert.equal((await post(S.A, `/api/owners/${S.o1}/reveal`)).body.kraPin, 'A123456789Z')
  assert.ok((await get(S.A, '/api/audit')).body.some((l: any) => l.action === 'owner.reveal'))
  S.p1 = (await post(S.A, '/api/properties', { name: 'Sunrise Apartments', owners: [{ ownerId: S.o1, sharePct: 60 }, { ownerId: S.o2, sharePct: 40 }] })).body.id
  assert.equal((await post(S.A, '/api/properties', { name: 'Bad shares', owners: [{ ownerId: S.o1, sharePct: 60 }, { ownerId: S.o2, sharePct: 30 }] })).status, 400)
  S.p2 = (await post(S.A, '/api/properties', { name: 'Lakeview Court', owners: [{ ownerId: S.o1, sharePct: 100 }] })).body.id
  assert.equal((await post(S.A, '/api/properties', { name: 'Sunrise Apartments' })).status, 409)
  const unit = (p: string, code: string, extra: object = {}) => post(S.A, '/api/units', { propertyId: p, code, baseRent: 20000, depositAmount: 20000, ...extra })
  const a1 = await unit(S.p1, 'A1'); assert.equal(a1.status, 201); assert.equal(a1.body.pay_ref, 'SUNA1'); S.a1 = a1.body.id
  S.a2 = (await unit(S.p1, 'A2', { baseRent: 10000, depositAmount: 10000 })).body.id; S.b1 = (await unit(S.p2, 'B1', { baseRent: 30000, depositAmount: 30000 })).body.id
  assert.equal((await unit(S.p1, 'A1')).status, 409); assert.equal((await unit(S.p2, 'X', { payRef: 'sun-a1' })).status, 409)
  assert.equal((await api.put(`/api/properties/${S.p1}/utility-rates`).set(auth(S.A)).send({ kind: 'water', rate: 150, fixedCharge: 100 })).status, 200)
})

test('staff roles and property scope', async () => {
  S.M = await join(S.A, 'manager@acme.co', 'manager', [S.p1]); S.G = await join(S.A, 'agent@acme.co', 'agent'); S.K = await join(S.A, 'acct@acme.co', 'accountant')
  assert.equal((await post(S.M.token, '/api/invites', { email: 'z@acme.co', role: 'agent' })).status, 403)
  assert.equal((await post(S.K.token, '/api/units', { propertyId: S.p1, code: 'Z9' })).status, 403)
  assert.deepEqual((await get(S.M.token, '/api/properties')).body.map((p: any) => p.name), ['Sunrise Apartments'])
  assert.deepEqual((await get(S.M.token, '/api/units')).body.map((u: any) => u.code).sort(), ['A1', 'A2'])
  assert.equal((await get(S.M.token, `/api/units/${S.b1}`)).status, 403)
  const x = await register('Rival Co', 'r@rival.co', 'standard'); assert.equal((await get(x, `/api/properties/${S.p1}`)).status, 404)
})

test('tenants: consent before screening, ID encrypted and revealed only on request', async () => {
  const t1 = await post(S.G.token, '/api/tenants', { name: 'Jane Wanjiru', phone: '0712000001', email: 'jane@x.co', idType: 'national_id', idNumber: '12345678', consent: { given: true, purpose: 'Tenancy administration' } }); S.t1 = t1.body.id
  S.t2 = (await post(S.G.token, '/api/tenants', { name: 'Peter Otieno', phone: '0712000002', email: 'peter@x.co' })).body.id
  S.t3 = (await post(S.G.token, '/api/tenants', { name: 'Grace Achieng', phone: '0712000003', email: 'grace@x.co' })).body.id
  assert.equal((await patch(S.G.token, `/api/tenants/${S.t2}`, { screeningStatus: 'cleared' })).status, 400)
  await post(S.G.token, `/api/tenants/${S.t2}/consent`, { purpose: 'Tenancy' }); assert.equal((await patch(S.G.token, `/api/tenants/${S.t2}`, { screeningStatus: 'cleared' })).status, 200)
  const prof = (await get(S.G.token, `/api/tenants/${S.t1}`)).body; assert.equal(prof.id_last3, '678'); assert.ok(!JSON.stringify(prof).includes('12345678'))
  assert.equal((await post(S.G.token, `/api/tenants/${S.t1}/reveal-id`)).status, 403); assert.equal((await post(S.A, `/api/tenants/${S.t1}/reveal-id`)).body.idNumber, '12345678')
})

test('leases: approval by someone else, one active lease per unit, deposit invoice, renewal, ending', async () => {
  const mk = (b: object) => post(S.G.token, '/api/leases', { unitId: S.a1, tenantId: S.t1, startDate: ym(-4) + '-01', rentAmount: 20000, depositAmount: 20000, dueDay: 5, escalationType: 'percent', escalationValue: 10, escalationMonths: 12, noticeDays: 60,
    lateFeeType: 'fixed', lateFeeValue: 500, graceDays: 5, charges: [{ kind: 'service', description: 'Service charge', amount: 1500 }], ...b })
  assert.equal((await mk({ endDate: ym(-5) + '-01' })).status, 400)
  S.l1 = (await mk({})).body.id
  assert.equal((await post(S.G.token, `/api/leases/${S.l1}/approve`)).status, 403); assert.equal((await post(S.M.token, `/api/leases/${S.l1}/approve`)).status, 400)
  await post(S.G.token, `/api/leases/${S.l1}/submit`); assert.equal((await post(S.M.token, `/api/leases/${S.l1}/approve`)).status, 200)
  assert.equal((await get(S.A, `/api/units/${S.a1}`)).body.status, 'occupied')
  assert.equal((await inv(S.A, `tenantId=${S.t1}&kind=deposit`))[0].total, 20000)
  const dup = await mk({}); await post(S.G.token, `/api/leases/${dup.body.id}/submit`); assert.equal((await post(S.M.token, `/api/leases/${dup.body.id}/approve`)).status, 409)
  assert.equal((await patch(S.A, `/api/leases/${S.l1}`, { rentAmount: 1 })).status, 400)
  S.l2 = (await post(S.A, '/api/leases', { unitId: S.a2, tenantId: S.t2, startDate: ym(-13) + '-01', rentAmount: 10000, depositAmount: 10000, dueDay: 7, escalationType: 'percent', escalationValue: 10, escalationMonths: 12 })).body.id; await post(S.A, `/api/leases/${S.l2}/approve`)
  S.l3 = (await post(S.A, '/api/leases', { unitId: S.b1, tenantId: S.t3, startDate: `${ym(0)}-16`, endDate: ymd(60), rentAmount: 30000, depositAmount: 30000, dueDay: 10 })).body.id; await post(S.A, `/api/leases/${S.l3}/approve`)
  assert.ok((await get(S.A, '/api/leases/alerts')).body.expiring.some((e: any) => e.id === S.l3))
  assert.equal((await post(S.A, `/api/leases/${S.l3}/renew`, { endDate: ymd(425), rentAmount: 33000 })).status, 201)
  assert.equal((await post(S.A, `/api/leases/${S.l3}/end`, { endedOn: ymd(0), reason: 'Moved out' })).status, 200)
  assert.equal((await get(S.A, `/api/units/${S.b1}`)).body.status, 'vacant')
  const l3b = (await post(S.A, '/api/leases', { unitId: S.b1, tenantId: S.t3, startDate: `${ym(0)}-16`, rentAmount: 30000, depositAmount: 0, dueDay: 10 })).body.id; assert.equal((await post(S.A, `/api/leases/${l3b}/approve`)).status, 200)
})

test('rent invoices: charges, part-month proration, yearly increases, safe to run twice', async () => {
  for (const k of [-3, -2, -1, 0]) assert.equal((await post(S.K.token, '/api/rent-charges/generate', { month: ym(k) })).status, 200)
  const l1 = await inv(S.A, `tenantId=${S.t1}&kind=rent`); assert.equal(l1.length, 4); assert.ok(l1.every(i => i.total === 21500))
  assert.equal((await post(S.K.token, '/api/rent-charges/generate', { month: ym(0) })).body.created, 0)
  assert.equal((await inv(S.A, `tenantId=${S.t2}&month=${ym(0)}`))[0].total, 11000); assert.equal((await inv(S.A, `tenantId=${S.t2}&month=${ym(-2)}`))[0].total, 10000)
  const [yy, mm] = ym(0).split('-').map(Number), dim = new Date(Date.UTC(yy, mm, 0)).getUTCDate(), exp = Math.round(30000 * ((dim - 16 + 1) / dim) * 100) / 100
  assert.ok((await inv(S.A, `tenantId=${S.t3}&month=${ym(0)}&kind=rent`)).some(i => Math.abs(i.total - exp) < 0.011))
  assert.equal((await post(S.M.token, '/api/rent-charges/generate', { month: ym(0), propertyId: S.p2 })).status, 403); assert.equal((await post(S.G.token, '/api/rent-charges/generate', { month: ym(0) })).status, 403)
})

test('late fees only where the lease allows, once per invoice, never on disputed invoices', async () => {
  const rent = (await inv(S.A, `tenantId=${S.t1}&kind=rent`)).sort((a, b) => a.period.localeCompare(b.period)); const [m3, , m1] = rent
  await post(S.A, `/api/invoices/${m1.id}/dispute`, { disputed: true, note: 'Tenant says paid' })
  const prev = (await get(S.K.token, '/api/late-fees/preview')).body; assert.ok(prev.some((x: any) => x.id === m3.id && x.fee === 500)); assert.ok(!prev.some((x: any) => x.id === m1.id)); assert.ok(!prev.some((x: any) => x.tenant === 'Peter Otieno'))
  assert.equal((await post(S.K.token, '/api/late-fees/apply', { invoiceIds: [m3.id] })).body.applied, 1); assert.equal((await post(S.K.token, '/api/late-fees/apply', { invoiceIds: [m3.id] })).body.applied, 0)
  assert.equal((await get(S.A, `/api/invoices/${m3.id}`)).body.total, 22000)
  await post(S.A, `/api/invoices/${m1.id}/dispute`, { disputed: false })
})

test('payments: oldest first, duplicates refused, credit used on next invoice, deposit tracked, receipts', async () => {
  const pay = (b: object, tok = S.K.token) => post(tok, '/api/payments', { method: 'mpesa', ...b })
  assert.equal((await pay({ tenantId: S.t1, amount: 1000 })).status, 400); assert.equal((await pay({ tenantId: S.t1, amount: 1000, reference: 'QWE1', receivedOn: ymd(5) })).status, 400)
  const p1 = await pay({ tenantId: S.t1, amount: 30000, reference: 'QWE1ABC' }); assert.equal(p1.status, 201); S.pay1 = p1.body.id
  assert.equal((await pay({ tenantId: S.t1, amount: 30000, reference: 'QWE1ABC' })).status, 409)
  const rent = (await inv(S.A, `tenantId=${S.t1}&kind=rent`)).sort((a, b) => a.period.localeCompare(b.period))
  assert.equal(rent[0].status, 'paid'); assert.equal(rent[1].paid, 8000)
  assert.equal((await balance(S.A, S.t1)).credit, 0)
  assert.equal((await pay({ tenantId: S.t1, amount: 200000, reference: 'BIG2XYZ' })).status, 201)
  const after = await balance(S.A, S.t1); assert.equal(after.due, 0)
  assert.equal(after.credit, 230000 - (await inv(S.A, `tenantId=${S.t1}`)).reduce((a, i) => a + i.total, 0))
  assert.equal((await get(S.A, `/api/leases/${S.l1}/deposit`)).body.held, 20000)
  await post(S.K.token, '/api/rent-charges/generate', { month: ym(1) })
  assert.equal((await inv(S.A, `tenantId=${S.t1}&month=${ym(1)}`))[0].status, 'paid'); assert.equal((await balance(S.A, S.t1)).credit, after.credit - 21500)
  const rc = (await get(S.K.token, `/api/receipts/${S.pay1}`)).body; assert.equal(rc.amount, 30000); assert.equal(rc.allocations.length, 2)
  await flush(); assert.ok(mails.some(m => m.to.includes('jane@x.co') && /Payment received/.test(m.subject)))
  assert.equal((await pay({ tenantId: S.t1, amount: 500, reference: 'XXXX' }, S.G.token)).status, 403)
  const cash = await post(S.K.token, '/api/payments', { tenantId: S.t2, amount: 3000, method: 'cash' })
  assert.equal((await post(S.K.token, `/api/payments/${cash.body.id}/void`, { reason: 'Entered by mistake' })).status, 200)
  assert.equal((await inv(S.A, `tenantId=${S.t2}&status=open`)).filter(i => i.paid > 0).length, 0)
})

test('bank import matches the unit account number; unmatched money is allocated by hand', async () => {
  const rows = [{ date: ymd(-1), amount: 11000, reference: 'BNK1', narration: 'RENT SUNA2 NOV' }, { date: ymd(-1), amount: 5000, reference: 'BNK2', narration: 'mystery deposit' }, { date: ymd(-1), amount: 11000, reference: 'BNK1', narration: 'RENT SUNA2 NOV' }]
  assert.equal((await post(S.M.token, '/api/payments/import', { method: 'bank', rows })).status, 403)
  const r = await post(S.K.token, '/api/payments/import', { method: 'bank', rows }); assert.deepEqual([r.body.created, r.body.matched, r.body.unmatched, r.body.duplicates], [2, 1, 1, 1])
  const un = (await get(S.K.token, '/api/payments/unallocated')).body; assert.equal(un.length, 1)
  assert.equal((await post(S.K.token, `/api/payments/${un[0].id}/allocate`, { tenantId: S.t2 })).status, 200); assert.equal((await post(S.K.token, `/api/payments/${un[0].id}/allocate`, { tenantId: S.t2 })).status, 400)
})

test('statements, refunds needing a second person, voiding invoices, water bills', async () => {
  const st = (await get(S.K.token, `/api/tenants/${S.t1}/statement`)).body; assert.equal(st.rows.at(-1).balance, (await balance(S.A, S.t1)).net)
  const bal = await balance(S.A, S.t1), rf = (b: object) => post(S.K.token, '/api/refunds', { tenantId: S.t1, kind: 'overpayment', amount: 5000, method: 'bank', reason: 'Tenant overpaid', ...b })
  assert.equal((await rf({ amount: 1e9 })).status, 400); const r = await rf({})
  assert.equal((await post(S.K.token, `/api/refunds/${r.body.id}/approve`)).status, 403); assert.equal((await post(S.M.token, `/api/refunds/${r.body.id}/approve`)).status, 200)
  assert.equal((await post(S.K.token, `/api/refunds/${r.body.id}/pay`, { reference: 'REF9' })).status, 200); assert.equal((await balance(S.A, S.t1)).credit, bal.credit - 5000)
  const open = (await inv(S.A, `tenantId=${S.t2}&status=open`))[0]; assert.equal((await post(S.K.token, `/api/invoices/${open.id}/void`, { reason: 'Issued in error' })).status, 200)
  const rd = (reading: number, readOn: string) => post(S.G.token, '/api/meter-readings', { unitId: S.a1, kind: 'water', reading, readOn })
  const first = await rd(100, ymd(-40)), second = await rd(112.5, ymd(-10)); assert.equal((await rd(90, ymd(-5))).status, 400)
  assert.equal((await post(S.K.token, '/api/utilities/bill', { readingId: first.body.id })).status, 400)
  assert.equal((await post(S.K.token, '/api/utilities/bill', { readingId: second.body.id })).body.amount, 1975); assert.equal((await post(S.K.token, '/api/utilities/bill', { readingId: second.body.id })).status, 409)
})

test('tenant portal login, MFA, email honesty, plan limits and subscription states', async () => {
  S.T1 = await portal(S.A, 'tenant', S.t1, 'jane@x.co'); assert.equal((await get(S.T1.token, '/api/me')).body.tenant_id, S.t1)
  for (const u of ['/api/tenants', '/api/properties', '/api/payments', '/api/invoices', '/api/users', '/api/audit']) assert.equal((await get(S.T1.token, u)).status, 403, u)
  assert.equal((await get(S.T1.token, `/api/receipts/${S.pay1}`)).status, 200)
  const other = (await get(S.K.token, `/api/payments?tenantId=${S.t2}`)).body[0]; assert.equal((await get(S.T1.token, `/api/receipts/${other.id}`)).status, 404)
  const sec = (await post(S.A, '/api/auth/mfa/setup')).body.secret, t0 = Date.now(); const en = await post(S.A, '/api/auth/mfa/enable', { code: totpAt(sec, t0) }); assert.equal(en.body.recoveryCodes.length, 8)
  const l = await login('admin@acme.co'); assert.equal(l.body.mfaRequired, true)
  assert.equal((await api.post('/api/auth/mfa/verify').send({ mfaToken: l.body.mfaToken, code: totpAt(sec, t0) })).status, 401)
  assert.equal((await api.post('/api/auth/mfa/verify').send({ mfaToken: l.body.mfaToken, code: totpAt(sec, t0 + 30000) })).status, 200)
  assert.equal((await post(S.A, '/api/auth/mfa/disable', { password: PW, code: en.body.recoveryCodes[0] })).status, 200)
  mailFail = true
  try { const i = await post(S.A, '/api/invites', { email: 'late@acme.co', role: 'agent' }); assert.equal(i.body.emailSent, false); assert.ok(i.body.link); assert.equal((await post(S.A, '/api/email/test')).status, 502) } finally { mailFail = false }
  await db.pool.query("UPDATE plans SET max_units=3 WHERE code='starter'")
  S.bp = (await post(S.B, '/api/properties', { name: 'PA' })).body.id
  for (let i = 1; i <= 3; i++) assert.equal((await post(S.B, '/api/units', { propertyId: S.bp, code: 'U' + i })).status, 201)
  assert.equal((await post(S.B, '/api/units', { propertyId: S.bp, code: 'U6' })).status, 402); await db.pool.query("UPDATE plans SET max_units=20 WHERE code='starter'")
  await db.pool.query("UPDATE accounts SET period_end=now()-interval '30 days' WHERE name='Other Landlord'")
  assert.equal((await post(S.B, '/api/units', { propertyId: S.bp, code: 'U7' })).status, 402); assert.equal((await get(S.B, '/api/units')).status, 200)
})
