import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, TOKEN } from './api'
import { Err, Modal, Table, when, useLoad } from './ui'
import { useInstall } from './install'
import { InstallPopup } from './InstallPopup'
import { Auth, AcceptInvite, ResetPassword, Forgot, ChangePassword, AccountPage } from './Auth'
import type { Me, Role } from './types'
import { Dashboard, PropertiesPage, TenantsPage, LeasesPage } from './Staff1'
import { RentPage, PaymentsPage, ArrearsPage } from './Staff2'
import { MaintenancePage, InspectionsPage, ReportsPage, OwnerStatement, WorkOrders } from './Staff3'
import { CommsPage, TeamPage, SettingsPage, BillingPage, PlatformPage } from './Staff4'
import { TenantHome, TenantRequests, TenantMessages, TenantNotices } from './Portals'

const NAV: { k: string; label: string; roles: Role[] }[] = [
  { k: 'dashboard', label: 'Overview', roles: ['admin', 'manager', 'agent', 'accountant', 'owner'] },
  { k: 'properties', label: 'Properties', roles: ['admin', 'manager', 'agent'] }, { k: 'tenants', label: 'Tenants', roles: ['admin', 'manager', 'agent', 'accountant'] }, { k: 'leases', label: 'Leases', roles: ['admin', 'manager', 'agent'] },
  { k: 'rent', label: 'Rent', roles: ['admin', 'manager', 'agent', 'accountant'] }, { k: 'payments', label: 'Payments', roles: ['admin', 'manager', 'accountant', 'agent'] }, { k: 'arrears', label: 'Overdue', roles: ['admin', 'manager', 'agent', 'accountant'] },
  { k: 'maintenance', label: 'Maintenance', roles: ['admin', 'manager', 'agent', 'accountant'] }, { k: 'inspections', label: 'Inspections', roles: ['admin', 'manager', 'agent'] }, { k: 'reports', label: 'Reports', roles: ['admin', 'manager', 'agent', 'accountant'] },
  { k: 'comms', label: 'Messages', roles: ['admin', 'manager', 'agent'] }, { k: 'team', label: 'Team', roles: ['admin', 'manager'] }, { k: 'settings', label: 'Settings', roles: ['admin', 'manager'] }, { k: 'billing', label: 'Subscription', roles: ['admin'] },
  { k: 'home', label: 'Home', roles: ['tenant'] }, { k: 'requests', label: 'Repairs', roles: ['tenant'] }, { k: 'messages', label: 'Messages', roles: ['tenant'] }, { k: 'notices', label: 'Notices', roles: ['tenant'] },
  { k: 'statement', label: 'Statements', roles: ['owner'] }, { k: 'approvals', label: 'Approvals', roles: ['owner'] }, { k: 'jobs', label: 'My jobs', roles: ['contractor'] },
]
const FIRST: Record<string, string> = { tenant: 'home', owner: 'dashboard', contractor: 'jobs' }

function Bell({ me, onOpen }: { me: Me; onOpen: () => void }) { return <button className="bell" aria-label={`Notifications${me.unread ? `, ${me.unread} new` : ''}`} onClick={onOpen}>🔔{me.unread > 0 && <b>{me.unread}</b>}</button> }
function Notifications({ onClose }: { onClose: () => void }) {
  const n = useLoad<any>(() => api('/notifications'))
  useEffect(() => { if (n.data?.unread) api('/notifications/read', { body: {} }).catch(() => undefined) }, [n.data])
  return <Modal title="Notifications" onClose={onClose}><Err e={n.err} /><Table rows={n.data?.items ?? []} empty="Nothing new." cols={[{ h: 'When', r: (r: any) => when(r.created_at) }, { h: 'What', r: (r: any) => <><b>{r.title}</b>{r.body && <><br /><small>{r.body}</small></>}</> }]} /></Modal>
}

/** On a phone or small screen the menu is hidden until the floating button on the left is pressed. */
function NavMenu({ items, cur, go }: { items: { k: string; label: string }[]; cur: string; go: (k: string) => void }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (!open) return; const h = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }; addEventListener('keydown', h); return () => removeEventListener('keydown', h) }, [open])
  return <>
    <button className="fab" aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} aria-controls="mobile-menu" onClick={() => setOpen(!open)}>{open ? '✕' : '☰'}</button>
    {open && <><div className="menu-scrim" onClick={() => setOpen(false)} /><nav id="mobile-menu" className="menu-panel" aria-label="Main menu">{items.map(n => <button key={n.k} className={cur === n.k ? 'on' : ''} onClick={() => { go(n.k); setOpen(false) }}>{n.label}</button>)}</nav></>}</>
}

export default function App() { return <><Inner /><InstallPopup /></> }

function Inner() {
  const [me, setMe] = useState<Me | null>(null); const [netErr, setNetErr] = useState(''); const [ready, setReady] = useState(false); const [view, setView] = useState<string | null>(null); const [hash, setHash] = useState(location.hash); const [bell, setBell] = useState(false); const install = useInstall(); const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => { const h = () => setHash(location.hash); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h) }, [])
  useEffect(() => { const h = () => setMe(null); addEventListener('rf-auth-lost', h); return () => removeEventListener('rf-auth-lost', h) }, [])
  useEffect(() => { const up = () => setOnline(true), down = () => setOnline(false); addEventListener('online', up); addEventListener('offline', down); return () => { removeEventListener('online', up); removeEventListener('offline', down) } }, [])
  // Signed-in people stay signed in: a login is only asked for when the server says the session is over (never because the phone is offline).
  const loadMe = useCallback(() => { api<Me>('/me').then(m => { setMe(m); setNetErr('') }).catch(e => { if (e instanceof ApiError && e.status < 500) { setMe(null); setNetErr('') } else setNetErr(e instanceof ApiError ? 'The server had a problem.' : 'No connection.') }).finally(() => setReady(true)) }, [])
  useEffect(loadMe, [loadMe])
  useEffect(() => { if (!me) return; const t = setInterval(() => { api<Me>('/me').then(setMe).catch(() => undefined) }, 60000); return () => clearInterval(t) }, [me?.id])
  useEffect(() => { if (!netErr) return; const t = setInterval(loadMe, 15000); addEventListener('online', loadMe); return () => { clearInterval(t); removeEventListener('online', loadMe) } }, [netErr, loadMe])
  const signedIn = (t: string) => { localStorage.setItem(TOKEN, t); location.hash = ''; setReady(false); setView(null); loadMe() }
  const signOut = async () => { await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined); localStorage.removeItem(TOKEN); setMe(null); setView(null) }
  const token = new URLSearchParams(hash.split('?')[1] ?? '').get('token') ?? ''
  if (hash.startsWith('#/invite')) return <AcceptInvite token={token} onDone={signedIn} />
  if (hash.startsWith('#/reset')) return <ResetPassword token={token} />
  if (hash.startsWith('#/forgot')) return <Forgot />
  if (!ready) return <p className="pad">Loading…</p>
  if (!me && netErr) return <div className="auth"><div className="card"><h1>Can't reach RentFlow</h1><p>{netErr} Check your internet connection. You are still signed in and nothing was lost.</p><button className="btn" onClick={loadMe}>Try again</button></div></div>
  if (!me) return <Auth onAuth={signedIn} />
  if (me.must_change_password) return <ChangePassword forced onDone={t => { localStorage.setItem(TOKEN, t); loadMe() }} onCancel={signOut} />
  const items = me.is_platform ? [{ k: 'platform', label: 'Accounts', roles: ['admin'] as Role[] }] : NAV.filter(n => n.roles.includes(me.role))
  const cur = view && (view === 'account' || items.some(i => i.k === view)) ? view : me.is_platform ? 'platform' : FIRST[me.role] ?? 'dashboard'
  const sub = me.sub; const daysLeft = Math.max(0, Math.ceil((new Date(sub.periodEnd).getTime() - Date.now()) / 864e5))
  const go = (v: string) => setView(v)
  return (<>
    <header><div className="top"><img className="logo" src="/onyx-symbol.png" alt="" width="28" height="28" /><b>RentFlow</b><span className="by">by OnyxTech</span><span className="sp" />{!me.is_platform && <Bell me={me} onOpen={() => setBell(true)} />}{install.canInstall && !install.installed && <button className="inst" onClick={() => { void install.run() }}>Install app</button>}<span className="by">{sub.account}</span><button onClick={() => go('account')} className={cur === 'account' ? 'on' : ''}>Account</button><button onClick={signOut}>Sign out</button></div>
      <nav className="navlinks" aria-label="Main">{items.map(n => <button key={n.k} className={cur === n.k ? 'on' : ''} onClick={() => go(n.k)}>{n.label}</button>)}</nav></header>
    {!online && <div className="banner warn" role="status">You are offline. RentFlow needs a connection to save changes.</div>}
    {sub.demo && <div className="demo" role="status">This is a demo workspace with sample data. Everything named (Demo) is safe to delete.</div>}
    {!me.is_platform && sub.state === 'trialing' && <div className="banner info">Free trial: {daysLeft} day(s) left. {me.role === 'admin' ? <a href="#/" onClick={e => { e.preventDefault(); go('billing') }}>Choose a plan</a> : ''}</div>}
    {!me.is_platform && sub.state === 'grace' && <div className="banner warn">The subscription has expired. Renew within a few days to keep adding and changing records.{me.role === 'admin' && <> <a href="#/" onClick={e => { e.preventDefault(); go('billing') }}>Renew now</a></>}</div>}
    {!me.is_platform && sub.state === 'suspended' && <div className="banner warn">The subscription has expired, so records are read-only until it is renewed.{me.role === 'admin' && <> <a href="#/" onClick={e => { e.preventDefault(); go('billing') }}>Renew now</a></>}</div>}
    <main>
      {cur === 'account' && <AccountPage name={me.name} email={me.email} role={me.role} canInstall={install.canInstall} install={() => { void install.run() }} mfaEnabled={me.mfa_enabled} onMfaChange={loadMe} />}
      {cur === 'dashboard' && <><h1>Overview</h1><Dashboard me={me} go={go} /></>}{cur === 'properties' && <PropertiesPage me={me} />}{cur === 'tenants' && <TenantsPage me={me} />}{cur === 'leases' && <LeasesPage me={me} />}
      {cur === 'rent' && <RentPage me={me} />}{cur === 'payments' && <PaymentsPage me={me} />}{cur === 'arrears' && <ArrearsPage me={me} />}{cur === 'maintenance' && <MaintenancePage me={me} />}{cur === 'inspections' && <InspectionsPage me={me} />}
      {cur === 'reports' && <ReportsPage me={me} />}{cur === 'comms' && <CommsPage me={me} />}{cur === 'team' && <TeamPage me={me} />}{cur === 'settings' && <SettingsPage me={me} />}{cur === 'billing' && <BillingPage />}{cur === 'platform' && <PlatformPage />}
      {cur === 'home' && <TenantHome me={me} />}{cur === 'requests' && <TenantRequests me={me} />}{cur === 'messages' && <TenantMessages />}{cur === 'notices' && <TenantNotices />}
      {cur === 'statement' && <><h1>Statements</h1><OwnerStatement me={me} /></>}{cur === 'approvals' && <><h1>Quotes waiting for your approval</h1><WorkOrders me={me} defaultAppr /></>}{cur === 'jobs' && <><h1>My jobs</h1><WorkOrders me={me} /></>}
    </main>{items.length > 0 && <NavMenu items={items} cur={cur} go={go} />}{bell && <Notifications onClose={() => { setBell(false); loadMe() }} />}</>)
}
