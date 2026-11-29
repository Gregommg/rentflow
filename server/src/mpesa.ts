export type Creds = { env: string; consumerKey: string; consumerSecret: string; shortcode: string; partyB: string; passkey: string; txType: string }
type Args = { phone: string; amount: number; ref: string; callbackUrl: string; desc?: string }
export type Mpesa = {
  /** Subscription payments to the platform owner (uses MPESA_* environment variables). */
  stkPush(a: { phone: string; amount: number; ref: string }): Promise<{ checkoutRequestId: string }>
  /** Rent payments into an account's own paybill or till (credentials stored encrypted per account). */
  stkPushFor(c: Creds, a: Args): Promise<{ checkoutRequestId: string }>
  /** Checks the consumer key and secret with Safaricom without sending any prompt. */
  check(c: Creds): Promise<void>
  /** Tells Safaricom where to send paybill payments (C2B) so tenants who pay with their unit number are matched automatically. */
  registerC2B(c: Creds, urls: { confirmationUrl: string; validationUrl: string }): Promise<void>
}
const baseUrl = (c: Creds) => c.env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke'
async function token(c: Creds) {
  let tr: Response
  try { tr = await fetch(`${baseUrl(c)}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: 'Basic ' + Buffer.from(`${c.consumerKey}:${c.consumerSecret}`).toString('base64') }, signal: AbortSignal.timeout(15000) }) }
  catch (e) { throw new Error(`Could not reach Safaricom: ${(e as Error).message}`) }
  if (!tr.ok) throw new Error(`Safaricom did not accept the consumer key and secret (HTTP ${tr.status}). Check they come from the same Daraja app and the ${c.env} environment.`)
  return ((await tr.json()) as { access_token: string }).access_token
}
async function stk(c: Creds, a: Args) {
  const access = await token(c), ts = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  const r = await fetch(`${baseUrl(c)}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ BusinessShortCode: c.shortcode, Password: Buffer.from(`${c.shortcode}${c.passkey}${ts}`).toString('base64'), Timestamp: ts, TransactionType: c.txType,
      Amount: Math.ceil(a.amount), PartyA: a.phone, PartyB: c.partyB, PhoneNumber: a.phone, CallBackURL: a.callbackUrl, AccountReference: a.ref.slice(0, 12), TransactionDesc: (a.desc ?? 'Rent').slice(0, 13) }) })
  const j = (await r.json()) as { ResponseCode?: string; CheckoutRequestID?: string }
  if (!r.ok || j.ResponseCode !== '0' || !j.CheckoutRequestID) { const x = j as Record<string, unknown>; throw new Error(`STK push rejected: ${String(x.errorMessage ?? x.ResponseDescription ?? x.CustomerMessage ?? 'no reason given').slice(0, 200)}`) }
  return { checkoutRequestId: j.CheckoutRequestID }
}
export function daraja(): Mpesa {
  return {
    stkPushFor: stk,
    check: async c => { await token(c) },
    async registerC2B(c, urls) {
      const access = await token(c)
      const r = await fetch(`${baseUrl(c)}/mpesa/c2b/v2/registerurl`, { method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ ShortCode: c.shortcode, ResponseType: 'Completed', ConfirmationURL: urls.confirmationUrl, ValidationURL: urls.validationUrl }) })
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>
      if (!r.ok || String(j.ResponseCode ?? '') !== '0') throw new Error(`Safaricom refused the paybill URLs: ${String(j.errorMessage ?? j.ResponseDescription ?? r.status).slice(0, 200)}`)
    },
    async stkPush({ phone, amount, ref }) {
      const e = process.env
      for (const k of ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_CALLBACK_SECRET', 'APP_URL']) if (!e[k]) throw new Error(`${k} is not set`)
      return stk({ env: e.MPESA_ENV ?? 'sandbox', consumerKey: e.MPESA_CONSUMER_KEY!, consumerSecret: e.MPESA_CONSUMER_SECRET!, shortcode: e.MPESA_SHORTCODE!, partyB: e.MPESA_SHORTCODE!, passkey: e.MPESA_PASSKEY!, txType: 'CustomerPayBillOnline' },
        { phone, amount, ref, callbackUrl: `${e.APP_URL!.replace(/\/$/, '')}/api/pay-hook/plan/${e.MPESA_CALLBACK_SECRET}`, desc: 'RentFlow plan' })
    },
  }
}
