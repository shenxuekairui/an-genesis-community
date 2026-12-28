import { useLayoutEffect, useRef, useState } from 'react'
import type { openOutbox } from '../local/outbox.ts'
import { sameLocalOwner, type Owner } from '../local/tab-fence.ts'
import styles from './local-draft-list.module.css'

type Store = Pick<Awaited<ReturnType<typeof openOutbox>>, 'list' | 'active'>
type Page = Awaited<ReturnType<Store['list']>>
type Props = { db: Store, owner: Owner, onOpen: (id: string) => void, onLock: () => void }
type Request = { cursors: string[], open?: string }

// A login change must drop rows and cursors before the next paint. A late
// response from the previous session must not open a draft or lock its successor.
export function LocalDraftList({ db, owner, onOpen, onLock }: Props) {
  const [binding, setBinding] = useState(() => ({ db, owner: { ...owner }, serial: 0 }))
  if (binding.db !== db || !sameLocalOwner(binding.owner, owner)) {
    if (!sameLocalOwner(owner, owner)) return <p role="alert">请重新登录后查看本机草稿。</p>
    setBinding({ db, owner: { ...owner }, serial: binding.serial + 1 })
    return null
  }
  return <Drafts key={binding.serial} db={db} owner={binding.owner} onOpen={onOpen} onLock={onLock} />
}

function Drafts({ db, owner, onOpen, onLock }: Props) {
  const [request, setRequest] = useState<Request>({ cursors: [] })
  const [page, setPage] = useState<Page>()
  const [status, setStatus] = useState<'busy' | 'ready' | 'error' | 'locked'>('busy')
  const handlers = useRef({ onOpen, onLock })
  useLayoutEffect(() => { handlers.current = { onOpen, onLock } }, [onOpen, onLock])

  useLayoutEffect(() => {
    let live = true
    async function read() {
      let result: Page | undefined
      let owns: boolean
      try {
        if (!request.open) result = await db.list(owner, request.cursors.at(-1))
        if (!live) return
        owns = sameLocalOwner(owner, await db.active())
      } catch (error) {
        if (!live) return
        if (!(error instanceof Error && error.message === 'STALE_SESSION')) {
          setPage(undefined)
          setStatus('error')
          return
        }
        owns = false
      }
      if (!live) return
      if (!owns) {
        setPage(undefined)
        setStatus('locked')
        handlers.current.onLock()
        return
      }
      setStatus('ready')
      if (request.open) handlers.current.onOpen(request.open)
      else setPage(result)
    }
    void read()
    return () => { live = false }
  }, [db, owner, request])

  const { cursors } = request
  const busy = status === 'busy'
  function navigate(next: Request) {
    if (!next.open) setPage(undefined)
    setStatus('busy')
    setRequest(next)
  }

  if (status === 'locked') return <p role="alert">当前登录已失效，请重新登录。</p>
  return <section className={styles.drafts} aria-label="本机草稿">
    <header>
      <h2>本机草稿</h2>
      <button type="button" disabled={busy} onClick={() => navigate({ cursors: [] })}>刷新首页</button>
    </header>
    <p>这里列出当前账号在此浏览器保存的版本。打开草稿可查看同步状态。</p>
    {busy && <p role="status">{request.open ? '正在打开草稿…' : '正在读取草稿…'}</p>}
    {status === 'error' && <>
      <p role="alert">暂时无法读取本机草稿，请重试。</p>
      <button type="button" onClick={() => navigate({ cursors })}>重试</button>
    </>}
    {page && <>
      {page.drafts.length ? <ul>
        {page.drafts.map(({ draftId, version }) => <li key={draftId}>
          <button type="button" disabled={busy} onClick={() => navigate({ cursors, open: draftId })}>
            <span>草稿 <bdi>{draftId}</bdi></span>
            <small>版本 {version}</small>
          </button>
        </li>)}
      </ul> : <p role="status">{cursors.length ? '本页暂无草稿。' : '当前账号在此浏览器还没有草稿。'}</p>}
      {(cursors.length > 0 || page.after) && <nav aria-label="草稿翻页">
        <button type="button" disabled={busy || !cursors.length}
          onClick={() => navigate({ cursors: cursors.slice(0, -1) })}>上一页</button>
        <span role="status">第 {cursors.length + 1} 页</span>
        <button type="button" disabled={busy || !page.after} onClick={() => {
          if (page.after) navigate({ cursors: [...cursors, page.after] })
        }}>下一页</button>
      </nav>}
    </>}
  </section>
}
