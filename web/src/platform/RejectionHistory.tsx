import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import { selectionKey } from '../../../contracts/model-preview.ts'
import {
  isRejectionReceipt, validRejectionReason, type RejectionHistory as Page, type RejectionReceipt,
} from '../../../contracts/review-rejections.ts'
import { describeSource } from '../views/review/review.ts'
import type { RejectionPort } from './rejection-requests.ts'
import { SessionRequestError } from './request-error.ts'
import desk from './model-desk.module.css'
import styles from './rejection-history.module.css'

type Props = {
  models: Pick<RejectionPort, 'rejectionHistory' | 'undoRejection'>
  signal: AbortSignal
  available: boolean
  liveJobs: readonly string[]
  onRead?: (rows: readonly RejectionReceipt[]) => void
}
type Draft = { id: string, reason: string, operation?: string }

function Stamp({ value }: { value: string }) {
  return <time dateTime={value} title={value}>{new Date(value).toLocaleString('zh-CN', { hour12: false })}</time>
}

function Basis({ row }: { row: RejectionReceipt }) {
  const { targetRef, sourceRefs } = row.basis
  return <>
    <div className={styles.basis}>
      <strong>拒绝依据</strong>
      {sourceRefs.map(ref => {
        const loc = ref.locator
        return <div key={selectionKey(ref)}>
          <span>{describeSource(ref)}</span>
          {loc.kind === 'region' && <small>页面比例 · 左 {loc.x}，上 {loc.y}，宽 {loc.w}，高 {loc.h}</small>}
          <small>来源 {ref.sourceId}</small>
        </div>
      })}
      {targetRef ? <div>目标记录 · 第 {targetRef.version} 版<small>{targetRef.recordId}</small></div> :
        <span>建议未指定目标记录</span>}
    </div>
    <details>
      <summary>{row.origin ? '任务和回执编号' : '从备份恢复 · 查看回执编号'}</summary>
      <small>回执 {row.rejectionId}</small>
      {row.origin && <>
        <small>任务 {row.origin.jobId}</small>
        <small>建议 {row.origin.suggestionId}</small>
      </>}
    </details>
  </>
}

// Drop all displayed material and operation keys with the session, even if
// the account is reopened before the previous transport finishes.
export function RejectionHistory(props: Props) {
  const { signal, models } = props
  const [owner, setOwner] = useState({ signal, models, key: 0 })
  if (owner.signal !== signal || owner.models !== models) {
    setOwner({ signal, models, key: owner.key + 1 })
    return null
  }
  return <History key={owner.key} {...props} />
}

function History({ signal, models, available, liveJobs, onRead }: Props) {
  const [locked, setLocked] = useState(signal.aborted)
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>()
  const [problem, setProblem] = useState('')
  const [draft, setDraft] = useState<Draft>()
  const [stopping, setStopping] = useState(false)
  const [busy, setBusy] = useState<'read' | 'undo'>()
  const current = useRef<AbortController | null>(null)
  const inCard = (row: RejectionReceipt) => !!row.origin && liveJobs.includes(row.origin.jobId)
  const editing = page?.items.find(row => row.rejectionId === draft?.id)
  const moved = !!editing && inCard(editing)

  useLayoutEffect(() => {
    const lock = () => setLocked(true)
    signal.addEventListener('abort', lock, { once: true })
    if (!available) { setOpen(false); setBusy(undefined); setStopping(false) }
    return () => {
      signal.removeEventListener('abort', lock)
      current.current?.abort()
      current.current = null
    }
  }, [signal, available])

  useLayoutEffect(() => {
    if (moved && !draft?.operation) setDraft(undefined)
  }, [moved, draft])

  function close() {
    setStopping(false)
    current.current?.abort()
    current.current = null
    setBusy(undefined)
    setOpen(false)
  }

  function clear(message: string) {
    setPage(undefined); setDraft(undefined); setStopping(false); setProblem(message)
  }

  async function read(before?: string) {
    if (!available || signal.aborted || current.current || draft) return
    current.current = new AbortController()
    const life = AbortSignal.any([signal, current.current.signal])
    setBusy('read'); setProblem('')
    if (!before) setPage(undefined)
    try {
      const data = await models.rejectionHistory(before ? { before } : {}, life)
      if (life.aborted) return
      const items = before && page ? [...page.items, ...data.items] : data.items
      if (new Set(items.map(row => row.rejectionId)).size !== items.length) throw new Error('INVALID_RESPONSE')
      setPage({ items, next: data.next })
      onRead?.(data.items)
    } catch (error) {
      if (life.aborted) return
      if (inaccessible(error)) clear('部分记录已无法查看，请重新读取拒绝历史。')
      else setProblem(before ? '未能读取更早的记录，可再次加载。' : '未能读取拒绝历史，请稍后重试。')
    } finally {
      if (!life.aborted) { current.current = null; setBusy(undefined) }
    }
  }

  async function undo(row: RejectionReceipt) {
    if (!available || signal.aborted || current.current || !open || !draft || draft.id !== row.rejectionId ||
        row.reversal || inCard(row) || !validRejectionReason(draft.reason)) return
    const operation = draft.operation ?? crypto.randomUUID()
    const decision = { confirmed: true, reason: draft.reason } as const
    current.current = new AbortController()
    const life = AbortSignal.any([signal, current.current.signal])
    setBusy('undo'); setStopping(false); setProblem(''); setDraft({ ...draft, operation })
    try {
      const receipt = await models.undoRejection(row.rejectionId, decision, operation, life)
      if (life.aborted || !isRejectionReceipt(receipt) || receipt.reversal?.reason !== draft.reason ||
          !Equal(receipt, { ...row, reversal: receipt.reversal })) return
      setPage(old => old && { ...old, items: old.items.map(item => item.rejectionId === draft.id ? receipt : item) })
      setDraft(undefined)
    } catch (error) {
      if (life.aborted) return
      // A later failed request cannot disprove the original write.
      if (inaccessible(error)) clear('已无法查看这条记录。请重新读取历史核对撤销状态。')
      else if (!draft.operation && error instanceof SessionRequestError && !error.retryable && error.written !== true) {
        if (error.status === 409 && error.code === 'STALE_PREVIEW') {
          clear('此次撤销未写入，记录可能已更新。请重新读取拒绝历史。')
        } else if (error.written === false && error.code === 'INVALID_INPUT') {
          setDraft(draft)
          setProblem('此次撤销未写入，请检查理由后重新确认。')
        }
      }
    } finally {
      if (!life.aborted) { current.current = null; setBusy(undefined) }
    }
  }

  if (locked || signal.aborted) return null
  return <section className={desk.panel} aria-label="拒绝历史">
    <div className={styles.actions}>
      <h3>拒绝历史</h3>
      <button type="button" aria-expanded={open} disabled={!available} onClick={() => {
        if (open) return close()
        setOpen(true)
        if (!draft) void read()
      }}>{open ? '收起拒绝历史' : '查看拒绝历史'}</button>
      {open && !draft && <button type="button" disabled={!!busy}
        onClick={() => void read()}>重新读取拒绝历史</button>}
    </div>
    {!open && draft?.operation && <p role="status">有一次撤销待核对，已保留原请求。</p>}
    {!available && <p>联网后可查看本账号的拒绝历史。</p>}
    {open && available && <>
      <small>按拒绝时间从新到旧显示。查看和撤销均不会调用模型。</small>
      {problem && <p role="alert">{problem}</p>}
      {busy === 'read' && <p role="status">正在读取拒绝历史…</p>}
      {page?.items.length === 0 && <p role="status">暂无可查看的拒绝记录。</p>}
      {page?.items.map((row, index) => {
        const editor = draft?.id === row.rejectionId ? draft : undefined
        const pending = editor?.operation
        return <article key={row.rejectionId} className={styles.item} aria-label={'拒绝记录 ' + (index + 1)}>
          <div className={styles.actions}>
            <h4 aria-live="polite">{row.reversal ? '已撤销拒绝' : pending ? '撤销待核对' : '已拒绝'}</h4>
            <small>拒绝时间 <Stamp value={row.recordedAt} /></small>
          </div>
          <p className={styles.reason}>拒绝理由　{row.reason}</p>
          <Basis row={row} />
          {row.reversal ? <div className={styles.reversed}>
            <small>撤销时间 <Stamp value={row.reversal.recordedAt} /></small>
            <p className={styles.reason}>撤销理由　{row.reversal.reason}</p>
          </div> : inCard(row) ? <p>请回到本页的原任务卡撤销拒绝，完成后重新读取历史。</p> :
            !editor ? <button type="button" disabled={!!busy || !!draft}
              onClick={() => setDraft({ id: row.rejectionId, reason: '' })}>撤销拒绝</button> :
              pending ? <>
                <p className={styles.reason}>撤销理由　{editor.reason}</p>
                {busy === 'undo' ? <p role="status">正在核对撤销结果…</p> : <>
                  <p role="alert">尚未收到可核实的回执。请用原请求核对，避免重复提交。</p>
                  <button type="button" onClick={() => void undo(row)}>用原请求核对撤销</button>
                </>}
              </> : <>
                <p>撤销后仍保留拒绝和撤销理由，不会采纳建议或改动记录。</p>
                <label>撤销理由
                  <textarea rows={2} maxLength={2000} value={editor.reason}
                    onChange={e => setDraft({ id: row.rejectionId, reason: e.target.value })} />
                </label>
                <div className={styles.actions}>
                  <button type="button" onClick={() => { setDraft(undefined); setProblem('') }}>取消撤销</button>
                  <button type="button" className={desk.primary} disabled={!validRejectionReason(editor.reason)}
                    onClick={() => void undo(row)}>确认撤销拒绝</button>
                </div>
              </>}
          {pending && !busy && (stopping ? <>
            <p role="alert">撤销可能已生效。停止核对将丢弃本页保留的请求，之后请重新读取历史确认结果。</p>
            <div className={styles.actions}>
              <button type="button" onClick={() => setStopping(false)}>继续核对</button>
              <button type="button" onClick={() => clear('已停止核对。请重新读取拒绝历史，确认撤销状态。')}>
                确认停止核对</button>
            </div>
          </> : <button type="button" onClick={() => setStopping(true)}>停止核对</button>)}
        </article>
      })}
      {page?.next && <button type="button" disabled={!!busy || !!draft}
        onClick={() => void read(page.next!)}>加载更早记录</button>}
    </>}
  </section>
}

function inaccessible(error: unknown) {
  return error instanceof SessionRequestError &&
    (error.kind === 'session' || error.kind === 'permission' || error.status === 404)
}
