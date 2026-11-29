import express, { type NextFunction, type Request, type Response } from 'express'
import helmet from 'helmet'
import cors from 'cors'
import path from 'node:path'
import fs from 'node:fs'
import { ZodError } from 'zod'
import { smtpMailer } from './mail.js'
import { daraja } from './mpesa.js'
import { africasTalking } from './sms.js'
import { createStorage } from './storage.js'
import { HttpError, authenticate, makeNotifier, secret } from './core.js'
import type { Deps } from './deps.js'
import { registerAuthPublic, registerAccount } from './auth.js'
import { registerBilling, registerBillingPublic } from './billing.js'
import { registerProperties } from './properties.js'
import { registerTenants } from './tenants.js'
import { registerLeases } from './leases.js'
import { registerRent } from './rent.js'
import { registerPayments } from './payments.js'
import { registerMaintenance } from './maintenance.js'
import { registerInspections } from './inspections.js'
import { registerArrears } from './arrears.js'
import { registerRentPay, registerRentPayPublic } from './rentpay.js'
import { registerReports } from './reports.js'
import { registerDocuments } from './documents.js'
import { registerNotices } from './notices.js'
import { registerPortal } from './portal.js'
import { registerSettings } from './settings.js'
import { runDailyJobs } from './jobs.js'
import { me, need } from './core.js'

export function createApp(deps: Partial<Deps> = {}) {
  secret()
  const d: Deps = { mailer: deps.mailer ?? smtpMailer(), mpesa: deps.mpesa ?? daraja(), sms: deps.sms ?? africasTalking(), storage: deps.storage ?? createStorage() }
  const notify = makeNotifier(d.mailer)
  const app = express()
  app.set('trust proxy', 1)
  app.use(helmet({ contentSecurityPolicy: { directives: { ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'img-src': ["'self'", 'data:', 'blob:'] } } }))
  app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',') ?? false }))
  app.use(express.json({ limit: '1mb' }))

  registerAuthPublic(app, notify)
  registerBillingPublic(app)
  registerRentPayPublic(app, notify)
  app.use('/api', authenticate)
  registerAccount(app, notify)
  registerBilling(app, d, notify)
  registerProperties(app)
  registerTenants(app)
  registerLeases(app)
  registerRent(app)
  registerPayments(app, notify)
  registerMaintenance(app, notify)
  registerInspections(app)
  registerArrears(app, d, notify)
  registerRentPay(app, d)
  registerReports(app)
  registerDocuments(app, d)
  registerNotices(app, d, notify)
  registerPortal(app)
  registerSettings(app, d)
  app.post('/api/jobs/run', need('admin'), async (_q, res) => { res.json(await runDailyJobs(d, notify, me(res).account_id, true)) })
  app.use('/api', (_q, _s, next) => next(new HttpError(404, 'Not found')))

  const dist = path.resolve(process.env.WEB_DIST ?? '../web/dist')
  if (fs.existsSync(dist)) {
    app.use(express.static(dist))
    app.use((req, res, next) => req.method === 'GET' ? res.sendFile(path.join(dist, 'index.html')) : next())
  }
  app.use((err: any, _q: Request, res: Response, _n: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid input', details: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`) })
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details })
    if (err?.code === '23505') return res.status(409).json({ error: 'That record already exists (duplicate name, code, reference or email)' })
    if (err?.code === '23514') return res.status(400).json({ error: 'A value is out of range' })
    if (err?.code === '23503') return res.status(409).json({ error: 'This record is in use and cannot be changed that way' })
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'That file is too large (10 MB maximum)' })
    console.error(err)
    res.status(500).json({ error: 'Something went wrong on our side' })
  })
  ;(app as any).runJobs = () => runDailyJobs(d, notify)
  return app
}
