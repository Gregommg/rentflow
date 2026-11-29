import type { Q } from './db.js'
import { HttpError, money } from './core.js'

export type Line = { kind: 'rent' | 'service' | 'utility' | 'penalty' | 'deposit' | 'other'; description: string; amount: number }
const EPS = 0.004
export async function nextNo(c: Q, accountId: string, col: 'invoice_seq' | 'receipt_seq' | 'request_seq') {
  return (await c.query(`UPDATE accounts SET ${col}=${col}+1 WHERE id=$1 RETURNING ${col} AS n`, [accountId])).rows[0].n as number
}

// ---------- dates and rent rules ----------
const ymd = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 10)
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
export function dueDateFor(dueDay: number, period: string) { const [y, m] = period.split('-').map(Number); return `${y}-${String(m).padStart(2, '0')}-${String(Math.min(dueDay, 28)).padStart(2, '0')}` }
type L = { start_date: string | Date; end_date: string | Date | null; rent_amount: number; escalation_type: string; escalation_value: number; escalation_months: number }
/** Rent for a billing month ('YYYY-MM'), after any periodic increases. Percent increases compound. */
export function rentForPeriod(l: L, period: string) {
  const s = ymd(l.start_date), [sy, sm] = s.split('-').map(Number), [py, pm] = period.split('-').map(Number)
  const months = (py - sy) * 12 + (pm - sm)
  let rent = Number(l.rent_amount)
  if (l.escalation_type !== 'none' && l.escalation_months > 0 && months > 0)
    for (let i = 0; i < Math.floor(months / l.escalation_months); i++) rent = l.escalation_type === 'percent' ? money(rent * (1 + Number(l.escalation_value) / 100)) : money(rent + Number(l.escalation_value))
  return rent
}
/** Share of the month the lease covers (1 for a full month). */
export function prorateFactor(l: L, period: string) {
  const [py, pm] = period.split('-').map(Number), dim = daysIn(py, pm)
  const s = ymd(l.start_date), e = l.end_date ? ymd(l.end_date) : null
  let from = 1, to = dim
  if (s.slice(0, 7) === period) from = Number(s.slice(8, 10))
  if (e && e.slice(0, 7) === period) to = Number(e.slice(8, 10))
  return Math.max(0, (to - from + 1) / dim)
}
/** The next date the rent goes up after `from`, and the new rent. */
export function nextEscalation(l: L, from: string) {
  if (l.escalation_type === 'none' || l.escalation_months <= 0) return null
  const s = ymd(l.start_date), [sy, sm, sd] = s.split('-').map(Number)
  for (let k = 1; k < 200; k++) {
    const idx = sm - 1 + k * l.escalation_months, y = sy + Math.floor(idx / 12), m = (idx % 12) + 1
    const date = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(sd, daysIn(y, m))).padStart(2, '0')}`
    if (l.end_date && date > ymd(l.end_date)) return null
    if (date > from) return { date, rent: rentForPeriod(l, `${y}-${String(m).padStart(2, '0')}`) }
  }
  return null
}

// ---------- invoices, allocations, credit ----------
export async function recomputeInvoice(c: Q, invoiceId: string) {
  const r = (await c.query(`UPDATE invoices i SET paid=coalesce((SELECT sum(amount) FROM payment_allocations WHERE invoice_id=i.id),0),
    status=CASE WHEN i.status='void' THEN 'void' WHEN coalesce((SELECT sum(amount) FROM payment_allocations WHERE invoice_id=i.id),0) >= i.total - 0.004 THEN 'paid' ELSE 'open' END WHERE i.id=$1 RETURNING paid,total,status`, [invoiceId])).rows[0]
  return r as { paid: number; total: number; status: string }
}
export async function creditOf(c: Q, tenantId: string) {
  const r = (await c.query(`SELECT coalesce((SELECT sum(amount) FROM payments WHERE tenant_id=$1 AND status<>'void'),0)
    - coalesce((SELECT sum(a.amount) FROM payment_allocations a JOIN payments p ON p.id=a.payment_id WHERE p.tenant_id=$1 AND p.status<>'void'),0)
    - coalesce((SELECT sum(amount) FROM refunds WHERE tenant_id=$1 AND kind='overpayment' AND status IN ('approved','paid')),0) AS credit`, [tenantId])).rows[0]
  return Math.max(0, money(r.credit))
}
async function addAllocation(c: Q, paymentId: string, inv: { id: string; kind: string; lease_id: string | null }, amount: number, by: string | null) {
  const a = (await c.query('INSERT INTO payment_allocations(payment_id,invoice_id,amount) VALUES($1,$2,$3) RETURNING id', [paymentId, inv.id, amount])).rows[0]
  await recomputeInvoice(c, inv.id)
  if (inv.kind === 'deposit' && inv.lease_id) await c.query(`INSERT INTO deposit_ledger(lease_id,type,amount,note,ref_id,created_by) VALUES($1,'received',$2,'Deposit received',$3,$4)`, [inv.lease_id, amount, a.id, by])
}
export async function ensureReceipt(c: Q, accountId: string, paymentId: string) {
  const ex = (await c.query('SELECT number FROM receipts WHERE payment_id=$1', [paymentId])).rows[0]
  if (ex) return ex.number as number
  const n = await nextNo(c, accountId, 'receipt_seq')
  await c.query('INSERT INTO receipts(account_id,number,payment_id) VALUES($1,$2,$3)', [accountId, n, paymentId]); return n
}
/** Puts a payment against the tenant's invoices (a chosen one, or oldest first). Any left over stays as the tenant's credit. */
export async function allocatePayment(c: Q, paymentId: string, invoiceId?: string | null, by: string | null = null) {
  const p = (await c.query('SELECT * FROM payments WHERE id=$1 FOR UPDATE', [paymentId])).rows[0]
  if (!p || !p.tenant_id || p.status === 'void') throw new HttpError(400, 'This payment is not linked to a tenant')
  const used = (await c.query('SELECT coalesce(sum(amount),0) AS s FROM payment_allocations WHERE payment_id=$1', [paymentId])).rows[0].s as number
  let left = money(p.amount - used), allocated = 0
  const invs = (await c.query(`SELECT id,kind,lease_id,total,paid FROM invoices WHERE tenant_id=$1 AND status='open' AND total - paid > 0.004 AND ($2::uuid IS NULL OR id=$2) ORDER BY due_date, number FOR UPDATE`, [p.tenant_id, invoiceId ?? null])).rows
  if (invoiceId && !invs.length) throw new HttpError(400, 'That invoice is not open for this tenant')
  for (const inv of invs) {
    if (left <= EPS) break
    const take = Math.min(left, money(inv.total - inv.paid))
    await addAllocation(c, paymentId, inv, take, by); left = money(left - take); allocated = money(allocated + take)
  }
  await c.query("UPDATE payments SET status='allocated' WHERE id=$1", [paymentId])
  await ensureReceipt(c, p.account_id, paymentId)
  return { allocated, credit: left }
}
/** After a new invoice: use up any credit the tenant already has (overpayments, advance payments). */
export async function applyCredit(c: Q, tenantId: string) {
  let budget = await creditOf(c, tenantId)
  if (budget <= EPS) return 0
  const pays = (await c.query(`SELECT p.id, p.amount - coalesce((SELECT sum(amount) FROM payment_allocations WHERE payment_id=p.id),0) AS cap FROM payments p WHERE p.tenant_id=$1 AND p.status<>'void' ORDER BY p.received_on, p.created_at`, [tenantId])).rows.filter(p => p.cap > EPS)
  const invs = (await c.query(`SELECT id,kind,lease_id,total,paid FROM invoices WHERE tenant_id=$1 AND status='open' AND total - paid > 0.004 ORDER BY due_date, number FOR UPDATE`, [tenantId])).rows
  let applied = 0
  for (const inv of invs) {
    let need = money(inv.total - inv.paid)
    for (const p of pays) {
      if (need <= EPS || budget <= EPS) break
      const take = Math.min(need, p.cap, budget)
      if (take <= EPS) continue
      await addAllocation(c, p.id, inv, take, null); p.cap = money(p.cap - take); need = money(need - take); budget = money(budget - take); applied = money(applied + take)
    }
  }
  return applied
}
export async function createInvoice(c: Q, o: { accountId: string; tenantId: string; kind: 'rent' | 'deposit' | 'utility' | 'other'; leaseId?: string | null; unitId?: string | null; period?: string | null; issueDate?: string; dueDate: string; lines: Line[]; createdBy?: string | null }) {
  const total = money(o.lines.reduce((a, l) => a + l.amount, 0))
  if (total < 0 || !o.lines.length) throw new HttpError(400, 'An invoice needs at least one line')
  const number = await nextNo(c, o.accountId, 'invoice_seq')
  const inv = (await c.query(`INSERT INTO invoices(account_id,number,kind,lease_id,unit_id,tenant_id,period,issue_date,due_date,total,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date,current_date),$9,$10,$11,$12) RETURNING id,number`,
    [o.accountId, number, o.kind, o.leaseId ?? null, o.unitId ?? null, o.tenantId, o.period ?? null, o.issueDate ?? null, o.dueDate, total, total === 0 ? 'paid' : 'open', o.createdBy ?? null])).rows[0]
  for (const l of o.lines) await c.query('INSERT INTO invoice_lines(invoice_id,kind,description,amount) VALUES($1,$2,$3,$4)', [inv.id, l.kind, l.description, l.amount])
  await applyCredit(c, o.tenantId)
  return inv as { id: string; number: number }
}
/** What the tenant owes right now (open invoices), what they have in credit, and the net. */
export async function tenantBalance(c: Q, tenantId: string) {
  const r = (await c.query(`SELECT coalesce(sum(total-paid) FILTER (WHERE status='open'),0) AS due,
    coalesce(sum(total-paid) FILTER (WHERE status='open' AND due_date < current_date),0) AS overdue FROM invoices WHERE tenant_id=$1`, [tenantId])).rows[0]
  const credit = await creditOf(c, tenantId)
  return { due: money(r.due), overdue: money(r.overdue), credit, net: money(r.due - credit) }
}
export async function voidPaymentRows(c: Q, paymentId: string) {
  const al = (await c.query('SELECT id,invoice_id FROM payment_allocations WHERE payment_id=$1', [paymentId])).rows
  if (al.length) await c.query('DELETE FROM deposit_ledger WHERE ref_id=ANY($1::uuid[])', [al.map(a => a.id)])
  await c.query('DELETE FROM payment_allocations WHERE payment_id=$1', [paymentId])
  for (const inv of new Set(al.map(a => a.invoice_id))) await recomputeInvoice(c, inv as string)
  await c.query("UPDATE payments SET status='void' WHERE id=$1", [paymentId])
}
