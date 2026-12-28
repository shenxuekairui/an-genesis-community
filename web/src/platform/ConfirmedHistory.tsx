import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Equal } from '@sinclair/typebox/value'
import type { RecordDetail } from '../../../contracts/records.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { BodyEditor, type ConfirmedEdit } from './BodyEditor.tsx'
import { checkedBodies, MobileBodyComparison } from './MobileBodyComparison.tsx'
import { readConfirmedHistory } from './confirmed-history.ts'
import type { DeliveryStatus } from './delivery-history.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import styles from './confirmed-history.module.css'

type Props = {
  store: Awaited<ReturnType<typeof openDeviceDrafts>>, signal: AbortSignal,
  row: DeliveryStatus | undefined, trigger: HTMLElement | undefined,
  fallback: () => HTMLElement | null, onExpired: () => void, onClose: () => void, paused?: boolean,
  offline: boolean, dirty: boolean, onDirty: (value: boolean) => void,
  catalogHistory?: readonly RecordDetail[] | undefined,
}

const labels = {
  purpose: '目的', plan: '计划', materials: '材料', procedure: '步骤',
  observation: '观察', result: '结果', interpretation: '分析', todo: '待办',
} satisfies Record<keyof RecordDetail['sections'], string>

const eventLabels = { observation: '观察', measurement: '测量', return: '回传', note: '备注' }

export function Snapshot({ versions, initialVersion = versions.length }: {
  versions: RecordDetail[], initialVersion?: number,
}) {
  const [index, setIndex] = useState(initialVersion - 1)
  const selectorId = useId()
  const record = versions[index]!
  return <div className={styles.snapshot}>
    <label htmlFor={selectorId}>电脑端版本</label>
    <select id={selectorId} value={index} onChange={event => setIndex(Number(event.target.value))}>
      {versions.map((item, i) => <option key={item.revisionId} value={i}>
        第 {item.version} 版{i === versions.length - 1 ? '（最新）' : ''}
      </option>)}
    </select>
    <p>修改时间 <time dateTime={record.modifiedAt}>{new Date(record.modifiedAt).toLocaleString('zh-CN')}</time></p>
    <p>来源引用 {record.sourceRefs.length} 条 · 此处未核验原件</p>
    {record.mergedInto && <p>此记录已合并到其他记录。</p>}
    <h3>正文</h3>
    <p dir="auto" className={styles.text}>{record.body || '无正文'}</p>
    {(Object.keys(labels) as Array<keyof typeof labels>).map(key => record.sections[key] && <div key={key}>
      <h3>{labels[key]}</h3>
      <p dir="auto" className={styles.text}>{record.sections[key]}</p>
    </div>)}
    {record.events.map(event => <div key={event.id}>
      <h3>{eventLabels[event.kind]} · {new Date(event.recordedAt).toLocaleString('zh-CN')}</h3>
      <p dir="auto" className={styles.text}>{event.body}</p>
    </div>)}
  </div>
}

function failure(code: unknown) {
  switch (code) {
    case 'RECORD_UNAVAILABLE': return '当前账号无法查看这条记录，请在电脑端核对。'
    case 'INVALID_RESPONSE': return '无法核实记录内容，已停止显示。'
    case 'HISTORY_UNAVAILABLE': return '未能读取完整版本历史，请稍后重试。'
    default: return '暂时无法读取电脑端记录，请检查网络后重试。'
  }
}

function generationOf(store: Props['store']) {
  try { return store.generation } catch { return null }
}

type SaveCheck = { prefix: RecordDetail[], saved: ConfirmedEdit }

// A replay may confirm an older pending edit, and a later edit may have arrived
// since the receipt. Verify the exact position, not just the newest revision.
function matchesSave(versions: RecordDetail[], { prefix, saved }: SaveCheck) {
  const { baseVersion, baseRevisionId, body, receipt } = saved
  const prior = versions[baseVersion - 1]
  const written = versions[baseVersion]
  if (!prior || prior.revisionId !== baseRevisionId || !written || versions.length < prefix.length) return false
  if (receipt !== null && (receipt?.version !== written.version || receipt.revisionId !== written.revisionId)) return false
  // A text-only edit must preserve even the order and versions of source references.
  const expected = { ...prior, body, revisionId: written.revisionId, version: baseVersion + 1, modifiedAt: written.modifiedAt }
  return Equal(expected, written) && prefix.every((snapshot, index) => Equal(snapshot, versions[index]))
}

function Read({ store, signal, row: selection, onExpired, onClose, onDirty, paused, offline, dirty, confirming,
  catalogHistory }: Props & {
  row: DeliveryStatus, confirming: boolean,
}) {
  const [result, setResult] = useState<ReturnType<typeof checkedBodies> | string>()
  const [comparing, setComparing] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const pendingCheck = useRef<SaveCheck | null>(null)
  const generation = signal.aborted ? null : generationOf(store)
  // One opening owns the selected receipt. Recreating an equivalent list row must not reload over an edit.
  const [owner] = useState(() => ({ store, signal, generation, row: selection }))
  const { row } = owner
  const live = generation !== null && generation === owner.generation && store === owner.store && signal === owner.signal
  const expired = useRef(false)
  const editor = useRef<HTMLFieldSetElement>(null)
  const callbacks = useRef({ onExpired, onClose, paused, comparing, confirming })
  useLayoutEffect(() => {
    if (callbacks.current.confirming && !confirming && !paused) {
      const area = editor.current
      const target = area?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)') ??
        area?.closest('dialog')?.querySelector<HTMLSelectElement>('select:not(:disabled)')
      target?.focus()
    }
    callbacks.current = { onExpired, onClose, paused, comparing, confirming }
    if (confirming) setComparing(false)
  }, [onExpired, onClose, paused, comparing, confirming])

  useLayoutEffect(() => {
    const expire = () => {
      if (expired.current || signal.aborted) return
      expired.current = true
      callbacks.current.onExpired()
    }
    if (!live) {
      setResult(undefined)
      expire()
      return
    }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const revoke = () => {
      cancel()
      pendingCheck.current = null
      setResult(undefined)
      setComparing(false)
    }
    const back = (event: Event) => {
      // Chromium may invoke the notebook's window listener first. It prevents
      // navigation but leaves dismissal to this open modal.
      event.preventDefault()
      event.stopImmediatePropagation()
      if (callbacks.current.paused) return
      if (callbacks.current.comparing) return setComparing(false)
      cancel()
      callbacks.current.onClose()
    }
    signal.addEventListener('abort', revoke, { once: true })
    window.addEventListener('eln-device-back', back, true)
    async function read() {
      // Skip a discarded mount before starting any network request.
      await Promise.resolve()
      if (signal.aborted || controller.signal.aborted) return
      if (generationOf(store) !== owner.generation) return expire()
      try {
        const versions = await readConfirmedHistory(store, row, controller.signal)
        if (controller.signal.aborted) return
        if (!versions.length) throw new Error('HISTORY_UNAVAILABLE')
        if (!row.recordId || row.state !== 'confirmed') throw new Error('INVALID_RESPONSE')
        // The receipt binds the first note revision. The local draft number is unrelated.
        const result = checkedBodies({ recordId: row.recordId, kind: 'note', version: 1 }, versions)
        // A search hit can gain revisions, but the history just shown to the
        // user must still be the exact prefix of this receipt's history.
        if (catalogHistory && !catalogHistory.every((item, i) => Equal(item, result.versions[i]))) {
          throw new Error('INVALID_RESPONSE')
        }
        if (pendingCheck.current && !matchesSave(result.versions, pendingCheck.current)) {
          throw new Error('INVALID_RESPONSE')
        }
        pendingCheck.current = null
        setResult(result)
      } catch (error) {
        if (controller.signal.aborted) return
        const code = error instanceof Error ? error.message : undefined
        if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') return expire()
        setResult(failure(code))
      }
    }
    void read()
    return () => {
      cancel()
      signal.removeEventListener('abort', revoke)
      window.removeEventListener('eln-device-back', back, true)
    }
  }, [store, row, signal, owner.generation, attempt, live, catalogHistory])

  if (!live) return null
  if (!result) return <p role="status">正在读取电脑端记录…</p>
  if (typeof result === 'string') return <>
    <p role="alert">{result}</p>
    <button type="button" className={styles.retry} disabled={offline || paused} onClick={() => {
      setResult(undefined)
      setAttempt(value => value + 1)
    }}>重新读取</button>
  </>
  const locked = comparing || offline || paused || confirming
  return <>
    {comparing && dirty && <p>本次输入仍保留在编辑区，可返回单版查看。</p>}
    <MobileBodyComparison {...result} comparing={comparing} onChange={setComparing} disabled={!!paused || confirming} />
    <div hidden={comparing}>
      <Snapshot versions={result.versions} />
      {offline && <p role="status">离线期间保留未发送的输入，联网后可继续编辑。</p>}
    </div>
    <fieldset ref={editor} hidden={comparing} disabled={locked} style={{ margin: 0, border: 0, padding: 0, minWidth: 0 }}
      onClickCapture={event => { if (locked) event.stopPropagation() }}
      onChangeCapture={event => { if (locked) event.stopPropagation() }}>
      <BodyEditor store={store} signal={signal} row={row} versions={result.versions} onExpired={onExpired}
        onDirty={onDirty} onRefresh={saved => {
          // Retain the check across pause, offline errors and explicit read retries.
          if (saved) pendingCheck.current = { prefix: result.versions, saved }
          setComparing(false)
          // The send may have started before a pause or loss of connectivity.
          if (offline || paused) {
            setResult('暂时无法刷新版本。请在联网并核验身份后重新读取电脑端记录。')
            return
          }
          setResult(undefined)
          setAttempt(value => value + 1)
        }} />
    </fieldset>
  </>
}

export function ConfirmedHistory(props: Props) {
  const { row, trigger, fallback, onClose, dirty } = props
  const [confirm, setConfirm] = useState<string>()
  const confirming = !!row && confirm === row.operationId && dirty
  const resume = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { if (confirming && !props.paused) resume.current?.focus() }, [confirming, props.paused])
  useLayoutEffect(() => {
    if (!dirty || !row) setConfirm(undefined)
  }, [dirty, row])
  const close = () => {
    if (props.paused) return
    if (dirty && row) setConfirm(row.operationId)
    else onClose()
  }
  return createPortal(<Dialog open={!!row && !props.paused} title="电脑端记录" onClose={close}
    description="电脑端版本与本机草稿分别编号。仅可修改最新版本的正文。"
    initialFocusRef={confirming ? resume : undefined} returnFocusTo={trigger} getFallbackFocusTarget={fallback}>
    {confirming && <div role="alert">
      <p>本次修改尚未确认，关闭可能丢失输入。已发出的请求仍可能完成。</p>
      <button type="button" ref={resume} className={styles.retry} onClick={() => setConfirm(undefined)}>继续编辑</button>
      <button type="button" className={styles.retry} onClick={() => {
        setConfirm(undefined)
        onClose()
      }}>仍然关闭</button>
    </div>}
    {row && <Read key={[row.operationId, row.draftId, row.version, row.recordId, row.state].join('/')}
      {...props} row={row} confirming={confirming} onClose={close} onExpired={() => {
        onClose()
        props.onExpired()
      }} />}
  </Dialog>, document.body)
}
