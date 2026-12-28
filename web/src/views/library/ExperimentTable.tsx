import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  classifyExperimentColumns,
  resolveRecordCellDisplayForColumn,
  type ClassifiedExperimentColumn,
  type ExperimentTableColumnDef,
  type FieldBadgeTone,
} from './smart-view-state.ts'
import type { LibraryRecordItem } from './types.ts'
import styles from './library.module.css'

export type ExperimentTableProps = {
  records: readonly LibraryRecordItem[]
  columnDefs?: readonly ExperimentTableColumnDef[] | undefined
  caption?: string | undefined
  selectedRecordId?: string | null | undefined
  focusSelected?: boolean
  /** Keep preset choices dynamic when new server pages can change classification. */
  dynamicPresets?: boolean
  showCommonColumns: boolean
  visibleColumnKeys: readonly string[] | null
  initialTableScrollLeft?: number | undefined
  initialTableScrollTop?: number | undefined
  restoreEpoch?: number | undefined
  disabled?: boolean | undefined
  columnsBusy?: boolean | undefined
  onToggleShowCommonColumns: (
    nextShowCommon: boolean,
    nextVisibleKeys: readonly string[],
  ) => void
  onChangeVisibleColumns: (
    nextVisibleKeys: readonly string[] | null,
    nextShowCommon: boolean,
  ) => void
  onOpenRecord?: ((record: LibraryRecordItem, trigger: HTMLButtonElement) => void) | undefined
  onTableScrollLeftChange?: ((scrollLeft: number) => void) | undefined
  onTableScrollTopChange?: ((scrollTop: number) => void) | undefined
}

function formatRecordDisplayName(record: Pick<LibraryRecordItem, 'code' | 'title'>): string {
  return record.code ? `${record.code} · ${record.title}` : record.title
}

function fieldStatusBadgeClass(tone: FieldBadgeTone): string {
  switch (tone) {
    case 'danger':
      return styles.badgeDanger ?? ''
    case 'warning':
      return styles.badgeWarning ?? ''
    case 'info':
      return styles.badgeInfo ?? ''
    case 'muted':
      return styles.badgeMuted ?? ''
    case 'confirmed':
      return styles.badgeSuccess ?? ''
    default:
      return ''
  }
}

export function ExperimentTable({
  records,
  columnDefs,
  caption = '实验表对照（差异列优先）',
  selectedRecordId = null,
  focusSelected = false,
  showCommonColumns,
  dynamicPresets = false,
  visibleColumnKeys,
  initialTableScrollLeft = 0,
  initialTableScrollTop = 0,
  restoreEpoch = 0,
  disabled = false,
  columnsBusy = false,
  onToggleShowCommonColumns,
  onChangeVisibleColumns,
  onOpenRecord,
  onTableScrollLeftChange,
  onTableScrollTopChange,
}: ExperimentTableProps) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const captionId = useId()
  const pickerPanelId = useId()
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const selectedTrigger = useRef<HTMLButtonElement>(null)
  const lastRestoredEpochRef = useRef<number>(-1)

  const classified = useMemo(
    () => classifyExperimentColumns(records, columnDefs),
    [records, columnDefs],
  )

  const displayedColumns: readonly ClassifiedExperimentColumn[] = useMemo(() => {
    if (visibleColumnKeys === null) {
      const commonShown = showCommonColumns
        ? classified.commonColumns
        : classified.commonColumns.filter((col) => col.alwaysVisible === true)
      return [...classified.differenceColumns, ...commonShown]
    }
    const allowed = new Set(visibleColumnKeys)
    return classified.allColumns.filter((col) => allowed.has(col.key))
  }, [classified, showCommonColumns, visibleColumnKeys])

  const displayedKeySet = useMemo(
    () => new Set(displayedColumns.map((col) => col.key)),
    [displayedColumns],
  )

  useLayoutEffect(() => {
    const el = tableScrollRef.current
    if (!el) return
    if (lastRestoredEpochRef.current === restoreEpoch) return
    lastRestoredEpochRef.current = restoreEpoch
    if (
      typeof initialTableScrollLeft === 'number' &&
      Number.isFinite(initialTableScrollLeft) &&
      initialTableScrollLeft >= 0
    ) {
      el.scrollLeft = initialTableScrollLeft
    }
    if (
      typeof initialTableScrollTop === 'number' &&
      Number.isFinite(initialTableScrollTop) &&
      initialTableScrollTop >= 0
    ) {
      el.scrollTop = initialTableScrollTop
    }
  }, [initialTableScrollLeft, initialTableScrollTop, restoreEpoch])

  useLayoutEffect(() => {
    const el = tableScrollRef.current
    const button = selectedTrigger.current
    if (!focusSelected || !el || !button) return
    // Reveal a moved row vertically, but never pan away from the user's data
    // columns when the browser aligns the sticky row header to scroll padding.
    const left = el.scrollLeft
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    if (el.scrollLeft !== left) el.scrollLeft = left
  }, [focusSelected, selectedRecordId, restoreEpoch])

  function handleStepHorizontalScroll(delta: number) {
    const el = tableScrollRef.current
    if (!el) return
    const nextLeft = Math.max(0, el.scrollLeft + delta)
    el.scrollLeft = nextLeft
    onTableScrollLeftChange?.(el.scrollLeft)
  }

  function handleToggleCommon() {
    if (columnsBusy) return
    const nextShow = !showCommonColumns
    const commonKeySet = new Set(classified.commonColumns.map((c) => c.key))
    let nextKeys: string[]
    if (visibleColumnKeys === null) {
      nextKeys = nextShow
        ? classified.allColumns.map((c) => c.key)
        : [
            ...classified.differenceColumns.map((c) => c.key),
            ...classified.commonColumns.filter((c) => c.alwaysVisible === true).map((c) => c.key),
          ]
    } else if (nextShow) {
      const merged = new Set([...displayedKeySet, ...commonKeySet])
      nextKeys = classified.allColumns.filter((c) => merged.has(c.key)).map((c) => c.key)
    } else {
      nextKeys = classified.allColumns
        .filter((c) => displayedKeySet.has(c.key) && (!commonKeySet.has(c.key) || c.alwaysVisible))
        .map((c) => c.key)
    }
    onToggleShowCommonColumns(nextShow, nextKeys)
  }

  function handleToggleSingleColumn(colKey: string) {
    if (columnsBusy) return
    const nextSet = new Set(displayedKeySet)
    if (nextSet.has(colKey)) {
      nextSet.delete(colKey)
    } else {
      nextSet.add(colKey)
    }
    const orderedKeys = classified.allColumns
      .filter((col) => nextSet.has(col.key))
      .map((col) => col.key)
    const allCommonShown =
      classified.commonColumns.length > 0 &&
      classified.commonColumns.every((col) => nextSet.has(col.key))
    onChangeVisibleColumns(orderedKeys, allCommonShown)
  }

  function handleOnlyDifferenceColumns() {
    if (columnsBusy) return
    onChangeVisibleColumns(
      dynamicPresets ? null : classified.differenceColumns.map((col) => col.key),
      false,
    )
  }

  function handleShowAllColumns() {
    if (columnsBusy) return
    onChangeVisibleColumns(
      dynamicPresets ? null : classified.allColumns.map((col) => col.key),
      true,
    )
  }

  function handleRestoreDefaultColumns() {
    if (columnsBusy) return
    onChangeVisibleColumns(null, false)
  }

  return (
    <div className={styles.tableSection} data-testid="experiment-table-section">
      <div className={styles.tableToolbar}>
        <div className={styles.tableToolbarMeta}>
          <span className={`${styles.badge} ${styles.badgePrimary}`}>
            差异列 {classified.differenceColumns.length}
          </span>
          <span className={styles.badge}>共同列 {classified.commonColumns.length}</span>
          <span className={styles.tableScrollHint}>
            聚焦表格区域后可用方向键横向滚动，首列记录标题保持固定
          </span>
        </div>

        <div className={styles.tableToolbarActions}>
          <button
            type="button"
            className={styles.secondaryBtn}
            aria-label="向左滚动表格列"
            onClick={() => handleStepHorizontalScroll(-200)}
          >
            左移列
          </button>
          <button
            type="button"
            className={styles.secondaryBtn}
            aria-label="向右滚动表格列"
            onClick={() => handleStepHorizontalScroll(200)}
          >
            右移列
          </button>
          {classified.allColumns.length > 0 ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              aria-expanded={pickerOpen}
              aria-controls={pickerPanelId}
              data-testid="column-picker-toggle"
              disabled={columnsBusy}
              onClick={() => setPickerOpen((prev) => !prev)}
            >
              调整显示列
            </button>
          ) : null}
        </div>
      </div>

      {classified.commonColumns.length > 0 ? (
        <div
          className={styles.commonSummaryStrip}
          data-testid="experiment-common-summary"
          aria-label="共同列摘要"
        >
          <div className={styles.commonSummaryContent}>
            <span className={styles.commonSummaryLabel}>共同条件（各行一致）：</span>
            <ul className={styles.commonSummaryList} role="list">
              {classified.commonColumns.map((col) => (
                <li key={col.key} className={styles.commonSummaryChip}>
                  <strong>{col.label}</strong>：{col.commonValueSummary}
                </li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            className={styles.secondaryBtn}
            aria-expanded={showCommonColumns}
            data-testid="toggle-common-columns-btn"
            disabled={columnsBusy}
            onClick={handleToggleCommon}
          >
            {showCommonColumns
              ? '收起共同列'
              : `展开共同列（${classified.commonColumns.length} 列）`}
          </button>
        </div>
      ) : null}

      {pickerOpen && classified.allColumns.length > 0 ? (
        <div
          id={pickerPanelId}
          className={styles.columnPickerPanel}
          data-testid="column-picker-panel"
          role="region"
          aria-label="自定义实验表显示列"
        >
          <div className={styles.columnPickerQuickActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={columnsBusy}
              onClick={handleOnlyDifferenceColumns}
            >
              仅看差异列
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={columnsBusy}
              onClick={handleShowAllColumns}
            >
              显示全部列
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={columnsBusy}
              onClick={handleRestoreDefaultColumns}
            >
              恢复默认
            </button>
          </div>

          <ul className={styles.columnPickerGrid} role="list">
            {classified.allColumns.map((col) => {
              const checked = displayedKeySet.has(col.key)
              return (
                <li key={col.key}>
                  <label className={styles.columnCheckboxLabel}>
                    <input
                      type="checkbox"
                      className={styles.columnCheckboxInput}
                      checked={checked}
                      disabled={columnsBusy}
                      onChange={() => handleToggleSingleColumn(col.key)}
                    />
                    <span className={styles.columnCheckboxText}>
                      <span>
                        {col.label}
                        {col.unit ? `（${col.unit}）` : ''}
                      </span>
                      <span
                        className={`${styles.badge} ${
                          col.role === 'difference' ? styles.badgePrimary : ''
                        }`}
                      >
                        {col.role === 'difference' ? '差异列' : '共同列'}
                      </span>
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      <div
        ref={tableScrollRef}
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className={styles.tableWrapper}
        data-testid="experiment-table-scroll"
        onScroll={(event) => {
          onTableScrollLeftChange?.(event.currentTarget.scrollLeft)
          onTableScrollTopChange?.(event.currentTarget.scrollTop)
        }}
      >
        <table className={styles.experimentTable}>
          <caption id={captionId} className={styles.tableCaption}>
            {caption}（共 {records.length} 条记录，当前显示 {displayedColumns.length} 个数据列）
          </caption>
          <thead>
            <tr>
              <th scope="col" className={styles.stickyCornerTh}>
                记录
              </th>
              {displayedColumns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  data-column-key={col.key}
                  data-column-role={col.role}
                  className={`${styles.tableColTh} ${
                    col.role === 'difference' ? styles.tableColThDiff : styles.tableColThCommon
                  }`}
                >
                  <span className={styles.tableColHeaderInner}>
                    <span>{col.label}</span>
                    {col.unit ? <span className={styles.tableColUnit}>{col.unit}</span> : null}
                    <span
                      className={`${styles.badge} ${
                        col.role === 'difference' ? styles.badgePrimary : ''
                      }`}
                    >
                      {col.role === 'difference' ? '差异' : '共同'}
                    </span>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {records.map((record) => {
              const isSelected = selectedRecordId === record.id
              const displayName = formatRecordDisplayName(record)
              return (
                <tr
                  key={record.id}
                  className={isSelected ? styles.tableRowSelected : undefined}
                  data-record-id={record.id}
                  data-selected={isSelected ? 'true' : 'false'}
                >
                  <th scope="row" className={styles.stickyRowTh}>
                    <div className={styles.stickyRowHeaderContent}>
                      <div className={styles.stickyRowMeta}>
                        {record.code ? (
                          <span className={`${styles.badge} ${styles.badgeCode}`}>
                            {record.code}
                          </span>
                        ) : null}
                        <span className={styles.stickyRowTitle}>{record.title}</span>
                      </div>
                      <button
                        type="button"
                        ref={isSelected ? selectedTrigger : undefined}
                        aria-current={isSelected ? 'true' : undefined}
                        className={styles.tableOpenBtn}
                        aria-label={`打开详情：${displayName}`}
                        disabled={!onOpenRecord || disabled}
                        onClick={(event) => onOpenRecord?.(record, event.currentTarget)}
                      >
                        打开详情
                      </button>
                    </div>
                  </th>

                  {displayedColumns.map((col) => {
                    const formatted = resolveRecordCellDisplayForColumn(record, col.key)
                    const valueDiffersFromStatus = formatted.text !== formatted.statusLabel
                    return (
                      <td
                        key={col.key}
                        className={`${styles.tableDataCell} ${
                          col.role === 'difference' ? styles.tableDataCellDiff : ''
                        }`}
                        data-column-key={col.key}
                        data-column-role={col.role}
                        data-field-status={formatted.status}
                        data-explicit-zero={formatted.isExplicitZero ? 'true' : undefined}
                        data-duplicate-key-ambiguous={
                          formatted.isDuplicateKeyAmbiguous ? 'true' : undefined
                        }
                      >
                        <div className={styles.tableCellInner}>
                          {formatted.showStatusBadge ? (
                            valueDiffersFromStatus ? (
                              <>
                                <span className={styles.tableCellValue}>{formatted.text}</span>
                                <span
                                  className={`${styles.badge} ${fieldStatusBadgeClass(
                                    formatted.badgeTone,
                                  )}`}
                                >
                                  {formatted.statusLabel}
                                </span>
                              </>
                            ) : (
                              <span
                                className={`${styles.badge} ${fieldStatusBadgeClass(
                                  formatted.badgeTone,
                                )}`}
                              >
                                {formatted.statusLabel}
                              </span>
                            )
                          ) : (
                            <span className={styles.tableCellValue}>{formatted.text}</span>
                          )}
                          {formatted.note ? (
                            <span className={styles.tableCellNote}>{formatted.note}</span>
                          ) : null}
                        </div>
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {classified.allColumns.length > 0 && displayedColumns.length === 0 ? (
        <p className={styles.emptyNote} role="status">
          当前未勾选任何实验数据列，可在上方“调整显示列”中勾选需要对比的字段或点击“恢复默认”。
        </p>
      ) : null}
    </div>
  )
}
