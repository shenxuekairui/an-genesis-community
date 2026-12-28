import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { RecordDetail } from '../../../contracts/records.ts'
import { formatOccurred, OPTIONAL_STEP_FIELDS, STEP_STATE_OPTIONS } from '../views/workflow/index.ts'
import { caption, chronological, pendingActions, stepFor, type DraftStep, type WorkflowDraft } from './workflow-draft.ts'
import styles from './workflow-desk.module.css'
import { WorkflowRelations } from './WorkflowRelations.tsx'

const labels = {
  input: '输入', parameters: '参数', output: '输出', decision: '决定', next: '下一步', reason: '原因',
}

type Props = {
  draft: WorkflowDraft
  records: readonly RecordDetail[]
  onChange: (draft: WorkflowDraft) => void
  children: ReactNode
}

export function WorkflowEditor({ draft, records, onChange, children }: Props) {
  const { steps } = draft
  const [undo, setUndo] = useState<WorkflowDraft>()
  const moved = useRef<HTMLButtonElement | null>(null)
  const pending = pendingActions(draft)
  const frozen = (id: string) => steps.some(s => s.relation?.retry === id)
  useLayoutEffect(() => {
    moved.current?.focus()
    moved.current = null
  }, [steps])
  function change(fields: Partial<WorkflowDraft>, removable = false) {
    setUndo(removable ? draft : undefined)
    onChange({ ...draft, confirmed: false, ...fields })
  }
  function edit(index: number, patch: Partial<DraftStep>, removable = false) {
    change({ steps: steps.with(index, { ...steps[index]!, ...patch }) }, removable)
  }
  function move(index: number, offset: number, button: HTMLButtonElement) {
    // The same keyed node moves with the step. On reaching an end of the
    // list, focus the other direction instead of leaving keyboard focus on body.
    const end = index + offset === 0 || index + offset === steps.length - 1
    moved.current = end ? button.parentElement!.querySelector<HTMLButtonElement>(offset < 0 ? '[data-down]' : '[data-up]') : button
    const next = steps.toSpliced(index, 1)
    next.splice(index + offset, 0, steps[index]!)
    change({ steps: next })
  }
  function lines(field: 'gaps' | 'todos', label: string) {
    const values = draft[field]
    const items = values.length ? values : ['']
    return <section className={styles.lines}>
      <h3>{label}</h3>
      {items.map((value, i) => <div key={i} className={styles.line}>
        <textarea className={styles.input} rows={2} aria-label={i ? label + ' ' + (i + 1) : label}
          value={value} onChange={e => change({ [field]: items.with(i, e.target.value) })} />
        {items.length > 1 && <button className={styles.secondary} type="button"
          aria-label={'移除第 ' + (i + 1) + ' 条' + label}
          onClick={() => change({ [field]: items.toSpliced(i, 1) }, true)}>移除</button>}
      </div>)}
      <button className={styles.secondary} type="button" disabled={!items.at(-1)?.trim()}
        onClick={() => change({ [field]: [...items, ''] })}>添加{label}</button>
    </section>
  }
  return <>
    <label className={styles.question}>研究问题
      <input required className={styles.input} value={draft.question}
        onChange={e => change({ question: e.target.value })} />
    </label>
    <label>工作流标题
      <input className={styles.input} value={draft.title} placeholder="留空时用研究问题作为标题"
        onChange={e => change({ title: e.target.value })} />
    </label>
    <h3>选择已同步的记录</h3>
    <p>勾选后追加步骤，取消勾选仅解除引用。保存时固定记录版本，调整步骤不会修改实际发生时间。</p>
    <div className={styles.records}>
      {records.map(row => {
        const matches = (pin: DraftStep['sources'][number]) => pin.recordId === row.recordId && pin.version === row.version
        return <label key={row.recordId}>
          <input type="checkbox" checked={steps.some(step => step.sources.some(matches))}
            onChange={e => e.target.checked ? change({ steps: [...steps, stepFor(row)] }) :
              change({ steps: steps.map(step => frozen(step.id) ? step :
                { ...step, sources: step.sources.filter(pin => !matches(pin)) }) }, true)}
            disabled={steps.some(s => frozen(s.id) && s.sources.some(matches))} />
          <span>{caption(row)}</span><small>第 {row.version} 版</small>
        </label>
      })}
    </div>
    {children}
    <div className={styles.controls}>
      <h3>步骤与执行状态</h3>
      <button className={styles.secondary} type="button" disabled={steps.length < 2}
        onClick={() => change({ steps: chronological(steps) }, true)}>按发生时间排列</button>
      <button className={styles.secondary} type="button" onClick={() => change({ steps: [...steps, stepFor()] })}>
        新增步骤
      </button>
    </div>
    <p>按记录当地日期和时间排序，日期未知的排在末尾。讨论需手动选择步骤状态。</p>
    {undo && <button className={styles.secondary} type="button" onClick={() => { onChange(undo); setUndo(undefined) }}>
      撤销上次调整
    </button>}
    {steps.map((step, i) => {
      const name = '第 ' + (i + 1) + ' 步'
      const dependents = steps.flatMap((s, n) => s.relation?.deps.includes(step.id) ? [n + 1] : [])
      const locked = frozen(step.id)
      const saved = draft.savedSteps?.find(s => s.id === step.id)
      const changedAttempt = saved && (saved.state === 'aborted' || saved.state === 'done') && !Equal(saved, step)
      const available = records.filter(row => !step.sources.some(pin =>
        row.recordId === pin.recordId && row.version === pin.version))
      const reasonMissing = (step.state === 'skipped' || step.state === 'aborted') && !step.reason?.trim()
      return <section key={step.id} className={styles.step} aria-label={name}>
        <div className={styles.controls}>
          <strong>{name}</strong>
          <button type="button" className={styles.secondary} aria-label={'上移' + name} data-up
            disabled={i === 0} onClick={e => move(i, -1, e.currentTarget)}>上移</button>
          <button type="button" className={styles.secondary} aria-label={'下移' + name} data-down
            disabled={i + 1 === steps.length} onClick={e => move(i, 1, e.currentTarget)}>下移</button>
          <button type="button" className={styles.secondary} aria-label={'在' + name + '后插入步骤'}
            onClick={() => change({ steps: steps.toSpliced(i + 1, 0, stepFor()) })}>插入</button>
          <button type="button" className={styles.secondary} aria-label={'拆分' + name}
            onClick={() => change({ steps: steps.toSpliced(i + 1, 0, { ...stepFor(), sources: step.sources }) })}>
            拆分并沿用依据
          </button>
          <button className={styles.secondary} type="button" aria-label={'移除' + name}
            disabled={locked || !!dependents.length || !!saved?.relation?.retry}
            onClick={() => change({ steps: steps.toSpliced(i, 1) }, true)}>移除</button>
          {(step.state === 'done' || step.state === 'aborted') &&
            <button type="button" className={styles.secondary} aria-label={'重做' + name}
              disabled={!!changedAttempt}
              onClick={() => change({ steps: [...steps, { ...stepFor(), state: 'planned',
                action: step.action + '（重做）', relation: { deps: [], retry: step.id } }] }, true)}>重做</button>}
        </div>
        {!!dependents.length && <small>第 {dependents.join('、')} 步依赖本步，移除前请先解除依赖。</small>}
        {locked && <small>已有重做，原尝试保留。可在新步骤中填写本次实际经过。</small>}
        {changedAttempt && <small>原尝试已修改，请先保存修订，再重做本步。</small>}
        <fieldset className={styles.editor} disabled={locked}>
        <WorkflowRelations step={step} steps={steps} index={i} update={relation => edit(i, { relation })} />
        <div className={styles.line}>
          <label>行动
            <textarea className={styles.input} rows={2} required aria-label={name + '行动'}
              value={step.action} onChange={e => edit(i, { action: e.target.value })} />
          </label>
          <label>状态
            <select className={styles.input} required aria-label={name + '状态'} value={step.state}
              onChange={e => edit(i, { state: e.target.value as DraftStep['state'] })}>
              <option value="">请选择</option>
              {STEP_STATE_OPTIONS.map(option => <option value={option.value} key={option.value}>{option.label}</option>)}
            </select>
          </label>
        </div>
        {step.sources.map((source, index) =>
          <div key={source.recordId + '/' + source.version} className={styles.line}>
            <small>{caption(source)} · 固定第 {source.version} 版 · {formatOccurred(source.occurred)}</small>
            <button type="button" className={styles.secondary} aria-label={'解除' + name + '第 ' + (index + 1) + ' 条引用'}
              onClick={() => edit(i, { sources: step.sources.toSpliced(index, 1) }, true)}>解除引用</button>
          </div>)}
        {!step.sources.length && <small>尚未引用记录，可保留为文字步骤。</small>}
        {!!available.length && <select className={styles.input} aria-label={name + '添加依据'} value=""
          onChange={e => {
            const row = available.find(item => item.recordId === e.target.value)
            if (row) edit(i, { sources: [...step.sources, row] })
          }}>
          <option value="">添加记录作为依据</option>
          {available.map(row => <option key={row.recordId} value={row.recordId}>
            {caption(row)} · 第 {row.version} 版
          </option>)}
        </select>}
        <label>原因
          <textarea rows={2} aria-label={name + '原因'} className={styles.input} value={step.reason ?? ''}
            onChange={e => edit(i, { reason: e.target.value })} />
        </label>
        {reasonMissing && <small>原因未填写，导出时会标为待补。</small>}
        <details>
          <summary>输入、参数、输出、决定与下一步</summary>
          {OPTIONAL_STEP_FIELDS.filter(field => field !== 'reason').map(field => <label key={field}>{labels[field]}
            <textarea rows={2} aria-label={name + labels[field]} className={styles.input} value={step[field] ?? ''}
              onChange={e => edit(i, { [field]: e.target.value })} />
          </label>)}
        </details>
        </fieldset>
      </section>
    })}
    {lines('gaps', '缺项')}
    {lines('todos', '行动项')}
    {!!pending.length && <>
      <p>以下记录中的行动项、待执行或进行中的步骤也将列入待办。</p>
      <ul>{pending.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </>}
    {(!!pending.length || draft.todos.some(item => item.trim())) && <label className={styles.confirm}>
      <input type="checkbox" checked={draft.confirmed} onChange={e => change({ confirmed: e.target.checked })} />
      我已确认行动项
    </label>}
    {steps.some(step => !step.state) && <p role="status">请逐步确认尚未选择的状态。</p>}
  </>
}
