import { useLayoutEffect, useRef, useState } from 'react'
import type { FieldDefinition } from '../../../contracts/field-definition.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import type { starterClient, TemplateChanges } from './starter-client.ts'

type Client = ReturnType<typeof starterClient>
type Revision = Awaited<ReturnType<Client['prepareRevision']>>
type Props = {
  client: Client
  initial: TemplateVersion
  enabled: boolean
  signal: AbortSignal
  onDirtyChange: (dirty: boolean) => void
  onClose: (saved?: TemplateVersion) => void
  onLock: () => void
}
const slots = (copy: TemplateVersion) => copy.content.modules.flatMap(section => section.fields)
const unit = (field: FieldDefinition) => field.input.kind === 'quantity' ? field.input.unit : undefined
function describe(field: FieldDefinition) {
  return field.label + (unit(field) ? '（' + unit(field) + '）' : '')
}

// Keep the edits separate from the issued snapshot. Rebasing only reapplies
// the properties the user changed, after showing the newer version.
export function StarterRevision({ client, initial, enabled, signal, onDirtyChange, onClose, onLock }: Props) {
  const [base, setBase] = useState(initial)
  const [key, setKey] = useState(() => slots(initial).find(f => unit(f.definition))?.key ?? slots(initial)[0]?.key)
  const [changes, setChanges] = useState<TemplateChanges>({})
  const [latest, setLatest] = useState<TemplateVersion>()
  const [review, setReview] = useState<Revision>()
  const [busy, setBusy] = useState('')
  const [problem, setProblem] = useState('')
  const [retry, setRetry] = useState(false)
  const [discard, setDiscard] = useState(false)
  const current = useRef<AbortController | null>(null)
  const callbacks = useRef({ onClose, onLock })
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { callbacks.current = { onClose, onLock } })
  useLayoutEffect(() => {
    heading.current?.focus()
    return () => current.current?.abort()
  }, [])
  const fields = slots(base)
  const selected = fields.find(f => f.key === key)?.definition
  const newer = latest && slots(latest).find(f => f.key === key)
  const sameField = !!(newer && selected && newer.definition.input.kind === selected.input.kind &&
    latest?.pins.find(pin => pin.key === key)?.fieldId === base.pins.find(pin => pin.key === key)?.fieldId)
  const changedField = changes.label !== undefined || changes.unit !== undefined
  const dirty = changes.title !== undefined || changedField
  const frozen = !!busy || !!review || discard
  const protect = dirty || !!review || retry
  useLayoutEffect(() => {
    onDirtyChange(protect)
    return () => onDirtyChange(false)
  }, [protect, onDirtyChange])

  function edit(name: 'title' | 'label' | 'unit', value: string, original: string) {
    if (frozen) return
    setProblem('')
    setChanges(previous => {
      const next = { ...previous }
      if (value === original) delete next[name]
      else next[name] = value
      return next
    })
  }

  async function run(step: 'check' | 'compare' | 'save') {
    if (current.current || !enabled || signal.aborted || discard || (retry && step !== 'save')) return
    const task = new AbortController()
    const live = AbortSignal.any([task.signal, signal])
    const fieldWasWritten = review?.fieldWritten
    current.current = task
    setBusy(step === 'save' ? '正在保存新版本…' : '正在读取最新版本…')
    setProblem('')
    try {
      if (step === 'check') {
        const plan = await client.prepareRevision(base, { ...changes, ...(key ? { key } : {}) }, live)
        if (!live.aborted) setReview(plan)
      } else if (step === 'compare') {
        const head = await client.read(base.templateId, undefined, live)
        if (!live.aborted) setLatest(head)
      } else if (review) {
        const saved = await review.save(live)
        if (!live.aborted) callbacks.current.onClose(saved)
      }
    } catch (error) {
      if (live.aborted) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
        callbacks.current.onLock()
        return
      }
      // A rejected retry says nothing about the original write. If replay
      // verified the field, the template command instead has its own first attempt.
      const unresolved = retry && fieldWasWritten === review?.fieldWritten
      if (step === 'save' && (unresolved || !['VERSION_CONFLICT', 'INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND',
        'READ_ONLY', 'OPERATION_REUSED'].includes(code))) {
        setRetry(true)
        setProblem('尚未收到完整回执。请重试原请求，核实保存结果。')
        return
      }
      setRetry(false)
      setReview(undefined)
      const message = code === 'VERSION_CONFLICT' ? '版本已变化，修改仍在。请对照最新版本。'
        : code === 'INVALID_INPUT' ? '请检查名称和单位，不能仅含空格或控制字符。'
        : code === 'FIELD_CONFLICT' ? '字段定义已变化，无法沿用该字段。请保留修改并核对。'
        : '无法完成操作，修改仍在。请检查连接与操作权限。'
      setProblem((review?.fieldWritten ? '字段版本已保存，模板尚未更新。' : '') + message)
    } finally {
      if (!live.aborted) {
        current.current = null
        setBusy('')
      }
    }
  }

  const title = changes.title ?? base.content.title
  const label = changes.label ?? selected?.label
  const displayUnit = changes.unit ?? (selected && unit(selected))
  const valid = !!title.trim() && (!selected || !!label?.trim()) && (displayUnit === undefined || !!displayUnit.trim())
  return <section className="eln-starters starter-revision" aria-label="修订记录模板">
    <h2 tabIndex={-1} ref={heading}>修订模板</h2>
    <p>基于「{base.content.title}」第 {base.version} 版。可同时修改模板名称和一个字段的显示方式。
      不改变含义，不换算旧记录的数值。历史版本保留原名称和单位。</p>
    {!enabled && <p role="status">暂时无法提交。请保持页面打开，恢复连接后继续。</p>}
    <fieldset disabled={frozen}>
      <legend>新版内容</legend>
      <label>模板名称<input maxLength={256} value={title}
        onChange={e => edit('title', e.target.value, base.content.title)} /></label>
      {selected && <>
        <label>选择字段<select value={key} disabled={changedField} onChange={e => setKey(e.target.value)}>
          {fields.map((f, i) => <option key={f.key} value={f.key}>{i + 1}. {describe(f.definition)}</option>)}
        </select></label>
        <p>原字段为{describe(selected)}。{selected.meaning}</p>
        <label>字段显示名称<input maxLength={256} value={label}
          onChange={e => edit('label', e.target.value, selected.label)} /></label>
        {displayUnit !== undefined && <label>显示单位<input maxLength={256} value={displayUnit}
          onChange={e => edit('unit', e.target.value, unit(selected)!)} /></label>}
        {changedField && <button className="starter-action" type="button"
          onClick={() => setChanges(changes.title === undefined ? {} : { title: changes.title })}>还原字段修改</button>}
      </>}
    </fieldset>
    <div role="status">{busy}</div>
    {problem && <p role="alert">{problem}</p>}
    {latest && <section className="starter-compare" aria-label="最新版本">
      <h3>最新为「{latest.content.title}」第 {latest.version} 版</h3>
      {newer && <p>对应字段为{describe(newer.definition)}。</p>}
      {latest.removed ? <p>该副本已移除，不能继续保存。可复制上方修改。</p>
        : changedField && !sameField ? <p>原字段无法匹配，请先保留字段修改。</p>
        : <button type="button" className="starter-action" disabled={frozen} onClick={() => {
          if (!sameField) setKey(slots(latest)[0]?.key)
          setBase(latest)
          setLatest(undefined)
          setProblem('')
          const keep: TemplateChanges = {}
          if (changes.title !== undefined && changes.title !== latest.content.title) keep.title = changes.title
          if (changes.label !== undefined && changes.label !== newer?.definition.label) keep.label = changes.label
          if (changes.unit !== undefined && newer && changes.unit !== unit(newer.definition)) keep.unit = changes.unit
          setChanges(keep)
        }}>在新版上继续编辑</button>}
    </section>}
    {review && <section className="starter-compare" aria-label="确认修订">
      <h3>将保存「{title}」第 {base.version + 1} 版</h3>
      {review.latestField && <p>字段库第 {review.latestField.version} 版为{describe(review.latestField.definition)}。
        新版模板使用{label}{displayUnit && '（' + displayUnit + '）'}。先保存字段版本，再保存模板。</p>}
    </section>}
    <div className="starter-row">
      {discard ? <>
        <p>放弃尚未保存的修改？</p>
        <button type="button" className="starter-action" onClick={() => setDiscard(false)}>保留修改</button>
        <button type="button" className="starter-action starter-remove" onClick={() => onClose()}>确认放弃</button>
      </> : <>
        {!retry && <button type="button" className="starter-action" disabled={!!busy}
          onClick={() => dirty ? setDiscard(true) : onClose()}>{dirty ? '放弃修改' : '返回列表'}</button>}
        {review ? <>
          {!retry && <button type="button" className="starter-action" disabled={!!busy}
            onClick={() => setReview(undefined)}>继续编辑</button>}
          <button type="button" className="starter-action starter-primary" disabled={!!busy || !enabled}
            onClick={() => void run('save')}>{retry ? '重试保存' : '确认保存新版'}</button>
        </> : <>
          <button type="button" className="starter-action" disabled={!!busy || !enabled}
            onClick={() => void run('compare')}>对照最新版本</button>
          <button type="button" className="starter-action starter-primary" disabled={!!busy || !enabled ||
            !dirty || !valid || !!latest} onClick={() => void run('check')}>核对修改</button>
        </>}
      </>}
    </div>
  </section>
}
