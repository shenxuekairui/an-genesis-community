import { useEffect, useRef, useState } from 'react'
import type { Folder } from '../../../../contracts/catalog.ts'
import type { StructuredCriteria } from '../../../../contracts/structured-search.ts'
import type { StoredView, ViewCommand, ViewSettings } from '../../../../contracts/structured-views.ts'
import type { SearchLocation } from '../../views/find/StructuredSlot.tsx'
import type { CatalogWorkspacePort } from '../catalog/index.ts'
import { parseCriteria, chips } from './criteria.ts'
import { CriteriaForm, folderLabel } from './CriteriaForm.tsx'
import { QueryResults } from './QueryResults.tsx'
import { useViewWriter } from './view-writer.ts'
import { ViewLinks } from './ViewLinks.tsx'
import type { ReturnSearch } from './SearchProvider.tsx'
import type { StructuredPort } from './port.ts'
import styles from './search.module.css'

type Props = {
  location: SearchLocation, initial: ReturnSearch | null, selected: string | undefined,
  port: StructuredPort, catalog: CatalogWorkspacePort, folders: readonly Folder[],
  create: (() => void) | undefined, clearReturn: () => void, open: (state: ReturnSearch) => void, literal: (query: string) => void,
}
const defaults: ViewSettings = {
  label: '', pinned: false, mode: 'confirmed', presentation: 'cards', columns: null, showCommon: false, criteria: {},
}

export function SearchPanel({ location, initial, selected, port, catalog, folders, create, clearReturn, open, literal }: Props) {
  const query = location.tab === 'find' ? location.query : ''
  const parsed = location.tab === 'find' && location.mode === 'smart' ? parseCriteria(query) : null
  // Home navigation is consumed once by this keyed mount. Clearing a return
  // snapshot later must not make the original pin override manual changes.
  const [homeId] = useState(initial ? undefined : selected)
  const [view, setView] = useState(initial?.view ?? null)
  const [settings, setSettings] = useState<ViewSettings>(initial?.settings ?? view?.settings ?? {
    ...defaults, criteria: parsed ?? (query.trim() ? { keyword: query.trim() } : {}),
  })
  const [active, setActive] = useState(!!(initial || view || parsed))
  const [check, setCheck] = useState(initial?.hit)
  const [linksReady, setLinksReady] = useState(false)
  const { state, writer } = useViewWriter(port)
  const owner = useRef(Symbol())
  const observed = useRef(state)
  const revision = state.revision
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (observed.current === state) return
    observed.current = state
    const { result, failure } = state
    if (result?.owner === owner.current) {
      const { receipt } = result
      setNotice(receipt.removed ? '已移除视图，记录仍保留。' : '已保存智能视图「' + receipt.settings.label + '」')
      setView(receipt.removed ? null : receipt)
      setSettings(current => receipt.removed ? { ...defaults, criteria: current.criteria, mode: current.mode } : receipt.settings)
      setCheck(undefined)
    } else if (failure?.owner === owner.current) {
      setError(failure.message)
      if (failure.viewId) { setView(null); setActive(false); setCheck(undefined) }
    } else if (result || failure) {
      if (result) setNotice(result.receipt.removed ? '已移除视图，记录仍保留。' :
        '已保存智能视图「' + result.receipt.settings.label + '」')
      if (failure) setError(failure.message)
      // Reopening the same home pin can read the saved version before the
      // retry arrives. Leave a newer version intact and never close a live pin.
      if (view && result?.receipt.id === view.id && result.receipt.version >= view.version && !result.receipt.removed) {
        setView(result.receipt)
        setSettings(result.receipt.settings)
        setCheck(undefined)
      } else if (view && (failure?.viewId === view.id ||
          (result?.receipt.id === view.id && result.receipt.removed && result.receipt.version >= view.version))) {
        setView(null)
        setActive(false)
        setCheck(undefined)
      }
    }
  }, [state, view])
  const { criteria, mode, pinned, presentation } = settings
  const update = (patch: Partial<ViewSettings>) => setSettings(current => ({ ...current, ...patch }))
  const folder = folders.find(f => f.id === criteria.folderId)
  const tags = chips(criteria, folder && folderLabel(folder))
  const signature = JSON.stringify([criteria, mode])
  function change(next: ViewSettings, base = view) {
    owner.current = Symbol()
    setCheck(undefined)
    setNotice('')
    setError('')
    clearReturn()
    setSettings(next)
    setView(base)
    setActive(true)
  }
  function apply(criteria: StructuredCriteria) {
    change({ ...settings, criteria })
  }

  function save(command: ViewCommand) {
    setNotice('')
    setError('')
    writer?.save(command, owner.current, settings.label)
  }
  return <section aria-label="字段查询与智能视图" className={styles.panel}>
    <h2>字段查询与智能视图</h2>
    <fieldset disabled={!!state.pending}>
      <ViewLinks port={port} revision={revision} selectId={homeId} onSettled={setLinksReady}
        open={item => change(item.settings, item)} />
      <CriteriaForm key={signature} criteria={criteria} folders={folders} onApply={apply} />
      {active && <>
        <div className={styles.row}>
          {tags.map(tag => <button type="button" key={tag.key} aria-label={'移除条件 ' + tag.label}
            onClick={() => {
              const next = { ...criteria }
              delete next[tag.key]
              apply(next)
            }}>{tag.label} ×</button>)}
          {!tags.length && <span>全部记录</span>}
          <button type="button" onClick={() => change({ ...settings, mode: mode === 'confirmed' ? 'original' : 'confirmed' })}>
            {mode === 'confirmed' ? '查看原值和争议' : '仅看已确认值'}
          </button>
          {query && <button type="button" onClick={() => literal(query)}>按原文查找「{query}」</button>}
          {create && <button type="button" onClick={create}>打开录入（不带入条件）</button>}
          <button type="button" onClick={() => { setActive(false); setCheck(undefined); clearReturn() }}>收起结果</button>
        </div>
        <p>{mode === 'original' ? '原值包含计划、争议等状态，请核对标记。' :
          criteria.field ? '仅匹配已确认且无争议的实际值、结果和已提交测量。' : '当前没有数值条件，按剩余条件查找记录。'}
          录入页会保留原有草稿。新建手记不会带入筛选条件。</p>
        <div className={styles.row}>
          <button type="button" onClick={() => update({ presentation: presentation === 'table' ? 'cards' : 'table' })}>
            {presentation === 'cards' ? '切换到实验表' : '逐条查看'}</button>
          <label>视图名称<input value={settings.label} maxLength={256}
            onChange={event => update({ label: event.target.value })} /></label>
          <label><input type="checkbox" checked={pinned} onChange={() => update({ pinned: !pinned })} />固定到首页</label>
          <button type="button" className={styles.primary} disabled={!settings.label.trim()} onClick={() => void save(view
            ? { action: 'update', id: view.id, baseVersion: view.version, settings }
            : { action: 'create', settings })}>{view ? '更新智能视图' : '保存为智能视图'}</button>
          {view && <button type="button" onClick={() => void save({
            action: 'remove', id: view.id, baseVersion: view.version,
          })}>移除视图</button>}
        </div>
      </>}
    </fieldset>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {active && <QueryResults key={signature} settings={settings} port={port} catalog={catalog} check={check}
      position={check ? initial?.position : undefined} linksReady={linksReady}
      update={update} open={(hit, position) => open({ settings, view, hit, position })} reasons={tags.map(tag => tag.label).join('、')} />}
    {location.tab === 'find' && active && <h3>原文和关联命中（单独检索）</h3>}
  </section>
}
