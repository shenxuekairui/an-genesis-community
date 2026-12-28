import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { FieldPage } from '../../../contracts/field-catalog.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, matchesFieldValue } from '../../../contracts/field-value.ts'
import type { SourceRef } from '../../../contracts/records.ts'
import { FieldDefinitionForm, roles } from '../views/fields/FieldDefinitionForm.tsx'
import { FieldValueEditor, type Value } from '../views/fields/FieldValueEditor.tsx'
import styles from '../views/fields/record-fields.module.css'
import { canEditValue, type EditableSlot, type RecordFieldClient } from './record-field-client.ts'
import type { PlanView } from './plan-client.ts'
import { Description, display, recordName } from './PlanFields.tsx'
import { Dialog } from '../ui/Dialog.tsx'
import { compareFields, fieldSlots, type FieldComparison } from './field-merge.ts'
import { FieldComparisonPanel } from './FieldComparisonPanel.tsx'
import { useFieldRequest } from './field-request.ts'
import { SessionRequestError } from './request-error.ts'
import { UpholdField, type DecisionKind } from './UpholdField.tsx'

type Save = ReturnType<RecordFieldClient['prepare']>
type Attempt = { kind: 'patch' | DecisionKind, write: Save, mergedFrom?: PlanView } |
  { kind: 'define', write: ReturnType<RecordFieldClient['define']> }
type Client = Pick<RecordFieldClient, 'prepare' | 'define' | 'list' | 'read' | 'latest'> & {
  prepareUphold?: RecordFieldClient['prepareUphold'],
  prepareDispute?: RecordFieldClient['prepareUphold'],
  readQuote?: RecordFieldClient['readQuote'],
}
export type FieldDraft = { slots: EditableSlot[], reason: string }
type Props = {
  draft: FieldDraft | undefined,
  client: Client, view: PlanView, enabled: boolean, onLock: () => void, onCancel: () => void,
  onDiscard: () => void, onSaved: (result: Awaited<ReturnType<Save['save']>>, mergedFrom?: PlanView) => void,
  onUseCurrent: (result: Awaited<ReturnType<Save['save']>>, draft: FieldDraft) => void,
}

function withValue({ field, entry }: EditableSlot, value: Value): EditableSlot {
  const { role, reference, timepoint } = field.definition
  return { field, entry: entry ? { ...entry, value } : {
    fieldVersionId: field.fieldVersionId, role, status: 'confirmed', disputed: false, evidence: [],
    ...(timepoint && { timepoint }), ...(reference && { reference }), value,
  } }
}

function rejectedDecision(error: unknown) {
  if (!(error instanceof SessionRequestError) || error.retryable || error.written === true) return false
  if (error.status === 404) return error.code === 'NOT_FOUND'
  return error.status === 409 &&
    ['STALE_PREVIEW', 'VERSION_CONFLICT', 'REVIEW_LINK_REQUIRED', 'ATTACHMENT_MISSING'].includes(error.code)
}

// Mounted for one issued revision. Replacing the account or the revision remounts this editor.
export function RecordFieldEditor({ client, view, draft, enabled, onLock, onCancel, onDiscard, onSaved, onUseCurrent }: Props) {
  const { record, template } = view
  const planned = record.kind === 'plan' && !record.runId
  const [original] = useState(() => fieldSlots(view))
  const [conflict, setConflict] = useState(!!draft)
  const [review, setReview] = useState<{ comparison: FieldComparison, latest: PlanView }>()
  const [slots, setSlots] = useState(draft?.slots ?? original)
  const [reset, setReset] = useState(new Map<string, number>())
  const [reason, setReason] = useState(draft?.reason ?? '')
  const [library, setLibrary] = useState<FieldPage>()
  const [creating, setCreating] = useState(false)
  const [decision, setDecision] = useState<{ kind: DecisionKind, fieldVersionId: string }>()
  const [pending, setPending] = useState<Attempt>()
  const [discarding, setDiscarding] = useState(false)
  const { active: flight, sending: busy, setSending: setBusy } = useFieldRequest(enabled)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const message = useRef<HTMLDivElement>(null)
  const canAdd = slots.length < 256
  const invalid = slots.some(({ field, entry }) => entry && !matchesFieldValue(field, entry))
  const changed = !Equal(slots, original)
  const hasDraft = changed || !!reason || creating || !!draft || invalid
  const disabled = busy || !!pending || !enabled || !!review

  useLayoutEffect(() => { setDiscarding(false) }, [enabled])

  async function run(work: (signal: AbortSignal) => Promise<void>, attempt?: Attempt,
    readError = '未能读取字段，请再次打开字段库。') {
    if (!enabled || flight.current || (pending && attempt !== pending)) return
    const controller = new AbortController()
    flight.current = controller
    const { signal } = controller
    setBusy(true)
    setProblem('')
    setNotice('')
    if (attempt) setPending(attempt)
    try {
      await work(signal)
      signal.throwIfAborted()
      setPending(undefined)
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof SessionRequestError && e.kind === 'session') onLock()
      else if (!attempt) setProblem(readError)
      else if (attempt.kind !== 'define' && attempt.write.confirmed) {
        setProblem('已收到修订回执，暂未核对内容。重新读取不会再次写入。')
      } else if (!pending && (attempt.kind === 'uphold' || attempt.kind === 'dispute') && rejectedDecision(e)) {
        // A refusal of a retry cannot settle the original operation.
        setPending(undefined)
        setConflict(true)
        setProblem(attempt.kind === 'dispute' ?
          '记录或证据已变化，本次未标记争议。请保留冲突说明，刷新列表后重新核对原件和关联位置。' :
          '记录或证据已变化，本次未核准。请保留理由，刷新列表后从最新版本重新核对原件和关联位置。')
      } else if (!pending && e instanceof SessionRequestError && e.written === false) {
        setPending(undefined)
        if ((attempt.kind === 'dispute' || attempt.kind === 'uphold') && e.code === 'INVALID_INPUT') {
          const result = attempt.kind === 'dispute' ? '本次未标记争议。请核对冲突说明和所选片段。' :
            '本次未核准，原争议仍保留。请核对理由和所选片段。'
          setProblem(result + '转述只作引用。重复登记的同一原文或文件只算一份依据。请另选独立原件。')
          return
        }
        const stale = attempt.kind === 'patch' && e.kind === 'conflict'
        if (stale) {
          setConflict(true)
          setReview(undefined)
        }
        setProblem(stale ? '原记录已变化，本次未保存。草稿仍在，请对比最新字段后决定保留哪些值。' :
          '请求未写入，请核对输入、引用版本和编辑权限。')
      } else setProblem('暂未确定首次保存结果。请用原请求核对，避免重复写入。')
    } finally {
      if (flight.current === controller) {
        flight.current = null
        setBusy(false)
        message.current?.focus()
      }
    }
  }

  function append(field: FieldVersion) {
    setSlots([...slots, { field }])
    setLibrary(undefined)
    setCreating(false)
  }

  function decide(pins: readonly SourceRef[], explanation: string) {
    if (!decision || flight.current || disabled || hasDraft || conflict) return
    const { kind, fieldVersionId } = decision
    try {
      const write = kind === 'dispute' ? client.prepareDispute?.(view, fieldVersionId, pins, explanation) :
        client.prepareUphold?.(view, fieldVersionId, pins, explanation)
      if (!write) return
      send({ kind, write })
    } catch (error) {
      if (error instanceof SessionRequestError && error.kind === 'session') onLock()
      else if (kind === 'dispute') setProblem('无法标记争议，请核对两份原件的定位、字段版本和冲突说明。')
      else setProblem('无法准备核准，请核对原件位置、字段版本和理由。')
    }
  }

  function send(attempt: Attempt) {
    void run(async signal => {
      if (attempt.kind === 'define') {
        const field = await attempt.write(signal)
        signal.throwIfAborted()
        append(field)
        setNotice('定义已存入字段库。请填写字段值并保存本条记录。')
      } else {
        const result = await attempt.write.save(signal)
        signal.throwIfAborted()
        onSaved(result, attempt.mergedFrom)
      }
    }, attempt)
  }

  function compare() {
    void run(async signal => {
      const { saved } = await client.latest(view, signal)
      signal.throwIfAborted()
      const comparison = compareFields(view, slots, saved)
      if (!comparison) {
        setProblem('字段定义、引用或执行状态已变化，无法安全合并。请先保留草稿内容，再取消编辑并刷新列表。')
        return
      }
      setReview({ comparison, latest: saved })
    }, undefined, '暂时无法核对最新版本，草稿仍在。请重新对比。')
  }

  function resolve(result: EditableSlot[] | null) {
    if (!review) return
    if (!result) {
      void run(async signal => {
        const current = await client.latest(view, signal)
        signal.throwIfAborted()
        if (!Equal(current.saved, review.latest)) {
          setReview(undefined)
          setProblem('对比后又有新修订，草稿仍在。请重新对比。')
          return
        }
        onUseCurrent(current, { slots, reason })
      }, undefined, '暂时无法核对最新版本，草稿仍在。请重新对比。')
      return
    }
    try {
      send({ kind: 'patch', mergedFrom: review.latest, write: client.prepare(review.latest, result, reason) })
    } catch { setProblem('合并内容与当前版本不匹配，请返回核对草稿。') }
  }

  function change(index: number, next?: EditableSlot, restart = false) {
    if (restart) {
      const id = slots[index]!.field.fieldVersionId
      setReset(new Map(reset).set(id, (reset.get(id) ?? 0) + 1))
    }
    const result = slots.slice()
    if (next) result[index] = next
    else result.splice(index, 1)
    setSlots(result)
  }
  function load(after?: string) {
    void run(async signal => {
      const page = await client.list(after, signal)
      signal.throwIfAborted()
      setLibrary({ ...page, items: after && library ? [...library.items, ...page.items] : page.items })
    })
  }

  return <section className={styles.editor} aria-label="编辑本条记录字段">
    <h3>{recordName(record)} · 第 {record.version} 版</h3>
    <p>{template ? template.content.title + ' · 模板第 ' + template.version + ' 版' : '未绑定模板'}。
      此处修改仅生成本条记录的新修订，保留历史版本。{planned && '尚未执行，只能填写计划值。'}</p>
    {!decision && <small>填写的值将标记为已确认。留空的新增字段只保存定义关联。删除原值请用“清空值”。</small>}
    <fieldset disabled={disabled}>
      {slots.map(({ field, entry }, index) => {
        const { definition: { label, input }, fieldVersionId: id } = field
        if (decision && decision.fieldVersionId !== id) return null
        const before = original[index]
        const invalidValue = !!entry && !matchesFieldValue(field, entry)
        const editable = !decision && canEditValue(record, field, before?.entry)
        // Decide against the issued version only. A local edit must never
        // enable a decision or provide a replacement value for the request.
        const prior = before?.entry
        const action: DecisionKind | undefined = decision ? decision.kind :
          !before || !prior || record.mergedInto || (planned && prior.role !== 'planned') ? undefined :
          prior.disputed && prior.status === 'confirmed' && prior.value && client.prepareUphold ? 'uphold' :
          client.prepareDispute && confirmedQuantity(before.field, prior) ? 'dispute' : undefined
        function openDecision() {
          if (!action || disabled || hasDraft || conflict || flight.current || decision) return
          setProblem('')
          setNotice('')
          setDecision({ kind: action, fieldVersionId: id })
        }
        const mark = action === 'dispute' && !decision && <button type="button" disabled={disabled || hasDraft || conflict}
          onClick={openDecision}>{'标记' + label + '争议'}</button>
        return <section className={styles.slot} key={id} aria-label={label + ' · 字段 ' + (index + 1)}>
          <Description field={field} unitInline={editable} />
          {editable ? <>
            <FieldValueEditor key={reset.get(id) ?? 0} input={input} label={label} record={record} value={entry?.value}
              update={next => change(index, withValue(before ?? { field }, next))} />
            {invalidValue && <small role="alert">请检查数值、日期时间或选项。表格每行至少填一格，移除空行后可保存。</small>}
            {before?.entry && !entry && <small>保存后清空原值，历史版本仍可查看。</small>}
            <div className={styles.inline}>
              {entry && <button type="button" aria-label={'清空' + label + '值'}
                onClick={() => change(index, { field }, true)}>清空值</button>}
              {!before ? <button type="button" aria-label={'移除新增字段' + label}
                onClick={() => change(index, undefined, true)}>移除新增字段</button> :
                !Equal(entry, before.entry) && <button type="button" aria-label={'还原' + label}
                  onClick={() => change(index, before, true)}>还原原值</button>}
              {mark}
            </div>
          </> : prior && action && (action === 'uphold' || decision) ?
            <UpholdField kind={action} record={record} field={field} entry={prior} open={!!decision}
              onLock={onLock} loadQuote={client.readQuote?.bind(client, view)}
              disabled={disabled} hasDraft={hasDraft || conflict} stale={conflict}
              onOpen={openDecision}
              onCancel={() => {
                if (conflict) return onDiscard()
                setDecision(undefined)
                setProblem('')
              }} onConfirm={decide} /> : <><p>{display(field, entry)} · 只读</p>{mark}</>}
          {mark && (hasDraft || conflict) && <small>请先保存或取消当前字段草稿，再单独标记争议。</small>}
        </section>
      })}
      {decision ? null : creating ? <FieldDefinitionForm planned={planned} cancel={() => setCreating(false)}
        submit={definition => {
          try { send({ kind: 'define', write: client.define(definition) }) }
          catch { setProblem('请核对字段定义。') }
        }} /> : <>
        <div className={styles.inline}>
          <button type="button" disabled={!canAdd} onClick={() => { setCreating(true); setLibrary(undefined) }}>新建自由字段</button>
          <button type="button" disabled={!canAdd} onClick={() => library ? setLibrary(undefined) : load()}>
            {library ? '收起字段库' : '从字段库添加'}
          </button>
        </div>
        {library && <section aria-label="字段库" className={styles.inset}>
          {!library.items.length && <p>没有可用定义，请新建自由字段。</p>}
          {library.items.map(row => {
            const exists = slots.some(slot => slot.field.fieldId === row.fieldId)
            const restricted = planned && row.role !== 'planned'
            return <button type="button" key={row.fieldId} className={styles.summary} disabled={exists || restricted}
              onClick={() => void run(async signal => {
                const field = await client.read(row, signal)
                signal.throwIfAborted()
                append(field)
              })}>
              {row.label} · {roles[row.role]} · 第 {row.version} 版 · 尾号 {row.fieldId.slice(-8)}
              {exists ? '（已关联）' : restricted && '（未执行）'}
              <small>{row.meaning} · {row.subject} · {row.method}</small>
            </button>
          })}
          {library.next && <button type="button" onClick={() => load(library.next!)}>更多字段</button>}
        </section>}
        <label>字段修改原因<input value={reason} onChange={e => setReason(e.currentTarget.value)} maxLength={4096} /></label>
        {conflict && !review && <small>草稿基于旧版本。请先对比最新字段，再选择采用当前版本或合并保存。</small>}
        <div className={styles.inline}>
          {conflict && <button type="button" disabled={!changed || !reason.trim() || invalid}
            onClick={compare}>对比最新字段</button>}
          <button type="button" disabled={conflict || !changed || !reason.trim() || invalid} onClick={() => {
            try { send({ kind: 'patch', write: client.prepare(view, slots, reason) }) }
            catch { setProblem('无法保存，请核对字段版本、输入和修改原因。') }
          }}>保存本条字段</button>
          <button type="button" onClick={onCancel}>取消字段编辑</button>
        </div>
      </>}
    </fieldset>
    <div tabIndex={-1} ref={message}>
      <p role="status">{busy ? '正在核对字段…' : notice}</p>
      {problem && <p role="alert">{problem}</p>}
      {review && <FieldComparisonPanel {...review} base={view} disabled={!enabled || busy || !!pending}
        onBack={() => { setReview(undefined); setProblem('') }} onSubmit={resolve} />}
      {pending && !busy && <div className={styles.inline}>
        <button type="button" disabled={!enabled || discarding} onClick={() => send(pending)}>
          {pending.kind !== 'define' && pending.write.confirmed ? '重新读取已保存字段' : '用原请求核对字段'}
        </button>
        <button type="button" disabled={!enabled} onClick={() => setDiscarding(true)}>放弃本次核对</button>
      </div>}
      <Dialog open={!!pending && !busy && enabled && discarding} title="放弃核对并清除字段草稿？"
        onClose={() => setDiscarding(false)} getFallbackFocusTarget={() => message.current}
        footer={<>
          <button type="button" onClick={() => setDiscarding(false)}>继续核对</button>
          <button type="button" disabled={!pending || busy || !enabled} onClick={onDiscard}>确认放弃并刷新列表</button>
        </>}>
        本次保存可能已写入，放弃核对不会撤销写入。草稿和原请求将被清除。请先检查字段库和记录最新版本，避免重复保存。
      </Dialog>
    </div>
  </section>
}
