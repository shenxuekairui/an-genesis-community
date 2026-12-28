import { useEffect, useState, useRef } from 'react'
import type { StoredView } from '../../../../contracts/structured-views.ts'
import type { CatalogWorkspacePort } from '../catalog/index.ts'
import { searchPort, type StructuredPort } from './port.ts'
import styles from './search.module.css'

export function ViewLinks({ port, open, pinnedOnly = false, revision = 0, selectId, onSettled }: {
  port: StructuredPort, open: (view: StoredView) => void, pinnedOnly?: boolean, revision?: number, selectId?: string | undefined,
  onSettled?: (ready: true) => void,
}) {
  const opened = useRef<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [items, setItems] = useState<StoredView[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setItems([])
    setLoaded(false)
    setError(false)
    async function load() {
      let cursor: string | null = null
      const views: StoredView[] = []
      do {
        const page = await port.list({ pinnedOnly, ...(cursor && { cursor }) }, signal)
        signal.throwIfAborted()
        views.push(...page.items)
        cursor = page.nextCursor
      } while (cursor)
      setLoaded(true)
      setItems(views.sort((a, b) => Number(b.settings.pinned) - Number(a.settings.pinned)))
    }
    void load().catch(() => { if (!signal.aborted) setError(true) })
      .finally(() => { if (!signal.aborted) onSettled?.(true) })
    return () => controller.abort()
  }, [port, pinnedOnly, retry, revision, onSettled])
  useEffect(() => {
    if (!selectId || opened.current === selectId) return
    const view = items.find(item => item.id === selectId && item.settings.pinned)
    if (view) {
      opened.current = selectId
      open(view)
    }
  }, [items, open, selectId])
  if (error) return <div role="alert">智能视图暂时无法读取。
    <button type="button" onClick={() => setRetry(n => n + 1)}>重试读取</button>
  </div>
  return <>
    {loaded && selectId && opened.current !== selectId && !items.some(v => v.id === selectId && v.settings.pinned) &&
      <p role="status">此固定视图已移除或取消固定，请选择其他视图。</p>}
    {items.length ? <div role="group" aria-label={pinnedOnly ? '首页固定视图' : '已保存的智能视图'} className={styles.row}>
      {items.map(view => <button key={view.id} type="button" onClick={() => open(view)}>
        {view.settings.pinned ? '已固定 · ' : ''}{view.settings.label}
      </button>)}
    </div> : null}
  </>
}

// The workbench can mount this with the existing bound catalog port.
export function PinnedSearchViews({ catalog, open }: {
  catalog: CatalogWorkspacePort, open: (viewId: string) => void,
}) {
  const port = searchPort(catalog)
  const [bound, setBound] = useState(port)
  const [generation, setGeneration] = useState(0)
  if (bound !== port) { setBound(port); setGeneration(generation + 1) }
  return port ? <ViewLinks key={generation} port={port} open={view => open(view.id)} pinnedOnly /> : null
}
