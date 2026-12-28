import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { StructuredHit, StructuredPage } from '../../../../contracts/structured-search.ts'
import type { ViewSettings } from '../../../../contracts/structured-views.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { CatalogWorkspacePort } from '../catalog/index.ts'
import type { ResultPosition } from './SearchProvider.tsx'
import { pagePosition, restorePagePosition, Results } from './Results.tsx'
import type { StructuredPort } from './port.ts'
import styles from './search.module.css'

type SourcePin = {
  id: string, version: number, recordId: string, index: number, anchor: ReturnType<typeof pagePosition>,
}

function PinnedSource({ catalog, pin, close }: {
  catalog: CatalogWorkspacePort, pin: SourcePin, close: () => void,
}) {
  const { id, version } = pin
  const [detail, setDetail] = useState<SourceDetail | null>()
  const dismiss = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    dismiss.current?.focus({ preventScroll: true })
    dismiss.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' })
  }, [pin])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    if (catalog.readSourceVersion) {
      void catalog.readSourceVersion(id, version, signal, 'metadata')
        .then(result => { if (!signal.aborted) setDetail(result) })
        .catch(() => { if (!signal.aborted) setDetail(null) })
    } else setDetail(null)
    return () => controller.abort()
  }, [catalog, id, version])
  const data = detail?.source
  return <section aria-label="关联来源详情" className={styles.pin} onKeyDown={event => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
    }
  }}>
    <button ref={dismiss} type="button" onClick={close}>关闭来源</button>
    {detail === undefined ? <p role="status">正在读取来源…</p> : !data ? <p role="alert">无法读取该版来源。</p> :
      <>
        <h3>{data.title || '关联来源'} · 第 {version} 版</h3>
        {data.kind === 'text' ? <p>{data.text}</p> : data.kind === 'external'
          ? <p>外部位置 · {data.locator} {data.details?.missing && '（已标记缺失）'}</p>
          : data.files.map((file, i) => <p key={file.localFileId}>第 {i + 1} 项 · {file.name} · {file.bytes} 字节</p>)}
        {detail?.note && <p>{detail.note}</p>}
      </>}
  </section>
}

export function QueryResults({ port, catalog, settings, check, position, linksReady, update, open, reasons }: {
  port: StructuredPort, catalog: CatalogWorkspacePort, settings: ViewSettings, check: StructuredHit | undefined,
  position: ResultPosition | undefined, linksReady: boolean, update: (change: Partial<ViewSettings>) => void,
  open: (hit: StructuredHit, position: ResultPosition) => void, reasons: string,
}) {
  const { criteria, mode } = settings
  const scroll = useRef({ left: position?.left ?? 0, top: position?.top ?? 0 })
  const [page, setPage] = useState<(StructuredPage & Pick<ResultPosition, 'anchor'>) | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [pin, setPin] = useState<SourcePin>()
  const results = useRef<HTMLDivElement>(null)
  // Only an explicit dismissal returns focus. Reloading the list or changing
  // the query must never send it back to a stale result.
  const dismissed = useRef<SourcePin | null>(null)
  useLayoutEffect(() => {
    const prior = dismissed.current
    dismissed.current = null
    if (pin || !prior || !results.current) return
    // Switching between table and cards remounts the controls. Resolve the
    // original occurrence only within this result set, including its version.
    const source = page?.items.find(row => row.recordId === prior.recordId)?.sources[prior.index]
    if (source?.sourceId !== prior.id || source.version !== prior.version) return
    const row = Array.from(results.current.querySelectorAll<HTMLElement>('[data-record-id]'))
      .find(node => node.dataset.recordId === prior.recordId)
    const table = row?.matches('tr')
    const button = row?.querySelector<HTMLButtonElement>(table ? 'th[scope="row"] button' :
      'button[data-source-index="' + prior.index + '"]')
    if (!button) return
    button.focus({ preventScroll: true })
    if (table || !restorePagePosition(button, prior.anchor)) {
      button.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    }
  }, [pin, page])
  const current = useRef<AbortController | null>(null)
  async function load(cursor?: string, anchor?: ResultPosition['anchor']) {
    current.current?.abort()
    const controller = new AbortController()
    const { signal } = controller
    current.current = controller
    setError(false)
    setBusy(true)
    if (!cursor) { setPage(null); setPin(undefined) }
    try {
      const read = (after?: string) => port.query({ criteria, mode, ...(after && { cursor: after }),
        ...(check && { checkRecordId: check.recordId }) }, signal)
      let data = await read(cursor)
      signal.throwIfAborted()
      const items = [...data.items]
      // Return through fresh cursors. Membership alone cannot tell which page contains the record.
      if (!cursor && check && data.includesChecked) {
        let found = items.some(row => row.recordId === check.recordId)
        while (data.nextCursor && (!found || items.length < (position?.loaded ?? 0))) {
          const next = await read(data.nextCursor)
          signal.throwIfAborted()
          if (!next.includesChecked || !next.items.length || next.nextCursor === data.nextCursor ||
              next.totalMatched !== data.totalMatched || items.length + next.items.length > data.totalMatched) {
            throw new Error('INVALID_RESPONSE')
          }
          items.push(...next.items)
          found ||= next.items.some(row => row.recordId === check.recordId)
          data = next
        }
        if (!found) throw new Error('INVALID_RESPONSE')
      }
      // Only the return query may move focus, and only if the user hasn't moved on.
      const restore = check && data.includesChecked && document.activeElement === document.body ? anchor : undefined
      setPage(prev => ({ ...data, ...(restore && { anchor: restore }),
        items: cursor && prev ? [...prev.items, ...items] : items }))
    } catch {
      if (!signal.aborted) { setError(true); setPage(null); setPin(undefined) }
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }
  useEffect(() => {
    void load(undefined, position?.anchor)
    return () => current.current?.abort()
  }, [port, criteria, mode, check])
  return <div ref={results} className={styles.results}>
    {busy && <p role="status">正在查询全库…</p>}
    {error && <p role="alert">查询失败或数据已变化。
      <button type="button" onClick={() => void load()}>重新查询</button></p>}
    {page && <>
      {check && page.includesChecked === false && <p role="status">
        「{check.title || '未命名记录'}」已离开当前视图。记录可能已移除，或不再满足「{reasons || '当前范围'}」。
        <button type="button" onClick={() => open(check, { ...scroll.current, loaded: page.items.length })}>回到原记录</button>
      </p>}
      <div className={styles.row}>
        <strong role="status">全库命中 {page.totalMatched} 条 · 独立运行 {page.distinctRunCount} 次</strong>
        <span>已展示 {page.items.length} 条</span>
        <button type="button" disabled={busy} onClick={() => void load()}>刷新结果</button>
      </div>
      {page.items.length === 0 && <p>没有符合条件的记录，可以移除条件或改查原值。</p>}
      {pin && <PinnedSource key={pin.id + pin.version} catalog={catalog} pin={pin} close={() => {
        dismissed.current = pin
        setPin(undefined)
      }} />}
      {page.items.length > 0 && <Results rows={page.items} settings={settings} update={update}
        selected={check?.recordId} scroll={scroll} anchor={page.anchor} linksReady={linksReady}
        open={(hit, button) => open(hit, { ...scroll.current, loaded: page.items.length,
          anchor: { ...pagePosition(button), presentation: settings.presentation } })}
        source={(row, index, trigger) => {
          const { sourceId: id, version } = row.sources[index]!
          setPin({ id, version, recordId: row.recordId, index, anchor: pagePosition(trigger) })
        }} />}
      {page.nextCursor && <button type="button" disabled={busy}
        onClick={() => void load(page.nextCursor!)}>加载更多字段结果</button>}
    </>}
  </div>
}
