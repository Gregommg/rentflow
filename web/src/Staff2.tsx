import { useEffect, useState } from 'react'
import { api, errMsg } from './api'
import { Area, Badge, Check, Err, Field, Loading, Modal, Num, Ok, Select, Stat, Status, Table, Tabs, kes, day, today, useAct, useLoad, pretty, monthNow } from './ui'
import { canMoney, isMgr, type Me } from './types'

const opts = (rows: any[] | null, v = 'id', l: string | ((r: any) => string) = 'name') => (rows ?? []).map(r => ({ v: r[v] as string, l: typeof l === 'function' ? l(r) : (r[l] as string) }))

// ---------------- rent and invoices ----------------
export function RentPage({ me }: { me: Me }) {
  const [tab, setTab] = useState<'i' | 'l'>('i'); const [month, setMonth] = useState(''); const [st, setSt] = useState(''); const [od, setOd] = useState(false)
  const l = useLoad<any[]>(() => api(`/invoices?${new URLSearchParams({ ...(month ? { month } : {}), ...(st ? { status: st } : {}), ...(od ? { overdue: '1' } : {}) })}`), [month, st, od])
  const [gen, setGen] = useState(monthNow()); const a = useAct(); const [add, setAdd] = useState(false); const [sel, setSel] = useState<string | null>(null)
  return <><h1>Rent and invoices</h1><Tabs value={tab} set={setTab} tabs={[{ k: 'i', l: 'Invoices' }, { k: 'l', l: 'Late fees' }]} />
    {tab === 'i' && <>
      {canMoney(me.role) && <div className="card"><h2>Create the month's rent invoices</h2><p className="hint">Makes one invoice for each active lease (rent plus its regular charges, part-month rent for a lease that starts or ends mid-month). Safe to run again: nobody is billed twice.</p>
        <form className="row" onSubmit={async e => { e.preventDefault(); const r = await a.run(async () => { const x = await api('/rent-charges/generate', { body: { month: gen } }); a.setMsg(`${x.created} invoice(s) created, ${x.skipped} already existed.`) }); if (r) l.reload() }}><Field label="Month" type="month" value={gen} set={setGen} /><div><button className="btn" disabled={a.busy}>Create invoices</button> <button type="button" className="btn alt" onClick={() => setAdd(true)}>One-off invoice</button></div></form><Err e={a.err} /><Ok m={a.msg} /></div>}
      <div className="row"><Field label="Month" type="month" value={month} set={setMonth} required={false} /><Select label="Status" value={st} set={setSt} options={[{ v: 'open', l: 'Unpaid' }, { v: 'paid', l: 'Paid' }, { v: 'void', l: 'Cancelled' }]} blank="All" /><Check label="Overdue only" value={od} set={setOd} /></div>
      <Loading d={l.data} e={l.err} /><Table rows={l.data ?? []} onRow={r => setSel(r.id)} empty="No invoices match." cols={[{ h: '#', r: r => r.number }, { h: 'Tenant', r: r => <b>{r.tenant}</b> }, { h: 'Unit', r: r => r.unit ?? '' }, { h: 'For', r: r => r.period ? r.period.slice(0, 7) : pretty(r.kind) }, { h: 'Due', r: r => day(r.due_date) },
        { h: 'Total', cls: 'num', r: r => kes(r.total) }, { h: 'Balance', cls: 'num', r: r => kes(r.balance) }, { h: 'Status', r: r => r.status === 'open' && r.days_overdue > 0 ? <Badge t={`${r.days_overdue} days late`} k="bad" /> : <><Status s={r.status} />{r.disputed && <> <Badge t="disputed" k="warn" /></>}</> }]} /></>}
    {tab === 'l' && <LateFees me={me} />}
    {add && <OneOff onClose={() => setAdd(false)} onDone={() => { setAdd(false); l.reload() }} />}{sel && <InvoiceDetail me={me} id={sel} onClose={() => { setSel(null); l.reload() }} />}</>
}
function LateFees({ me }: { me: Me }) {
  const p = useLoad<any[]>(() => api('/late-fees/preview')); const a = useAct()
  return <div className="card"><h2>Late fees ready to charge</h2><p className="hint">Only leases that allow a late fee are listed, after their grace days, once per invoice. Disputed invoices are never charged.</p><Loading d={p.data} e={p.err} />
    <Table rows={p.data ?? []} empty="Nothing to charge right now." cols={[{ h: 'Tenant', r: r => r.tenant }, { h: 'Unit', r: r => r.unit }, { h: 'Invoice', r: r => '#' + r.number }, { h: 'Days late', r: r => r.days_overdue }, { h: 'Fee', cls: 'num', r: r => kes(r.fee) }, { h: '', r: r => canMoney(me.role) ? <button className="btn alt" onClick={() => a.run(async () => { await api('/late-fees/apply', { body: { invoiceIds: [r.id] } }); p.reload() }, 'Late fee added')}>Charge</button> : null }]} />
    {canMoney(me.role) && (p.data?.length ?? 0) > 1 && <button className="btn" onClick={() => a.run(async () => { const x = await api('/late-fees/apply', { body: {} }); a.setMsg(`${x.applied} fee(s) added, ${kes(x.total)}.`); p.reload() })}>Charge all</button>}<Err e={a.err} /><Ok m={a.msg} /></div>
}
function OneOff({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useLoad<any[]>(() => api('/tenants?status=active')); const [tid, setTid] = useState(''); const u = useLoad<any[]>(() => api('/units?status=occupied')); const [f, setF] = useState({ unitId: '', due: today(), description: '', amount: '' }); const a = useAct()
  const mine = (u.data ?? []).filter(x => x.tenant_id === tid)
  return <Modal title="One-off invoice" onClose={onClose}><form onSubmit={async e => { e.preventDefault(); if (await a.run(() => api('/invoices', { body: { tenantId: tid, unitId: f.unitId || mine[0]?.id, dueDate: f.due, lines: [{ description: f.description, amount: Number(f.amount) }] } }))) onDone() }}>
    <p className="hint">For something not in the monthly rent: a repair charge, a key replacement, a penalty agreed with the tenant.</p><Select label="Tenant" value={tid} set={setTid} options={opts(t.data)} blank="Choose…" required /><Field label="What is it for?" value={f.description} set={v => setF({ ...f, description: v })} />
    <div className="row"><Num label="Amount (KSh)" value={f.amount} set={v => setF({ ...f, amount: v })} /><Field label="Due" type="date" value={f.due} set={v => setF({ ...f, due: v })} /></div><Err e={a.err} /><button className="btn" disabled={a.busy}>Create invoice</button></form></Modal>
}
function InvoiceDetail({ me, id, onClose }: { me: Me; id: string; onClose: () => void }) {
  const i = useLoad<any>(() => api(`/invoices/${id}`), [id]); const a = useAct(); const x = i.data; const [stk, setStk] = useState(false)
  return <Modal title={x ? `Invoice #${x.number}` : 'Invoice'} onClose={onClose}><Loading d={x} e={i.err} />{x && <>
    <dl className="kv"><dt>Tenant</dt><dd>{x.tenant}</dd><dt>Unit</dt><dd>{x.property} {x.unit}</dd><dt>Issued</dt><dd>{day(x.issue_date)}</dd><dt>Due</dt><dd>{day(x.due_date)}</dd><dt>Status</dt><dd><Status s={x.status} />{x.disputed && <> <Badge t="disputed" k="warn" /></>}</dd></dl>
    <Table rows={x.lines} cols={[{ h: 'Item', r: (l: any) => l.description }, { h: 'Amount', cls: 'num', r: (l: any) => kes(l.amount) }]} /><p className="total">Paid {kes(x.paid)} of {kes(x.total)} · Balance {kes(x.balance)}</p>
    {x.allocations.length > 0 && <><h3>Payments applied</h3><Table rows={x.allocations} cols={[{ h: 'Date', r: (p: any) => day(p.received_on) }, { h: 'Method', r: (p: any) => p.method + (p.reference ? ' ' + p.reference : '') }, { h: 'Amount', cls: 'num', r: (p: any) => kes(p.amount) }]} /></>}
    <div className="acts">{canMoney(me.role) && x.status === 'open' && me.mpesa_ready && <button className="btn" onClick={() => setStk(true)}>Send M-Pesa prompt</button>}
      {x.status === 'open' && <button className="btn alt" onClick={async () => { const note = x.disputed ? '' : prompt('Why is this invoice disputed?') ?? ''; if (x.disputed || note) await a.run(async () => { await api(`/invoices/${id}/dispute`, { body: { disputed: !x.disputed, note } }); i.reload() }) }}>{x.disputed ? 'Remove dispute' : 'Mark disputed'}</button>}
      {canMoney(me.role) && x.status !== 'void' && <button className="btn alt" onClick={async () => { const reason = prompt('Why is this invoice being cancelled? Any payments on it become credit for the tenant.'); if (reason) await a.run(async () => { await api(`/invoices/${id}/void`, { body: { reason } }); i.reload() }) }}>Cancel invoice</button>}</div><Err e={a.err} />
    {stk && <StkModal tenantId={x.tenant_id} invoiceId={id} amount={x.balance} onClose={() => { setStk(false); i.reload() }} />}</>}</Modal>
}

/** Sends the payment prompt, then watches until the tenant pays or declines. */
export function StkModal({ tenantId, invoiceId, amount, onClose, self }: { tenantId?: string; invoiceId?: string; amount?: number; onClose: () => void; self?: boolean }) {
  const [phone, setPhone] = useState(''); const [amt, setAmt] = useState(amount ? String(amount) : ''); const [id, setId] = useState(''); const [status, setStatus] = useState(''); const a = useAct()
  useEffect(() => { if (!self && tenantId) api(`/tenants/${tenantId}`).then(x => x.phone && setPhone(x.phone)).catch(() => undefined) }, [tenantId, self])
  async function send() { await a.run(async () => { const r = await api('/pay/stk', { body: { tenantId, invoiceId: invoiceId ?? null, amount: Number(amt), phone } }); setId(r.id); setStatus('pending') }) }
  useEffect(() => {
    if (!id || status !== 'pending') return; let n = 0
    const h = setInterval(async () => { n++; try { const s = await api(`/pay/stk/${id}`); if (s.status !== 'pending') { setStatus(s.status); clearInterval(h) } } catch { /* keep trying */ } if (n > 40) { clearInterval(h); setStatus('timeout') } }, 4000)
    return () => clearInterval(h)
  }, [id, status])
  return <Modal title="M-Pesa payment prompt" onClose={onClose}>
    {!id && <><p className="hint">{self ? 'A payment prompt will appear on your phone. Enter your M-Pesa PIN to pay.' : "The tenant gets a prompt on their phone and enters their M-Pesa PIN. The money goes straight to your own paybill or till."}</p><Field label="Phone number" value={phone} set={setPhone} placeholder="0712345678" /><Num label="Amount (KSh)" value={amt} set={setAmt} /><Err e={a.err} /><button className="btn" disabled={a.busy} onClick={send}>{a.busy ? 'Sending…' : 'Send prompt'}</button></>}
    {id && status === 'pending' && <p role="status">Waiting for the payment… ask the tenant to check their phone and enter the PIN.</p>}
    {status === 'paid' && <p className="ok" role="status">Payment received. A receipt was issued.</p>}
    {status === 'failed' && <p className="err" role="alert">The payment was cancelled or did not go through. You can send another prompt.</p>}
    {status === 'timeout' && <p className="mute">No answer yet. If the tenant paid, the payment will appear in Payments shortly.</p>}</Modal>
}

// ---------------- payments ----------------
export function PaymentsPage({ me }: { me: Me }) {
  const [tab, setTab] = useState<'p' | 'u' | 'i' | 'r'>('p')
  return <><h1>Payments</h1><Tabs value={tab} set={setTab} tabs={[{ k: 'p', l: 'All payments' }, ...(canMoney(me.role) ? [{ k: 'u' as const, l: 'Unmatched' }, { k: 'i' as const, l: 'Import statement' }, { k: 'r' as const, l: 'Refunds' }] : [])]} />
    {tab === 'p' && <PaymentList me={me} />}{tab === 'u' && <Unmatched />}{tab === 'i' && <ImportStatement />}{tab === 'r' && <Refunds me={me} />}</>
}
function PaymentList({ me }: { me: Me }) {
  const [q, setQ] = useState(''); const l = useLoad<any[]>(() => api(`/payments${q ? '?q=' + encodeURIComponent(q) : ''}`), [q]); const [add, setAdd] = useState(false); const [stk, setStk] = useState(false); const [rc, setRc] = useState<string | null>(null)
  return <><Field label="Search" value={q} set={setQ} required={false} placeholder="Name, unit or reference" />{canMoney(me.role) && <div className="acts"><button className="btn" onClick={() => setAdd(true)}>Record a payment</button>{me.mpesa_ready && <button className="btn alt" onClick={() => setStk(true)}>Send M-Pesa prompt</button>}</div>}
    <Loading d={l.data} e={l.err} /><Table rows={l.data ?? []} empty="No payments yet." onRow={r => r.receipt ? setRc(r.id) : undefined} cols={[{ h: 'Date', r: r => day(r.received_on) }, { h: 'Tenant', r: r => r.tenant ?? <Badge t="unmatched" k="warn" /> }, { h: 'Unit', r: r => r.unit ?? '' }, { h: 'Method', r: r => r.method + (r.reference ? ' · ' + r.reference : '') }, { h: 'Amount', cls: 'num', r: r => kes(r.amount) }, { h: 'Receipt', r: r => r.receipt ? '#' + String(r.receipt).padStart(6, '0') : '' }, { h: 'Status', r: r => <Status s={r.status} /> }]} />
    {add && <RecordPayment onClose={() => setAdd(false)} onDone={() => { setAdd(false); l.reload() }} />}{stk && <StkPick onClose={() => { setStk(false); l.reload() }} />}{rc && <Receipt id={rc} me={me} onClose={() => { setRc(null); l.reload() }} />}</>
}
function RecordPayment({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useLoad<any[]>(() => api('/tenants?status=active')); const [f, setF] = useState({ tenantId: '', amount: '', method: 'mpesa', reference: '', receivedOn: today(), invoiceId: '', note: '' }); const inv = useLoad<any[]>(() => (f.tenantId ? api(`/invoices?tenantId=${f.tenantId}&status=open`) : Promise.resolve([])), [f.tenantId]); const a = useAct(); const up = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v })
  return <Modal title="Record a payment" onClose={onClose}><form onSubmit={async e => { e.preventDefault(); if (await a.run(() => api('/payments', { body: { tenantId: f.tenantId, amount: Number(f.amount), method: f.method, reference: f.reference || undefined, receivedOn: f.receivedOn, invoiceId: f.invoiceId || null, note: f.note || undefined } }))) onDone() }}>
    <Select label="Tenant" value={f.tenantId} set={up('tenantId')} options={opts(t.data)} blank="Choose…" required /><div className="row"><Num label="Amount (KSh)" value={f.amount} set={up('amount')} /><Select label="Method" value={f.method} set={up('method')} options={[{ v: 'mpesa', l: 'M-Pesa' }, { v: 'bank', l: 'Bank' }, { v: 'cash', l: 'Cash' }, { v: 'cheque', l: 'Cheque' }, { v: 'other', l: 'Other' }]} /></div>
    <div className="row"><Field label={f.method === 'mpesa' || f.method === 'bank' ? 'Transaction code' : 'Reference (optional)'} value={f.reference} set={up('reference')} required={f.method === 'mpesa' || f.method === 'bank'} hint="The same M-Pesa or bank code cannot be recorded twice." /><Field label="Date received" type="date" value={f.receivedOn} set={up('receivedOn')} /></div>
    <Select label="Pay a particular invoice (optional)" value={f.invoiceId} set={up('invoiceId')} options={opts(inv.data, 'id', (r: any) => `#${r.number} ${r.period ? r.period.slice(0, 7) : pretty(r.kind)} · ${kes(r.balance)}`)} blank="Oldest unpaid first" />
    <Err e={a.err} /><button className="btn" disabled={a.busy}>Save payment and issue receipt</button></form></Modal>
}
function StkPick({ onClose }: { onClose: () => void }) {
  const t = useLoad<any[]>(() => api('/tenants?status=active')); const [tid, setTid] = useState(''); const inv = useLoad<any[]>(() => (tid ? api(`/invoices?tenantId=${tid}&status=open`) : Promise.resolve([])), [tid]); const [iid, setIid] = useState(''); const [go, setGo] = useState(false)
  const bal = (inv.data ?? []).find(i => i.id === iid)?.balance ?? (inv.data ?? []).reduce((s, i) => s + i.balance, 0)
  if (go) return <StkModal tenantId={tid} invoiceId={iid || undefined} amount={bal} onClose={onClose} />
  return <Modal title="Send M-Pesa prompt" onClose={onClose}><Select label="Tenant" value={tid} set={setTid} options={opts(t.data)} blank="Choose…" /><Select label="Invoice (optional)" value={iid} set={setIid} options={opts(inv.data, 'id', (r: any) => `#${r.number} · ${kes(r.balance)}`)} blank="Total owed" /><button className="btn" disabled={!tid} onClick={() => setGo(true)}>Continue</button></Modal>
}
export function Receipt({ id, me, onClose }: { id: string; me: Me; onClose: () => void }) {
  const r = useLoad<any>(() => api(`/receipts/${id}`), [id]); const a = useAct(); const x = r.data
  return <Modal title="Receipt" onClose={onClose}><Loading d={x} e={r.err} />{x && <><div className="receipt"><h3>{x.business}</h3><p style={{ textAlign: 'center', margin: 0 }}>{x.address}{x.phone ? ' · ' + x.phone : ''}</p><hr /><div className="r"><span>Receipt</span><b>#{String(x.number).padStart(6, '0')}</b></div><div className="r"><span>Date</span><span>{day(x.received_on)}</span></div><div className="r"><span>Received from</span><span>{x.tenant}</span></div>{x.unit && <div className="r"><span>Unit</span><span>{x.unit.property} {x.unit.code}</span></div>}
    <div className="r"><span>Method</span><span>{x.method}{x.reference ? ' ' + x.reference : ''}</span></div><hr />{x.allocations.map((l: any, i: number) => <div className="r" key={i}><span>Invoice #{l.invoice}{l.period ? ' ' + String(l.period).slice(0, 7) : ''}</span><span>{kes(l.amount)}</span></div>)}<div className="r"><b>Amount paid</b><b>{kes(x.amount)}</b></div><hr /><div className="r"><span>Balance after</span><span>{kes(x.balance.net > 0 ? x.balance.net : 0)}</span></div>{x.footer && <p style={{ textAlign: 'center' }}>{x.footer}</p>}{x.status === 'void' && <p className="err" style={{ textAlign: 'center' }}>CANCELLED</p>}</div>
    <div className="acts"><button className="btn" onClick={() => window.print()}>Print</button>{canMoney(me.role) && x.status !== 'void' && <button className="btn alt" onClick={async () => { const reason = prompt('Why is this payment being cancelled?'); if (reason) { if (await a.run(() => api(`/payments/${id}/void`, { body: { reason } }))) onClose() } }}>Cancel payment</button>}</div><Err e={a.err} /></>}</Modal>
}
function Unmatched() {
  const l = useLoad<any[]>(() => api('/payments/unallocated')); const t = useLoad<any[]>(() => api('/tenants?status=active')); const [pick, setPick] = useState<Record<string, string>>({}); const a = useAct()
  return <><p className="hint">Money that arrived but could not be matched to a tenant (wrong account number, unknown phone). Choose the tenant and it is applied to their oldest unpaid invoice, and a receipt is issued.</p><Loading d={l.data} e={l.err} /><Err e={a.err} />
    <Table rows={l.data ?? []} empty="Everything is matched." cols={[{ h: 'Date', r: r => day(r.received_on) }, { h: 'Amount', cls: 'num', r: r => kes(r.amount) }, { h: 'Reference', r: r => r.reference ?? '' }, { h: 'Details', r: r => [r.bill_ref && 'account ' + r.bill_ref, r.note].filter(Boolean).join(' · ') }, { h: 'Suggested', r: r => r.suggestion ? `${r.suggestion.tenant} (${r.suggestion.reason})` : '' },
      { h: 'Assign to', r: r => <span className="acts"><select aria-label="Tenant" value={pick[r.id] ?? r.suggestion?.tenantId ?? ''} onChange={e => setPick({ ...pick, [r.id]: e.target.value })}><option value="">Choose…</option>{(t.data ?? []).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select><button className="btn alt" onClick={() => { const tid = pick[r.id] ?? r.suggestion?.tenantId; if (tid) a.run(async () => { await api(`/payments/${r.id}/allocate`, { body: { tenantId: tid } }); l.reload() }) }}>Apply</button></span> }]} /></>
}
function parseCsv(text: string) {
  const rows: string[][] = []
  for (const line of text.split(/\r?\n/)) { if (!line.trim()) continue; const cells: string[] = []; let cur = '', q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === ',' && !q) { cells.push(cur); cur = '' } else cur += ch } cells.push(cur); rows.push(cells.map(c => c.trim())) }
  return rows
}
function ImportStatement() {
  const [txt, setTxt] = useState(''); const [method, setMethod] = useState('bank'); const a = useAct(); const [res, setRes] = useState<any>(null)
  const rows = (() => { const p = parseCsv(txt); if (p.length < 2) return []; const h = p[0].map(x => x.toLowerCase()); const ix = (n: string) => h.indexOf(n); return p.slice(1).map(r => ({ date: r[ix('date')], amount: Number(String(r[ix('amount')] ?? '').replace(/,/g, '')), reference: r[ix('reference')], narration: r[ix('narration')] || undefined, phone: r[ix('phone')] || undefined })).filter(r => r.date && r.amount > 0 && r.reference) })()
  return <div className="card"><h2>Import a bank or M-Pesa statement</h2><p className="hint">Paste rows with this first line: <b>date,amount,reference,narration,phone</b> (date as 2026-11-30). Payments are matched by the unit's payment account number found in the narration. Rows already recorded are skipped.</p>
    <Select label="Statement type" value={method} set={setMethod} options={[{ v: 'bank', l: 'Bank' }, { v: 'mpesa', l: 'M-Pesa' }]} /><Area label="Statement rows" value={txt} set={setTxt} />
    <p>{rows.length} valid row(s) found.</p><button className="btn" disabled={!rows.length || a.busy} onClick={() => a.run(async () => setRes(await api('/payments/import', { body: { method, rows } })))}>Import</button><Err e={a.err} />
    {res && <p role="status" className="ok">{res.created} recorded, {res.matched} matched to tenants, {res.unmatched} waiting under Unmatched, {res.duplicates} skipped as duplicates.{res.problems.length > 0 && <span className="err"> Problems: {res.problems.join('; ')}</span>}</p>}</div>
}
function Refunds({ me }: { me: Me }) {
  const l = useLoad<any[]>(() => api('/refunds')); const t = useLoad<any[]>(() => api('/tenants')); const [add, setAdd] = useState(false); const a = useAct(); const [f, setF] = useState({ tenantId: '', amount: '', method: 'bank', reason: '' })
  return <><p className="hint">Refunds need a second person: one asks, a manager approves, then it is marked paid with the transaction code.</p><button className="btn" onClick={() => setAdd(true)}>Request a refund of credit</button><Loading d={l.data} e={l.err} /><Err e={a.err} />
    <Table rows={l.data ?? []} empty="No refunds." cols={[{ h: 'Date', r: r => day(r.created_at) }, { h: 'Tenant', r: r => r.tenant }, { h: 'Type', r: r => r.kind }, { h: 'Amount', cls: 'num', r: r => kes(r.amount) }, { h: 'Reason', r: r => r.reason }, { h: 'Status', r: r => <Status s={r.status} /> },
      { h: '', r: r => <span className="acts">{r.status === 'requested' && isMgr(me.role) && <><button className="btn alt" onClick={() => a.run(async () => { await api(`/refunds/${r.id}/approve`, { body: {} }); l.reload() })}>Approve</button><button className="btn alt" onClick={() => a.run(async () => { await api(`/refunds/${r.id}/reject`, { body: {} }); l.reload() })}>Reject</button></>}
        {r.status === 'approved' && <button className="btn alt" onClick={() => { const reference = prompt('Transaction code of the refund payment') ?? ''; if (reference) a.run(async () => { await api(`/refunds/${r.id}/pay`, { body: { reference } }); l.reload() }) }}>Mark paid</button>}</span> }]} />
    {add && <Modal title="Request a refund" onClose={() => setAdd(false)}><form onSubmit={async e => { e.preventDefault(); if (await a.run(() => api('/refunds', { body: { tenantId: f.tenantId, kind: 'overpayment', amount: Number(f.amount), method: f.method, reason: f.reason } }))) { setAdd(false); l.reload() } }}>
      <Select label="Tenant" value={f.tenantId} set={v => setF({ ...f, tenantId: v })} options={opts(t.data)} blank="Choose…" required /><Num label="Amount (KSh)" value={f.amount} set={v => setF({ ...f, amount: v })} hint="Cannot be more than the credit the tenant holds." />
      <Select label="Pay by" value={f.method} set={v => setF({ ...f, method: v })} options={[{ v: 'bank', l: 'Bank' }, { v: 'mpesa', l: 'M-Pesa' }, { v: 'cash', l: 'Cash' }, { v: 'cheque', l: 'Cheque' }]} /><Field label="Reason" value={f.reason} set={v => setF({ ...f, reason: v })} /><Err e={a.err} /><button className="btn" disabled={a.busy}>Request refund</button></form></Modal>}</>
}

// ---------------- arrears ----------------
export function ArrearsPage({ me }: { me: Me }) {
  const [tab, setTab] = useState<'a' | 'p' | 'e'>('a'); const l = useLoad<any>(() => api('/arrears')); const [rem, setRem] = useState<any>(null); const [pr, setPr] = useState<any>(null); const a = useAct(); const x = l.data
  return <><h1>Overdue rent</h1><Tabs value={tab} set={setTab} tabs={[{ k: 'a', l: 'Who owes' }, { k: 'p', l: 'Promises to pay' }, { k: 'e', l: 'Long overdue' }]} />
    {tab === 'a' && <><Loading d={x} e={l.err} />{x && <><div className="stats"><Stat label="Total overdue" value={kes(x.totals.total)} bad={x.totals.total > 0} /><Stat label="1-30 days" value={kes(x.totals.d1_30)} /><Stat label="31-60 days" value={kes(x.totals.d31_60)} /><Stat label="61-90 days" value={kes(x.totals.d61_90)} /><Stat label="Over 90 days" value={kes(x.totals.d90_plus)} bad={x.totals.d90_plus > 0} /></div>
      {isMgr(me.role) && <p><button className="btn alt" onClick={() => a.run(async () => { const r = await api('/reminders/run', { body: {} }); a.setMsg(`${r.sent} reminder(s) sent, ${r.failed} failed, ${r.escalated} account(s) escalated.`) })}>Send today's automatic reminders now</button></p>}<Err e={a.err} /><Ok m={a.msg} />
      <Table rows={x.rows} empty="Nobody is overdue. Well done." cols={[{ h: 'Tenant', r: (r: any) => <b>{r.tenant}</b> }, { h: 'Unit', r: (r: any) => `${r.properties} ${r.units}` }, { h: '1-30', cls: 'num', r: (r: any) => kes(r.d1_30) }, { h: '31-60', cls: 'num', r: (r: any) => kes(r.d31_60) }, { h: '61-90', cls: 'num', r: (r: any) => kes(r.d61_90) }, { h: '90+', cls: 'num', r: (r: any) => kes(r.d90_plus) }, { h: 'Total', cls: 'num', r: (r: any) => <b>{kes(r.total)}</b> },
        { h: 'Last reminder', r: (r: any) => r.last_reminder ? day(r.last_reminder) : 'never' }, { h: '', r: (r: any) => <span className="acts">{canMoney(me.role) && <button className="btn alt" onClick={() => setRem(r)}>Remind</button>}<button className="btn alt" onClick={() => setPr(r)}>Promise</button></span> }]} /></>}</>}
    {tab === 'p' && <Promises />}{tab === 'e' && <Escalations me={me} />}
    {rem && <RemindModal row={rem} onClose={() => { setRem(null); l.reload() }} />}{pr && <PromiseModal row={pr} onClose={() => { setPr(null); l.reload() }} />}</>
}
function RemindModal({ row, onClose }: { row: any; onClose: () => void }) {
  const inv = useLoad<any[]>(() => api(`/invoices?tenantId=${row.tenant_id}&overdue=1`)); const [ch, setCh] = useState('email'); const a = useAct(); const [wa, setWa] = useState<any>(null); const [res, setRes] = useState<any[]>([])
  const ids = (inv.data ?? []).map(i => i.id)
  return <Modal title={`Remind ${row.tenant}`} onClose={onClose}><p className="hint">{(inv.data ?? []).length} overdue invoice(s). The message names the invoice, the amount, the days late and how to pay.</p>
    <Select label="Send by" value={ch} set={setCh} options={[{ v: 'email', l: 'Email' }, { v: 'sms', l: 'SMS (switch on in Settings)' }, { v: 'wa', l: 'WhatsApp (opens on your phone)' }]} />
    {ch !== 'wa' ? <button className="btn" disabled={a.busy || !ids.length} onClick={() => a.run(async () => setRes((await api('/reminders/send', { body: { invoiceIds: ids, channel: ch } })).results))}>Send now</button> : <button className="btn" disabled={!ids.length} onClick={() => a.run(async () => { const r = await api(`/reminders/whatsapp?invoiceId=${ids[0]}`); setWa(r); window.open(r.url, '_blank', 'noopener') })}>Open WhatsApp</button>}
    <Err e={a.err || inv.err} />{res.map((r, i) => <p key={i} className={r.ok ? 'ok' : 'err'}>Invoice #{r.invoice}: {r.ok ? 'sent' : r.detail || 'not sent'}</p>)}{wa && <p className="hint">If WhatsApp did not open, copy this message: {wa.text}</p>}</Modal>
}
function PromiseModal({ row, onClose }: { row: any; onClose: () => void }) {
  const [f, setF] = useState({ promisedOn: today(), amount: String(row.total), note: '' }); const a = useAct()
  return <Modal title={`Promise to pay: ${row.tenant}`} onClose={onClose}><form onSubmit={async e => { e.preventDefault(); if (await a.run(() => api('/promises', { body: { tenantId: row.tenant_id, promisedOn: f.promisedOn, amount: Number(f.amount), note: f.note || undefined } }))) onClose() }}>
    <div className="row"><Field label="Will pay by" type="date" value={f.promisedOn} set={v => setF({ ...f, promisedOn: v })} /><Num label="Amount (KSh)" value={f.amount} set={v => setF({ ...f, amount: v })} /></div><Field label="Note" value={f.note} set={v => setF({ ...f, note: v })} required={false} /><Err e={a.err} /><button className="btn" disabled={a.busy}>Save promise</button></form></Modal>
}
function Promises() { const l = useLoad<any[]>(() => api('/promises')); return <><Loading d={l.data} e={l.err} /><Table rows={l.data ?? []} empty="No promises recorded." cols={[{ h: 'Tenant', r: r => r.tenant }, { h: 'Promised for', r: r => day(r.promised_on) }, { h: 'Amount', cls: 'num', r: r => kes(r.amount) }, { h: 'Note', r: r => r.note ?? '' }, { h: 'Result', r: r => <Status s={r.status} /> }]} /></> }
function Escalations({ me }: { me: Me }) {
  const l = useLoad<any[]>(() => api('/escalations')); const a = useAct()
  return <><p className="hint">Rent unpaid past the number of days set in Settings. Record what you did, then mark it handled.</p><Loading d={l.data} e={l.err} /><Err e={a.err} /><Table rows={l.data ?? []} empty="Nothing escalated." cols={[{ h: 'Tenant', r: r => r.tenant }, { h: 'Unit', r: r => r.unit }, { h: 'Invoice', r: r => '#' + r.number }, { h: 'Days overdue', r: r => r.days_overdue }, { h: 'Owed', cls: 'num', r: r => kes(r.balance) }, { h: 'Status', r: r => <Status s={r.status} /> },
    { h: '', r: r => r.status === 'open' && isMgr(me.role) ? <button className="btn alt" onClick={() => { const note = prompt('What action was taken?'); if (note) a.run(async () => { await api(`/escalations/${r.id}/resolve`, { body: { note } }); l.reload() }) }}>Mark handled</button> : r.note ?? '' }]} /></>
}
