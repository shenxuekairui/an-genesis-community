import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { ReportPage, SavedReport } from '../../../contracts/report-history.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { initialReportView, ReportView } from '../views/report/index.ts'
import { ReportEvidence } from './ReportEvidence.tsx'
import { ReportProseDesk } from './ReportProseDesk.tsx'
import { SavedReportActions } from './SavedReportActions.tsx'
import type { ReportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './saved-reports.module.css'

type Props = {
  client: ReportHistoryClient, signal: AbortSignal, active: boolean, offline: boolean,
  onDirtyChange: (dirty: boolean) => void, onClose: () => void,
  initial?: SavedReport, initialDraft?: string,
}
type Summary = ReportPage['items'][number]
type Attempt = {
  command: ReturnType<ReportHistoryClient['prepareEdit' | 'prepareRestore']>
  body: string, restores: number | null
}
type Prompt = 'close' | 'list' | 'discard' | 'restore'
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
const previous = (head?: SavedReport) => head && head.version > 1 ? String(head.version - 1) : ''

function sameFacts(a: SavedReport, b: SavedReport) {
  return a.reportId === b.reportId && b.version === b.snapshot.version &&
    Equal({ ...a.snapshot, version: b.version }, b.snapshot)
}

export function SavedReports(props: Props) {
  // A seed belongs only to the session that just saved it. Never use an old
  // seed to initialize a replacement account, even during a host rerender.
  const { client, signal } = props
  const [owner, setOwner] = useState({ client, signal, key: 0 })
  if (owner.client !== client || owner.signal !== signal) {
    setOwner({ client, signal, key: owner.key + 1 })
    return null
  }
  return <History key={owner.key} {...props} seeded={owner.key === 0} />
}

function History({ client, signal, active, offline, onDirtyChange, onClose, initial, initialDraft, seeded }:
  Props & { seeded: boolean }) {
  const start = seeded ? initial : undefined
  const [head, setHead] = useState(start)
  const [draft, setDraft] = useState(start ? initialDraft ?? start.body : '')
  const [older, setOlder] = useState<SavedReport>()
  const [newer, setNewer] = useState<SavedReport>()
  const [conflict, setConflict] = useState(false)
  const [number, setNumber] = useState(previous(start))
  const [page, setPage] = useState<ReportPage>()
  const [cursors, setCursors] = useState<string[]>([])
  const [view, setView] = useState(initialReportView)
  const [source, setSource] = useState<string>()
  const [prompt, setPrompt] = useState<Prompt>()
  const [locked, setLocked] = useState(signal.aborted)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pending, setPending] = useState<Attempt>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const reader = useRef<AbortController | null>(null)
  const writer = useRef<AbortController | null>(null)
  const notify = useRef(onDirtyChange)
  notify.current = onDirtyChange
  const report = older ?? head
  const changed = !!head && draft !== head.body
  const dirty = !locked && !signal.aborted && (changed || saving || !!pending)
  const online = active && !offline && !locked && !signal.aborted
  const busy = loading || saving || !!pending
  const browsing = !head

  useLayoutEffect(() => {
    const lock = () => setLocked(true)
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      signal.removeEventListener('abort', lock)
      writer.current?.abort()
    }
  }, [signal])
  useLayoutEffect(() => {
    if (!dirty) return
    notify.current(true)
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => { window.removeEventListener('beforeunload', warn); notify.current(false) }
  }, [dirty])

  function expired(error: unknown) {
    if (!(error instanceof SessionRequestError) || (error.status !== 401 && error.code !== 'STALE_SESSION' &&
        error.code !== 'SESSION_EXPIRED')) return false
    setLocked(true)
    return true
  }

  async function read(work: (life: AbortSignal) => Promise<() => void>) {
    if (!online || reader.current || writer.current || pending) return
    const task = new AbortController()
    reader.current = task
    const life = AbortSignal.any([signal, task.signal])
    setLoading(true)
    setNotice('')
    setProblem('')
    try {
      const apply = await work(life)
      if (!life.aborted) apply()
    } catch (error) {
      if (!life.aborted && !expired(error)) setProblem('暂时无法读取这份内容。请检查权限或重新读取。')
    } finally {
      if (reader.current === task) { reader.current = null; setLoading(false) }
    }
  }

  // Leaving or going offline cancels reads only. A dispatched write still
  // owns its operation and must settle, even while this panel is hidden.
  useLayoutEffect(() => {
    setSource(undefined)
    setPrompt(undefined)
    setLoading(false)
    if (online && browsing) {
      setPage(undefined)
      void read(async life => {
        const next = await client.list(cursors.at(-1) ?? null, life)
        if (next.next !== null && cursors.includes(next.next)) throw new Error('INVALID_CURSOR')
        return () => setPage(next)
      })
    }
    return () => { reader.current?.abort(); reader.current = null }
  }, [online, browsing, cursors])

  function open(next?: SavedReport, text = next?.body ?? '') {
    if (next?.reportId !== head?.reportId) setView(initialReportView)
    setHead(next)
    setDraft(text)
    setOlder(undefined)
    setNewer(undefined)
    setConflict(false)
    setNumber(previous(next))
    setSource(undefined)
    setProblem('')
    setNotice('')
  }

  function choose(row: Summary) {
    void read(async life => {
      const next = await client.read(row.reportId, undefined, life)
      if (next.reportId !== row.reportId || next.version < row.version || next.snapshot.version !== next.version ||
          next.snapshot.asOf !== row.asOf || next.snapshot.title !== row.title) throw new Error('INVALID_REPORT')
      return () => open(next)
    })
  }

  function load(version?: number) {
    if (!head) return
    void read(async life => {
      const next = await client.read(head.reportId, version, life)
      if (!sameFacts(head, next) || (version === undefined ? next.version < head.version : version !== next.version)) {
        throw new Error('INVALID_REPORT')
      }
      return () => {
        if (version !== undefined) setOlder(next)
        else if (changed && next.version > head.version) {
          setOlder(undefined)
          setConflict(true)
          setNewer(next)
        } else open(next, changed ? draft : next.body)
      }
    })
  }

  async function submit(restore: boolean, retry?: Attempt) {
    if (!head || !online || reader.current || writer.current || (pending && pending !== retry)) return
    if (!retry && (conflict || (restore ? !older || changed : !!older || !changed))) return
    const task = new AbortController()
    writer.current = task
    const life = AbortSignal.any([signal, task.signal])
    setSaving(true)
    setProblem('')
    setNotice('')
    let attempt = retry
    try {
      const { reportId, version: baseVersion } = head
      attempt ??= restore && older ? {
        command: client.prepareRestore(reportId, { baseVersion, fromVersion: older.version }),
        body: older.body, restores: older.version,
      } : { command: client.prepareEdit(reportId, { baseVersion, body: draft }), body: draft, restores: null }
      const saved = await attempt.command.save(life)
      if (life.aborted) return
      if (!sameFacts(head, saved) || saved.version !== baseVersion + 1 ||
          saved.body !== attempt.body || saved.restores !== attempt.restores) throw new Error('INVALID_RECEIPT')
      setPending(undefined)
      open(saved)
      setNotice('已保存第 ' + saved.version + ' 版')
    } catch (error) {
      if (life.aborted || expired(error)) return
      // A later rejection cannot establish that an earlier request failed.
      // The prepared operation retries just the read once a receipt exists.
      if (attempt && (retry || attempt.command.confirmed ||
          !(error instanceof SessionRequestError && error.written === false))) {
        setPending(attempt)
        setProblem(attempt.command.confirmed ? '已收到保存回执，请重读已保存版本。' : '尚未确认保存结果，请重试原提交。')
      } else if (error instanceof SessionRequestError && error.code === 'VERSION_CONFLICT') {
        setConflict(true)
      } else {
        setProblem(restore ? '未能恢复，请检查权限后重试。' : '未能保存。请检查正文长度、引文编号和操作权限。')
      }
    } finally {
      if (!life.aborted) { writer.current = null; setSaving(false) }
    }
  }

  function finish(action: Prompt) {
    setPrompt(undefined)
    if (busy || signal.aborted) return
    if (action === 'restore') void submit(true)
    else if (action === 'close') onClose()
    else if (action === 'list') open()
    else if (head) open(newer ?? head)
  }

  if (!active) return null
  if (locked || signal.aborted) return <p role="alert">当前会话已失效，请重新登录。</p>
  const valid = head && /^[1-9]\d{0,9}$/.test(number) && Number(number) < head.version
  const restoring = prompt === 'restore'
  return <section aria-label="已保存的简报" className={styles.desk}>
    <div className={styles.panel}>
      <header className={styles.row}>
        <h2>已保存的简报</h2>
        {head && <button type="button" disabled={busy} onClick={() => changed ? setPrompt('list') : open()}>
          返回简报列表</button>}
        <button type="button" disabled={saving || !!pending} onClick={() => changed ? setPrompt('close') : onClose()}>
          关闭已保存简报</button>
      </header>
      {offline && <p role="status">当前离线，联网后可读取和保存版本。</p>}
      {browsing && <>
        <nav className={styles.row} aria-label="简报翻页">
          <button type="button" disabled={!online || loading} onClick={() => setCursors([])}>刷新列表</button>
          <button type="button" disabled={!online || loading || !cursors.length}
            onClick={() => setCursors(cursors.slice(0, -1))}>上一页</button>
          <span>第 {cursors.length + 1} 页</span>
          <button type="button" disabled={!online || loading || !page?.next}
            onClick={() => page?.next && setCursors([...cursors, page.next])}>下一页</button>
        </nav>
        {!!page?.items.length && <ul className={styles.list}>{page.items.map(row => <li key={row.reportId}>
          <button type="button" disabled={!online || loading} onClick={() => choose(row)}>
            <strong>{row.title} · 第 {row.version} 版</strong>
            <span>数据截止 {date.format(new Date(row.asOf))}</span>
            <small>编号 <bdi>{row.reportId}</bdi></small>
          </button>
        </li>)}</ul>}
        {page && !page.items.length && <p>本页暂无已保存的简报。</p>}
      </>}
      {head && report && <>
        <p>简报编号 <bdi>{report.reportId}</bdi>
          {report.restores !== null && ' · 恢复自第 ' + report.restores + ' 版'}</p>
        <div className={styles.row}>
          <button type="button" disabled={busy || !online} onClick={() => load()}>读取最新版</button>
          {head.version > 1 && <>
            <label>查看版本号 <input inputMode="numeric" value={number} disabled={busy}
              onChange={e => setNumber(e.target.value)} /></label>
            <button type="button" disabled={!valid || busy || !online} onClick={() => load(Number(number))}>查看此版</button>
          </>}
        </div>
        {older && <>
          <p>正在查看第 {older.version} 版，上次读取的最新版为第 {head.version} 版。</p>
          <div className={styles.row}>
            <button type="button" disabled={busy} onClick={() => setOlder(undefined)}>返回最新版</button>
            <button type="button" disabled={busy || changed || conflict || !online}
              onClick={() => setPrompt('restore')}>恢复此版</button>
          </div>
        </>}
        {changed && <p>正文草稿尚未保存，打印和下载只包含所查看的已保存版本。
          {older && '请返回最新版处理草稿后再恢复。'}</p>}
        {changed && !older && <button type="button" disabled={busy}
          onClick={() => setPrompt('discard')}>放弃正文修改</button>}
        {conflict && !newer && <p role="alert">简报已有更新，请读取最新版后再核对。</p>}
        {newer && !older && <section aria-label="对照新版正文">
          <h3>第 {newer.version} 版正文</h3>
          <p className={styles.prose} dir="auto">{newer.body || '本版没有附加正文。'}</p>
          <p>请先对照下方草稿。继续编辑会保留草稿，保存时将用它作为下一版完整正文。</p>
          <button type="button" disabled={busy} onClick={() => open(newer, changed ? draft : newer.body)}>
            在第 {newer.version} 版上继续编辑</button>
        </section>}
      </>}
      {loading && <p role="status">正在读取简报…</p>}
      {saving && <p role="status">正在核对保存结果…</p>}
      {notice && <p role="status">{notice}</p>}
      {problem && <p role="alert">{problem}</p>}
      {pending && <button type="button" disabled={!online || saving}
        onClick={() => void submit(pending.restores !== null, pending)}>
        {pending.command.confirmed ? '重读已保存版本' : '重试原提交'}
      </button>}
    </div>
    {report && <>
      <SavedReportActions report={report} signal={signal} busy={busy} client={client} offline={offline} />
      {client.prose && online && !busy && !older && !conflict && !newer && !changed && !!report.body.trim() &&
        <ReportProseDesk key={report.reportId + '/' + report.version} head={report} client={client.prose}
          signal={signal} readLatest={life => client.read(report.reportId, undefined, life)} expired={expired}
          onDraft={body => {
            if (signal.aborted || reader.current || writer.current) return
            setDraft(body)
            setProblem('')
            setNotice('整理建议已填入正文草稿。请核对后再保存简报版本。')
          }} />}
      <ReportView snapshot={report.snapshot} body={older ? older.body : draft}
        view={view} onViewChange={setView} busy={busy}
        {...(!older && { onBodyChange: (value: string) => { setDraft(value); setNotice(''); setProblem('') } })}
        {...(!older && changed && online && !conflict && { onSave: () => void submit(false) })}
        {...(online && { onOpenSource: (ref: { code: string }) => setSource(ref.code) })} />
      {source && online && <ReportEvidence client={client} report={report} code={source} signal={signal}
        onClose={() => setSource(undefined)} />}
    </>}
    <Dialog open={!!prompt} title={restoring ? '恢复简报正文' : '放弃未保存的正文？'}
      onClose={() => setPrompt(undefined)} footer={<div className={styles.row}>
        <button type="button" onClick={() => setPrompt(undefined)}>{restoring ? '取消恢复' : '保留草稿'}</button>
        <button type="button" disabled={busy || (restoring && !online)} onClick={() => prompt && finish(prompt)}>
          {restoring ? '确认恢复' : '确认放弃'}</button>
      </div>}>
      {restoring && head && older ? <>将第 {older.version} 版正文保存为第 {head.version + 1} 版，保留所有历史版本。</>
        : '未保存的正文将丢失，已保存的简报不受影响。'}
    </Dialog>
  </section>
}
