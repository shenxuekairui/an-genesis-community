import { useLayoutEffect, useRef, useState } from 'react'
import type { RecordDetail } from '../../../contracts/records.ts'
import { currentBodyEdit, sendBodyEdit, type BodyChange } from './body-edits.ts'
import type { DeliveryStatus } from './delivery-history.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import styles from './confirmed-history.module.css'

// A locally confirmed edit may outlive a lost bridge reply. Only the direct
// acknowledgement supplies a revision ID for the newly written version.
export type ConfirmedEdit = Pick<BodyChange, 'body' | 'baseVersion' | 'baseRevisionId'> & {
  receipt: Awaited<ReturnType<typeof sendBodyEdit>> | null,
}

type Props = {
  store: Awaited<ReturnType<typeof openDeviceDrafts>>, row: DeliveryStatus,
  versions: RecordDetail[], signal: AbortSignal, onExpired: () => void, onRefresh: (saved?: ConfirmedEdit) => void,
  onDirty?: (value: boolean) => void,
}
type Phase = 'checking' | 'ready' | 'unknown' | 'sending' | 'refreshing' | 'locked'
type Input = { merge: boolean, body: string }

const unconfirmed = '未收到本次修改的确认，请核对后再操作。'

function expired(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code
    : error instanceof Error ? error.message : error
  return code === 'SESSION_EXPIRED' || code === 'STALE_SESSION'
}

function liveGeneration(store: Props['store'], signal: AbortSignal) {
  if (signal.aborted) return null
  try { return store.generation } catch (error) {
    if (expired(error)) return null
    throw error
  }
}

export function BodyEditor(props: Props) {
  const { store, signal, row, versions, onExpired } = props
  const latest = versions.at(-1)
  const generation = liveGeneration(store, signal)
  const revoked = useRef<Props['store'] | null>(null)
  useLayoutEffect(() => {
    if (generation === null && !signal.aborted && store !== revoked.current) {
      revoked.current = store
      onExpired()
    }
  }, [generation, store, signal, onExpired])
  const key = [generation, row.operationId, row.recordId, latest?.revisionId].join('/')
  const [binding, setBinding] = useState({ store, signal, key, serial: 0 })
  // Never carry a draft or merge approval to another account, receipt or revision.
  if (binding.store !== store || binding.signal !== signal || binding.key !== key) {
    setBinding({ store, signal, key, serial: binding.serial + 1 })
    return null
  }
  if (!latest || generation === null || row.state !== 'confirmed' || latest.recordId !== row.recordId) return null
  return <Edit key={binding.serial} {...props} latest={latest} generation={generation} />
}

function Edit({ store, signal, row, versions, latest, generation, onExpired, onRefresh, onDirty }: Props & {
  latest: RecordDetail, generation: string,
}) {
  const [phase, setPhase] = useState<Phase>('checking')
  const [local, setLocal] = useState<BodyChange | null>(null)
  const [input, setInput] = useState<Input>()
  const [approved, setApproved] = useState(false)
  const [failure, setFailure] = useState<string>()
  const active = useRef<AbortController | null>(null)
  const callbacks = useRef({ onExpired, onRefresh })
  useLayoutEffect(() => { callbacks.current = { onExpired, onRefresh } }, [onExpired, onRefresh])

  function lock() {
    active.current?.abort()
    setPhase('locked')
    callbacks.current.onExpired()
  }

  async function check(request: AbortController) {
    await Promise.resolve()
    if (request.signal.aborted) return
    if (liveGeneration(store, signal) !== generation) return lock()
    try {
      const change = await currentBodyEdit(store, row, request.signal)
      if (request.signal.aborted) return
      // A lost bridge receipt may already have a durable outcome. Reconcile
      // only the submitted body and its exact baseline.
      const replay = local?.state === 'pending' ? local : null
      if (change && change.state !== 'pending' &&
          change.body === (replay?.body ?? input?.body) &&
          change.baseVersion === (replay?.baseVersion ?? latest.version) &&
          change.baseRevisionId === (replay?.baseRevisionId ?? latest.revisionId)) {
        if (!replay) setInput(undefined)
        setFailure(previous => previous === unconfirmed ? undefined : previous)
      }
      setLocal(change)
      setPhase('ready')
    } catch (error) {
      if (request.signal.aborted) return
      if (expired(error)) return lock()
      setPhase('unknown')
    } finally {
      if (active.current === request) active.current = null
    }
  }

  function startCheck() {
    if (active.current || signal.aborted) return
    const request = new AbortController()
    active.current = request
    setPhase('checking')
    void check(request)
  }

  useLayoutEffect(() => {
    const stop = () => {
      active.current?.abort()
      active.current = null
    }
    const cancel = () => {
      stop()
      setPhase('locked')
    }
    signal.addEventListener('abort', cancel, { once: true })
    startCheck()
    return () => {
      signal.removeEventListener('abort', cancel)
      stop()
    }
  }, [signal])

  const pending = local?.state === 'pending' ? local : null
  const rejected = local?.state === 'rejected' ? local : null
  const conflict = local?.state === 'conflict' || (rejected && latest.version > rejected.baseVersion)
    ? local : null
  const mismatch = rejected && !conflict && (latest.version !== rejected.baseVersion ||
    latest.revisionId !== rejected.baseRevisionId)
  const base = conflict && versions.find(item =>
    item.version === conflict.baseVersion && item.revisionId === conflict.baseRevisionId)
  const outdated = local?.state === 'confirmed' && latest.version <= local.baseVersion
  const needsRefresh = outdated || !!mismatch || (!!conflict && (!base || latest.version <= conflict.baseVersion))
  const editing = input && !pending && !needsRefresh && input.merge === !!conflict
  const ready = phase === 'ready'
  const canSubmit = input && editing && input.body !== latest.body && input.body !== rejected?.body &&
    (!conflict || approved)
  const retained = pending ?? conflict ?? rejected
  // Reusing the original phone text in a merge is a new intent on a different revision.
  const alreadyStored = retained && retained.baseVersion === latest.version &&
    retained.baseRevisionId === latest.revisionId && retained.body === input?.body
  const dirty = !!input && input.body !== latest.body && !alreadyStored
  const preserved = dirty && !editing
  useLayoutEffect(() => {
    onDirty?.(dirty)
    return () => onDirty?.(false)
  }, [dirty, onDirty])

  async function submit() {
    if (!ready || active.current || signal.aborted || preserved || (!pending && !canSubmit)) return
    if (liveGeneration(store, signal) !== generation) return lock()
    const change = pending ?? (input && { baseVersion: latest.version, baseRevisionId: latest.revisionId, body: input.body })
    if (!change) return
    const { baseVersion, baseRevisionId, body } = change
    const request = new AbortController()
    active.current = request
    setPhase('sending')
    setApproved(false)
    setFailure(undefined)
    let receipt: ConfirmedEdit['receipt']
    try {
      receipt = await sendBodyEdit(store, row, baseVersion, baseRevisionId, body, request.signal)
    } catch (error) {
      if (request.signal.aborted) return
      if (expired(error)) return lock()
      const code = error instanceof Error ? error.message : undefined
      setFailure(code === 'COMMAND_TOO_LARGE' || code === 'INVALID_INPUT'
        ? '正文过长或含无效字符，请调整后再发送。'
        : code === 'STORAGE_FULL' ? '本机空间不足，请保留输入并腾出空间，核对修改状态后再试。'
        : unconfirmed)
      setPhase('checking')
      await check(request)
      return
    }
    if (request.signal.aborted) return
    setPhase('refreshing')
    callbacks.current.onRefresh({ baseVersion, baseRevisionId, body, receipt })
  }

  if (phase === 'locked' || signal.aborted) return null
  if (phase === 'refreshing') return <p role="status">正在刷新电脑端版本…</p>
  return <section className={styles.snapshot} aria-label="修改电脑端正文">
    <hr />
    <h3>修改电脑端正文</h3>
    {!outdated && <p>按电脑端最新第 {latest.version} 版编辑，与上方查看的版本无关。来源引用保持不变。</p>}
    {phase === 'checking' && <p role="status">正在核对本机修改…</p>}
    {phase === 'unknown' && <>
      <p role="alert">无法核实本机修改，暂时不能发送。</p>
      <button className={styles.retry} type="button" onClick={startCheck}>重新核对本机修改</button>
    </>}
    {phase === 'sending' && <p role="status">正在发送正文修改…</p>}
    {failure && <p role="alert">{failure}</p>}
    {input && preserved && <>
      <h3>上次输入</h3>
      {input.body === retained?.body
        ? <p>与下方本机修改的正文相同，但所依据的版本不同。</p>
        : <p className={styles.text} dir="auto">{input.body || '空正文'}</p>}
    </>}
    {preserved && (pending || needsRefresh) &&
      <p role="alert">上次输入尚未核实，请先复制保留，再关闭并重新打开记录。</p>}
    {outdated && local && <>
      <p role="status">本机已有更新的确认记录。请刷新电脑端版本后再编辑。</p>
      {!preserved &&
        <button type="button" className={styles.retry} disabled={!ready}
          onClick={() => onRefresh({ ...local, receipt: null })}>刷新电脑端版本</button>}
    </>}
    {pending && <>
      <h3>等待确认的本机修改 · 基于第 {pending.baseVersion} 版</h3>
      <p className={styles.text} dir="auto">{pending.body || '空正文'}</p>
      <p>只能按原内容重试，确认后才能继续编辑。</p>
      <button type="button" className={styles.retry} disabled={!ready || preserved}
        onClick={() => void submit()}>重试原修改</button>
    </>}
    {rejected && <>
      <p role="alert">服务器已拒绝这次修改，原文仍保留在本机。请改正正文后再发送，不能原样重试。</p>
      {!conflict && <>
        <h3>被拒绝的本机修改 · 基于第 {rejected.baseVersion} 版</h3>
        <p className={styles.text} dir="auto">{rejected.body || '空正文'}</p>
        {mismatch && <>
          <p role="alert">无法核实基线原文，暂时不能改正。</p>
          {!preserved && <button type="button" className={styles.retry} disabled={!ready}
            onClick={() => onRefresh()}>刷新电脑端版本</button>}
        </>}
      </>}
    </>}
    {conflict && <>
      <p role="alert">电脑端已有其他修改，请对照原文手工合并。</p>
      <h3>基线原文 · 第 {conflict.baseVersion} 版</h3>
      <p className={styles.text} dir="auto">{base ? base.body || '空正文' : '无法核实基线原文'}</p>
      <h3>本机修改</h3>
      <p className={styles.text} dir="auto">{conflict.body || '空正文'}</p>
      {needsRefresh ? !preserved && <button type="button" className={styles.retry} disabled={!ready}
        onClick={() => onRefresh()}>刷新电脑端版本后再合并</button> : <>
        <h3>电脑端最新正文 · 第 {latest.version} 版</h3>
        <p className={styles.text} dir="auto">{latest.body || '空正文'}</p>
      </>}
    </>}
    {!pending && !needsRefresh && !editing && ready &&
      <button type="button" className={styles.retry}
        onClick={() => {
          setApproved(false)
          const body = preserved && input ? input.body : rejected && !conflict ? rejected.body : latest.body
          setInput({ merge: !!conflict, body })
        }}>
        {conflict ? '手工合并正文' : rejected ? '改正被拒绝的正文' : '编辑最新正文'}
      </button>}
    {input && editing && <>
      <label>{conflict ? '合并后的正文' : rejected ? '改正后的正文' : '新正文'}
        <textarea rows={6} dir="auto" value={input.body} readOnly={!ready}
          style={{ display: 'block', boxSizing: 'border-box', width: '100%', font: 'inherit', padding: 8 }}
          onChange={event => {
            setInput({ ...input, body: event.target.value })
            setApproved(false)
          }} />
      </label>
      <p>输入不会自动保存，关闭前请核对发送结果。</p>
      {conflict && <label style={{ display: 'flex', alignItems: 'center', minHeight: 44 }}>
        <input type="checkbox" disabled={!ready} checked={approved}
          onChange={event => setApproved(event.target.checked)} />
        已核对电脑端第 {latest.version} 版，确认按此版本合并
      </label>}
      <button type="button" className={styles.retry} disabled={!ready || !canSubmit}
        onClick={() => void submit()}>{conflict ? '发送合并正文' : '发送正文修改'}</button>
    </>}
  </section>
}
