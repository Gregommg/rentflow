import { useEffect, useState } from 'react'
// "Install as an app": remembers the browser's install offer so any screen can use it, and remembers if the person said no.
type Offer = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }
let deferred: Offer | null = null
const subs = new Set<() => void>(); const tell = () => subs.forEach(f => f())
const KEY = 'rf_install'
const store = { get: () => { try { return localStorage.getItem(KEY) } catch { return null } }, set: (v: string) => { try { localStorage.setItem(KEY, v) } catch { /* private mode */ } } }
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e as Offer; tell() })
  window.addEventListener('appinstalled', () => { deferred = null; store.set('installed'); tell() })
}
export const isStandalone = () => { try { return (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) || (navigator as any).standalone === true } catch { return false } }
const ua = () => (typeof navigator === 'undefined' ? '' : navigator.userAgent ?? '')
export const isIos = () => /iphone|ipad|ipod/i.test(ua()) || (/Macintosh/.test(ua()) && (navigator.maxTouchPoints ?? 0) > 1)
export const isAndroid = () => /android/i.test(ua())
export function hiddenByChoice() { const v = store.get(); if (v === 'installed') return true; if (v?.startsWith('dismissed:')) return Date.now() - Number(v.slice(10)) < 7 * 864e5; return false }
export function dismissInstall() { store.set('dismissed:' + Date.now()); tell() }
export function useInstall() {
  const [, set] = useState(0)
  useEffect(() => { const f = () => set(n => n + 1); subs.add(f); return () => { subs.delete(f) } }, [])
  return { canInstall: !!deferred, installed: isStandalone() || store.get() === 'installed',
    run: async () => { if (!deferred) return false; const d = deferred; deferred = null; tell(); await d.prompt(); const c = await d.userChoice.catch(() => null); if (c?.outcome === 'accepted') { store.set('installed'); tell(); return true } dismissInstall(); return false } }
}
