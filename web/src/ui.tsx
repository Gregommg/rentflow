import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { api, apiBlob, errMsg } from './api'

export const kes = (n: number | string | null | undefined) => 'KSh ' + Number(n ?? 0).toLocaleString('en-KE', { maximumFractionDigits: 2 })
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' })
export const addDays = (n: number) => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' })
export const when = (d: string) => new Date(d).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
export const day = (d: string | null | undefined) => (d ? String(d).slice(0, 10) : '')
export const monthNow = () => today().slice(0, 7)
export const pretty = (s: string) => String(s ?? '').replace(/_/g, ' ')

export function Field(p: { label: string; value: string; set: (v: string) => void; type?: string; required?: boolean; placeholder?: string; hint?: string }) {
  return <label>{p.label}<input type={p.type ?? 'text'} value={p.value} placeholder={p.placeholder} required={p.required ?? true} onChange={e => p.set(e.target.value)} />{p.hint && <span className="hint">{p.hint}</span>}</label>
}
export function Num(p: { label: string; value: string; set: (v: string) => void; required?: boolean; hint?: string; step?: string }) {
  return <label>{p.label}<input type="number" inputMode="decimal" min="0" step={p.step ?? 'any'} value={p.value} required={p.required ?? true} onChange={e => p.set(e.target.value)} />{p.hint && <span className="hint">{p.hint}</span>}</label>
}
export function Select(p: { label: string; value: string; set: (v: string) => void; options: { v: string; l: string }[]; required?: boolean; blank?: string }) {
  return <label>{p.label}<select value={p.value} required={p.required ?? false} onChange={e => p.set(e.target.value)}>{p.blank !== undefined && <option value="">{p.blank}</option>}{p.options.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}</select></label>
}
export function Area(p: { label: string; value: string; set: (v: string) => void; required?: boolean }) { return <label>{p.label}<textarea value={p.value} required={p.required ?? false} onChange={e => p.set(e.target.value)} /></label> }
export function Check(p: { label: string; value: boolean; set: (v: boolean) => void }) { return <label><input type="checkbox" checked={p.value} onChange={e => p.set(e.target.checked)} /> {p.label}</label> }
export const Err = ({ e }: { e: string }) => (e ? <p className="err" role="alert">{e}</p> : null)
export const Ok = ({ m }: { m: string }) => (m ? <p className="ok" role="status">{m}</p> : null)
export const Badge = ({ t, k }: { t: string; k?: 'good' | 'warn' | 'bad' | 'info' }) => <span className={'badge ' + (k ?? '')}>{pretty(t)}</span>
export const Stat = ({ label, value, sub, bad }: { label: string; value: ReactNode; sub?: ReactNode; bad?: boolean }) => <div className="stat"><span className="mute">{label}</span><b className={bad ? 'bad-n' : ''}>{value}</b>{sub && <small className="mute">{sub}</small>}</div>
const KIND: Record<string, 'good' | 'warn' | 'bad' | 'info'> = { paid: 'good', active: 'good', completed: 'good', closed: 'good', approved: 'good', allocated: 'good', occupied: 'good', cleared: 'good', done: 'good', kept: 'good', open: 'info', submitted: 'info', pending: 'info', vacant: 'warn', draft: 'warn', pending_approval: 'warn', quoted: 'warn', assigned: 'info', in_progress: 'info', unallocated: 'warn', requested: 'warn', trialing: 'info', grace: 'warn', suspended: 'bad', overdue: 'bad', void: 'bad', rejected: 'bad', failed: 'bad', broken: 'bad', terminated: 'bad', cancelled: 'bad', urgent: 'bad', high: 'warn', declined: 'bad' }
export const Status = ({ s }: { s: string }) => <Badge t={s} k={KIND[s]} />

/** Loads data from the server and lets the page reload it after a change. */
export function useLoad<T = any>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null); const [err, setErr] = useState(''); const [n, setN] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { let on = true; setErr(''); fn().then(d => { if (on) setData(d) }).catch(e => { if (on) setErr(errMsg(e)) }); return () => { on = false } }, [n, ...deps])
  return { data, err, reload: useCallback(() => setN(x => x + 1), []) }
}
/** Runs a button action with a busy flag, shows the server's message on failure. */
export function useAct() {
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [msg, setMsg] = useState('')
  const run = async (fn: () => Promise<unknown>, ok = '') => { setBusy(true); setErr(''); setMsg(''); try { await fn(); if (ok) setMsg(ok); return true } catch (e) { setErr(errMsg(e)); return false } finally { setBusy(false) } }
  return { busy, err, msg, run, setErr, setMsg }
}
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => { const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }; addEventListener('keydown', h); return () => removeEventListener('keydown', h) }, [onClose])
  return <div className="scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className={'sheet' + (wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-label={title}><button className="modalx" aria-label="Close" onClick={onClose}>×</button><h2>{title}</h2>{children}</div></div>
}
export function Tabs<T extends string>({ tabs, value, set }: { tabs: { k: T; l: string }[]; value: T; set: (k: T) => void }) {
  return <div className="tabs" role="tablist">{tabs.map(t => <button key={t.k} role="tab" aria-selected={t.k === value} className={t.k === value ? 'on' : ''} onClick={() => set(t.k)}>{t.l}</button>)}</div>
}
export type Col<T> = { h: string; r: (row: T) => ReactNode; cls?: string }
export function Table<T>({ rows, cols, onRow, empty }: { rows: T[]; cols: Col<T>[]; onRow?: (r: T) => void; empty?: string }) {
  if (!rows.length) return <p className="mute">{empty ?? 'Nothing here yet.'}</p>
  return <div className="wrap"><table className="cards"><thead><tr>{cols.map(c => <th key={c.h} className={c.cls}>{c.h}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i} className={onRow ? 'link' : ''} onClick={onRow ? () => onRow(r) : undefined}>{cols.map(c => <td key={c.h} data-label={c.h} className={c.cls}>{c.r(r)}</td>)}</tr>)}</tbody></table></div>
}
export const Loading = ({ d, e }: { d: unknown; e: string }) => (e ? <Err e={e} /> : d ? null : <p className="mute">Loading…</p>)

export async function downloadFile(path: string, name: string) {
  const b = await apiBlob(path); const url = URL.createObjectURL(b); const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}
/** Small bar chart: billed against collected per month. */
export function TrendChart({ rows }: { rows: { month: string; billed: number; collected: number }[] }) {
  const max = Math.max(1, ...rows.flatMap(r => [r.billed, r.collected]))
  return <div><div className="dbars" role="img" aria-label="Rent billed and collected per month">{rows.map(r => <div className="g" key={r.month}><div className="pair"><i title={'Billed ' + kes(r.billed)} style={{ height: `${(r.billed / max) * 100}%` }} /><i className="c" title={'Collected ' + kes(r.collected)} style={{ height: `${(r.collected / max) * 100}%` }} /></div><small>{r.month.slice(5)}</small></div>)}</div>
    <p className="legend hint"><span style={{ color: '#6c00ff' }}>■ Billed</span><span style={{ color: '#12a150' }}>■ Collected</span></p></div>
}
export const isPhoneNarrow = () => typeof window !== 'undefined' && window.innerWidth < 700
export { api, errMsg }
