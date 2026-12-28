import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, Equal } from '@sinclair/typebox/value'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import { sourceRef, type RecordDetail, type SourceRef } from '../../../contracts/records.ts'
import { Dialog } from '../ui/Dialog.tsx'
import styles from '../views/fields/record-fields.module.css'
import { display } from './PlanFields.tsx'
import { EvidenceQuotes } from './EvidenceQuotes.tsx'
import desk from './plan-desk.module.css'

export type DecisionKind = 'uphold' | 'dispute'
type Props = {
  kind: DecisionKind,
  record: RecordDetail, field: FieldVersion, entry: FieldValue,
  open: boolean, disabled: boolean, stale: boolean, hasDraft: boolean,
  onOpen: () => void, onCancel: () => void,
  onLock: () => void,
  loadQuote: ((pin: SourceRef, signal: AbortSignal) => Promise<string>) | undefined,
  onConfirm: (pins: readonly SourceRef[], reason: string) => void,
}

// The issued record contains locations, not source contents. Number each
// distinct source once, in record order, even if several ranges are linked.
function locations(record: RecordDetail, entry: FieldValue, kind: DecisionKind) {
  const sources = new Map<string, { position: number, version: number }>()
  for (const { sourceId, version } of record.sourceRefs) {
    const known = sources.get(sourceId)
    if (known) known.version = Math.max(known.version, version)
    else sources.set(sourceId, { position: sources.size + 1, version })
  }
  const linked = entry.evidence.every(ref => record.sourceRefs.some(pin => Equal(pin, ref)))
  const used = new Set(entry.evidence.map(e => e.sourceId))
  function precise(ref: SourceRef) {
    const { locator } = ref
    if (!locator || !Check(sourceRef, ref)) return false
    switch (locator.kind) {
      case 'text': return Number.isSafeInteger(locator.start) && locator.start < locator.end
      case 'page': return true
      case 'region': return locator.w > 0 && locator.h > 0 && locator.x + locator.w <= 1 && locator.y + locator.h <= 1
      case 'cell': return false
    }
  }
  const original = new Set(entry.evidence.filter(precise).map(ref => ref.sourceId))
  // A legacy whole-source link can be supplemented with its exact pin,
  // but the decision still needs a new, independent source.
  const supplement = kind === 'dispute' && !original.size
  const choices = record.sourceRefs.filter(ref => (supplement || !used.has(ref.sourceId)) &&
    sources.get(ref.sourceId)?.version === ref.version && precise(ref))
  function enough(pins: readonly SourceRef[]) {
    if (!pins.some(pin => !used.has(pin.sourceId))) return false
    return kind === 'uphold' || new Set([...original, ...pins.map(pin => pin.sourceId)]).size >= 2
  }
  function describe({ sourceId, version, locator }: SourceRef) {
    const position = sources.get(sourceId)?.position
    const title = (position ? '来源 ' + position : '缺少关联') + ' · 第 ' + version + ' 版 · '
    if (!locator) return title + '整份原件'
    switch (locator.kind) {
      case 'text': return title + '原文第 ' + (locator.start + 1) + ' 至 ' + locator.end + ' 字'
      case 'page': return title + '第 ' + locator.page + ' 页整页'
      case 'region': return title + '第 ' + locator.page + ' 页选区（左 ' + locator.x + '，上 ' + locator.y +
        '，宽 ' + locator.w + '，高 ' + locator.h + '）'
      case 'cell': return title + locator.sheet + ' 第 ' + locator.row + ' 行第 ' + locator.column + ' 列'
    }
  }
  return { describe, choices, linked, enough, hasPrecise: original.size > 0 }
}

function originalValue(field: FieldVersion, entry: FieldValue) {
  const value = entry.value
  if (value?.kind !== 'reference' && value?.kind !== 'table') return display(field, entry)
  // Shorten reference identifiers only, never literal user-entered values.
  const copy = structuredClone(value)
  const rows = copy.kind === 'table' ? copy.rows : [[{ value: copy }]]
  for (const row of rows) for (const cell of row) {
    if (cell.value.kind === 'reference') cell.value.raw.id = '尾号 ' + cell.value.raw.id.slice(-8)
  }
  return display(field, { ...entry, value: copy })
}

export function UpholdField(props: Props) {
  const { kind, record, entry, field, open, disabled, hasDraft, onOpen, onCancel } = props
  const options = useMemo(() => locations(record, entry, kind), [record, entry, kind])
  const { label } = field.definition
  const value = useMemo(() => originalValue(field, entry), [field, entry]) +
    (entry.reference ? ' · 参比 ' + entry.reference : '')
  let guidance
  if (!options.linked) guidance = '已有依据的关联不完整。请先核对记录和原件，再刷新列表。'
  else if (entry.evidence.length + (kind === 'dispute' && !options.hasPrecise ? 2 : 1) > 256) {
    guidance = '本字段的证据数量已达上限或剩余位置不足。'
  } else if (!options.enough(options.choices)) {
    const missing = kind === 'dispute' ? '标记争议需要两份不同原件的准确定位，至少补充一份新来源。' : '尚无新来源的准确定位。'
    guidance = missing + '请先在「待整理与拆合」的「多项引用」中关联另一份原件的文字片段、整页或选区，再刷新列表打开最新版本。'
  }
  return <>
    <p>{value} · 只读</p>
    <div role="group" aria-label="已有依据">
      <strong>已有依据（{entry.evidence.length} 处）</strong>
      {entry.evidence.map((ref, i) => <small key={i}>{options.describe(ref)}</small>)}
      {!open && options.linked && props.loadQuote && <EvidenceQuotes pins={entry.evidence}
        describe={options.describe} load={props.loadQuote} onLock={props.onLock} disabled={disabled || props.stale} />}
    </div>
    {guidance ? <>
      <small>{guidance}</small>
      {open && <div className={styles.inline}>
        <button type="button" disabled={disabled} onClick={onCancel}>返回字段编辑</button>
      </div>}
    </> : open ? <Decision {...props} {...options} value={value} /> : <>
      <div className={styles.inline}>
        <button type="button" disabled={disabled || hasDraft} onClick={onOpen}>{'核对' + label + '原值'}</button>
      </div>
      {hasDraft && <small>核准会单独生成修订。请先保存或取消当前字段草稿，再核对原值。</small>}
    </>}
  </>
}

function Decision({ kind, record, field, entry, value, choices, describe, enough, hasPrecise,
  disabled, stale, onConfirm, onCancel, loadQuote, onLock }:
  Props & ReturnType<typeof locations> & { value: string }) {
  const dispute = kind === 'dispute'
  const reasonLabel = dispute ? '冲突说明' : '核准理由'
  const title = dispute ? '将「' + field.definition.label + '」标记为有争议？' : '维持「' + field.definition.label + '」原值？'
  const [selected, setSelected] = useState<SourceRef[]>([])
  const [reason, setReason] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const heading = useRef<HTMLLegendElement>(null)
  const limit = 256 - entry.evidence.length
  const locked = disabled || stale || reviewing
  const ready = !disabled && !stale && enough(selected) && selected.length <= limit &&
    !!reason.trim() && reason.length <= 4096 && !/[\u0000\p{Cs}]/u.test(reason)
  useLayoutEffect(() => { heading.current?.focus() }, [])
  // Leaving the desk or going offline invalidates the confirmation step.
  // Keep the user's selections. A dispatched write belongs to the editor.
  useLayoutEffect(() => { if (disabled) setReviewing(false) }, [disabled])

  return <>
    <fieldset disabled={locked}>
      <legend tabIndex={-1} ref={heading}>{dispute ? '选择冲突依据' : '新增依据'}</legend>
      <small>来源按本条记录的关联顺序编号。已有依据全部保留。</small>
      <small>转述可以保留为引用，不能当作独立依据。请选取原始记录中的片段。</small>
      {dispute ? <>
        <small>{hasPrecise ? '请勾选与已有依据冲突的另一份原件的片段。' :
          '请从两份不同的原件中勾选相互冲突的片段。同一来源的多个片段只算一份。'}</small>
        <small>原值和参比保持不变，争议期间该值不参与比较。</small>
      </> : <small>请先核对原件，再勾选支持原值的片段。</small>}
      {choices.map((ref, i) => <label key={i} className={desk.check}>
        <input type="checkbox" checked={selected.includes(ref)}
          disabled={selected.length >= limit && !selected.includes(ref)}
          onChange={e => {
            if (!locked) setSelected(e.currentTarget.checked ? [...selected, ref] : selected.filter(item => item !== ref))
          }} />
        <span>{describe(ref)}</span>
      </label>)}
      {dispute && selected.length > 0 && !enough(selected) && <small role="status">还需选择另一份新来源的片段。</small>}
      {loadQuote && <EvidenceQuotes pins={[...entry.evidence, ...selected]} describe={describe}
        load={loadQuote} onLock={onLock} disabled={locked} />}
      <label>{reasonLabel}<textarea rows={2} maxLength={4096} value={reason} required
        placeholder={dispute ? '请说明两处依据哪里不一致' : undefined}
        onChange={e => { if (!locked) setReason(e.currentTarget.value) }} /></label>
    </fieldset>
    <div className={styles.inline}>
      {!stale && <button type="button" disabled={!ready || reviewing} onClick={() => setReviewing(true)}>
        {dispute ? '核对争议依据' : '核对依据和理由'}
      </button>}
      <button type="button" disabled={disabled || reviewing} onClick={onCancel}>
        {stale ? (dispute ? '退出标记并刷新列表' : '退出核准并刷新列表') : (dispute ? '取消标记争议' : '取消核准')}
      </button>
    </div>
    <Dialog open={reviewing && ready} title={title}
      onClose={() => setReviewing(false)} footer={<>
        <button type="button" onClick={() => setReviewing(false)}>返回修改</button>
        <button type="button" disabled={!reviewing || !ready} onClick={() => {
          if (!reviewing || !ready) return
          setReviewing(false)
          onConfirm(selected, reason)
        }}>{dispute ? '确认标记争议' : '确认维持原值'}</button>
      </>}>
      <p>{value}</p>
      {dispute ? <>
        <p>在第 {record.version} 版上新增一条修订。原值和参比不变，争议期间该值不参与比较。之后可补充新依据核准原值。</p>
        {!!entry.evidence.length && <strong>保留已有依据</strong>}
        {entry.evidence.map((ref, i) => <p key={i}>{describe(ref)}</p>)}
      </> : <p>在第 {record.version} 版上新增一条修订，解除这一项争议。保留原有 {entry.evidence.length} 处依据，其他字段不变。</p>}
      <strong>补充 {selected.length} 处依据</strong>
      {selected.map((ref, i) => <p key={i}>{describe(ref)}</p>)}
      <strong>{reasonLabel}</strong>
      <p style={{ whiteSpace: 'pre-wrap' }}>{reason}</p>
    </Dialog>
  </>
}
