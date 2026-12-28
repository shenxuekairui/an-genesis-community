import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent } from 'react'
import { planRowIntentImport, type RowIntentImportPlan, type RowKind, type TableFormat } from '../../../modules/ingest/index.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { detectTableFormat, evaluateRawTable, ROW_KIND_OPTIONS } from '../views/batch/batch-state.ts'
import type { BatchDraftSnapshot } from '../views/batch/types.ts'
import { originalRow, remainingBatchText, replaceBatchRow } from './batch-remainder.ts'
import { CsvInput } from './CsvInput.tsx'
import { BatchConditionFields } from './BatchConditionFields.tsx'
import { beginConditions, type ConditionDraft, type Conditions } from './batch-field-conditions.ts'
import { BatchPreviewPanel } from './BatchPreviewPanel.tsx'
import { BatchResult, BatchSubmission, type SubmittedGroup } from './BatchSubmission.tsx'
import type { Continuation, ExecutionDraft } from './batch-continuation.ts'
import { previewCounts } from '../../../contracts/batches.ts'
import type { createSessionClient } from './session-client.ts'
import styles from './batch-workspace.module.css'

type Props = {
  client: ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>
  offline: boolean
  onDirtyChange: (dirty: boolean) => void
}
type Format = TableFormat | 'auto'
type Settlement = SubmittedGroup & {
  prior: SubmittedGroup[], committed: number[], continuation: Continuation | undefined,
}
const kinds: Record<RowKind, { label: string, hint: string }> = {
  run: { label: '每行一个运行', hint: '可提供一列运行正文，或在核对表格时将多列条件组成运行正文。' },
  sample: { label: '每行一个样品', hint: '需要样品名称、样品状态两列。' },
  reading: {
    label: '每行一个读数',
    hint: '全部读数归入同一次运行。请提供读数名称和状态。定量值使用 quantified，并填写原始数值和单位。时点可选。',
  },
}

export function BatchWorkspace(props: Props) {
  const { client } = props
  const { signal } = client
  const expired = useSyncExternalStore(notify => {
    signal.addEventListener('abort', notify)
    return () => signal.removeEventListener('abort', notify)
  }, () => signal.aborted)
  // A new binding must never inherit text or selections, even on re-login as the same user.
  const [binding, setBinding] = useState({ client, epoch: 0 })
  if (binding.client !== client) {
    setBinding({ client, epoch: binding.epoch + 1 })
    return null
  }
  if (expired) return <p role="status">会话已结束，请重新登录后再预检。</p>
  return <Editor key={binding.epoch} {...props} />
}

// Textarea selection offsets use LF even when the original clipboard data contains CRLF.
function sourceOffset(text: string, position: number) {
  let offset = 0
  for (let i = 0; i < position; i++) {
    if (text[offset] === '\r' && text[offset + 1] === '\n') offset++
    offset++
  }
  return offset
}

function spliceSource(raw: string, start: number, end: number, insert: string) {
  const before = raw.slice(0, sourceOffset(raw, start))
  const after = raw.slice(sourceOffset(raw, end))
  // A lone CR meeting an LF across the edit would collapse two visible
  // breaks into one. Complete the CR first, keeping the following LF.
  const join = (left: string, right: string) => left.endsWith('\r') && right.startsWith('\n')
    ? left + '\n' + right : left + right
  return join(join(before, insert), after)
}

function editSource(raw: string, displayed: string, area: HTMLTextAreaElement) {
  const { value, selectionEnd } = area
  if (raw === displayed) return value
  if (displayed === value) return raw
  // Anchor the unchanged suffix at the post-edit caret first. Identical
  // adjacent lines may have different original terminators. IME updates
  // can replace a whole composition, so compare values rather than key data.
  let oldEnd = displayed.length
  let newEnd = value.length
  while (oldEnd && newEnd > selectionEnd && displayed[oldEnd - 1] === value[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  let start = 0
  while (start < oldEnd && start < newEnd && displayed[start] === value[start]) start++
  // Some edits (undo, autocorrection) leave the caret beyond the changed span.
  while (oldEnd > start && newEnd > start && displayed[oldEnd - 1] === value[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  return spliceSource(raw, start, oldEnd, value.slice(start, newEnd))
}

// remainingBatchText has verified the exact row order, including invalid rows. Re-key exceptions
// by the surviving logical positions, independently of physical line breaks in quoted fields.
function remainingConditions(state: ConditionDraft, plan: RowIntentImportPlan, committed: readonly number[]): ConditionDraft {
  const done = new Set(committed)
  const positions = new Map(plan.rows.filter(row => !done.has(row.rowNumber)).map((row, i) => [row.rowNumber, i + 2]))
  function remap({ common, exceptions }: Conditions): Conditions {
    const kept = new Map<string, string | null>()
    for (const [key, value] of exceptions) {
      const separator = key.indexOf(':')
      const next = positions.get(Number(key.slice(0, separator)))
      if (next !== undefined) kept.set(next + key.slice(separator), value)
    }
    return { common, exceptions: kept }
  }
  const applied = remap(state.applied)
  return {
    applied, draft: state.applied === state.draft ? applied : remap(state.draft),
    ...(state.previous && { previous: remap(state.previous) }), revision: 0,
  }
}

function Editor({ client, offline, onDirtyChange }: Props) {
  const id = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const caret = useRef<number | null>(null)
  const [rawText, setText] = useState('')
  const displayed = useMemo(() => rawText.replace(/\r\n?/g, '\n'), [rawText])
  const [mode, setMode] = useState<Format>('auto')
  const [rowKind, setKind] = useState<RowKind>('run')
  const [selection, setSelection] = useState<ReadonlySet<number> | null>(null)
  const [draftId, setDraftId] = useState(() => crypto.randomUUID())
  const [discarding, setDiscarding] = useState(false)
  const [switchingKind, setSwitchingKind] = useState<RowKind | null>(null)
  const [inputKey, setInputKey] = useState(0)
  const [pending, setPending] = useState(false)
  const [execution, setExecution] = useState<ExecutionDraft>({ body: '', execution: 'ended' })
  const [last, setLast] = useState<Settlement>()
  const [appending, setAppending] = useState(false)
  const [correction, setCorrection] = useState<{ row: number, value: string }>()
  const [conditions, setConditions] = useState<ConditionDraft>()
  const [rowError, setRowError] = useState('')
  const submitted = appending ? undefined : last
  const locked = pending || !!submitted
  const fixed = pending || !!last
  const sourceLocked = fixed || !!conditions
  const drafting = !!conditions && conditions.draft !== conditions.applied
  const dirty = rawText.length > 0
  const hasExecution = !!execution.body || execution.execution !== 'ended'
  useLayoutEffect(() => {
    if (!pending) return
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending])
  useLayoutEffect(() => {
    if (caret.current !== null) {
      input.current?.setSelectionRange(caret.current, caret.current)
      caret.current = null
    }
  }, [draftId])

  const format = mode === 'auto' ? detectTableFormat(rawText) : mode
  const evaluated = useMemo(() => evaluateRawTable(rawText, format), [rawText, format])
  const { parsed, validInputMatch } = evaluated
  const plan = useMemo(() => planRowIntentImport(parsed, rowKind, selection ? { selectedRowNumbers: selection } : {}),
    [parsed, rowKind, selection])
  const { counts, blockedByTableErrors } = plan
  const selectedRowNumbers = plan.rows.filter(row => row.selected).map(row => row.rowNumber)
  const committed = last?.committed ?? []
  const remaining = counts.totalDataRows - committed.length
  const expected = previewCounts(rowKind, counts.selectedValidRows, appending)
  // Readings share a single run. A second new batch would silently count it twice.
  const remainder = useMemo(() => submitted && rowKind !== 'reading' && remaining > 0
    ? remainingBatchText(rawText, format, parsed, submitted.committed) : null,
  [submitted, rowKind, remaining, rawText, format, parsed])
  const unsaved = pending || ((dirty || hasExecution) && (!submitted || remaining > 0))
  useLayoutEffect(() => {
    onDirtyChange(unsaved)
    return () => onDirtyChange(false)
  }, [unsaved, onDirtyChange])
  const scope = { ...client.owner, draftId }
  const draft: BatchDraftSnapshot = { rawText, format, rowKind, ...evaluated, selectedRowNumbers, committedRowNumbers: committed }
  // A network change can invalidate a preview, but must not unmount an unacknowledged write.
  const needsComposition = rowKind === 'run' && parsed.columns.length > 1 && !conditions
  const review = !drafting && !needsComposition && !submitted && (pending || !offline) &&
    validInputMatch && !blockedByTableErrors && selectedRowNumbers.length > 0
  // The panel already lists errors for partially valid tables. Warnings and offline diagnostics stay local.
  const issues = parsed.issues.filter(issue => !review || issue.severity === 'warning')

  function replace(text: string, nextMode = mode) {
    if (sourceLocked) return
    openDraft(text, nextMode)
  }

  function openDraft(text: string, nextMode: Format) {
    setLast(undefined)
    setConditions(undefined)
    setAppending(false)
    setCorrection(undefined)
    setText(text)
    setMode(nextMode)
    setDraftId(crypto.randomUUID())
    // Once the user has narrowed the selection, never opt excluded rows back in on edit.
    setSelection(previous => text && previous ? new Set<number>() : null)
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (sourceLocked) return
    const data = event.clipboardData?.getData('text/plain')
    if (!data) return
    event.preventDefault()
    const { selectionStart, selectionEnd } = event.currentTarget
    caret.current = selectionStart + data.replace(/\r\n?/g, '\n').length
    replace(spliceSource(rawText, selectionStart, selectionEnd, data))
  }

  function changeKind(next: RowKind) {
    setConditions(undefined)
    setKind(next)
    setDraftId(crypto.randomUUID())
    setExecution({ body: '', execution: 'ended' })
    setSwitchingKind(null)
  }

  function discard() {
    if (pending) return
    openDraft('', 'auto')
    setExecution({ body: '', execution: 'ended' })
    setKind('run')
    setInputKey(key => key + 1)
    setDiscarding(false)
  }

  function correct(row: number) {
    if (locked || committed.includes(row)) return
    const value = originalRow(rawText, format, parsed, row)
    if (value === null) return
    setRowError('')
    setCorrection({ row, value })
  }

  function applyCorrection() {
    if (!correction || locked || committed.includes(correction.row)) return
    const text = replaceBatchRow(rawText, format, parsed, correction.row, correction.value)
    if (text === null) {
      setRowError('请只填写一行与表头列数一致的数据。不能增加、合并或移动其他行。')
      return
    }
    setCorrection(undefined)
    setMode(format)
    setText(text)
    // A changed row must be selected again. Keep every other explicit choice.
    setSelection(new Set(selectedRowNumbers.filter(n => n !== correction.row)))
  }

  return <section className={styles.workspace} aria-labelledby={id + '-title'}>
    <header className={styles.bar}>
      <h2 id={id + '-title'}>批量录入预览</h2>
      {!submitted && <button type="button" disabled={!unsaved || pending} onClick={() => setDiscarding(true)}>放弃草稿</button>}
    </header>
    {!fixed && <p>切换页面可保留草稿，刷新或退出登录后会清除。预检不会写入记录。部分提交时会附原行标识清单，只发送所选行的内容。</p>}
    {appending && last && <div className={styles.card}>
      <h3>同批补交</h3>
      <p>批次 {last.receipt.batchId} · 已提交 {committed.length} 行，还有 {remaining} 行未提交。</p>
      <p>请逐行修正，再勾选需要补交的原行并重新映射。{rowKind === 'reading' && '读数将归入首组运行，不新增运行。'}
        刷新或退出会清除本页的补交信息。</p>
      <button type="button" disabled={pending} onClick={() => {
        setSelection(new Set(last.originals))
        setAppending(false)
      }}>返回提交回执</button>
    </div>}
    {offline && !submitted && <p role="status" className={styles.notice}>{pending
      ? '当前离线，原提交已保留。请勿关闭或刷新页面，联网后核对结果。'
      : '当前离线，可继续编辑表格和选行。联网后请重新映射并预检。'}</p>}
    {submitted && <BatchResult {...submitted} client={client} onPending={setPending} pending={pending}
      offline={offline} remaining={remaining} onAppend={!submitted.continuation || !remaining ? null : () => {
      setAppending(true)
      setMode(format)
      setSelection(new Set())
      if (rowKind !== 'reading') setExecution({ body: '', execution: 'ended' })
      input.current?.focus()
    }} onContinue={remainder === null ? null : () => {
      openDraft(remainder, format)
      if (conditions) setConditions(remainingConditions(conditions, plan, committed))
      setExecution({ body: '', execution: 'ended' })
      setSelection(new Set())
      input.current?.focus()
    }} onRestart={() => {
      if (remaining > 0) setDiscarding(true)
      else discard()
    }} />}
    {submitted && conditions && remainder !== null &&
      <p>继续编辑未提交行时，另开的新表会保留共同值、单行例外和明确清空。请重新选行并核对。</p>}
    <section className={styles.card} aria-label="表格输入">
      <div className={styles.bar}>
        <label htmlFor={id + '-input'}><strong>原始表格</strong></label>
        <label>表格格式 <select value={mode} disabled={sourceLocked} onChange={event => replace(rawText, event.target.value as Format)}>
          <option value="auto">自动识别{dirty ? ' · ' + format.toUpperCase() : ''}</option>
          <option value="tsv">TSV</option>
          <option value="csv">CSV</option>
          <option value="markdown">Markdown</option>
        </select></label>
      </div>
      {!dirty && hasExecution && <p role="status">已保留本草稿的运行信息。更换表格后请重新核对，放弃草稿会清除这些信息。</p>}
      {!dirty && <CsvInput signal={client.signal} onRead={text => replace(text, 'csv')} />}
      <p id={id + '-hint'}>{sourceLocked ? '原表已锁定，可复制表格内容。' :
        '首行填写列名，粘贴 TSV、CSV 或 Markdown 表格。修改原表或格式后请重新核对选行和映射。'}</p>
      <textarea key={inputKey} id={id + '-input'} aria-describedby={id + '-hint'} ref={input} rows={5}
        value={displayed} spellCheck={false} onPaste={paste} readOnly={sourceLocked}
        onChange={event => { if (!sourceLocked) replace(editSource(rawText, displayed, event.currentTarget)) }}
        placeholder="从电子表格复制含表头的区域，粘贴到这里" />
      <fieldset className={styles.kinds} disabled={fixed}>
        <legend>每行代表什么？</legend>
        {ROW_KIND_OPTIONS.map(({ value }) => <label key={value}>
          <input type="radio" name={id + '-kind'} value={value} checked={rowKind === value}
            onChange={() => {
              if (fixed) return
              if (hasExecution || conditions) setSwitchingKind(value)
              else changeKind(value)
            }} />
          {kinds[value].label}
        </label>)}
      </fieldset>
      <p>{kinds[rowKind].hint}</p>
      {rowKind === 'reading' && <details>
        <summary>其他读数状态</summary>
        <p>未记录 unrecorded、待测 pending、已收到 received、失败 failed、未检出 not_detected、低于定量限 below_loq。请将这些行的数值和单位留空。</p>
      </details>}
    </section>
    {dirty && <section className={styles.card} aria-label="解析和选行">
      <h3>核对表格</h3>
      {!validInputMatch && <p role="alert">解析结果与原文不一致，请核对表格格式。</p>}
      {issues.length > 0 && <div role={issues.some(issue => issue.severity === 'error') ? 'alert' : 'status'}
        className={styles.issues}>
        {issues.map((issue, i) => <p key={i}>{issue.severity === 'error' ? '错误' : '提示'} · {issue.message}</p>)}
      </div>}
      {validInputMatch && !blockedByTableErrors && (counts.totalDataRows
        ? <>
          <p role="status">共 {counts.totalDataRows} 行，已选 {counts.selectedValidRows} 行，解析错误 {counts.invalidRows} 行。
            {!submitted && <>按选行预计新增运行 {expected.addedRuns}、样品 {expected.addedSamples}、读数 {expected.addedReadings}。</>}</p>
          <RowTable key={draftId} {...{ plan, draft, locked }} select={setSelection}
            correct={submitted ? null : correct} />
          {rowKind === 'run' && parsed.columns.length > 1 && !submitted && <>
            {conditions ? <>
              <BatchConditionFields key={'conditions/' + draftId} {...{ draft, plan, locked }} state={conditions} change={setConditions} />
              {!last && <button type="button" disabled={locked}
                onClick={() => setSwitchingKind('run')}>退出共同条件并编辑原表</button>}
            </> : <button type="button" disabled={locked} onClick={() => {
              setMode(format)
              setConditions(beginConditions())
            }}>按列名和值组成运行正文</button>}
          </>}
          {!selectedRowNumbers.length && <p role="status">请先选中至少一行可解析的数据。</p>}
        </>
        : <p role="status">请在表头下方添加数据行。</p>)}
    </section>}
    {review && <div className={styles.card}>
      <BatchPreviewPanel client={client} scope={scope} draft={{ ...draft, scope }} submission={{
        locked, draft: execution, continuation: last?.continuation,
        ...(conditions && { conditions: { applied: conditions.applied, revision: conditions.revision } }),
        selectReady: rows => { if (!locked) setSelection(new Set(rows)) },
        render: ({ request, originals, snapshot }) => <BatchSubmission {...{ client, request, offline }}
          draft={execution} onEdit={setExecution} onPending={setPending} onSubmitted={(receipt, operation) => {
            const rows = originals.map(row => row.rowNumber)
            const prior = last ? [...last.prior, { receipt: last.receipt, operation: last.operation,
              ordinal: last.ordinal, originals: last.originals }] : []
            setLast({ receipt, operation, prior, ordinal: prior.length + 1, originals: rows, committed: [...committed, ...rows],
              continuation: snapshot && { snapshot, afterOperationId: operation } })
            setAppending(false)
            setPending(false)
          }} />,
      }} />
    </div>}
    <Dialog open={!!correction} title={correction ? '修正第 ' + correction.row + ' 行' : '修正原行'}
      onClose={() => setCorrection(undefined)}
      getFallbackFocusTarget={() => input.current}
      footer={<>
        <button type="button" onClick={() => setCorrection(undefined)}>取消</button>
        <button type="button" onClick={applyCorrection} disabled={locked}>应用修正</button>
      </>}>
      {correction && <>
        <p>按 {format.toUpperCase()} 格式输入本行，保留原行号。修正后请重新勾选该行。</p>
        {format === 'markdown' && parsed.issues.some(i => i.row === correction.row && i.code === 'invalid-separator') &&
          <p>应用修正时会一并移除本行前紧邻的空白分隔行。</p>}
        <p>表头顺序　{parsed.columns.map(cell => cell.text).join('、')}</p>
        {conditions && <p>修正后仍应用共同条件和单行例外，请核对预览。</p>}
        <label>第 {correction.row} 行原文<textarea rows={4} spellCheck={false}
          aria-invalid={!!rowError} aria-describedby={rowError ? id + '-row-error' : undefined}
          value={correction.value.replace(/\r\n?/g, '\n')}
          onChange={event => {
            const previous = correction.value
            setCorrection({ row: correction.row, value: editSource(previous, previous.replace(/\r\n?/g, '\n'), event.currentTarget) })
            setRowError('')
          }} /></label>
        {rowError && <p role="alert" id={id + '-row-error'}>{rowError}</p>}
      </>}
    </Dialog>
    <Dialog open={switchingKind !== null} title={switchingKind === rowKind ? '退出共同条件？' : '更改每行含义？'} onClose={() => setSwitchingKind(null)}
      getFallbackFocusTarget={() => input.current}
      footer={<>
        <button type="button" onClick={() => setSwitchingKind(null)}>{conditions ? '保留共同条件' : '保留运行信息'}</button>
        <button type="button" onClick={() => { if (switchingKind && !fixed) changeKind(switchingKind) }}>清除并更改</button>
      </>}>
      {conditions ? '更改会清除共同值、单行例外和预检结果，保留当前原表。' : '更改会清除已填的运行信息和预检结果，保留原始表格。'}
    </Dialog>
    <Dialog open={discarding} title={submitted ? '开始新表格？' : '放弃批量录入草稿？'} onClose={() => setDiscarding(false)}
      getFallbackFocusTarget={() => input.current}
      footer={<>
        <button type="button" onClick={() => setDiscarding(false)}>{submitted ? '保留原表' : '继续编辑'}</button>
        <button type="button" className={styles.danger} onClick={discard}>{submitted ? '确认开始' : '确认放弃'}</button>
      </>}>
      {last ? '本页将清除原表和未提交的数据，已提交的记录不受影响。清除后无法在本页同批补交。' :
        '原始表格、运行信息、选行、映射和预检结果将一并清除，此操作无法撤销。'}
    </Dialog>
  </section>
}

const pageSize = 25

function RowTable({ plan, draft, select, locked, correct }: {
  plan: RowIntentImportPlan, draft: BatchDraftSnapshot, select: (next: Set<number>) => void, locked: boolean
  correct: ((row: number) => void) | null
}) {
  const [start, setStart] = useState(0)
  const { rows, validRowNumbers, counts } = plan
  const done = new Set(draft.committedRowNumbers)
  const available = validRowNumbers.filter(n => !done.has(n))
  function toggle(n: number, checked: boolean) {
    if (locked || done.has(n)) return
    const next = new Set(draft.selectedRowNumbers)
    if (checked) next.add(n)
    else next.delete(n)
    select(next)
  }
  return <>
    <div className={styles.actions}>
      <button type="button" disabled={locked || counts.selectedValidRows === available.length}
        onClick={() => select(new Set(available))}>全选有效行</button>
      <button type="button" disabled={locked || !counts.selectedValidRows} onClick={() => select(new Set())}>取消全选</button>
    </div>
    <div className={styles.scroll} tabIndex={0} role="region" aria-label="选行表格">
      <table aria-label="本地解析结果">
        <thead><tr>
          <th scope="col">原表行号</th>
          {draft.parsed.columns.map((cell, i) => <th scope="col" key={i}><bdi>{cell.text}</bdi></th>)}
        </tr></thead>
        <tbody>{rows.slice(start, start + pageSize).map(row => <tr key={row.rowNumber}>
          <th scope="row"><label>
            <input type="checkbox" checked={row.selected} disabled={locked || !row.valid || done.has(row.rowNumber)}
              aria-label={'选择第 ' + row.rowNumber + ' 行'} onChange={event => toggle(row.rowNumber, event.target.checked)} />
            {row.rowNumber}{!row.valid && <span className={styles.invalid}>错误</span>}
            {done.has(row.rowNumber) && <span>已提交（锁定）</span>}
          </label>
            {correct && !done.has(row.rowNumber) && <button type="button" disabled={locked}
              onClick={() => correct(row.rowNumber)}>修正第 {row.rowNumber} 行</button>}
          </th>
          {row.operations.map(cell => <td key={cell.column}>
            {cell.blank ? <span>（空白）</span> : <bdi>{cell.text}</bdi>}
          </td>)}
        </tr>)}</tbody>
      </table>
    </div>
    {rows.length > pageSize && <div className={styles.actions}>
      <button type="button" disabled={!start} onClick={() => setStart(start - pageSize)}>上一页</button>
      <span>第 {start + 2} 至 {Math.min(start + pageSize, rows.length) + 1} 行</span>
      <button type="button" disabled={start + pageSize >= rows.length} onClick={() => setStart(start + pageSize)}>下一页</button>
    </div>}
  </>
}
