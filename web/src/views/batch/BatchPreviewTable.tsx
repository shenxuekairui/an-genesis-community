import { Fragment, memo, type ClipboardEvent } from 'react'
import { cellCoordKey, type ParsedTable, type RowIntentImportPlan } from '../../../../modules/ingest/index.ts'
import { rowExceptionKey } from './batch-state.ts'
import styles from './batch.module.css'

type BatchPreviewTableProps = {
  readonly tableHeadingId: string
  readonly idPrefix: string
  readonly parsed: ParsedTable
  readonly plan: RowIntentImportPlan
  readonly submittableCount: number
  readonly normalizedColumnHeaders: readonly string[]
  readonly rawEmpty: boolean
  readonly committedRowNumbers: ReadonlySet<number>
  readonly selectedRowNumbers: ReadonlySet<number>
  readonly exceptions: ReadonlySet<string>
  readonly explicitClears: ReadonlySet<string>
  readonly confirmedExecRows: ReadonlySet<number>
  readonly plannedToExecutionMode: boolean
  readonly readOnly: boolean
  readonly isSubmitting: boolean
  readonly isUndoing: boolean
  readonly requiresNewBatchConfirm: boolean
  readonly repairingRow: number | null
  readonly repairDraftLine: string
  readonly repairError: string | null
  readonly onRowSelectionToggle: (rowNumber: number, valid: boolean) => void
  readonly onExecutionConfirmToggle: (rowNumber: number) => void
  readonly onCellEdit: (
    rowNumber: number,
    column: number,
    header: string,
    nextValue: string,
  ) => void
  readonly onCellPaste: (event: ClipboardEvent<HTMLInputElement>) => void
  readonly onCellClearToggle: (rowNumber: number, column: number, header: string) => void
  readonly onOpenRowRepair: (rowNumber: number) => void
  readonly onApplyRowRepair: (rowNumber: number) => void
  readonly onRepairDraftChange: (nextDraft: string) => void
  readonly onCancelRowRepair: () => void
}

export const BatchPreviewTable = memo(function BatchPreviewTable({
  tableHeadingId,
  idPrefix,
  parsed,
  plan,
  submittableCount,
  normalizedColumnHeaders,
  rawEmpty,
  committedRowNumbers,
  selectedRowNumbers,
  exceptions,
  explicitClears,
  confirmedExecRows,
  plannedToExecutionMode,
  readOnly,
  isSubmitting,
  isUndoing,
  requiresNewBatchConfirm,
  repairingRow,
  repairDraftLine,
  repairError,
  onRowSelectionToggle,
  onExecutionConfirmToggle,
  onCellEdit,
  onCellPaste,
  onCellClearToggle,
  onOpenRowRepair,
  onApplyRowRepair,
  onRepairDraftChange,
  onCancelRowRepair,
}: BatchPreviewTableProps) {
  return (
    <div
      data-testid="batch-table-scroll"
      className={styles.tableScroll}
      tabIndex={0}
      role="region"
      aria-labelledby={tableHeadingId}
    >
      {parsed.columns.length === 0 ? (
        <div className={styles.emptyTableBox}>
          {rawEmpty
            ? '尚未粘贴表格数据。请在上方粘贴 TSV / CSV / Markdown 表格后预览每一行。'
            : '当前表格存在表头或上限错误，暂无可预览数据行；原始文本已保留在上方。'}
        </div>
      ) : (
        <table className={styles.table}>
          <caption className={styles.tableCaption}>
            共 {plan.counts.totalDataRows} 条数据行（有效 {plan.counts.validRows} 条，无效{' '}
            {plan.counts.invalidRows} 条，已选待提交 {requiresNewBatchConfirm ? 0 : submittableCount}{' '}
            条）
          </caption>
          <thead>
            <tr>
              <th scope="col" className={`${styles.th} ${styles.stickyCorner}`}>
                行号 / 选择
              </th>
              {parsed.columns.map((col, colIdx) => {
                const colNumber = colIdx + 1
                const headerText = col.text.trim() === '' ? `第 ${colNumber} 列` : col.text
                return (
                  <th
                    key={`col-${colNumber}`}
                    scope="col"
                    className={`${styles.th} ${styles.stickyHeader}`}
                  >
                    {headerText}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {plan.rows.map((plannedRow) => {
              const rowNumber = plannedRow.rowNumber
              const rawRow = parsed.rows[rowNumber - 2] ?? []
              const isCommitted = !requiresNewBatchConfirm && committedRowNumbers.has(rowNumber)
              const isSelected =
                !requiresNewBatchConfirm &&
                !isCommitted &&
                plannedRow.valid &&
                selectedRowNumbers.has(rowNumber)
              const isRepairOpen = !requiresNewBatchConfirm && repairingRow === rowNumber
              const rowClassName = !plannedRow.valid
                ? styles.rowInvalid
                : isCommitted
                  ? styles.rowCommitted
                  : undefined

              return (
                <Fragment key={`row-group-${rowNumber}`}>
                  <tr
                    data-testid={`batch-row-${rowNumber}`}
                    className={rowClassName}
                    aria-invalid={!plannedRow.valid ? 'true' : undefined}
                  >
                    <th
                      scope="row"
                      className={`${styles.rowHeader} ${styles.stickyRowHeader}`}
                    >
                      <div className={styles.rowHeaderStack}>
                        <div className={styles.rowNumberLine}>
                          <input
                            type="checkbox"
                            data-testid={`batch-row-select-${rowNumber}`}
                            className={styles.nativeCheckbox}
                            aria-label={`选择第 ${rowNumber} 行`}
                            checked={isSelected}
                            disabled={
                              readOnly ||
                              isSubmitting ||
                              isUndoing ||
                              requiresNewBatchConfirm ||
                              !plannedRow.valid ||
                              isCommitted
                            }
                            onChange={() => onRowSelectionToggle(rowNumber, plannedRow.valid)}
                          />
                          <span>第 {rowNumber} 行</span>
                        </div>

                        {isCommitted && (
                          <span className={`${styles.badge} ${styles.badgeSuccess}`}>已提交</span>
                        )}

                        {!plannedRow.valid && (
                          <>
                            <span className={`${styles.badge} ${styles.badgeDanger}`}>
                              无效行（不可提交）
                            </span>
                            {plannedRow.errors.map((err, errIdx) => (
                              <span
                                key={`err-${rowNumber}-${errIdx}`}
                                className={`${styles.badge} ${styles.badgeDanger}`}
                              >
                                ({err.row},{err.column}) {err.message}
                              </span>
                            ))}
                            <button
                              type="button"
                              data-testid={`batch-fix-row-btn-${rowNumber}`}
                              className={styles.dangerOutlineBtn}
                              disabled={
                                readOnly || isSubmitting || isUndoing || requiresNewBatchConfirm
                              }
                              onClick={() => onOpenRowRepair(rowNumber)}
                            >
                              {isRepairOpen ? '收起修正' : '修正此行'}
                            </button>
                          </>
                        )}

                        {plannedRow.warnings.length > 0 && (
                          <span className={`${styles.badge} ${styles.badgeWarning}`}>
                            公式提示（纯文本）
                          </span>
                        )}

                        {plannedToExecutionMode &&
                          plannedRow.valid &&
                          !isCommitted &&
                          !requiresNewBatchConfirm && (
                            <label className={styles.checkboxLabel}>
                              <input
                                type="checkbox"
                                data-testid={`batch-row-confirm-exec-${rowNumber}`}
                                className={styles.nativeCheckbox}
                                checked={confirmedExecRows.has(rowNumber)}
                                disabled={readOnly || isSubmitting || isUndoing}
                                onChange={() => onExecutionConfirmToggle(rowNumber)}
                              />
                              <span>确认转为已执行</span>
                            </label>
                          )}
                      </div>
                    </th>

                    {parsed.columns.map((col, colIdx) => {
                      const colNumber = colIdx + 1
                      const header = normalizedColumnHeaders[colIdx] ?? ''
                      const headerDisplay =
                        col.text.trim() === '' ? `第 ${colNumber} 列` : col.text
                      const cell = rawRow[colIdx]
                      const coord = cellCoordKey(rowNumber, colNumber)
                      const isExplicitClear = !requiresNewBatchConfirm && explicitClears.has(coord)
                      const isException =
                        !requiresNewBatchConfirm &&
                        header !== '' &&
                        exceptions.has(rowExceptionKey(rowNumber, header))
                      const cellWarning = plannedRow.warnings.find((w) => w.column === colNumber)

                      if (!plannedRow.valid) {
                        return (
                          <td key={`cell-${rowNumber}-${colNumber}`} className={styles.td}>
                            {cell !== undefined ? (
                              <span className={styles.cellReadonlyValue}>
                                {cell.blank ? '（空）' : cell.text}
                              </span>
                            ) : (
                              <span className={styles.missingCellTag}>
                                缺失第 {colNumber} 列
                              </span>
                            )}
                          </td>
                        )
                      }

                      return (
                        <td key={`cell-${rowNumber}-${colNumber}`} className={styles.td}>
                          <div className={styles.cellEditor}>
                            <input
                              type="text"
                              data-testid={`batch-cell-input-${rowNumber}-${colNumber}`}
                              className={`${styles.cellInput} ${
                                isExplicitClear
                                  ? styles.cellInputCleared
                                  : isException
                                    ? styles.cellInputException
                                    : ''
                              }`}
                              aria-label={`第 ${rowNumber} 行 ${headerDisplay}`}
                              value={isExplicitClear ? '' : (cell?.text ?? '')}
                              disabled={
                                readOnly ||
                                isSubmitting ||
                                isUndoing ||
                                requiresNewBatchConfirm ||
                                isCommitted
                              }
                              placeholder={isExplicitClear ? '已标记显式清空' : '留空保持原值'}
                              onPaste={onCellPaste}
                              onChange={(event) =>
                                onCellEdit(rowNumber, colNumber, header, event.target.value)
                              }
                            />
                            <div className={styles.cellMetaRow}>
                              <div>
                                {isException && (
                                  <span className={`${styles.badge} ${styles.badgeWarning}`}>
                                    单行例外
                                  </span>
                                )}
                                {isExplicitClear && (
                                  <span className={`${styles.badge} ${styles.badgeDanger}`}>
                                    显式清空
                                  </span>
                                )}
                                {cellWarning !== undefined && (
                                  <span className={`${styles.badge} ${styles.badgeWarning}`}>
                                    纯文本公式
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                data-testid={`batch-cell-clear-${rowNumber}-${colNumber}`}
                                aria-pressed={isExplicitClear}
                                aria-label={`显式清空第 ${rowNumber} 行 ${headerDisplay}`}
                                className={`${styles.cellClearBtn} ${
                                  isExplicitClear ? styles.cellClearBtnActive : ''
                                }`}
                                disabled={
                                  readOnly ||
                                  isSubmitting ||
                                  isUndoing ||
                                  requiresNewBatchConfirm ||
                                  isCommitted
                                }
                                onClick={() => onCellClearToggle(rowNumber, colNumber, header)}
                              >
                                {isExplicitClear ? '已标记清空' : '清空'}
                              </button>
                            </div>
                          </div>
                        </td>
                      )
                    })}
                  </tr>

                  {!plannedRow.valid && isRepairOpen && (
                    <tr key={`row-repair-${rowNumber}`}>
                      <td colSpan={parsed.columns.length + 1} className={styles.repairRowCell}>
                        <div className={styles.repairPanel}>
                          <label
                            htmlFor={`${idPrefix}-fix-input-${rowNumber}`}
                            className={styles.label}
                          >
                            行内修正第 {rowNumber} 行（期望 {parsed.columns.length} 列：
                            {parsed.columns
                              .map((c, idx) =>
                                c.text.trim() === '' ? `列${idx + 1}` : c.text.trim(),
                              )
                              .join(' / ')}
                            ）
                          </label>
                          <textarea
                            id={`${idPrefix}-fix-input-${rowNumber}`}
                            data-testid={`batch-fix-row-input-${rowNumber}`}
                            className={styles.repairInput}
                            value={repairDraftLine}
                            disabled={readOnly || isSubmitting || isUndoing}
                            aria-invalid={repairError !== null ? 'true' : 'false'}
                            aria-describedby={
                              repairError !== null
                                ? `${idPrefix}-fix-error-${rowNumber}`
                                : undefined
                            }
                            spellCheck={false}
                            onChange={(event) => onRepairDraftChange(event.target.value)}
                          />
                          {repairError !== null && (
                            <p
                              id={`${idPrefix}-fix-error-${rowNumber}`}
                              role="alert"
                              data-testid={`batch-fix-row-error-${rowNumber}`}
                              className={styles.repairError}
                            >
                              {repairError}
                            </p>
                          )}
                          <div className={styles.repairActions}>
                            <button
                              type="button"
                              data-testid={`batch-fix-row-apply-${rowNumber}`}
                              className={styles.primaryBtn}
                              disabled={readOnly || isSubmitting || isUndoing}
                              onClick={() => onApplyRowRepair(rowNumber)}
                            >
                              应用行内修正
                            </button>
                            <button
                              type="button"
                              className={styles.secondaryBtn}
                              disabled={isSubmitting || isUndoing}
                              onClick={onCancelRowRepair}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
})
