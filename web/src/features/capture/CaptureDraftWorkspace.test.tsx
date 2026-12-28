// @vitest-environment jsdom
import { createRef, StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { SESSION_A, SESSION_B, createControlledPort, createDeferred, makeFile } from './tests/capture-fixtures.ts'
import { validDraft, type DraftSnapshot } from '../../../../contracts/drafts.ts'
import {
  CaptureDraftWorkspace,
  buildSessionScopeKey,
  isValidDraftId,
  isVersionCommittingState,
  type AccountSectionCallbacks,
  type CaptureWorkspaceHandle,
  type PreparedDraftFile,
} from './index.ts'
import {
  HARNESS_SESSION_A,
  HARNESS_SESSION_B,
  mountCaptureWorkspaceHarness,
} from './harness.ts'

describe('CaptureDraftWorkspace (A11)', () => {
  test('1. Workbench -> Capture -> text + multi-page files + external ref with note -> hashing progress -> DraftPort.save valid DraftInput -> receipt-driven status progression', async () => {
    const user = userEvent.setup()
    const saveDeferred = createDeferred<DraftSnapshot>()
    const controlled = createControlledPort(async () => saveDeferred.promise)
    const preparedCalls: Array<{ draftId: string; files: readonly PreparedDraftFile[] }> = []
    const acceptedSnapshots: DraftSnapshot[] = []
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onPrepareDraftFiles={(draftId, files) => {
            preparedCalls.push({ draftId, files })
          }}
          onDraftSnapshotAccepted={(snapshot) => {
            acceptedSnapshots.push(snapshot)
          }}
        />
      </StrictMode>,
    )

    // Enter capture from Workbench CaptureActions
    const cameraEntry = screen.getByRole('button', { name: /拍照或选图/ })
    await user.click(cameraEntry)
    expect(screen.getByRole('heading', { level: 1, name: '拍照或选图录入' })).toBeTruthy()

    // Enter text
    const textarea = screen.getByLabelText('文字说明或粘贴内容')
    await user.type(textarea, '催化剂批次 L18，65°C 反应 40 分钟呈淡绿色澄清溶液。')

    // Add 2 multi-page files
    const fileInput = screen.getByTestId('capture-files-input') as HTMLInputElement
    const page1 = makeFile('notebook-page-1.png', 'PAGE-1-BYTES', 'image/png')
    const page2 = makeFile('notebook-page-2.png', 'PAGE-2-BYTES', 'image/png')
    fireEvent.change(fileInput, { target: { files: [page1, page2] } })

    // Add external reference with device and note
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'NMR_L18/1/fid')
    await user.type(screen.getByLabelText('所在设备或存储名（可选）'), '核磁工作站 A')
    await user.type(screen.getByLabelText('补充说明（可选）'), '原始谱图目录，需保留路径')
    await user.click(screen.getByRole('button', { name: '添加位置引用' }))

    // Submit draft — status must NOT claim local/synced before receipt returns!
    const submitBtn = screen.getByRole('button', { name: '保存草稿' })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })

    // While save is in-flight, progress indicator is visible and SaveStatus is STILL unsaved (no optimistic local/synced!)
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(screen.getByText('未保存')).toBeTruthy()
    expect(screen.queryByText('仅本机')).toBeNull()
    expect(screen.queryByText('已同步')).toBeNull()

    const firstCall = controlled.saveSpy.mock.calls[0]
    expect(firstCall).toBeDefined()
    const sentInput = firstCall![0]
    expect(validDraft(sentInput)).toBe(true)
    expect(isValidDraftId(sentInput.draftId)).toBe(true)
    expect(sentInput.expectedVersion).toBe(0)
    expect(sentInput.text).toBe('催化剂批次 L18，65°C 反应 40 分钟呈淡绿色澄清溶液。')
    expect(sentInput.files).toHaveLength(2)
    expect(isValidDraftId(sentInput.files[0]?.localFileId)).toBe(true)
    expect(isValidDraftId(sentInput.files[1]?.localFileId)).toBe(true)
    expect(sentInput.files[0]?.localFileId).not.toBe(sentInput.files[1]?.localFileId)
    expect(sentInput.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(sentInput.external).toEqual([
      {
        kind: 'external',
        locator: 'NMR_L18/1/fid',
        device: '核磁工作站 A',
        details: { note: '原始谱图目录，需保留路径' },
      },
    ])

    expect(preparedCalls).toHaveLength(1)
    expect(preparedCalls[0]?.draftId).toBe(sentInput.draftId)
    expect(preparedCalls[0]?.files.map((f) => f.localFileId)).toEqual(
      sentInput.files.map((f) => f.localFileId),
    )

    // Resolve save receipt -> local
    await act(async () => {
      saveDeferred.resolve({
        draftId: sentInput.draftId,
        version: 1,
        state: { state: 'local' },
      })
    })

    await waitFor(() => {
      expect(screen.getByText('仅本机')).toBeTruthy()
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(false)

    // Push subscribe progression: syncing -> partial -> synced
    act(() => {
      controlled.emit({
        draftId: sentInput.draftId,
        version: 1,
        state: { state: 'syncing' },
      })
    })
    expect(screen.getByText('同步中')).toBeTruthy()

    act(() => {
      controlled.emit({
        draftId: sentInput.draftId,
        version: 1,
        state: { state: 'partial', pendingCount: 1 },
      })
    })
    expect(screen.getByText('附件待传 1 项')).toBeTruthy()

    act(() => {
      controlled.emit({
        draftId: sentInput.draftId,
        version: 1,
        state: { state: 'synced' },
      })
    })
    expect(screen.getByText('已同步')).toBeTruthy()
    expect(acceptedSnapshots.map((s) => s.state.state)).toEqual([
      'local',
      'syncing',
      'partial',
      'synced',
    ])
  })

  test('2. Native camera/album request cancel preserves draft & announces politely; return appends/replaces cleanly without duplication and rejects stale scope', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const nativeCameraSpy = vi.fn()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onRequestNativeCamera={nativeCameraSpy}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))

    const textarea = screen.getByLabelText('文字说明或粘贴内容')
    await user.type(textarea, '先写好实验编号再拍照')

    // Add initial file via browser file picker
    const fileInput = screen.getByTestId('capture-files-input') as HTMLInputElement
    fireEvent.change(fileInput, {
      target: { files: [makeFile('existing.png', 'EXIST', 'image/png')] },
    })

    // Trigger native camera request
    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(nativeCameraSpy).toHaveBeenCalledWith({ mode: 'append' })
    const camReq1 = controllerRef.current?.getState().pendingNativeRequest
    expect(camReq1?.kind).toBe('camera-append')

    // Native camera cancelled -> preserves text & existing file, clears pending, announces politely
    act(() => {
      expect(controllerRef.current?.notifyNativeRequestCancelled('camera-append', camReq1!)).toBe(
        true,
      )
    })

    expect(controllerRef.current?.getState().pendingNativeRequest).toBeNull()
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '先写好实验编号再拍照',
    )
    expect(screen.getByText('existing.png')).toBeTruthy()
    expect(screen.getByTestId('workspace-status-notice').textContent).toContain('已取消相机拍摄')

    // Re-open camera for capture; stale sessionScopeKey binding is rejected
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const camReq2 = controllerRef.current?.getState().pendingNativeRequest
    expect(camReq2?.kind).toBe('camera-append')
    act(() => {
      const accepted = controllerRef.current?.appendCapturedFiles(
        [makeFile('foreign.png', 'FOREIGN', 'image/png')],
        'camera',
        {
          ...camReq2!,
          sessionScopeKey: buildSessionScopeKey(SESSION_B, 0),
        },
      )
      expect(accepted).toBe(false)
    })
    expect(screen.queryByText('foreign.png')).toBeNull()
    expect(controllerRef.current?.getState().pendingNativeRequest?.requestSeq).toBe(
      camReq2!.requestSeq,
    )

    // Valid native camera return bound to camReq2 appends 2 photos without duplicating existing
    act(() => {
      const accepted = controllerRef.current?.appendCapturedFiles(
        [
          makeFile('cam-1.jpg', 'CAM1', 'image/jpeg'),
          makeFile('cam-2.jpg', 'CAM2', 'image/jpeg'),
        ],
        'camera',
        camReq2!,
      )
      expect(accepted).toBe(true)
    })

    expect(screen.getByText('existing.png')).toBeTruthy()
    expect(screen.getByText('cam-1.jpg')).toBeTruthy()
    expect(screen.getByText('cam-2.jpg')).toBeTruthy()
    expect(controllerRef.current?.getState().managedItemCount).toBe(3)
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '先写好实验编号再拍照',
    )

    // Retake item 1 via native camera retake
    await user.click(screen.getByRole('button', { name: /重拍\/替换第 1 项：existing\.png/ }))
    expect(nativeCameraSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'retake' }),
    )
    const pending = controllerRef.current?.getState().pendingNativeRequest
    expect(pending?.kind).toBe('camera-retake')
    if (pending?.kind === 'camera-retake') {
      act(() => {
        expect(
          controllerRef.current?.replaceCapturedFile(
            pending.targetId,
            makeFile('retaken.png', 'NEW-BYTES', 'image/png'),
            'camera',
            pending,
          ),
        ).toBe(true)
      })
    }
    expect(screen.queryByText('existing.png')).toBeNull()
    expect(screen.getByText('retaken.png')).toBeTruthy()
    expect(controllerRef.current?.getState().managedItemCount).toBe(3)
  })

  test('3. Windows clipboard paste inside capture preserves pasted PNG & text and saves cleanly', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()

    render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={controlled.port} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /粘贴资料/ }))

    const textarea = screen.getByLabelText('文字说明或粘贴内容')
    await user.type(textarea, '电镜截图粘贴测试')

    const pastedPng = makeFile('clipboard-shot.png', 'PNG-CLIPBOARD-DATA', 'image/png')
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [pastedPng],
        items: [{ kind: 'file', getAsFile: () => pastedPng }],
      },
    })
    fireEvent(textarea, pasteEvent)

    await waitFor(() => {
      expect(screen.getByText('clipboard-shot.png')).toBeTruthy()
    })

    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })

    const savedInput = controlled.saveSpy.mock.calls[0]![0]
    expect(savedInput.text).toBe('电镜截图粘贴测试')
    expect(savedInput.files).toHaveLength(1)
    expect(savedInput.files[0]?.name).toBe('clipboard-shot.png')
    expect(savedInput.files[0]?.mediaType).toBe('image/png')
    expect(savedInput.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)

    await waitFor(() => {
      expect(screen.getByText('仅本机')).toBeTruthy()
    })
  })

  test('4. LOCAL_QUOTA / STORAGE_FULL failure never claims local/synced, preserves 100% of draft, and Retry recovers with identical localFileIds and expectedVersion=0; null DraftPort blocks save honestly', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const controlled = createControlledPort(async (input) => {
      attempt += 1
      if (attempt === 1) {
        throw Object.assign(new Error('quota exceeded'), { code: 'LOCAL_QUOTA' })
      }
      if (attempt === 2) {
        throw Object.assign(new Error('disk full'), { code: 'STORAGE_FULL' })
      }
      return {
        draftId: input.draftId,
        version: 1,
        state: { state: 'local' },
      }
    })

    const { rerender } = render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={controlled.port} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '重要实验观察，绝不可丢失')
    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: { files: [makeFile('raw-spectrum.csv', 'a,b\n1,2\n', 'text/csv')] },
    })
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'NAS/exp-042')
    await user.click(screen.getByRole('button', { name: '添加位置引用' }))

    // Attempt 1 -> LOCAL_QUOTA
    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(screen.getByTestId('workspace-action-error')).toBeTruthy()
    })
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.queryByText('仅本机')).toBeNull()
    expect(screen.queryByText('已同步')).toBeNull()
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '重要实验观察，绝不可丢失',
    )
    expect(screen.getByText('raw-spectrum.csv')).toBeTruthy()
    expect(screen.getByText('NAS/exp-042')).toBeTruthy()

    const firstInput = controlled.saveSpy.mock.calls[0]![0]
    expect(firstInput.expectedVersion).toBe(0)

    // Attempt 2 via SaveStatus Retry -> STORAGE_FULL
    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(2)
    })
    const secondInput = controlled.saveSpy.mock.calls[1]![0]
    expect(secondInput.expectedVersion).toBe(0)
    expect(secondInput.files[0]?.localFileId).toBe(firstInput.files[0]?.localFileId)
    expect(screen.getByText('失败')).toBeTruthy()

    // Attempt 3 via Alert Retry -> succeeds!
    await user.click(screen.getByRole('button', { name: '立即重试保存' }))
    await waitFor(() => {
      expect(screen.getByText('仅本机')).toBeTruthy()
    })
    const thirdInput = controlled.saveSpy.mock.calls[2]![0]
    expect(thirdInput.expectedVersion).toBe(0)
    expect(thirdInput.files[0]?.localFileId).toBe(firstInput.files[0]?.localFileId)
    expect(thirdInput.draftId).toBe(firstInput.draftId)

    // Verify draftPort === null on a fresh session generation shows honest notice and blocks save without faking local
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} sessionGeneration={1} draftPort={null} />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    expect(screen.getByTestId('no-draft-port-notice').textContent).toContain(
      '草稿持久化端口尚未接入',
    )
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '无端口输入测试')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.queryByText('仅本机')).toBeNull()
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '无端口输入测试',
    )
  })

  test('5. Cancel mid-hashing, mid-saving, and during syncing aborts signals, calls draftPort.cancel when committed, and preserves all originals', async () => {
    const user = userEvent.setup()
    const save1Deferred = createDeferred<DraftSnapshot>()
    let observedSignal: AbortSignal | undefined
    let callNum = 0

    const controlled = createControlledPort(async (input, signal) => {
      callNum += 1
      observedSignal = signal
      if (callNum === 1) {
        return save1Deferred.promise
      }
      return {
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'syncing' },
      }
    })

    render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={controlled.port} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /导入文件/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '中止测试正文')

    // Part A: Cancel mid-hashing with a deferred File.slice().arrayBuffer()
    const hashDeferred = createDeferred<ArrayBuffer>()
    const slowFile = makeFile('slow-hash.bin', 'SLOW', 'application/octet-stream')
    const origSlice = slowFile.slice.bind(slowFile)
    vi.spyOn(slowFile, 'slice').mockImplementation((...args) => {
      const sliced = origSlice(...args)
      vi.spyOn(sliced, 'arrayBuffer').mockReturnValue(hashDeferred.promise)
      return sliced
    })

    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: { files: [slowFile] },
    })

    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '停止本次保存' })).toBeTruthy()
    })

    // Cancel while hashing
    await user.click(screen.getByRole('button', { name: '停止本次保存' }))
    await act(async () => {
      hashDeferred.resolve(new TextEncoder().encode('SLOW').buffer)
    })

    expect(controlled.saveSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId('workspace-status-notice').textContent).toContain('已取消本次保存')
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '中止测试正文',
    )
    expect(screen.getByText('slow-hash.bin')).toBeTruthy()

    // Part B: Cancel mid-saving (restore fast file by replacing slow slice spy)
    vi.restoreAllMocks()
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })
    expect(observedSignal?.aborted).toBe(false)

    await user.click(screen.getByRole('button', { name: '停止本次保存' }))
    expect(observedSignal?.aborted).toBe(true)

    // Late resolution of cancelled save MUST be ignored!
    const cancelledDraftId = controlled.saveSpy.mock.calls[0]![0].draftId
    await act(async () => {
      save1Deferred.resolve({
        draftId: cancelledDraftId,
        version: 1,
        state: { state: 'synced' },
      })
    })
    expect(screen.getByText('未保存')).toBeTruthy()
    expect(screen.queryByText('已同步')).toBeNull()
    expect(screen.getByText('slow-hash.bin')).toBeTruthy()

    // Part C: Committed syncing state -> Cancel calls draftPort.cancel(draftId, 1) and preserves all originals
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(screen.getByText('同步中')).toBeTruthy()
    })

    await user.click(screen.getByRole('button', { name: '取消本次发送' }))
    await waitFor(() => {
      expect(controlled.cancelSpy).toHaveBeenCalledWith(cancelledDraftId, 1)
    })
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '中止测试正文',
    )
    expect(screen.getByText('slow-hash.bin')).toBeTruthy()
  })

  test('6. Rejects stale/older/foreign/malformed snapshots, handles VERSION_CONFLICT without fabricating v+1, and locks on SESSION_EXPIRED', async () => {
    const user = userEvent.setup()
    let mode: 'ok' | 'bad-receipt' | 'conflict' | 'expired' = 'bad-receipt'
    const controlled = createControlledPort(async (input) => {
      if (mode === 'bad-receipt') {
        return {
          draftId: '99999999-9999-4999-8999-999999999999', // wrong draftId!
          version: 1,
          state: { state: 'synced' },
        }
      }
      if (mode === 'conflict') {
        throw Object.assign(new Error('conflict'), {
          code: 'VERSION_CONFLICT',
          details: { baseVersion: 1, currentVersion: 4 },
        })
      }
      if (mode === 'expired') {
        throw Object.assign(new Error('expired'), { code: 'SESSION_EXPIRED' })
      }
      return {
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'synced' },
      }
    })

    const onInspectConflict = vi.fn()
    const onSessionExpired = vi.fn()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onInspectConflict={onInspectConflict}
          onSessionExpired={onSessionExpired}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '一致性校验草稿')

    // Wrong draftId receipt -> INVALID_RECEIPT failure, never claims synced!
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(screen.getByText('失败')).toBeTruthy()
    })
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'INVALID_RECEIPT',
      localCopy: false,
    })

    // Valid save -> v1 synced
    mode = 'ok'
    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(screen.getByText('已同步')).toBeTruthy()
    })
    const activeDraftId = controllerRef.current!.getState().draftId
    expect(controllerRef.current?.getState().committedVersion).toBe(1)

    // Inject foreign draftId, older version, malformed object, and same-version downgrade -> ALL ignored
    act(() => {
      controlled.emit({
        draftId: '99999999-9999-4999-8999-999999999999',
        version: 9,
        state: { state: 'failed', code: 'UNKNOWN_FAILURE', localCopy: false },
      })
      controlled.emit({
        draftId: activeDraftId,
        version: 0,
        state: { state: 'local' },
      })
      controlled.emitRaw({ draftId: activeDraftId, version: 2, state: { state: 'bogus' } })
      controlled.emit({
        draftId: activeDraftId,
        version: 1,
        state: { state: 'local' },
      })
    })
    expect(screen.getByText('已同步')).toBeTruthy()
    expect(controllerRef.current?.getState().committedVersion).toBe(1)

    // Edit draft & submit -> VERSION_CONFLICT (base 1, current 4) without fabricating v2/v5
    mode = 'conflict'
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '（补充修改）')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(screen.getByText('版本冲突')).toBeTruthy()
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'conflict',
      baseVersion: 1,
      currentVersion: 4,
    })

    await user.click(screen.getByRole('button', { name: '查看差异' }))
    expect(onInspectConflict).toHaveBeenCalledWith({
      draftId: activeDraftId,
      version: 4,
      state: { state: 'conflict', baseVersion: 1, currentVersion: 4 },
    })

    // SESSION_EXPIRED locks workspace and calls onSessionExpired while preserving draft text
    mode = 'expired'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(screen.getByTestId('session-locked-banner')).toBeTruthy()
    })
    expect(onSessionExpired).toHaveBeenCalledTimes(1)
    expect(controllerRef.current?.getState().sessionLocked).toBe(true)
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '一致性校验草稿（补充修改）',
    )
  })

  test('7. Synchronous session switch A -> B and A -> B -> A aborts & unsubscribes A, ignores late A receipts/callbacks, and signed-out renders AccountView with zero DraftPort subscription', async () => {
    const user = userEvent.setup()
    const saveADeferred = createDeferred<DraftSnapshot>()
    let signalA: AbortSignal | undefined
    const portA = createControlledPort(async (_input, signal) => {
      signalA = signal
      return saveADeferred.promise
    })
    const portB = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    const { rerender } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={portA.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    expect(portA.listenerCount()).toBe(1)
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '账号 A 机密实验草稿')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(portA.saveSpy).toHaveBeenCalledTimes(1)
    })
    const draftIdA = portA.saveSpy.mock.calls[0]![0].draftId
    const scopeKeyA = buildSessionScopeKey(SESSION_A, 1)

    // Switch synchronously to Account B!
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_B}
          sessionGeneration={2}
          draftPort={portB.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    // Account A's signal MUST be aborted, portA unsubscribed, and zero leakage of A's text!
    expect(signalA?.aborted).toBe(true)
    expect(portA.listenerCount()).toBe(0)
    expect(portB.listenerCount()).toBe(1)
    expect(screen.queryByText(/账号 A 机密实验草稿/)).toBeNull()
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)
    expect(controllerRef.current?.getState().draftId).not.toBe(draftIdA)

    // Late resolution of Account A's save, old portA subscribe push, and late native callback with A's scope MUST NOT pollute B!
    await act(async () => {
      saveADeferred.resolve({
        draftId: draftIdA,
        version: 1,
        state: { state: 'synced' },
      })
      portA.emitToAllHistorical({
        draftId: draftIdA,
        version: 2,
        state: { state: 'synced' },
      })
      const lateNativeOk = controllerRef.current?.appendCapturedFiles(
        [makeFile('leak-a.png', 'LEAK', 'image/png')],
        'camera',
        {
          requestId: 'stale-req-a-1',
          sessionScopeKey: scopeKeyA,
          draftId: draftIdA,
          requestSeq: 1,
        },
      )
      expect(lateNativeOk).toBe(false)
    })

    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'unsaved' })
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)

    // Round-trip back to Account A (bumped sessionGeneration = 3): fresh scope, zero resurrection of old A draft
    const portA2 = createControlledPort()
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={3}
          draftPort={portA2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )
    expect(portB.listenerCount()).toBe(0)
    expect(portA2.listenerCount()).toBe(1)
    expect(controllerRef.current?.getState().draftId).not.toBe(draftIdA)
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)

    // Sign out (session === null): renders AccountView cleanly with ZERO workbench/capture UI and ZERO DraftPort subscriptions
    const portSignedOut = createControlledPort()
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={null}
          sessionGeneration={4}
          draftPort={portSignedOut.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    expect(portA2.listenerCount()).toBe(0)
    expect(portSignedOut.subscribeSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { level: 1, name: '私人实验记录空间' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: '登录私人空间' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /拍照或选图/ })).toBeNull()
  })

  test('8. Return-to-context preserves draft & restores focus (with hidden-trigger fallback), pending draft card reopens exact draft, and discard Dialog clears only on explicit confirmation', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    // Open capture via camera action button in Workbench
    const cameraTrigger = screen.getByRole('button', { name: /拍照或选图/ })
    await user.click(cameraTrigger)

    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '返回后必须保留的草稿文字')
    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: { files: [makeFile('keep-me.png', 'KEEP', 'image/png')] },
    })

    // Click Cancel in CapturePreview -> returns to Workbench, preserves draft, restores focus to camera trigger
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByRole('heading', { level: 1, name: '工作台' })).toBeTruthy()
    expect(document.activeElement?.getAttribute('data-capture-action')).toBe('camera')

    // Pending draft card is listed in Workbench; clicking it reopens exact draft!
    const resumePendingBtn = screen.getByRole('button', { name: /继续编辑：未保存草稿/ })
    await user.click(resumePendingBtn)
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '返回后必须保留的草稿文字',
    )
    expect(screen.getByText('keep-me.png')).toBeTruthy()

    // Test fallback focus restoration when original trigger becomes hidden (e.g. desktop <-> mobile resize)
    const externalHiddenTrigger = document.createElement('button')
    externalHiddenTrigger.textContent = 'hidden-trigger'
    document.body.appendChild(externalHiddenTrigger)
    act(() => {
      controllerRef.current?.returnToContext()
    })
    act(() => {
      controllerRef.current?.openCapture('manual', externalHiddenTrigger)
    })
    externalHiddenTrigger.style.display = 'none'
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).not.toBe(externalHiddenTrigger)
    externalHiddenTrigger.remove()

    // Reopen capture and test Discard Confirmation Dialog
    await user.click(screen.getByRole('button', { name: '继续编辑草稿' }))
    const initialDraftId = controllerRef.current!.getState().draftId

    await user.click(screen.getByRole('button', { name: '清空当前草稿' }))
    const keepEditingBtn = screen.getByRole('button', { name: '继续编辑' })
    expect(document.activeElement).toBe(keepEditingBtn)

    // Escape cancels discard and preserves draft!
    fireEvent.keyDown(document, { key: 'Escape' })
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '返回后必须保留的草稿文字',
    )
    expect(controllerRef.current?.getState().draftId).toBe(initialDraftId)

    // Re-open and confirm discard -> fresh draftId and empty draft
    await user.click(screen.getByRole('button', { name: '清空当前草稿' }))
    await user.click(screen.getByRole('button', { name: '确认清空' }))
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByText('keep-me.png')).toBeNull()
    expect(controllerRef.current?.getState().draftId).not.toBe(initialDraftId)
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)
  })

  test('9. Unsynced logout split dialog counts unpersisted draft, GoToSync navigates/retries, keep-local and 2-step clear-local abort in-flight ops and invoke onLogout', async () => {
    const user = userEvent.setup()
    const holdSave = createDeferred<DraftSnapshot>()
    let observedSignal: AbortSignal | undefined
    const controlled = createControlledPort(async (_input, signal) => {
      observedSignal = signal
      return holdSave.promise
    })
    const onLogout = vi.fn(async () => {})
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          unsyncedCount={0}
          controllerRef={controllerRef}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    // Create an unpersisted in-memory draft even though host reports unsyncedCount=0
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '未落盘退出测试草稿')
    expect(controllerRef.current?.getState().effectiveUnsyncedCount).toBe(1)

    // Return to Workbench and click Logout -> LogoutSplitDialog shows 1 unsynced item
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))

    const dialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    expect(
      within(dialog).getByText(/当前设备有 1 项未同步草稿或待传原件，请选择本机数据的处理方式/),
    ).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '先去同步' })).toBeTruthy()

    // Click "先去同步" -> closes dialog and switches to Capture
    await user.click(within(dialog).getByRole('button', { name: '先去同步' }))
    expect(controllerRef.current?.getState().viewMode).toBe('capture')

    // Start an in-flight save, then trigger Logout -> keep-local must abort in-flight save & invoke onLogout('keep-local')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })

    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '保留本机未传项并退出' }))

    await waitFor(() => {
      expect(onLogout).toHaveBeenCalledWith('keep-local')
    })
    expect(observedSignal?.aborted).toBe(true)

    // Re-open logout -> 2-step clear-local -> invokes onLogout('clear-local') and clears in-memory draft
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '清空本机未传项并退出' }))
    await user.click(screen.getByRole('button', { name: '确认清空并退出' }))

    await waitFor(() => {
      expect(onLogout).toHaveBeenCalledWith('clear-local')
    })
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)
  })

  test('10. AccountView subview reflects SaveStatus and unsyncedCount, GoToSync triggers draftPort.retry for committed local draft, and logout rejection keeps dialog open with error', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const onLogout = vi.fn(async () => {
      throw Object.assign(new Error('network down'), { code: 'NETWORK_INTERRUPTED' })
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    // Save a draft to v1 local
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '已落盘待同步草稿')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(screen.getByText('仅本机')).toBeTruthy()
    })
    const savedDraftId = controllerRef.current!.getState().draftId

    // Open AccountView subview
    await user.click(screen.getByRole('button', { name: '账号与会话' }))
    expect(screen.getByRole('heading', { level: 1, name: '账号与会话' })).toBeTruthy()
    expect(screen.getByText('仅本机')).toBeTruthy()

    // Click Logout inside AccountView -> reject keeps dialog open with error
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '保留本机未传项并退出' }))
    await waitFor(() => {
      expect(onLogout).toHaveBeenCalledWith('keep-local')
    })
    const logoutDialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    expect(within(logoutDialog).getByRole('alert')).toBeTruthy()

    // Click "先去同步" -> navigates to Capture and calls draftPort.retry(draftId, 1)
    await user.click(within(logoutDialog).getByRole('button', { name: '先去同步' }))
    await waitFor(() => {
      expect(controlled.retrySpy).toHaveBeenCalledWith(savedDraftId, 1)
    })
    expect(controllerRef.current?.getState().viewMode).toBe('capture')
  })

  test('11. Browser harness mounts cleanly in StrictMode with synthetic in-memory DraftPort, held saves, port snapshots, and session switch', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const user = userEvent.setup()

    const harness = mountCaptureWorkspaceHarness(container, {
      scenario: 'signed-in',
      enableNativeCallbacks: true,
    })

    try {
      await waitFor(() => {
        expect(harness.getState().viewMode).toBe('workbench')
      })

      act(() => {
        harness.openCapture('camera')
      })
      await waitFor(() => {
        expect(harness.getState().viewMode).toBe('capture')
      })

      await user.type(within(container).getByLabelText('文字说明或粘贴内容'), 'Harness 集成校验')
      harness.holdNextSave()
      await user.click(within(container).getByRole('button', { name: '保存草稿' }))

      await waitFor(() => {
        expect(harness.getLog().saves).toHaveLength(1)
      })
      expect(harness.getState().saveState).toEqual({ state: 'unsaved' })

      act(() => {
        expect(harness.resolveHeldSave({ state: { state: 'local' } })).toBe(true)
      })
      await waitFor(() => {
        expect(harness.getState().saveState).toEqual({ state: 'local' })
      })

      const draftId = harness.getState().draftId
      act(() => {
        harness.emitPortSnapshot({
          draftId,
          version: 1,
          state: { state: 'synced' },
        })
      })
      expect(harness.getState().saveState).toEqual({ state: 'synced' })

      // Switch session A -> B -> clean reset
      expect(HARNESS_SESSION_A.userId).not.toBe(HARNESS_SESSION_B.userId)
      act(() => {
        harness.switchSession(HARNESS_SESSION_B)
      })
      await waitFor(() => {
        expect(harness.getState().hasDraftContent).toBe(false)
        expect(harness.getState().draftId).not.toBe(draftId)
      })
    } finally {
      act(() => {
        harness.unmount()
      })
      container.remove()
    }
  })

  test('12. [P0-1] Stale handle is inert across A -> B -> A (same sessionGeneration) and unmount, and getState() returns deeply frozen immutable snapshots', async () => {
    const user = userEvent.setup()
    const portA1 = createControlledPort()
    const portB = createControlledPort()
    const portA2 = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    const { rerender, unmount } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={portA1.port}
          controllerRef={controllerRef}
          onRequestNativeCamera={() => {}}
        />
      </StrictMode>,
    )

    const staleHandleA1 = controllerRef.current!
    expect(staleHandleA1).toBeTruthy()
    expect(Object.isFrozen(staleHandleA1)).toBe(true)

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.click(screen.getByRole('button', { name: '拍照' }))

    const liveSnapA1 = staleHandleA1.getState()
    const pendingA1 = liveSnapA1.pendingNativeRequest!
    expect(Object.isFrozen(liveSnapA1)).toBe(true)
    expect(Object.isFrozen(liveSnapA1.saveState)).toBe(true)
    expect(pendingA1).not.toBeNull()
    expect(Object.isFrozen(pendingA1)).toBe(true)
    expect(() => {
      ;(liveSnapA1 as { committedVersion: number }).committedVersion = 99
    }).toThrow(TypeError)
    expect(() => {
      ;(liveSnapA1.saveState as { state: string }).state = 'synced'
    }).toThrow(TypeError)
    expect(() => {
      ;(liveSnapA1.pendingNativeRequest as { kind: string }).kind = 'files'
    }).toThrow(TypeError)

    // Switch A -> B
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_B}
          sessionGeneration={1}
          draftPort={portB.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    const handleB = controllerRef.current!
    expect(handleB).not.toBe(staleHandleA1)

    // Add private content in Account B
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '账号 B 机密数据')
    const liveSnapB = handleB.getState()
    expect(liveSnapB.hasDraftContent).toBe(true)

    // Stale handle A1 MUST return a frozen detached snapshot for A1, NEVER leaking B's state, and all mutators MUST be inert
    const detachedFromA1 = staleHandleA1.getState()
    expect(Object.isFrozen(detachedFromA1)).toBe(true)
    expect(Object.isFrozen(detachedFromA1.saveState)).toBe(true)
    expect(detachedFromA1.sessionScopeKey).toBe(buildSessionScopeKey(SESSION_A, 1))
    expect(detachedFromA1.draftId).not.toBe(liveSnapB.draftId)
    expect(detachedFromA1.hasDraftContent).toBe(false)
    expect(detachedFromA1.sessionLocked).toBe(true)

    act(() => {
      staleHandleA1.returnToContext()
      staleHandleA1.openAccount()
      staleHandleA1.startNewDraft()
      expect(
        staleHandleA1.appendCapturedFiles(
          [makeFile('stale-inject.png', 'X', 'image/png')],
          'camera',
          pendingA1,
        ),
      ).toBe(false)
      expect(staleHandleA1.notifyNativeRequestCancelled('camera-append', pendingA1)).toBe(false)
      expect(
        staleHandleA1.notifyNativeRequestFailed('camera-append', 'CAPTURE_FAILED', pendingA1),
      ).toBe(false)
    })
    expect(handleB.getState().viewMode).toBe('capture')
    expect(handleB.getState().hasDraftContent).toBe(true)
    expect(screen.queryByText('stale-inject.png')).toBeNull()

    // Round-trip B -> A with the EXACT SAME sessionGeneration=1: epoch bumped, so staleHandleA1 MUST STILL be inert!
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={portA2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    const handleA2 = controllerRef.current!
    expect(handleA2).not.toBe(staleHandleA1)
    expect(handleA2).not.toBe(handleB)

    act(() => {
      staleHandleA1.openCapture('camera')
      expect(
        staleHandleA1.appendCapturedFiles(
          [makeFile('zombie-a1.png', 'Z', 'image/png')],
          'camera',
          pendingA1,
        ),
      ).toBe(false)
    })
    expect(handleA2.getState().viewMode).toBe('workbench')
    expect(handleA2.getState().hasDraftContent).toBe(false)
    expect(staleHandleA1.getState().draftId).toBe('')

    // Unmount -> handleA2 becomes inert and returns frozen detached snapshot
    unmount()
    const afterUnmountSnap = handleA2.getState()
    expect(Object.isFrozen(afterUnmountSnap)).toBe(true)
    expect(afterUnmountSnap.sessionScopeKey).toBe(buildSessionScopeKey(SESSION_A, 1))
    expect(afterUnmountSnap.draftId).toBe('')
    expect(afterUnmountSnap.sessionLocked).toBe(true)
    act(() => {
      handleA2.openCapture('manual')
      expect(
        handleA2.addDraftFiles([makeFile('after-unmount.png', 'U', 'image/png')], 'file'),
      ).toBe(false)
    })
  })

  test('13. [P0-2 & P2-3] conflict and failed(localCopy:false) never advance committedVersion or clear dirtySinceCommit across boot, subscribe, and save receipts; stale rejected save receipt preserves dirtySinceCommit', async () => {
    const user = userEvent.setup()

    expect(isVersionCommittingState({ state: 'local' })).toBe(true)
    expect(isVersionCommittingState({ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true })).toBe(true)
    expect(isVersionCommittingState({ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false })).toBe(false)
    expect(isVersionCommittingState({ state: 'conflict', baseVersion: 1, currentVersion: 4 })).toBe(false)

    // Boot case A: initialSnapshot is conflict -> committedVersion must equal baseVersion (1), NOT currentVersion/version (5)
    const conflictDraftId = '33333333-3333-4333-8333-333333333333'
    const bootPortA = createControlledPort()
    const bootRefA = createRef<CaptureWorkspaceHandle | null>()
    const { unmount: unmountBootA } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={bootPortA.port}
          initialDraftId={conflictDraftId}
          initialSnapshot={{
            draftId: conflictDraftId,
            version: 5,
            state: { state: 'conflict', baseVersion: 1, currentVersion: 5 },
          }}
          controllerRef={bootRefA}
        />
      </StrictMode>,
    )
    expect(bootRefA.current?.getState().committedVersion).toBe(1)
    unmountBootA()

    // Boot case B: initialSnapshot is failed(localCopy:false) with version 3 -> committedVersion must be 0
    const failedDraftId = '44444444-4444-4444-8444-444444444444'
    const bootPortB = createControlledPort()
    const bootRefB = createRef<CaptureWorkspaceHandle | null>()
    const { unmount: unmountBootB } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={bootPortB.port}
          initialDraftId={failedDraftId}
          initialSnapshot={{
            draftId: failedDraftId,
            version: 3,
            state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false },
          }}
          controllerRef={bootRefB}
        />
      </StrictMode>,
    )
    expect(bootRefB.current?.getState().committedVersion).toBe(0)
    unmountBootB()

    // Runtime subscribe & save receipt checks
    let saveMode: 'v1-synced' | 'conflict-receipt' | 'failed-no-local' | 'stale-downgrade' = 'v1-synced'
    const controlled = createControlledPort(async (input) => {
      if (saveMode === 'v1-synced') {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      if (saveMode === 'conflict-receipt') {
        return {
          draftId: input.draftId,
          version: 6,
          state: { state: 'conflict', baseVersion: 1, currentVersion: 6 },
        }
      }
      if (saveMode === 'failed-no-local') {
        return {
          draftId: input.draftId,
          version: 2,
          state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false },
        }
      }
      // stale-downgrade: same version 1 downgrading synced -> local
      return {
        draftId: input.draftId,
        version: 1,
        state: { state: 'local' },
      }
    })

    const controllerRef = createRef<CaptureWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '基线 v1')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(1)
    })
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(false)
    const activeDraftId = controllerRef.current!.getState().draftId

    // Edit draft so dirtySinceCommit === true
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), ' + 未保存修改')
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // P2-3 & REQ-A11-01 #1: Abnormal non-expectedVersion+1 save receipt (v1 local when expectedVersion=1) rejects as INVALID_RECEIPT and preserves committedVersion=1 & dirtySinceCommit=true!
    saveMode = 'stale-downgrade'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(2)
      expect(controllerRef.current?.getState().operationPhase).toBe('idle')
    })
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'INVALID_RECEIPT',
      localCopy: false,
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // subscribe() conflict snapshot (version 4) must NOT advance committedVersion or clear dirtySinceCommit
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 4,
        state: { state: 'conflict', baseVersion: 1, currentVersion: 4 },
      })
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'conflict',
      baseVersion: 1,
      currentVersion: 4,
    })

    // subscribe() failed(localCopy: false) snapshot (version 5) must NOT advance committedVersion or clear dirtySinceCommit
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 5,
        state: { state: 'failed', code: 'LOCAL_QUOTA', localCopy: false },
      })
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // save() returning conflict receipt (version 6) must NOT advance committedVersion or clear dirtySinceCommit
    saveMode = 'conflict-receipt'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({
        state: 'conflict',
        baseVersion: 1,
        currentVersion: 6,
      })
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // save() returning failed(localCopy: false) receipt (version 2) must NOT advance committedVersion or clear dirtySinceCommit
    saveMode = 'failed-no-local'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({
        state: 'failed',
        code: 'LOCAL_QUOTA',
        localCopy: false,
      })
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
  })

  test('14. [P0-3] Same-version synced -> partial/syncing/local/unsaved and impossible (version, state) snapshots are rejected while subscribe syncing -> local remains allowed', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort(async (input) => ({
      draftId: input.draftId,
      version: 1,
      state: { state: 'syncing' },
    }))
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '同版本降级防护')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({ state: 'syncing' })
    })
    const activeDraftId = controllerRef.current!.getState().draftId

    // Subscribe syncing -> local is allowed (cancel flow)
    act(() => {
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'local' } })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'local' })

    // Advance to partial -> reject partial -> local
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 1,
        state: { state: 'partial', pendingCount: 2 },
      })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'partial',
      pendingCount: 2,
    })
    act(() => {
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'local' } })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'partial',
      pendingCount: 2,
    })

    // Advance to synced -> reject syncing, partial, local, unsaved on same version 1 AND impossible (0, synced)
    act(() => {
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'synced' } })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })

    act(() => {
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'syncing' } })
      controlled.emit({
        draftId: activeDraftId,
        version: 1,
        state: { state: 'partial', pendingCount: 1 },
      })
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'local' } })
      controlled.emit({ draftId: activeDraftId, version: 1, state: { state: 'unsaved' } })
      controlled.emit({ draftId: activeDraftId, version: 0, state: { state: 'synced' } })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
  })

  test('15. [P1-1] logoutInFlightRef resets across session switch so Account B is never blocked by a hanging Account A logout', async () => {
    const user = userEvent.setup()
    const portA = createControlledPort()
    const portB = createControlledPort()
    const logoutADeferred = createDeferred<void>()
    let logoutCalls = 0
    const onLogout = vi.fn(async () => {
      logoutCalls += 1
      if (logoutCalls === 1) {
        return logoutADeferred.promise
      }
    })

    const { rerender } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={portA.port}
          unsyncedCount={0}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    // Start hanging logout in Account A
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '确认退出登录' }))
    expect(onLogout).toHaveBeenCalledTimes(1)

    // Host switches to Account B while A's logout promise is still unsettled
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_B}
          sessionGeneration={2}
          draftPort={portB.port}
          unsyncedCount={0}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    // Account B MUST be able to trigger logout immediately!
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '确认退出登录' }))
    await waitFor(() => {
      expect(onLogout).toHaveBeenCalledTimes(2)
    })

    // Late rejection of A's logout must not affect B
    await act(async () => {
      logoutADeferred.reject(new Error('stale A logout failed'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('16. [P1-2] LOCAL_QUOTA on v1+ sets localCopy: false instead of falsely reporting localCopy: true', async () => {
    let calls = 0
    const controlled = createControlledPort(async (input) => {
      calls += 1
      if (calls === 1) {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      throw Object.assign(new Error('quota exceeded on v2'), { code: 'LOCAL_QUOTA' })
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    const { container } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    const workspace = within(container)
    fireEvent.click(workspace.getByRole('button', { name: /手动记录/ }))
    const text = () => workspace.getByLabelText<HTMLTextAreaElement>('文字说明或粘贴内容')
    // The text-only port settles immediately. Flush each actual save and
    // its React updates before the next edit, without polling the handle.
    async function save() {
      await act(async () => {
        fireEvent.click(workspace.getByRole('button', { name: '保存草稿' }))
      })
    }
    fireEvent.change(text(), { target: { value: 'v1 已保存' } })
    await save()
    expect(controllerRef.current?.getState().committedVersion).toBe(1)

    // Edit and trigger LOCAL_QUOTA on v2 save
    fireEvent.change(text(), { target: { value: text().value + ' + v2 超配额' } })
    await save()
    expect(controlled.saveSpy.mock.calls.map(([input]) => [input.expectedVersion, input.text])).toEqual([
      [0, 'v1 已保存'], [1, 'v1 已保存 + v2 超配额'],
    ])
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'LOCAL_QUOTA',
      localCopy: false,
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
  })

  test('17. [P1-3 & P1-4] describeNativeFailure never echoes raw URLs/tokens; native cancel/fail rejected when idle, mismatched, after startNewDraft, or when sessionLocked; removing retake target clears pending retake', () => {
    const controlled = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    const { container } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onRequestNativeCamera={() => {}}
          onRequestNativeAlbum={() => {}}
        />
      </StrictMode>,
    )

    // Each native request starts in the click handler. Keep callbacks and
    // their assertions in this mount, without queued keystrokes or timers.
    const workspace = within(container)
    const click = (name: string | RegExp) => fireEvent.click(workspace.getByRole('button', { name }))
    click(/拍照或选图/)
    fireEvent.change(workspace.getByLabelText('文字说明或粘贴内容'), { target: { value: '原生回调安全检查' } })

    const idleScope = controllerRef.current!.getState().sessionScopeKey
    const idleDraftId = controllerRef.current!.getState().draftId
    const dummyBinding = {
      requestId: 'dummy-idle-req-99',
      sessionScopeKey: idleScope,
      draftId: idleDraftId,
      requestSeq: 99,
    }

    // No pending native request -> cancel & fail MUST return false
    act(() => {
      expect(controllerRef.current?.notifyNativeRequestCancelled('camera-append', dummyBinding)).toBe(
        false,
      )
      expect(
        controllerRef.current?.notifyNativeRequestFailed(
          'camera-append',
          'CAPTURE_FAILED',
          dummyBinding,
        ),
      ).toBe(false)
    })

    // Start camera-append -> mismatched kind/origin rejected; direct addDraftFiles does not clear pending
    click('拍照')
    const camReq = controllerRef.current!.getState().pendingNativeRequest!
    expect(camReq.kind).toBe('camera-append')
    act(() => {
      expect(controllerRef.current?.notifyNativeRequestCancelled('album', camReq)).toBe(false)
      expect(controllerRef.current?.notifyNativeRequestFailed('files', 'READ_FAILED', camReq)).toBe(
        false,
      )
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('wrong-origin.png', 'W', 'image/png')],
          'album',
          camReq,
        ),
      ).toBe(false)
      expect(
        controllerRef.current?.addDraftFiles(
          [makeFile('from-album.png', 'A', 'image/png')],
          'album',
        ),
      ).toBe(true)
    })
    expect(controllerRef.current?.getState().pendingNativeRequest?.kind).toBe('camera-append')

    // P1-3: Fail with malicious raw code containing URL, token, and path -> ZERO raw echo in alert!
    act(() => {
      expect(
        controllerRef.current?.notifyNativeRequestFailed(
          'camera-append',
          'https://evil.example/cb?token=sk_secret_98765&file=C:\\Users\\lab\\private.key',
          camReq,
        ),
      ).toBe(true)
    })
    const alertEl = workspace.getByTestId('workspace-action-error')
    expect(alertEl.textContent).toContain('相机拍摄未能完成')
    expect(alertEl.textContent).not.toContain('evil.example')
    expect(alertEl.textContent).not.toContain('sk_secret_98765')
    expect(alertEl.textContent).not.toContain('private.key')
    expect(alertEl.textContent).not.toContain('https://')

    // Allowlisted code produces localized specific message without echoing code verbatim
    click('相册多选')
    const albumReq = controllerRef.current!.getState().pendingNativeRequest!
    act(() => {
      expect(
        controllerRef.current?.notifyNativeRequestFailed(
          'album',
          'PERMISSION_DENIED_PERMANENTLY',
          albumReq,
        ),
      ).toBe(true)
    })
    expect(workspace.getByTestId('workspace-action-error').textContent).toContain('永久拒绝')
    expect(workspace.getByTestId('workspace-action-error').textContent).not.toContain(
      'PERMISSION_DENIED_PERMANENTLY',
    )

    // Pending camera-retake cleared when target item is removed via UI
    click(/重拍\/替换第 1 项：from-album\.png/)
    const retakeReq = controllerRef.current!.getState().pendingNativeRequest!
    expect(retakeReq.kind).toBe('camera-retake')
    click(/移除第 1 项：from-album\.png/)
    expect(controllerRef.current?.getState().pendingNativeRequest).toBeNull()
    act(() => {
      expect(
        controllerRef.current?.notifyNativeRequestCancelled('camera-retake', retakeReq),
      ).toBe(false)
    })

    // Pending native request invalidated after startNewDraft()
    click('拍照')
    const preClearReq = controllerRef.current!.getState().pendingNativeRequest!
    expect(preClearReq.kind).toBe('camera-append')
    act(() => {
      controllerRef.current?.startNewDraft()
    })
    act(() => {
      expect(
        controllerRef.current?.notifyNativeRequestCancelled('camera-append', preClearReq),
      ).toBe(false)
      expect(
        controllerRef.current?.notifyNativeRequestFailed(
          'camera-append',
          'CAPTURE_FAILED',
          preClearReq,
        ),
      ).toBe(false)
    })

    // Pending native request rejected when session becomes locked via SESSION_EXPIRED
    click('拍照')
    const preLockReq = controllerRef.current!.getState().pendingNativeRequest!
    const activeDraftId = controllerRef.current!.getState().draftId
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 0,
        state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: false },
      })
    })
    expect(controllerRef.current?.getState().sessionLocked).toBe(true)
    act(() => {
      expect(
        controllerRef.current?.notifyNativeRequestCancelled('camera-append', preLockReq),
      ).toBe(false)
      expect(
        controllerRef.current?.notifyNativeRequestFailed(
          'camera-append',
          'PERMISSION_DENIED',
          preLockReq,
        ),
      ).toBe(false)
    })
  })

  test('18. [P1-5] Cancelling an in-flight v2 save when v1 is already synced aborts save signal and NEVER calls draftPort.cancel(draftId, 1)', async () => {
    const user = userEvent.setup()
    const save2Deferred = createDeferred<DraftSnapshot>()
    let save2Signal: AbortSignal | undefined
    let callCount = 0

    const controlled = createControlledPort(async (input, signal) => {
      callCount += 1
      if (callCount === 1) {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      save2Signal = signal
      return save2Deferred.promise
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), 'v1 已同步')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    })

    // Edit to create v2 save, then cancel while saving
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), ' + v2 修改')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(2)
    })

    await user.click(screen.getByRole('button', { name: '停止本次保存' }))
    expect(save2Signal?.aborted).toBe(true)
    expect(controlled.cancelSpy).not.toHaveBeenCalled()
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
  })

  test('19. [P1-6] Signed-out boot ignores initialDraftId/initialDraft/initialSnapshot, and signed-in initial SESSION_EXPIRED snapshot locks immediately', async () => {
    const user = userEvent.setup()
    const leakedDraftId = '55555555-5555-4555-8555-555555555555'
    const signedOutPort = createControlledPort()
    const signedOutRef = createRef<CaptureWorkspaceHandle | null>()

    const { unmount } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={null}
          draftPort={signedOutPort.port}
          initialDraftId={leakedDraftId}
          initialDraft={{ text: '绝密未登录泄漏内容', items: [] }}
          initialSnapshot={{
            draftId: leakedDraftId,
            version: 2,
            state: { state: 'synced' },
          }}
          controllerRef={signedOutRef}
        />
      </StrictMode>,
    )

    expect(signedOutRef.current?.getState().draftId).not.toBe(leakedDraftId)
    expect(signedOutRef.current?.getState().hasDraftContent).toBe(false)
    expect(signedOutRef.current?.getState().committedVersion).toBe(0)
    expect(signedOutRef.current?.getState().saveState).toEqual({ state: 'unsaved' })
    expect(screen.queryByText(/绝密未登录泄漏内容/)).toBeNull()
    unmount()

    // Signed-in boot with SESSION_EXPIRED snapshot -> sessionLocked === true immediately
    const expiredDraftId = '66666666-6666-4666-8666-666666666666'
    const lockedPort = createControlledPort()
    const lockedRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={lockedPort.port}
          initialDraftId={expiredDraftId}
          initialDraft={{ text: '过期会话保留草稿', items: [] }}
          initialSnapshot={{
            draftId: expiredDraftId,
            version: 1,
            state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
          }}
          controllerRef={lockedRef}
        />
      </StrictMode>,
    )

    expect(lockedRef.current?.getState().sessionLocked).toBe(true)
    expect(lockedRef.current?.getState().committedVersion).toBe(1)

    await user.click(screen.getByRole('button', { name: '继续编辑草稿' }))
    expect(screen.getByTestId('session-locked-banner')).toBeTruthy()
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).disabled).toBe(true)
    expect(lockedPort.saveSpy).not.toHaveBeenCalled()
  })

  test('20. [P2-2 & P2-4] Throwing onDraftSnapshotAccepted does not corrupt synced state; handleRetry preserves newer subscribe notice; accountProps cannot override workspace session; capture header Back protects unsubmitted external draft', async () => {
    const user = userEvent.setup()

    // P2-4: accountProps cannot override workspace-controlled session={null}
    const forgedAccountProps = {
      session: SESSION_B,
    } as unknown as AccountSectionCallbacks
    const { unmount: unmountSignedOut } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={null}
          draftPort={null}
          accountProps={forgedAccountProps}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('heading', { level: 2, name: '登录私人空间' })).toBeTruthy()
    unmountSignedOut()

    // P2-2: Throwing onDraftSnapshotAccepted outside runSave try/catch never corrupts synced state
    let saveAttempt = 0
    const controlled = createControlledPort(async (input) => {
      saveAttempt += 1
      return {
        draftId: input.draftId,
        version: saveAttempt,
        state: saveAttempt === 1 ? { state: 'local' } : { state: 'synced' },
      }
    })
    controlled.retrySpy.mockImplementation(async (draftId, version) => {
      controlled.emit({
        draftId,
        version,
        state: { state: 'synced' },
      })
    })
    const throwingObserver = vi.fn(() => {
      throw new Error('observer boom')
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onDraftSnapshotAccepted={throwingObserver}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '观察者异常隔离测试')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({ state: 'local' })
    })
    expect(throwingObserver).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()

    // P2-4: handleRetry when subscribe() already emitted synced during retry() must NOT clobber synced notice
    await user.click(screen.getByTestId('workspace-retry-btn'))
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    })
    expect(screen.getByTestId('workspace-status-notice').textContent).toContain('已收到服务器核验回执')
    expect(screen.getByTestId('workspace-status-notice').textContent).not.toContain('正在等待端口状态更新')

    // Second save -> synced receipt directly from save() with throwing observer stays synced!
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), ' v2')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(2)
    })
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()

    // P2-4: Capture header "返回工作台" delegates to CapturePreview cancel and protects unsubmitted external draft
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'UNSUBMITTED/path/file.raw')
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    expect(controllerRef.current?.getState().viewMode).toBe('capture')
    expect(screen.getByText(/尚未点击「添加位置引用」/)).toBeTruthy()
  })

  test('21. [P2-1] LogoutSplitDialog close restores visible fallback focus if trigger is hidden; GoToSync already in capture focuses save control immediately without leaving dangling focus state; view switches close open dialogs', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    // Enter capture and type draft content so "保存草稿" is enabled
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '焦点恢复验证')

    // Open LogoutSplitDialog while ALREADY in capture, then click "先去同步"
    const logoutBtn = screen.getByRole('button', { name: /退出登录/ })
    await user.click(logoutBtn)
    const dialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    await user.click(within(dialog).getByRole('button', { name: '先去同步' }))

    // Wait for rAF to settle: focus must land on the enabled "保存草稿" button (not body or logout button)
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '保存草稿' }))
    })

    // Re-open LogoutSplitDialog, hide trigger, and close via Cancel -> rAF fallback must move focus off document.body
    await user.click(logoutBtn)
    logoutBtn.style.display = 'none'
    const dialog2 = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    await user.click(within(dialog2).getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).not.toBe(logoutBtn)
    })
    logoutBtn.style.display = ''

    // Opening AccountView closes any open Discard Dialog
    await user.click(screen.getByRole('button', { name: '清空当前草稿' }))
    expect(screen.getByRole('dialog', { name: '确认清空当前草稿？', hidden: true })).toBeTruthy()
    act(() => {
      controllerRef.current?.openAccount()
    })
    expect(controllerRef.current?.getState().viewMode).toBe('account')
    expect(screen.queryByRole('dialog', { name: '确认清空当前草稿？', hidden: true })).toBeNull()
  })

  test('22. [2nd-Round P1 & P2] subscribe SESSION_EXPIRED aborts in-flight save, clears pending native request & blocks late save resolution; GoToSync prioritizes 保存草稿 over open external sub-form submit', async () => {
    const user = userEvent.setup()
    let saveSignal: AbortSignal | undefined
    let resolveSave: ((snap: DraftSnapshot) => void) | null = null
    const controlled = createControlledPort(
      (_input, signal) =>
        new Promise<DraftSnapshot>((resolve) => {
          saveSignal = signal
          resolveSave = resolve
        }),
    )
    const onSessionExpired = vi.fn()
    const onRequestNativeCamera = vi.fn()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onSessionExpired={onSessionExpired}
          onRequestNativeCamera={onRequestNativeCamera}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    const textarea = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textarea, '会话过期中断保护草稿')

    // Also open external location sub-form and verify GoToSync focuses 保存草稿 (not 添加位置引用)
    await user.click(screen.getByRole('button', { name: /仅登记位置/ }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    const logoutDialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    await user.click(within(logoutDialog).getByRole('button', { name: '先去同步' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '保存草稿' }))
    })

    // Trigger pending native camera request AND start an in-flight save
    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(controllerRef.current?.getState().pendingNativeRequest?.kind).toBe('camera-append')

    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })
    expect(saveSignal?.aborted).toBe(false)
    expect(controllerRef.current?.getState().operationPhase).toBe('saving')

    // Subscribe delivers SESSION_EXPIRED mid-save -> must abort save, reset phase to idle, clear pendingNativeRequest, lock session
    const activeDraftId = controllerRef.current!.getState().draftId
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 0,
        state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: false },
      })
    })

    expect(saveSignal?.aborted).toBe(true)
    expect(controllerRef.current?.getState().sessionLocked).toBe(true)
    expect(controllerRef.current?.getState().operationPhase).toBe('idle')
    expect(controllerRef.current?.getState().pendingNativeRequest).toBeNull()
    expect(onSessionExpired).toHaveBeenCalledTimes(1)

    // Late save resolution after SESSION_EXPIRED lock must NOT overwrite failed(SESSION_EXPIRED)
    act(() => {
      resolveSave?.({
        draftId: activeDraftId,
        version: 1,
        state: { state: 'local' },
      })
    })
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({
        state: 'failed',
        code: 'SESSION_EXPIRED',
        localCopy: false,
      })
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(0)
    expect(textarea.value).toBe('会话过期中断保护草稿')
  })

  test('23. [REQ-A11-01 #1] Save only accepts committing receipts matching expectedVersion + 1; same-version (v1) and skipped-version (v4) receipts preserve input, baseline v1, and dirtySinceCommit=true', async () => {
    const user = userEvent.setup()
    let mode: 'v1' | 'same-v1' | 'skip-v4' | 'valid-v2' = 'v1'
    const accepted: DraftSnapshot[] = []
    const controlled = createControlledPort(async (input) => {
      if (mode === 'v1') {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      if (mode === 'same-v1') {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      if (mode === 'skip-v4') {
        return { draftId: input.draftId, version: 4, state: { state: 'synced' } }
      }
      return { draftId: input.draftId, version: 2, state: { state: 'synced' } }
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onDraftSnapshotAccepted={(s) => accepted.push(s)}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    const textarea = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textarea, '第一版正文')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(1)
    })
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(false)
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })

    // Edit text after v1 synced
    await user.type(textarea, ' + 第二版补充')
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // Abnormal same-version receipt (expectedVersion=1 -> returns v1 synced): MUST reject!
    mode = 'same-v1'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(2)
      expect(controllerRef.current?.getState().operationPhase).toBe('idle')
    })
    expect(controlled.saveSpy.mock.calls[1]![0].expectedVersion).toBe(1)
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'INVALID_RECEIPT',
      localCopy: false,
    })
    expect(textarea.value).toBe('第一版正文 + 第二版补充')
    expect(screen.getByTestId('workspace-action-error').textContent).toContain('预期版本不符')

    // Abnormal skipped-version receipt (expectedVersion=1 -> returns v4 synced): MUST reject and NEVER advance to 4!
    mode = 'skip-v4'
    await user.click(screen.getByRole('button', { name: '立即重试保存' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(3)
      expect(controllerRef.current?.getState().operationPhase).toBe('idle')
    })
    expect(controlled.saveSpy.mock.calls[2]![0].expectedVersion).toBe(1)
    expect(controllerRef.current?.getState().committedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'INVALID_RECEIPT',
      localCopy: false,
    })
    expect(textarea.value).toBe('第一版正文 + 第二版补充')
    expect(accepted).toHaveLength(1)

    // Control: valid expectedVersion + 1 === 2 receipt commits cleanly!
    mode = 'valid-v2'
    await user.click(screen.getByRole('button', { name: '立即重试保存' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(2)
    })
    expect(controlled.saveSpy.mock.calls[3]![0].expectedVersion).toBe(1)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(false)
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(accepted).toHaveLength(2)
  })

  test('24. [REQ-A11-01 #2] Subscribe push of v1 synced during suspended onPrepareDraftFiles followed by LOCAL_QUOTA never clears dirtySinceCommit or skips real save on retry', async () => {
    const user = userEvent.setup()
    let prepareAttempt = 0
    const prepare1 = createDeferred<void>()
    let saveMode: 'conflict' | 'ok' = 'conflict'
    const controlled = createControlledPort(async (input) => {
      if (saveMode === 'conflict') {
        throw Object.assign(new Error('conflict'), {
          code: 'VERSION_CONFLICT',
          details: { baseVersion: 0, currentVersion: 1 },
        })
      }
      return {
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'local' },
      }
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onPrepareDraftFiles={async () => {
            prepareAttempt += 1
            if (prepareAttempt === 1) {
              return prepare1.promise
            }
          }}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /导入文件/ }))
    const textarea = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textarea, '初始未存实验记录 + CSV 原始数据')
    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: { files: [makeFile('batch.csv', 't,v\n0,1.2\n', 'text/csv')] },
    })

    const draftId = controllerRef.current!.getState().draftId

    // Click Save -> suspends inside onPrepareDraftFiles before draftPort.save is ever called
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(prepareAttempt).toBe(1)
    })
    expect(controlled.saveSpy).toHaveBeenCalledTimes(0)

    // Subscribe delivers v1 synced from another client/source while prepare is suspended
    act(() => {
      controlled.emit({
        draftId,
        version: 1,
        state: { state: 'synced' },
      })
    })

    // Reject onPrepareDraftFiles with LOCAL_QUOTA
    await act(async () => {
      prepare1.reject(Object.assign(new Error('quota'), { code: 'LOCAL_QUOTA' }))
    })

    await waitFor(() => {
      expect(controllerRef.current?.getState().operationPhase).toBe('idle')
    })

    expect(controlled.saveSpy).toHaveBeenCalledTimes(0)
    expect(controllerRef.current?.getState().committedVersion).toBe(0)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'LOCAL_QUOTA',
      localCopy: false,
    })
    expect(textarea.value).toBe('初始未存实验记录 + CSV 原始数据')
    expect(screen.getByText('batch.csv')).toBeTruthy()

    // Retry MUST call real draftPort.save(expectedVersion: 0) (never draftPort.retry(draftId, 1)) -> walks into conflict!
    await user.click(screen.getByRole('button', { name: '立即重试保存' }))
    await waitFor(() => {
      expect(controlled.saveSpy).toHaveBeenCalledTimes(1)
    })
    expect(controlled.retrySpy).toHaveBeenCalledTimes(0)
    expect(controlled.saveSpy.mock.calls[0]![0].expectedVersion).toBe(0)
    expect(controlled.saveSpy.mock.calls[0]![0].files[0]?.name).toBe('batch.csv')
    expect(controllerRef.current?.getState().saveState).toEqual({
      state: 'conflict',
      baseVersion: 0,
      currentVersion: 1,
    })
    expect(controllerRef.current?.getState().committedVersion).toBe(0)
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(true)

    // And when the port accepts expectedVersion=0 cleanly, Save commits v1!
    saveMode = 'ok'
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(1)
    })
    expect(controllerRef.current?.getState().dirtySinceCommit).toBe(false)
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'local' })
  })

  test('25. [REQ-A11-01 #3] Late subscribe messages after SESSION_EXPIRED lock never overwrite or forward; stale retry rejection never downgrades newer version or same-version synced', async () => {
    const user = userEvent.setup()

    // Part A: subscribe SESSION_EXPIRED lock blocks ALL subsequent subscribe pushes
    const acceptedA: DraftSnapshot[] = []
    const onSessionExpiredA = vi.fn()
    const portA = createControlledPort()
    const refA = createRef<CaptureWorkspaceHandle | null>()

    const { unmount: unmountA } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={portA.port}
          controllerRef={refA}
          onSessionExpired={onSessionExpiredA}
          onDraftSnapshotAccepted={(s) => acceptedA.push(s)}
        />
      </StrictMode>,
    )

    const draftIdA = refA.current!.getState().draftId
    act(() => {
      portA.emit({
        draftId: draftIdA,
        version: 0,
        state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: false },
      })
    })
    expect(refA.current?.getState().sessionLocked).toBe(true)
    expect(onSessionExpiredA).toHaveBeenCalledTimes(1)

    // Late v1 synced push after lock MUST be ignored completely!
    act(() => {
      portA.emit({
        draftId: draftIdA,
        version: 1,
        state: { state: 'synced' },
      })
      portA.emit({
        draftId: draftIdA,
        version: 2,
        state: { state: 'local' },
      })
    })
    expect(refA.current?.getState().sessionLocked).toBe(true)
    expect(refA.current?.getState().committedVersion).toBe(0)
    expect(refA.current?.getState().saveState).toEqual({
      state: 'failed',
      code: 'SESSION_EXPIRED',
      localCopy: false,
    })
    expect(acceptedA.map((s) => s.state.state)).toEqual(['failed'])
    unmountA()

    // Part B: v1 local -> retry suspended -> subscribe v2 synced -> old retry rejects NETWORK_INTERRUPTED -> MUST keep v2 synced!
    const retryDeferred1 = createDeferred<void>()
    const portB = createControlledPort()
    portB.retrySpy.mockImplementationOnce(() => retryDeferred1.promise)
    const refB = createRef<CaptureWorkspaceHandle | null>()

    const { unmount: unmountB } = render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={portB.port} controllerRef={refB} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), 'v1 本机草稿重试竞态')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(refB.current?.getState().saveState).toEqual({ state: 'local' })
    })
    const draftIdB = refB.current!.getState().draftId

    await user.click(screen.getByTestId('workspace-retry-btn'))
    await waitFor(() => {
      expect(portB.retrySpy).toHaveBeenCalledWith(draftIdB, 1)
    })

    act(() => {
      portB.emit({ draftId: draftIdB, version: 2, state: { state: 'synced' } })
    })
    expect(refB.current?.getState().committedVersion).toBe(2)
    expect(refB.current?.getState().saveState).toEqual({ state: 'synced' })

    await act(async () => {
      retryDeferred1.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    await waitFor(() => {
      expect(refB.current?.getState().operationPhase).toBe('idle')
    })
    expect(refB.current?.getState().committedVersion).toBe(2)
    expect(refB.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()
    unmountB()

    // Part C: Same-version v1 local -> retry suspended -> subscribe v1 synced -> old retry rejects NETWORK_INTERRUPTED -> MUST keep v1 synced!
    const retryDeferred2 = createDeferred<void>()
    const portC = createControlledPort()
    portC.retrySpy.mockImplementationOnce(() => retryDeferred2.promise)
    const refC = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={portC.port} controllerRef={refC} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '同版本成功防降级')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(refC.current?.getState().saveState).toEqual({ state: 'local' })
    })
    const draftIdC = refC.current!.getState().draftId

    await user.click(screen.getByTestId('workspace-retry-btn'))
    await waitFor(() => {
      expect(portC.retrySpy).toHaveBeenCalledWith(draftIdC, 1)
    })
    act(() => {
      portC.emit({ draftId: draftIdC, version: 1, state: { state: 'synced' } })
    })
    await act(async () => {
      retryDeferred2.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    await waitFor(() => {
      expect(refC.current?.getState().operationPhase).toBe('idle')
    })
    expect(refC.current?.getState().committedVersion).toBe(1)
    expect(refC.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()
  })

  test('26. [REQ-A11-01 #4] Same-account same-generation DraftPort recovery (null -> port & port1 -> port2) preserves text, attachment order, draftId, and retry while invalidating old handles & subscriptions; cross-account/generation still isolates', async () => {
    const user = userEvent.setup()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    const { rerender } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={2}
          draftPort={null}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /导入文件/ }))
    const textarea = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textarea, '无端口期间录入的珍贵记录')
    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: {
        files: [
          makeFile('order-1.png', 'FIRST', 'image/png'),
          makeFile('order-2.csv', 'a,b\n1,2\n', 'text/csv'),
        ],
      },
    })

    // Save fails honestly because draftPort === null
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.getByTestId('no-draft-port-notice')).toBeTruthy()

    const oldNullHandle = controllerRef.current!
    const preservedDraftId = oldNullHandle.getState().draftId
    expect(oldNullHandle.getState().managedItemCount).toBe(2)

    // Recover DraftPort within the EXACT SAME session + sessionGeneration!
    const port1 = createControlledPort()
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={2}
          draftPort={port1.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    const liveHandle1 = controllerRef.current!
    expect(liveHandle1).not.toBe(oldNullHandle)
    // Old handle is dead!
    expect(oldNullHandle.getState().draftId).toBe('')
    expect(oldNullHandle.getState().sessionLocked).toBe(true)
    expect(
      oldNullHandle.addDraftFiles([makeFile('ghost.png', 'G', 'image/png')], 'file'),
    ).toBe(false)

    // Draft text, attachment order, draftId, and capture view are 100% preserved!
    expect(liveHandle1.getState().viewMode).toBe('capture')
    expect(liveHandle1.getState().draftId).toBe(preservedDraftId)
    expect(liveHandle1.getState().managedItemCount).toBe(2)
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '无端口期间录入的珍贵记录',
    )
    const cards = screen.getAllByRole('listitem')
    expect(cards.some((el) => el.textContent?.includes('order-1.png'))).toBe(true)
    expect(cards.some((el) => el.textContent?.includes('order-2.csv'))).toBe(true)
    expect(screen.getByTestId('workspace-status-notice').textContent).toContain('端口已恢复')

    // Retry immediately writes the preserved draft with exact order and draftId!
    await user.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(port1.saveSpy).toHaveBeenCalledTimes(1)
    })
    const saved1 = port1.saveSpy.mock.calls[0]![0]
    expect(saved1.draftId).toBe(preservedDraftId)
    expect(saved1.expectedVersion).toBe(0)
    expect(saved1.text).toBe('无端口期间录入的珍贵记录')
    expect(saved1.files.map((f) => f.name)).toEqual(['order-1.png', 'order-2.csv'])
    await waitFor(() => {
      expect(liveHandle1.getState().committedVersion).toBe(1)
    })

    // Swap port1 -> port2 on same session/gen: port1 unsubscribed, old handle1 dead, draft preserved!
    const port2 = createControlledPort()
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={2}
          draftPort={port2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )
    expect(port1.listenerCount()).toBe(0)
    expect(port2.listenerCount()).toBe(1)
    const liveHandle2 = controllerRef.current!
    expect(liveHandle2).not.toBe(liveHandle1)
    expect(liveHandle1.getState().draftId).toBe('')
    expect(liveHandle2.getState().draftId).toBe(preservedDraftId)

    // Historical push from old port1 MUST be ignored
    act(() => {
      port1.emitToAllHistorical({
        draftId: preservedDraftId,
        version: 1,
        state: { state: 'synced' },
      })
    })
    expect(liveHandle2.getState().saveState).toEqual({ state: 'local' })

    // Bumping sessionGeneration (same user) STILL enforces full isolation!
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={3}
          draftPort={port2.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )
    expect(controllerRef.current?.getState().hasDraftContent).toBe(false)
    expect(controllerRef.current?.getState().draftId).not.toBe(preservedDraftId)
    expect(controllerRef.current?.getState().viewMode).toBe('workbench')
  })

  test('27. [REQ-A11-01 #5] Native capture callbacks bind to (scope/epoch, draftId, requestSeq, targetId) and settle once; rejects late/duplicate/cross-draft/reopened callbacks while preserving explicit direct addDraftFiles', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const observedRequests: Array<{ kind: string; draftId: string; requestSeq: number }> = []
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onRequestNativeCamera={() => {}}
          onNativeCaptureRequested={(req) => {
            observedRequests.push({
              kind: req.kind,
              draftId: req.draftId,
              requestSeq: req.requestSeq,
            })
          }}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '旧草稿内容')

    // Click 拍照 on Draft 1, hold old handle, scope, and pending request
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const oldHandle = controllerRef.current!
    const oldScope = oldHandle.getState().sessionScopeKey
    const oldDraftId = oldHandle.getState().draftId
    const oldReq = oldHandle.getState().pendingNativeRequest!
    expect(oldReq.draftId).toBe(oldDraftId)

    // Explicitly clear Draft 1 -> Draft 2 and type new draft text
    await user.click(screen.getByRole('button', { name: '清空当前草稿' }))
    await user.click(screen.getByRole('button', { name: '确认清空' }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '新草稿内容')

    const newHandle = controllerRef.current!
    expect(newHandle).not.toBe(oldHandle)
    const newDraftId = newHandle.getState().draftId
    expect(newDraftId).not.toBe(oldDraftId)

    // Late callbacks from Draft 1 (via old handle, legacy string scope, or new handle with oldReq) MUST ALL fail!
    act(() => {
      expect(
        oldHandle.appendCapturedFiles(
          [makeFile('old-photo.jpg', 'OLD', 'image/jpeg')],
          'camera',
          oldReq,
        ),
      ).toBe(false)
      expect(
        (
          oldHandle.appendCapturedFiles as unknown as (
            f: File[],
            o: 'camera',
            s: string,
          ) => boolean
        )([makeFile('old-photo-legacy.jpg', 'OLD2', 'image/jpeg')], 'camera', oldScope),
      ).toBe(false)
      expect(
        newHandle.appendCapturedFiles(
          [makeFile('old-photo-via-new.jpg', 'OLD3', 'image/jpeg')],
          'camera',
          oldReq,
        ),
      ).toBe(false)
    })
    expect(newHandle.getState().managedItemCount).toBe(0)
    expect(screen.queryByText('old-photo.jpg')).toBeNull()

    // Same draft: cancel request #1, reopen camera request #2 -> late cancel/fail/success for #1 MUST NOT touch #2!
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const req1 = controllerRef.current!.getState().pendingNativeRequest!
    act(() => {
      expect(controllerRef.current?.notifyNativeRequestCancelled('camera-append', req1)).toBe(true)
    })

    await user.click(screen.getByRole('button', { name: '拍照' }))
    const req2 = controllerRef.current!.getState().pendingNativeRequest!
    expect(req2.requestSeq).toBe(req1.requestSeq + 1)

    act(() => {
      expect(controllerRef.current?.notifyNativeRequestCancelled('camera-append', req1)).toBe(false)
      expect(
        controllerRef.current?.notifyNativeRequestFailed('camera-append', 'CAPTURE_FAILED', req1),
      ).toBe(false)
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('late-req1.jpg', 'L1', 'image/jpeg')],
          'camera',
          req1,
        ),
      ).toBe(false)
    })
    expect(controllerRef.current?.getState().pendingNativeRequest?.requestSeq).toBe(req2.requestSeq)
    expect(controllerRef.current?.getState().managedItemCount).toBe(0)

    // Normal settle of req2 succeeds ONCE; duplicate settle of req2 fails!
    act(() => {
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('shot-req2.jpg', 'R2', 'image/jpeg')],
          'camera',
          req2,
        ),
      ).toBe(true)
    })
    expect(controllerRef.current?.getState().pendingNativeRequest).toBeNull()
    expect(controllerRef.current?.getState().managedItemCount).toBe(1)
    act(() => {
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('dup-req2.jpg', 'DUP', 'image/jpeg')],
          'camera',
          req2,
        ),
      ).toBe(false)
    })
    expect(controllerRef.current?.getState().managedItemCount).toBe(1)

    // Same-kind reopen without explicit cancel supersedes req3 -> req3 rejected, req4 succeeds once!
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const req3 = controllerRef.current!.getState().pendingNativeRequest!
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const req4 = controllerRef.current!.getState().pendingNativeRequest!
    expect(req4.requestSeq).toBe(req3.requestSeq + 1)

    // Explicit direct addDraftFiles appends without clobbering pending req4, and rejects wrong draftId
    act(() => {
      expect(
        controllerRef.current?.addDraftFiles(
          [makeFile('wrong-draft-direct.png', 'WD', 'image/png')],
          'drop',
          { draftId: oldDraftId },
        ),
      ).toBe(false)
      expect(
        controllerRef.current?.addDraftFiles(
          [makeFile('direct-drop.png', 'DD', 'image/png')],
          'drop',
          { sessionScopeKey: oldScope, draftId: newDraftId },
        ),
      ).toBe(true)
    })
    expect(controllerRef.current?.getState().pendingNativeRequest?.requestSeq).toBe(req4.requestSeq)
    expect(controllerRef.current?.getState().managedItemCount).toBe(2)

    act(() => {
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('late-req3.jpg', 'L3', 'image/jpeg')],
          'camera',
          req3,
        ),
      ).toBe(false)
      expect(
        controllerRef.current?.appendCapturedFiles(
          [makeFile('valid-req4.jpg', 'V4', 'image/jpeg')],
          'camera',
          req4,
        ),
      ).toBe(true)
    })
    expect(controllerRef.current?.getState().managedItemCount).toBe(3)

    // Retake target binding: start retake on item 1, then retake on item 2 -> old retake1 & mismatched target rejected, retake2 settles once!
    await user.click(screen.getByRole('button', { name: /重拍\/替换第 1 项：shot-req2\.jpg/ }))
    const retake1 = controllerRef.current!.getState().pendingNativeRequest!
    expect(retake1.kind).toBe('camera-retake')

    await user.click(screen.getByRole('button', { name: /重拍\/替换第 2 项：direct-drop\.png/ }))
    const retake2 = controllerRef.current!.getState().pendingNativeRequest!
    expect(retake2.kind).toBe('camera-retake')

    if (retake1.kind === 'camera-retake' && retake2.kind === 'camera-retake') {
      act(() => {
        expect(
          controllerRef.current?.replaceCapturedFile(
            retake1.targetId,
            makeFile('late-retake1.jpg', 'LR1', 'image/jpeg'),
            'camera',
            retake1,
          ),
        ).toBe(false)
        expect(
          controllerRef.current?.replaceCapturedFile(
            retake1.targetId,
            makeFile('wrong-target.jpg', 'WT', 'image/jpeg'),
            'camera',
            retake2,
          ),
        ).toBe(false)
        expect(
          controllerRef.current?.replaceCapturedFile(
            retake2.targetId,
            makeFile('retaken-2.jpg', 'OK2', 'image/jpeg'),
            'camera',
            retake2,
          ),
        ).toBe(true)
        // Duplicate retake settle rejected
        expect(
          controllerRef.current?.replaceCapturedFile(
            retake2.targetId,
            makeFile('dup-retake2.jpg', 'DR2', 'image/jpeg'),
            'camera',
            retake2,
          ),
        ).toBe(false)
      })
    }

    expect(screen.getByText('shot-req2.jpg')).toBeTruthy()
    expect(screen.getByText('retaken-2.jpg')).toBeTruthy()
    expect(screen.queryByText('direct-drop.png')).toBeNull()
    expect(screen.queryByText('dup-retake2.jpg')).toBeNull()
    expect(observedRequests.length).toBeGreaterThanOrEqual(6)
  })

  test('28. [REQ-A11-01 #6] Omitted onLogout host refuses to clear draft or fake success across BOTH Workbench/Capture and AccountView logout entries', async () => {
    const user = userEvent.setup()
    const controlled = createControlledPort()
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
        />
      </StrictMode>,
    )

    // Create unsaved text + file draft
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '未接退出宿主时绝不可清空的草稿')
    fireEvent.change(screen.getByTestId('capture-files-input'), {
      target: { files: [makeFile('preserve-me.png', 'KEEP', 'image/png')] },
    })

    // Entry 1: Return to Workbench -> click 退出登录 -> 清空本机未传项并退出 -> 确认清空并退出
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))

    const workbenchDialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    expect(within(workbenchDialog).getByRole('alert').textContent).toContain('退出登录宿主端口尚未接入')

    await user.click(within(workbenchDialog).getByRole('button', { name: '清空本机未传项并退出' }))
    const confirmClearDialog = screen.getByRole('dialog', {
      name: '二次确认：清空本机未传项并退出',
      hidden: true,
    })
    await user.click(within(confirmClearDialog).getByRole('button', { name: '确认清空并退出' }))

    // Dialog MUST stay open with alert, and draft MUST stay 100% intact!
    expect(
      screen.getByRole('dialog', {
        name: '二次确认：清空本机未传项并退出',
        hidden: true,
      }),
    ).toBeTruthy()
    expect(within(confirmClearDialog).getByRole('alert').textContent).toContain(
      '退出登录宿主端口尚未接入',
    )
    expect(controllerRef.current?.getState().hasDraftContent).toBe(true)
    expect(controllerRef.current?.getState().managedItemCount).toBe(1)

    // Close dialog via Escape and test Entry 2: AccountView subview logout!
    fireEvent.keyDown(document, { key: 'Escape' })
    await user.click(screen.getByRole('button', { name: '账号与会话' }))
    expect(screen.getByTestId('no-logout-host-notice').textContent).toContain(
      '退出登录宿主端口尚未接入',
    )

    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    const accountDialog = screen.getByRole('dialog', {
      name: '退出前请处理本机未同步项',
      hidden: true,
    })
    await user.click(within(accountDialog).getByRole('button', { name: '清空本机未传项并退出' }))
    const accountConfirmDialog = screen.getByRole('dialog', {
      name: '二次确认：清空本机未传项并退出',
      hidden: true,
    })
    await user.click(within(accountConfirmDialog).getByRole('button', { name: '确认清空并退出' }))

    // AccountView dialog MUST stay open with alert, and draft MUST stay 100% intact!
    await waitFor(() => {
      expect(within(accountConfirmDialog).getByRole('alert')).toBeTruthy()
    })
    expect(controllerRef.current?.getState().hasDraftContent).toBe(true)
    expect(controllerRef.current?.getState().managedItemCount).toBe(1)

    // Close dialog and return to draft -> verify exact text & file are untouched!
    fireEvent.keyDown(document, { key: 'Escape' })
    await user.click(screen.getByRole('button', { name: '回到当前草稿' }))
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '未接退出宿主时绝不可清空的草稿',
    )
    expect(screen.getByText('preserve-me.png')).toBeTruthy()
    // P2-1: Omitted onLogout in AccountView must NOT pollute Capture's actionError!
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()
  })

  test('29. [REQ-A11-01 Audit P1/P2] Same-session port teardown during logout never deadlocks dialog; mismatched conflict baseVersion rejected; same-version subscribe failure cannot downgrade synced; throwing native launcher clears pending; sessionLocked blocks startNewDraft', async () => {
    const user = userEvent.setup()

    // 1. P1-1: Host tears down draftPort (port -> null) during in-flight onLogout -> dialog must NOT deadlock when onLogout rejects!
    const logoutDeferred = createDeferred<void>()
    const port1 = createControlledPort()
    const onLogout = vi.fn(() => logoutDeferred.promise)

    const { rerender, unmount: unmount1 } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={port1.port}
          unsyncedCount={0}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await user.click(screen.getByRole('button', { name: '确认退出登录' }))
    expect(onLogout).toHaveBeenCalledTimes(1)

    // Host drops draftPort to null before /api/logout completes
    rerender(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={1}
          draftPort={null}
          unsyncedCount={0}
          onLogout={onLogout}
        />
      </StrictMode>,
    )

    await act(async () => {
      logoutDeferred.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    const dlg = screen.getByRole('dialog', { name: '确认退出当前账号', hidden: true })
    await waitFor(() => {
      expect(within(dlg).getByRole('alert')).toBeTruthy()
    })
    expect(within(dlg).getByRole('button', { name: '取消' })).toHaveProperty('disabled', false)
    unmount1()

    // 2. P1-2, P1-3, P2-2, P2-4, P2-5:
    let saveStep = 0
    const controlled = createControlledPort(async (input) => {
      saveStep += 1
      if (saveStep === 1) {
        return { draftId: input.draftId, version: 1, state: { state: 'synced' } }
      }
      if (saveStep === 2) {
        return { draftId: input.draftId, version: 2, state: { state: 'synced' } }
      }
      // Step 3 (expectedVersion=2): bogus conflict receipt with mismatched baseVersion=0 -> MUST reject as INVALID_RECEIPT!
      return {
        draftId: input.draftId,
        version: 2,
        state: { state: 'conflict', baseVersion: 0, currentVersion: 1 },
      }
    })
    const controllerRef = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={controlled.port}
          controllerRef={controllerRef}
          onRequestNativeCamera={() => {
            throw new Error('native camera bridge crashed')
          }}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    const textarea = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textarea, 'v1')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(1)
    })

    // P1-3: Late same-version subscribe failure after v1 synced must NOT downgrade synced!
    const activeDraftId = controllerRef.current!.getState().draftId
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 1,
        state: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
      })
    })
    expect(controllerRef.current?.getState().saveState).toEqual({ state: 'synced' })

    // Commit v2 synced
    await user.type(textarea, ' v2')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().committedVersion).toBe(2)
    })

    // P1-2: Edit & submit (expectedVersion=2) returning conflict(baseVersion: 0, currentVersion: 1) -> INVALID_RECEIPT!
    await user.type(textarea, ' v3')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(controllerRef.current?.getState().saveState).toEqual({
        state: 'failed',
        code: 'INVALID_RECEIPT',
        localCopy: false,
      })
    })

    // P2-2: Synchronous throw in onRequestNativeCamera clears pendingNativeRequest cleanly!
    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(controllerRef.current?.getState().pendingNativeRequest).toBeNull()
    expect(screen.getByTestId('workspace-action-error').textContent).toContain('相机拍摄未能完成')

    // P2-5: Open Discard Dialog -> subscribe SESSION_EXPIRED closes dialog and blocks handle.startNewDraft()
    await user.click(screen.getByRole('button', { name: '清空当前草稿' }))
    expect(screen.getByRole('dialog', { name: '确认清空当前草稿？', hidden: true })).toBeTruthy()
    act(() => {
      controlled.emit({
        draftId: activeDraftId,
        version: 2,
        state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
      })
    })
    expect(controllerRef.current?.getState().sessionLocked).toBe(true)
    expect(screen.queryByRole('dialog', { name: '确认清空当前草稿？', hidden: true })).toBeNull()

    act(() => {
      controllerRef.current?.startNewDraft()
    })
    expect(controllerRef.current?.getState().draftId).toBe(activeDraftId)
    expect(controllerRef.current?.getState().hasDraftContent).toBe(true)
  })

  test('30. [REQ-A11-02 #1] Cross-mount unique mandatory requestId blocks old bindings across unmount/remount of identical (session, generation=7, initialDraftId, port), covers all 4 native kinds, and enforces strict one-time settlement', async () => {
    const user = userEvent.setup()
    const fixedDraftId = '77777777-7777-4777-8777-777777777777'
    const controlled = createControlledPort()
    const ref1 = createRef<CaptureWorkspaceHandle | null>()

    const { unmount: unmountFirst } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={7}
          initialDraftId={fixedDraftId}
          draftPort={controlled.port}
          controllerRef={ref1}
          onRequestNativeCamera={() => {}}
          onRequestNativeAlbum={() => {}}
          onRequestNativeFiles={() => {}}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const pendingMount1 = ref1.current!.getState().pendingNativeRequest!
    expect(pendingMount1.kind).toBe('camera-append')
    expect(pendingMount1.scopeEpoch).toBe(1)
    expect(pendingMount1.requestSeq).toBe(1)
    expect(pendingMount1.draftId).toBe(fixedDraftId)
    expect(typeof pendingMount1.requestId).toBe('string')
    expect(pendingMount1.requestId.length).toBeGreaterThan(0)

    // Unmount and remount the EXACT SAME (session, generation=7, initialDraftId, port)
    unmountFirst()

    const emittedRequestIds: string[] = []
    const ref2 = createRef<CaptureWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          sessionGeneration={7}
          initialDraftId={fixedDraftId}
          draftPort={controlled.port}
          controllerRef={ref2}
          onRequestNativeCamera={() => {}}
          onRequestNativeAlbum={() => {}}
          onRequestNativeFiles={() => {}}
          onNativeCaptureRequested={(req) => {
            emittedRequestIds.push(req.requestId)
          }}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const pendingMount2 = ref2.current!.getState().pendingNativeRequest!
    expect(pendingMount2.kind).toBe('camera-append')
    expect(pendingMount2.scopeEpoch).toBe(1)
    expect(pendingMount2.requestSeq).toBe(1)
    expect(pendingMount2.draftId).toBe(fixedDraftId)
    expect(pendingMount2.sessionScopeKey).toBe(pendingMount1.sessionScopeKey)
    expect(pendingMount2.requestId).not.toBe(pendingMount1.requestId)
    expect(emittedRequestIds[0]).toBe(pendingMount2.requestId)

    // Delivering mount1's binding through current controllerRef MUST fail for append, cancel, and fail,
    // leaving mount2's pending request completely intact!
    act(() => {
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('stale-mount1.jpg', 'OLD1', 'image/jpeg')],
          'camera',
          pendingMount1,
        ),
      ).toBe(false)
      expect(ref2.current?.notifyNativeRequestCancelled('camera-append', pendingMount1)).toBe(false)
      expect(
        ref2.current?.notifyNativeRequestFailed('camera-append', 'CAPTURE_FAILED', pendingMount1),
      ).toBe(false)
      // Missing or empty requestId MUST also be rejected
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('no-req-id.jpg', 'NONE', 'image/jpeg')],
          'camera',
          { ...pendingMount2, requestId: '' },
        ),
      ).toBe(false)
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('undef-req-id.jpg', 'UNDEF', 'image/jpeg')],
          'camera',
          {
            sessionScopeKey: pendingMount2.sessionScopeKey,
            scopeEpoch: pendingMount2.scopeEpoch,
            draftId: pendingMount2.draftId,
            requestSeq: pendingMount2.requestSeq,
          } as unknown as typeof pendingMount2,
        ),
      ).toBe(false)
    })

    expect(ref2.current?.getState().managedItemCount).toBe(0)
    expect(ref2.current?.getState().pendingNativeRequest?.requestId).toBe(pendingMount2.requestId)
    expect(screen.queryByText('stale-mount1.jpg')).toBeNull()

    // Valid new binding succeeds strictly ONCE; duplicate delivery returns false!
    act(() => {
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('valid-mount2.jpg', 'NEW2', 'image/jpeg')],
          'camera',
          pendingMount2,
        ),
      ).toBe(true)
    })
    expect(ref2.current?.getState().managedItemCount).toBe(1)
    expect(ref2.current?.getState().pendingNativeRequest).toBeNull()

    act(() => {
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('dup-mount2.jpg', 'DUP2', 'image/jpeg')],
          'camera',
          pendingMount2,
        ),
      ).toBe(false)
    })
    expect(ref2.current?.getState().managedItemCount).toBe(1)
    expect(screen.queryByText('dup-mount2.jpg')).toBeNull()

    // Verify camera-retake, album, and files ALL carry distinct non-empty requestId values
    await user.click(screen.getByRole('button', { name: /重拍\/替换第 1 项：valid-mount2\.jpg/ }))
    const retakePending = ref2.current!.getState().pendingNativeRequest!
    expect(retakePending.kind).toBe('camera-retake')
    expect(retakePending.requestId.length).toBeGreaterThan(0)
    if (retakePending.kind === 'camera-retake') {
      act(() => {
        expect(
          ref2.current?.replaceCapturedFile(
            retakePending.targetId,
            makeFile('retaken-mount2.jpg', 'RET2', 'image/jpeg'),
            'camera',
            retakePending,
          ),
        ).toBe(true)
        // Re-delivering the same retake binding fails
        expect(
          ref2.current?.replaceCapturedFile(
            retakePending.targetId,
            makeFile('retaken-dup.jpg', 'RETDUP', 'image/jpeg'),
            'camera',
            retakePending,
          ),
        ).toBe(false)
      })
    }

    await user.click(screen.getByRole('button', { name: '相册多选' }))
    const albumPending = ref2.current!.getState().pendingNativeRequest!
    expect(albumPending.kind).toBe('album')
    expect(albumPending.requestId.length).toBeGreaterThan(0)
    act(() => {
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('album-1.png', 'ALB1', 'image/png')],
          'album',
          albumPending,
        ),
      ).toBe(true)
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('album-dup.png', 'ALBDUP', 'image/png')],
          'album',
          albumPending,
        ),
      ).toBe(false)
    })

    await user.click(screen.getByRole('button', { name: '选择文件' }))
    const filesPending = ref2.current!.getState().pendingNativeRequest!
    expect(filesPending.kind).toBe('files')
    expect(filesPending.requestId.length).toBeGreaterThan(0)
    act(() => {
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('data-1.csv', 'a,b\n1,2\n', 'text/csv')],
          'file',
          filesPending,
        ),
      ).toBe(true)
      expect(
        ref2.current?.appendCapturedFiles(
          [makeFile('data-dup.csv', 'x,y\n3,4\n', 'text/csv')],
          'file',
          filesPending,
        ),
      ).toBe(false)
    })

    const allRequestIds = [
      pendingMount1.requestId,
      pendingMount2.requestId,
      retakePending.requestId,
      albumPending.requestId,
      filesPending.requestId,
    ]
    expect(new Set(allRequestIds).size).toBe(allRequestIds.length)
    expect(ref2.current?.getState().managedItemCount).toBe(3)
  })
})
