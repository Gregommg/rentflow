import { useState, type FormEvent } from 'react'
import { api, errMsg } from './api'
import { Check, Err, Table, downloadFile, useLoad, day } from './ui'
import { isMgr, type Role } from './types'

/** Files attached to a record. People only see files that were shared with their role. */
export function DocsPanel({ entityType, entityId, role, share = [] }: { entityType: string; entityId: string; role: Role; share?: ('tenant' | 'owner' | 'contractor')[] }) {
  const d = useLoad(() => api<any[]>(`/documents?entityType=${entityType}&entityId=${entityId}`), [entityId])
  const [file, setFile] = useState<File | null>(null); const [name, setName] = useState(''); const [vis, setVis] = useState<string[]>([]); const [sens, setSens] = useState(false); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)
  const staff = role === 'admin' || role === 'manager' || role === 'agent'
  async function up(e: FormEvent) {
    e.preventDefault(); if (!file) return setErr('Choose a file first'); setErr(''); setBusy(true)
    try {
      const f = new FormData(); f.append('entityType', entityType); f.append('entityId', entityId); f.append('visibleTo', ['staff', ...vis].join(',')); f.append('sensitive', String(sens)); if (name) f.append('name', name); f.append('file', file)
      await api('/documents', { form: f }); setFile(null); setName(''); setSens(false); setVis([]); d.reload()
    } catch (x) { setErr(errMsg(x)) } finally { setBusy(false) }
  }
  return <div className="card"><h2>Files</h2>
    <Table rows={d.data ?? []} empty="No files yet." cols={[{ h: 'Name', r: r => r.name }, { h: 'Shared with', r: r => r.visible_to.filter((x: string) => x !== 'staff').join(', ') || 'Staff only' }, { h: 'Added', r: r => day(r.created_at) },
      { h: '', r: r => <span className="acts"><button className="btn alt" onClick={() => downloadFile(`/documents/${r.id}/download`, r.name).catch(x => setErr(errMsg(x)))}>Download</button>
        {isMgr(role) && <button className="btn alt" onClick={async () => { if (confirm('Delete this file?')) { await api(`/documents/${r.id}`, { method: 'DELETE' }); d.reload() } }}>Delete</button>}</span> }]} />
    <Err e={d.err || err} />
    {(staff || role === 'tenant' || role === 'contractor') && <form onSubmit={up}><p className="hint">PDF, JPG, PNG or WebP, up to 10 MB.</p>
      <input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={e => setFile(e.target.files?.[0] ?? null)} aria-label="Choose a file" />
      {staff && <><label>Name (optional)<input value={name} onChange={e => setName(e.target.value)} /></label>
        {share.map(s => <Check key={s} label={`Visible to the ${s}`} value={vis.includes(s)} set={v => setVis(v ? [...vis, s] : vis.filter(x => x !== s))} />)}
        {entityType === 'tenant' && <Check label="Sensitive (for example an ID copy): only managers can open it, and each opening is logged" value={sens} set={setSens} />}</>}
      <button className="btn" disabled={busy}>{busy ? 'Uploading…' : 'Upload file'}</button></form>}
  </div>
}
