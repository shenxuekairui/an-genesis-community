import { useLayoutEffect, useRef, useState } from 'react'
import type { RecordFieldClient } from './record-field-client.ts'
import type { PlanView } from './plan-client.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { useFieldRequest } from './field-request.ts'
import { SessionRequestError } from './request-error.ts'
import { fieldSlots } from './field-merge.ts'
import { display } from './PlanFields.tsx'
import { Equal } from '@sinclair/typebox/value'
import styles from '../views/fields/record-fields.module.css'

export type UndoCheck = Awaited<ReturnType<RecordFieldClient['reviewUndo']>>
type Attempt = ReturnType<UndoCheck['prepare']>

export function FieldMergeUndo({ review, previous, merged, enabled, onDiscard, onCancel, onSaved, onLock }: {
  review: UndoCheck, previous: PlanView, merged: PlanView, enabled: boolean,
  onDiscard: () => void, onCancel: () => void, onSaved: (result: Awaited<ReturnType<Attempt['save']>>) => void, onLock: () => void,
}) {
  const [discard, setDiscard] = useState(false)
  useLayoutEffect(() => { setDiscard(false) }, [enabled])
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState<Attempt>()
  const [problem, setProblem] = useState('')
  const [stale, setStale] = useState(false)
  const { active, sending, setSending } = useFieldRequest(enabled)
  const message = useRef<HTMLDivElement>(null)
  const before = new Map(fieldSlots(previous).map(s => [s.field.fieldVersionId, s]))
  const after = new Map(fieldSlots(merged).map(s => [s.field.fieldVersionId, s]))
  const fieldIds = new Set([...after.keys(), ...before.keys()])

  async function submit() {
    if (active.current || !enabled || stale) return
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    setSending(true)
    setProblem('')
    let action = pending
    try {
      action ??= review.prepare(reason, confirmed)
      setPending(action)
      const result = await action.save(signal)
      signal.throwIfAborted()
      onSaved(result)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SessionRequestError && error.kind === 'session') onLock()
      else if (!action) setProblem('请核对撤销原因和影响范围。')
      else if (action.confirmed) setProblem('已收到撤销回执，重新核对只会读取历史。')
      else if (!pending && error instanceof SessionRequestError && error.written === false) {
        setPending(undefined)
        setStale(true)
        setProblem('本次未撤销。版本、依赖或权限可能已变化，请取消并刷新列表。')
      } else setProblem('尚未核实撤销结果，请用原请求核对。')
    } finally {
      if (active.current === controller) {
        active.current = null
        setSending(false)
        message.current?.focus()
      }
    }
  }

  return <section className={styles.editor} aria-label="撤销字段合并">
    <h3>撤销字段合并</h3>
    <p>仅撤销第 {merged.record.version} 版的字段合并。将新增修订，历史记录仍然保留。</p>
    {review.version > merged.record.version &&
      <p>当前已到第 {review.version} 版。后续正文和其他修改保持不变。</p>}
    {Array.from(fieldIds, fieldVersionId => {
      const slot = after.get(fieldVersionId)
      const old = before.get(fieldVersionId)
      if (slot && old && Equal(slot.entry, old.entry)) return null
      const field = (slot ?? old)!.field
      return <div className={styles.inset} key={fieldVersionId}>
        <strong>{field.definition.label}</strong>
        <small>字段第 {field.version} 版</small>
        <p>合并后　{slot ? display(slot.field, slot.entry) : '未关联此字段'}</p>
        <p>将恢复　{old ? display(old.field, old.entry) : '未关联此字段'}</p>
      </div>
    })}
    <fieldset disabled={!!pending || sending || stale}>
      <label>撤销原因<input maxLength={4096} value={reason} onChange={e => setReason(e.currentTarget.value)} /></label>
      {review.compensation && <label>
        <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.currentTarget.checked)} />
        此版本存在后续依赖，可见关联记录 {review.references} 条。我确认保留引用并生成补偿修订。
      </label>}
    </fieldset>
    <div ref={message} tabIndex={-1}>
      {problem && <p role="alert">{problem}</p>}
      <div className={styles.inline}>
        <button type="button" disabled={!enabled || sending || stale || discard || !reason.trim() || (review.compensation && !confirmed)}
          onClick={() => void submit()}>{sending ? '正在核对…' : pending ? '重新核对撤销结果' : '确认撤销字段合并'}</button>
        {pending && !sending && <button type="button" onClick={() => setDiscard(true)}>结束撤销核对</button>}
        {!pending && <button type="button" disabled={sending} onClick={onCancel}>取消撤销</button>}
      </div>
      <Dialog open={!!pending && !sending && enabled && discard} title="结束本次撤销核对？"
        onClose={() => setDiscard(false)} getFallbackFocusTarget={() => message.current}
        footer={<>
          <button type="button" onClick={() => setDiscard(false)}>继续核对撤销</button>
          <button type="button" disabled={!pending || sending || !enabled} onClick={onDiscard}>结束并刷新列表</button>
        </>}>
        撤销可能已经写入。结束后会清除本次请求，请先检查记录历史，避免重复操作。
      </Dialog>
    </div>
  </section>
}
