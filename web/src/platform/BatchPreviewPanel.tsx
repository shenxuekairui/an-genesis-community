import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { isBatchPreview, type BatchPreview, type BatchPreviewRequest } from '../../../contracts/batches.ts'
import { normalizeHeaderKey, planRowIntentImport } from '../../../modules/ingest/index.ts'
import {
  buildBatchCommitPlan, deepFreezeBatchCommitPayload, evaluateRawTable, generateClientToken, materializeCommitPayload,
} from '../views/batch/batch-state.ts'
import type { BatchCommitRowPayload, BatchDraftSnapshot } from '../views/batch/types.ts'
import { createBatchIdentity, type BatchIdentityScope, type BatchIdentitySnapshot } from './batch-identity.ts'
import { fitsBatchWrite, type Continuation, type ExecutionDraft } from './batch-continuation.ts'
import { mapBatchPreview, type BatchMapping } from './batch-mapping.ts'
import type { createSessionClient } from './session-client.ts'
import { useFieldRequest } from './field-request.ts'
import { bodyColumn, composeRunBodies, type ConditionDraft } from './batch-field-conditions.ts'
import { BatchMappingFields, currentBatchMapping, type BatchMappingDraft } from './BatchMappingFields.tsx'

type Client = Pick<ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>, 'preview' | 'owner' | 'signal'>
type Draft = BatchDraftSnapshot & { readonly scope: BatchIdentityScope }
type Submission = {
  locked: boolean, draft: ExecutionDraft, continuation: Continuation | undefined,
  conditions?: Pick<ConditionDraft, 'applied' | 'revision'>
  selectReady?: (rows: number[]) => void
  render: (review: Review) => ReactNode,
}
type Binding = { client: Client, signal: AbortSignal, lock: () => void, submission: Submission | undefined }
type Props = {
  /** Replace draftId when replacing the table or changing the logical identities of row positions. */
  scope: BatchIdentityScope
  /** Stamp the G11 observer's value at its source, before passing it between accounts or drafts. */
  draft: Draft | null
  client: Client | null
  disabled?: boolean
  /** Only the workspace can offer a separate action after a valid read-only preview. */
  submission?: Submission
}
type Review = {
  request: BatchPreviewRequest, originals: readonly BatchCommitRowPayload[],
  snapshot?: BatchIdentitySnapshot, overBudget?: boolean,
}
const button: CSSProperties = {
  minBlockSize: 44, padding: '8px 16px', font: 'inherit', color: 'var(--eln-primary)',
  background: 'var(--eln-surface-card)', border: '1px solid var(--eln-primary-border)',
  borderRadius: 'var(--eln-radius-sm)',
}
const primary = { ...button, color: 'white', background: 'var(--eln-primary)' }

function matches(owner: Client['owner'], scope: BatchIdentityScope) {
  return owner.userId === scope.userId && owner.spaceId === scope.spaceId && owner.generation === scope.generation
}

export function BatchPreviewPanel({ scope, draft, client, disabled, submission }: Props) {
  const signal = client?.signal
  const expired = useSyncExternalStore(notify => {
    signal?.addEventListener('abort', notify)
    return () => signal?.removeEventListener('abort', notify)
  }, () => signal?.aborted ?? true)
  const [binding, setBinding] = useState({ client, epoch: 0, locked: false })
  if (binding.client !== client) {
    setBinding({ client, epoch: binding.epoch + 1, locked: false })
    return null
  }
  if (disabled || expired || !client || !signal || binding.locked || !matches(client.owner, scope)) {
    return <p role="status">当前无法预检，请检查登录和连接状态。</p>
  }
  if (!draft?.scope || !matches(client.owner, draft.scope) || scope.draftId !== draft.scope.draftId) {
    return <p role="status">请先选择当前会话的表格。</p>
  }
  const chain = submission?.continuation
  if (draft.committedRowNumbers.length && !chain) return <p role="alert">仅支持新批次，此表已有提交记录。</p>
  if (chain && (!draft.committedRowNumbers.length || chain.snapshot.rowKind !== draft.rowKind ||
      chain.snapshot.rows.length !== draft.parsed.rows.length || chain.snapshot.scope.draftId !== scope.draftId ||
      draft.selectedRowNumbers.some(n => draft.committedRowNumbers.includes(n)))) {
    return <p role="alert">原表行与已提交记录不符，不能补交。</p>
  }
  if (!draft.validInputMatch) return <p role="alert">表格与解析结果不一致，请重新解析。</p>
  const lock = () => setBinding(old => old === binding ? { ...old, locked: true } : old)
  return <DraftPanel key={binding.epoch + '/' + scope.draftId} {...{ scope, draft, client, signal, lock, submission }} />
}

function DraftPanel({ scope, draft, client, signal, lock, submission }: Binding & { scope: BatchIdentityScope, draft: Draft }) {
  // This identity belongs only to read-only previews. Never lock the host's write identity.
  const identity = useRef<ReturnType<typeof createBatchIdentity> | null>(null)
  useLayoutEffect(() => () => {
    identity.current?.close()
    identity.current = null
  }, [])
  const { rawText, format, rowKind, selectedRowNumbers } = draft
  const chain = submission?.continuation
  const conditions = submission?.conditions
  const selection = JSON.stringify([format, rowKind, selectedRowNumbers, chain?.afterOperationId, conditions?.revision,
    conditions && [...conditions.applied.common], conditions && [...conditions.applied.exceptions]])
  const [source, setSource] = useState({ rawText, selection, epoch: 0 })
  const evaluated = useMemo(() => evaluateRawTable(rawText, format), [rawText, format])
  if (source.rawText !== rawText || source.selection !== selection) {
    setSource({ rawText, selection, epoch: source.epoch + 1 })
    return null
  }
  // Even an unselected edit invalidates review. Never trust decoded text just because offsets still match.
  const { parsed } = evaluated
  if (!evaluated.validInputMatch || JSON.stringify(parsed) !== JSON.stringify(draft.parsed)) {
    return <p role="alert">表格与解析结果不一致，请重新解析。</p>
  }
  if (selectedRowNumbers.length > parsed.rows.length || selectedRowNumbers.some((n, i) =>
    !Number.isSafeInteger(n) || n <= (selectedRowNumbers[i - 1] ?? 1) || n > parsed.rows.length + 1)) {
    return <p role="alert">选中行号无效，请重新选择。</p>
  }
  const chosen = new Set(selectedRowNumbers)
  const intent = planRowIntentImport(parsed, rowKind, { selectedRowNumbers: chosen })
  const { blockedByTableErrors, validRowNumbers } = intent
  const selected = new Set(validRowNumbers.filter(n => chosen.has(n)))
  const committed = new Set(draft.committedRowNumbers)
  const unselected = validRowNumbers.filter(n => !selected.has(n) && !committed.has(n))
  const errors = parsed.issues.filter(issue => issue.severity === 'error')
  const headers = conditions ? [bodyColumn] : parsed.columns.map(col => normalizeHeaderKey(col.text))

  function prepare(mapping: BatchMapping): Review {
    const plan = buildBatchCommitPlan(parsed, rowKind, chosen, committed, new Set(), new Set(),
      false, new Set(), intent)
    const sourcePayload = deepFreezeBatchCommitPayload(materializeCommitPayload(
      plan, rowKind, 'batch-' + scope.draftId, generateClientToken('op'),
    ))
    const payload = conditions ? deepFreezeBatchCommitPayload(
      composeRunBodies(sourcePayload, parsed, intent, conditions.applied),
    ) : sourcePayload
    const ids = identity.current ??= createBatchIdentity(scope, { snapshot: chain?.snapshot })
    const ticket = ids.prepare(payload)
    let request: BatchPreviewRequest
    try {
      request = mapBatchPreview(payload, ticket, mapping)
    } finally {
      // Tickets here identify previews only. The submission owns its separate, replayable write key.
      ids.reject(ticket)
    }
    const originals = sourcePayload.rows
    if (chain) {
      return { request: { ...request, afterOperationId: chain.afterOperationId }, originals, snapshot: chain.snapshot }
    }
    if (!submission || originals.length === parsed.rows.length) return { request, originals }
    // Preserve every source position, including parser errors, but never send unselected values.
    const snapshot = ids.snapshot()
    const indexed = { ...request, sourceRowIds: snapshot.rows.map(row => row.rowId) }
    return fitsBatchWrite(indexed, submission.draft)
      ? { request: indexed, originals, snapshot }
      : { request, originals, overBudget: true }
  }

  return (
    <section aria-label={chain ? '补交预检' : '新批次预检'} style={{ minInlineSize: 0, overflowWrap: 'anywhere' }}>
      <h3>{chain ? '补交预检' : '新批次预检'}</h3>
      <p>{submission ? '先核对选中行和列映射。预检不会写入记录，通过后可单独确认提交。' :
        '仅按当前原表和选行复核。不会应用额外的清空或例外标记，不会确认执行或提交。'}</p>
      {errors.length > 0 && <div role="alert">
        原表解析错误，以下内容未送验
        <ul>{errors.map((item, i) => <li key={i}>第 {item.row} 行第 {item.column} 列 · {item.message}</li>)}</ul>
      </div>}
      {unselected.length > 0 && <p>未选中，未送验的行号为 {unselected.join('、')}。</p>}
      {blockedByTableErrors || !selected.size ? <p role="status">请先选中至少一行可解析的数据。</p> :
        // Every selected UUID occurs both on the row and in selectedRowIds. The client checks the exact UTF-8 size.
        selected.size * 72 > 64 * 1024 ? <p role="alert">行标识已超过 64 KiB，请减少选行。</p> :
        <Mapping key={source.epoch} contextKey={source.epoch} {...{ rowKind, headers, prepare, client, signal, lock, submission }} />}
    </section>
  )
}

function Mapping({ client, signal, lock, prepare, submission, ...columns }: Binding & {
  contextKey: number, rowKind: Draft['rowKind'], headers: string[], prepare: (mapping: BatchMapping) => Review,
}) {
  const [value, setValue] = useState<BatchMappingDraft | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [invalid, setInvalid] = useState('')
  const mapping = currentBatchMapping({ ...columns, value })
  function open() {
    if (!mapping || signal.aborted || review) return
    try {
      setReview(prepare(mapping))
    } catch (cause) {
      setInvalid(cause instanceof Error && cause.message === 'TOO_LARGE' ? '正文过长，请缩短内容或减少选行。' :
        '无法匹配当前表格、选行和列映射，请重新选择。')
    }
  }
  return <>
    <BatchMappingFields {...columns} value={value} disabled={!!submission?.locked} onChange={next => {
      if (submission?.locked) return
      setValue(next)
      setReview(null)
      setInvalid('')
    }} />
    {invalid && <p role="alert">{invalid}</p>}
    {review
      ? <ReviewRows {...{ client, signal, review, lock, submission }} close={() => setReview(null)} />
      : <button type="button" disabled={!mapping} style={mapping ? primary : button} onClick={open}>复核所选行</button>}
  </>
}

function Values({ changes }: { changes: BatchPreviewRequest['rows'][number]['changes'] }) {
  const fields = 'body' in changes ? [['运行正文', changes.body]] :
    'state' in changes ? [['样品名称', changes.label], ['样品状态', changes.state]] : [
      ['读数名称', changes.reading.label], ['读数状态', changes.reading.status],
      ['原始数值', changes.reading.raw], ['单位', changes.reading.unit], ['读数时点', changes.reading.timepoint],
    ]
  return <>{fields.map(([name, text]) => text === undefined ? null :
    <div key={name}>{name}　<bdi style={{ whiteSpace: 'pre-wrap' }}>{text || '（空）'}</bdi></div>)}</>
}

function ReviewRows({ client, signal, review, lock, close, submission }: Binding & { review: Review, close: () => void }) {
  const { request, originals } = review
  const { active, sending: pending, setSending: setPending } = useFieldRequest()
  const [error, setError] = useState('')
  const [result, setResult] = useState<BatchPreview | null>(null)

  function cancel() {
    active.current?.abort()
    active.current = null
    setPending(false)
  }

  async function preview() {
    if (active.current || signal.aborted || result) return
    const controller = new AbortController()
    active.current = controller
    const combined = AbortSignal.any([signal, controller.signal])
    setPending(true)
    setError('')
    try {
      const response = await client.preview(structuredClone(request), combined)
      if (combined.aborted) return
      if (!isBatchPreview(response, request)) throw new Error('INVALID_RESPONSE')
      setResult(structuredClone(response))
    } catch (cause) {
      if (!combined.aborted) {
        const code = cause instanceof Error ? cause.message : ''
        if (code === 'STALE_SESSION' || code === 'SESSION_EXPIRED') return lock()
        if (code === 'STALE_PREVIEW') {
          setError('原批次或关联记录已变化，请保留原表并核对已提交的记录。')
          return
        }
        setError(code === 'INVALID_INPUT'
          ? '预检内容无效或超过 64 KiB，请检查选行和映射。' : '未取得有效预检结果，请检查会话和连接后重试。')
      }
    } finally {
      if (active.current === controller && !combined.aborted) {
        active.current = null
        setPending(false)
      }
    }
  }

  const ready = result?.rows.flatMap((row, i) => row.status === 'ready' ? [originals[i]!.rowNumber] : []) ?? []
  return <section aria-label="所选行复核">
    <p>待检批次 {request.batchId}</p>
    {request.sourceRowIds && <p>为便于同批补交，将一并发送 {request.sourceRowIds.length} 个原行标识，未选行的内容不会发送。</p>}
    {review.overBudget && <p role="alert">加入原行标识清单后将超过 64 KiB。本次仅发送所选行，不能同批补交。</p>}
    <p>请核对以下 {originals.length} 行的原表行号、行标识和送验值。</p>
    <ol style={{ paddingInlineStart: 0, listStyle: 'none' }}>
      {request.rows.map(({ rowId, changes }, i) => {
        const status = result?.rows[i]
        const original = originals[i]!
        return <li key={rowId} style={{ borderTop: '1px solid var(--eln-border)', paddingBlock: 12 }}>
          <strong>第 {original.rowNumber} 行</strong> · <bdi>{rowId}</bdi>
          <Values changes={changes} />
          <details>
            <summary style={{ minBlockSize: 44, paddingBlock: 8 }}>核对原始单元格</summary>
            {original.cells.map(cell => <div key={cell.column}>
              第 {cell.column} 列　<bdi style={{ whiteSpace: 'pre-wrap' }}>{cell.raw || '（空）'}</bdi>
            </div>)}
          </details>
          {status && <strong>{status.status === 'invalid'
            ? status.error === 'INVALID_INPUT' ? '行值无效' : '样品不可用'
            : status.status === 'ready' ? '行值有效' : '未送验'}</strong>}
        </li>
      })}
    </ol>
    {pending && <p role="status">正在预检所选行…</p>}
    {error && <p role="alert">{error}</p>}
    {result && <div role="status">
      <strong>{result.canCommit ? '送验行预检通过' : '送验行未通过预检'}</strong>
      <p>预计新增运行 {result.counts.addedRuns}、样品 {result.counts.addedSamples}、读数 {result.counts.addedReadings}。{!submission?.locked && '尚未提交。'}</p>
    </div>}
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {pending ? <button type="button" style={button} onClick={cancel}>取消预检</button> : <>
        {!result && <button type="button" style={primary} onClick={() => void preview()}>确认预检</button>}
        {result && !result.canCommit && ready.length > 0 && submission?.selectReady &&
          <button type="button" style={button} disabled={submission.locked}
            onClick={() => submission.selectReady?.(ready)}>只选择通过的 {ready.length} 行并重新映射</button>}
        <button type="button" style={button} disabled={submission?.locked} onClick={close}>返回映射</button>
      </>}
    </div>
    {result?.canCommit && submission?.render(review)}
  </section>
}
