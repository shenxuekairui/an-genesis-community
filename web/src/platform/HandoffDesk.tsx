import { useLayoutEffect, useRef, useState } from 'react'
import type {
  AttachmentRef, HandoffChoices, HandoffPreview, HandoffPreviewRequest, HandoffResult, HandoffSelection,
} from '../../../contracts/handoff-export.ts'
import type { WorkflowReceipt } from '../../../contracts/workflows.ts'
import { HandoffReview } from './HandoffReview.tsx'
import { HandoffScope, hasHandoffStep } from './HandoffScope.tsx'
import { handoffPreviewLifetime } from './handoff-requests.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './handoff-desk.module.css'

export interface HandoffPort {
  choices(target: WorkflowReceipt, signal: AbortSignal): Promise<HandoffChoices>
  preview(request: HandoffPreviewRequest, signal: AbortSignal): Promise<HandoffPreview>
  discard?(review: HandoffPreview): void
  prepare(review: HandoffPreview, allowMissing: boolean): { save(signal: AbortSignal): Promise<HandoffResult> }
  history(target: WorkflowReceipt, signal: AbortSignal): Promise<{ items: HandoffResult[] }>
  download(result: HandoffResult, signal: AbortSignal): Promise<void>
}
type Props = { target: WorkflowReceipt, client: HandoffPort, signal: AbortSignal, disabled: boolean }
type Pin = Pick<HandoffPreview, 'snapshotId' | 'generatedAt' | 'missing'>
type Pending = { kind: 'pending', pin: Pin, command: ReturnType<HandoffPort['prepare']> }
type Stage = { kind: 'scope', expired?: boolean } | { kind: 'review', review: HandoffPreview, deadline: number } | Pending |
  { kind: 'saved', result: HandoffResult }

function sameOriginals(review: HandoffPreview, selected: AttachmentRef[]) {
  const key = (ref: AttachmentRef) => [ref.selectionCode, ref.version, ref.slot].join('/')
  const expected = new Set(selected.map(key))
  for (const item of review.preview.items) {
    if (item.status === 'included' && !expected.delete(key(item))) return false
  }
  return expected.size === 0 && review.preview.totals.included === selected.length
}

function matches(review: Pin, result: HandoffResult) {
  return result.snapshotId === review.snapshotId && result.missing === review.missing &&
    Date.parse(result.generatedAt) === Date.parse(review.generatedAt)
}

function denied(error: unknown) {
  return error instanceof SessionRequestError && !error.retryable && [401, 403, 404].includes(error.status)
}

function rejected(error: unknown) {
  if (!(error instanceof SessionRequestError) || error.code === 'OPERATION_REUSED') return false
  return error.written === false || (error.status === 400 && error.code === 'VALIDATION') ||
    (error.status === 404 && error.code === 'NOT_FOUND') ||
    (error.status === 409 && ['STALE_PREVIEW', 'ATTACHMENT_MISSING'].includes(error.code))
}

function problem(error: unknown, review?: HandoffPreview, selected?: readonly AttachmentRef[]) {
  if (error instanceof SessionRequestError) {
    // A re-preview may include files that were previously unselected. Resolve
    // the server's package positions against the still-current public labels
    // and only the slots requested this time. Never echo the error payload.
    if (selected?.length && review && error.status === 409 && !error.retryable &&
        (error.code === 'STALE_PREVIEW' || error.code === 'ATTACHMENT_MISSING')) {
      const missing = (error.details as { missing?: unknown } | undefined)?.missing
      if (Array.isArray(missing)) {
        const files = review.preview.items.flatMap(item => {
          if (item.status !== 'included' && item.status !== 'unselected') return []
          if (!selected.some(ref => ref.selectionCode === item.selectionCode &&
              ref.version === item.version && ref.slot === item.slot)) return []
          return missing.some(row => row?.code === item.code && row?.version === item.version && row?.slot === item.slot)
            ? [item.selectionCode + ' 第 ' + item.version + ' 版 · 原件 ' + item.slot] : []
        })
        if (files.length) return '所选原件缺失（' + files.join('、') + '）。请补取后重试，或重新预览并核对缺件。'
      }
    }
    if (error.code === 'ATTACHMENT_MISSING') {
      const missing = (error.details as { missing?: unknown } | undefined)?.missing
      const files = selected ? undefined : review?.preview.items.flatMap(item => {
        if (item.status !== 'included' || !Array.isArray(missing)) return []
        const lost = missing.some(row => row?.code === item.code && row?.version === item.version && row?.slot === item.slot)
        return lost ? [item.selectionCode + ' 第 ' + item.version + ' 版 ' + item.name] : []
      })
      return '原件读取失败' + (files?.length ? '（' + files.join('、') + '）' : '') +
        '。请补取后重试，或重新预览并核对缺件。'
    }
    if (error.code === 'STALE_PREVIEW') return '预览已失效或内容已变化，请重新预览并核对来源、字段和原件。'
    if (error.code === 'FILE_TOO_LARGE') return '交接包过大，请减少步骤或原件后重新预览。'
    if (error.code === 'QUOTA_EXCEEDED') return '交接包暂存额度不足。同一空间最多暂存 32 份，合计 256 MiB。请等已有包满 24 小时后再生成，或减少所选原件。'
    if (error.status === 400) return '请检查选区，同一讨论的不同版本需要一起核对。若已选字段，请核对来源或取消附带量值后重新预览。'
  }
  return '无法核实交接范围，请检查连接和访问权限后重新预览。'
}

function Receipt({ result }: { result: HandoffResult }) {
  return <div className={styles.receipt}>
    {result.missing > 0 && <strong>缺件包 · 缺少 {result.missing} 件原件</strong>}
    <span>快照时间 <time dateTime={result.generatedAt}>{result.generatedAt}</time> · {result.bytes} 字节</span>
    <small>SHA-256 <bdi>{result.sha256}</bdi></small>
  </div>
}

export function HandoffDesk(props: Props) {
  const { client, signal, target: { workflowId, version } } = props
  const [owner, setOwner] = useState({ client, signal, key: 0 })
  if (client !== owner.client || signal !== owner.signal) {
    setOwner({ client, signal, key: owner.key + 1 })
    return null
  }
  return <Desk key={[owner.key, workflowId, version].join('/')} {...props} />
}

function Desk({ client, signal, disabled, target: { workflowId, version } }: Props) {
  const target = { workflowId, version }
  const [expanded, setExpanded] = useState(false)
  const [locked, setLocked] = useState(signal.aborted)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [historyError, setHistoryError] = useState(false)
  const [history, setHistory] = useState<HandoffResult[]>([])
  const [choices, setChoices] = useState<HandoffChoices>()
  const [selection, setSelection] = useState<HandoffSelection>(target)
  const [stage, setStage] = useState<Stage>({ kind: 'scope' })
  const current = useRef<AbortController | null>(null)
  const entry = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const moveFocus = useRef(false)
  const blocked = disabled || !!busy

  // Only user-driven stage changes replace the focused control. A late
  // response must leave focus alone if the user has already moved elsewhere.
  useLayoutEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    if (blocked || signal.aborted || document.activeElement !== document.body) return
    const destination = expanded ? heading.current : entry.current
    if (destination && !destination.closest('[hidden], [inert]')) destination.focus()
  })

  useLayoutEffect(() => {
    const lock = () => {
      setLocked(true)
      setStage({ kind: 'scope' })
      setChoices(undefined)
      setSelection({ workflowId, version })
      setHistory([])
    }
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      signal.removeEventListener('abort', lock)
      current.current?.abort()
    }
  }, [signal, workflowId, version])

  useLayoutEffect(() => {
    if (stage.kind !== 'review') return
    const expire = () => {
      setStage(value => value === stage ? { kind: 'scope', expired: true } : value)
    }
    const recheck = () => { if (performance.now() >= stage.deadline) expire() }
    const timer = window.setTimeout(expire, Math.max(0, Math.ceil(stage.deadline - performance.now())))
    window.addEventListener('pageshow', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pageshow', recheck)
      document.removeEventListener('visibilitychange', recheck)
      client.discard?.(stage.review)
    }
  }, [client, stage])

  function revoke(pending?: Pending, message?: string) {
    setChoices(undefined)
    setSelection(target)
    setHistory([])
    setHistoryError(false)
    setStage(pending ?? { kind: 'scope' })
    setError(message ?? (pending ? '当前版本已不可访问，请核对账号和权限后刷新历史。'
      : '当前版本已不可访问，请核对账号和权限后重新读取交接范围。'))
  }

  async function run(label: string, work: (life: AbortSignal) => Promise<() => void>) {
    if (blocked || current.current || signal.aborted) return
    const task = new AbortController()
    current.current = task
    const life = AbortSignal.any([signal, task.signal])
    setBusy(label)
    setError('')
    try {
      const apply = await work(life)
      if (!life.aborted) apply()
    } catch (cause) {
      if (life.aborted) return
      if (denied(cause)) revoke(stage.kind === 'pending' ? stage : undefined)
      else setError(label + '失败，请检查连接和权限后重试。')
    } finally {
      if (!life.aborted) { current.current = null; setBusy('') }
    }
  }

  function saved(result: HandoffResult) {
    setHistory(rows => [result, ...rows.filter(item => item.snapshotId !== result.snapshotId)])
    setStage({ kind: 'saved', result })
  }

  // A missing history entry cannot prove that a timed-out write failed.
  async function readHistory(life: AbortSignal, pending?: Pending) {
    try {
      const { items } = await client.history(target, life)
      return () => {
        setHistory(items)
        setHistoryError(false)
        const found = pending && items.find(row => matches(pending.pin, row))
        if (found) setStage({ kind: 'saved', result: found })
        else if (pending) setStage(pending)
      }
    } catch (cause) {
      if (denied(cause)) {
        // Fail a parallel menu read immediately. An unresolved write still
        // needs its original command even if its history cannot be read.
        if (!pending) throw cause
        return () => revoke(pending)
      }
      return () => {
        setHistoryError(true)
        if (pending) setStage(pending)
      }
    }
  }

  function refresh() {
    void run('核对生成历史', life => readHistory(life, stage.kind === 'pending' ? stage : undefined))
  }

  function open() {
    setExpanded(true)
    if (stage.kind === 'pending') return refresh()
    void run('读取交接范围和历史', async life => {
      const [menu, applyHistory] = await Promise.all([
        client.choices(target, life).catch(cause => {
          if (denied(cause)) throw cause
          return undefined
        }), readHistory(life),
      ])
      return () => {
        applyHistory()
        const available = menu?.workflow.version === version
        moveFocus.current = available
        setChoices(available ? menu : undefined)
      }
    })
  }

  function reset() {
    moveFocus.current = true
    setSelection(target)
    setStage({ kind: 'scope' })
    setError('')
  }

  function preview(selected: AttachmentRef[] = []) {
    if (!choices || !hasHandoffStep(choices, selection)) return
    void run('预览交接包', async life => {
      try {
        const deadline = performance.now() + handoffPreviewLifetime
        const review = await client.preview({ selection, selected, includeDocuments: true }, life)
        const pin = review.preview.workflow
        if (pin.version !== version || pin.code !== choices.workflow.code || pin.asOf !== choices.workflow.asOf ||
            review.methodVersion !== (selection.methodVersion ?? null) || !sameOriginals(review, selected) ||
            (!selection.excludeRefs && review.counts.discussions > 0)) {
          client.discard?.(review)
          throw new Error('INVALID_RESPONSE')
        }
        return () => {
          if (performance.now() >= deadline) {
            client.discard?.(review)
            setStage({ kind: 'scope', expired: true })
          } else {
            moveFocus.current = true
            setStage({ kind: 'review', review, deadline })
          }
        }
      } catch (cause) {
        if (denied(cause)) throw cause
        return () => {
          const previous = stage.kind === 'review' && performance.now() < stage.deadline ? stage.review : undefined
          setStage({ kind: 'scope' })
          setError(problem(cause, previous, selected))
        }
      }
    })
  }

  function submit(allowMissing: boolean) {
    if (stage.kind !== 'pending' && stage.kind !== 'review') return
    if (stage.kind === 'review') {
      if (performance.now() >= stage.deadline) return setStage({ kind: 'scope', expired: true })
      if (allowMissing !== (stage.review.missing > 0)) return
    }
    void run('生成交接包', async life => {
      let pending: Pending | undefined
      try {
        if (stage.kind === 'pending') pending = stage
        else {
          const { snapshotId, generatedAt, missing } = stage.review
          pending = { kind: 'pending', pin: { snapshotId, generatedAt, missing },
            command: client.prepare(stage.review, allowMissing) }
        }
        const result = await pending.command.save(life)
        if (!matches(pending.pin, result)) throw new Error('INVALID_RESPONSE')
        return () => saved(result)
      } catch (cause) {
        life.throwIfAborted()
        // A rejection of a retry says nothing about the first dispatch.
        const unresolved = stage.kind === 'pending' || !rejected(cause) ? pending : undefined
        if (denied(cause)) return () => revoke(unresolved)
        if (unresolved) return readHistory(life, unresolved)
        return () => {
          setStage({ kind: 'scope' })
          setError(problem(cause, stage.kind === 'review' ? stage.review : undefined))
        }
      }
    })
  }

  function download(result: HandoffResult) {
    void run('下载交接包', async life => {
      try {
        await client.download(result, life)
      } catch (cause) {
        if (denied(cause)) {
          return () => revoke(stage.kind === 'pending' ? stage : undefined,
            '交接包可能已过期或无权访问。请刷新历史，核对当前账号和版本。')
        }
        throw cause
      }
      return () => {}
    })
  }

  if (locked || signal.aborted) return null
  if (!expanded) return <div className={styles.entry}>
    <div>
      <h4>交接材料 · ZIP</h4>
      <small>按所选范围生成经过、来源、表格和清单。默认不含讨论和原件，缺件需另行确认。</small>
    </div>
    <button ref={entry} type="button" className={styles.button} aria-expanded="false"
      disabled={blocked} onClick={open}>完整交接包</button>
  </div>
  return <section className={styles.desk} aria-label="完整交接包">
    <div className={styles.bar}>
      <h3>交接包 · 第 {version} 版</h3>
      <button type="button" className={styles.button} disabled={blocked} aria-expanded="true"
        onClick={() => {
          if (stage.kind !== 'pending') reset()
          moveFocus.current = true
          setChoices(undefined)
          setHistory([])
          setExpanded(false)
        }}>收起交接包</button>
    </div>
    {busy && <p role="status">{busy}中…</p>}
    {error && <p role="alert">{error}</p>}
    {stage.kind === 'pending' && <>
      <p role="alert">尚未核实生成结果。请刷新历史，或用原请求重试。离开本版后请先查历史，避免重复生成。</p>
      <button type="button" disabled={blocked} className={styles.button} onClick={() => submit(false)}>重试原生成</button>
    </>}
    {stage.kind === 'saved' && <>
      <p role="status">交接包已生成{stage.result.missing > 0 ? '，部分原件缺失' : ''}</p>
      <Receipt result={stage.result} />
      <div className={styles.bar}>
        <button type="button" className={styles.primary} disabled={blocked}
          onClick={() => download(stage.result)}>下载 ZIP</button>
        <button type="button" className={styles.button} disabled={blocked} onClick={() => {
          reset()
          // A receipt can be recovered from history after the old menu was discarded.
          if (!choices) open()
        }}>再次生成</button>
      </div>
    </>}
    {stage.kind === 'review' && <HandoffReview review={stage.review} disabled={blocked} headingRef={heading}
      reselect={preview} confirm={submit} cancel={() => {
        moveFocus.current = true
        setStage({ kind: 'scope' })
        setError('')
      }} />}
    {stage.kind === 'scope' && (choices ? <>
      {stage.expired && !busy && <p role="alert">预览已过期，请重新预览后再确认生成。</p>}
      <HandoffScope choices={choices} headingRef={heading} selection={selection} change={next => { setSelection(next); setError('') }}
        disabled={blocked} />
      {choices.methodVersion === null && <small>本版没有可附带的空白方法模板，包内会注明未提供。</small>}
      <small>预览会在此页载入所选范围的文字，供你逐份核对。确认后才会生成交接包。</small>
      <button type="button" className={styles.primary} disabled={blocked || !hasHandoffStep(choices, selection)}
        onClick={() => preview()}>预览交接包</button>
    </> : !busy && <>
      {!error && <p role="alert">未能读取本版交接范围。请检查连接和访问权限。</p>}
      <button type="button" className={styles.button} disabled={blocked} onClick={open}>重新读取交接范围</button>
    </>)}
    <section className={styles.history} aria-label="近 24 小时的交接包">
      <div className={styles.bar}>
        <h4>近 24 小时的交接包</h4>
        <button type="button" className={styles.button} disabled={blocked} onClick={refresh}>刷新历史</button>
      </div>
      <small>自确认生成起 24 小时内可下载，下载时会重新核对访问权限。再次生成会保留之前的包。</small>
      {historyError ? <p role="alert">暂时无法核对历史，请刷新后再检查本版已生成的包。</p>
        : !busy && !error && !history.length && <p>本版暂无可下载的交接包。</p>}
      {history.length > 0 && <ol>
        {history.map((row, index) => <li key={row.snapshotId}>
          <Receipt result={row} />
          <button type="button" className={styles.button} disabled={blocked}
            onClick={() => download(row)}>下载历史 ZIP {index + 1}</button>
        </li>)}
      </ol>}
    </section>
  </section>
}
