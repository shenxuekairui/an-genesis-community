import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Equal } from '@sinclair/typebox/value'
import { selectionKey } from '../../../../contracts/model-preview.ts'
import { decisions, describeSource, destinations, prepareReview, roles,
  type ReviewBoard, type ReviewInput, type ReviewRow } from './review.ts'
import { allowed, batchChoices, batchRows, choose, editFor, pendingRows, resumeDraft,
  type ReviewAction, type ReviewDraft, type ReviewEdit, type ReviewPort } from './draft.ts'
import styles from './review.module.css'

const progress = {
  writing: '写入待核对', undoing: '撤销待核对', accepted: '已采纳到记录', flagged: '已标记争议',
  corrected: '已人工更正', rejected: '已拒绝',
  unchanged: '依据已齐', undone: '已撤销写入，待复核', related: '已确认步骤关系',
}
type Progress = keyof typeof progress
const confirmed = new Set<Progress>(['accepted', 'corrected', 'flagged', 'unchanged', 'related', 'rejected'])
export type ReviewFieldControl = {
  readOnly: boolean
  report: (state: Progress | undefined) => void
  onCorrectionIds?: (ids: readonly string[]) => void
}

export type ReviewViewProps = ReviewInput & Readonly<{
  batchCheck?: (control: {
    blocked: ReadonlySet<string>, readOnly: boolean,
    report: (ids: string[], state: 'writing' | 'accepted' | 'undoing' | 'undone' | undefined) => void,
  }) => ReactNode
  fieldCheck?: (suggestionId: string, control: ReviewFieldControl) => ReactNode
  relationCheck?: (suggestionId: string, control: ReviewFieldControl, selected: boolean) => ReactNode
  rejectionCheck?: (suggestionId: string, control: ReviewFieldControl, selected: boolean) => ReactNode
  port?: ReviewPort
  /** One local draft for this exact job and account, supplied on mount. */
  initialDraft?: ReviewDraft
  active?: boolean
}>

const findings = {
  clear: '无冲突', conflict: '存在冲突', same: '内容一致', retold: '同源转述', unassigned: '尚未归属',
}

function label(row: ReviewRow) {
  if (row.finding?.kind === 'conflict') return findings.conflict
  if (row.unclear) return '需人工核对'
  if (row.finding && row.finding.kind !== 'clear') return findings[row.finding.kind]
  if (!row.item.targetRef) return findings.unassigned
  return row.finding ? findings.clear : '尚未核实冲突'
}

export function ReviewView({ active = true, port, fieldCheck, relationCheck, rejectionCheck, batchCheck,
  initialDraft, job, request, preview, result, assessment }: ReviewViewProps) {
  const board = useMemo(() => active ? prepareReview({ job, request, preview, result,
    ...(assessment ? { assessment } : {}) }) : null, [active, job, request, preview, result, assessment])
  if (!active) return null
  if (!board) return <p role="alert">任务、预览或建议的范围不一致，请重新核对材料或手动整理。</p>
  return <BoundReview key={board.key} board={board} port={port} initial={initialDraft}
    fieldCheck={fieldCheck} relationCheck={relationCheck} rejectionCheck={rejectionCheck} batchCheck={batchCheck} />
}

type SessionProps = {
  batchCheck: ReviewViewProps['batchCheck'],
  rejectionCheck: ReviewViewProps['rejectionCheck'],
  fieldCheck: ReviewViewProps['fieldCheck'], relationCheck: ReviewViewProps['relationCheck'],
  board: ReviewBoard, port: ReviewPort | undefined, initial: ReviewDraft | undefined
}

// A host can refresh the same job in place. If it supplies a different
// result or assessment, discard any open batch preview and local choices.
function BoundReview(props: SessionProps) {
  const [basis, setBasis] = useState({ input: props.board.input, generation: 0 })
  if (!Equal(basis.input, props.board.input)) {
    setBasis({ input: props.board.input, generation: basis.generation + 1 })
    return null
  }
  return <ReviewSession key={basis.generation} {...props} initial={basis.generation ? undefined : props.initial} />
}

function Evidence({ board, row }: { board: ReviewBoard, row: ReviewRow | undefined }) {
  const { request, preview, result } = board.input
  const indices = row?.materials ?? request.sourceRefs.map((_, index) => index)
  return <section aria-label="原文与转写" className={styles.evidence}>
    <h4>实际发送的材料</h4>
    {indices.map(index => {
      const ref = request.sourceRefs[index]!
      const part = preview.renderedInputs.items[index]!
      const locator = ref.locator
      const name = '材料 ' + (index + 1) + ' · ' + describeSource(ref)
      const cited = row?.item.sourceRefs.some(pin => selectionKey(pin) === selectionKey(ref))
      const checked = row?.finding?.refs?.some(pin => selectionKey(pin) === selectionKey(ref))
      return <figure key={index}>
        <figcaption>{name}</figcaption>
        {row && <small>{cited && checked ? '建议和复核共同引用' : cited ? '建议出处' : '补充复核依据'}</small>}
        {part.kind === 'text' ? <pre>{part.text}</pre> :
          <img src={'data:image/png;base64,' + part.pngBase64} alt={name} />}
        <details>
          <summary>查看来源定位</summary>
          <small>来源编号 {ref.sourceId}</small>
          {locator.kind === 'region' && <small>选区比例　左 {locator.x}，上 {locator.y}，宽 {locator.w}，高 {locator.h}</small>}
        </details>
      </figure>
    })}
    {request.context && <details><summary>本次上下文</summary><pre>{request.context}</pre></details>}
    <details><summary>模型转写（待核对）</summary><pre>{result.transcript || '没有可读文字'}</pre></details>
  </section>
}

function ReviewSession({ board, port, initial, fieldCheck, relationCheck, rejectionCheck, batchCheck }: SessionProps) {
  const { rows, stale } = board
  const [draft, setDraft] = useState(() => resumeDraft(board, initial))
  const [undo, setUndo] = useState<ReviewDraft>()
  const [batch, setBatch] = useState<string[]>()
  // Receipts belong to this authenticated review, never to a resumable draft.
  const [records, setRecords] = useState<ReadonlyMap<string, Progress>>(new Map())
  // Only eligibility is shared here. Unsubmitted text stays with the
  // authenticated field editor, outside ReviewPort and the resumable draft.
  const [correctionIds, setCorrectionIds] = useState<readonly string[]>([])
  const [original, showOriginal] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const choices = new Map(draft.choices.map(choice => [choice.id, choice]))
  const selected = rows.find(row => row.item.id === draft.selectedId)
  const choice = selected && choices.get(selected.item.id)
  const status = selected && records.get(selected.item.id)
  const drafting = !!selected && (!!choice || !!draft.edits[selected.item.id])
  const relation = selected?.item.role === 'relationship'
  const canReview = board.input.request.targetVersions.length === 1
  const draftLocked = (status && status !== 'undone') || (selected && correctionIds.includes(selected.item.id))
  const undoBlocked = undo && correctionIds.some(id => undo.edits[id] || undo.choices.some(choice => choice.id === id))
  const tracksReceipts = !!(fieldCheck || relationCheck || batchCheck || rejectionCheck)
  const settled = tracksReceipts ? new Set([...records].filter(([, state]) => confirmed.has(state)).map(([id]) => id)) : undefined
  const pending = pendingRows(board, draft, settled)
  const next = pending[0]?.item.id
  const resume = pending.find(({ item }) => {
    const state = records.get(item.id)
    return item.id !== draft.selectedId && (state === 'writing' || state === 'undoing')
  })
  const eligible = { ...board, rows: rows.filter(({ item }) => !records.has(item.id) && !correctionIds.includes(item.id)) }
  const available = batchRows(eligible, draft)

  function report(id: string, state: Progress | undefined) {
    // A pre-submit draft undo or group preview could reintroduce an old choice.
    setUndo(undefined); setBatch(undefined)
    setRecords(old => {
      const changed = new Map(old)
      if (state) changed.set(id, state)
      else changed.delete(id)
      return changed
    })
  }
  function clearDraft(id: string) {
    const edits = { ...draft.edits }
    delete edits[id]
    update({ ...draft, edits, choices: draft.choices.filter(row => row.id !== id) }, true)
  }
  function update(changed: ReviewDraft, reversible = false) {
    setBatch(undefined)
    if (changed === draft) return
    if (reversible) setUndo(draft)
    setDraft(changed)
    port?.onDraftChange?.(structuredClone(changed))
  }
  function select(id: string) {
    showOriginal(false)
    update({ ...draft, selectedId: id })
    heading.current?.focus()
  }
  function edit(row: ReviewRow, value: ReviewEdit) {
    setUndo(undefined)
    const edits = { ...draft.edits }
    if (!value.reason && !value.correction && value.route === row.routes[0]) delete edits[row.item.id]
    else edits[row.item.id] = value
    update({ ...draft, edits })
  }

  return <section className={styles.review} aria-label="逐项复核">
    <h3>逐项复核</h3>
    <p>复核草稿仅在本页保留。加入草稿不会修改实验记录。</p>
    {stale && <p role="alert">{board.input.assessment?.status === 'late' ? '这是迟到的回复。' : '材料或目标已变化。'}
      请重新核对版本。当前只可暂缓、拒绝或转手工整理。</p>}
    <div className={styles.actions}>
      {port?.onManual && <button type="button" onClick={() => port.onManual?.(structuredClone(draft))}>继续手工整理</button>}
      {undo && <button type="button" disabled={undoBlocked} onClick={() => { update(undo); setUndo(undefined) }}>撤销上一步</button>}
    </div>
    {!rows.length ? <><p role="status">没有可复核的建议，仍可对照原文。</p><Evidence board={board} row={undefined} /></> :
      selected && <>
        <label>选择建议
          <select value={selected.item.id} onChange={event => select(event.currentTarget.value)}>
            {rows.map((row, i) => {
              const local = choices.get(row.item.id)
              const state = records.get(row.item.id)
              const description = state && state !== 'undone' ? progress[state] :
                local ? decisions[local.action] : state ? progress[state] : label(row)
              return <option key={row.item.id} value={row.item.id}>
                {i + 1} · {roles[row.item.role]} · {description}
                {tracksReceipts && (!state || state === 'undone') &&
                  (local || draft.edits[row.item.id] || correctionIds.includes(row.item.id)) && '（草稿待确认）'}
              </option>
            })}
          </select>
        </label>
        <div className={styles.actions}>
          <span role="status">共 {rows.length} 项，未决 {pending.length} 项{tracksReceipts ?
            '，已处理 ' + (rows.length - pending.length) + ' 项' : '（含暂缓）'}</span>
          <button type="button" disabled={!next} onClick={() => next && select(next)}>下一个未决项</button>
          {resume && <button type="button" onClick={() => select(resume.item.id)}>
            返回第 {rows.indexOf(resume) + 1} 项核对{records.get(resume.item.id) === 'undoing' ? '撤销' : '写入'}
          </button>}
          {!batchCheck && <button type="button" disabled={!available.length} aria-expanded={!!batch}
            onClick={() => setBatch(batch ? undefined : available.map(row => row.item.id))}>
            核对可批量拟采纳项（{available.length}）
          </button>}
        </div>
        {batchCheck && canReview && rows.length >= 2 && batchCheck({
          blocked: new Set([...choices.keys(), ...Object.keys(draft.edits), ...records.keys(), ...correctionIds]),
          readOnly: stale || [...records.values()].some(state => state === 'writing' || state === 'undoing'),
          report: (ids, state) => { for (const id of ids) report(id, state) },
        })}
        <small>只批量处理已核对目标、无冲突且未编辑的明确建议。计划、解释、假设和步骤关系逐项处理。</small>
        {batch && <section className={styles.batch} aria-label="批量核对">
          <h4>拟追加到各自目标</h4>
          <ol>{available.map(({ item, materials }) => <li key={item.id}>
            {roles[item.role]} · {item.value}
            <small>目标 {item.targetRef!.recordId} · 第 {item.targetRef!.version} 版</small>
            <small>依据　{materials.map(index => '材料 ' + (index + 1)).join('、')}</small>
            <small>{item.reason}</small>
          </li>)}</ol>
          <div className={styles.actions}>
            <button type="button" onClick={() => setBatch(undefined)}>取消批量核对</button>
            <button type="button" className={styles.primary} onClick={() =>
              update(batchChoices(eligible, draft, batch), true)}>批量加入草稿</button>
          </div>
        </section>}
        <button type="button" className={styles.switch} aria-pressed={original} onClick={() => showOriginal(!original)}>
          {original ? '返回建议' : '对照原文'}
        </button>
        <div className={styles.split} data-original={original}>
          <Evidence board={board} row={selected} />
          <section className={styles.item} aria-label="当前建议">
            <h4 ref={heading} tabIndex={-1}>{roles[selected.item.role]} · {status ? progress[status] : label(selected)}</h4>
            {selected.unclear ? <p className={styles.warning}>识别不明确，未填入候选值。请对照原文手工核对。</p> :
              <div className={styles.value}><small>候选内容</small><pre>{selected.item.value}</pre></div>}
            <p>建议理由　{selected.item.reason}</p>
            {fieldCheck?.(selected.item.id, {
              readOnly: stale || drafting || !!status,
              onCorrectionIds: setCorrectionIds,
              report: state => report(selected.item.id, state),
            })}
            {canReview && relationCheck && rows.filter(row => row.item.role === 'relationship' && !row.unclear)
              .map(({ item }) => <div key={item.id} hidden={item.id !== selected.item.id}>
                {relationCheck(item.id, {
                  readOnly: stale || choices.has(item.id) || !!draft.edits[item.id] || records.has(item.id),
                  report: state => report(item.id, state),
                }, item.id === selected.item.id)}
              </div>)}
            {rejectionCheck && !stale && rows.filter(({ item }) =>
              item.id === selected.item.id || records.has(item.id)).map(({ item }) =>
              <div key={item.id} hidden={item.id !== selected.item.id}>
                {rejectionCheck(item.id, {
                  readOnly: choices.has(item.id) || !!draft.edits[item.id] || records.has(item.id) || correctionIds.includes(item.id),
                  report: state => report(item.id, state),
                }, item.id === selected.item.id)}
              </div>)}
            {drafting && !stale && !status &&
              (rejectionCheck || ((relation ? relationCheck : fieldCheck) && !selected.unclear && canReview)) &&
              <div className={styles.warning}>
                <p>本项有草稿，更正内容不会随原建议写入。正式处理前请先清空本项草稿，再单独确认。</p>
                <button type="button" onClick={() => clearDraft(selected.item.id)}>清空本项草稿</button>
              </div>}
            {selected.item.targetRef && <small>建议目标 {selected.item.targetRef.recordId} · 第 {selected.item.targetRef.version} 版</small>}
            {relation && !status && <p>仅作为步骤建议，尚未建立工作流关联。</p>}
            {selected.item.role === 'plan' && <p>这是后续计划，不计入本次执行。</p>}
            {selected.finding && <div className={styles.warning}>
              {selected.finding.current && <><small>已有记录原话</small><pre>{selected.finding.current}</pre></>}
              <p>{selected.finding.reason}</p>
              {selected.finding.kind === 'conflict' && <p>保留原值。争议未裁决前不纳入正式比较。</p>}
              {selected.finding.kind === 'retold' && <p>转述只作引用，不增加独立依据。</p>}
            </div>}
            {!draftLocked && (choice ? <div className={styles.choice}>
              <strong>本次草稿 · {decisions[choice.action]}</strong>
              {choice.route && <p>{destinations[choice.route]}</p>}
              {choice.correction && <pre>{choice.correction}</pre>}
              {choice.reason && <p>复核说明　{choice.reason}</p>}
              <button type="button" onClick={() => update({ ...draft,
                choices: draft.choices.filter(item => item.id !== choice.id) }, true)}>撤回本项选择</button>
            </div> : <Actions board={board} row={selected} edit={editFor(selected, draft)}
              change={value => edit(selected, value)}
              decide={action => update(choose(board, draft, selected.item.id, action), true)} />)}
          </section>
        </div>
      </>}
  </section>
}

function Actions({ board, row, edit, change, decide }: {
  board: ReviewBoard, row: ReviewRow, edit: ReviewEdit,
  change: (value: ReviewEdit) => void, decide: (action: ReviewAction) => void
}) {
  const conflict = row.finding?.kind === 'conflict'
  function action(kind: ReviewAction, text: string) {
    return <button type="button" disabled={!allowed(board, row, kind, edit)} onClick={() => decide(kind)}
      className={kind === 'propose' ? styles.primary : undefined}>{text}</button>
  }
  return <>
    {!board.stale && <>
      <label>拟处理方式
        <select value={edit.route} onChange={event => change({ ...edit, route: event.currentTarget.value as ReviewEdit['route'] })}>
          {row.routes.map(route => <option key={route} value={route}>{destinations[route]}</option>)}
        </select>
      </label>
      {(edit.route !== 'reference' || edit.correction) && <label>手工更正内容
        <textarea rows={2} value={edit.correction} maxLength={4096}
          onChange={event => change({ ...edit, correction: event.currentTarget.value })} />
      </label>}
      {edit.route === 'reference' && edit.correction && <small>仅引用时请先清空更正内容。</small>}
    </>}
    <label>复核说明
      <textarea rows={2} maxLength={4096} value={edit.reason}
        onChange={event => change({ ...edit, reason: event.currentTarget.value })} />
    </label>
    {!board.stale && <small>更正或处理冲突时请写明理由。暂缓和拟拒绝只在本页保留。</small>}
    <div className={styles.actions}>
      {!board.stale && <>
        {conflict && action('keep', '拟保留原值')}
        {action('propose', '拟采纳本项')}
        {edit.route !== 'reference' && action('correct', '拟更正本项')}
      </>}
      {action('defer', '稍后处理')}
      {action('reject', '拟拒绝（草稿）')}
    </div>
  </>
}
