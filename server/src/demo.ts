import type { Q } from './db.js'
import { generateInvoices } from './rent.js'
import { recordPayment } from './payments.js'
import { nextNo } from './ledger.js'

/** A labelled sample workspace so a new customer can explore. Everything is named "(Demo)". */
export async function seedDemo(c: Q, accountId: string, userId: string) {
  const owner = (await c.query("INSERT INTO owners(account_id,name,email,mgmt_fee_pct) VALUES($1,'Sample Owner (Demo)','owner@example.invalid',10) RETURNING id", [accountId])).rows[0]
  const prop = (await c.query("INSERT INTO properties(account_id,name,address,town,county,description) VALUES($1,'Demo Heights (Demo)','Sample Road','Nairobi','Nairobi','Sample data, safe to delete') RETURNING id", [accountId])).rows[0]
  await c.query('INSERT INTO property_owners(property_id,owner_id,share_pct) VALUES($1,$2,100)', [prop.id, owner.id])
  await c.query("INSERT INTO utility_rates(property_id,kind,rate,fixed_charge) VALUES($1,'water',120,0)", [prop.id])
  const start = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 2, 1)).toISOString().slice(0, 10)
  const rents = [15000, 18000, 22000, 25000, 30000, 12000]; const tenants: { id: string; unit: string }[] = []
  for (let i = 0; i < rents.length; i++) {
    const u = (await c.query("INSERT INTO units(account_id,property_id,code,kind,bedrooms,base_rent,deposit_amount,pay_ref) VALUES($1,$2,$3,'apartment',$4,$5,$5,$6) RETURNING id", [accountId, prop.id, 'D' + (i + 1), 1 + (i % 3), rents[i], 'DEMOD' + (i + 1)])).rows[0]
    if (i === 5) continue
    const t = (await c.query("INSERT INTO tenants(account_id,name,phone,status,consent_at,consent_by,consent_purpose) VALUES($1,$2,$3,'active',now(),$4,'Demo data') RETURNING id", [accountId, `Demo Tenant ${i + 1}`, `07000000${10 + i}`, userId])).rows[0]
    const l = (await c.query(`INSERT INTO leases(account_id,unit_id,tenant_id,start_date,rent_amount,deposit_amount,due_day,late_fee_type,late_fee_value,grace_days,status,approved_by,approved_at,created_by) VALUES($1,$2,$3,$4,$5,0,5,'fixed',500,5,'active',$6,now(),$6) RETURNING id`, [accountId, u.id, t.id, start, rents[i], userId])).rows[0]
    await c.query("UPDATE units SET status='occupied' WHERE id=$1", [u.id]); tenants.push({ id: t.id, unit: u.id }); void l
  }
  for (let k = -2; k <= 0; k++) await generateInvoices(c, accountId, new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + k, 1)).toISOString().slice(0, 7), null, userId)
  const pay = (i: number, amount: number, ref: string) => recordPayment(c, { accountId, tenantId: tenants[i].id, unitId: tenants[i].unit, amount, method: 'mpesa', reference: ref, source: 'system', by: userId })
  await pay(0, 15000 * 3, 'DEMO0001'); await pay(1, 18000 * 2, 'DEMO0002'); await pay(3, 25000 * 3, 'DEMO0003')   // tenant 3 (22,000) pays nothing: an arrears example
  const n = await nextNo(c, accountId, 'request_seq')
  await c.query(`INSERT INTO maintenance_requests(account_id,number,unit_id,tenant_id,title,description,category,priority,requested_by,response_due,resolve_due) VALUES($1,$2,$3,$4,'Kitchen tap leaking (Demo)','The tap drips all night.','Plumbing','medium',$5,now()+interval '1 day',now()+interval '5 days')`, [accountId, n, tenants[0].unit, tenants[0].id, userId])
}
