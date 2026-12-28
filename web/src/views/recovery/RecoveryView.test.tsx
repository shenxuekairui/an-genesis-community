// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  HARNESS_BACKUP_SCOPE,
  HARNESS_DELETE_IMPACT_BLOCKED,
  HARNESS_TRASH_ITEMS,
  RESTORE_PREFLIGHT_PRESETS,
  mountRecoveryViewHarness,
} from './harness.ts'
import {
  HANDOFF_REJECTED_MESSAGE,
  LOCAL_UNSYNCED_GAP_WARNING,
  PERMANENT_PURGE_BOUNDARY_NOTICE,
  PERMANENT_PURGE_CONFIRM_LABEL,
  RESTORE_SECURITY_BOUNDARY_NOTICE,
  RESTORE_UNCHANGED_NOTICE,
  RecoveryView,
  buildRecoveryIdentity,
  canPurgeTrashItem,
  evaluateRestorePackageMatch,
  evaluateRestorePreflight,
  hasBlockingDeleteImpact,
  hasInvalidActiveReferenceCount,
  isValidRestoreValidationResult,
  mapRecoveryError,
  type BackupJobStatus,
  type DeleteImpactPreview,
  type RecoveryViewProps,
  type RestoreJobResult,
  type RestoreValidationResult,
  type TrashItem,
} from './index.ts'

afterEach(() => {
  cleanup()
})

function renderStrict(props: RecoveryViewProps) {
  return render(
    <StrictMode>
      <RecoveryView {...props} />
    </StrictMode>,
  )
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('recovery-state pure logic & security invariants', () => {
  test('buildRecoveryIdentity strictly separates 0, -0, NaN, undefined, and string equivalents', () => {
    const keys: ReadonlyArray<string | number | undefined> = [
      undefined,
      0,
      -0,
      NaN,
      '0',
      '-0',
      'NaN',
      'undefined',
      'space-a',
    ]
    const ids = keys.map((key) => buildRecoveryIdentity(key))
    expect(new Set(ids).size).toBe(keys.length)
    // Stability check for NaN
    expect(buildRecoveryIdentity(NaN)).toBe(buildRecoveryIdentity(Number.NaN))
  })

  test('mapRecoveryError maps allowlisted codes and never echoes raw URLs, paths, or tokens', () => {
    const secretError = new Error(
      'https://internal.lab/api/v1/restores?token=Bearer_SECRET_123 at C:\\Users\\alice\\backup.zip',
    )
    const mappedUnknown = mapRecoveryError(secretError)
    expect(mappedUnknown.code).toBe('UNKNOWN_FAILURE')
    expect(mappedUnknown.message).not.toContain('https://')
    expect(mappedUnknown.message).not.toContain('SECRET_123')
    expect(mappedUnknown.message).not.toContain('C:\\Users')

    expect(mapRecoveryError({ code: 'TARGET_NOT_EMPTY' }).code).toBe('TARGET_NOT_EMPTY')
    expect(mapRecoveryError({ error: { code: 'BACKUP_INVALID' } }).code).toBe('BACKUP_INVALID')
    expect(mapRecoveryError({ code: 'FORMAT_UNSUPPORTED' }).code).toBe('FORMAT_UNSUPPORTED')
    expect(mapRecoveryError({ code: 'ATTACHMENT_MISSING' }).code).toBe('ATTACHMENT_MISSING')
    expect(mapRecoveryError({ code: 'FORBIDDEN' }).code).toBe('FORBIDDEN')
    expect(mapRecoveryError({ code: 'SESSION_EXPIRED' }).code).toBe('SESSION_EXPIRED')
    expect(mapRecoveryError({ code: 'STALE_SESSION' }).code).toBe('STALE_SESSION')
    expect(mapRecoveryError({ code: 'NOT_FOUND' }).code).toBe('NOT_FOUND')
    expect(mapRecoveryError({ code: 'NETWORK_INTERRUPTED' }).code).toBe('NETWORK_INTERRUPTED')
    expect(mapRecoveryError({ code: 'TEMPORARY_FAILURE' }).code).toBe('TEMPORARY_FAILURE')
  })

  test('canPurgeTrashItem and hasBlockingDeleteImpact protect active references', () => {
    const blockedByCount: TrashItem = {
      ...HARNESS_TRASH_ITEMS[1]!,
      activeReferenceCount: 1,
      activeReferences: [],
    }
    const blockedByList: TrashItem = {
      ...HARNESS_TRASH_ITEMS[1]!,
      activeReferenceCount: 0,
      activeReferences: HARNESS_TRASH_ITEMS[0]!.activeReferences,
    }
    expect(canPurgeTrashItem(blockedByCount)).toBe(false)
    expect(canPurgeTrashItem(blockedByList)).toBe(false)
    expect(canPurgeTrashItem(HARNESS_TRASH_ITEMS[1]!)).toBe(true)

    expect(hasBlockingDeleteImpact(HARNESS_DELETE_IMPACT_BLOCKED)).toBe(true)
    const folderRemovalImpact: DeleteImpactPreview = {
      ...HARNESS_DELETE_IMPACT_BLOCKED,
      proposedAction: 'remove_from_folder',
    }
    const unlinkImpact: DeleteImpactPreview = {
      ...HARNESS_DELETE_IMPACT_BLOCKED,
      proposedAction: 'unlink_reference',
    }
    expect(hasBlockingDeleteImpact(folderRemovalImpact)).toBe(false)
    expect(hasBlockingDeleteImpact(unlinkImpact)).toBe(false)
  })

  test('evaluateRestorePreflight enforces all 4 hard gates and sanitizes raw errors/warnings', () => {
    const validEval = evaluateRestorePreflight(RESTORE_PREFLIGHT_PRESETS['valid-empty'])
    expect(validEval.canRestore).toBe(true)
    expect(validEval.blockingReasons).toHaveLength(0)

    const corruptEval = evaluateRestorePreflight(RESTORE_PREFLIGHT_PRESETS['corrupt-backup'])
    expect(corruptEval.canRestore).toBe(false)
    expect(corruptEval.isInvalidBackup).toBe(true)

    const unknownVerEval = evaluateRestorePreflight({
      ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      formatVersion: 'eln-backup/99',
      // Even if a buggy caller passes supportedFormat: true, allowlist still blocks!
      supportedFormat: true,
    })
    expect(unknownVerEval.canRestore).toBe(false)
    expect(unknownVerEval.isUnsupportedFormat).toBe(true)

    const nonEmptyEval = evaluateRestorePreflight(RESTORE_PREFLIGHT_PRESETS['non-empty-target'])
    expect(nonEmptyEval.canRestore).toBe(false)
    expect(nonEmptyEval.isTargetNotEmpty).toBe(true)

    const handoffByFormatEval = evaluateRestorePreflight({
      ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      formatVersion: 'eln-handoff/1',
      isHandoffPackage: false,
    })
    expect(handoffByFormatEval.canRestore).toBe(false)
    expect(handoffByFormatEval.isHandoffPackage).toBe(true)
    expect(handoffByFormatEval.blockingReasons).toContain(HANDOFF_REJECTED_MESSAGE)

    // Zero raw URL/path/token echo in validation errors/warnings
    const rawSecretValidation: RestoreValidationResult = {
      ...RESTORE_PREFLIGHT_PRESETS['corrupt-backup'],
      formatVersion: 'https://secret.example/token=xyz',
      errors: ['SQL error at /var/lib/eln/secret.db token=Bearer_XYZ'],
      warnings: ['leak https://internal.host/path?key=TOPSECRET'],
    }
    const sanitizedEval = evaluateRestorePreflight(rawSecretValidation)
    const serialized = JSON.stringify(sanitizedEval)
    expect(serialized).not.toContain('secret.example')
    expect(serialized).not.toContain('Bearer_XYZ')
    expect(serialized).not.toContain('TOPSECRET')
    expect(serialized).not.toContain('/var/lib/eln')
  })
})

describe('RecoveryView — Trash & Delete Impact Protection (R18 / AC10)', () => {
  test('blocks active-referenced items with exact impact list and restores restorable items cleanly', async () => {
    const user = userEvent.setup()
    const onResolveReference = vi.fn()
    const onRestoreTrashItem = vi.fn().mockResolvedValue(undefined)
    const onPurgeTrashItem = vi.fn().mockResolvedValue(undefined)

    renderStrict({
      pendingDeleteImpact: HARNESS_DELETE_IMPACT_BLOCKED,
      trashItems: HARNESS_TRASH_ITEMS,
      onConfirmDeleteImpact: vi.fn(),
      onResolveReference,
      onRestoreTrashItem,
      onPurgeTrashItem,
    })

    // Action boundary distinctions visible
    expect(screen.getByText('解除引用 / 移出目录')).toBeTruthy()
    expect(screen.getAllByText('移入回收站').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('永久删除（需两步确认）')).toBeTruthy()

    // Pending delete impact with active references blocks destruction
    const impactCard = screen.getByTestId('delete-impact-preview')
    expect(within(impactCard).getByRole('alert').textContent).toContain('存在 2 条活动引用，已阻止静默销毁')
    expect(within(impactCard).getByText('苹果酸 pH 2.5 电解实验（B组）')).toBeTruthy()
    expect(within(impactCard).getByText('苹果酸 pH 4.2 电解实验（C组）')).toBeTruthy()
    expect(
      (within(impactCard).getByRole('button', { name: '确认移入回收站' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    await user.click(within(impactCard).getAllByRole('button', { name: '去解除引用' })[0]!)
    expect(onResolveReference).toHaveBeenCalledWith('ref-e018')

    // Trash item with active references disables permanent purge
    const blockedItem = screen.getByTestId('trash-item-trash-src-s2')
    expect(within(blockedItem).getByRole('alert').textContent).toContain('存在 2 条活动引用，已阻止永久删除')
    expect(
      (within(blockedItem).getByRole('button', { name: '永久删除' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // Restorable item restores cleanly with preserved link feedback
    const restorableItem = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(restorableItem).getByRole('button', { name: '恢复并还原关联' }))
    await waitFor(() => {
      expect(onRestoreTrashItem).toHaveBeenCalledWith('trash-note-04')
    })
    expect(screen.getByText(/已恢复「废弃讨论草稿（电极预处理备忘）」，并还原其保留的 2 条关联/)).toBeTruthy()
  })

  test('non-destructive remove_from_folder impact stays enabled, preserves record in library, and calls onConfirmDeleteImpact', async () => {
    const user = userEvent.setup()
    const onConfirmDeleteImpact = vi.fn().mockResolvedValue(undefined)
    const impact: DeleteImpactPreview = {
      targetId: 'rec-e018',
      targetKind: 'record',
      targetCode: 'E-018',
      targetLabel: '苹果酸 pH 2.5 电解实验（B组）',
      proposedAction: 'remove_from_folder',
      affectedRecordsCount: 1,
      activeReferenceCount: 2,
      activeReferences: HARNESS_DELETE_IMPACT_BLOCKED.activeReferences,
      preservedInLibrary: true,
    }

    renderStrict({
      pendingDeleteImpact: impact,
      onConfirmDeleteImpact,
    })

    const card = screen.getByTestId('delete-impact-preview')
    expect(card.textContent).toContain('记录仍保留在空间库中')
    const confirmBtn = within(card).getByRole('button', {
      name: '确认移出目录',
    }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)

    await user.click(confirmBtn)
    await waitFor(() => {
      expect(onConfirmDeleteImpact).toHaveBeenCalledWith('rec-e018', 'remove_from_folder')
    })
  })

  test('2-step permanent purge Dialog starts on safe Cancel, supports Escape reset, enforces checkbox & boundary notice, and restores focus', async () => {
    const user = userEvent.setup()
    const purgeDeferred = createDeferred<void>()
    const onPurgeTrashItem = vi.fn((_id: string) => purgeDeferred.promise)

    function StatefulHost() {
      const [items, setItems] = useState<readonly TrashItem[]>(HARNESS_TRASH_ITEMS)
      return (
        <StrictMode>
          <RecoveryView
            trashItems={items}
            onRestoreTrashItem={vi.fn()}
            onPurgeTrashItem={async (id) => {
              await onPurgeTrashItem(id)
              setItems((prev) => prev.filter((item) => item.id !== id))
            }}
          />
        </StrictMode>
      )
    }

    render(<StatefulHost />)

    const purgeableCard = screen.getByTestId('trash-item-trash-note-04')
    const purgeTrigger = within(purgeableCard).getByRole('button', { name: '永久删除' })
    await user.click(purgeTrigger)

    // Step 1: Dialog opens, initial focus on safe "取消", explains exact boundary
    const cancelBtnStep1 = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtnStep1)
    expect(screen.getAllByText(PERMANENT_PURGE_BOUNDARY_NOTICE).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('永久删除确认（第 1 步 / 共 2 步）')).toBeTruthy()

    // Advance to Step 2 -> focus lands safely on "返回上一步"
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    const backBtn = screen.getByRole('button', { name: '返回上一步' })
    expect(document.activeElement).toBe(backBtn)

    // Stepping back to Step 1 returns focus safely to "取消"
    await user.click(backBtn)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '返回上一步' }))

    // Escape in Step 2 cancels cleanly, does NOT call purge, resets to Step 1 on reopen, restores focus to trigger
    await user.keyboard('{Escape}')
    expect(onPurgeTrashItem).not.toHaveBeenCalled()
    expect(screen.queryByText('永久删除最终确认（第 2 步 / 共 2 步）')).toBeNull()
    expect(document.activeElement).toBe(purgeTrigger)

    // Reopen -> must start fresh at Step 1 again!
    await user.click(purgeTrigger)
    expect(screen.getByText('永久删除确认（第 1 步 / 共 2 步）')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))

    // Step 2 -> final confirm button disabled until checkbox is ticked
    const finalPurgeBtn = screen.getByRole('button', { name: '确认永久删除' }) as HTMLButtonElement
    expect(finalPurgeBtn.disabled).toBe(true)

    const confirmCheckbox = screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL) as HTMLInputElement
    await user.click(confirmCheckbox)
    expect(finalPurgeBtn.disabled).toBe(false)

    // Submit -> busy lock prevents Escape dismissal and double submit
    await user.click(finalPurgeBtn)
    expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)
    expect(onPurgeTrashItem).toHaveBeenCalledWith('trash-note-04')

    await user.keyboard('{Escape}')
    expect(screen.getByText('永久删除最终确认（第 2 步 / 共 2 步）')).toBeTruthy()

    // Resolve -> item disappears from DOM, dialog closes, fallback focus moves to trash heading (NOT document.body)
    await act(async () => {
      purgeDeferred.resolve(undefined)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.queryByTestId('trash-item-trash-note-04')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement?.textContent).toContain('删除影响边界与回收站')
  })

  test('permanent purge rejection keeps dialog open with sanitized inline role="alert"', async () => {
    const user = userEvent.setup()
    const onPurgeTrashItem = vi.fn().mockRejectedValue({
      code: 'FORBIDDEN',
      message: 'https://internal.host/secret/path Bearer_SECRET_TOKEN',
    })

    renderStrict({
      trashItems: HARNESS_TRASH_ITEMS,
      onPurgeTrashItem,
    })

    const purgeableCard = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(purgeableCard).getByRole('button', { name: '永久删除' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))
    await user.click(screen.getByRole('button', { name: '确认永久删除' }))

    const dialog = document.querySelector('dialog[open]') as HTMLElement
    expect(dialog).toBeTruthy()
    const dialogAlert = await within(dialog).findByRole('alert')
    expect(dialogAlert.textContent).toContain('无权')
    expect(dialogAlert.textContent).not.toContain('SECRET_TOKEN')
    expect(dialogAlert.textContent).not.toContain('https://internal.host')
  })
})

describe('RecoveryView — Private Space Backup Scope & Job Honesty (R18)', () => {
  test('displays cloud scope, explicit excluded secrets, prominent local unsynced gap, and sync queue link', async () => {
    const user = userEvent.setup()
    const onOpenSyncQueue = vi.fn()

    renderStrict({
      defaultTab: 'backup',
      backupScope: HARNESS_BACKUP_SCOPE,
      onStartBackup: vi.fn(),
      onOpenSyncQueue,
    })

    const panel = screen.getByTestId('recovery-panel-backup')
    expect(within(panel).getByText('云端已同步备份范围')).toBeTruthy()
    expect(within(panel).getByText(/eln-backup\/1/)).toBeTruthy()

    // Explicit excluded items listed clearly
    expect(within(panel).getByText(/账号登录凭据/)).toBeTruthy()
    expect(within(panel).getByText(/一次性邀请链接/)).toBeTruthy()
    expect(within(panel).getByText(/活跃设备会话/)).toBeTruthy()
    expect(within(panel).getByText(/临时下载令牌/)).toBeTruthy()
    expect(within(panel).getByText(/模型服务密钥/)).toBeTruthy()
    expect(within(panel).getByText(/待运行后台任务队列与本机离线缓存/)).toBeTruthy()

    // Prominent separate local-unsynced gap warning
    const gapBanner = screen.getByTestId('local-unsynced-gap')
    expect(gapBanner.textContent).toContain('本机尚未同步项（2 项）')
    expect(gapBanner.textContent).toContain(LOCAL_UNSYNCED_GAP_WARNING)
    expect(gapBanner.textContent).toContain('离线拍照草稿：B 组搅拌转速补充说明')
    expect(gapBanner.textContent).toContain('待传附件：L-18_cv_scan_02.csv')

    await user.click(within(gapBanner).getByRole('button', { name: '前往同步队列' }))
    expect(onOpenSyncQueue).toHaveBeenCalledTimes(1)
  })

  test('backup job renders non-focusable <progress>, never claims complete on failed/cancelled, and enables download only when succeeded + downloadReady', async () => {
    const user = userEvent.setup()
    const onDownloadBackup = vi.fn().mockResolvedValue(undefined)
    const onCancelBackup = vi.fn().mockResolvedValue(undefined)

    // 1. Running job -> semantic <progress>, download disabled
    const runningJob: BackupJobStatus = {
      jobId: 'job-run-1',
      state: 'running',
      stage: '正在打包托管文件…',
      progress: 62,
      downloadReady: false,
    }
    const { rerender } = renderStrict({
      defaultTab: 'backup',
      backupScope: HARNESS_BACKUP_SCOPE,
      backupJob: runningJob,
      onStartBackup: vi.fn(),
      onCancelBackup,
      onDownloadBackup,
    })

    const progressEl = screen.getByRole('progressbar', { name: '私有空间备份进度' })
    expect(progressEl.getAttribute('value')).toBe('62')
    expect(progressEl.getAttribute('tabindex')).toBeNull()
    expect(document.activeElement).not.toBe(progressEl)
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(screen.getByRole('button', { name: '取消备份任务' }))
    expect(onCancelBackup).toHaveBeenCalledWith('job-run-1')

    // 2. Failed job -> alert, never claims succeeded, download disabled
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="backup"
          backupScope={HARNESS_BACKUP_SCOPE}
          backupJob={{
            jobId: 'job-fail-1',
            state: 'failed',
            downloadReady: true, // even if stale flag were true, state !== succeeded MUST block download
            failureCode: 'ATTACHMENT_MISSING',
          }}
          onStartBackup={vi.fn()}
          onDownloadBackup={onDownloadBackup}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('alert').textContent).toContain('备份任务失败，未生成完整可下载备份包')
    expect(screen.queryByText('私有空间备份已生成')).toBeNull()
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 3. Cancelled job -> never claims succeeded, download disabled
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="backup"
          backupScope={HARNESS_BACKUP_SCOPE}
          backupJob={{
            jobId: 'job-cancel-1',
            state: 'cancelled',
            downloadReady: false,
          }}
          onStartBackup={vi.fn()}
          onDownloadBackup={onDownloadBackup}
        />
      </StrictMode>,
    )
    expect(screen.getByText('备份任务已取消')).toBeTruthy()
    expect(screen.queryByText('私有空间备份已生成')).toBeNull()
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 4. Succeeded but downloadReady=false -> download still disabled
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="backup"
          backupScope={HARNESS_BACKUP_SCOPE}
          backupJob={{
            jobId: 'job-ok-wait',
            state: 'succeeded',
            downloadReady: false,
          }}
          onStartBackup={vi.fn()}
          onDownloadBackup={onDownloadBackup}
        />
      </StrictMode>,
    )
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 5. Succeeded + downloadReady=true -> download enabled and triggers callback
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="backup"
          backupScope={HARNESS_BACKUP_SCOPE}
          backupJob={{
            jobId: 'job-ok-1',
            state: 'succeeded',
            bytes: 18_450_000,
            completedAt: '2026-12-24 06:08',
            downloadReady: true,
          }}
          onStartBackup={vi.fn()}
          onDownloadBackup={onDownloadBackup}
        />
      </StrictMode>,
    )
    const downloadBtn = screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement
    expect(downloadBtn.disabled).toBe(false)
    await user.click(downloadBtn)
    expect(onDownloadBackup).toHaveBeenCalledWith('job-ok-1')
  })
})

describe('RecoveryView — Empty-Space Restore Preflight & Execution (K7 / AC10)', () => {
  test.each([
    {
      name: 'corrupt backup (BACKUP_INVALID)',
      validation: RESTORE_PREFLIGHT_PRESETS['corrupt-backup'],
      expectedText: '备份包校验失败或文件已损坏',
    },
    {
      name: 'unsupported future version (eln-backup/99)',
      validation: RESTORE_PREFLIGHT_PRESETS['unknown-version'],
      expectedText: 'eln-backup/99',
    },
    {
      name: 'non-empty target space (TARGET_NOT_EMPTY)',
      validation: RESTORE_PREFLIGHT_PRESETS['non-empty-target'],
      expectedText: '目标空间并非空空间（当前已有 7 项数据）',
    },
    {
      name: 'handoff package rejected (eln-handoff/1)',
      validation: RESTORE_PREFLIGHT_PRESETS['handoff-rejected'],
      expectedText: HANDOFF_REJECTED_MESSAGE,
    },
  ])('hard gate blocks $name and guarantees target data unchanged', ({ validation, expectedText }) => {
    const onStartRestore = vi.fn()
    renderStrict({
      defaultTab: 'restore',
      restoreValidation: validation,
      onStartRestore,
    })

    const blockedAlert = screen.getByTestId('restore-preflight-blocked')
    expect(blockedAlert.getAttribute('role')).toBe('alert')
    expect(blockedAlert.textContent).toContain(expectedText)
    expect(blockedAlert.textContent).toContain(RESTORE_UNCHANGED_NOTICE)

    const startRestoreBtn = screen.getByRole('button', {
      name: '确认开始恢复',
    }) as HTMLButtonElement
    expect(startRestoreBtn.disabled).toBe(true)
    expect(onStartRestore).not.toHaveBeenCalled()
  })

  test('validates selected file, opens 2-step empty-space restore Dialog, requires confirmEmpty checkbox, emits payload, and renders externalToCheck summary', async () => {
    const user = userEvent.setup()
    const syntheticZipBytes = new Uint8Array(64)
    for (let i = 0; i < syntheticZipBytes.length; i += 1) {
      syntheticZipBytes[i] = (i * 17 + 0x50) & 0xff
    }
    const mockFile = new File([syntheticZipBytes], 'eln-private-backup-20261224.zip', {
      type: 'application/zip',
    })
    const onValidateBackupFile = vi.fn().mockResolvedValue({
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      packageName: mockFile.name,
      packageBytes: mockFile.size,
    } satisfies RestoreValidationResult)
    const completedJob: RestoreJobResult = {
      jobId: 'restore-ok-1',
      state: 'succeeded',
      counts: { objects: 36, versions: 53, files: 9, links: 48, external: 2 },
      remapped: 27,
      verifiedFiles: 9,
      externalToCheck: 2,
      externalToCheckItems: [
        { id: 'ext-1', label: 'NMR_L18/1/fid', device: '核磁工作站-02' },
        { id: 'ext-2', label: 'NMR_L18/1/acqus', device: '核磁工作站-02' },
      ],
    }
    const onStartRestore = vi.fn().mockResolvedValue(completedJob)
    const onReviewExternalFiles = vi.fn()

    renderStrict({
      defaultTab: 'restore',
      onValidateBackupFile,
      onStartRestore,
      onReviewExternalFiles,
    })

    // Submitting without file shows error and focuses file input
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    expect(document.activeElement).toBe(fileInput)
    expect(screen.getByRole('alert').textContent).toContain('请先选择需要预检的私有备份包')

    // Select a synthetic backup zip with real bytes matching packageBytes and run validation
    await user.upload(fileInput, mockFile)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))

    await waitFor(() => {
      expect(onValidateBackupFile).toHaveBeenCalledWith(mockFile)
    })

    // Open confirmation dialog
    const openRestoreBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
    expect(openRestoreBtn.disabled).toBe(false)
    await user.click(openRestoreBtn)

    // Dialog starts focus on safe "取消", explains security boundary, requires checkbox
    const cancelBtn = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    expect(dialog.textContent).toContain(RESTORE_SECURITY_BOUNDARY_NOTICE)
    expect(dialog.textContent).toContain('对象 36')

    const confirmBtn = within(dialog).getByRole('button', {
      name: '确认并开始恢复',
    }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    expect(confirmBtn.disabled).toBe(false)

    await user.click(confirmBtn)
    await waitFor(() => {
      expect(onStartRestore).toHaveBeenCalledWith({
        validationId: 'val-empty-0001',
        confirmEmpty: true,
      })
    })

    // Completion report displays verified counts, remapped IDs, verified files, and prominent externalToCheck
    const summary = screen.getByTestId('restore-job-summary')
    expect(summary.textContent).toContain('空空间恢复已完成并校验通过')
    expect(summary.textContent).toContain('27')
    expect(summary.textContent).toContain('9')

    const externalBox = screen.getByTestId('restore-external-to-check')
    expect(externalBox.textContent).toContain('待复核外部文件（2 项）')
    expect(externalBox.textContent).toContain('NMR_L18/1/fid')
    expect(externalBox.textContent).toContain('NMR_L18/1/acqus')

    await user.click(within(externalBox).getByRole('button', { name: '前往复核外部文件' }))
    expect(onReviewExternalFiles).toHaveBeenCalledTimes(1)
  })

  test('restore dialog rejection shows sanitized role="alert" inside dialog without leaking raw details', async () => {
    const user = userEvent.setup()
    const onStartRestore = vi.fn().mockRejectedValue({
      code: 'TARGET_NOT_EMPTY',
      message: 'https://secret.db/internal?token=LEAKED_999',
    })

    renderStrict({
      defaultTab: 'restore',
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      onStartRestore,
    })

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))

    const dialogAlert = await within(dialog).findByRole('alert')
    expect(dialogAlert.textContent).toContain('目标空间并非空空间')
    expect(dialogAlert.textContent).not.toContain('LEAKED_999')
    expect(dialogAlert.textContent).not.toContain('secret.db')
  })
})

describe('RecoveryView — Keyboard Navigation, Omitted Callbacks, Concurrency & Harness', () => {
  test('tablist supports ArrowRight, ArrowLeft, Home, End keyboard navigation with roving tabIndex', async () => {
    const user = userEvent.setup()
    renderStrict({
      trashItems: HARNESS_TRASH_ITEMS,
      backupScope: HARNESS_BACKUP_SCOPE,
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
    })

    const trashTab = screen.getByRole('tab', { name: /回收站与删除保护/ })
    const backupTab = screen.getByRole('tab', { name: /私有空间备份/ })
    const restoreTab = screen.getByRole('tab', { name: /空空间恢复预检/ })

    expect(trashTab.getAttribute('aria-selected')).toBe('true')
    expect(trashTab.getAttribute('tabindex')).toBe('0')
    expect(backupTab.getAttribute('tabindex')).toBe('-1')

    trashTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(backupTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(backupTab)

    await user.keyboard('{End}')
    expect(restoreTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(restoreTab)

    await user.keyboard('{ArrowRight}')
    expect(trashTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(trashTab)

    await user.keyboard('{ArrowLeft}')
    expect(restoreTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(restoreTab)

    await user.keyboard('{Home}')
    expect(trashTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(trashTab)
  })

  test('omitted callbacks disable mutations honestly and SaveStatus renders when saveState provided', () => {
    renderStrict({
      saveState: { state: 'partial', pendingCount: 2 },
      trashItems: HARNESS_TRASH_ITEMS,
      backupScope: HARNESS_BACKUP_SCOPE,
      backupJob: { jobId: 'b-1', state: 'succeeded', downloadReady: true },
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
    })

    expect(screen.getByText('附件待传 2 项')).toBeTruthy()

    const restorableCard = screen.getByTestId('trash-item-trash-note-04')
    expect(
      (within(restorableCard).getByRole('button', { name: '恢复并还原关联' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (within(restorableCard).getByRole('button', { name: '永久删除' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: /私有空间备份/ }))
    expect(
      (screen.getByRole('button', { name: '生成私有空间备份' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    fireEvent.click(screen.getByRole('tab', { name: /空空间恢复预检/ }))
    expect((screen.getByRole('button', { name: '执行预检校验' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect((screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  test('synchronous recoveryKey switch (0 -> -0 -> NaN -> 0) resets dialogs/errors and discards late async completions', async () => {
    const user = userEvent.setup()
    const latePurge = createDeferred<void>()
    const lateRestore = createDeferred<void>()
    const onPurgeTrashItem = vi.fn(() => latePurge.promise)
    const onRestoreTrashItem = vi.fn(() => lateRestore.promise)

    const { rerender } = render(
      <StrictMode>
        <RecoveryView
          recoveryKey={0}
          trashItems={HARNESS_TRASH_ITEMS}
          onRestoreTrashItem={onRestoreTrashItem}
          onPurgeTrashItem={onPurgeTrashItem}
        />
      </StrictMode>,
    )

    // Open purge dialog & start in-flight purge under recoveryKey={0}
    const card = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(card).getByRole('button', { name: '永久删除' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))
    await user.click(screen.getByRole('button', { name: '确认永久删除' }))
    expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)

    // Switch recoveryKey from 0 to -0 -> dialog MUST close synchronously on the same commit!
    rerender(
      <StrictMode>
        <RecoveryView
          recoveryKey={-0}
          trashItems={HARNESS_TRASH_ITEMS}
          onRestoreTrashItem={onRestoreTrashItem}
          onPurgeTrashItem={onPurgeTrashItem}
        />
      </StrictMode>,
    )
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Switch to NaN then round-trip back to 0 -> scopeEpoch has advanced!
    rerender(
      <StrictMode>
        <RecoveryView
          recoveryKey={NaN}
          trashItems={HARNESS_TRASH_ITEMS}
          onRestoreTrashItem={onRestoreTrashItem}
          onPurgeTrashItem={onPurgeTrashItem}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <RecoveryView
          recoveryKey={0}
          trashItems={HARNESS_TRASH_ITEMS}
          onRestoreTrashItem={onRestoreTrashItem}
          onPurgeTrashItem={onPurgeTrashItem}
        />
      </StrictMode>,
    )

    // Late rejection from the old key={0} epoch MUST be discarded (no ghost alert or notice!)
    await act(async () => {
      latePurge.reject({ code: 'SESSION_EXPIRED' })
      try {
        await latePurge.promise
      } catch {
        // expected
      }
      await Promise.resolve()
    })

    expect(screen.queryByText(/当前登录会话已失效/)).toBeNull()
    expect(screen.queryByText(/已永久删除/)).toBeNull()
  })

  test('recoveryKey switch discards late restore validation/start promises and clears restore dialog', async () => {
    const user = userEvent.setup()
    const lateStart = createDeferred<RestoreJobResult>()
    const onStartRestore = vi.fn(() => lateStart.promise)

    const { rerender } = render(
      <StrictMode>
        <RecoveryView
          recoveryKey="space-a"
          defaultTab="restore"
          restoreValidation={RESTORE_PREFLIGHT_PRESETS['valid-empty']}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
    expect(onStartRestore).toHaveBeenCalledTimes(1)

    // Switch space while restore submission is still in flight
    rerender(
      <StrictMode>
        <RecoveryView
          recoveryKey="space-b"
          defaultTab="restore"
          restoreValidation={null}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Late resolution from space-a MUST NOT leak restore summary into space-b
    await act(async () => {
      lateStart.resolve({
        jobId: 'stale-job-a',
        state: 'succeeded',
        remapped: 10,
        verifiedFiles: 2,
        externalToCheck: 1,
      })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('restore-job-summary')).toBeNull()
  })

  test('mountRecoveryViewHarness smoke test exercises trash, backup, and all restore preflight presets', async () => {
    const user = userEvent.setup()
    const container = document.createElement('div')
    document.body.appendChild(container)

    let harness: ReturnType<typeof mountRecoveryViewHarness> | null = null
    try {
      await act(async () => {
        harness = mountRecoveryViewHarness(container, { activeTab: 'restore' })
      })

      // Valid empty preset enabled
      expect(
        (within(container).getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false)

      // Switch to handoff-rejected preset -> disabled
      await act(async () => {
        harness!.setRestorePreset('handoff-rejected')
      })
      expect(
        (within(container).getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true)
      expect(container.textContent).toContain(HANDOFF_REJECTED_MESSAGE)

      // Switch to unknown-version preset -> disabled
      await act(async () => {
        harness!.setRestorePreset('unknown-version')
      })
      expect(
        (within(container).getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true)

      // Switch to backup tab and run simulated backup
      await user.click(within(container).getByRole('tab', { name: /私有空间备份/ }))
      await user.click(within(container).getByRole('button', { name: '生成私有空间备份' }))
      await waitFor(() => {
        expect(harness!.log.backupStarts).toBe(1)
      })
      expect(
        (within(container).getByRole('button', { name: '下载备份包' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false)
    } finally {
      await act(async () => {
        harness?.unmount()
      })
      container.remove()
    }
  })
})

describe('RecoveryView — Adversarial Audit Regressions (P0-2, P1-1, P1-2, P1-5, P1-6, P2-3..6)', () => {
  test('[P0-2] clears stale controlled preflight on new file selection, gates restore during in-flight revalidation, and stays invalidated on rejection or malformed return', async () => {
    const user = userEvent.setup()
    const pendingValidate = createDeferred<RestoreValidationResult>()
    const onValidateBackupFile = vi.fn(() => pendingValidate.promise)
    const onStartRestore = vi.fn()

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      onValidateBackupFile,
      onStartRestore,
    })

    // Initially valid-empty controlled prop shows preflight card
    expect(screen.getByTestId('restore-preflight-card')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(false)

    // 1. Selecting a new file immediately invalidates stale controlled preflight
    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    const newFile = new File(['corrupt-bytes'], 'corrupt-upload.zip', { type: 'application/zip' })
    await user.upload(fileInput, newFile)
    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()

    // 2. Submit revalidation -> while in-flight, identical shallow clone of old valid-empty MUST NOT resurrect preflight card!
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    expect(onValidateBackupFile).toHaveBeenCalledTimes(1)

    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={{ ...RESTORE_PREFLIGHT_PRESETS['valid-empty'] }}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Even if parent pushes a brand-new mismatched prop while validating, it shows blocked and "确认开始恢复" stays disabled!
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={{
            ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
            validationId: 'val-empty-inflight',
          }}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    const startBtnWhileValidating = screen.getByRole('button', {
      name: '确认开始恢复',
    }) as HTMLButtonElement
    expect(startBtnWhileValidating.disabled).toBe(true)
    fireEvent.click(startBtnWhileValidating)
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Even if parent pushes a name/size-matched valid prop while validating, it cannot unlock before Promise settles!
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={{
            ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
            validationId: 'val-empty-inflight-match',
            packageName: newFile.name,
            packageBytes: newFile.size,
          }}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()

    // 3. Reject validation with BACKUP_INVALID -> stale preflight invalidated again, shows error alert (no green notice)
    await act(async () => {
      pendingValidate.reject({ code: 'BACKUP_INVALID' })
      try {
        await pendingValidate.promise
      } catch {
        // expected
      }
      await Promise.resolve()
    })

    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
    const restorePanel = screen.getByTestId('recovery-panel-restore')
    expect(within(restorePanel).getByRole('alert').textContent).toContain(
      mapRecoveryError('BACKUP_INVALID').message,
    )
    expect(onStartRestore).not.toHaveBeenCalled()

    // 4. Malformed non-undefined return from onValidateBackupFile -> sets BACKUP_INVALID error, NOT green notice!
    const malformedValidate = vi.fn().mockResolvedValue({ invalid: true } as unknown as RestoreValidationResult)
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={{ ...RESTORE_PREFLIGHT_PRESETS['valid-empty'] }}
          onValidateBackupFile={malformedValidate}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    const secondFile = new File(['bad-payload'], 'malformed.zip', { type: 'application/zip' })
    await user.upload(fileInput, secondFile)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))

    await waitFor(() => {
      expect(malformedValidate).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
    expect(within(restorePanel).queryByText(/已提交备份包预检请求/)).toBeNull()
    expect(within(restorePanel).getByRole('alert').textContent).toContain(
      mapRecoveryError('BACKUP_INVALID').message,
    )
  })

  test('[P0-2] synchronously closes open restore confirm dialog when file input changes', async () => {
    const user = userEvent.setup()
    renderStrict({
      defaultTab: 'restore',
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      onValidateBackupFile: vi.fn(),
      onStartRestore: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    expect(document.querySelector('dialog[open]')).toBeTruthy()

    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    const otherFile = new File(['other'], 'other.zip', { type: 'application/zip' })
    fireEvent.change(fileInput, { target: { files: [otherFile] } })

    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
  })

  test('[P1-1] sanitizes saveState.code before passing to SaveStatus so raw URLs/tokens never echo into DOM', () => {
    const rawSecretCode = 'https://secret.lab/api/v1/sync?token=Bearer_DO_NOT_LEAK_777'
    const { rerender } = renderStrict({
      saveState: {
        state: 'failed',
        code: rawSecretCode,
        localCopy: true,
      },
    })

    const alertEl = screen.getByRole('alert')
    expect(alertEl.textContent).not.toContain('secret.lab')
    expect(alertEl.textContent).not.toContain('DO_NOT_LEAK_777')
    expect(alertEl.textContent).not.toContain('Bearer_')
    expect(alertEl.textContent).toContain(mapRecoveryError('UNKNOWN_FAILURE').message)

    // Allowlisted recovery error code maps cleanly to Chinese guidance
    rerender(
      <StrictMode>
        <RecoveryView
          saveState={{
            state: 'failed',
            code: 'TARGET_NOT_EMPTY',
            localCopy: false,
          }}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('alert').textContent).toContain(
      mapRecoveryError('TARGET_NOT_EMPTY').message,
    )
    expect(screen.getByRole('alert').textContent).not.toContain('TARGET_NOT_EMPTY')
  })

  test('[P1-2] synchronous double-click mutex blocks duplicate submissions on purge, restore, and backup', async () => {
    const user = userEvent.setup()

    // 1. Purge synchronous double-click
    const purgeDeferred = createDeferred<void>()
    const onPurgeTrashItem = vi.fn(() => purgeDeferred.promise)
    const { unmount: unmountPurge } = renderStrict({
      trashItems: HARNESS_TRASH_ITEMS,
      onPurgeTrashItem,
    })

    const purgeableCard = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(purgeableCard).getByRole('button', { name: '永久删除' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))

    const confirmPurgeBtn = screen.getByRole('button', { name: '确认永久删除' })
    fireEvent.click(confirmPurgeBtn)
    fireEvent.click(confirmPurgeBtn)
    expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)
    unmountPurge()

    // 2. Restore synchronous double-click
    const restoreDeferred = createDeferred<RestoreJobResult>()
    const onStartRestore = vi.fn(() => restoreDeferred.promise)
    const { unmount: unmountRestore } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      onStartRestore,
    })

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const restoreDialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(restoreDialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    const confirmRestoreBtn = within(restoreDialog).getByRole('button', {
      name: '确认并开始恢复',
    })
    fireEvent.click(confirmRestoreBtn)
    fireEvent.click(confirmRestoreBtn)
    expect(onStartRestore).toHaveBeenCalledTimes(1)
    unmountRestore()

    // 3. Backup synchronous double-click
    const backupDeferred = createDeferred<BackupJobStatus>()
    const onStartBackup = vi.fn(() => backupDeferred.promise)
    renderStrict({
      defaultTab: 'backup',
      backupScope: HARNESS_BACKUP_SCOPE,
      onStartBackup,
    })

    const startBackupBtn = screen.getByRole('button', { name: '生成私有空间备份' })
    fireEvent.click(startBackupBtn)
    fireEvent.click(startBackupBtn)
    expect(onStartBackup).toHaveBeenCalledTimes(1)
  })

  test('[P1-5] handles malformed restore validation shapes safely and populates non-empty blockingReasons for gate-only error codes', () => {
    // isValidRestoreValidationResult rejects malformed shapes
    expect(
      isValidRestoreValidationResult({
        ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
        errors: [123],
      }),
    ).toBe(false)
    expect(
      isValidRestoreValidationResult({
        ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
        warnings: null,
      }),
    ).toBe(false)
    expect(
      isValidRestoreValidationResult({
        ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
        counts: [],
      }),
    ).toBe(false)

    // evaluateRestorePreflight never throws on malformed inputs and fails closed
    const malformedValidation = {
      validationId: 'val-malformed',
      formatVersion: 'eln-backup/1',
      valid: true,
      supportedFormat: true,
      targetSpaceEmpty: true,
      counts: null,
      externalCount: 0,
      warnings: 'not-an-array',
      errors: [null, 42],
    } as unknown as RestoreValidationResult

    const malformedEval = evaluateRestorePreflight(malformedValidation)
    expect(malformedEval.canRestore).toBe(false)
    expect(malformedEval.isInvalidBackup).toBe(true)
    expect(malformedEval.blockingReasons.length).toBeGreaterThan(0)

    // Gate-only error codes with contradictory truthy booleans still set gate flags & non-empty blockingReasons
    const targetErrEval = evaluateRestorePreflight({
      ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      errors: ['TARGET_NOT_EMPTY'],
    })
    expect(targetErrEval.canRestore).toBe(false)
    expect(targetErrEval.isTargetNotEmpty).toBe(true)
    expect(targetErrEval.blockingReasons.length).toBeGreaterThan(0)

    const formatErrEval = evaluateRestorePreflight({
      ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      errors: ['FORMAT_UNSUPPORTED'],
    })
    expect(formatErrEval.canRestore).toBe(false)
    expect(formatErrEval.isUnsupportedFormat).toBe(true)
    expect(formatErrEval.blockingReasons.length).toBeGreaterThan(0)

    const handoffErrEval = evaluateRestorePreflight({
      ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      errors: ['HANDOFF_PACKAGE_REJECTED'],
    })
    expect(handoffErrEval.canRestore).toBe(false)
    expect(handoffErrEval.isHandoffPackage).toBe(true)
    expect(handoffErrEval.blockingReasons).toContain(HANDOFF_REJECTED_MESSAGE)

    // Rendering RecoveryView with a malformed validation prop does not crash and blocks restore
    renderStrict({
      defaultTab: 'restore',
      restoreValidation: malformedValidation,
      onStartRestore: vi.fn(),
    })
    expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  test('[P1-6] fails CLOSED on invalid activeReferenceCount (NaN, -1, 1.5, Infinity)', () => {
    for (const badCount of [NaN, -1, 1.5, Infinity]) {
      const badTrashItem: TrashItem = {
        ...HARNESS_TRASH_ITEMS[1]!,
        id: `trash-bad-${String(badCount)}`,
        activeReferenceCount: badCount,
        activeReferences: [],
      }
      expect(hasInvalidActiveReferenceCount(badTrashItem)).toBe(true)
      expect(canPurgeTrashItem(badTrashItem)).toBe(false)

      const badImpact: DeleteImpactPreview = {
        ...HARNESS_DELETE_IMPACT_BLOCKED,
        activeReferenceCount: badCount,
        activeReferences: [],
      }
      expect(hasInvalidActiveReferenceCount(badImpact)).toBe(true)
      expect(hasBlockingDeleteImpact(badImpact)).toBe(true)
    }

    // Verify UI fails closed with alert & disabled buttons (and never prints "存在 0 条活动引用")
    renderStrict({
      pendingDeleteImpact: {
        ...HARNESS_DELETE_IMPACT_BLOCKED,
        activeReferenceCount: NaN,
        activeReferences: [],
      },
      trashItems: [
        {
          ...HARNESS_TRASH_ITEMS[1]!,
          id: 'trash-invalid-ref',
          activeReferenceCount: -1,
          activeReferences: [],
        },
      ],
      onConfirmDeleteImpact: vi.fn(),
      onPurgeTrashItem: vi.fn(),
    })

    const impactCard = screen.getByTestId('delete-impact-preview')
    expect(within(impactCard).getByRole('alert').textContent).toContain('活动引用计数异常')
    expect(impactCard.textContent).not.toContain('存在 0 条活动引用')
    expect(
      (within(impactCard).getByRole('button', { name: '确认移入回收站' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    const trashCard = screen.getByTestId('trash-item-trash-invalid-ref')
    expect(within(trashCard).getByRole('alert').textContent).toContain('活动引用计数异常')
    expect(trashCard.textContent).not.toContain('存在 0 条活动引用')
    expect(
      (within(trashCard).getByRole('button', { name: '永久删除' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  test('[P2-3] never shows green success banner when backup or restore callback returns failed or cancelled job', async () => {
    const user = userEvent.setup()
    const onStartBackup = vi.fn().mockResolvedValue({
      jobId: 'backup-fail-1',
      state: 'failed',
      downloadReady: false,
      failureCode: 'TEMPORARY_FAILURE',
    } satisfies BackupJobStatus)

    const { rerender } = renderStrict({
      defaultTab: 'backup',
      backupScope: HARNESS_BACKUP_SCOPE,
      onStartBackup,
    })

    await user.click(screen.getByRole('button', { name: '生成私有空间备份' }))
    await waitFor(() => {
      expect(screen.getByTestId('backup-job-status')).toBeTruthy()
    })
    const backupPanel = screen.getByTestId('recovery-panel-backup')
    expect(within(backupPanel).getByRole('alert').textContent).toContain('备份任务失败')
    expect(within(backupPanel).queryByText(/已提交私有空间备份任务/)).toBeNull()

    // Restore returning failed job also clears restoreNotice
    const onStartRestore = vi.fn().mockResolvedValue({
      jobId: 'restore-fail-1',
      state: 'failed',
      failureCode: 'BACKUP_INVALID',
    } satisfies RestoreJobResult)

    rerender(
      <StrictMode>
        <RecoveryView
          activeTab="restore"
          restoreValidation={RESTORE_PREFLIGHT_PRESETS['valid-empty']}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))

    await waitFor(() => {
      expect(screen.getByTestId('restore-job-summary')).toBeTruthy()
    })
    const restorePanel = screen.getByTestId('recovery-panel-restore')
    expect(within(restorePanel).getByRole('alert').textContent).toContain('恢复任务失败')
    expect(within(restorePanel).queryByText(/已确认空空间并提交恢复任务/)).toBeNull()
  })

  test('[P2-4] computes restore external review count from max(externalToCheck, items.length, counts.external)', () => {
    renderStrict({
      defaultTab: 'restore',
      restoreJob: {
        jobId: 'restore-ext-max',
        state: 'succeeded',
        counts: { objects: 10, versions: 12, files: 2, links: 5, external: 3 },
        remapped: 10,
        verifiedFiles: 2,
        externalToCheck: 0,
        externalToCheckItems: [
          { id: 'ext-1', label: 'raw/file-a.fid' },
          { id: 'ext-2', label: 'raw/file-b.fid' },
        ],
      },
    })

    const externalBox = screen.getByTestId('restore-external-to-check')
    expect(externalBox.textContent).toContain('待复核外部文件（3 项）')
    expect(externalBox.textContent).toContain('raw/file-a.fid')
    expect(externalBox.textContent).toContain('raw/file-b.fid')
  })

  test('[P2-5 & P2-6] disables open dialog confirms on offline/readOnly, falls back focus to active tab when heading is hidden, and guards invalid numeric/array props', async () => {
    const user = userEvent.setup()

    // 1. Offline disables open restore dialog confirm button, and switching tab hides heading so focus falls back to active tab
    const { rerender } = renderStrict({
      activeTab: 'restore',
      restoreValidation: RESTORE_PREFLIGHT_PRESETS['valid-empty'],
      onStartRestore: vi.fn(),
      backupScope: {
        ...HARNESS_BACKUP_SCOPE,
        localUnsyncedCount: NaN,
        localUnsyncedItems: null as unknown as typeof HARNESS_BACKUP_SCOPE.localUnsyncedItems,
      },
      pendingDeleteImpact: {
        ...HARNESS_DELETE_IMPACT_BLOCKED,
        proposedAction: 'remove_from_folder',
        affectedRecordsCount: Infinity,
      },
    })

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const restoreDialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(restoreDialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    expect(
      (within(restoreDialog).getByRole('button', { name: '确认并开始恢复' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)

    // Toggle offline while dialog is open -> confirm button disables immediately
    rerender(
      <StrictMode>
        <RecoveryView
          activeTab="restore"
          offline={true}
          restoreValidation={RESTORE_PREFLIGHT_PRESETS['valid-empty']}
          onStartRestore={vi.fn()}
          backupScope={{
            ...HARNESS_BACKUP_SCOPE,
            localUnsyncedCount: NaN,
            localUnsyncedItems: null as unknown as typeof HARNESS_BACKUP_SCOPE.localUnsyncedItems,
          }}
          pendingDeleteImpact={{
            ...HARNESS_DELETE_IMPACT_BLOCKED,
            proposedAction: 'remove_from_folder',
            affectedRecordsCount: Infinity,
          }}
        />
      </StrictMode>,
    )
    expect(
      (within(restoreDialog).getByRole('button', { name: '确认并开始恢复' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    // Switch activeTab to backup while dialog closes -> restoreHeadingRef is hidden, focus falls back to backup tab (not document.body)
    rerender(
      <StrictMode>
        <RecoveryView
          activeTab="backup"
          offline={false}
          restoreValidation={null}
          onStartRestore={vi.fn()}
          backupScope={{
            ...HARNESS_BACKUP_SCOPE,
            localUnsyncedCount: NaN,
            localUnsyncedItems: null as unknown as typeof HARNESS_BACKUP_SCOPE.localUnsyncedItems,
          }}
          pendingDeleteImpact={{
            ...HARNESS_DELETE_IMPACT_BLOCKED,
            proposedAction: 'remove_from_folder',
            affectedRecordsCount: Infinity,
          }}
        />
      </StrictMode>,
    )

    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /私有空间备份/ }))

    // P2-6: Invalid localUnsyncedCount (NaN) with non-array localUnsyncedItems MUST NOT show green "0 items" banner
    expect(screen.queryByTestId('local-unsynced-clear')).toBeNull()
    expect(screen.getByTestId('local-unsynced-unknown')).toBeTruthy()
    expect(screen.getByTestId('local-unsynced-unknown').textContent).toContain('本机未同步数量待核实')

    // P2-6: Infinity affectedRecordsCount is never rendered on trash tab
    rerender(
      <StrictMode>
        <RecoveryView
          activeTab="trash"
          trashItems={HARNESS_TRASH_ITEMS}
          onPurgeTrashItem={vi.fn()}
          pendingDeleteImpact={{
            ...HARNESS_DELETE_IMPACT_BLOCKED,
            proposedAction: 'remove_from_folder',
            affectedRecordsCount: Infinity,
          }}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('delete-impact-preview').textContent).not.toContain('Infinity')

    // P2-5: Purge dialog confirm button also disables when readOnly becomes true while open
    const purgeCard = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(purgeCard).getByRole('button', { name: '永久删除' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))
    expect(
      (screen.getByRole('button', { name: '确认永久删除' }) as HTMLButtonElement).disabled,
    ).toBe(false)

    rerender(
      <StrictMode>
        <RecoveryView
          activeTab="trash"
          readOnly={true}
          trashItems={HARNESS_TRASH_ITEMS}
          onPurgeTrashItem={vi.fn()}
        />
      </StrictMode>,
    )
    expect(
      (screen.getByRole('button', { name: '确认永久删除' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})

describe('RecoveryView — REQ-G08-01 Preflight Generation, Confirmation Binding, Backup Race & Submitting Guards', () => {
  test('[REQ-G08-01 #1a] selecting new.zip then receiving structuredClone(valid-empty) NEVER resurrects old validationId; unvalidated package cannot start restore until validated', async () => {
    const user = userEvent.setup()
    const newZipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
    const newZip = new File([newZipBytes], 'new.zip', { type: 'application/zip' })
    const onValidateBackupFile = vi.fn().mockResolvedValue({
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      validationId: 'val-new-zip-0009',
      packageName: newZip.name,
      packageBytes: newZip.size,
    } satisfies RestoreValidationResult)
    const onStartRestore = vi.fn().mockResolvedValue({
      jobId: 'restore-new-zip-1',
      state: 'succeeded',
      remapped: 12,
      verifiedFiles: 9,
      externalToCheck: 2,
    } satisfies RestoreJobResult)

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      onValidateBackupFile,
      onStartRestore,
    })

    expect(screen.getByTestId('restore-preflight-card')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(false)

    // User selects new.zip -> immediately invalidates old valid-empty preflight
    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    await user.upload(fileInput, newZip)
    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()

    // Parent re-renders with structuredClone of old valid-empty -> MUST NOT resurrect old validationId!
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty'])}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()

    // Even if parent passes a different valid-empty prop before new.zip is validated, unvalidated new.zip CANNOT start restore!
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={{
            ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
            validationId: 'val-unrequested-999',
          }}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()
    expect(onStartRestore).not.toHaveBeenCalled()

    // Positive control: actually running preflight for new.zip unlocks restore for the new validationId
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    await waitFor(() => {
      expect(onValidateBackupFile).toHaveBeenCalledWith(newZip)
    })
    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    expect(dialog).not.toBeNull()
    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
    await waitFor(() => {
      expect(onStartRestore).toHaveBeenCalledWith({
        validationId: 'val-new-zip-0009',
        confirmEmpty: true,
      })
    })
  })

  test('[REQ-G08-01 #1b] checked restore confirmation invalidates on same-ID counts.files change or new running/succeeded restoreJob, while exact structuredClone succeeds', async () => {
    const baseValid = structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty'])

    // 1. Same validationId but mutated counts.files -> invalidates open checked dialog
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn()
      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(baseValid),
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      const staleConfirmBtn = within(dialog).getByRole('button', {
        name: '确认并开始恢复',
      }) as HTMLButtonElement
      expect(staleConfirmBtn.disabled).toBe(false)

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={{
              ...structuredClone(baseValid),
              counts: { ...baseValid.counts, files: 14 },
            }}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(staleConfirmBtn.disabled).toBe(true)
      fireEvent.click(staleConfirmBtn)
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }

    // 2. New restoreJob transitioning to running or succeeded invalidates old confirmation and disables start
    for (const nextJob of [
      { jobId: 'restore-run-1', state: 'running', progress: 35 } satisfies RestoreJobResult,
      {
        jobId: 'restore-done-1',
        state: 'succeeded',
        remapped: 27,
        verifiedFiles: 9,
        externalToCheck: 2,
      } satisfies RestoreJobResult,
    ]) {
      const user = userEvent.setup()
      const onStartRestore = vi.fn()
      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(baseValid),
        restoreJob: null,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      const staleConfirmBtn = within(dialog).getByRole('button', {
        name: '确认并开始恢复',
      }) as HTMLButtonElement

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(baseValid)}
            restoreJob={nextJob}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(staleConfirmBtn.disabled).toBe(true)
      fireEvent.click(staleConfirmBtn)
      expect(onStartRestore).not.toHaveBeenCalled()
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      unmount()
    }

    // 3. Positive control: identical structuredClone keeps dialog open & checkbox checked
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn().mockResolvedValue(undefined)
      const { rerender } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(baseValid),
        restoreJob: null,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(baseValid)}
            restoreJob={null}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      const stillOpen = document.querySelector('dialog[open]') as HTMLElement
      expect(stillOpen).not.toBeNull()
      await user.click(within(stillOpen).getByRole('button', { name: '确认并开始恢复' }))
      expect(onStartRestore).toHaveBeenCalledWith({
        validationId: baseValid.validationId,
        confirmEmpty: true,
      })
    }
  })

  test('[REQ-G08-01 #1c] non-empty target (11 items) pushed during pending preflight cannot be overwritten when stale empty Promise resolves', async () => {
    const user = userEvent.setup()
    const staleValidate = createDeferred<RestoreValidationResult>()
    const onValidateBackupFile = vi.fn(() => staleValidate.promise)
    const onStartRestore = vi.fn()

    const nonEmptyEleven: RestoreValidationResult = {
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['non-empty-target']),
      validationId: 'val-nonempty-11',
      targetSpaceEmpty: false,
      targetExistingCount: 11,
      errors: ['TARGET_NOT_EMPTY'],
    }

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: null,
      onValidateBackupFile,
      onStartRestore,
    })

    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08])
    const uploadedZip = new File([zipBytes], 'eln-private-backup-20261224.zip', {
      type: 'application/zip',
    })
    await user.upload(fileInput, uploadedZip)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    expect(onValidateBackupFile).toHaveBeenCalledTimes(1)

    // While preflight Promise is pending, parent pushes non-empty target (11 items) -> block displayed immediately
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={nonEmptyEleven}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain('当前已有 11 项数据')
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // Now the stale Promise resolves claiming empty target (with matching name/size!) -> MUST NOT overwrite the non-empty block!
    await act(async () => {
      staleValidate.resolve({
        ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
        packageName: uploadedZip.name,
        packageBytes: uploadedZip.size,
      })
      await staleValidate.promise
    })

    expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain('当前已有 11 项数据')
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(onStartRestore).not.toHaveBeenCalled()

    // Also verify contradictory externalCount / packageBytes fail closed in evaluateRestorePreflight
    expect(
      evaluateRestorePreflight({
        ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
        externalCount: -1,
      }).canRestore,
    ).toBe(false)
    expect(
      evaluateRestorePreflight({
        ...RESTORE_PREFLIGHT_PRESETS['valid-empty'],
        packageBytes: Number.NaN,
      }).canRestore,
    ).toBe(false)
  })

  test('[REQ-G08-01 #2a] permanent purge on trash-note-04 invalidates old Step 2 confirmation when deletedAt, preservedLinkCount, or label changes; structuredClone succeeds', async () => {
    const baseTrash = HARNESS_TRASH_ITEMS.find((entry) => entry.id === 'trash-note-04')!
    expect(baseTrash).toBeDefined()

    const mutations: ReadonlyArray<{
      name: string
      mutate: (item: TrashItem) => TrashItem
    }> = [
      {
        name: 'deletedAt changed',
        mutate: (item) => ({ ...item, deletedAt: '2026-12-24 10:15' }),
      },
      {
        name: 'preservedLinkCount changed',
        mutate: (item) => ({ ...item, preservedLinkCount: 5 }),
      },
      {
        name: 'label changed',
        mutate: (item) => ({ ...item, label: '已替换为另一条实验草稿' }),
      },
    ]

    for (const testCase of mutations) {
      const user = userEvent.setup()
      const onPurgeTrashItem = vi.fn().mockResolvedValue(undefined)
      const { rerender, unmount } = renderStrict({
        trashItems: [structuredClone(baseTrash)],
        onPurgeTrashItem,
      })

      const card = screen.getByTestId('trash-item-trash-note-04')
      await user.click(within(card).getByRole('button', { name: '永久删除' }))
      await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
      await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))
      const staleConfirmBtn = screen.getByRole('button', {
        name: '确认永久删除',
      }) as HTMLButtonElement
      expect(staleConfirmBtn.disabled).toBe(false)

      rerender(
        <StrictMode>
          <RecoveryView
            trashItems={[testCase.mutate(structuredClone(baseTrash))]}
            onPurgeTrashItem={onPurgeTrashItem}
          />
        </StrictMode>,
      )

      expect(
        document.querySelector('dialog[open]'),
        `purge dialog must close when ${testCase.name}`,
      ).toBeNull()
      fireEvent.click(staleConfirmBtn)
      expect(onPurgeTrashItem, `must not purge when ${testCase.name}`).not.toHaveBeenCalled()
      unmount()
    }

    // Positive control: identical structuredClone keeps Step 2 open & checked and invokes purge
    const user = userEvent.setup()
    const onPurgeTrashItem = vi.fn().mockResolvedValue(undefined)
    const { rerender } = renderStrict({
      trashItems: [structuredClone(baseTrash)],
      onPurgeTrashItem,
    })

    const card = screen.getByTestId('trash-item-trash-note-04')
    await user.click(within(card).getByRole('button', { name: '永久删除' }))
    await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
    await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))

    rerender(
      <StrictMode>
        <RecoveryView
          trashItems={[structuredClone(baseTrash)]}
          onPurgeTrashItem={onPurgeTrashItem}
        />
      </StrictMode>,
    )

    expect(document.querySelector('dialog[open]')).not.toBeNull()
    await user.click(screen.getByRole('button', { name: '确认永久删除' }))
    await waitFor(() => {
      expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)
    })
    expect(onPurgeTrashItem).toHaveBeenCalledWith('trash-note-04')
  })

  test('[REQ-G08-01 #3a] pending backup superseded by parent failed job (same jobId) discards stale succeeded+downloadReady resolution and blocks download', async () => {
    const user = userEvent.setup()
    const pendingBackup = createDeferred<BackupJobStatus>()
    const onStartBackup = vi.fn(() => pendingBackup.promise)
    const onDownloadBackup = vi.fn()

    const { rerender } = renderStrict({
      defaultTab: 'backup',
      backupScope: HARNESS_BACKUP_SCOPE,
      backupJob: null,
      onStartBackup,
      onDownloadBackup,
    })

    await user.click(screen.getByRole('button', { name: '生成私有空间备份' }))
    expect(onStartBackup).toHaveBeenCalledTimes(1)

    // Parent pushes same jobId as failed while onStartBackup Promise is still pending
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="backup"
          backupScope={HARNESS_BACKUP_SCOPE}
          backupJob={{
            jobId: 'backup-race-01',
            state: 'failed',
            downloadReady: false,
            failureCode: 'TEMPORARY_FAILURE',
          }}
          onStartBackup={onStartBackup}
          onDownloadBackup={onDownloadBackup}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('backup-job-status').textContent).toContain('备份任务失败')
    expect((screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Stale Promise resolves as succeeded + downloadReady=true for the same jobId -> MUST be ignored!
    await act(async () => {
      pendingBackup.resolve({
        jobId: 'backup-race-01',
        state: 'succeeded',
        progress: 100,
        bytes: 18_450_000,
        downloadReady: true,
      })
      await pendingBackup.promise
    })

    const jobStatus = screen.getByTestId('backup-job-status')
    expect(jobStatus.textContent).toContain('备份任务失败')
    expect(jobStatus.textContent).not.toContain('私有空间备份已生成')
    const downloadBtn = screen.getByRole('button', { name: '下载备份包' }) as HTMLButtonElement
    expect(downloadBtn.disabled).toBe(true)
    fireEvent.click(downloadBtn)
    expect(onDownloadBackup).not.toHaveBeenCalled()
  })

  test('[REQ-G08-01 #3c] in-flight permanent purge and restore start block Escape, header close button, and repeated confirm without losing errors', async () => {
    // 1. In-flight permanent purge
    {
      const user = userEvent.setup()
      const pendingPurge = createDeferred<void>()
      const onPurgeTrashItem = vi.fn(() => pendingPurge.promise)
      const baseTrash = HARNESS_TRASH_ITEMS.find((entry) => entry.id === 'trash-note-04')!

      const { rerender, unmount } = renderStrict({
        trashItems: [structuredClone(baseTrash)],
        onPurgeTrashItem,
      })

      await user.click(
        within(screen.getByTestId('trash-item-trash-note-04')).getByRole('button', {
          name: '永久删除',
        }),
      )
      await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
      await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))

      const openDialog = document.querySelector('dialog[open]') as HTMLElement
      const confirmBtn = within(openDialog).getByRole('button', { name: '确认永久删除' })
      const closeBtn = within(openDialog).getByRole('button', { name: '关闭对话框' })

      fireEvent.click(confirmBtn)
      fireEvent.click(confirmBtn)
      expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)

      await user.keyboard('{Escape}')
      await user.keyboard('{Escape}')
      await user.click(closeBtn)
      expect(document.querySelector('dialog[open]')).not.toBeNull()
      expect(onPurgeTrashItem).toHaveBeenCalledTimes(1)

      // Target mutates while submitting and purge rejects -> dialog closes and trashError surfaces alert (not swallowed)
      rerender(
        <StrictMode>
          <RecoveryView
            trashItems={[{ ...structuredClone(baseTrash), label: '提交中变更后的标题' }]}
            onPurgeTrashItem={onPurgeTrashItem}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).not.toBeNull()

      await act(async () => {
        pendingPurge.reject({ code: 'FORBIDDEN' })
        await pendingPurge.promise.catch(() => undefined)
      })

      await waitFor(() => {
        expect(document.querySelector('dialog[open]')).toBeNull()
      })
      expect(within(screen.getByTestId('recovery-panel-trash')).getByRole('alert').textContent).toContain(
        '无权',
      )
      unmount()
    }

    // 2. In-flight restore start
    {
      const user = userEvent.setup()
      const pendingRestore = createDeferred<RestoreJobResult>()
      const onStartRestore = vi.fn(() => pendingRestore.promise)
      const baseValid = structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty'])

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(baseValid),
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const openDialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(openDialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      const confirmBtn = within(openDialog).getByRole('button', { name: '确认并开始恢复' })
      const closeBtn = within(openDialog).getByRole('button', { name: '关闭对话框' })

      fireEvent.click(confirmBtn)
      fireEvent.click(confirmBtn)
      expect(onStartRestore).toHaveBeenCalledTimes(1)

      await user.keyboard('{Escape}')
      await user.keyboard('{Escape}')
      await user.click(closeBtn)
      expect(document.querySelector('dialog[open]')).not.toBeNull()
      expect(onStartRestore).toHaveBeenCalledTimes(1)

      // Even if restoreValidation prop becomes null while in-flight, dialog stays open cleanly until settled, then surfaces error
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={null}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).not.toBeNull()

      await act(async () => {
        pendingRestore.reject({ code: 'TARGET_NOT_EMPTY' })
        await pendingRestore.promise.catch(() => undefined)
      })

      await waitFor(() => {
        expect(document.querySelector('dialog[open]')).toBeNull()
      })
      expect(within(screen.getByTestId('recovery-panel-restore')).getByRole('alert').textContent).toContain(
        '目标空间并非空空间',
      )
      unmount()
    }
  })

  test('[REQ-G08-01 #2a & #3a] pendingDeleteImpact permanent_purge binds impact signature (structuredClone ok, mutation closes) and stale onStartRestore cannot overwrite parent failed restoreJob', async () => {
    // 1. DeleteImpactPreview permanent_purge binding
    {
      const user = userEvent.setup()
      const onConfirmDeleteImpact = vi.fn().mockResolvedValue(undefined)
      const purgeImpact: DeleteImpactPreview = {
        targetId: 'rec-purge-impact-1',
        targetKind: 'record',
        targetCode: 'E-099',
        targetLabel: '待永久清除记录',
        proposedAction: 'permanent_purge',
        affectedRecordsCount: 1,
        activeReferenceCount: 0,
        activeReferences: [],
      }

      const { rerender, unmount } = renderStrict({
        pendingDeleteImpact: structuredClone(purgeImpact),
        onConfirmDeleteImpact,
      })

      await user.click(screen.getByRole('button', { name: '进入永久删除确认' }))
      await user.click(screen.getByRole('button', { name: '下一步：最终确认' }))
      await user.click(screen.getByLabelText(PERMANENT_PURGE_CONFIRM_LABEL))

      // Exact structuredClone keeps Step 2 open & checked
      rerender(
        <StrictMode>
          <RecoveryView
            pendingDeleteImpact={structuredClone(purgeImpact)}
            onConfirmDeleteImpact={onConfirmDeleteImpact}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).not.toBeNull()

      // Changing affectedRecordsCount or targetLabel invalidates old confirmation synchronously
      const staleBtn = screen.getByRole('button', { name: '确认永久删除' }) as HTMLButtonElement
      rerender(
        <StrictMode>
          <RecoveryView
            pendingDeleteImpact={{ ...structuredClone(purgeImpact), affectedRecordsCount: 4 }}
            onConfirmDeleteImpact={onConfirmDeleteImpact}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).toBeNull()
      fireEvent.click(staleBtn)
      expect(onConfirmDeleteImpact).not.toHaveBeenCalled()
      unmount()
    }

    // 2. Pending onStartRestore superseded by parent failed restoreJob discards stale succeeded resolution
    {
      const user = userEvent.setup()
      const pendingStart = createDeferred<RestoreJobResult>()
      const onStartRestore = vi.fn(() => pendingStart.promise)

      const { rerender } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
        restoreJob: null,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
      expect(onStartRestore).toHaveBeenCalledTimes(1)

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty'])}
            restoreJob={{
              jobId: 'restore-race-1',
              state: 'failed',
              failureCode: 'BACKUP_INVALID',
            }}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      await act(async () => {
        pendingStart.resolve({
          jobId: 'restore-race-1',
          state: 'succeeded',
          remapped: 27,
          verifiedFiles: 9,
          externalToCheck: 2,
        })
        await pendingStart.promise
      })

      const summary = screen.getByTestId('restore-job-summary')
      expect(summary.textContent).toContain('恢复任务失败，目标空间数据保持不变')
      expect(summary.textContent).not.toContain('空空间恢复已完成并校验通过')
    }
  })
})

describe('RecoveryView — REQ-G08-02 Preflight Receipt Binding, Bidirectional Contradictions & Package Name/Size Verification', () => {
  function makeThreeByteZip(name = 'new.zip', bytes: readonly [number, number, number] = [0x50, 0x4b, 0x03]): File {
    return new File([new Uint8Array(bytes)], name, { type: 'application/zip' })
  }

  function makeValidationB(overrides: Partial<RestoreValidationResult> = {}): RestoreValidationResult {
    return {
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      validationId: 'val-B',
      packageName: 'new.zip',
      packageBytes: 3,
      ...overrides,
    }
  }

  function makeValidationA(overrides: Partial<RestoreValidationResult> = {}): RestoreValidationResult {
    return {
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      validationId: 'val-A',
      packageName: 'old.zip',
      packageBytes: 20,
      ...overrides,
    }
  }

  test('[REQ-G08-02 pure] evaluateRestorePackageMatch checks packageName and packageBytes when defined and allows omitted optional fields', () => {
    const file = { name: 'new.zip', size: 3 }
    expect(evaluateRestorePackageMatch(makeValidationB(), file)).toEqual({
      matches: true,
      nameMismatch: false,
      sizeMismatch: false,
      reasons: [],
    })

    const wrongName = evaluateRestorePackageMatch(makeValidationB({ packageName: 'old.zip' }), file)
    expect(wrongName.matches).toBe(false)
    expect(wrongName.nameMismatch).toBe(true)
    expect(wrongName.sizeMismatch).toBe(false)

    const wrongSize = evaluateRestorePackageMatch(makeValidationB({ packageBytes: 20 }), file)
    expect(wrongSize.matches).toBe(false)
    expect(wrongSize.nameMismatch).toBe(false)
    expect(wrongSize.sizeMismatch).toBe(true)

    const bothWrong = evaluateRestorePackageMatch(makeValidationA(), file)
    expect(bothWrong.matches).toBe(false)
    expect(bothWrong.nameMismatch).toBe(true)
    expect(bothWrong.sizeMismatch).toBe(true)
    expect(bothWrong.reasons).toHaveLength(2)

    const omittedMeta = evaluateRestorePackageMatch(
      makeValidationB({ packageName: undefined, packageBytes: undefined }),
      file,
    )
    expect(omittedMeta.matches).toBe(true)
  })

  test('[REQ-G08-02 #1] after Promise returns B (val-B/new.zip/3), parent pushing foreign A (val-A/old.zip/20) OR same-name-size different val-C blocks restore', async () => {
    // 1a. Promise returns B, then parent pushes A (val-A, old.zip, 20) -> MUST block val-A
    {
      const user = userEvent.setup()
      const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
      expect(fileB.size).toBe(3)
      const valB = makeValidationB()
      const valA = makeValidationA()
      const onValidateBackupFile = vi.fn().mockResolvedValue(valB)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledWith(fileB)
      })
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(false)

      // Parent now sends foreign A (val-A, old.zip, 20) -> MUST block!
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={valA}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      const blocked = screen.getByTestId('restore-preflight-blocked')
      expect(blocked.getAttribute('role')).toBe('alert')
      expect(blocked.textContent).toContain(RESTORE_UNCHANGED_NOTICE)
      const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
      expect(startBtn.disabled).toBe(true)
      fireEvent.click(startBtn)
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }

    // 1b. Promise returns B (val-B, new.zip, 3), then parent pushes val-C with SAME name/size (new.zip, 3) -> MUST ALSO block (name+size is NOT unique identity!)
    {
      const user = userEvent.setup()
      const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
      const valB = makeValidationB()
      const valC = makeValidationB({ validationId: 'val-C' })
      const onValidateBackupFile = vi.fn().mockResolvedValue(valB)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(
          (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
        ).toBe(false)
      })

      // Open confirm dialog and check confirmEmpty before parent pushes foreign val-C
      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={valC}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }
  })

  test('[REQ-G08-02 #2] parent sends empty B while preflight pending, then Promise resolves non-empty B (11 items) -> blocks restore with 11-item alert', async () => {
    const user = userEvent.setup()
    const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
    const pendingValidate = createDeferred<RestoreValidationResult>()
    const onValidateBackupFile = vi.fn(() => pendingValidate.promise)
    const onStartRestore = vi.fn()

    const valBEmpty = makeValidationB()
    const valBNonEmpty = makeValidationB({
      valid: false,
      targetSpaceEmpty: false,
      targetExistingCount: 11,
      errors: ['TARGET_NOT_EMPTY'],
    })

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: null,
      onValidateBackupFile,
      onStartRestore,
    })

    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    await user.upload(fileInput, fileB)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    expect(onValidateBackupFile).toHaveBeenCalledTimes(1)

    // Parent pushes empty B while Promise is still pending -> cannot start before Promise settles
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={valBEmpty}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()

    // Now Promise resolves with same B but targetSpaceEmpty=false, targetExistingCount=11 -> MUST block!
    await act(async () => {
      pendingValidate.resolve(valBNonEmpty)
      await pendingValidate.promise
    })

    const blocked = screen.getByTestId('restore-preflight-blocked')
    expect(blocked.getAttribute('role')).toBe('alert')
    expect(blocked.textContent).toContain('当前已有 11 项数据')
    expect(blocked.textContent).toContain(RESTORE_UNCHANGED_NOTICE)
    const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
    fireEvent.click(startBtn)
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(onStartRestore).not.toHaveBeenCalled()

    // Even if parent later re-renders with structuredClone(valBEmpty), non-empty block remains enforced!
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={structuredClone(valBEmpty)}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain('当前已有 11 项数据')
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  test('[REQ-G08-02 #2b] parent sends empty B while preflight pending, then Promise resolves different empty C (same name/size) -> contradiction blocks restore', async () => {
    const user = userEvent.setup()
    const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
    const pendingValidate = createDeferred<RestoreValidationResult>()
    const onValidateBackupFile = vi.fn(() => pendingValidate.promise)
    const onStartRestore = vi.fn()

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: null,
      onValidateBackupFile,
      onStartRestore,
    })

    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    await user.upload(fileInput, fileB)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))

    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={makeValidationB()}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )

    await act(async () => {
      pendingValidate.resolve(makeValidationB({ validationId: 'val-C' }))
      await pendingValidate.promise
    })

    expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(onStartRestore).not.toHaveBeenCalled()
  })

  test('[REQ-G08-02 #3] Promise returning wrong packageName, wrong packageBytes, or foreign A directly blocks restore; same-name/size re-selection discards stale Promise', async () => {
    const mismatchCases: ReadonlyArray<{
      name: string
      receipt: RestoreValidationResult
    }> = [
      {
        name: 'foreign A (old.zip, 20 bytes)',
        receipt: makeValidationA(),
      },
      {
        name: 'intentional wrong packageName only (wrong.zip, 3 bytes)',
        receipt: makeValidationB({ validationId: 'val-wrong-name', packageName: 'wrong.zip' }),
      },
      {
        name: 'intentional wrong packageBytes only (new.zip, 4 bytes)',
        receipt: makeValidationB({ validationId: 'val-wrong-size', packageBytes: 4 }),
      },
    ]

    for (const testCase of mismatchCases) {
      const user = userEvent.setup()
      const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
      const onValidateBackupFile = vi.fn().mockResolvedValue(testCase.receipt)
      const onStartRestore = vi.fn()

      const { unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledWith(fileB)
      })

      const blocked = screen.getByTestId('restore-preflight-blocked')
      expect(blocked.getAttribute('role'), testCase.name).toBe('alert')
      expect(blocked.textContent, testCase.name).toContain(RESTORE_UNCHANGED_NOTICE)
      const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
      expect(startBtn.disabled, testCase.name).toBe(true)
      fireEvent.click(startBtn)
      expect(document.querySelector('dialog[open]'), testCase.name).toBeNull()
      expect(onStartRestore, testCase.name).not.toHaveBeenCalled()
      unmount()
    }

    // Re-selecting another File with the EXACT SAME name (new.zip) and size (3 bytes) while preflight is pending
    // MUST discard the stale generation-1 Promise (proving generation/opId binding, not name+size identity).
    {
      const user = userEvent.setup()
      const stalePromise = createDeferred<RestoreValidationResult>()
      const onValidateBackupFile = vi.fn(() => stalePromise.promise)
      const onStartRestore = vi.fn()

      renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03]))
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      expect(onValidateBackupFile).toHaveBeenCalledTimes(1)

      // Pick a second distinct 3-byte new.zip (different bytes, same name & size)
      fireEvent.change(fileInput, {
        target: { files: [makeThreeByteZip('new.zip', [0x50, 0x4b, 0x09])] },
      })

      await act(async () => {
        stalePromise.resolve(makeValidationB())
        await stalePromise.promise
      })

      expect(screen.queryByTestId('restore-preflight-card')).toBeNull()
      expect(screen.queryByRole('button', { name: '确认开始恢复' })).toBeNull()
      expect(onStartRestore).not.toHaveBeenCalled()
    }
  })

  test('[REQ-G08-02 positive] preserves controlled mode (no local file), real-byte B validation + structuredClone(B), and void-callback prop delivery', async () => {
    // 1. Local 3-byte new.zip -> Promise returns matching B -> parent pushes structuredClone(B) -> confirms val-B cleanly
    {
      const user = userEvent.setup()
      const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
      const valB = makeValidationB()
      const onValidateBackupFile = vi.fn().mockResolvedValue(valB)
      const onStartRestore = vi.fn().mockResolvedValue({
        jobId: 'restore-b-ok',
        state: 'succeeded',
        remapped: 12,
        verifiedFiles: 9,
        externalToCheck: 2,
      } satisfies RestoreJobResult)

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(
          (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
        ).toBe(false)
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      // Parent syncs exact structuredClone(B) -> dialog stays open & checked!
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(valB)}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).not.toBeNull()

      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
      await waitFor(() => {
        expect(onStartRestore).toHaveBeenCalledWith({
          validationId: 'val-B',
          confirmEmpty: true,
        })
      })
      unmount()
    }

    // 2. Void callback -> parent delivers matching B via prop -> succeeds; subsequent foreign A blocks
    {
      const user = userEvent.setup()
      const fileB = makeThreeByteZip('new.zip', [0x50, 0x4b, 0x03])
      const valB = makeValidationB()
      const onValidateBackupFile = vi.fn().mockResolvedValue(undefined)
      const onStartRestore = vi.fn().mockResolvedValue(undefined)

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledWith(fileB)
      })

      // Parent pushes matching B -> bound and startable
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={valB}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(false)

      // Subsequent late foreign A -> blocks!
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={makeValidationA()}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      unmount()
    }

    // 3. Controlled mode with NO local file selected -> valid-empty works cleanly
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn().mockResolvedValue(undefined)
      renderStrict({
        defaultTab: 'restore',
        restoreValidation: structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
      await waitFor(() => {
        expect(onStartRestore).toHaveBeenCalledWith({
          validationId: 'val-empty-0001',
          confirmEmpty: true,
        })
      })
    }
  })
})

describe('RecoveryView — REQ-G08-03 Void-Preflight Switch, In-Place Controlled Prop Mutation & Pending Non-Empty Latch', () => {
  function makeSyntheticFile(content: string, name: string): File {
    return new File([content], name, { type: 'application/zip' })
  }

  function makeValidEmpty(
    validationId: string,
    overrides: Partial<RestoreValidationResult> = {},
  ): RestoreValidationResult {
    return {
      ...structuredClone(RESTORE_PREFLIGHT_PRESETS['valid-empty']),
      validationId,
      packageName: 'backup.zip',
      packageBytes: 3,
      ...overrides,
    }
  }

  test('[REQ-G08-03 #1a] switched packages with same name (backup.zip) and size (3 bytes: aaa -> bbb) using void preflights: late valid-empty A prop MUST NOT authorize B', async () => {
    // 1a-i: A void resolves -> switch to B -> B void resolves -> parent delivers A's late valid-empty prop
    {
      const user = userEvent.setup()
      const fileA = makeSyntheticFile('aaa', 'backup.zip')
      const fileB = makeSyntheticFile('bbb', 'backup.zip')
      expect(fileA.size).toBe(3)
      expect(fileB.size).toBe(3)

      const onValidateBackupFile = vi.fn().mockResolvedValue(undefined)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileA)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(1)
      })

      // Switch to distinct file B with identical name & 3-byte size, run void preflight
      fireEvent.change(fileInput, { target: { files: [fileB] } })
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(2)
      })

      // Parent delivers A's late valid-empty prop with matching name/size (backup.zip, 3) -> MUST block!
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={makeValidEmpty('val-A', {
              packageName: 'backup.zip',
              packageBytes: 3,
            })}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      const blocked = screen.getByTestId('restore-preflight-blocked')
      expect(blocked.getAttribute('role')).toBe('alert')
      expect(blocked.textContent).toContain(RESTORE_UNCHANGED_NOTICE)
      const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
      expect(startBtn.disabled).toBe(true)
      fireEvent.click(startBtn)
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }

    // 1a-ii: A's late valid-empty prop arrives WHILE B's void preflight Promise is still pending -> MUST ALSO block!
    {
      const user = userEvent.setup()
      const fileA = makeSyntheticFile('aaa', 'backup.zip')
      const fileB = makeSyntheticFile('bbb', 'backup.zip')
      const pendingB = createDeferred<void>()
      const onValidateBackupFile = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => pendingB.promise)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileA)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(1)
      })

      fireEvent.change(fileInput, { target: { files: [fileB] } })
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      expect(onValidateBackupFile).toHaveBeenCalledTimes(2)

      // Late prop from A arrives before B's void Promise settles
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={makeValidEmpty('val-A', {
              packageName: 'backup.zip',
              packageBytes: 3,
            })}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      await act(async () => {
        pendingB.resolve(undefined)
        await pendingB.promise
      })

      expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }
  })

  test('[REQ-G08-03 #1b] switched packages with different names (old.zip -> backup.zip) using void preflights and omitted packageName/packageBytes: late A prop MUST NOT authorize B', async () => {
    // 1b-i: old.zip ('aaa') void -> backup.zip ('bbb') void -> late val-A omitting packageName & packageBytes
    {
      const user = userEvent.setup()
      const fileA = makeSyntheticFile('aaa', 'old.zip')
      const fileB = makeSyntheticFile('bbb', 'backup.zip')
      const onValidateBackupFile = vi.fn().mockResolvedValue(undefined)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileA)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(1)
      })

      fireEvent.change(fileInput, { target: { files: [fileB] } })
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(2)
      })

      const valAOmitted = makeValidEmpty('val-A', {
        packageName: undefined,
        packageBytes: undefined,
      })
      delete valAOmitted.packageName
      delete valAOmitted.packageBytes

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={valAOmitted}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      const blocked = screen.getByTestId('restore-preflight-blocked')
      expect(blocked.getAttribute('role')).toBe('alert')
      expect(blocked.textContent).toContain(RESTORE_UNCHANGED_NOTICE)
      const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
      expect(startBtn.disabled).toBe(true)
      fireEvent.click(startBtn)
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }

    // 1b-ii: even single-package void preflight MUST NOT trust a prop omitting packageName/packageBytes
    {
      const user = userEvent.setup()
      const fileB = makeSyntheticFile('bbb', 'backup.zip')
      const onValidateBackupFile = vi.fn().mockResolvedValue(undefined)
      const onStartRestore = vi.fn()

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileB)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(1)
      })

      const valOmitted = makeValidEmpty('val-omitted', {
        packageName: undefined,
        packageBytes: undefined,
      })
      delete valOmitted.packageName
      delete valOmitted.packageBytes

      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={valOmitted}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )

      expect(screen.getByTestId('restore-preflight-blocked')).toBeTruthy()
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      expect(onStartRestore).not.toHaveBeenCalled()
      unmount()
    }
  })

  test('[REQ-G08-03 #2] controlled valid val-B: mutating restoreValidation prop object IN-PLACE to val-A non-empty (11 items) after checking confirmEmpty WITHOUT re-render MUST NOT call onStartRestore', async () => {
    // 2a: Exact probe — mutate val-B in-place to val-A non-empty 11 without rerender, then click confirm
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn()
      const liveValidation = makeValidEmpty('val-B')

      const { unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: liveValidation,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      // In-place mutation WITHOUT calling rerender!
      liveValidation.validationId = 'val-A'
      liveValidation.valid = false
      liveValidation.targetSpaceEmpty = false
      liveValidation.targetExistingCount = 11
      liveValidation.errors = ['TARGET_NOT_EMPTY']

      const confirmBtn = within(dialog).getByRole('button', { name: '确认并开始恢复' })
      await user.click(confirmBtn)

      expect(onStartRestore).not.toHaveBeenCalled()
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain(
        '当前已有 11 项数据',
      )
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      unmount()
    }

    // 2b: Subtle in-place mutation of validationId / counts.files only (keeping valid=true & empty=true) WITHOUT rerender
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn()
      const liveValidation = makeValidEmpty('val-B')

      const { unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: liveValidation,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      liveValidation.validationId = 'val-A'
      liveValidation.counts.files = 99

      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))

      expect(onStartRestore).not.toHaveBeenCalled()
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(within(screen.getByTestId('recovery-panel-restore')).getByRole('alert')).toBeTruthy()
      unmount()
    }

    // 2c: In-place mutation BEFORE clicking "确认开始恢复" prevents dialog from opening at all
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn()
      const liveValidation = makeValidEmpty('val-B')

      const { unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: liveValidation,
        onStartRestore,
      })

      liveValidation.validationId = 'val-A'
      liveValidation.valid = false
      liveValidation.targetSpaceEmpty = false
      liveValidation.targetExistingCount = 11
      liveValidation.errors = ['TARGET_NOT_EMPTY']

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      expect(document.querySelector('dialog[open]')).toBeNull()
      expect(onStartRestore).not.toHaveBeenCalled()
      expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain(
        '当前已有 11 项数据',
      )
      unmount()
    }
  })

  test('[REQ-G08-03 #3] pending preflight observes parent B non-empty (11 items) then parent B empty (0 items), then Promise resolves B empty -> MUST stay blocked until fresh preflight', async () => {
    const user = userEvent.setup()
    const fileB = makeSyntheticFile('bbb', 'backup.zip')
    const firstPending = createDeferred<RestoreValidationResult>()
    const valBEmpty = makeValidEmpty('val-B', { packageName: 'backup.zip', packageBytes: 3 })
    const valBNonEmpty: RestoreValidationResult = makeValidEmpty('val-B', {
      packageName: 'backup.zip',
      packageBytes: 3,
      valid: false,
      targetSpaceEmpty: false,
      targetExistingCount: 11,
      errors: ['TARGET_NOT_EMPTY'],
    })

    const onValidateBackupFile = vi
      .fn()
      .mockImplementationOnce(() => firstPending.promise)
      .mockResolvedValueOnce(structuredClone(valBEmpty))
    const onStartRestore = vi.fn().mockResolvedValue({
      jobId: 'restore-after-fresh-preflight',
      state: 'succeeded',
      remapped: 12,
      verifiedFiles: 9,
      externalToCheck: 2,
    } satisfies RestoreJobResult)

    const { rerender } = renderStrict({
      defaultTab: 'restore',
      restoreValidation: null,
      onValidateBackupFile,
      onStartRestore,
    })

    const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
    await user.upload(fileInput, fileB)
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    expect(onValidateBackupFile).toHaveBeenCalledTimes(1)

    // While Promise is still pending: parent first pushes B non-empty (11 items)
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={structuredClone(valBNonEmpty)}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain(
      '当前已有 11 项数据',
    )

    // Still while Promise is pending: parent then pushes B empty (0 items)
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={structuredClone(valBEmpty)}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('restore-preflight-blocked').textContent).toContain(
      '当前已有 11 项数据',
    )

    // Finally Promise resolves B empty (0 items) -> MUST STILL stay blocked!
    await act(async () => {
      firstPending.resolve(structuredClone(valBEmpty))
      await firstPending.promise
    })

    const blocked = screen.getByTestId('restore-preflight-blocked')
    expect(blocked.getAttribute('role')).toBe('alert')
    expect(blocked.textContent).toContain('当前已有 11 项数据')
    expect(blocked.textContent).toContain('本次预检期间曾观测到目标空间非空')
    expect(blocked.textContent).toContain(RESTORE_UNCHANGED_NOTICE)
    const startBtn = screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
    fireEvent.click(startBtn)
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(onStartRestore).not.toHaveBeenCalled()

    // Even another structuredClone(valBEmpty) push without a fresh preflight MUST stay blocked
    rerender(
      <StrictMode>
        <RecoveryView
          defaultTab="restore"
          restoreValidation={structuredClone(valBEmpty)}
          onValidateBackupFile={onValidateBackupFile}
          onStartRestore={onStartRestore}
        />
      </StrictMode>,
    )
    expect(
      (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(onStartRestore).not.toHaveBeenCalled()

    // Now user explicitly runs a FRESH preflight after clearing -> unlocks and confirms val-B cleanly!
    await user.click(screen.getByRole('button', { name: '执行预检校验' }))
    await waitFor(() => {
      expect(onValidateBackupFile).toHaveBeenCalledTimes(2)
      expect(
        (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
      ).toBe(false)
    })

    await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
    const dialog = document.querySelector('dialog[open]') as HTMLElement
    await user.click(
      within(dialog).getByLabelText(
        '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
    await waitFor(() => {
      expect(onStartRestore).toHaveBeenCalledTimes(1)
      expect(onStartRestore).toHaveBeenCalledWith({
        validationId: 'val-B',
        confirmEmpty: true,
      })
    })
  })

  test('[REQ-G08-03 positive] preserves valid controlled val-B (1 call), switched-package same-turn explicit return (1 call), and structuredClone(val-B)', async () => {
    // 1. Controlled valid val-B positive control
    {
      const user = userEvent.setup()
      const onStartRestore = vi.fn().mockResolvedValue(undefined)
      const valB = makeValidEmpty('val-B')

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: valB,
        onStartRestore,
      })

      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )

      // Exact structuredClone keeps controlled dialog open & valid
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(valB)}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      expect(document.querySelector('dialog[open]')).not.toBeNull()

      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
      await waitFor(() => {
        expect(onStartRestore).toHaveBeenCalledTimes(1)
        expect(onStartRestore).toHaveBeenCalledWith({
          validationId: 'val-B',
          confirmEmpty: true,
        })
      })
      unmount()
    }

    // 2. Switched package (A void -> B same-turn explicit return val-B) succeeds cleanly
    {
      const user = userEvent.setup()
      const fileA = makeSyntheticFile('aaa', 'backup.zip')
      const fileB = makeSyntheticFile('bbb', 'backup.zip')
      const valB = makeValidEmpty('val-B', { packageName: 'backup.zip', packageBytes: 3 })
      const onValidateBackupFile = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(structuredClone(valB))
      const onStartRestore = vi.fn().mockResolvedValue(undefined)

      const { rerender, unmount } = renderStrict({
        defaultTab: 'restore',
        restoreValidation: null,
        onValidateBackupFile,
        onStartRestore,
      })

      const fileInput = screen.getByLabelText('选择私有备份包文件（eln-backup/1）') as HTMLInputElement
      await user.upload(fileInput, fileA)
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(1)
      })

      fireEvent.change(fileInput, { target: { files: [fileB] } })
      await user.click(screen.getByRole('button', { name: '执行预检校验' }))
      await waitFor(() => {
        expect(onValidateBackupFile).toHaveBeenCalledTimes(2)
        expect(
          (screen.getByRole('button', { name: '确认开始恢复' }) as HTMLButtonElement).disabled,
        ).toBe(false)
      })

      // Parent syncing exact structuredClone(valB) keeps it bound & startable
      rerender(
        <StrictMode>
          <RecoveryView
            defaultTab="restore"
            restoreValidation={structuredClone(valB)}
            onValidateBackupFile={onValidateBackupFile}
            onStartRestore={onStartRestore}
          />
        </StrictMode>,
      )
      await user.click(screen.getByRole('button', { name: '确认开始恢复' }))
      const dialog = document.querySelector('dialog[open]') as HTMLElement
      await user.click(
        within(dialog).getByLabelText(
          '我已确认目标空间为空空间，同意按本次预检清单执行恢复（confirmEmpty）',
        ),
      )
      await user.click(within(dialog).getByRole('button', { name: '确认并开始恢复' }))
      await waitFor(() => {
        expect(onStartRestore).toHaveBeenCalledTimes(1)
        expect(onStartRestore).toHaveBeenCalledWith({
          validationId: 'val-B',
          confirmEmpty: true,
        })
      })
      unmount()
    }
  })
})
