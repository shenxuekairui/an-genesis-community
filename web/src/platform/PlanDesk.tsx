import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { ExecutePlansReceipt } from '../../../contracts/execute-plans.ts'
import type { TemplatePage } from '../../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import type { starterClient } from './starter-client.ts'
import type { PlanAttempt, PlanClient, PlanView } from './plan-client.ts'
import { draftBindings, type Answers, type Selection } from './plan-fields.ts'
import { ExperimentReview, HistoricalFields, NewFields, recordName } from './PlanFields.tsx'
import { canExecute, ExecutionResult, PlanExecution } from './PlanExecution.tsx'
import { FieldMergeUndo, type UndoCheck } from './FieldMergeUndo.tsx'
import { RecordFieldEditor, type FieldDraft } from './RecordFieldEditor.tsx'
import styles from './plan-desk.module.css'

type Props = {
  client: PlanClient, templates: ReturnType<typeof starterClient>, active: boolean, offline: boolean,
  onLock: () => void, onDirtyChange: (dirty: boolean) => void,
}
type Records = Awaited<ReturnType<PlanClient['list']>>
type Opened = { history: RecordDetail[], saved: PlanView }

function codeOf(reason: unknown) {
  if (reason && typeof reason === 'object' && 'code' in reason) return reason.code
  return reason instanceof Error ? reason.message : ''
}

// Clear the editor synchronously when either account-bound port changes.
export function PlanDesk(props: Props) {
  const { client, templates } = props
  const [binding, setBinding] = useState({ client, templates, epoch: 0 })
  if (binding.client !== client || binding.templates !== templates) {
    setBinding({ client, templates, epoch: binding.epoch + 1 })
    return null
  }
  return <Desk key={binding.epoch} {...props} />
}

function Desk({ client, templates, active, offline, onLock, onDirtyChange }: Props) {
  const [locked, setLocked] = useState(client.lifetime.aborted)
  const [installed, setInstalled] = useState<TemplatePage>()
  const [records, setRecords] = useState<Records>()
  const [editor, setEditor] = useState<TemplateVersion>()
  const [mode, setMode] = useState<'plan' | 'experiment' | 'review'>('plan')
  const [confirmed, setConfirmed] = useState(false)
  const experiment = mode !== 'plan'
  const reviewing = mode === 'review'
  const [title, setTitle] = useState('')
  const [answers, setAnswers] = useState<Answers>(new Map())
  const [editingFields, setEditingFields] = useState(false)
  const [lastMerge, setLastMerge] = useState<{ merged: PlanView, previous: PlanView }>()
  const [adopted, setAdopted] = useState<{ origin: Opened, draft: FieldDraft, revisionId: string }>()
  const [recovered, setRecovered] = useState<FieldDraft>()
  const [undoCheck, setUndoCheck] = useState<UndoCheck>()
  const [opened, setOpened] = useState<Opened>()
  const [choices, setChoices] = useState<Selection>(new Map())
  const [busy, setBusy] = useState('')
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState<PlanAttempt>()
  const [selected, setSelected] = useState<readonly RecordDetail[]>([])
  const [frozen, lockSelection] = useState(false)
  const [executed, setExecuted] = useState<{ receipt: ExecutePlansReceipt, selected: readonly RecordDetail[] }>()
  const [refreshVersion, setRefreshVersion] = useState(0)
  const current = useRef<AbortController | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const enabled = active && !offline && !locked && !client.lifetime.aborted
  const disabled = !enabled || !!busy || !!retry
  // A later body edit can be compensated, but the field snapshot must still match the merge.
  const merge = lastMerge && opened && !opened.saved.record.mergedInto &&
    opened.saved.record.recordId === lastMerge.merged.record.recordId &&
    opened.saved.record.version === opened.history.length &&
    opened.history[lastMerge.merged.record.version - 1]?.revisionId === lastMerge.merged.record.revisionId &&
    Equal(opened.saved.detail.bindings, lastMerge.merged.detail.bindings) &&
    Equal(opened.saved.detail.definitions, lastMerge.merged.detail.definitions) ? lastMerge : undefined
  const edited = editingFields || !!undoCheck || !!(answers.size || title || choices.size)
  const dirty = !locked && !client.lifetime.aborted && (edited || !!retry || !!selected.length)
  const cannotSelect = disabled || edited || frozen
  const blocked = disabled || dirty

  useLayoutEffect(() => {
    onDirtyChange(dirty)
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      onDirtyChange(false)
    }
  }, [dirty, onDirtyChange])

  useLayoutEffect(() => {
    const close = () => setLocked(true)
    client.lifetime.addEventListener('abort', close, { once: true })
    return () => client.lifetime.removeEventListener('abort', close)
  }, [client])

  function clear() {
    setUndoCheck(undefined)
    setEditingFields(false)
    setRecovered(undefined)
    setExecuted(undefined)
    setMode('plan')
    setConfirmed(false)
    setTitle('')
    setAnswers(new Map())
    setChoices(new Map())
    setEditor(undefined)
    setOpened(undefined)
    setProblem('')
    setNotice('')
  }

  function togglePlan(row: RecordDetail) {
    if (cannotSelect || current.current || !canExecute(row)) return
    if (!selected.length) clear()
    if (selected.includes(row)) setSelected(selected.filter(item => item !== row))
    else if (selected.length < 20 && !selected.some(item => item.recordId === row.recordId)) {
      setSelected([...selected, row])
    }
  }

  function releaseSelection() {
    setSelected([])
    lockSelection(false)
  }

  function completed(receipt: ExecutePlansReceipt) {
    setExecuted({ receipt, selected })
    releaseSelection()
    setRecords(undefined)
    setRefreshVersion(version => version + 1)
  }

  function rejected(stale: boolean) {
    releaseSelection()
    if (stale) setRecords(undefined)
    setProblem(stale ? '所选计划版本已变化，本次未转执行。请刷新列表后重新选择。' :
      '本次未转执行。请核对计划状态和权限，刷新列表后重新选择。')
  }

  async function refresh(signal: AbortSignal) {
    const [library, history] = await Promise.allSettled([templates.list(undefined, signal), client.list(undefined, signal)])
    signal.throwIfAborted()
    for (const result of [library, history]) {
      if (result.status === 'rejected' && ['SESSION_EXPIRED', 'STALE_SESSION'].includes(String(codeOf(result.reason)))) {
        throw result.reason
      }
    }
    setInstalled(library.status === 'fulfilled' ? library.value : undefined)
    setRecords(history.status === 'fulfilled' ? history.value : undefined)
    if (history.status === 'rejected' || library.status === 'rejected') {
      setProblem('部分列表读取失败，请刷新列表。')
    }
  }

  async function run(label: string, work: (signal: AbortSignal) => Promise<void>, attempt?: PlanAttempt) {
    if (!enabled || current.current || (retry && retry !== attempt)) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, client.lifetime])
    current.current = controller
    setProblem('')
    // Returning to the desk can restart a list read after a verified field write.
    if (work !== refresh) setNotice('')
    setBusy(label)
    if (attempt) setRetry(attempt)
    try {
      await work(signal)
    } catch (reason) {
      if (signal.aborted) return
      const code = codeOf(reason)
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
        setLocked(true)
        onLock()
      } else if (!attempt) {
        setProblem(code === 'STALE_PREVIEW' ? '版本或引用已变化，不能直接撤销。请刷新列表并核对历史。' :
          code === 'NOT_FOUND' ? '所选记录或模板已不可用，请刷新列表。' : '读取失败，请重新选择或刷新列表。')
      } else if (attempt.confirmed) {
        setProblem('已收到创建回执，暂未核实保存内容。请重新读取，无需重复创建。')
      } else if (retry) {
        // Refusal of a replay says nothing about the earlier request whose
        // receipt was lost. Keep the original key and immutable body.
        setProblem('仍未核实首次创建结果，请保留当前页面，稍后用原请求重试。')
      } else if (code === 'STALE_PREVIEW' || code === 'VERSION_CONFLICT' ||
          (reason && typeof reason === 'object' && 'written' in reason && reason.written === false)) {
        setRetry(undefined)
        setProblem('请求被拒绝，请核对输入和版本。可取消编辑后刷新列表。')
      } else {
        setProblem(attempt.experiment ? '尚未收到有效回执，实验可能已登记。请用原请求重试，避免重复计数。'
          : '尚未收到有效回执，计划可能已保存。请用原请求重试，避免重复创建。')
      }
    } finally {
      if (current.current === controller) {
        current.current = null
        setBusy('')
      }
    }
  }

  function resetAndRefresh() {
    if (!enabled || current.current || selected.length || (retry && !retry.confirmed)) return
    setRetry(undefined)
    clear()
    // Start the read after the next render so run sees the cleared retry.
    setRefreshVersion(version => version + 1)
  }

  useLayoutEffect(() => {
    setBusy('')
    if (enabled && !dirty) void run(refreshVersion ? '正在刷新列表…' : '正在读取列表…', refresh)
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [enabled, refreshVersion])

  function chooseTemplate(row: TemplatePage['items'][number]) {
    clear()
    void run('正在读取模板…', async signal => {
      const original = await client.template(row.templateId, row.version, signal)
      signal.throwIfAborted()
      if (original.content.title !== row.title) throw new Error('INVALID_RESPONSE')
      setEditor(original)
      heading.current?.focus()
    })
  }

  function chooseRecord(row: RecordDetail, prior?: RecordDetail[]) {
    if (!prior) clear()
    void run('正在读取历史版本…', async signal => {
      const history = prior ?? await client.history(row, signal)
      const saved = await client.view(row, signal)
      signal.throwIfAborted()
      setOpened({ history, saved })
      if (!prior) heading.current?.focus()
    })
  }

  function showFields(result: Opened, message: string, previous?: PlanView) {
    if (previous) setLastMerge({ merged: result.saved, previous })
    else if (lastMerge?.merged.record.recordId === result.saved.record.recordId &&
        !Equal(lastMerge.merged.detail.bindings, result.saved.detail.bindings)) setLastMerge(undefined)
    setRecovered(undefined)
    setOpened(result)
    setEditingFields(false)
    setUndoCheck(undefined)
    heading.current?.focus()
    setRecords(undefined)
    setNotice(message + '，第 ' + result.saved.record.version + ' 版。')
    void run('正在刷新列表…', refresh)
  }

  function submit() {
    if (current.current || !enabled) return
    let attempt: PlanAttempt
    try {
      if (retry) attempt = retry
      else if (editor && experiment) {
        if (!reviewing || !confirmed) return
        attempt = client.registerExperiment(editor, title, answers, confirmed)
      } else attempt = editor ? client.create(editor, title, answers) : client.copy(opened!.saved, choices)
    } catch {
      setProblem(experiment ? '无法登记实验，请检查输入或刷新列表。' : '无法准备新计划，请检查输入或刷新列表。')
      return
    }
    const action = attempt.experiment ? '正在核对实验登记…'
      : attempt.confirmed ? '正在核对已保存计划…' : '正在创建并核对计划…'
    void run(action, async signal => {
      const result = await attempt.save(signal)
      signal.throwIfAborted()
      clear()
      setRetry(undefined)
      setOpened(result)
      setNotice(attempt.experiment ? '已完成实验登记并核对，新增 1 次运行。' : '新计划已保存并核对，未增加执行次数。')
      heading.current?.focus()
      await refresh(signal)
    }, attempt)
  }

  if (locked || client.lifetime.aborted) return <p role="alert">登录已失效，请重新登录。</p>
  return <section aria-label="实验计划" className={styles.desk} hidden={!active}>
    <div className={styles.line}>
      <div><h2>实验计划</h2><p>从模板起草计划、登记已完成实验，或从历史版本选取计划参数。</p></div>
      <button type="button" disabled={blocked} onClick={resetAndRefresh}>刷新列表</button>
    </div>
    {offline && <p>当前离线，已载入的内容可能已变化。联网后可继续操作。</p>}
    <p role="status">
      {notice && <span>{notice}</span>}
      {busy && <span>{busy}</span>}
    </p>
    {problem && <p role="alert">{problem}</p>}
    {retry && !busy && <button type="button" className={styles.primary} disabled={!enabled} onClick={submit}>
      {retry.confirmed ? retry.experiment ? '重新核对实验登记' : '重新核对已保存计划' : '用原请求重试'}
    </button>}
    {retry?.confirmed && !busy && <button type="button" disabled={!enabled} onClick={resetAndRefresh}>结束核对并刷新列表</button>}
    {edited && !retry && <p>有未保存的内容。保存或取消编辑后可切换记录。</p>}
    <div className={styles.panes}>
      <div>
        <section aria-label="可用模板" className={styles.card}>
          <h3>从模板新建</h3>
          {installed && !installed.items.length && <p>暂无可用模板，请先到「记录模板」安装。</p>}
          {installed?.items.map(row => <button type="button" key={row.templateId}
            disabled={blocked} aria-pressed={editor?.templateId === row.templateId} onClick={() => chooseTemplate(row)}>
            {row.title}<small>第 {row.version} 版 · 副本尾号 {row.templateId.slice(-8)}</small>
          </button>)}
          {installed?.next && <button type="button" disabled={blocked} onClick={() =>
            void run('正在加载模板…', async signal => {
              const next = await templates.list(installed.next!, signal)
              signal.throwIfAborted()
              setInstalled({ ...next, items: [...installed.items, ...next.items] })
            })}>更多模板</button>}
        </section>
        <section aria-label="历史记录" className={styles.card}>
          <h3>历史记录</h3>
          {records && <p>实验库执行次数 {records.distinctRunCount}</p>}
          {records && !records.items.length && <p>暂无历史记录。</p>}
          {records?.items.some(canExecute) && <p>点击记录可复制参数。勾选未执行计划可转执行，每次最多 20 项。</p>}
          {records?.items.map(row => <div key={row.recordId} className={styles.planItem}>
            <button type="button" id={'plan-' + row.recordId}
              aria-pressed={opened?.saved.record.recordId === row.recordId} disabled={blocked} onClick={() => chooseRecord(row)}>
              {recordName(row)}<small>第 {row.version} 版 · {new Date(row.modifiedAt).toLocaleString('zh-CN')}</small>
              {row.kind === 'plan' && row.runId && <small>已转执行 · {row.execution === 'running' ? '进行中' : '已结束'}</small>}
            </button>
            {canExecute(row) && <label className={styles.check}>
              <input type="checkbox" aria-label={'选择计划 ' + row.recordId} aria-describedby={'plan-' + row.recordId}
                checked={selected.includes(row)} disabled={cannotSelect || (selected.length >= 20 && !selected.includes(row))}
                onChange={() => togglePlan(row)} />转执行
            </label>}
          </div>)}
          {records?.nextCursor && <button type="button" disabled={cannotSelect} onClick={() =>
            void run('正在加载记录…', async signal => {
              const next = await client.list(records.nextCursor!, signal)
              signal.throwIfAborted()
              setRecords({ ...next, items: [...records.items, ...next.items] })
            })}>更多记录</button>}
        </section>
      </div>
      {selected.length ? <PlanExecution {...{ client, selected, disabled, lockSelection }}
        onCancel={releaseSelection} onRejected={rejected} onReceipt={completed}
        onExpired={() => { setLocked(true); onLock() }} /> :
        executed ? <ExecutionResult {...executed} /> :
      <section className={styles.card} aria-label="计划详情">
        <h3 ref={heading} tabIndex={-1}>{editor ? experiment ? '登记已完成实验' : '新建计划' : opened ? '历史版本' : '选择计划来源'}</h3>
        {!editor && !opened && <p>选取一份模板或历史记录。保存计划不会开始实验。</p>}
        <fieldset disabled={disabled}>
          {editor && <>
            <p>{editor.content.title} · 模板第 {editor.version} 版</p>
            {reviewing ? <>
              <ExperimentReview template={editor} title={title} answers={answers} />
              <label><input type="checkbox" checked={confirmed}
                onChange={e => setConfirmed(e.currentTarget.checked)} /> 我已核对，本次实验已完成且尚未登记</label>
            </> : <>
              <div className={styles.mode} role="group" aria-label="登记方式">
                <button type="button" disabled={edited} aria-pressed={!experiment}
                  onClick={() => setMode('plan')}>起草计划</button>
                <button type="button" disabled={edited} aria-pressed={experiment}
                  onClick={() => setMode('experiment')}>登记已完成实验</button>
              </div>
              {experiment && <p>用于补录一次已完成的实验。核对并确认后会新增 1 次运行。</p>}
              <label>{experiment ? '实验摘要' : '计划名称'}
                <input value={title} maxLength={256} placeholder={experiment ? '填写此次实验的简要说明' : '可选，仅用于这份新计划'}
                  onChange={e => setTitle(e.currentTarget.value)} />
              </label>
              <NewFields template={editor} answers={answers} change={setAnswers} experiment={experiment} />
              {experiment && !draftBindings(editor, answers, true) && <p role="alert">请核对数值、单位和结果表的填写格式。</p>}
            </>}
          </>}
          {opened && <>
            <label>记录版本<select disabled={blocked} value={opened.saved.record.version}
              onChange={e => chooseRecord(opened.history[Number(e.currentTarget.value) - 1]!, opened.history)}>
              {opened.history.map(row => <option key={row.revisionId} value={row.version}>
                第 {row.version} 版 · {new Date(row.modifiedAt).toLocaleString('zh-CN')} · 修订尾号 {row.revisionId.slice(-8)}
              </option>)}
            </select></label>
            {undoCheck && merge ? <FieldMergeUndo review={undoCheck} enabled={enabled}
              previous={merge.previous} merged={merge.merged} onDiscard={resetAndRefresh} onCancel={() => setUndoCheck(undefined)}
              onLock={() => { setLocked(true); onLock() }}
              onSaved={result => { setLastMerge(undefined); showFields(result, '字段合并已撤销并核对') }} /> :
              editingFields ? <RecordFieldEditor key={opened.saved.record.revisionId}
              client={client.fields} view={opened.saved} draft={recovered} enabled={enabled} onDiscard={resetAndRefresh}
              onLock={() => { setLocked(true); onLock() }} onCancel={() => { setEditingFields(false); setRecovered(undefined) }}
              onUseCurrent={(result, draft) => {
                setAdopted({ origin: opened, draft, revisionId: result.saved.record.revisionId })
                showFields(result, '已采用当前版本，未新增修订')
              }}
              onSaved={(result, previous) => showFields(result, '字段已保存并核对', previous)} /> : <>
              {adopted && adopted.revisionId === opened.saved.record.revisionId &&
                <button type="button" disabled={blocked} onClick={() => {
                  setOpened(adopted.origin)
                  setRecovered(adopted.draft)
                  setAdopted(undefined)
                  setEditingFields(true)
                  setNotice('已撤回选择，草稿已恢复。请重新对比最新字段。')
                  heading.current?.focus()
                }}>撤回选择并继续编辑草稿</button>}
              {merge &&
                <button type="button" disabled={blocked} onClick={() => void run('正在核对撤销影响…', async signal => {
                  const check = await client.fields.reviewUndo(merge.merged, merge.previous, signal)
                  signal.throwIfAborted()
                  setUndoCheck(check)
                  heading.current?.focus()
                })}>撤销本次字段合并</button>}
              {opened.saved.record.version === opened.history.length && !opened.saved.record.mergedInto ?
                <button type="button" disabled={blocked} onClick={() => {
                  setNotice('')
                  setProblem('')
                  setEditingFields(true)
                }}>编辑本条记录字段</button> : <p>此版本的字段只读。可在未合并记录的最新版本编辑。</p>}
              <HistoricalFields view={opened.saved} choices={choices} change={setChoices} />
            </>}
          </>}
          {(editor || opened) && !editingFields && !undoCheck && <div className={styles.actions}>
            {editor && experiment ? reviewing ? <>
              <button type="button" disabled={!confirmed} className={styles.primary}
                onClick={submit}>确认登记并新增 1 次运行</button>
              <button type="button" onClick={() => {
                setMode('experiment')
                setConfirmed(false)
                setProblem('')
              }}>返回修改</button>
            </> : <button type="button" className={styles.primary}
              disabled={(!title.trim() && !answers.size) || !draftBindings(editor, answers, true)}
              onClick={() => { setMode('review'); heading.current?.focus() }}>核对实验登记</button>
              : <button type="button" className={styles.primary} disabled={editor ? !draftBindings(editor, answers) : !choices.size}
                onClick={submit}>{editor ? '创建计划' : '复制为新计划'}</button>}
            {!reviewing && <button type="button" onClick={clear}>取消编辑</button>}
          </div>}
        </fieldset>
      </section>}
    </div>
  </section>
}
