// Loads the real screens (web/src) in a browser-like environment (jsdom) against the real server and a real PostgreSQL,
// then signs in as each kind of user and uses the screens. It is not a visual check, but it proves the screens render,
// call the right API endpoints, and that forms work end to end.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import { JSDOM } from 'jsdom'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import type { Server } from 'node:http'

let pg: EmbeddedPostgres, server: Server, base = '', dom: JSDOM, App: any, createElement: any, createRoot: any
let doc: Document, win: any
const errors: string[] = []
const jar = new Map<string, string>(); const net = { offline: false }
const mails: { to: string[]; text: string }[] = []
const mailer = async (to: string[], _s: string, text: string) => { mails.push({ to, text }) }
const mpesa = { async stkPush() { return { checkoutRequestId: 'x' } }, async stkPushFor() { return { checkoutRequestId: 'rent_CO_ui' } }, async check() {}, async registerC2B() {} }
const sms = { async send() { return { ok: true, id: 's' } } }
const store = new Map<string, Buffer>()
const storage = { kind: 'local' as const, async put(k: string, b: Buffer) { store.set(k, b) }, async get(k: string) { return store.get(k)! }, async del(k: string) { store.delete(k) } }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const text = () => doc.body.textContent ?? ''
async function until(fn: () => boolean, what: string, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await sleep(40) } assert.fail(`Timed out waiting for: ${what}\nPage text: ${text().replace(/\s+/g, ' ').slice(0, 600)}`) }
const see = (t: string) => until(() => text().includes(t), `"${t}"`)
const q = (sel: string): any[] => [...doc.querySelectorAll(sel)]
async function click(label: string, sel = 'button, a.btn, tr.link, .chip') {
  await until(() => !!q(sel).find(e => e.textContent?.trim() === label) || !!q(sel).find(e => e.textContent?.includes(label)), `button "${label}"`)
  const el = q(sel).find(e => e.textContent?.trim() === label) ?? q(sel).find(e => e.textContent?.includes(label)); el.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60)
}
async function clickRow(label: string) { await until(() => !!q('tr.link').find(e => e.textContent?.includes(label)), `row "${label}"`); q('tr.link').find(e => e.textContent?.includes(label)).dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60) }
const sheet = (): ParentNode => doc.querySelector('.sheet') ?? doc   // when a dialog is open, fields are looked up inside it first
async function type(labelStart: string, value: string, scope0?: ParentNode) {
  const scope = scope0 ?? sheet()
  await until(() => !![...scope.querySelectorAll('label')].find((l: any) => l.textContent?.startsWith(labelStart)), `field "${labelStart}"`)
  const l: any = [...scope.querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)); const el = l.querySelector('input,textarea,select')
  if (el.tagName === 'SELECT') { el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })) }
  else { const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); el.dispatchEvent(new win.Event('input', { bubbles: true })) }
  await sleep(20)
}
const pick = async (labelStart: string, optionText: string) => { await until(() => !![...sheet().querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)), `select "${labelStart}"`); const l: any = [...sheet().querySelectorAll('label')].find((x: any) => x.textContent?.startsWith(labelStart)); const o = [...l.querySelectorAll('option')].find((x: any) => x.textContent.includes(optionText)); assert.ok(o, `option "${optionText}" in "${labelStart}"`); await type(labelStart, o.value) }
async function closeModal() { const x = q('.modalx')[0]; if (x) { x.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60) } }
let root: any
async function mount() { if (root) { root.unmount(); await sleep(50) } doc.body.innerHTML = '<div id="root"></div>'; root = createRoot(doc.getElementById('root')); root.render(createElement(App)); await sleep(100) }
async function openAs(token: string) {
  if (root) { root.unmount(); await sleep(50) }
  win.localStorage.clear(); win.localStorage.setItem('rentflow_token', token); win.location.hash = ''
  doc.body.innerHTML = '<div id="root"></div>'; root = createRoot(doc.getElementById('root')); root.render(createElement(App)); await sleep(100)
}
const api = (p: string, tok: string, body?: object, method?: string) => fetch(base + '/api' + p, { method: method ?? (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) as any }))
const pub = (p: string, body: object) => fetch(base + '/api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() as any }))

before(async () => {
  pg = new EmbeddedPostgres({ databaseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rf-pg3-')), user: 'rf', password: 'rf', port: 54352, persistent: false })
  await pg.initialise(); await pg.start(); await pg.createDatabase('rentflow')
  Object.assign(process.env, { DATABASE_URL: 'postgres://rf:rf@localhost:54352/rentflow', JWT_SECRET: 'z'.repeat(40), NODE_ENV: 'test', MPESA_CALLBACK_SECRET: 'cbsecret-123456', APP_URL: 'https://app.test', TZ: 'UTC' })
  const { migrate } = await import('../src/db.js'); await migrate()
  server = (await import('../src/app.js')).createApp({ mailer, mpesa, sms, storage }).listen(0); base = `http://localhost:${(server.address() as any).port}`
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: base + '/', pretendToBeVisual: true }); win = dom.window; doc = win.document
  const g: any = globalThis; const realFetch = globalThis.fetch.bind(globalThis)
  for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver', 'DOMParser', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'FormData', 'File', 'Blob']) { try { Object.defineProperty(g, k, { value: k === 'window' ? win : (win as any)[k], configurable: true, writable: true }) } catch { /* already defined by Node */ } }
  Object.defineProperty(g, 'navigator', { value: win.navigator, configurable: true }); g.self = win
  g.addEventListener = win.addEventListener.bind(win); g.removeEventListener = win.removeEventListener.bind(win); g.dispatchEvent = win.dispatchEvent.bind(win); g.IS_REACT_ACT_ENVIRONMENT = false
  // a cookie jar like a real browser's, so the long-lived sign-in cookie can be tested; `offline` simulates having no connection
  g.fetch = async (u: any, o: any = {}) => {
    if (net.offline) throw new TypeError('fetch failed')
    const headers = new Headers(o.headers); if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const r = await realFetch(typeof u === 'string' && u.startsWith('/') ? base + u : u, { ...o, headers })
    for (const c of (r.headers as any).getSetCookie?.() ?? []) { const [pair, ...attrs] = c.split(';'); const i = pair.indexOf('='); const name = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim()
      const dead = val === '' || attrs.some((a: string) => /max-age=0/i.test(a)) || attrs.some((a: string) => /expires=/i.test(a) && Date.parse(a.split('=')[1]) < Date.now()); if (dead) jar.delete(name); else jar.set(name, val) }
    return r
  }
  const origErr = console.error; console.error = (...a: any[]) => { const m = a.map(String).join(' '); if (!/not implemented|ReactDOMTestUtils|act\(/.test(m)) errors.push(m); origErr(...a) }
  const web = path.resolve(import.meta.dirname, '../../web')
  ;({ createRoot } = await import(path.join(web, 'node_modules/react-dom/client.js'))); const R: any = await import(path.join(web, 'node_modules/react/index.js')); createElement = R.createElement; g.React = R.default ?? R   // the test runner compiles the screens with the classic JSX setting
  App = (await import(path.join(web, 'src/App.tsx'))).default
})
after(async () => { if (root) root.unmount(); server?.close(); const { pool } = await import('../src/db.js'); await pool.end(); await pg.stop() })

test('sign in screen works: register a demo workspace through the form, see the overview', async () => {
  win.localStorage.clear(); doc.body.innerHTML = '<div id="root"></div>'; root = createRoot(doc.getElementById('root')); root.render(createElement(App)); await see('Sign in to manage')
  await click('Register a business'); await type('Business or agency name', 'Kilimani Lettings'); await type('Your name', 'Wanjiku Admin'); await type('Email', 'admin@kili.co'); await type('Password', 'longenough1')
  await pick('Plan', 'Standard'); const demo: any = q('label').find((l: any) => l.textContent?.includes('sample data')).querySelector('input'); demo.click(); await sleep(40)
  await click('Register', 'button'); await see('Overview'); await see('Occupancy'); await see('Rent billed this month'); await see('(Demo)')
  S.token = win.localStorage.getItem('rentflow_token')
})
const S: Record<string, any> = {}

test('every staff screen opens and shows its data', async () => {
  await openAs(S.token); await see('Occupancy')
  await click('Properties', 'nav button'); await see('Demo Heights (Demo)'); await click('Units'); await see('DEMOD1'); await click('Owners'); await see('Sample Owner (Demo)')
  await click('Tenants', 'nav button'); await see('Demo Tenant 1'); await clickRow('Demo Tenant 1'); await see('Account statement'); await see('Owes now'); await closeModal()
  await click('Leases', 'nav button'); await see('Demo Tenant 2'); await clickRow('Demo Tenant 2'); await see('Key dates'); await closeModal()
  await click('Rent', 'nav button'); await see('Create the month'); await see('Demo Tenant 3'); await clickRow('Demo Tenant 3'); await see('Balance'); await closeModal(); await click('Late fees'); await see('Late fees ready to charge')
  await click('Payments', 'nav button'); await see('Record a payment'); await see('DEMO0001'); await clickRow('DEMO0001'); await see('Receipt'); await see('Amount paid'); await closeModal()
  await click('Unmatched'); await see('Everything is matched'); await click('Import statement'); await see('date,amount,reference'); await click('Refunds'); await see('second person')
  await click('Overdue', 'nav button'); await see('Who owes'); await see('Demo Tenant 3'); await click('Promises to pay'); await see('No promises recorded'); await click('Long overdue'); await see('Rent unpaid past')
  await click('Maintenance', 'nav button'); await see('Kitchen tap leaking (Demo)'); await clickRow('Kitchen tap'); await see('Contractor jobs'); await see('History'); await closeModal(); await click('Performance'); await see('Fixed on time')
  await click('Inspections', 'nav button'); await see('Record the condition of a unit'); await click('New inspection'); await see('Main door and lock'); await closeModal()
  await click('Reports', 'nav button'); await see('Owner statements'); await click('Rent roll'); await see('Demo Heights (Demo)'); await click('Download (CSV)'); await see('Download spreadsheets')
  await click('Messages', 'nav button'); await see('Conversations'); await click('Notices'); await see('No notices sent')
  await click('Team', 'nav button'); await see('Sample'.length ? 'Wanjiku Admin' : ''); await click('Activity log'); await see('account.register'); await click('Privacy requests'); await see('Data Protection Act')
  await click('Settings', 'nav button'); await see('Business details'); await click('Automation'); await see('Automatic work'); await click('M-Pesa'); await see('Receive rent on M-Pesa'); await click('Repair deadlines'); await see('First reply within'); await click('System'); await see('Send me a test email'); await see('File storage'); await click('Test file storage'); await see('File storage works')
  await click('Subscription', 'nav button'); await see('Pay or change plan'); await see('Units used')
  await click('Account', 'header button'); await see('Two-step sign-in'); await see('Install RentFlow')
})

test('forms work through the screens: add a property, a unit, a tenant and a lease, then bill rent and record a payment', async () => {
  await openAs(S.token); await click('Properties', 'nav button'); await click('Add property'); await type('Property name', 'Lavington Gardens'); await type('Town', 'Nairobi'); await click('Save property'); await see('Lavington Gardens'); 
  await click('Units'); await click('Add unit'); await pick('Property', 'Lavington Gardens'); await type('Unit number', 'G1'); await type('Rent (KSh)', '35000'); await type('Deposit (KSh)', '35000'); await click('Save unit'); await see('LAVG1')
  await click('Tenants', 'nav button'); await click('Add tenant'); await type('Full name', 'Zawadi Mwangi'); await type('Phone', '0722123456'); await type('Email', 'zawadi@example.com'); await click('Save tenant'); await see('Account statement'); await closeModal()
  await click('Leases', 'nav button'); await click('New lease'); await pick('Unit', 'Lavington Gardens G1'); await pick('Tenant', 'Zawadi Mwangi'); await type('Starts', new Date().toISOString().slice(0, 8) + '01'); await click('Save draft lease'); await see('Submit for approval'); await click('Approve lease'); await see('Lease approved'); await closeModal()
  await click('Rent', 'nav button'); await click('Create invoices'); await see('invoice(s) created'); await see('Zawadi Mwangi')
  await click('Payments', 'nav button'); await click('Record a payment'); await pick('Tenant', 'Zawadi Mwangi'); await type('Amount (KSh)', '10000'); await type('Transaction code', 'UITEST123'); await click('Save payment and issue receipt'); await see('UITEST123'); await see('#0000')
  await click('Rent', 'nav button'); await clickRow('Zawadi Mwangi'); await see('Payments applied'); await closeModal()
})

test('a tenant signs in and uses the tenant portal; repair request flows to staff', async () => {
  const t = await api('/tenants?q=Zawadi', S.token); const tid = t.body[0].id; const inv = await api(`/portal-invites`, S.token, { kind: 'tenant', entityId: tid }); assert.equal(inv.status, 201)
  const tok = mails.filter(m => m.to.includes('zawadi@example.com')).at(-1)!.text.match(/token=([\w-]+)/)![1]
  const acc = await pub('/auth/accept-invite', { token: tok, name: 'Zawadi Mwangi', password: 'longenough1' }); assert.equal(acc.status, 201); S.tenant = acc.body.token
  await openAs(S.tenant); await see('Lavington Gardens'); await see('What I owe'); await see('Rent'); await click('Payments', 'div.tabs button'); await see('UITEST123'); await click('Statement'); await see('Payment')
  await click('Repairs', 'nav button'); await click('Report a problem'); await type('What is wrong?', 'Bedroom window will not close'); await type('Tell us more', 'The latch is broken'); await click('Send request'); await see('Progress'); await see('Request sent'); await closeModal(); await see('Bedroom window will not close')
  await click('Messages', 'nav button'); await type('Message', 'Please confirm my receipt'); await click('Send'); await see('Please confirm my receipt')
  await click('Notices', 'nav button'); await see('Your information'); await see('See my information')
  const staff = await api('/maintenance?open=1', S.token); assert.ok(staff.body.some((r: any) => r.title === 'Bedroom window will not close'))
  await openAs(S.token); await click('Maintenance', 'nav button'); await see('Bedroom window will not close'); await clickRow('Bedroom window'); await click('Approve'); await see('approved'); await closeModal()
  await click('Messages', 'nav button'); await see('Zawadi Mwangi'); await clickRow('Zawadi Mwangi'); await see('Please confirm my receipt')
})

test('owner and contractor portals show only their own things', async () => {
  const owners = await api('/owners', S.token); const o = owners.body[0]; await api(`/owners/${o.id}`, S.token, { email: 'owner@kili.co' }, 'PATCH')
  const inv = await api('/portal-invites', S.token, { kind: 'owner', entityId: o.id }); assert.equal(inv.status, 201)
  const tok = mails.filter(m => m.to.includes('owner@kili.co')).at(-1)!.text.match(/token=([\w-]+)/)![1]; const acc = await pub('/auth/accept-invite', { token: tok, name: 'Sample Owner', password: 'longenough1' })
  await openAs(acc.body.token); await see('Overview'); await see('Occupancy'); await click('Statements', 'nav button'); await see('Net to owner'); await click('Approvals', 'nav button'); await see('Quotes waiting for your approval')
  assert.equal(q('nav button').some((b: any) => b.textContent === 'Tenants'), false); assert.equal(q('nav button').some((b: any) => b.textContent === 'Settings'), false)
  const c = await api('/contractors', S.token, { name: 'Fix-It Ltd', email: 'fix@it.co', trade: 'Plumbing' }); await api('/portal-invites', S.token, { kind: 'contractor', entityId: c.body.id })
  const ct = mails.filter(m => m.to.includes('fix@it.co')).at(-1)!.text.match(/token=([\w-]+)/)![1]; const ca = await pub('/auth/accept-invite', { token: ct, name: 'Fix-It', password: 'longenough1' })
  const req = (await api('/maintenance?open=1', S.token)).body[0]; await api(`/maintenance/${req.id}/work-orders`, S.token, { contractorId: c.body.id })
  await openAs(ca.body.token); await see('My jobs'); await see(req.title.slice(0, 20)); await click('Give quote'); await type('Price (KSh)', '2500'); await click('Send quote'); await sleep(300); await see('quoted')
})

test('stays signed in: reopening needs no password, offline never logs out, only Sign out asks again', async () => {
  win.localStorage.clear(); jar.clear(); await mount(); await see('Sign in to manage'); await see('stay signed in on this device')
  await type('Email', 'admin@kili.co'); await type('Password', 'longenough1'); await click('Sign in', 'button'); await see('Occupancy')
  win.localStorage.clear(); await mount(); await see('Occupancy'); assert.ok(!text().includes('Sign in to manage'), 'reopening with the saved token lost must not ask for a password')
  win.localStorage.setItem('rentflow_token', 'stale.token.value'); await mount(); await see('Occupancy'); assert.ok(!text().includes('Sign in to manage'), 'an expired token is renewed quietly')
  net.offline = true; await mount(); await see("Can't reach RentFlow"); assert.ok(!text().includes('Sign in to manage'), 'being offline must never look like being signed out'); net.offline = false
  await click('Try again'); await see('Occupancy')
  await click('Sign out', 'header button'); await see('Sign in to manage'); win.localStorage.clear(); await mount(); await see('Sign in to manage'); assert.ok(!text().includes('Occupancy'))
  assert.equal(jar.has('rf_session'), false)
})

test('on small screens the menu is a floating button that opens a dropdown', async () => {
  await openAs(S.token); await see('Occupancy')
  const fab = () => q('button.fab')[0]; assert.ok(fab(), 'floating menu button exists'); assert.equal(fab().getAttribute('aria-label'), 'Open menu'); assert.equal(q('#mobile-menu').length, 0, 'the dropdown is closed until the button is pressed')
  fab().dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60); assert.equal(q('#mobile-menu').length, 1); assert.equal(fab().getAttribute('aria-expanded'), 'true')
  const names = q('#mobile-menu button').map((b: any) => b.textContent); for (const n of ['Overview', 'Properties', 'Tenants', 'Payments', 'Maintenance']) assert.ok(names.includes(n), n)
  q('#mobile-menu button').find((b: any) => b.textContent === 'Tenants').dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await see('Demo Tenant 1'); assert.equal(q('#mobile-menu').length, 0, 'choosing an item closes the dropdown')
  fab().dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60); doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' })); await sleep(60); assert.equal(q('#mobile-menu').length, 0, 'Escape closes it')
  fab().dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60); q('.menu-scrim')[0].dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await sleep(60); assert.equal(q('#mobile-menu').length, 0, 'tapping outside closes it')
  const css = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/styles.css'), 'utf8').replace(/\s+/g, ' ')
  assert.match(css, /\.fab,\.menu-scrim,\.menu-panel\{display:none\}/, 'on a computer the floating button is hidden'); assert.match(css, /@media \(max-width:860px\)\{ \.navlinks\{display:none\}/, 'the top menu bar is hidden on small screens'); assert.match(css, /\.fab\{display:flex;position:fixed;left:/, 'the button floats on the left')
  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/index.html'), 'utf8'); assert.match(html, /name="viewport" content="width=device-width, initial-scale=1/)
})

test('the install-as-app popup: offered once, installs, remembers "not now", never shown when already installed', async () => {
  const set = (k: string, v: any) => Object.defineProperty(win.navigator, k, { value: v, configurable: true }); const fresh = async () => { win.localStorage.clear(); jar.clear(); win.__RF_INSTALL_DELAY_MS = 30; await mount(); await sleep(150) }
  const ANDROID = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', DESKTOP = win.navigator.userAgent
  await fresh(); assert.equal(q('.install').length, 0, 'a computer browser that cannot install it is not nagged')
  let prompted = 0; const offer = new win.Event('beforeinstallprompt'); (offer as any).prompt = async () => { prompted++ }; (offer as any).userChoice = Promise.resolve({ outcome: 'accepted' }); win.dispatchEvent(offer); await sleep(100)
  assert.equal(q('.install').length, 1); await see('Install RentFlow'); await click('Install app'); await sleep(100); assert.equal(prompted, 1, "the browser's install prompt was opened"); assert.equal(q('.install').length, 0); assert.equal(win.localStorage.getItem('rf_install'), 'installed')
  set('userAgent', ANDROID); await fresh(); assert.equal(q('.install').length, 1, 'shown on an Android phone even when the browser gave no offer'); await see('Add to Home screen'); await click('Not now'); await sleep(60); assert.equal(q('.install').length, 0)
  await win.localStorage.getItem('rf_install'); win.__RF_INSTALL_DELAY_MS = 30; await mount(); await sleep(150); assert.equal(q('.install').length, 0, '"Not now" is remembered')
  set('userAgent', IOS); await fresh(); await see('Add to Home Screen'); await see('Share')
  win.matchMedia = () => ({ matches: true }); await fresh(); assert.equal(q('.install').length, 0, 'not shown when it is already running as an installed app'); delete win.matchMedia; set('userAgent', DESKTOP)
})

test('screens never logged a React error', () => { assert.deepEqual(errors.map(e => e.slice(0, 300)), []) })
