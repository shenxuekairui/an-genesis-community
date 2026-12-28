import { useLayoutEffect, useRef, useState } from 'react'
import type { EditPreferences, Preferences } from '../../../contracts/identity.ts'
import { SessionRequestError } from './session-client.ts'
import type { WebAccess } from './web-access.ts'
import styles from './web-main.module.css'

type Home = Preferences['home']
type Port = ReturnType<NonNullable<WebAccess['client']>['bindPreferences']>
type Recovery =
  | { kind: 'pending', patch: EditPreferences, key: string }
  | { kind: 'rejected' | 'conflict' }
  | { kind: 'review', current: Preferences }
const names = { workbench: '工作台', library: '实验库', find: '查找' }
const shortcuts = { daily: '每日记录', workflow: '工作流' } as const

function samePins(left: string[], right: string[]) {
  return left.length === right.length && left.every((pin, i) => pin === right[i])
}

function describe(value: Preferences) {
  const labels = Object.entries(shortcuts).filter(([key]) => value.pins.includes(key)).map(([, name]) => name)
  return names[value.home] + '，' + (labels.length ? '固定' + labels.join('、') : '未固定每日记录或工作流')
}

export function HomePreferences({ port, signal, offline, saved, protect }: {
  port: Port, signal: AbortSignal, offline: boolean, saved: (value: Preferences) => void, protect: (active: boolean) => void
}) {
  const [base, setBase] = useState<Preferences>()
  const [home, setHome] = useState<Home>('workbench')
  const [pins, setPins] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('正在读取首页设置…')
  const [recovery, setRecovery] = useState<Recovery>()
  const lifetime = useRef(signal)
  const dirty = !!base && (home !== base.home || !samePins(pins, base.pins))
  const pending = recovery?.kind === 'pending' ? recovery : undefined
  const review = recovery?.kind === 'review' ? recovery.current : undefined
  const locked = busy || !base || !!pending || !!review || recovery?.kind === 'conflict'
  useLayoutEffect(() => {
    protect(dirty || busy)
    return () => protect(false)
  }, [dirty, busy, protect])
  function show(value: Preferences) {
    setBase(value)
    setHome(value.home)
    setPins(value.pins)
    setRecovery(undefined)
  }
  useLayoutEffect(() => {
    const ctrl = new AbortController()
    const life = AbortSignal.any([ctrl.signal, signal])
    lifetime.current = life
    setBase(undefined)
    setHome('workbench')
    setPins([])
    setRecovery(undefined)
    setBusy(true)
    setMessage('正在读取首页设置…')
    void port.read(life).then(value => {
      if (!life.aborted) { show(value); setMessage('') }
    }, () => {
      if (!life.aborted) setMessage('无法读取设置，请联网后重试。')
    }).finally(() => { if (!life.aborted) setBusy(false) })
    return () => ctrl.abort()
  }, [port, signal])

  async function save() {
    const life = lifetime.current
    if (offline || life.aborted || !base || !dirty || busy || (locked && !pending)) return
    const attempt = pending ?? {
      kind: 'pending' as const, key: crypto.randomUUID(),
      patch: { baseVersion: base.version, ...(home !== base.home ? { home } : {}),
        ...(!samePins(pins, base.pins) ? { pins: [...pins] } : {}) },
    }
    setBusy(true)
    setMessage('正在保存首页设置…')
    try {
      const value = await port.save(attempt.patch, attempt.key, life)
      if (life.aborted) return
      show(value)
      saved(value)
      setMessage('已保存，下次登录时打开所选首页。')
    } catch (error) {
      if (life.aborted) return
      // bindPreferences only passes through conflicts with a checked space,
      // base version and newer K1 snapshot. Other 409s are not proof of rejection.
      if (error instanceof SessionRequestError && error.code === 'VERSION_CONFLICT' && error.status === 409) {
        setRecovery({ kind: 'conflict' })
        setMessage('其他设备已更新设置。本次输入已保留，请重新读取设置并核对。')
      } else if (!pending && error instanceof SessionRequestError && error.written === false) {
        setRecovery({ kind: 'rejected' })
        setMessage('未能保存，已保留本次输入。可修改后保存，或重新读取设置。')
      } else {
        setRecovery(attempt)
        setMessage('保存结果未确认。可用原请求重试保存，或重新读取设置核对。')
      }
    } finally { if (!life.aborted) setBusy(false) }
  }

  async function reload() {
    const life = lifetime.current
    if (offline || life.aborted || busy || (dirty && !recovery)) return
    setBusy(true)
    setMessage('正在读取首页设置…')
    try {
      const current = await port.read(life)
      if (life.aborted) return
      if (!dirty || !base || (current.home === home && samePins(current.pins, pins))) {
        show(current)
        saved(current)
        setMessage(dirty ? '已核对，当前设置与本次输入一致。' : '已重新读取设置。')
      } else if (current.version > base.version) {
        // A newer committed version fences out the old PATCH. Do not rebase
        // until the user chooses which values to keep.
        setRecovery({ kind: 'review', current })
        setMessage('已保留本次输入。请与其他设备的设置核对后选择。')
      } else {
        setMessage(pending ? '尚未读到此次修改，请用原请求重试保存。' : '设置版本未变，已保留本次输入。')
      }
    } catch {
      if (!life.aborted) setMessage(dirty ? '无法读取设置，已保留本次输入。请联网后重试。' : '无法读取设置，请联网后重试。')
    } finally { if (!life.aborted) setBusy(false) }
  }

  function reconcile(current: Preferences, keep: boolean) {
    if (!base || busy) return
    show(current)
    saved(current)
    if (!keep) {
      setMessage('已采用重新读取的设置。')
      return
    }
    // Reapply only the toggles the user changed, preserving unrelated pins.
    const nextHome = home === base.home ? current.home : home
    const nextPins = current.pins.filter(pin => !base.pins.includes(pin) || pins.includes(pin))
    for (const pin of pins) if (!base.pins.includes(pin) && !nextPins.includes(pin)) nextPins.push(pin)
    setHome(nextHome)
    setPins(nextPins)
    setMessage(nextHome === current.home && samePins(nextPins, current.pins)
      ? '已核对，本次修改已在当前设置中。' : '已保留本次修改，请核对后保存首页设置。')
  }

  return <section aria-label="首页设置" className={styles.shortcuts}>
    <label>默认首页 <select disabled={locked} value={home} onChange={e => setHome(e.target.value as Home)}>
      {Object.entries(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select></label>
    {Object.entries(shortcuts).map(([key, name]) => <label key={key}>
      <input type="checkbox" checked={pins.includes(key)} disabled={locked}
        onChange={e => setPins(e.target.checked ? [...pins, key] : pins.filter(p => p !== key))} />固定{name}
    </label>)}
    {pins.length > 12 && <p role="alert">最多固定 12 项，请取消部分固定入口。</p>}
    {offline && <p role="status">当前离线，联网后可继续保存或重新读取设置。</p>}
    <button type="button" disabled={offline || busy || !dirty || (locked && !pending) || pins.length > 12}
      onClick={() => void save()}>{pending ? '重试保存首页设置' : '保存首页设置'}</button>
    <button type="button" disabled={offline || busy || (dirty && !recovery)} onClick={() => void reload()}>重新读取设置</button>
    {review && <>
      <p>已读取第 {review.version} 版 · {describe(review)}</p>
      <button type="button" disabled={busy} onClick={() => reconcile(review, true)}>保留本次修改</button>
      <button type="button" disabled={busy} onClick={() => reconcile(review, false)}>采用已读取设置</button>
    </>}
    {pending && !busy && <details>
      <summary>放弃首页修改</summary>
      <p>服务器可能已保存。放弃后不能再用原请求重试，也不会撤销服务器上的修改。</p>
      <button type="button" onClick={() => {
        setRecovery(undefined)
        setBase(undefined)
        setHome('workbench')
        setPins([])
        setMessage('已停止重试。服务器上的结果仍未确认，请重新读取设置。')
      }}>确认停止重试并放弃本次输入</button>
    </details>}
    {dirty && base && !review && !pending && <button type="button" disabled={busy} onClick={() => {
      show(base)
      setMessage('已放弃此次修改。')
    }}>放弃首页修改</button>}
    {message && <p role="status">{message}</p>}
  </section>
}
