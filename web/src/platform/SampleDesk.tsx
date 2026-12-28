import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Equal } from '@sinclair/typebox/value'
import { isSampleCommand, type SampleEvent, type SamplePage, type SampleRef, type SampleState } from '../../../contracts/samples.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { SessionRequestError } from './request-error.ts'
import { relationCommand, type SampleRelation, type sampleClient } from './sample-client.ts'
import styles from './sample-desk.module.css'

type Props = {
  client: ReturnType<typeof sampleClient>
  active: boolean
  offline: boolean
  onLock: () => void
  onDirtyChange: (dirty: boolean) => void
  renderTrace?: (sample: SampleState) => import('react').ReactNode
}
type Detail = { row: SampleState, event: SampleEvent }
type Draft = {
  base?: SampleState, label: string, state: string, reason: string, relation?: SampleRelation
  action?: 'transfer' | 'consume'
}
type Attempt = { draft: Draft, operationId: string, confirmed?: boolean }
type Task = { controller: AbortController, writing: boolean }

const actions = {
  create: '新建', change: '变更状态', transfer: '转移', consume: '消耗', restore: '恢复', split: '分装', combine: '合批',
}

function Version({ row, event, inspect, blocked }: Detail & { inspect: (ref: SampleRef) => void, blocked: boolean }) {
  const { command } = event
  const parents = command.action === 'split' ? [command.parent] : command.action === 'combine' ? command.parents : []
  return <>
    <strong><bdi>{row.label}</bdi> · 第 {row.version} 版{row.consumed && ' · 已消耗'}</strong>
    <dl>
      <dt>样品标识</dt><dd>{row.sampleId}</dd>
      <dt>样品状态</dt><dd><bdi>{row.state}</bdi></dd>
      <dt>事件</dt><dd>{actions[command.action]} · {event.eventId}</dd>
      {'reason' in command && <><dt>原因</dt><dd><bdi>{command.reason}</bdi></dd></>}
    </dl>
    {parents.length > 0 && <div className={styles.relations}>
      <strong>父样品 · 事件发生时</strong>
      {parents.map(ref => <button key={ref.sampleId} type="button" disabled={blocked} onClick={() => inspect(ref)}>
        查看父样品 {ref.sampleId} · 第 {ref.version} 版
      </button>)}
      <strong>本次产出</strong>
      {event.outputs.map(result => <p key={result.sampleId}>
        <bdi>{result.label}</bdi> · <bdi>{result.state}</bdi> · 第 {result.version} 版<br />{result.sampleId}
      </p>)}
    </div>}
  </>
}

export function SampleDesk(props: Props) {
  const { client } = props
  const { signal } = client
  const expired = useSyncExternalStore(notify => {
    signal.addEventListener('abort', notify)
    return () => signal.removeEventListener('abort', notify)
  }, () => signal.aborted)
  const [binding, setBinding] = useState({ client, epoch: 0 })
  if (binding.client !== client) {
    setBinding({ client, epoch: binding.epoch + 1 })
    return null
  }
  if (expired) return null
  return <Desk key={binding.epoch} {...props} />
}

function Desk({ client, active, offline, onDirtyChange, onLock, renderTrace }: Props) {
  const [page, setPage] = useState<SamplePage>()
  const [current, setCurrent] = useState<Detail>()
  const [history, setHistory] = useState<Detail>()
  const [timeline, setTimeline] = useState<Detail[]>([])
  const [related, setRelated] = useState<Detail>()
  const [version, setVersion] = useState('1')
  const [draft, setDraft] = useState<Draft>()
  const [review, setReview] = useState<{ draft: Draft, confirmed: boolean }>()
  const [discard, setDiscard] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [newPartner, setNewPartner] = useState<SampleState>()
  const [pending, setPending] = useState<Attempt>()
  const [receipt, setReceipt] = useState<SampleEvent>()
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [locked, setLocked] = useState(false)
  const task = useRef<Task | null>(null)
  const online = useRef(active && !offline)
  const dirty = !!draft && !locked
  useLayoutEffect(() => {
    onDirtyChange(dirty)
    return () => onDirtyChange(false)
  }, [dirty, onDirtyChange])
  useLayoutEffect(() => () => { task.current?.controller.abort(); task.current = null }, [])
  useLayoutEffect(() => {
    online.current = active && !offline
    if (!online.current) {
      setDiscard(false)
      setReview(undefined)
      // A dispatched write can still finish. Never turn a tab switch into a new operation.
      if (task.current && !task.current.writing) {
        task.current.controller.abort()
        task.current = null
        setBusy('')
      }
    } else if (!task.current && !pending) {
      if (receipt) void verify(receipt)
      else if (!page) void list()
    }
  }, [active, offline])

  async function run(label: string, work: (signal: AbortSignal) => Promise<void>, attempt?: Attempt) {
    if (!online.current || locked || client.signal.aborted || task.current || (pending && pending !== attempt)) return
    const request = { controller: new AbortController(), writing: !!attempt }
    task.current = request
    const signal = AbortSignal.any([client.signal, request.controller.signal])
    setBusy(label)
    setProblem('')
    setNotice('')
    try {
      await work(signal)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof Error && ['STALE_SESSION', 'SESSION_EXPIRED'].includes(error.message)) {
        setLocked(true)
        onLock()
      } else if (attempt && request.writing) {
        const refused = error instanceof SessionRequestError && error.written === false
        if (refused && attempt.draft.base && error.status === 409 && error.code === 'VERSION_CONFLICT') {
          // The server checks for an exact replay before testing the base version.
          setPending(undefined)
          setConflict(true)
        } else if (refused && !pending) {
          setProblem(error.kind === 'permission' ? '当前账号无权保存样品，输入已保留。请核对访问权限。'
            : '未能保存样品。输入已保留，请检查内容和访问权限。')
        } else setPending(attempt)
      } else if (attempt || receipt) {
        setProblem('已收到保存回执，尚未核对当前版本。请重新读取，无需重复保存。')
      } else if (error instanceof SessionRequestError && error.kind === 'permission') {
        setProblem('当前账号无权' + label + '，请核对访问权限后重试。')
      } else if (error instanceof SessionRequestError && error.status === 404) {
        setProblem('样品或事件不存在，或当前账号无权访问。请核对样品标识和版本。')
      } else setProblem(label + '失败，请检查连接和权限后重试。')
    } finally {
      if (task.current === request) {
        task.current = null
        setBusy('')
      }
    }
  }

  async function detail(sampleId: string, signal: AbortSignal, number?: number): Promise<Detail> {
    const row = await client.read(sampleId, number, signal)
    const event = await client.event(row, signal)
    signal.throwIfAborted()
    return { row, event }
  }

  function show(value: Detail) {
    setCurrent(value)
    setTimeline([])
    setRelated(undefined)
    setHistory(undefined)
    setVersion('1')
    setPage(old => old && { ...old, items: old.items.map(row => row.sampleId === value.row.sampleId ? value.row : row) })
  }

  function list(after?: string) {
    return run('读取样品列表', async signal => {
      const next = await client.list(after, signal)
      signal.throwIfAborted()
      setPage(old => after && old ? { items: [...old.items, ...next.items], next: next.next } : next)
      if (!after && !draft) {
        setHistory(undefined)
        setRelated(undefined)
        setCurrent(undefined)
      }
    })
  }

  function open(sampleId: string) {
    return run('读取当前版本', async signal => {
      const value = await detail(sampleId, signal)
      signal.throwIfAborted()
      if (conflict && draft?.base) {
        const partner = draft.relation?.kind === 'combine' && draft.relation.partner
        const fresh = partner ? await client.read(partner.sampleId, undefined, signal) : undefined
        signal.throwIfAborted()
        if (value.row.version < draft.base.version || (partner && fresh && fresh.version < partner.version) ||
            (value.row.version === draft.base.version && (!partner || fresh?.version === partner.version))) {
          throw new Error('INVALID_RESPONSE')
        }
        if (fresh) {
          setNewPartner(fresh)
          setPage(old => old && { ...old, items: old.items.map(row => row.sampleId === fresh.sampleId ? fresh : row) })
        }
      }
      show(value)
    })
  }

  function readHistory(sampleId: string, number: number) {
    setHistory(undefined)
    setRelated(undefined)
    return run('读取历史版本', async signal => {
      const value = await detail(sampleId, signal, number)
      signal.throwIfAborted()
      setHistory(value)
    })
  }

  // Read only explicitly requested immutable versions. Reuse the same
  // validated state + event pair for inspection, including while offline.
  function loadTimeline(head: SampleState) {
    const before = timeline.at(-1)?.row.version ?? head.version
    return run('读取状态时间线', async signal => {
      const entries: Detail[] = []
      for (let n = before - 1; n > 0 && entries.length < 8; n--) {
        entries.push(await detail(head.sampleId, signal, n))
        signal.throwIfAborted()
      }
      setTimeline(rows => [...rows, ...entries])
    })
  }

  function inspect(ref: SampleRef) {
    setRelated(undefined)
    void run('读取父样品版本', async signal => {
      const exact = await detail(ref.sampleId, signal, ref.version)
      signal.throwIfAborted()
      if (exact.row.consumed) throw new Error('INVALID_RESPONSE')
      setRelated(exact)
    })
  }

  async function readBack(event: SampleEvent, signal: AbortSignal) {
    const saved = event.outputs[0]!
    const first = await client.list(undefined, signal)
    const latest = await detail(saved.sampleId, signal)
    const checkEvent = ['split', 'combine', 'transfer', 'consume'].includes(event.command.action)
    const previous = checkEvent && latest.row.version > saved.version
      ? await detail(saved.sampleId, signal, saved.version) : undefined
    const original = previous?.row ?? (latest.row.version === saved.version
      ? latest.row : await client.read(saved.sampleId, saved.version, signal))
    if (latest.row.version < saved.version || !Equal(original, saved) ||
        (checkEvent && !Equal((previous ?? latest).event, event))) throw new Error('INVALID_RESPONSE')
    for (const row of event.outputs.slice(1)) {
      if (!Equal(await client.read(row.sampleId, row.version, signal), row)) throw new Error('INVALID_RESPONSE')
    }
    signal.throwIfAborted()
    setPage(first)
    show(latest)
    if (previous) {
      setHistory(previous)
      setVersion(String(previous.row.version))
    }
    setReceipt(undefined)
    setNotice('已核对样品第 ' + saved.version + ' 版，当前为第 ' + latest.row.version + ' 版。')
  }

  function verify(saved: SampleEvent) {
    return run('核对已保存样品', signal => readBack(saved, signal))
  }

  function save(attempt: Attempt) {
    const { draft: { base, label, state, reason, relation, action }, operationId } = attempt
    if (action && (!base || attempt.confirmed !== true || base !== current?.row || conflict)) return
    return run('保存样品', async signal => {
      let event: SampleEvent
      if (!base) event = await client.create({ label, state }, operationId, signal)
      else if (relation) event = await client.derive(base, { label, state }, relation, operationId, signal)
      else if (action === 'transfer') event = await client.transfer(base, state, reason, operationId, signal)
      else if (action === 'consume') event = await client.consume(base, reason, attempt.confirmed === true, operationId, signal)
      else event = await client.change(base, { label, state }, reason, operationId, signal)
      signal.throwIfAborted()
      // The receipt settles the operation before any fallible readback. A
      // replay may return an older version than the current head.
      task.current!.writing = false
      setReceipt(event)
      setPending(undefined)
      setDraft(undefined)
      setHistory(undefined)
      setCurrent(undefined)
      setPage(undefined)
      if (online.current) {
        setBusy('核对已保存样品')
        await readBack(event, signal)
      }
    }, attempt)
  }

  function edit(next?: Draft) {
    setDraft(next)
    setReview(undefined)
    setNewPartner(undefined)
    setRelated(undefined)
    setConflict(false)
    setDiscard(false)
    setNotice('')
    setProblem('')
  }

  if (!active || locked) return null
  const head = current?.row
  const base = draft?.base
  const relation = draft?.relation
  const action = draft?.action
  const consuming = action === 'consume'
  const transferring = action === 'transfer'
  const split = relation?.kind === 'split'
  const combine = relation?.kind === 'combine'
  const unavailable = offline || !!busy
  const blocked = unavailable || !!draft || !!receipt
  const number = Number(version)
  // Validate the proposed shape only. The write uses the review tied to
  // this exact draft and base version, never this validation object.
  const valid = draft && isSampleCommand(base && relation
    ? relationCommand(base, draft, relation)
    : base && consuming
    ? { action: 'consume', base: { sampleId: base.sampleId, version: base.version }, reason: draft.reason, confirmed: true }
    : base
    ? { action: action ?? 'change', base: { sampleId: base.sampleId, version: base.version },
      value: { label: draft.label, state: draft.state }, reason: draft.reason }
    : { action: 'create', value: { label: draft.label, state: draft.state } })
  function trace(row: SampleState) {
    return renderTrace && <div key={row.sampleId + '/' + row.version}>{renderTrace(row)}</div>
  }
  const changed = !!relation || !base || consuming ||
    (transferring ? draft?.state.trim() !== base.state.trim() : draft?.state !== base.state)
  const canSave = !unavailable && !pending && !!valid && changed && !conflict
  const reviewing = !!review && review.draft === draft && canSave && base === head
  return <section className={styles.desk} aria-label="样品台账">
    <header className={styles.actions}>
      <h2>样品台账</h2>
      <button type="button" onClick={() => void list()} disabled={blocked}>刷新样品列表</button>
      <button type="button" className={styles.primary} disabled={!!draft || !!busy || !!receipt}
        onClick={() => { setCurrent(undefined); setHistory(undefined); edit({ label: '', state: '', reason: '' }) }}>
        新建样品
      </button>
    </header>
    {offline && <p role="status">离线时仅能查看已读内容和编辑草稿，联网后可重新读取和保存。</p>}
    {busy && <p role="status">{busy}中…</p>}
    {notice && <p role="status">{notice}</p>}
    {problem && <p role="alert">{problem}</p>}
    {receipt && !busy && <div className={styles.actions}>
      已收到{actions[receipt.command.action]}回执，事件 {receipt.eventId}。
      <button type="button" disabled={offline} onClick={() => void verify(receipt)}>重新核对已保存版本</button>
    </div>}
    <div className={styles.columns}>
      <section className={styles.card} aria-label="样品列表">
        <h3>样品列表</h3>
        <p>同名样品请按样品标识区分。</p>
        {page && !page.items.length && <p>暂无样品。</p>}
        <div className={styles.list}>
          {page?.items.map(row => <button key={row.sampleId} type="button" disabled={blocked}
            aria-label={'查看 ' + row.label + ' · ' + row.sampleId} aria-pressed={head?.sampleId === row.sampleId}
            onClick={() => void open(row.sampleId)}>
            <strong><bdi>{row.label}</bdi> · 第 {row.version} 版{row.consumed && ' · 已消耗'}</strong>
            <bdi>{row.state}</bdi>
            <small>{row.sampleId}</small>
          </button>)}
          {page?.next && <button type="button" disabled={blocked} onClick={() => void list(page.next!)}>加载更多样品</button>}
        </div>
      </section>
      <div className={styles.stack}>
        {current && head && <section className={styles.card} aria-label="当前样品">
          <h3>当前样品</h3>
          <Version {...current} inspect={inspect} blocked={blocked} />
          {trace(head)}
          {!draft && <div className={styles.actions}>
            <button type="button" disabled={blocked} onClick={() => void open(head.sampleId)}>重新读取当前版本</button>
            {!head.consumed && <button type="button" className={styles.primary} disabled={!!busy}
              onClick={() => edit({ base: head, label: head.label, state: head.state, reason: '' })}>变更样品状态</button>}
            {!head.consumed && <>
              {!history && !related && head.version < 2147483647 && <>
                <button type="button" disabled={blocked} onClick={() => edit({
                  action: 'transfer', base: head, label: head.label, state: '', reason: '',
                })}>转移样品</button>
                <button type="button" disabled={blocked} onClick={() => edit({
                  action: 'consume', base: head, label: head.label, state: head.state, reason: '',
                })}>登记消耗</button>
              </>}
              <button type="button" disabled={!!busy} onClick={() => edit({ base: head, label: '', state: '', reason: '',
                relation: { kind: 'split', second: { label: '', state: '' } } })}>分装两份</button>
              <button type="button" disabled={!!busy} onClick={() => edit({ base: head, label: '', state: '', reason: '',
                relation: { kind: 'combine', partner: undefined } })}>与另一份合批</button>
            </>}
          </div>}
        </section>}
        {draft && <section className={styles.card} aria-label="样品编辑">
          <h3>{split ? '分装两份' : combine ? '合批登记' : base
            ? (action ? actions[action] : '变更状态') + ' · 基于第 ' + base.version + ' 版' : '登记样品'}</h3>
          {transferring && <p>请填写转移后的位置或状态。样品标识和名称保持不变。</p>}
          {consuming && <p>仅在样品已用尽时登记。消耗后无法继续使用、转移、分装或合批，仍可查看历史版本。</p>}
          {base && relation && <>
            <p>{split ? '分装将新建两份独立样品' : '合批将新建一份独立样品'}，只关联所选版本，原样品保持原状，不会被消耗。</p>
            <p>所选父样品为 <bdi>{base.label}</bdi> · <bdi>{base.state}</bdi> · 第 {base.version} 版<br />{base.sampleId}</p>
          </>}
          {conflict && base && <div className={styles.stack}>
            <p role="alert">样品已有新版本，未覆盖原记录。已保留本次输入，请核对最新状态。</p>
            {newPartner && <p>另一份父样品最新为 <bdi>{newPartner.label}</bdi> · <bdi>{newPartner.state}</bdi>
              {' · 第 '}{newPartner.version} 版<br />{newPartner.sampleId}</p>}
            {head && (head.version > base.version || newPartner)
              ? head.consumed || newPartner?.consumed ? <p>所选样品已消耗，无法继续。请复制所需内容后放弃编辑。</p>
                : <button type="button" disabled={unavailable} onClick={() => edit({ ...draft, base: head,
                  label: relation ? draft.label : head.label,
                  ...(combine && newPartner ? { relation: { kind: 'combine', partner: newPartner } } : {}) })}>
                  {relation ? '保留输入，使用已核对的父样品版本' : '保留输入，改用第 ' + head.version + ' 版'}
                </button>
              : <button type="button" disabled={unavailable} onClick={() => void open(base.sampleId)}>读取最新版本</button>}
          </div>}
          <fieldset disabled={!!busy || !!pending} className={styles.stack}>
            {combine && <div className={styles.stack}>
              <label>另一份父样品<select disabled={conflict} value={relation.partner?.sampleId ?? ''}
                onChange={e => {
                  const partner = page?.items.find(item => item.sampleId === e.currentTarget.value)
                  setDraft({ ...draft, relation: { kind: 'combine', partner } })
                }}>
                <option value="">按名称、版本与标识选择</option>
                {page?.items.filter(item => item.sampleId !== base?.sampleId && !item.consumed).map(item =>
                  <option key={item.sampleId} value={item.sampleId}>
                    {item.label} · {item.state} · 第 {item.version} 版 · {item.sampleId}
                  </option>)}
              </select></label>
              {page?.next && <button type="button" disabled={unavailable || conflict}
                onClick={() => void list(page.next!)}>加载更多父样品</button>}
              {relation.partner && <p>已选另一份 <bdi>{relation.partner.label}</bdi> · <bdi>{relation.partner.state}</bdi>
                {' · 第 '}{relation.partner.version} 版<br />{relation.partner.sampleId}</p>}
            </div>}
            {(!base || relation) && <label>{split ? '第一份名称' : combine ? '合批样品名称' : '样品名称'}<input value={draft.label}
              onChange={event => setDraft({ ...draft, label: event.target.value })} /></label>}
            {!consuming && <label>{split ? '第一份状态' : combine ? '合批样品状态' : transferring ? '转移后的位置或状态' : '样品状态'}
              <input value={draft.state} onChange={event => setDraft({ ...draft, state: event.target.value })} /></label>}
            {split && <>
              <label>第二份名称<input value={relation.second.label} onChange={e => setDraft({ ...draft,
                relation: { kind: 'split', second: { ...relation.second, label: e.target.value } } })} /></label>
              <label>第二份状态<input value={relation.second.state} onChange={e => setDraft({ ...draft,
                relation: { kind: 'split', second: { ...relation.second, state: e.target.value } } })} /></label>
            </>}
            {base && !relation && <label>{action ? actions[action] : '变更'}原因<textarea rows={3} value={draft.reason}
              onChange={event => setDraft({ ...draft, reason: event.target.value })} /></label>}
          </fieldset>
          {pending ? <>
            <p role="alert">保存结果未确认，已锁定原始输入。请用同一操作重试核对，避免重复登记。</p>
            <button type="button" disabled={unavailable} onClick={() => void save(pending)}>原样重试保存</button>
          </> : <>
            {!valid && action && <p>{transferring && '请填写转移后的状态，最多 2048 字，不能含控制字符。'}
              请填写{actions[action]}原因，最多 4096 字。</p>}
            {!valid && !action && <p>名称和状态均必填，分别不超过 256 和 2048 字，不能含控制字符。
              {base && !relation && '请填写变更原因，最多 4096 字。'}{combine && !relation.partner && '请选择另一份父样品。'}</p>}
            {base && !changed && <p>请填写变更后的状态。</p>}
            <div className={styles.actions}>
              <button type="button" disabled={!!busy} onClick={() => setDiscard(true)}>放弃编辑</button>
              <button type="button" className={styles.primary} disabled={!canSave}
                onClick={() => action ? setReview({ draft, confirmed: false }) : void save({ draft, operationId: crypto.randomUUID() })}>
                {action ? '核对' + actions[action] : split ? '确认分装' : combine ? '确认合批' : base ? '保存变更' : '保存样品'}
              </button>
            </div>
          </>}
        </section>}
        {!draft && head && head.version > 1 && <section className={styles.card} aria-label="历史版本">
          <h3>历史版本</h3>
          <section className={styles.relations} aria-label="状态时间线">
            <strong>状态时间线 · 按版本从新到旧</strong>
            <p>当前第 {head.version} 版 · <bdi>{head.state}</bdi>{head.consumed && ' · 已消耗'}</p>
            {timeline.map(item => <button type="button" key={item.row.eventId}
              aria-pressed={history?.row.version === item.row.version} disabled={!!busy}
              onClick={() => {
                setVersion(String(item.row.version))
                setRelated(undefined)
                setHistory(item)
              }}>
              第 {item.row.version} 版 · {actions[item.event.command.action]} · <bdi>{item.row.label}</bdi> · <bdi>{item.row.state}</bdi>
              {item.row.consumed && ' · 已消耗'}
              {'reason' in item.event.command && <small> · <bdi>{item.event.command.reason}</bdi></small>}
            </button>)}
            {timeline.at(-1)?.row.version !== 1 && <button type="button" disabled={blocked}
              onClick={() => void loadTimeline(head)}>{timeline.length ? '加载更早状态' : '加载状态时间线'}</button>}
          </section>
          <div className={styles.actions}>
            <label>版本号<input type="number" min={1} max={head.version - 1} value={version}
              onChange={event => { setHistory(undefined); setRelated(undefined); setVersion(event.target.value) }} disabled={!!busy} /></label>
            <button type="button" disabled={blocked || !Number.isSafeInteger(number) || number < 1 || number >= head.version}
              onClick={() => void readHistory(head.sampleId, number)}>读取历史版本</button>
          </div>
          {history && <Version {...history} inspect={inspect} blocked={blocked} />}
          {history && trace(history.row)}
          {history && <button type="button" disabled={!!busy} onClick={() => {
            setHistory(undefined)
            setRelated(undefined)
            setVersion('1')
          }}>收起历史状态</button>}
        </section>}
        {related && <section className={styles.card} aria-label="父样品历史状态">
          <h3>父样品历史状态</h3>
          <p>按事件中固定的版本读取。这里显示的是当时状态。</p>
          <Version {...related} inspect={inspect} blocked={blocked} />
          {trace(related.row)}
          <button type="button" onClick={() => setRelated(undefined)}>收起父样品</button>
        </section>}
      </div>
    </div>
    {action && base && draft && <Dialog open={reviewing}
      title={'核对样品' + actions[action]} onClose={() => setReview(undefined)}
      footer={<>
        <button type="button" onClick={() => setReview(undefined)}>取消{actions[action]}</button>
        <button type="button" className={styles.primary}
          disabled={!reviewing || (consuming && !review.confirmed)}
          onClick={() => {
            if (!reviewing || (consuming && !review.confirmed)) return
            setReview(undefined)
            void save({ draft, operationId: crypto.randomUUID(), confirmed: transferring || review.confirmed })
          }}>确认{actions[action]}</button>
      </>}>
      <div className={styles.stack}>
        <strong><bdi>{base.label}</bdi> · 第 {base.version} 版</strong>
        <dl>
          <dt>样品标识</dt><dd>{base.sampleId}</dd>
          <dt>当前状态</dt><dd><bdi>{base.state}</bdi></dd>
          {transferring && <><dt>转移后</dt><dd><bdi>{draft.state}</bdi></dd></>}
          <dt>{actions[action]}原因</dt><dd><bdi>{draft.reason}</bdi></dd>
        </dl>
        {consuming && reviewing && <label className={styles.consent}>
          <input type="checkbox" checked={review.confirmed}
            onChange={e => setReview({ draft, confirmed: e.currentTarget.checked })} />
          我确认这份样品已用尽，登记后不再可用
        </label>}
      </div>
    </Dialog>}
    <Dialog open={discard} title="放弃样品编辑？" onClose={() => setDiscard(false)}
      footer={<>
        <button type="button" onClick={() => setDiscard(false)}>继续编辑</button>
        <button type="button" onClick={() => edit()}>确认放弃</button>
      </>}>本次输入将被清除，已保存的样品和版本不受影响。</Dialog>
  </section>
}
