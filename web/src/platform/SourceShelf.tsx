import { lazy, Suspense, useCallback, useLayoutEffect, useState } from 'react'
import type { SourceCatalogPort, SourceKey, SourcePage } from '../../../contracts/source-catalog.ts'
import type { TracePort } from '../../../contracts/trace.ts'
import { createRoot } from 'react-dom/client'
import { AttachmentDownload } from './AttachmentDownload.tsx'
import { canPreviewPhoto, OriginalPhoto } from './OriginalPhoto.tsx'
import { Dialog } from '../ui/Dialog.tsx'
import styles from './source-shelf.module.css'
import { SourceShelfPaths } from './SourceShelfPaths.tsx'
import type { PathDrafts } from './SourceShelfDraft.tsx'
import { stillMatches, type SourceChoice } from './source-shelf-paths.ts'
import { sourceReadError } from './source-read-error.ts'
import { SourceShelfLocation } from './SourceShelfLocation.tsx'
import { SourceRetelling } from './SourceRetelling.tsx'
import { RetellingOrigin } from './RetellingOrigin.tsx'
import type { LocationCatalog, SourceRead } from './source-location-client.ts'

type Row = SourcePage['items'][number]
type Load = (fileId: string, bytes: number, sha256: string, signal: AbortSignal) => Promise<Blob>
type Props = {
  offline?: boolean,
  catalog: SourceCatalogPort & Partial<Pick<LocationCatalog, 'prepareLocation' | 'prepareRetelling'>>,
  onLock: () => void, load?: Load | undefined,
  trace?: { port: TracePort, scopeId: string } | undefined,
  drafts?: PathDrafts | undefined,
}
type Read = Awaited<ReturnType<SourceCatalogPort['read']>>

const SourceTrace = lazy<typeof import('./SourceTrace.tsx').SourceTrace>(async () => {
  try {
    return { default: (await import('./SourceTrace.tsx')).SourceTrace }
  } catch {
    return { default: () => <p role="alert">追溯功能未能加载。请在联网后刷新页面。</p> }
  }
})

function TraceDisclosure({ trace, detail, fileId }: {
  trace: NonNullable<Props['trace']>, detail: NonNullable<Read>, fileId: string | undefined
}) {
  const [expanded, setExpanded] = useState(false)
  return <>
    <button type="button" className={styles.trace} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起追溯' : '查看来源追溯'}
    </button>
    {expanded && <Suspense fallback={<p role="status">正在加载追溯…</p>}>
      <SourceTrace {...trace} detail={detail} fileId={fileId} />
    </Suspense>}
  </>
}

function label({ source }: Row) {
  const value = source.title?.trim() || (source.kind === 'text' ? source.text :
    source.kind === 'external' ? source.details?.filename || source.locator : source.files[0]!.name)
  return Array.from(value.slice(0, 200)).slice(0, 80).join('')
}

function hasMetadata(row: Row) {
  return row.source.kind === 'managed' && row.source.files.some(item =>
    item.relativePath || item.capturedAt || item.mediaType.startsWith('image/'))
}

function RegistrationTime({ row }: { row: Row }) {
  return <>
    {hasMetadata(row) && '来源登记时间 '}
    <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString('zh-CN')}</time>
  </>
}

// The catalog validates each receipt against the manifest in this version's order.
function FileMetadata({ row, index, inList }: { row: Row, index: number, inList?: boolean }) {
  const item = row.source.kind === 'managed' && row.source.files[index]
  const receipt = row.files[index]
  if (!item || !receipt) return null
  const image = item.mediaType.startsWith('image/')
  if (!image && !item.relativePath && !item.capturedAt) return null
  return <span className={styles.fileMeta}>
    {image && <span>原件顺序 {index + 1} / {row.files.length}{inList && !item.relativePath && <> · <bdi>{item.name}</bdi></>}</span>}
    {item.relativePath ? <span>相对路径 <bdi dir="ltr">{item.relativePath}</bdi></span>
      : inList && !image && <span>文件 {index + 1} <bdi>{item.name}</bdi></span>}
    {item.capturedAt ? <span>采集时间 <time dateTime={item.capturedAt}>{item.capturedAt}</time></span>
      : image && <span>采集时间未登记</span>}
    <span>文件标识 <code>{receipt.fileId}</code></span>
  </span>
}

function focusMatch(node: HTMLParagraphElement | null) {
  node?.focus()
}

function Original({ detail, load, onLock, fileId }: {
  detail: NonNullable<Read>, load: Load | undefined, onLock: () => void, fileId: string | undefined
}) {
  const source = detail.source
  return <div className={styles.content}>
    <p>版本 {detail.version} · <RegistrationTime row={detail} /></p>
    {source.title && <h3>{source.title}</h3>}
    {source.kind === 'text' && <p>{source.text}</p>}
    {source.kind === 'managed' && <>
      <p>这里显示服务器收件回执，记录关联状态请在草稿中查看。</p>
      <ol>{source.files.map((item, index) => <li key={item.localFileId}
        aria-current={fileId === detail.files[index]!.fileId || undefined}>
        {fileId === detail.files[index]!.fileId && <p tabIndex={-1} ref={focusMatch}>已定位文件 {index + 1}</p>}
        <strong>{item.name}</strong>
        <FileMetadata row={detail} index={index} />
        <p>{item.bytes} 字节 · {item.mediaType} · {detail.files[index]?.state === 'verified' ? '已核验' : '待上传'}</p>
        <p>SHA-256　<code>{item.sha256}</code></p>
        {load && detail.files[index]?.state === 'verified' && (
          canPreviewPhoto(item.mediaType, item.bytes)
            ? <OriginalPhoto position={index + 1} fileId={detail.files[index]!.fileId} name={item.name} mediaType={item.mediaType}
              bytes={item.bytes} sha256={item.sha256} load={load} onLock={onLock} />
            : <AttachmentDownload position={index + 1} fileId={detail.files[index]!.fileId} mediaType={item.mediaType}
              bytes={item.bytes} sha256={item.sha256} load={load} onLock={onLock} />
        )}
      </li>)}</ol>
    </>}
    {detail.note && <p>版本备注　{detail.note}</p>}
  </div>
}

// A new binding must synchronously hide every old row, even when React
// reuses this component and the previous request ignores cancellation.
export function SourceShelf({ catalog, onLock, load, trace, drafts, offline = false }: Props) {
  const [binding, setBinding] = useState({ catalog, serial: 0 })
  if (catalog !== binding.catalog) {
    setBinding({ catalog, serial: binding.serial + 1 })
    return null
  }
  return <Shelf key={binding.serial + '/' + (drafts?.owner.generation ?? '')}
    catalog={catalog} onLock={onLock} load={load} trace={trace} drafts={drafts} offline={offline} />
}

function Shelf({ catalog, onLock, load, trace, drafts, offline = false }: Props) {
  const [locked, setLocked] = useState(false)
  const lock = useCallback(() => setLocked(true), [])
  const [page, setPage] = useState<SourcePage>()
  const [query, setQuery] = useState<{ after?: string }>({})
  const [history, setHistory] = useState<string[]>([])
  const [failed, setFailed] = useState<'denied' | 'failed'>()
  const [selected, setSelected] = useState<{ key: SourceKey, head: number, choice?: SourceChoice, verified?: boolean }>()
  const [editing, setEditing] = useState(false)
  const [changes, setChanges] = useState(0)
  const [detail, setDetail] = useState<Read | 'failed' | 'denied'>()
  useLayoutEffect(() => {
    if (locked) onLock()
  }, [locked, onLock])

  useLayoutEffect(() => {
    if (locked) return
    const controller = new AbortController()
    const { signal } = controller
    catalog.list({ ...query, limit: 20 }, signal).then(result => {
      if (signal.aborted) return
      if (result.nextCursor && history.includes(result.nextCursor)) setFailed('failed')
      else setPage(result)
    }, error => {
      if (signal.aborted) return
      const reason = sourceReadError(error)
      if (reason === 'locked') setLocked(true)
      else setFailed(reason === 'denied' ? 'denied' : 'failed')
    })
    return () => controller.abort()
  }, [catalog, query, history, locked])

  useLayoutEffect(() => {
    if (!selected || selected.verified || locked) return
    const controller = new AbortController()
    const { signal } = controller
    catalog.read(selected.key, signal).then(value => {
      if (signal.aborted) return
      if (value && selected.choice && !stillMatches(value, selected.choice)) setDetail('failed')
      else setDetail(value)
    }, error => {
      if (signal.aborted) return
      const reason = sourceReadError(error)
      if (reason === 'locked') setLocked(true)
      else setDetail(reason === 'missing' ? null : reason)
    })
    return () => controller.abort()
  }, [catalog, selected, locked])

  if (locked) return <p role="alert">登录已失效，请重新登录。</p>

  function changeVersion(version: number) {
    if (editing || !selected || version < 1 || version > selected.head) return
    setDetail(undefined)
    setSelected({ key: { sourceId: selected.key.sourceId, version }, head: selected.head })
  }

  function changed(saved: SourceRead) {
    const { sourceId, version, parentVersion: _previous, duplicates: _duplicates, ...entry } = saved
    setEditing(false)
    setDetail(saved)
    setSelected({ key: { sourceId, version }, head: version, verified: true })
    setPage(old => old && { ...old, items: old.items.map(row =>
      row.sourceId === sourceId && row.version < version ? { ...entry, sourceId, version } : row) })
    setChanges(n => n + 1)
  }

  function navigate(next: string[]) {
    setPage(undefined)
    setFailed(undefined)
    setHistory(next)
    setSelected(undefined)
    setDetail(undefined)
    setQuery(next.length ? { after: next[next.length - 1]! } : {})
  }

  return <section aria-label="来源库" className={styles.shelf}>
    <header><h2>来源库</h2><button type="button" onClick={() => navigate([])}>刷新首页</button></header>
    <p>仅显示服务器已收到的来源。打开条目可查看该版本的内容。</p>
    {failed ? <p role="alert">{failed === 'denied' ? '当前账号无权读取来源列表，请核对访问权限后刷新首页。'
      : '无法读取这一页，请刷新首页。'}</p> :
      !page ? <p role="status">正在读取来源…</p> : <>
        <SourceShelfPaths catalog={catalog} drafts={drafts} changes={changes}
          onError={error => {
            if (sourceReadError(error) === 'locked') setLocked(true)
          }}
          choose={choice => {
            setDetail(undefined)
            setSelected({ key: choice.key, head: choice.key.version, choice })
          }} />
        {!page.items.length && <p role="status">本页暂无来源。</p>}
        <ul>{page.items.map(row => <li key={row.sourceId}>
          <button type="button" onClick={() => {
            setDetail(undefined)
            setSelected({ key: { sourceId: row.sourceId, version: row.version }, head: row.version })
          }}>
            <span>{label(row)}</span>
            <small>{row.source.kind === 'managed' ? row.files.length + ' 份原件' :
              row.source.kind === 'text' ? (row.source.derivedFrom ? '整理文字' : '文字') : '外部位置'} · 版本 {row.version}</small>
            {row.source.kind === 'external' && <small>
              {row.source.details?.missing && '已标记缺失 · '}需在原设备打开 · <bdi>
                {row.source.details?.device ?? row.source.device ?? '设备未登记'}</bdi>
            </small>}
            {hasMetadata(row) && <>
              <small className={styles.registered}><RegistrationTime row={row} /></small>
              {row.files.map((file, index) => <FileMetadata key={file.fileId} row={row} index={index} inList />)}
            </>}
          </button>
        </li>)}</ul>
        <nav aria-label="来源翻页">
          <button type="button" disabled={!history.length} onClick={() => navigate(history.slice(0, -1))}>上一页</button>
          <span role="status">第 {history.length + 1} 页</span>
          <button type="button" disabled={!page.nextCursor} onClick={() => {
            if (page.nextCursor) navigate([...history, page.nextCursor])
          }}>下一页</button>
        </nav>
      </>}
    <Dialog open={Boolean(selected)} title="来源详情" dismissible={!editing}
      onClose={() => { if (!editing) { setSelected(undefined); setDetail(undefined) } }}>
      {selected && selected.head > 1 && <nav className={styles.versions} aria-label="来源历史">
        <button type="button" disabled={editing || selected.key.version <= 1}
          onClick={() => changeVersion(selected.key.version - 1)}>上一版来源</button>
        <span>第 {selected.key.version} 版 · 列表版本 {selected.head}</span>
        <button type="button" disabled={editing || selected.key.version >= selected.head}
          onClick={() => changeVersion(selected.key.version + 1)}>下一版来源</button>
        <button type="button" disabled={editing || selected.key.version === selected.head}
          onClick={() => changeVersion(selected.head)}>回到列表版本</button>
      </nav>}
      {selected?.verified && <p role="status">{detail && typeof detail === 'object' && detail.source.kind === 'text'
        ? '已新建并核对整理文字，原文和原有记录未变。'
        : '已保存并核对第 ' + selected.head + ' 版，已有记录仍引用原版本。'}</p>}
      {detail === undefined ? <p role="status">正在读取版本…</p> :
        detail === null ? <p role="alert">该版本不存在或无权访问。</p> :
          detail === 'denied' ? <p role="alert">当前账号无权读取该版本，请核对账号和访问权限。</p> :
          detail === 'failed' ? <p role="alert">无法读取该版本，请关闭后重试。</p> :
            <Original detail={detail} load={load} fileId={selected?.choice?.fileId} onLock={() => setLocked(true)} />}
      {detail && typeof detail === 'object' && detail.source.kind === 'text' && <>
        {detail.source.derivedFrom && <RetellingOrigin key={'parent/' + detail.sourceId + '/' + detail.version}
          parent={detail.source.derivedFrom} catalog={catalog} onLock={lock} />}
        {catalog.prepareRetelling && selected?.head === detail.version &&
          <SourceRetelling key={'retelling/' + detail.sourceId + '/' + detail.version} detail={detail}
            prepare={catalog.prepareRetelling} editing={setEditing} onLock={lock} offline={offline}
            onSaved={row => {
              setEditing(false)
              setPage(undefined)
              setFailed(undefined)
              setHistory([])
              setQuery({})
              setDetail(row)
              setSelected({ key: { sourceId: row.sourceId, version: row.version }, head: row.version, verified: true })
            }} />}
      </>}
      {detail && typeof detail === 'object' && detail.source.kind === 'external' &&
        <SourceShelfLocation key={'location/' + detail.sourceId + '/' + detail.version} detail={detail}
          prepare={catalog.prepareLocation} historical={detail.version !== selected?.head}
          editing={setEditing} changed={changed} onLock={() => setLocked(true)} />}
      {trace && detail && typeof detail === 'object' &&
        <TraceDisclosure key={'trace/' + detail.sourceId + '/' + detail.version} detail={detail} trace={trace}
          fileId={selected?.choice?.fileId} />}
    </Dialog>
  </section>
}

export function mountSourceShelf(container: Element, props: Props, lifetime: AbortSignal) {
  lifetime.throwIfAborted()
  const root = createRoot(container)
  lifetime.addEventListener('abort', () => root.unmount(), { once: true })
  root.render(<SourceShelf {...props} />)
}
