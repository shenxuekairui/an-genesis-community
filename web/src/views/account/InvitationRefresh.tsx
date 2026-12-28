import { useCallback, useEffect, useRef, useState } from 'react'
import { mapAccountError } from './account-validation.ts'
import styles from './account.module.css'

export function InvitationRefresh({ load, offline }: { load: () => Promise<void>, offline: boolean }) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const seq = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++seq.current
    setBusy(true)
    setProblem('')
    try { await load() }
    catch (error) { if (current === seq.current) setProblem(mapAccountError(error, 'invite')) }
    finally { if (current === seq.current) setBusy(false) }
  }, [load])
  useEffect(() => {
    if (!offline) void refresh()
    return () => { seq.current++ }
  }, [offline, refresh])
  return <>
    <button type="button" className={styles.secondaryBtn} disabled={offline || busy}
      onClick={() => void refresh()}>刷新邀请状态</button>
    {offline && <p role="status">离线时无法核实邀请状态。</p>}
    {problem && <p role="alert">{problem}</p>}
  </>
}
