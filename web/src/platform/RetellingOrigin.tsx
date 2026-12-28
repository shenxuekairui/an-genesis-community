import { useLayoutEffect, useState } from 'react'
import type { TextParent } from '../../../contracts/core.ts'
import { isPinnedSource, type SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import { sourceReadError } from './source-read-error.ts'
import styles from './source-shelf.module.css'

type Props = { catalog: SourceCatalogPort, parent: TextParent, onLock: () => void }

// A user must request the original separately. Reading a child never loads
// the ancestor's text or expands the selection of an export or model job.
export function RetellingOrigin({ catalog, parent, onLock }: Props) {
  const [open, setOpen] = useState(false)
  const [passage, setPassage] = useState<string | null>()
  const { sourceId, version, locator: { start, end } } = parent
  useLayoutEffect(() => {
    if (!open) return
    const task = new AbortController()
    const key = { sourceId, version }
    void catalog.read(key, task.signal).then(row => {
      if (task.signal.aborted) return
      if (!row || !isPinnedSource(row, key) || row.source.kind !== 'text') return setPassage(null)
      let index = 0, excerpt = ''
      for (const point of row.source.text) {
        if (index >= start) excerpt += point
        if (++index === end) break
      }
      setPassage(index === end && excerpt.trim() ? excerpt : null)
    }, error => {
      if (task.signal.aborted) return
      if (sourceReadError(error) === 'locked') onLock()
      else setPassage(null)
    })
    return () => task.abort()
  }, [open, catalog, sourceId, version, start, end, onLock])

  return <section className={styles.content} aria-label="整理自">
    <p>整理自第 {version} 版原文的第 {start + 1} 至 {end} 字。仅作引用，不算独立佐证。</p>
    <button type="button" className={styles.trace} aria-expanded={open}
      onClick={() => { setPassage(undefined); setOpen(!open) }}>{open ? '收起引用原文' : '查看引用原文'}</button>
    {open && (passage === undefined ? <p role="status">正在读取原文…</p> :
      passage === null ? <p role="alert">暂时无法核实这份原文。请检查连接和访问权限。</p> :
        <blockquote className={styles.quote}>{passage}</blockquote>)}
  </section>
}
