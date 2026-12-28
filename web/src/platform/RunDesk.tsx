import { useLayoutEffect, useRef, useState } from 'react'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleState } from '../../../contracts/samples.ts'
import type { PlanClient } from './plan-client.ts'
import type { RunClient } from './run-client.ts'
import type { sampleClient } from './sample-client.ts'
import { readRun, sampleBinding, submitRun, type RunAttempt, type RunCommand, type RunSnapshot } from './run-workspace.ts'
import { MeasurementPanel } from './MeasurementPanel.tsx'
import { AnalysisPanel } from './AnalysisPanel.tsx'
import { recordName } from './PlanFields.tsx'
import styles from './plan-desk.module.css'

type Props = {
  client: RunClient, plans: PlanClient, samples: ReturnType<typeof sampleClient>,
  active: boolean, offline: boolean, onLock: () => void, onDirtyChange: (dirty: boolean) => void,
}
type Page = Awaited<ReturnType<PlanClient['list']>>
const tabs = { use: '样品绑定', measure: '测量登记', analyse: '分析版本' }
type Tab = keyof typeof tabs
const success = { use: '已核对运行与样品快照。', measure: '已核对新增测量。', analyse: '已核对分析历史。' }
function eligible(row: RecordDetail) {
  return row.runId || row.kind === 'measurement' || row.kind === 'observation'
}

export function RunDesk(props: Props) {
  const { client, plans, samples } = props
  const [binding, setBinding] = useState({ client, plans, samples, key: 0 })
  if (client !== binding.client || plans !== binding.plans || samples !== binding.samples) {
    setBinding({ client, plans, samples, key: binding.key + 1 })
    return null
  }
  return <Desk key={binding.key} {...props} />
}

function Desk({ client, plans, samples, active, offline, onLock, onDirtyChange }: Props) {
  const [locked, setLocked] = useState(false)
  const [records, setRecords] = useState<Page>()
  const [selected, setSelected] = useState<RunSnapshot>()
  const [available, setAvailable] = useState<SampleState[]>([])
  const [after, setAfter] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('use')
  const [draft, setDraft] = useState(false)
  const [sample, setSample] = useState<SampleState>()
  const [role, setRole] = useState<'input' | 'output'>('input')
  const [attempt, setAttempt] = useState<RunAttempt>()
  const [ending, setEnding] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const current = useRef<AbortController | null>(null)
  const enabled = active && !offline && !locked && !client.signal.aborted
  const dirty = !locked && !client.signal.aborted && (!!attempt || !!sample || draft)
  const disabled = !enabled || busy || !!attempt
  const blocked = disabled || dirty

  useLayoutEffect(() => {
    const close = () => setLocked(true)
    client.signal.addEventListener('abort', close, { once: true })
    return () => client.signal.removeEventListener('abort', close)
  }, [client])
  useLayoutEffect(() => {
    onDirtyChange(dirty)
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      onDirtyChange(false)
    }
  }, [dirty, onDirtyChange])

  function clearEditor() {
    setSample(undefined)
    setRole('input')
    setAttempt(undefined)
    setEnding(false)
    setDraft(false)
    setRevision(value => value + 1)
  }

  async function request(work: (signal: AbortSignal) => Promise<void>, write?: RunAttempt) {
    if (!enabled || current.current || (attempt && attempt !== write)) return
    const controller = new AbortController()
    current.current = controller
    const signal = AbortSignal.any([client.signal, controller.signal])
    setBusy(true)
    setProblem('')
    setNotice('')
    if (write) {
      setAttempt(write)
      setEnding(false)
    }
    try {
      await work(signal)
    } catch (cause) {
      if (signal.aborted) return
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code
        : cause instanceof Error ? cause.message : ''
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
        setLocked(true)
        onLock()
      } else if (!write) {
        setProblem('读取失败或版本已变动，请刷新运行列表。')
      } else if (write.receipt) {
        setProblem('已收到保存回执，尚未核对全部内容。请重新读取，无需再次提交。')
      } else if (!attempt && (code === 'STALE_PREVIEW' || code === 'VERSION_CONFLICT' ||
          code === 'ATTACHMENT_MISSING' || (cause && typeof cause === 'object' && 'written' in cause && cause.written === false))) {
        setAttempt(undefined)
        setProblem('服务拒绝了本次保存。请核对原件、重复绑定及版本，保留所需内容后可放弃编辑并刷新。')
      } else {
        setProblem('保存结果尚不确定，请留在本页并用原请求重试。')
      }
    } finally {
      if (current.current === controller) {
        current.current = null
        setBusy(false)
      }
    }
  }

  function loadList() {
    setSelected(undefined)
    setRecords(undefined)
    void request(async signal => {
      const page = await plans.list(undefined, signal)
      signal.throwIfAborted()
      setRecords(page)
    })
  }

  useLayoutEffect(() => {
    setBusy(false)
    if (enabled && !dirty) loadList()
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [enabled])

  function choose(row: RecordDetail) {
    setSelected(undefined)
    setAvailable([])
    setAfter(null)
    clearEditor()
    void request(async signal => {
      const [snapshot, page] = await Promise.all([
        readRun(client, row, signal), row.runId ? samples.list(undefined, signal) : undefined,
      ])
      signal.throwIfAborted()
      setSelected(snapshot)
      setTab(row.runId ? 'use' : 'measure')
      setAvailable(page?.items ?? [])
      setAfter(page?.next ?? null)
    })
  }

  function submit(command: RunCommand) {
    if (!selected || command.kind !== tab) return
    const record = selected.record
    const write = attempt ?? { command: structuredClone(command), operationId: crypto.randomUUID() }
    void request(async signal => {
      const result = await submitRun(client, record, write, signal)
      signal.throwIfAborted()
      setSelected(result)
      clearEditor()
      setNotice(success[command.kind])
    }, write)
  }

  if (locked || client.signal.aborted) return <p role="alert">会话已失效，请重新登录。</p>
  return <section className={styles.desk} aria-label="运行与测量">
    <div className={styles.line}>
      <h2>运行与测量</h2>
      <button type="button" disabled={blocked} onClick={loadList}>刷新运行列表</button>
    </div>
    <p>在「实验计划」中登记已完成的实验，再来绑定样品、登记测量或追加分析。重测不会增加运行次数。</p>
    {offline && <p>当前离线，草稿只保留在本页。联网后再核对并保存。</p>}
    <p role="status">{busy ? '正在读取并核对…' : notice}</p>
    {problem && <p role="alert">{problem}</p>}
    {attempt && !busy && <div className={styles.mode}>
      <button type="button" disabled={!enabled} onClick={() => submit(attempt.command)}>
        {attempt.receipt ? '重新核对已保存内容' : '用原请求重试'}
      </button>
      {!attempt.receipt && <details>
        <summary>无法核对首次保存</summary>
        <p>首次请求可能已经生效。请先在另一会话核对对应记录，保留所需输入及操作标识。重复登记可能产生两条记录。</p>
        <p>操作标识 <code>{attempt.operationId}</code></p>
        <label><input type="checkbox" checked={ending} disabled={!enabled} onChange={e => setEnding(e.target.checked)} />
          我了解结果仍不确定，结束后将丢弃草稿且不能用原请求重试</label>
        <button type="button" disabled={!ending || !enabled} onClick={() => {
          clearEditor()
          setSelected(undefined)
          setProblem('')
          setNotice('已停止重试，首次保存结果仍不确定。请刷新并核对历史，避免重复登记。')
        }}>停止重试并放弃草稿</button>
      </details>}
      {attempt.receipt && <button type="button" disabled={!enabled} onClick={() => {
        clearEditor()
        setSelected(undefined)
        setProblem('')
        setNotice('已收到回执，尚未核对。请刷新列表后查看保存结果。')
      }}>结束核对并关闭详情</button>}
    </div>}
    <div className={styles.panes}>
      <section aria-label="运行列表" className={styles.card}>
        <h3>运行与独立记录</h3>
        {records && <p>实验库执行次数 {records.distinctRunCount}</p>}
        {records && !records.items.some(eligible) && <p>{records.nextCursor ? '本页没有可选记录，请加载更多。' : '暂无可选记录。'}</p>}
        {records?.items.filter(eligible).map(row => <button key={row.recordId} type="button" disabled={blocked}
          aria-pressed={selected?.record.recordId === row.recordId} onClick={() => choose(row)}>
          {recordName(row)}<small>{row.runId ? '运行' : '独立记录'} · 第 {row.version} 版</small>
        </button>)}
        {records?.nextCursor && <button type="button" disabled={blocked} onClick={() =>
          void request(async signal => {
            const page = await plans.list(records.nextCursor!, signal)
            signal.throwIfAborted()
            setRecords({ ...page, items: [...records.items, ...page.items] })
          })}>加载更多记录</button>}
      </section>
      <section aria-label="运行详情" className={styles.card}>
        {!selected ? <p>选择一条运行、测量或观察记录，查看其样品及结果。</p> : <>
          <h3>{recordName(selected.record)}</h3>
          <small>记录 {selected.record.recordId} · 第 {selected.record.version} 版</small>
          {selected.record.runId && <small>运行 {selected.record.runId}</small>}
          <div className={styles.mode}>
            {(Object.keys(tabs) as Tab[]).filter(key => key !== 'use' || selected.record.runId).map(key =>
              <button key={key} type="button" aria-pressed={tab === key} disabled={blocked} onClick={() => {
                setTab(key); setProblem(''); setNotice('')
              }}>{tabs[key]}</button>)}
          </div>
          {tab === 'use' && <section aria-label="运行样品">
            <h3>使用时的样品快照</h3>
            {!selected.uses.length && <p>本次运行未绑定样品。</p>}
            {selected.uses.map(({ use, state }) => <article key={use.eventId}>
              <p>{use.role === 'input' ? '输入' : '产出'} · {state.label} · 第 {state.version} 版 · {state.state}</p>
              <small>样品 {state.sampleId} · 记录第 {use.run.version} 版 · 绑定 {use.eventId}</small>
            </article>)}
            <fieldset disabled={disabled}>
              <legend>绑定当前版本，保留当时状态</legend>
              <label>选择样品<select value={sample?.sampleId ?? ''} onChange={e =>
                setSample(available.find(row => row.sampleId === e.target.value))}>
                <option value="">请选择未消耗的样品</option>
                {available.filter(row => !row.consumed).map(row =>
                  <option key={row.sampleId} value={row.sampleId}>{row.label} · 第 {row.version} 版 · {row.state} · {row.sampleId}</option>)}
              </select></label>
              {after && <button type="button" onClick={() => void request(async signal => {
                const page = await samples.list(after, signal)
                signal.throwIfAborted()
                setAvailable([...available, ...page.items])
                setAfter(page.next)
              })}>加载更多样品</button>}
              <label>使用方式<select value={role} onChange={e => setRole(e.target.value === 'output' ? 'output' : 'input')}>
                <option value="input">输入</option><option value="output">产出</option>
              </select></label>
              {sample && <p>将固定 {sample.label} 的第 {sample.version} 版，状态为「{sample.state}」。保存后不能改写。</p>}
              <div className={styles.mode}>
                <button type="button" className={styles.primary} disabled={!sample} onClick={() => sample &&
                  submit({ kind: 'use', body: sampleBinding(selected.record, sample, role) })}>确认绑定样品</button>
                {sample && <button type="button" onClick={() => { clearEditor(); setProblem('') }}>放弃绑定</button>}
              </div>
            </fieldset>
          </section>}
          {tab === 'measure' && <MeasurementPanel key={revision} record={selected.record}
            uses={selected.uses} measurements={selected.measurements} disabled={disabled}
            onDirty={setDraft} onSave={body => submit({ kind: 'measure', body })} />}
          {tab === 'analyse' && <AnalysisPanel key={revision} record={selected.record}
            histories={selected.histories} measurements={selected.measurements} disabled={disabled}
            onDirty={setDraft} onSave={body => submit({ kind: 'analyse', body })} />}
        </>}
      </section>
    </div>
  </section>
}
