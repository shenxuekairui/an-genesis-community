import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { StoredView, ViewSettings } from '../../../../contracts/structured-views.ts'
import type { StructuredHit } from '../../../../contracts/structured-search.ts'
import type { CatalogWorkspaceProps } from '../catalog/index.ts'
import { StructuredSlot, type SearchLocation } from '../../views/find/StructuredSlot.tsx'
import { searchPort } from './port.ts'
import { useViewWriter } from './view-writer.ts'
import { SearchPanel } from './SearchPanel.tsx'
import styles from './search.module.css'

export type ResultPosition = {
  left: number, top: number, loaded: number,
  anchor?: { scrollTop: number, top: number, presentation: ViewSettings['presentation'] },
}
export type ReturnSearch = {
  settings: ViewSettings, view: StoredView | null, hit: StructuredHit, position: ResultPosition,
}

export function SearchProvider({ catalog, selected, children, navigation }: {
  catalog: CatalogWorkspaceProps, navigation: number, selected?: string | undefined, children: ReactNode,
}) {
  const { port, offline, controllerRef, readOnly } = catalog
  const structured = searchPort(port)
  const { state, writer } = useViewWriter(structured)
  const last = useRef<{ key: string, state: ReturnSearch, revision: number } | null>(null)
  const [back, setBack] = useState<{ tab: SearchLocation['tab'], loading: boolean } | null>(null)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (last.current && last.current.revision !== state.revision) last.current = null
    setBack(null)
  }, [state.revision, navigation])
  function navigate(work: (handle: NonNullable<NonNullable<typeof controllerRef>['current']>) => void) {
    const handle = controllerRef?.current
    if (!handle?.canLeave()) { setNotice('请先保存或处理当前修改。'); return }
    setNotice('')
    work(handle)
  }

  return <>
    {state.pending && <div role="status" className={styles.row}>
      {state.pending.busy ? '正在核对视图「' + state.pending.label + '」…' :
        '「' + state.pending.label + '」的保存结果未确认。请先按原请求核对，期间不能另存视图。'}
      {!state.pending.busy && <button type="button" disabled={offline || readOnly}
        onClick={() => writer?.retry()}>重试保存</button>}
    </div>}
    {back && <div className={styles.row}>
      {back.loading && <span role="status">正在读取记录…</span>}
      <button type="button" disabled={back.loading} onClick={() => navigate(handle => {
        handle.openTab(back.tab)
        setBack(null)
      })}>返回筛选结果</button>
    </div>}
    {notice && <p role="alert">{notice}</p>}
    <StructuredSlot.Provider value={(location, folders) => {
      if (!structured || !port || readOnly) return null
      if (offline) return <p>联网后可查全库字段或打开智能视图。</p>
      const fromHome = location.tab === 'library' ? selected : undefined
      const key = JSON.stringify([navigation, location, fromHome])
      return <SearchPanel key={key} location={location} port={structured} catalog={port}
        initial={last.current?.key === key && last.current.revision === state.revision ? last.current.state : null}
        selected={fromHome}
        folders={folders}
        create={catalog.onOpenCapture ? () => navigate(() => catalog.onOpenCapture?.()) : undefined}
        clearReturn={() => { last.current = null; setBack(null) }}
        literal={text => navigate(handle => { void handle.runSearch(text, 'literal') })}
        open={snapshot => navigate(handle => {
          last.current = { key, state: snapshot, revision: state.revision }
          // A cached editor becomes visible before openRecord finishes. Its
          // final read sets the detail tab again, so wait before enabling Back.
          const pending = { tab: location.tab, loading: true }
          setBack(pending)
          void handle.openRecord(snapshot.hit.recordId).finally(() => {
            setBack(current => current === pending ? { ...pending, loading: false } : current)
          })
        })} />
    }}>{children}</StructuredSlot.Provider>
  </>
}
