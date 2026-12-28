import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { RecordKind } from '../../../../contracts/records.ts'
import {
  buildPendingRevisionSubmission,
  buildThreeWayRevisionDiff,
  type FieldResolutionChoice,
  type PendingRevisionSubmissionResult,
  type RevisionDiffFieldKey,
  type SubsequentRevisionSummary,
  type TextDiffHunk,
  type ThreeWayFieldStatus,
} from '../../../../modules/evidence/index.ts'
import { Dialog } from '../../ui/index.ts'
import { buildActiveConflictSignature } from './revision-controller.ts'
import type { ActiveRevisionConflict } from './types.ts'
import styles from './revisions.module.css'

export type RevisionDiffPanelProps = {
  readonly recordKind: RecordKind
  readonly committedVersion: number
  readonly revisions: readonly SubsequentRevisionSummary[]
  readonly activeConflict: ActiveRevisionConflict | null
  readonly pendingNewerConflict: ActiveRevisionConflict | null
  readonly supersededByVersion?: number | null | undefined
  readonly fieldChoices: Readonly<Partial<Record<RevisionDiffFieldKey, FieldResolutionChoice>>>
  readonly customTexts: Readonly<Partial<Record<RevisionDiffFieldKey, string>>>
  readonly confirmExecution: boolean
  readonly auditReason: string
  readonly readOnly: boolean
  readonly offline: boolean
  readonly canPatch: boolean
  readonly canCreate: boolean
  readonly submitting: boolean
  readonly errorMessage: string | null
  readonly statusNotice: string | null
  readonly onChangeFieldChoice: (
    key: RevisionDiffFieldKey,
    choice: FieldResolutionChoice,
  ) => void
  readonly onChangeCustomText: (key: RevisionDiffFieldKey, text: string) => void
  readonly onChangeConfirmExecution: (checked: boolean) => void
  readonly onChangeAuditReason: (reason: string) => void
  readonly onLoadPendingNewerConflict: () => void
  readonly onSubmitSubmission: (
    submission: Extract<PendingRevisionSubmissionResult, { ok: true }>,
  ) => void
  readonly onValidationError: (message: string) => void
}

function statusLabel(status: ThreeWayFieldStatus): string {
  switch (status) {
    case 'unchanged':
      return '无变化'
    case 'local_only':
      return '仅本机修改'
    case 'remote_only':
      return '仅服务器修改'
    case 'converged':
      return '双方一致'
    case 'conflict':
      return '三方冲突（须显式裁决）'
    case 'missing_base_diff':
      return '缺少基线差异（须显式裁决）'
  }
}

function renderHunks(hunks: readonly TextDiffHunk[] | undefined) {
  if (!hunks || hunks.length === 0) return <span>（无字符差异）</span>
  return hunks.map((hunk, idx) => {
    if (hunk.kind === 'removed') {
      return (
        <del key={idx} className={styles.hunkRemoved}>
          -{hunk.text}
        </del>
      )
    }
    if (hunk.kind === 'added') {
      return (
        <ins key={idx} className={styles.hunkAdded}>
          +{hunk.text}
        </ins>
      )
    }
    return <span key={idx}>{hunk.text}</span>
  })
}

export function RevisionDiffPanel({
  recordKind,
  committedVersion,
  revisions,
  activeConflict,
  pendingNewerConflict,
  supersededByVersion = null,
  fieldChoices,
  customTexts,
  confirmExecution,
  auditReason,
  readOnly,
  offline,
  canPatch,
  canCreate,
  submitting,
  errorMessage,
  statusNotice,
  onChangeFieldChoice,
  onChangeCustomText,
  onChangeConfirmExecution,
  onChangeAuditReason,
  onLoadPendingNewerConflict,
  onSubmitSubmission,
  onValidationError,
}: RevisionDiffPanelProps) {
  const baseId = useId()
  const staleBlocked = pendingNewerConflict !== null || supersededByVersion !== null
  const conflictRenderKey = buildActiveConflictSignature(activeConflict)
  const [adoptDialogKey, setAdoptDialogKey] = useState<string | null>(null)
  const adoptDialogOpen =
    !staleBlocked && adoptDialogKey !== null && adoptDialogKey === conflictRenderKey
  const adoptTriggerRef = useRef<HTMLButtonElement>(null)
  const cancelAdoptBtnRef = useRef<HTMLButtonElement>(null)
  const historyHeadingRef = useRef<HTMLHeadingElement>(null)
  const focusHistoryAfterAdoptRef = useRef(false)

  useEffect(() => {
    if (!activeConflict && focusHistoryAfterAdoptRef.current) {
      focusHistoryAfterAdoptRef.current = false
      historyHeadingRef.current?.focus()
    }
  }, [activeConflict])

  const diffResult = useMemo(() => {
    if (!activeConflict) return null
    return buildThreeWayRevisionDiff({
      recordId: activeConflict.recordId,
      recordKind,
      baseVersion: activeConflict.baseVersion,
      currentVersion: activeConflict.currentVersion,
      base: activeConflict.base,
      local: activeConflict.local,
      current: activeConflict.current,
      subsequentRevisions: activeConflict.subsequentRevisions ?? revisions,
    })
  }, [activeConflict, recordKind, revisions])

  const unresolvedConflictKeys = useMemo(() => {
    if (!diffResult || !diffResult.ok) return [] as readonly RevisionDiffFieldKey[]
    return diffResult.conflictKeys.filter((key) => fieldChoices[key] === undefined)
  }, [diffResult, fieldChoices])

  const mergeNeedsConfirmExecution = useMemo(() => {
    if (!diffResult || !diffResult.ok) return false
    if (recordKind !== 'experiment' && recordKind !== 'plan') return false
    const execField = diffResult.fields.find((f) => f.key === 'execution')
    const chosen = fieldChoices.execution ?? execField?.defaultChoice ?? 'server'
    const nextExec = chosen === 'local' ? diffResult.local.execution : diffResult.current.execution
    const prevExec = diffResult.current.execution
    return (
      (prevExec === 'draft' || prevExec === 'planned') &&
      (nextExec === 'running' || nextExec === 'ended' || nextExec === 'aborted')
    )
  }, [diffResult, recordKind, fieldChoices.execution])

  const saveAsNewNeedsConfirmExecution = useMemo(() => {
    if (!diffResult || !diffResult.ok || !canCreate) return false
    if (recordKind !== 'experiment' && recordKind !== 'plan') return false
    const localExec = diffResult.local.execution
    return localExec === 'running' || localExec === 'ended' || localExec === 'aborted'
  }, [diffResult, canCreate, recordKind])

  const executionNeedsConfirm = mergeNeedsConfirmExecution || saveAsNewNeedsConfirmExecution

  const handleMergeSubmit = () => {
    if (!diffResult || !diffResult.ok) return
    if (staleBlocked) {
      onValidationError('服务器已出现更新修订版本，请先载入最新差异后再提交。')
      return
    }
    const built = buildPendingRevisionSubmission(diffResult, {
      strategy: 'merge_selected',
      fieldChoices,
      customTexts,
      confirmExecution,
      reason: auditReason,
    })
    if (!built.ok) {
      onValidationError(built.message)
      return
    }
    onSubmitSubmission(built)
  }

  const handleSaveAsNew = () => {
    if (!diffResult || !diffResult.ok) return
    const built = buildPendingRevisionSubmission(diffResult, {
      strategy: 'save_as_new',
      confirmExecution,
      reason: auditReason,
    })
    if (!built.ok) {
      onValidationError(built.message)
      return
    }
    onSubmitSubmission(built)
  }

  const handleConfirmAdoptServer = () => {
    setAdoptDialogKey(null)
    if (!diffResult || !diffResult.ok) return
    if (staleBlocked) {
      onValidationError('服务器已出现更新修订版本，禁止采用过期版本，请先载入最新差异。')
      return
    }
    const built = buildPendingRevisionSubmission(diffResult, {
      strategy: 'adopt_server',
    })
    if (!built.ok) {
      onValidationError(built.message)
      return
    }
    focusHistoryAfterAdoptRef.current = true
    onSubmitSubmission(built)
  }

  return (
    <div className={styles.panelStack} data-panel="revision-diff">
      {errorMessage && (
        <div className={styles.alert} role="alert" data-testid="revision-error-alert">
          {errorMessage}
        </div>
      )}
      {statusNotice && (
        <div className={styles.noticeSuccess} role="status" data-testid="revision-status-notice">
          {statusNotice}
        </div>
      )}

      {!activeConflict ? (
        <section className={styles.card} aria-labelledby={`${baseId}-history-heading`}>
          <h2
            ref={historyHeadingRef}
            tabIndex={-1}
            id={`${baseId}-history-heading`}
            className={styles.sectionHeading}
          >
            修订历史（当前已确认 v{committedVersion}）
          </h2>
          <p className={styles.helperText}>
            当前无未解决的版本冲突。所有修订按版本号顺序留痕，不覆写既有原件与运行事件。
          </p>
          {revisions.length === 0 ? (
            <div className={styles.noticeInfo}>尚无后续修订记录。</div>
          ) : (
            <ol className={styles.timelineList} data-testid="revision-history-list">
              {revisions.map((rev) => (
                <li key={rev.revisionId} className={styles.timelineItem}>
                  <strong>
                    v{rev.version} · {rev.authorLabel}（{rev.action}）
                  </strong>
                  <span className={styles.monoMeta}>{rev.createdAt}</span>
                  {rev.reason ? <span>说明：{rev.reason}</span> : null}
                </li>
              ))}
            </ol>
          )}
        </section>
      ) : !diffResult || !diffResult.ok ? (
        <div className={styles.alert} role="alert" data-testid="diff-invalid-alert">
          {diffResult ? diffResult.message : '无法构建三方修订差异。'}
        </div>
      ) : (
        <>
          <section className={styles.card} aria-labelledby={`${baseId}-conflict-heading`}>
            <div className={styles.headerTop}>
              <div className={styles.titleGroup}>
                <h2 id={`${baseId}-conflict-heading`} className={styles.sectionHeading}>
                  三方修订差异核对（基线 v{diffResult.baseVersion} → 服务器当前 v
                  {diffResult.currentVersion}）
                </h2>
                <p className={styles.helperText}>
                  系统已完整保留双方修改，禁止静默自动覆盖任何冲突字段；请逐项明确选择后再提交。
                </p>
              </div>
              <div className={styles.badgeRow}>
                <span
                  className={`${styles.badge} ${
                    unresolvedConflictKeys.length > 0 ? styles.badgeAmber : styles.badgeSuccess
                  }`}
                  data-testid="unresolved-conflict-count"
                >
                  {unresolvedConflictKeys.length > 0
                    ? `未裁决冲突 ${unresolvedConflictKeys.length} 项`
                    : '冲突已全部裁决'}
                </span>
                {diffResult.preservedRunId && (
                  <span className={`${styles.badge} ${styles.badgeRef}`} data-testid="preserved-run-badge">
                    受保护 runId {diffResult.preservedRunId.slice(0, 8)}… · 追加事件{' '}
                    {diffResult.preservedEventCount} 条
                  </span>
                )}
              </div>
            </div>

            {!diffResult.hasBaseSnapshot && (
              <div className={styles.noticeAmber} role="status" data-testid="missing-base-notice">
                服务器未提供基线 v{diffResult.baseVersion} 快照；所有本机与服务器存在差异的字段均已标为须显式裁决，绝不自动覆盖。
              </div>
            )}

            {pendingNewerConflict && (
              <div className={styles.alert} role="alert" data-testid="stale-conflict-alert">
                <strong>
                  服务器已出现更新修订 v{pendingNewerConflict.currentVersion}（当前对比基线 v
                  {diffResult.currentVersion} 已过期）
                </strong>
                <span>
                  为防止覆盖他人最新提交，已阻断基于 v{diffResult.currentVersion}{' '}
                  的写入，并完整保留您已填写的合并文本与选择。请先载入 v
                  {pendingNewerConflict.currentVersion} 差异核对后再提交。
                </span>
                <div className={styles.actionRow}>
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    data-testid="load-newer-conflict-btn"
                    onClick={onLoadPendingNewerConflict}
                  >
                    载入最新 v{pendingNewerConflict.currentVersion} 差异（保留合并文本）
                  </button>
                </div>
              </div>
            )}

            {!pendingNewerConflict && supersededByVersion !== null && (
              <div className={styles.alert} role="alert" data-testid="stale-version-alert">
                <strong>
                  记录已推进至更新版本 v{supersededByVersion}（当前冲突对比基线 v
                  {diffResult.currentVersion} 已过期）
                </strong>
                <span>
                  为防止回退或覆写服务器高版本，已阻断采用旧版 v{diffResult.currentVersion}{' '}
                  及基于旧版提交，并完整保留您的合并文本；请刷新获取 v{supersededByVersion}{' '}
                  最新差异后再处理。
                </span>
              </div>
            )}

            {diffResult.subsequentRevisions.length > 0 && (
              <div className={styles.panelStack}>
                <h3 className={styles.label}>
                  基线 v{diffResult.baseVersion} 之后的后续修订（共{' '}
                  {diffResult.subsequentRevisions.length} 次）
                </h3>
                <ol className={styles.timelineList} data-testid="subsequent-revisions-list">
                  {diffResult.subsequentRevisions.map((rev) => (
                    <li key={rev.revisionId} className={styles.timelineItem}>
                      <strong>
                        v{rev.version} · {rev.authorLabel}（{rev.action}）
                      </strong>
                      <span className={styles.monoMeta}>{rev.createdAt}</span>
                      {rev.reason ? <span>修订说明：{rev.reason}</span> : null}
                    </li>
                  ))}
                </ol>
              </div>
            )}

            <div className={styles.panelStack} data-testid="three-way-fields-list">
              {diffResult.changedFields.map((field) => {
                const selectedChoice = fieldChoices[field.key]
                const effectiveChoice = selectedChoice ?? field.defaultChoice
                const isUnresolved = field.requiresExplicitChoice && selectedChoice === undefined

                return (
                  <article
                    key={field.key}
                    className={`${styles.diffFieldCard} ${
                      field.requiresExplicitChoice ? styles.diffFieldConflict : ''
                    }`}
                    data-diff-field={field.key}
                    data-diff-status={field.status}
                    data-unresolved={isUnresolved ? 'true' : 'false'}
                  >
                    <div className={styles.evidenceCardHeader}>
                      <strong>{field.label}</strong>
                      <span
                        className={`${styles.badge} ${
                          isUnresolved
                            ? styles.badgeAmber
                            : field.requiresExplicitChoice
                              ? styles.badgeSuccess
                              : styles.badgeRef
                        }`}
                      >
                        {statusLabel(field.status)}
                      </span>
                    </div>

                    <div className={styles.threeColCompare}>
                      <div className={styles.comparePane}>
                        <p className={styles.comparePaneTitle}>基线 v{diffResult.baseVersion}</p>
                        <p className={styles.comparePaneBody}>{field.baseDisplay}</p>
                      </div>
                      <div className={styles.comparePane}>
                        <p className={styles.comparePaneTitle}>本机修改</p>
                        <p className={styles.comparePaneBody}>{field.localDisplay}</p>
                      </div>
                      <div className={styles.comparePane}>
                        <p className={styles.comparePaneTitle}>
                          服务器当前 v{diffResult.currentVersion}
                        </p>
                        <p className={styles.comparePaneBody}>{field.currentDisplay}</p>
                      </div>
                    </div>

                    {field.kind === 'text' && field.localVsCurrentHunks && (
                      <div className={styles.hunkBox} aria-label={`${field.label}字符级差异`}>
                        {renderHunks(field.localVsCurrentHunks)}
                      </div>
                    )}

                    <div
                      className={styles.actionRow}
                      role="group"
                      aria-label={`选择「${field.label}」保留方式`}
                    >
                      <button
                        type="button"
                        className={styles.choiceBtn}
                        aria-pressed={effectiveChoice === 'local' && !isUnresolved}
                        data-choice-btn={`${field.key}:local`}
                        disabled={readOnly || submitting}
                        onClick={() => onChangeFieldChoice(field.key, 'local')}
                      >
                        保留本机
                      </button>
                      <button
                        type="button"
                        className={styles.choiceBtn}
                        aria-pressed={effectiveChoice === 'server' && !isUnresolved}
                        data-choice-btn={`${field.key}:server`}
                        disabled={readOnly || submitting}
                        onClick={() => onChangeFieldChoice(field.key, 'server')}
                      >
                        采用服务器 v{diffResult.currentVersion}
                      </button>
                      {field.kind === 'text' && (
                        <button
                          type="button"
                          className={styles.choiceBtn}
                          aria-pressed={effectiveChoice === 'custom'}
                          data-choice-btn={`${field.key}:custom`}
                          disabled={readOnly || submitting}
                          onClick={() => {
                            if (customTexts[field.key] === undefined) {
                              const combined =
                                field.localText && field.currentText
                                  ? `${field.currentText}\n${field.localText}`
                                  : (field.localText ?? field.currentText ?? '')
                              onChangeCustomText(field.key, combined)
                            }
                            onChangeFieldChoice(field.key, 'custom')
                          }}
                        >
                          自定义合并文本
                        </button>
                      )}
                      {(field.kind === 'sourceRefs' || field.kind === 'relatedIds') && (
                        <button
                          type="button"
                          className={styles.choiceBtn}
                          aria-pressed={effectiveChoice === 'union'}
                          data-choice-btn={`${field.key}:union`}
                          disabled={readOnly || submitting}
                          onClick={() => onChangeFieldChoice(field.key, 'union')}
                        >
                          双方合并去重
                        </button>
                      )}
                    </div>

                    {field.kind === 'text' && effectiveChoice === 'custom' && (
                      <div className={styles.fieldGroup}>
                        <label htmlFor={`${baseId}-custom-${field.key}`} className={styles.label}>
                          {field.label}合并文本
                        </label>
                        <textarea
                          id={`${baseId}-custom-${field.key}`}
                          className={styles.textarea}
                          data-custom-merge-input={field.key}
                          disabled={readOnly || submitting}
                          value={customTexts[field.key] ?? ''}
                          onChange={(event) => onChangeCustomText(field.key, event.target.value)}
                        />
                      </div>
                    )}
                  </article>
                )
              })}
            </div>

            {executionNeedsConfirm && (
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  className={styles.checkboxInput}
                  data-testid="confirm-execution-checkbox"
                  checked={confirmExecution}
                  disabled={readOnly || submitting}
                  onChange={(event) => onChangeConfirmExecution(event.target.checked)}
                />
                <span>
                  {mergeNeedsConfirmExecution
                    ? '确认将记录置为运行态并计入独立运行次数（confirmExecution）'
                    : '如选择「另存为新记录」，确认将新记录计入独立运行次数（confirmExecution）'}
                </span>
              </label>
            )}

            <div className={styles.fieldGroup}>
              <label htmlFor={`${baseId}-reason`} className={styles.label}>
                修订说明（可选，随 K3 补丁入审计留痕）
              </label>
              <input
                id={`${baseId}-reason`}
                type="text"
                className={styles.input}
                placeholder="例如：核对协作者 v2/v3 修改并保留双方原件引用"
                disabled={readOnly || submitting}
                value={auditReason}
                onChange={(event) => onChangeAuditReason(event.target.value)}
              />
            </div>

            {(readOnly || offline || (!canPatch && !canCreate)) && (
              <div className={styles.noticeAmber} data-testid="revision-write-gate-notice">
                {readOnly
                  ? '当前为只读模式，冲突对比仅供查看，写入操作已禁用。'
                  : offline
                    ? '当前处于离线状态，联网后可提交已选择的冲突合并方案。'
                    : '当前视图未注入写入端口，仅支持核对三方差异。'}
              </div>
            )}

            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.primaryBtn}
                data-testid="submit-merge-btn"
                disabled={
                  readOnly ||
                  offline ||
                  !canPatch ||
                  submitting ||
                  staleBlocked ||
                  unresolvedConflictKeys.length > 0
                }
                onClick={handleMergeSubmit}
              >
                {submitting
                  ? '正在提交合并修订…'
                  : `提交合并修订（基于 v${diffResult.currentVersion}）`}
              </button>

              <button
                type="button"
                className={styles.secondaryBtn}
                data-testid="save-as-new-btn"
                disabled={readOnly || offline || !canCreate || submitting}
                onClick={handleSaveAsNew}
              >
                另存为新记录
              </button>

              <button
                ref={adoptTriggerRef}
                type="button"
                className={styles.dangerBtn}
                data-testid="adopt-server-btn"
                disabled={readOnly || submitting || staleBlocked}
                onClick={() => setAdoptDialogKey(conflictRenderKey)}
              >
                放弃本机修改并采用服务器 v{diffResult.currentVersion}
              </button>
            </div>
          </section>

          <Dialog
            open={adoptDialogOpen}
            title="确认放弃本机未提交修改"
            description={`采用服务器当前版本 v${diffResult.currentVersion} 将丢弃尚未提交的本机差异；如需保留本机内容，请改用「另存为新记录」或逐项合并。`}
            onClose={() => setAdoptDialogKey(null)}
            initialFocusRef={cancelAdoptBtnRef}
            getFallbackFocusTarget={() => adoptTriggerRef.current ?? historyHeadingRef.current}
            footer={
              <div className={styles.actionRow}>
                <button
                  ref={cancelAdoptBtnRef}
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => setAdoptDialogKey(null)}
                >
                  取消并保留本机编辑
                </button>
                <button
                  type="button"
                  className={styles.dangerBtn}
                  data-testid="confirm-adopt-server-btn"
                  onClick={handleConfirmAdoptServer}
                >
                  确认采用服务器 v{diffResult.currentVersion}
                </button>
              </div>
            }
          >
            <p className={styles.helperText}>
              此操作不会删除历史修订，但当前未落库的本机草稿将被服务器 v{diffResult.currentVersion}{' '}
              覆盖。
            </p>
          </Dialog>
        </>
      )}
    </div>
  )
}
