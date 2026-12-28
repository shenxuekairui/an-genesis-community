import { useEffect, useRef, useState } from 'react'
import { CatalogWorkspace, type CatalogWorkspaceProps, type CatalogWorkspaceTab } from '../features/catalog/index.ts'

import { SearchProvider } from '../features/search/SearchProvider.tsx'
import type { RecordDetail } from '../../../contracts/records.ts'
import styles from './web-main.module.css'

export type Destination = { tab: CatalogWorkspaceTab, query?: string, recordId?: string, structuredViewId?: string }

// Run after the lazy workspace attaches its controller, once per navigation.
type HostProps = CatalogWorkspaceProps & { destination: Destination }

export function CatalogHost(props: HostProps) {
  const [binding, setBinding] = useState({ port: props.port, scope: props.scopeKey, serial: 0 })
  if (binding.port !== props.port || props.scopeKey !== binding.scope) {
    setBinding({ port: props.port, scope: props.scopeKey, serial: binding.serial + 1 })
  }
  return <BoundCatalog key={binding.serial} {...props} />
}

function BoundCatalog({ destination, ...props }: HostProps) {
  const { controllerRef } = props
  const [navigation, setNavigation] = useState({ destination, serial: 0 })
  if (navigation.destination !== destination) {
    setNavigation({ destination, serial: navigation.serial + 1 })
  }
  const handled = useRef<Destination>(null)
  useEffect(() => {
    const handle = controllerRef?.current
    if (!handle || handled.current === destination) return
    handled.current = destination
    if (destination.recordId) void handle.openRecord(destination.recordId)
    else if (destination.query) void handle.runSearch(destination.query)
    else handle.openTab(destination.tab)
  }, [controllerRef, destination])
  const [records, setRecords] = useState<readonly RecordDetail[]>([])
  const { port, offline } = props
  useEffect(() => {
    const controller = new AbortController()
    if (port && !offline) void port.listRecords({ limit: 20 }, controller.signal)
      .then(page => { if (!controller.signal.aborted) setRecords(page.items) })
      .catch(() => { if (!controller.signal.aborted) setRecords([]) })
    return () => controller.abort()
  }, [port, offline, destination])
  const [notice, setNotice] = useState('')
  return <div className={styles.split}>
    {records.length > 0 && <aside aria-label="记录列表" className={styles.records}>
      <h2>记录列表</h2>
      {records.map(record => <button key={record.recordId} type="button" onClick={() => {
        if (!controllerRef?.current?.canLeave()) { setNotice('请先保存或处理当前修改。'); return }
        setNotice('')
        void controllerRef.current.openRecord(record.recordId)
      }}>
        <strong>{record.body.trim().slice(0, 48) || '未命名记录'}</strong>
        <span>{record.occurred.localDate ?? '未定日期'} · 第 {record.version} 版</span>
      </button>)}
      {notice && <p role="alert">{notice}</p>}
    </aside>}
    <div style={{ minWidth: 0 }}>
      <SearchProvider catalog={props} navigation={navigation.serial} selected={destination.structuredViewId}>
        <CatalogWorkspace {...props} initialTab={destination.recordId ? 'library' : destination.tab} />
      </SearchProvider>
    </div>
  </div>
}
