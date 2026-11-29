import { useEffect, useState } from 'react'
import { dismissInstall, hiddenByChoice, isAndroid, isIos, useInstall } from './install'

/** A small popup offering to install RentFlow like an app. Not shown if it is already installed, or if the person said "Not now" in the last week. */
export function InstallPopup() {
  const inst = useInstall(); const [ready, setReady] = useState(false)
  useEffect(() => { const t = setTimeout(() => setReady(true), (window as any).__RF_INSTALL_DELAY_MS ?? 2500); return () => clearTimeout(t) }, [])
  const mobile = isIos() || isAndroid()
  if (!ready || inst.installed || hiddenByChoice() || (!inst.canInstall && !mobile)) return null   // on a computer, only when the browser can install it
  return <div className="install" role="dialog" aria-label="Install RentFlow">
    <img src="/icon-192.png" alt="" width="44" height="44" />
    <div><b>Install RentFlow</b><p>Add it to your {mobile ? 'home screen' : 'device'} so it opens like an app and keeps you signed in.</p>
      {inst.canInstall ? <button className="btn" onClick={() => { void inst.run() }}>Install app</button>
        : isIos() ? <p className="hint">Tap the <b>Share</b> button in Safari, then <b>Add to Home Screen</b>.</p>
        : <p className="hint">Open your browser menu (⋮) and choose <b>Install app</b> or <b>Add to Home screen</b>.</p>}
      {' '}<button className="btn alt" onClick={dismissInstall}>Not now</button></div></div>
}
