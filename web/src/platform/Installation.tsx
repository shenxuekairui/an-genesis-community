import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { Session } from '../../../contracts/core.ts'
import { canDeliver } from './manual-delivery.ts'
import { canCapture } from './device-capture.ts'
import { DeviceNotebook } from './DeviceNotebook.tsx'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { DeviceAccount, type EntryState } from './DeviceAccount.tsx'
import './journal.css'
import styles from './installation.module.css'

type Info = { version: string, code: number, api: number, canProbe: boolean, canAuthenticate?: boolean }
type InstallationPort = {
  inspect(): Promise<Info>
  probe(): Promise<{ ok: boolean }>
}

const native = registerPlugin<InstallationPort>('Installation')
const messages = {
  idle: '可通过开发电脑检查连接。离线启动无需连接。',
  busy: '正在检查开发服务…',
  online: '开发服务可达。仅确认进程在线。',
  offline: '未连接到开发服务。请检查 USB 连接与端口映射。',
}

export function Installation({ port = native }: { port?: InstallationPort }) {
  const [info, setInfo] = useState<Info | null>()
  const [state, setState] = useState<keyof typeof messages>('idle')
  const probeSerial = useRef(0)

  const epoch = useRef(0)
  const [access, setAccess] = useState<{ session: Session, generation: number, offline: boolean }>()
  const [entry, setEntry] = useState<EntryState>('first')
  const close = useCallback((invalid: boolean) => {
    setAccess(undefined)
    setEntry(invalid ? 'expired' : 'returning')
  }, [])

  useLayoutEffect(() => {
    let active = true
    setInfo(undefined)
    setState('idle')
    port.inspect().then(
      details => { if (active) setInfo(details) },
      () => { if (active) setInfo(null) },
    )
    return () => { active = false; probeSerial.current++ }
  }, [port])

  async function check() {
    const request = ++probeSerial.current
    setState('busy')
    try {
      const { ok } = await port.probe()
      if (probeSerial.current === request) setState(ok ? 'online' : 'offline')
    } catch {
      if (probeSerial.current === request) setState('offline')
    }
  }

  const canSave = info?.canAuthenticate && Capacitor.isPluginAvailable('DeviceDrafts')
  if (access) return <DeviceNotebook key={access.generation} access={access} onClose={close} />
  const diagnostics = <>
    <dl>
      <div><dt>内置页面</dt><dd>已载入</dd></div>
      <div><dt>原生环境</dt><dd>{info ? 'Android API ' + info.api : info === null ? '读取失败' : '读取中…'}</dd></div>
      {info && <div><dt>应用版本</dt><dd>{info.version} · {info.code}</dd></div>}
    </dl>
    {info?.canProbe && <>
      <button type="button" className={styles.secondary} onClick={check} disabled={state === 'busy'}>
        {state === 'busy' ? '检查中…' : state === 'idle' ? '检查开发服务' : '重新检查'}
      </button>
      <p role="status">{messages[state]}</p>
    </>}
    <footer>
      内部测试版，仅用合成账号。
      {canSave ? (canCapture() ? '可在本机保存图文草稿。' : '可在本机保存文字草稿。') : '本机草稿功能不可用。'}
      {canSave && canDeliver() ? '在线核验后可手动发送。' : '上传尚未开放。'}
    </footer>
  </>
  return (
    <main className={styles.page}>
      <div className={styles.welcome}>
        <header className={styles.brand}>
          <h1>溯光<span>·</span>格物</h1>
          <p lang="en">AN GENESIS</p>
        </header>
        {info?.canAuthenticate ? <>
          {canSave ? <DeviceAccount entry={entry} onAuthenticated={(session, offline) =>
            setAccess({ session, offline, generation: ++epoch.current })} /> : <DeviceAccount />}
          <details className={styles.details}>
            <summary>连接与版本</summary>
            {diagnostics}
          </details>
        </> : info === undefined ? <p className={styles.loading} role="status">正在打开…</p> :
          <section className={styles.card}>
            <h2>应用检查</h2>
            <p>{info ? '此版本未配置登录服务。' : '无法读取设备信息，请重新打开应用。'}</p>
            {diagnostics}
          </section>}
      </div>
    </main>
  )
}
