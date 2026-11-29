// Starts a temporary PostgreSQL and the BUILT server (dist/), then checks it really boots: health, the web app, registration,
// sign-in, and the platform-admin command. Run:  npm run build && npm run smoke   (as a normal user, not root)
import EmbeddedPostgres from 'embedded-postgres'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-boot-')), port = 54360, app = 4650
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'rf', password: 'rf', port, persistent: false })
await pg.initialise(); await pg.start(); await pg.createDatabase('rentflow')
const env = { ...process.env, DATABASE_URL: `postgres://rf:rf@localhost:${port}/rentflow`, JWT_SECRET: 'boot-check-secret-'.repeat(3), PORT: String(app), APP_URL: 'https://example.test', NODE_ENV: 'production' }
let server, failed = false
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failed = true }
try {
  server = spawn('node', ['dist/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d)
  let up = false; for (let i = 0; i < 60 && !up; i++) { await new Promise(r => setTimeout(r, 500)); up = await fetch(`http://localhost:${app}/api/health`).then(r => r.ok).catch(() => false) }
  ok(up, 'server starts and answers /api/health'); if (!up) console.log(log)
  const home = await fetch(`http://localhost:${app}/`).then(r => r.text()).catch(() => ''); ok(home.includes('RentFlow'), 'the web app is served from the same address (needs web/dist built)')
  const reg = await fetch(`http://localhost:${app}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountName: 'Boot Check', name: 'Admin', email: 'boot@check.co', password: 'longenough1' }) }); ok(reg.status === 201, 'registration works')
  const t = (await reg.json()).token, me = await fetch(`http://localhost:${app}/api/me`, { headers: { Authorization: 'Bearer ' + t } }).then(r => r.json()); ok(me.role === 'admin', 'the new account can read its own profile')
  const pa = spawnSync('node', ['--import', 'tsx', 'src/createPlatformAdmin.ts', 'platform@check.co', 'platformpass12'], { env, encoding: 'utf8' }); ok(pa.status === 0 && /ready/.test(pa.stdout), 'platform-admin command works')
  const lg = await fetch(`http://localhost:${app}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'platform@check.co', password: 'platformpass12' }) }).then(r => r.json())
  const accs = await fetch(`http://localhost:${app}/api/platform/accounts`, { headers: { Authorization: 'Bearer ' + lg.token } }); ok(accs.status === 200, 'the platform administrator can list all accounts')
  const nope = await fetch(`http://localhost:${app}/api/platform/accounts`, { headers: { Authorization: 'Bearer ' + t } }); ok(nope.status === 403, 'an ordinary administrator cannot')
} finally { server?.kill(); await pg.stop().catch(() => undefined) }
process.exit(failed ? 1 : 0)
