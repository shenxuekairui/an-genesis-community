import { registerPlugin } from '@capacitor/core'
import { Check } from '@sinclair/typebox/value'
import { useLayoutEffect, useRef, useState } from 'react'
import { session, type Session } from '../../../contracts/core.ts'
import { JournalIcon } from '../ui/JournalIcon.tsx'
import styles from './installation.module.css'

export interface DevicePort {
  login(): Promise<Session>
  current(): Promise<Session>
  offline(): Promise<Session>
  logout(): Promise<{ remoteRevoked: boolean }>
}
const native = registerPlugin<DevicePort>('DeviceSession')

export type EntryState = 'first' | 'returning' | 'expired'
type Props = { port?: DevicePort, entry?: EntryState, onAuthenticated?: (account: Session, offline: boolean) => void }

export function DeviceAccount(props: Props) {
  const port = props.port ?? native
  const [binding, setBinding] = useState({ port, serial: 0 })
  if (binding.port !== port) {
    setBinding({ port, serial: binding.serial + 1 })
    return null
  }
  return <Account key={binding.serial} {...props} port={port} />
}

function Account({ port, entry = 'first', onAuthenticated }: Props & { port: DevicePort }) {
  // A prior visit only changes the suggested action. Each entry still requires a native receipt.
  const [returning, setReturning] = useState(entry === 'returning')
  const [message, setMessage] = useState(entry === 'expired' ? '登录已失效，请重新登录。' :
    entry === 'returning' ? '继续使用本机账号，或离线打开草稿。' :
      onAuthenticated ? '仅供测试账号使用。' : '此版本仅支持验证测试账号。')
  const [busy, setBusy] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const inFlight = useRef(false)
  useLayoutEffect(() => { if (entry === 'expired') heading.current?.focus() }, [entry])
  // Native requests cannot be cancelled. Retire their callbacks with this binding.
  useLayoutEffect(() => () => { inFlight.current = false }, [])

  async function run(action: keyof DevicePort) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setMessage(action === 'logout' ? '正在锁定本机…' : '正在确认身份…')
    try {
      if (action === 'logout') {
        const result = await port.logout()
        if (!inFlight.current) return
        if (!result || typeof result.remoteRevoked !== 'boolean' ||
            Object.keys(result).length !== 1 || !Object.hasOwn(result, 'remoteRevoked')) {
          throw new Error('INVALID_RESPONSE')
        }
        const { remoteRevoked } = result
        setReturning(false)
        setMessage(remoteRevoked ? '已退出本机，服务器会话已撤销。' : '已退出本机。远端撤销未确认，请联网后检查设备列表。')
      } else {
        const identity = await port[action]()
        if (!inFlight.current) return
        if (!Check(session, identity)) throw new Error('INVALID_RESPONSE')
        setReturning(true)
        onAuthenticated?.(identity, action === 'offline')
        const label = identity.userId.slice(0, 8)
        setMessage(action === 'offline' ? '已离线验证账号 ' + label + '，联网后需重新核验。' : '服务器已确认账号 ' + label)
      }
    } catch (error) {
      if (!inFlight.current) return
      const code = error instanceof Error ? error.message : undefined
      if (code === 'LOGOUT_REQUIRED') setReturning(true)
      if (code === 'SESSION_EXPIRED' || code === 'SESSION_MISMATCH') setReturning(false)
      setMessage(action === 'logout' ? '本机锁定未确认，请重试退出。' :
        code === 'LOGOUT_REQUIRED' ? '本机已有账号，请点“继续使用”。换账号前请先退出本机。' :
        code === 'SESSION_EXPIRED' || code === 'SESSION_MISMATCH' ? '本机登录已失效，请联网登录。' :
        code === 'REVOCATION_PENDING' ? '上次退出还未完成，请联网后重试。' :
        code === 'RATE_LIMITED' ? '尝试次数过多，请稍后重试。' :
        code === 'CANCELLED' ? '已取消登录。' : '身份未确认，请检查连接与账号后重试。')
    } finally {
      if (inFlight.current) setBusy(false)
      inFlight.current = false
    }
  }

  const online = (action: 'current' | 'login', primary: boolean) =>
    <button type="button" className={primary ? styles.primary : styles.secondary}
      disabled={busy} onClick={() => run(action)}>
      {action === 'login' ? '登录' : '继续使用'}
      {primary && <JournalIcon name="arrow" size={22} />}
    </button>

  return <>
    <section className={styles.card}>
      <h2 ref={heading} tabIndex={-1}>{onAuthenticated ? '实验手记' : '验证账号'}</h2>
      <p className={styles.feedback} role="status" aria-atomic="true">{message}</p>
      {online(returning ? 'current' : 'login', true)}
      <div className={styles.options}>
        {online(returning ? 'login' : 'current', false)}
        <button type="button" className={styles.secondary} disabled={busy} onClick={() => run('offline')}>
          离线打开
        </button>
      </div>
    </section>
    <div className={styles.exit}>
      <button type="button" disabled={busy} onClick={() => run('logout')}>退出本机</button>
    </div>
  </>
}
