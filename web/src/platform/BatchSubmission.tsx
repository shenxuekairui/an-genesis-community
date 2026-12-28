import { useLayoutEffect, useRef, useState } from 'react'
import { validBatchChange, type BatchPreviewRequest, type BatchReceipt, type NewBatchWrite } from '../../../contracts/batches.ts'
import type { createSessionClient } from './session-client.ts'
import { SessionRequestError } from './request-error.ts'
import { batchWrite, fitsBatchWrite, type ExecutionDraft } from './batch-continuation.ts'
import { useFieldRequest } from './field-request.ts'
import { BatchImpact } from './BatchImpact.tsx'
import styles from './batch-workspace.module.css'

type Attempt = { input: NewBatchWrite, operation: string }
type Client = Pick<ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>, 'commit' | 'signal'>
type Props = {
  draft: ExecutionDraft
  onEdit: (next: ExecutionDraft) => void
  client: Client
  request: BatchPreviewRequest
  offline: boolean
  onPending: (pending: boolean) => void
  onSubmitted: (receipt: BatchReceipt, operation: string) => void
}

function rejection(error: SessionRequestError) {
  if (error.status === 413) return '提交内容超过 64 KiB，请减少选行或缩短正文，重新预检。'
  if (error.status === 409) return '批次或关联数据已变化，请返回映射重新预检。'
  if (error.status === 403) return '当前账号无权提交，表格已保留。'
  return '未写入，请核对输入和选行，必要时返回映射重新预检。'
}

export function BatchSubmission({ client, request, offline, onPending, onSubmitted, draft, onEdit }: Props) {
  const { body, execution } = draft
  const [confirmed, setConfirmed] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<Attempt>()
  const { active, sending, setSending } = useFieldRequest()

  const reading = request.rowKind === 'reading'
  const reuseRun = reading && !!request.afterOperationId
  const needsExecution = request.rowKind !== 'sample'
  const validBody = !reading || validBatchChange('run', { body })
  const oversized = !fitsBatchWrite(request, draft)
  const ready = !oversized && validBody && (!needsExecution || confirmed)
  function prepare(): Attempt {
    return { input: batchWrite(structuredClone(request), draft), operation: crypto.randomUUID() }
  }

  async function submit() {
    if (active.current || client.signal.aborted || offline || (!pending && !ready)) return
    const attempt = pending ?? prepare()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, client.signal])
    active.current = controller
    setSending(true)
    setProblem('')
    setPending(attempt)
    onPending(true)
    try {
      // The retained snapshot never leaves this component, even on replay.
      const receipt = await client.commit(structuredClone(attempt.input), attempt.operation, signal)
      if (signal.aborted) return
      // The displayed original line numbers follow the exact reviewed request order.
      if (receipt.batchId !== request.batchId || receipt.rowKind !== request.rowKind ||
          receipt.rows.length !== request.rows.length ||
          receipt.rows.some((row, i) => row.rowId !== request.rows[i]!.rowId)) throw new Error('INVALID_RESPONSE')
      onSubmitted(receipt, attempt.operation)
    } catch (cause) {
      if (signal.aborted) return
      // The account lock checks for this operation's receipt before testing the
      // previous group. A denied session or a generic 409 cannot settle a replay.
      const refused = cause instanceof SessionRequestError && cause.written === false
      const staleAppend = refused && !!request.afterOperationId && cause.status === 409 && cause.code === 'STALE_PREVIEW'
      if (refused && (!pending || staleAppend)) {
        setPending(undefined)
        setConfirmed(false)
        setProblem(staleAppend ? '本次补交未写入。原批次或关联记录已变化，请保留原表并核对已提交的记录。' : rejection(cause))
        onPending(false)
      } else {
        setProblem('提交结果尚未确认。请保留本页，联网后重试原提交，避免重复录入。')
      }
    } finally {
      if (active.current === controller) {
        if (!signal.aborted) setSending(false)
        active.current = null
      }
    }
  }

  function stopWaiting() {
    if (!active.current) return
    active.current.abort()
    active.current = null
    setSending(false)
    setProblem('已停止等待。服务器可能已收到提交，请重试原提交以核对结果。')
  }

  return <section className={styles.submission} aria-label="批量提交">
    <h3>提交 {request.selectedRowIds.length} 行</h3>
    <p>仅提交已通过预检的选中行。提交后可在本页查看撤销影响，按最近提交的组依次撤销。请先核对原表行号和新增数量。</p>
    {needsExecution && <>
      {reading && <>
        <label>本次运行正文<textarea rows={3} required disabled={!!pending} value={body} readOnly={reuseRun}
          onChange={event => {
            if (reuseRun || pending) return
            onEdit({ execution, body: event.currentTarget.value })
            setConfirmed(false)
          }} /></label>
        <p>{reuseRun ? '补交读数归入首组运行，正文和状态沿用首次提交。' : '所有选中读数将归入同一次新运行。'}
          {!validBody && '请填写有效的运行正文。'}</p>
      </>}
      <label>运行状态<select value={execution} disabled={!!pending || reuseRun} onChange={event => {
        if (reuseRun || pending) return
        onEdit({ body, execution: event.currentTarget.value === 'running' ? 'running' : 'ended' })
        setConfirmed(false)
      }}>
        <option value="ended">已结束</option>
        <option value="running">进行中</option>
      </select></label>
      <label className={styles.confirmExecution}>
        <input type="checkbox" checked={confirmed} disabled={!!pending || !validBody}
          onChange={event => setConfirmed(event.currentTarget.checked)} />
        确认所选行已实际执行
      </label>
    </>}
    {oversized && <p role="alert">本次提交超过 64 KiB，请减少选行。{request.sourceRowIds &&
      '也可返回映射重新复核，若省略原行标识清单，本次将不能同批补交。'}</p>}
    {problem && <p role="alert">{problem}</p>}
    {sending && <p role="status">正在提交，请勿刷新或关闭页面。</p>}
    {sending && <button type="button" onClick={stopWaiting}>停止等待</button>}
    <button type="button" className={styles.commit} onClick={() => void submit()}
      disabled={offline || sending || (!pending && !ready)}>
      {sending ? '提交中…' : pending ? '重试原提交' : '提交所选行'}
    </button>
  </section>
}

export type SubmittedGroup = { operation: string, ordinal: number, receipt: BatchReceipt, originals: number[] }

export function BatchResult({ receipt: latest, originals: lines, operation, ordinal, prior, client, offline,
  onPending, pending, remaining, onRestart, onContinue, onAppend }: SubmittedGroup & {
  prior: SubmittedGroup[], offline: boolean, onPending: (busy: boolean) => void, pending: boolean,
  client: Pick<ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>, 'inspect' | 'undo'>,
  remaining: number, onRestart: () => void,
  onContinue: (() => void) | null,
  onAppend: (() => void) | null,
}) {
  const [withdrawn, setWithdrawn] = useState(0)
  const active = ordinal - withdrawn
  const current = withdrawn ? prior[active - 1] : { receipt: latest, originals: lines, operation, ordinal }
  const { receipt, originals } = current ?? prior[0] ?? { receipt: latest, originals: lines }
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus() }, [active])
  const { counts, batchId, rowKind, rows } = receipt
  const target = rowKind === 'sample' ? '样品标识' : rowKind === 'reading' ? '测量标识' : '运行标识'
  return <section className={styles.card} aria-label="提交回执">
    <h3 ref={heading} tabIndex={-1}>{withdrawn ? '已撤销第 ' + (active + 1) + ' 组' : '已提交'}</h3>
    {withdrawn > 0 && <p role="status">{current ? '仍保留前 ' + active + ' 组，下方为最近一组回执。' :
      '本批已全部撤销。'}原始历史已保留。本批已封存，不能再补交。</p>}
    {current && <>
    <p role="status">批次 {batchId} · 新增运行 {counts.addedRuns}、样品 {counts.addedSamples}、读数 {counts.addedReadings}。</p>
    <div className={styles.scroll} tabIndex={0} role="region" aria-label="原表行与目标">
      <table>
        <thead><tr><th>原表行号</th><th>原行标识</th><th>{target}</th></tr></thead>
        <tbody>{rows.map(({ rowId, targetId }, i) => <tr key={rowId}>
          <th scope="row">第 {originals[i]} 行</th><td>{rowId}</td><td>{targetId}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <BatchImpact key={current.operation} {...current} {...client} offline={offline}
      onPending={onPending} onUndone={() => { onPending(false); setWithdrawn(withdrawn + 1) }} />
    </>}
    <p>已提交行已锁定，不能重复提交。{remaining > 0 && <>还有 {remaining} 行未提交。</>}</p>
    {!withdrawn && onAppend && <>
      <p>同批补交保留原行号，需重新选行和预检。{rowKind === 'reading' && '补交读数将沿用首组运行。'}</p>
      <button type="button" className={styles.commit} disabled={pending} onClick={onAppend}>同批补交</button>
    </>}
    {!withdrawn && remaining > 0 && !onAppend && <p>本次未登记原行标识清单，不能同批补交。请保留未提交的内容。</p>}
    {remaining > 0 && rowKind === 'reading' && <p>新表格中的读数会计入另一次运行，不能追加到本次运行。</p>}
    {onContinue && <p>继续编辑未提交行会另建批次，只保留表头和未提交行。</p>}
    {onContinue && <button type="button" disabled={pending} onClick={onContinue}>继续编辑未提交行</button>}
    <button type="button" className={styles.commit} disabled={pending} onClick={onRestart}>开始新表格</button>
  </section>
}
