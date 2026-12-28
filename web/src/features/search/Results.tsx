import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { StructuredHit } from '../../../../contracts/structured-search.ts'
import type { ViewSettings } from '../../../../contracts/structured-views.ts'
import { formatFindExecution } from '../../views/find/find-state.ts'
import { ExperimentTable } from '../../views/library/ExperimentTable.tsx'
import type { LibraryRecordItem } from '../../views/library/types.ts'
import { detectionLabels, statusLabels } from './criteria.ts'
import type { ResultPosition } from './SearchProvider.tsx'
import styles from './search.module.css'

function display(row: StructuredHit) {
  const v = row.value
  return v ? [v.label, v.raw, v.unit, detectionLabels[v.detection], statusLabels[v.status],
    v.timepoint, v.reference].filter(Boolean).join(' · ') : ''
}

function tableItem(row: StructuredHit): LibraryRecordItem {
  const { recordId, title, kind, execution, filing, occurred, modifiedAt, sourceCount, runId, value } = row
  const status = !value ? 'missing' : value.status === 'confirmed' || value.status === 'planned' ||
    value.status === 'disputed' ? value.status : 'pending'
  const detection = value?.detection
  const reading = value?.raw ?? (detection && detection !== 'quantified' ? detectionLabels[detection] : null)
  const readingStatus = status === 'confirmed' && (detection === 'not_detected' || detection === 'below_loq')
    ? detection : status
  return {
    id: recordId, title: title || '未命名记录', kind, execution, filing, occurred, updatedAt: modifiedAt,
    folderIds: [], folderLabels: [], sourceCount, runId,
    fields: [
      { key: 'reading', label: value?.label ?? '字段', value: reading, unit: value?.unit, status: readingStatus },
      { key: 'state', status, label: '值状态', value: value ? statusLabels[value.status] + ' · ' + detectionLabels[value.detection] : null },
      { key: 'reference', status, label: '参比', value: value?.reference ?? null },
      { key: 'timepoint', status, label: '时点', value: value?.timepoint ?? null },
      { key: 'reason', status: 'confirmed', label: '关键词命中', value: row.keywordReason ?? null },
      { key: 'files', status: 'confirmed', label: '记录关联来源', value: row.sources.map(source => source.label).join('、') || null },
    ],
  }
}

export function pagePosition(button: HTMLButtonElement) {
  const root = document.scrollingElement ?? document.documentElement
  return { scrollTop: root.scrollTop, top: button.getBoundingClientRect().top }
}

export function restorePagePosition(button: Element, anchor: ReturnType<typeof pagePosition>) {
  const root = document.scrollingElement ?? document.documentElement
  const rect = button.getBoundingClientRect()
  const top = rect.top + root.scrollTop - anchor.scrollTop
  if (Math.abs(top - anchor.top) > 1 || top < 0 || top + rect.height > window.innerHeight) return false
  root.scrollTop = anchor.scrollTop
  return true
}

export function Results({ rows, settings, selected, scroll, anchor, linksReady, update, open, source }: {
  rows: StructuredHit[], settings: ViewSettings, update: (change: Partial<ViewSettings>) => void,
  selected: string | undefined, scroll: RefObject<{ left: number, top: number }>, anchor: ResultPosition['anchor'],
  linksReady: boolean,
  open: (row: StructuredHit, button: HTMLButtonElement) => void,
  source: (row: StructuredHit, index: number, trigger: HTMLButtonElement) => void,
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const previous = useRef(settings.presentation)
  const pending = useRef<{ button: Element, scrollTop: number } | null>(null)
  const focus = anchor?.presentation === settings.presentation || previous.current !== settings.presentation
  useLayoutEffect(() => {
    pending.current = null
    const switched = previous.current !== settings.presentation
    previous.current = settings.presentation
    if (!focus || !selected) return
    if (trigger.current) {
      trigger.current.focus({ preventScroll: true })
      trigger.current.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    }
    // ExperimentTable has already focused and revealed the row. Keep its inner
    // scroll and use nearest placement if the result moved or no longer fits.
    const button = document.activeElement
    if (switched || !anchor || !button || button.closest('[data-record-id]')?.getAttribute('data-record-id') !== selected) return
    if (!restorePagePosition(button, anchor)) {
      pending.current = { button, scrollTop: (document.scrollingElement ?? document.documentElement).scrollTop }
    }
  }, [selected, settings.presentation, focus, anchor])
  // Saved views can fill the space above the results after they take focus.
  // Recheck geometry once, without refocusing or undoing a user's scroll.
  useLayoutEffect(() => {
    if (!linksReady) return
    const attempt = pending.current
    pending.current = null
    if (anchor && attempt && document.activeElement === attempt.button &&
        (document.scrollingElement ?? document.documentElement).scrollTop === attempt.scrollTop) {
      restorePagePosition(attempt.button, anchor)
    }
  }, [linksReady, anchor])
  if (settings.presentation === 'table') {
    const columns = (keys: readonly string[] | null, showCommon: boolean) =>
      update({ columns: keys ? [...keys] : null, showCommon })
    return <ExperimentTable dynamicPresets records={rows.map(tableItem)} caption="当前加载的实验记录 · 差异列优先"
      selectedRecordId={selected} focusSelected={focus}
      initialTableScrollLeft={scroll.current.left} initialTableScrollTop={scroll.current.top}
      onTableScrollLeftChange={left => { scroll.current.left = left }}
      onTableScrollTopChange={top => { scroll.current.top = top }}
      visibleColumnKeys={settings.columns} showCommonColumns={settings.showCommon}
      onChangeVisibleColumns={columns} onToggleShowCommonColumns={(show, keys) =>
        columns(settings.columns === null ? null : keys, show)}
      onOpenRecord={(item, button) => open(rows.find(row => row.recordId === item.id)!, button)} />
  }
  return <ul className={styles.cards}>{rows.map(row => <li key={row.recordId} data-record-id={row.recordId}>
    <button type="button" ref={row.recordId === selected ? trigger : undefined}
      aria-current={row.recordId === selected ? 'true' : undefined} className={styles.title}
      onClick={event => open(row, event.currentTarget)}>{row.title || '未命名记录'}</button>
    <div>{formatFindExecution(row.execution)} · 第 {row.version} 版
      {row.keywordReason && ' · ' + row.keywordReason + '命中'}</div>
    {row.value && <strong>{row.value.measurementId ? '测量读数' : '记录字段'} · {display(row)}</strong>}
    {row.sources.length > 0 && <div className={styles.row}>记录关联来源
      {row.sources.map((item, i) => <button key={i} type="button" data-source-index={i}
        onClick={event => source(row, i, event.currentTarget)}>
        {item.kind === 'text' ? '原文' : '文件'} · {item.label} · 第 {item.version} 版
      </button>)}
      {row.sourceCount > row.sources.length && <span>已列出前 {row.sources.length} 项，共 {row.sourceCount} 项</span>}
    </div>}
  </li>)}</ul>
}
