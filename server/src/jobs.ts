import { pool } from './db.js'
import { subState, type Notifier } from './core.js'
import { generateInvoices, applyLateFees } from './rent.js'
import { runReminders } from './arrears.js'
import { slaSweep } from './maintenance.js'
import { tx } from './db.js'
import type { Deps } from './deps.js'

/** The daily housekeeping: invoices, late fees, reminders, SLA checks, and deleting expired files. Each job runs once per account per day, even if the server restarts. */
export async function runDailyJobs(d: Deps, notify: Notifier, accountId: string | null = null, force = false) {
  const accounts = (await pool.query('SELECT a.id,a.period_end,a.paid,s.* FROM accounts a JOIN account_settings s ON s.account_id=a.id WHERE ($1::uuid IS NULL OR a.id=$1)', [accountId])).rows
  const out: Record<string, number> = { invoices: 0, late_fees: 0, reminders_sent: 0, escalated: 0, sla_breaches: 0 }
  const once = async (id: string, job: string) => force || (await pool.query('INSERT INTO job_runs(account_id,job,ran_on) VALUES($1,$2,current_date) ON CONFLICT DO NOTHING RETURNING 1', [id, job])).rowCount === 1
  const today = new Date(), dim = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate()
  for (const a of accounts) {
    if (subState(a) === 'suspended') continue
    try {
      if (a.auto_invoices && await once(a.id, 'invoices')) {
        const next = today.getUTCDate() > dim - a.invoice_lead_days
        for (const k of next ? [0, 1] : [0]) { const m = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + k, 1)).toISOString().slice(0, 7); out.invoices += (await tx(c => generateInvoices(c, a.id, m, null, null))).created }
      }
      if (a.auto_late_fees && await once(a.id, 'late_fees')) out.late_fees += (await tx(c => applyLateFees(c, a.id, null, null))).length
      if (a.auto_reminders && await once(a.id, 'reminders')) { const r = await runReminders(d, notify, a.id); out.reminders_sent += r.sent; out.escalated += r.escalated }
      out.sla_breaches += await slaSweep(a.id, notify)
    } catch (e) { console.error('daily job failed for account', a.id, (e as Error).message) }
  }
  if (!accountId) {
    const gone = (await pool.query('DELETE FROM documents WHERE retain_until IS NOT NULL AND retain_until < current_date RETURNING storage_key')).rows
    for (const g of gone) await d.storage.del(g.storage_key).catch(() => {})
    await pool.query("DELETE FROM sessions WHERE expires_at < now()"); await pool.query("DELETE FROM auth_tokens WHERE expires_at < now() - interval '7 days'")
  }
  return out
}
