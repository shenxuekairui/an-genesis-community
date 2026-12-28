// @vitest-environment jsdom
import { createRef, StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { DraftSnapshot } from '../../../../../contracts/drafts.ts'
import { CaptureDraftWorkspace, type CaptureWorkspaceHandle } from '../index.ts'
import { SESSION_A, createControlledPort, createDeferred, makeFile } from './capture-fixtures.ts'

async function confirmClear(user: ReturnType<typeof userEvent.setup>) {
  const warning = screen.getByRole('dialog', { name: '退出前请处理本机未同步项', hidden: true })
  await user.click(within(warning).getByRole('button', { name: '清空本机未传项并退出' }))
  const confirm = screen.getByRole('dialog', { name: '二次确认：清空本机未传项并退出', hidden: true })
  await user.click(within(confirm).getByRole('button', { name: '确认清空并退出' }))
}

describe('CaptureDraftWorkspace (A11)', () => {
  test('31. [REQ-A11-02 #2] Workbench blocks native callbacks and file adds through clear-local logout', async () => {
    const user = userEvent.setup()

    // Part A: Workbench clear-local logout succeeds — late valid binding rejected while in-flight AND after resolution
    const logoutWorkbenchOk = createDeferred<void>()
    const portA = createControlledPort()
    const refA = createRef<CaptureWorkspaceHandle | null>()
    const onLogoutA = vi.fn(() => logoutWorkbenchOk.promise)

    const { unmount: unmountA } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={portA.port}
          controllerRef={refA}
          onRequestNativeCamera={() => {}}
          onLogout={onLogoutA}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '工作台退出竞态保护草稿')
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const pendingA = refA.current!.getState().pendingNativeRequest!
    expect(pendingA.kind).toBe('camera-append')

    // Return to Workbench and confirm clear-local while onLogout promise stays suspended
    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await confirmClear(user)
    expect(onLogoutA).toHaveBeenCalledWith('clear-local')

    // While onLogout is in-flight: ALL native settlement & direct file-add paths MUST return false with zero mutation
    act(() => {
      expect(
        refA.current?.appendCapturedFiles(
          [makeFile('late-wb-photo.jpg', 'LATE_WB', 'image/jpeg')],
          'camera',
          pendingA,
        ),
      ).toBe(false)
      expect(refA.current?.notifyNativeRequestCancelled('camera-append', pendingA)).toBe(false)
      expect(
        refA.current?.notifyNativeRequestFailed('camera-append', 'CAPTURE_FAILED', pendingA),
      ).toBe(false)
      expect(
        refA.current?.addDraftFiles([makeFile('direct-during-logout.png', 'D', 'image/png')], 'drop'),
      ).toBe(false)
    })
    expect(refA.current?.getState().managedItemCount).toBe(0)
    expect(refA.current?.getState().pendingNativeRequest?.requestId).toBe(pendingA.requestId)

    // Resolve onLogout('clear-local') -> draft & pending cleared, slots stay 0, old binding remains permanently rejected
    await act(async () => {
      logoutWorkbenchOk.resolve()
    })
    await waitFor(() => {
      expect(refA.current?.getState().hasDraftContent).toBe(false)
    })
    expect(refA.current?.getState().managedItemCount).toBe(0)
    expect(refA.current?.getState().pendingNativeRequest).toBeNull()
    act(() => {
      expect(
        refA.current?.appendCapturedFiles(
          [makeFile('post-wb-photo.jpg', 'POST_WB', 'image/jpeg')],
          'camera',
          pendingA,
        ),
      ).toBe(false)
    })
    expect(refA.current?.getState().managedItemCount).toBe(0)
    unmountA()
  })

  test('31. [REQ-A11-02 #2] AccountView blocks native callbacks and file adds through clear-local logout', async () => {
    const user = userEvent.setup()

    // Part B: AccountView clear-local logout succeeds — late valid binding rejected while in-flight AND after resolution
    const logoutAccountOk = createDeferred<void>()
    const portB = createControlledPort()
    const refB = createRef<CaptureWorkspaceHandle | null>()
    const onLogoutB = vi.fn(() => logoutAccountOk.promise)

    const { unmount: unmountB } = render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={portB.port}
          controllerRef={refB}
          onRequestNativeCamera={() => {}}
          onLogout={onLogoutB}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '账号页退出竞态保护草稿')
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const pendingB = refB.current!.getState().pendingNativeRequest!

    await user.click(screen.getByRole('button', { name: '账号与会话' }))
    expect(screen.getByRole('heading', { level: 1, name: '账号与会话' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await confirmClear(user)
    expect(onLogoutB).toHaveBeenCalledWith('clear-local')

    act(() => {
      expect(
        refB.current?.appendCapturedFiles(
          [makeFile('late-acct-photo.jpg', 'LATE_ACCT', 'image/jpeg')],
          'camera',
          pendingB,
        ),
      ).toBe(false)
      expect(refB.current?.notifyNativeRequestCancelled('camera-append', pendingB)).toBe(false)
      expect(
        refB.current?.notifyNativeRequestFailed('camera-append', 'CAPTURE_FAILED', pendingB),
      ).toBe(false)
      expect(
        refB.current?.addDraftFiles([makeFile('acct-direct.png', 'AD', 'image/png')], 'drop'),
      ).toBe(false)
    })
    expect(refB.current?.getState().managedItemCount).toBe(0)
    expect(refB.current?.getState().pendingNativeRequest?.requestId).toBe(pendingB.requestId)

    await act(async () => {
      logoutAccountOk.resolve()
    })
    await waitFor(() => {
      expect(refB.current?.getState().hasDraftContent).toBe(false)
    })
    expect(refB.current?.getState().managedItemCount).toBe(0)
    expect(refB.current?.getState().pendingNativeRequest).toBeNull()
    act(() => {
      expect(
        refB.current?.appendCapturedFiles(
          [makeFile('post-acct-photo.jpg', 'POST_ACCT', 'image/jpeg')],
          'camera',
          pendingB,
        ),
      ).toBe(false)
    })
    expect(refB.current?.getState().managedItemCount).toBe(0)
    unmountB()
  })

  test('31. [REQ-A11-02 #2] Workbench and AccountView rejected logouts preserve text and pending native requests', async () => {
    const user = userEvent.setup()

    // Part C: Negative / recovery when onLogout rejects on BOTH Workbench AND AccountView
    const logoutFailWb = createDeferred<void>()
    const logoutFailAcct = createDeferred<void>()
    let logoutAttempt = 0
    const portC = createControlledPort()
    const refC = createRef<CaptureWorkspaceHandle | null>()
    const onLogoutC = vi.fn(() => {
      logoutAttempt += 1
      return logoutAttempt === 1 ? logoutFailWb.promise : logoutFailAcct.promise
    })

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={portC.port}
          controllerRef={refC}
          onRequestNativeCamera={() => {}}
          onLogout={onLogoutC}
        />
      </StrictMode>,
    )

    // Workbench rejection preserves text + pendingNativeRequest and allows clean resumption
    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '退出失败需恢复草稿')
    await user.click(screen.getByRole('button', { name: '拍照' }))
    const pendingWbFail = refC.current!.getState().pendingNativeRequest!

    await user.click(screen.getByRole('button', { name: '返回工作台' }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await confirmClear(user)

    // Blocked while in-flight
    act(() => {
      expect(
        refC.current?.appendCapturedFiles(
          [makeFile('blocked-wb.jpg', 'BW', 'image/jpeg')],
          'camera',
          pendingWbFail,
        ),
      ).toBe(false)
    })
    expect(refC.current?.getState().managedItemCount).toBe(0)

    // Reject Workbench logout -> text & pending preserved, callback succeeds afterward!
    await act(async () => {
      logoutFailWb.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    const wbFailDlg = screen.getByRole('dialog', {
      name: '二次确认：清空本机未传项并退出',
      hidden: true,
    })
    await waitFor(() => {
      expect(within(wbFailDlg).getByRole('alert')).toBeTruthy()
    })
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(refC.current?.getState().pendingNativeRequest?.requestId).toBe(pendingWbFail.requestId)
    act(() => {
      expect(
        refC.current?.appendCapturedFiles(
          [makeFile('recovered-wb.jpg', 'RW', 'image/jpeg')],
          'camera',
          pendingWbFail,
        ),
      ).toBe(true)
    })
    expect(refC.current?.getState().managedItemCount).toBe(1)

    // Resume editing and verify AccountView rejection recovery too (including camera-retake / replaceCapturedFile)!
    await user.click(screen.getByRole('button', { name: '继续编辑草稿' }))
    const textareaC = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    expect(textareaC.value).toBe('退出失败需恢复草稿')
    await user.type(textareaC, '（已恢复继续编辑）')
    await user.click(screen.getByRole('button', { name: /重拍\/替换第 1 项：recovered-wb\.jpg/ }))
    const pendingAcctFail = refC.current!.getState().pendingNativeRequest!
    expect(pendingAcctFail.kind).toBe('camera-retake')

    await user.click(screen.getByRole('button', { name: '账号与会话' }))
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await confirmClear(user)

    if (pendingAcctFail.kind === 'camera-retake') {
      act(() => {
        expect(
          refC.current?.replaceCapturedFile(
            pendingAcctFail.targetId,
            makeFile('blocked-acct-retake.jpg', 'BA', 'image/jpeg'),
            'camera',
            pendingAcctFail,
          ),
        ).toBe(false)
        expect(refC.current?.notifyNativeRequestCancelled('camera-retake', pendingAcctFail)).toBe(
          false,
        )
        expect(
          refC.current?.notifyNativeRequestFailed(
            'camera-retake',
            'CAPTURE_FAILED',
            pendingAcctFail,
          ),
        ).toBe(false)
      })
    }
    expect(refC.current?.getState().managedItemCount).toBe(1)

    await act(async () => {
      logoutFailAcct.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    const acctFailDlg = screen.getByRole('dialog', {
      name: '二次确认：清空本机未传项并退出',
      hidden: true,
    })
    await waitFor(() => {
      expect(within(acctFailDlg).getByRole('alert')).toBeTruthy()
    })
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(refC.current?.getState().pendingNativeRequest?.requestId).toBe(pendingAcctFail.requestId)
    if (pendingAcctFail.kind === 'camera-retake') {
      act(() => {
        expect(
          refC.current?.replaceCapturedFile(
            pendingAcctFail.targetId,
            makeFile('recovered-acct-retake.jpg', 'RA', 'image/jpeg'),
            'camera',
            pendingAcctFail,
          ),
        ).toBe(true)
      })
    }
    expect(refC.current?.getState().managedItemCount).toBe(1)

    await user.click(screen.getByRole('button', { name: '回到当前草稿' }))
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe(
      '退出失败需恢复草稿（已恢复继续编辑）',
    )
    expect(screen.queryByText('recovered-wb.jpg')).toBeNull()
    expect(screen.getByText('recovered-acct-retake.jpg')).toBeTruthy()
  })

  test('32. [REQ-A11-02 #3] Stale retry cannot downgrade v2 and VERSION_CONFLICT preserves the v1 edit', async () => {
    const user = userEvent.setup()

    // Part A: Save v1 -> retry(v1) suspended -> subscribe v2 synced -> retry(v1) rejects NETWORK_INTERRUPTED (kept v2 synced!)
    //         -> append text & Save -> MUST send expectedVersion: 1 (NEVER 2) -> port throws VERSION_CONFLICT -> surfaces conflict & preserves edits!
    let saveAttemptA = 0
    const retryDeferredA = createDeferred<void>()
    const portA = createControlledPort(async (input) => {
      saveAttemptA += 1
      if (saveAttemptA === 1) {
        return { draftId: input.draftId, version: 1, state: { state: 'local' } }
      }
      throw Object.assign(new Error('version conflict'), {
        code: 'VERSION_CONFLICT',
        details: { baseVersion: 1, currentVersion: 2 },
      })
    })
    portA.retrySpy.mockImplementationOnce(() => retryDeferredA.promise)
    const refA = createRef<CaptureWorkspaceHandle | null>()

    const { unmount: unmountA } = render(
      <StrictMode>
        <CaptureDraftWorkspace session={SESSION_A} draftPort={portA.port} controllerRef={refA} />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    const textareaA = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textareaA, '设备 A 原始记录 v1')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(refA.current?.getState().committedVersion).toBe(1)
    })
    expect(refA.current?.getState().loadedBaseVersion).toBe(1)
    expect(refA.current?.getState().saveState).toEqual({ state: 'local' })
    const draftIdA = refA.current!.getState().draftId

    // Trigger retry(v1) and receive status-only subscribe v2 synced while clean
    await user.click(screen.getByTestId('workspace-retry-btn'))
    await waitFor(() => {
      expect(portA.retrySpy).toHaveBeenCalledWith(draftIdA, 1)
    })
    act(() => {
      portA.emit({ draftId: draftIdA, version: 2, state: { state: 'synced' } })
    })
    expect(refA.current?.getState().committedVersion).toBe(2)
    expect(refA.current?.getState().loadedBaseVersion).toBe(1)
    expect(refA.current?.getState().saveState).toEqual({ state: 'synced' })

    // Stale retry(v1) failure MUST NOT downgrade v2 synced (Test 25 guarantee preserved)
    await act(async () => {
      retryDeferredA.reject(Object.assign(new Error('net down'), { code: 'NETWORK_INTERRUPTED' }))
    })
    await waitFor(() => {
      expect(refA.current?.getState().operationPhase).toBe('idle')
    })
    expect(refA.current?.getState().committedVersion).toBe(2)
    expect(refA.current?.getState().loadedBaseVersion).toBe(1)
    expect(refA.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(screen.queryByTestId('workspace-action-error')).toBeNull()

    // Clear warning informs user that v2 exists while editor still shows loaded v1
    const staleNoticeA = screen.getByTestId('stale-baseline-notice')
    expect(staleNoticeA.textContent).toContain('v2')
    expect(staleNoticeA.textContent).toContain('v1')

    // Append text and click Save -> MUST send expectedVersion: 1 (NEVER 2) and surface VERSION_CONFLICT!
    await user.type(textareaA, ' + 未读 v2 期间追加编辑')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(portA.saveSpy).toHaveBeenCalledTimes(2)
    })
    expect(portA.saveSpy.mock.calls[1]![0].expectedVersion).toBe(1)
    expect(portA.saveSpy.mock.calls[1]![0].expectedVersion).not.toBe(2)

    await waitFor(() => {
      expect(refA.current?.getState().saveState).toEqual({
        state: 'conflict',
        baseVersion: 1,
        currentVersion: 2,
      })
    })
    expect(refA.current?.getState().loadedBaseVersion).toBe(1)
    expect(refA.current?.getState().committedVersion).toBe(2)
    expect(refA.current?.getState().dirtySinceCommit).toBe(true)
    expect(screen.getByText('版本冲突')).toBeTruthy()
    expect(screen.getByTestId('workspace-action-error')).toBeTruthy()
    expect(textareaA.value).toBe('设备 A 原始记录 v1 + 未读 v2 期间追加编辑')
    unmountA()
  })

  test('32. [REQ-A11-02 #3] Naive synced v2 receipt conflicts with the loaded v1 edit', async () => {
    const user = userEvent.setup()

    // Part B: Naive port blindly returns version: 2 (synced) for expectedVersion: 1 when statusVersion is already 2
    //         -> workspace MUST refuse to mark synced, transition to conflict(1, 2), and preserve edits!
    const acceptedB: DraftSnapshot[] = []
    const portB = createControlledPort(async (input) => ({
      draftId: input.draftId,
      version: input.expectedVersion + 1,
      state: { state: 'synced' },
    }))
    const refB = createRef<CaptureWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CaptureDraftWorkspace
          session={SESSION_A}
          draftPort={portB.port}
          controllerRef={refB}
          onDraftSnapshotAccepted={(snap) => acceptedB.push(snap)}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    const textareaB = screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement
    await user.type(textareaB, '朴素端口基线 v1')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(refB.current?.getState().committedVersion).toBe(1)
    })
    expect(refB.current?.getState().loadedBaseVersion).toBe(1)
    const draftIdB = refB.current!.getState().draftId

    // Status-only subscribe push updates committedVersion to 2 while loadedBaseVersion stays 1
    act(() => {
      portB.emit({ draftId: draftIdB, version: 2, state: { state: 'synced' } })
    })
    expect(refB.current?.getState().committedVersion).toBe(2)
    expect(refB.current?.getState().loadedBaseVersion).toBe(1)
    expect(acceptedB).toHaveLength(2)

    // User appends text and clicks Save -> naive port returns version: 2 synced -> MUST transition to conflict(1, 2)!
    await user.type(textareaB, ' + 本地新改动绝不可覆盖 v2')
    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    await waitFor(() => {
      expect(portB.saveSpy).toHaveBeenCalledTimes(2)
    })
    expect(portB.saveSpy.mock.calls[1]![0].expectedVersion).toBe(1)
    expect(portB.saveSpy.mock.calls[1]![0].expectedVersion).not.toBe(2)

    await waitFor(() => {
      expect(refB.current?.getState().saveState).toEqual({
        state: 'conflict',
        baseVersion: 1,
        currentVersion: 2,
      })
    })
    expect(refB.current?.getState().loadedBaseVersion).toBe(1)
    expect(refB.current?.getState().committedVersion).toBe(2)
    expect(refB.current?.getState().dirtySinceCommit).toBe(true)
    expect(acceptedB).toHaveLength(2)
    expect(screen.getByText('版本冲突')).toBeTruthy()
    expect(screen.getByTestId('workspace-action-error').textContent).toContain('版本冲突')
    expect(textareaB.value).toBe('朴素端口基线 v1 + 本地新改动绝不可覆盖 v2')
  })
})
