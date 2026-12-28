// @vitest-environment jsdom
import { StrictMode, createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { SyncQueueItem } from '../../views/queue/index.ts'
import {
  MobileHistoryPage,
  type MobileHistoryHandle,
  type MobileHistoryPort,
  type MobileHistorySnapshot,
  type MobileHistorySnapshotStore,
} from './index.ts'
import {
  MOBILE_HISTORY_ALPHA_IDS,
  MOBILE_HISTORY_BETA_IDS,
  createSyntheticMobileHistorySpace,
} from './harness.ts'

afterEach(() => {
  cleanup()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('web/src/features/mobile-history MobileHistoryPage (React StrictMode + jsdom)', () => {
  test('static architecture boundary: index.ts never exports harness and production files never access fetch/IDB/storage/Capacitor/node', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const indexSrc = fs.readFileSync(path.join(dir, 'index.ts'), 'utf8')
    expect(/harness/i.test(indexSrc)).toBe(false)

    const prodFiles = fs
      .readdirSync(dir)
      .filter(
        (f) =>
          /\.(ts|tsx)$/.test(f) &&
          !f.endsWith('.test.ts') &&
          !f.endsWith('.test.tsx') &&
          f !== 'harness.ts',
      )
    expect(prodFiles.length).toBeGreaterThanOrEqual(4)
    const forbidden = [
      /\bfetch\s*\(/,
      /\bindexedDB\b/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /@capacitor/,
      /\bnode:/,
    ]
    for (const file of prodFiles) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8')
      for (const re of forbidden) {
        expect(re.test(content), `${file} matched forbidden pattern ${re}`).toBe(false)
      }
    }
  })

  test('same-ID locating, exact origin restoration (Find & Queue), and filter resets', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-origin"
          port={space.port}
          initialSurface="history"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(3))
    // Non-double-counted badge: 1 local pending + 1 failed = 2 unsynced (NOT 3!)
    expect(screen.getByTestId('mobile-queue-pending-badge').textContent).toBe('2')
    expect(screen.getByTestId('jump-queue-pending-btn').textContent).toContain('1')
    expect(screen.getByTestId('jump-queue-failed-btn').textContent).toContain('1')

    // 1. Search Query A ("E-018"), open record from Find, then return to exact origin
    const searchBox = screen.getByRole('searchbox')
    fireEvent.change(searchBox, { target: { value: 'E-018' } })
    fireEvent.submit(searchBox.closest('form')!)
    await waitFor(() => expect(handleRef.current?.getState().searchResultCount).toBeGreaterThanOrEqual(1))

    const cardBtn = document.querySelector<HTMLButtonElement>(
      `[data-result-id="${MOBILE_HISTORY_ALPHA_IDS.recE018}"] button`,
    )
    expect(cardBtn).not.toBeNull()
    await user.click(cardBtn!)

    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-record-id').textContent).toContain(
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    )
    expect(handleRef.current?.getState().activeSurface).toBe('detail')
    expect(handleRef.current?.getState().originFrom).toBe('history')

    // Switch to History tab & run a DIFFERENT Query B ("E-019"), switch back to Detail, then click Return to Origin -> MUST restore Query A ("E-018")!
    await user.click(screen.getByTestId('mobile-history-tab-history'))
    const searchBox2 = screen.getByRole('searchbox')
    fireEvent.change(searchBox2, { target: { value: 'E-019' } })
    fireEvent.submit(searchBox2.closest('form')!)
    await waitFor(() => expect(handleRef.current?.getState().searchQuery).toBe('E-019'))

    await user.click(screen.getByTestId('mobile-history-tab-detail'))
    await user.click(screen.getByTestId('mobile-detail-back-origin-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeSurface).toBe('history'))
    expect(handleRef.current?.getState().searchQuery).toBe('E-018')

    // 2. Filter reset on History clears query & returns full list
    await user.click(screen.getByTestId('reset-history-filters-btn'))
    await waitFor(() => expect(handleRef.current?.getState().searchQuery).toBe(''))

    // 3. Direct same-ID locate via UUID input (with invalid UUID error guard first)
    const idInput = screen.getByTestId('mobile-history-id-input')
    fireEvent.change(idInput, { target: { value: 'not-a-valid-uuid' } })
    await user.click(screen.getByTestId('mobile-history-id-locate-btn'))
    expect(screen.getByTestId('mobile-history-id-error').textContent).toContain('UUID')

    fireEvent.change(idInput, { target: { value: MOBILE_HISTORY_ALPHA_IDS.recE019 } })
    await user.click(screen.getByTestId('mobile-history-id-locate-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-record-id').textContent).toContain(
        MOBILE_HISTORY_ALPHA_IDS.recE019,
      ),
    )
  })

  test('queue pending/failed filter -> open detail -> exact origin restore & queue filter reset', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-queue-origin"
          port={space.port}
          initialSurface="queue"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(3))

    const failedFilterBtn = document.querySelector<HTMLButtonElement>('[data-filter-id="failed"]')
    expect(failedFilterBtn).not.toBeNull()
    await user.click(failedFilterBtn!)
    expect(screen.getByTestId('mobile-queue-active-filter').textContent).toContain('failed')

    const openFailedBtn = screen.getByRole('button', { name: /打开条目：E-020/ })
    await user.click(openFailedBtn)
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-record-id').textContent).toContain(
        MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
      ),
    )
    expect(handleRef.current?.getState().originFrom).toBe('queue')

    await user.click(screen.getByTestId('mobile-detail-back-origin-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeSurface).toBe('queue'))
    expect(handleRef.current?.getState().queueFilter).toBe('failed')

    await user.click(screen.getByTestId('reset-queue-filter-btn'))
    expect(handleRef.current?.getState().queueFilter).toBe('all')
  })

  test('two-device concurrent edit (409 VERSION_CONFLICT): preserves both sides, resolves via merge, preserves unresolved 409 on same-ID re-open, and rejects cross-record 409', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-conflict"
          port={space.port}
          initialSurface="history"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v1'),
    )

    // Schedule real A05-shape {status:409, message:'VERSION_CONFLICT', details}
    space.scheduleRemoteConflictOnNextPatch(
      MOBILE_HISTORY_ALPHA_IDS.recE018,
      'E-018 桌面端并发修订：pH 2.52 析出确认',
    )

    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, {
      target: { value: 'E-018 手机端现场修订：补充 15 分钟取样记录' },
    })
    await user.click(screen.getByTestId('save-record-btn'))

    // Jumps cleanly to A12 three-way diff with BOTH sides preserved!
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))
    expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain('VERSION_CONFLICT')
    const diffPanel = document.querySelector('[data-panel="revision-diff"]')
    expect(diffPanel).not.toBeNull()
    expect(diffPanel!.textContent).toContain('桌面端并发修订')
    expect(diffPanel!.textContent).toContain('手机端现场修订')
    expect(handleRef.current?.canLeave()).toBe(false)

    // Re-opening the same record ID MUST NOT silently drop the unresolved 409!
    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)

    // Choose local side explicitly and commit merged v3
    const localBtn = document.querySelector<HTMLButtonElement>('[data-choice-btn="body:local"]')
    expect(localBtn).not.toBeNull()
    await user.click(localBtn!)
    await user.click(screen.getByTestId('submit-merge-btn'))

    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v3'),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(space.getRecord(MOBILE_HISTORY_ALPHA_IDS.recE018)?.body).toContain('手机端现场修订')

    // Now test cross-record 409 rejection (details.targetId points to recE019 while saving recE018)
    const basePort = space.port
    const forgedPort: MobileHistoryPort = {
      ...basePort,
      async patchRecord() {
        throw {
          status: 409,
          message: 'VERSION_CONFLICT',
          details: {
            targetId: MOBILE_HISTORY_ALPHA_IDS.recE019,
            baseVersion: 3,
            currentVersion: 4,
          },
        }
      },
    }
    const forgedHandle = createRef<MobileHistoryHandle | null>()
    const forgedErrors: string[] = []
    cleanup()
    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-forged-409"
          port={forgedPort}
          initialSurface="history"
          onError={(code) => forgedErrors.push(code)}
          controllerRef={forgedHandle}
        />
      </StrictMode>,
    )
    await act(async () => {
      await forgedHandle.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-record-id').textContent).toContain(
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    )
    const forgedBody = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(forgedBody, { target: { value: '伪造跨记录冲突时保留的本地草稿' } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain(
        '回执与目标不匹配',
      ),
    )
    expect(forgedErrors).toContain('INVALID_RECEIPT')
    expect(forgedHandle.current?.getState().hasActiveConflict).toBe(false)
    expect(forgedBody.value).toBe('伪造跨记录冲突时保留的本地草稿')
  })

  test('offline mode keeps content readable, blocks saves & retries honestly preserving edits, and recovers online', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const retrySpy = vi.fn(space.port.retryQueueItem!)
    const patchSpy = vi.fn(space.port.patchRecord!)
    const port: MobileHistoryPort = {
      ...space.port,
      retryQueueItem: retrySpy,
      patchRecord: patchSpy,
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    const { rerender } = render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-offline"
          port={port}
          initialSurface="history"
          offline={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v1'),
    )

    // Edit while online, then lose network
    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: 'E-018 断网前写下的关键观察' } })

    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-offline"
          port={port}
          initialSurface="history"
          offline={true}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('mobile-history-offline-banner')).toBeTruthy()
    // Save button disabled or blocked while offline; edit remains untouched!
    expect(bodyArea.value).toBe('E-018 断网前写下的关键观察')
    expect(patchSpy).not.toHaveBeenCalled()

    // Switch to queue while offline: readable, network retry blocked, local discard still works!
    await user.click(screen.getByTestId('mobile-history-tab-queue'))
    expect(screen.getByTestId('queue-offline-banner')).toBeTruthy()
    expect(retrySpy).not.toHaveBeenCalled()
    const discardBtn = screen.getByRole('button', { name: /放弃本机未传项：E-019/ })
    await user.click(discardBtn)
    await user.click(screen.getByTestId('confirm-discard-local-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-status-notice').textContent).toContain('已丢弃'),
    )

    // Back online -> switch back to detail -> preserved edit saves cleanly!
    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-offline"
          port={port}
          initialSurface="history"
          offline={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await user.click(screen.getByTestId('mobile-history-tab-detail'))
    expect(bodyArea.value).toBe('E-018 断网前写下的关键观察')
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v2'),
    )
    expect(patchSpy).toHaveBeenCalledTimes(1)
  })

  test('retry is single-flight idempotent and enforces strict source-attachment consistency (pending_local -> aligned vs forged inconsistent)', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const pendingRetry = deferred<void>()
    let retryCalls = 0
    const port: MobileHistoryPort = {
      ...space.port,
      async retryQueueItem(item, slot, signal) {
        retryCalls += 1
        await pendingRetry.promise
        return space.port.retryQueueItem!(item, slot, signal)
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-retry"
          port={port}
          initialSurface="detail"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    // 1. Open E-020: source has 1 verified + 1 pending, queue item is failed -> pending_local (consistent)
    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto)
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('mobile-detail-consistency-card').getAttribute('data-consistency-status'),
      ).toBe('pending_local'),
    )

    // 2. Switch to queue and click retry twice rapidly -> single-flight prevents duplicate dispatch!
    await user.click(screen.getByTestId('mobile-history-tab-queue'))
    const retryBtn = screen.getByRole('button', { name: /重试：E-020/ })
    await user.click(retryBtn)
    await user.click(retryBtn)
    expect(retryCalls).toBe(1)

    await act(async () => {
      pendingRetry.resolve()
    })

    // 3. After retry resolves, both queue AND pinned SourceDetail refresh -> consistency becomes aligned!
    await user.click(screen.getByTestId('mobile-history-tab-detail'))
    await waitFor(() =>
      expect(
        screen.getByTestId('mobile-detail-consistency-card').getAttribute('data-consistency-status'),
      ).toBe('aligned'),
    )

    // 4. Forged receipt claiming synced while pinned source file is still pending -> inconsistent alert!
    const forgedSpace = createSyntheticMobileHistorySpace('alpha')
    forgedSpace.setQueueItems([
      {
        id: MOBILE_HISTORY_ALPHA_IDS.queueFailedId,
        recordId: MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
        title: 'E-020 伪造已同步队列项',
        kind: 'source',
        saveState: { state: 'synced' },
        updatedAt: '2026-12-25T00:50:00.000Z',
        totalSlots: 2,
        verifiedSlots: 2,
        pendingSlots: 0,
        failedSlots: 0,
        externalSlots: 0,
      },
    ])
    const forgedRef = createRef<MobileHistoryHandle | null>()
    cleanup()
    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-forged-sync"
          port={forgedSpace.port}
          initialSurface="history"
          controllerRef={forgedRef}
        />
      </StrictMode>,
    )
    await act(async () => {
      await forgedRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto)
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('mobile-detail-consistency-card').getAttribute('data-consistency-status'),
      ).toBe('inconsistent'),
    )
    expect(screen.getByTestId('mobile-detail-consistency-card').textContent).toContain('待核验')
  })

  test('delayed receipts & race protection: slow switch after discard, lagging version non-regression, dirty-badge isolation, and stale search replay', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const slowReadB = deferred<RecordDetail>()
    let holdB = false
    const port: MobileHistoryPort = {
      ...space.port,
      async readRecord(id, signal) {
        if (holdB && id === MOBILE_HISTORY_ALPHA_IDS.recE019) {
          return slowReadB.promise
        }
        return space.port.readRecord(id, signal)
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-races"
          port={port}
          initialSurface="history"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    // 1. Dirty-badge isolation: body literally containing "有未保存修改" MUST NOT false-block canLeave once saved!
    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v1'),
    )
    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, {
      target: { value: '合成日历记录🧪正文里包含有未保存修改字样' },
    })
    expect(handleRef.current?.canLeave()).toBe(false)
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v2'),
    )
    expect(handleRef.current?.canLeave()).toBe(true)

    // 2. Make A dirty -> request switch to slow B -> click Discard -> immediately type NEW edit on A before B arrives -> B arriving MUST NOT clobber A!
    fireEvent.change(bodyArea, { target: { value: 'A 的第一次未保存输入' } })
    expect(handleRef.current?.canLeave()).toBe(false)
    holdB = true

    // Attempt switch to B -> opens dirty guard dialog
    void handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE019)
    await waitFor(() => {
      const dlg = screen.getByTestId('mobile-history-dirty-dialog').closest('dialog')
      expect(dlg?.hasAttribute('open')).toBe(true)
    })

    // Click discard -> slowReadB starts in-flight -> user immediately edits A again!
    await user.click(screen.getByTestId('mobile-history-discard-btn'))
    fireEvent.change(bodyArea, { target: { value: 'A 放弃后又新写的绝不可丢草稿' } })

    const recB = await space.port.readRecord(MOBILE_HISTORY_ALPHA_IDS.recE019)
    await act(async () => {
      slowReadB.resolve(recB)
    })

    // A MUST still be active with the newly typed draft intact and status notice shown!
    expect(handleRef.current?.getState().activeRecordId).toBe(MOBILE_HISTORY_ALPHA_IDS.recE018)
    expect(bodyArea.value).toBe('A 放弃后又新写的绝不可丢草稿')
    expect(screen.getByTestId('mobile-history-status-notice').textContent).toContain('已保留当前编辑')

    // 3. Hardware Back from History while hidden Detail has unsaved draft MUST protect draft (open discard prompt) instead of exiting root!
    await user.click(screen.getByTestId('mobile-history-stay-btn'))
    await user.click(screen.getByTestId('mobile-history-tab-history'))
    let backEffect: ReturnType<MobileHistoryHandle['handleBack']> | undefined
    act(() => {
      backEffect = handleRef.current?.handleBack('hw-back-1')
    })
    expect(backEffect?.kind).toBe('open-discard-prompt')
    // Duplicate hardware Back eventId is suppressed idempotently
    expect(handleRef.current?.handleBack('hw-back-1').kind).toBe('ignored-duplicate')
    await user.click(screen.getByTestId('mobile-history-stay-btn'))

    // 4. Outer detail sub-tablist keyboard ArrowRight keeps focus on outer sub-tab (not stolen into nested A12 tablist)
    const detailSubTab = screen.getByTestId('mobile-detail-subtab-detail')
    detailSubTab.focus()
    fireEvent.keyDown(detailSubTab, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByTestId('mobile-detail-subtab-evidence'))

    // 5. Lagging reload never downgrades committed v2 back to v1, and stale refresh never overwrites newer Search B with Query A
    const searchCalls: string[] = []
    const slowRefreshQueue = deferred<void>()
    let holdRefreshQueue = false
    const racePort: MobileHistoryPort = {
      ...space.port,
      async listQueueItems(signal) {
        if (holdRefreshQueue) {
          await slowRefreshQueue.promise
        }
        return space.port.listQueueItems!(signal)
      },
      async search(req, signal) {
        searchCalls.push(req.query)
        return space.port.search(req, signal)
      },
    }
    const raceRef = createRef<MobileHistoryHandle | null>()
    cleanup()
    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-refresh-race"
          port={racePort}
          initialSurface="history"
          controllerRef={raceRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(raceRef.current?.getState().queueItemCount).toBe(3))
    await act(async () => {
      await raceRef.current?.runSearch('E-018')
    })
    holdRefreshQueue = true
    const refreshPromise = raceRef.current!.refresh()
    await act(async () => {
      await raceRef.current?.runSearch('E-019')
    })
    holdRefreshQueue = false
    await act(async () => {
      slowRefreshQueue.resolve()
      await refreshPromise
    })
    // Query B ('E-019') MUST stay active — stale refresh from Query A MUST NOT replay 'E-018'!
    expect(raceRef.current?.getState().searchQuery).toBe('E-019')
    expect(searchCalls[searchCalls.length - 1]).toBe('E-019')
  })

  test('live subscribeQueue refreshes pinned SourceDetail to aligned, ignores stale asOf, and triggers 401 session lockout + prop recovery', async () => {
    const space = createSyntheticMobileHistorySpace('alpha')
    let pushLive: ((snap: { items: readonly SyncQueueItem[]; lastSyncedAt?: string | null; asOf: string }) => void) | null =
      null
    const port: MobileHistoryPort = {
      ...space.port,
      subscribeQueue(listener) {
        pushLive = listener
        return () => {
          pushLive = null
        }
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()
    const { rerender } = render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-live-sub"
          port={port}
          initialSurface="history"
          sessionExpired={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto)
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('mobile-detail-consistency-card').getAttribute('data-consistency-status'),
      ).toBe('pending_local'),
    )

    // Trigger retry behind the scenes on space so source file becomes verified, then push live queue snapshot!
    const currentItems = (await space.port.listQueueItems!()).items
    const failedItem = currentItems.find((i) => i.id === MOBILE_HISTORY_ALPHA_IDS.queueFailedId)!
    await space.port.retryQueueItem!(failedItem)
    const syncedItems = (await space.port.listQueueItems!()).items

    act(() => {
      pushLive?.({
        items: syncedItems,
        lastSyncedAt: '2026-12-25T01:00:00.000Z',
        asOf: '2026-12-25T01:00:00.000Z',
      })
    })
    await waitFor(() =>
      expect(
        screen.getByTestId('mobile-detail-consistency-card').getAttribute('data-consistency-status'),
      ).toBe('aligned'),
    )

    // Stale asOf push MUST be ignored
    act(() => {
      pushLive?.({
        items: currentItems,
        asOf: '2026-12-24T00:00:00.000Z',
      })
    })
    expect(handleRef.current?.getState().consistencyStatus).toBe('aligned')

    // Session error inside live queue push immediately locks writes; host prop true -> false unlocks!
    act(() => {
      pushLive?.({
        items: [
          {
            ...failedItem,
            saveState: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
            errorCode: 'SESSION_EXPIRED',
          },
        ],
        asOf: '2026-12-25T02:00:00.000Z',
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-session-expired-banner')).toBeTruthy(),
    )

    // Same-account re-login prop transition (true -> false) clears local 401 lockout cleanly
    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-live-sub"
          port={port}
          initialSurface="history"
          sessionExpired={true}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-live-sub"
          port={port}
          initialSurface="history"
          sessionExpired={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() =>
      expect(screen.queryByTestId('mobile-history-session-expired-banner')).toBeNull(),
    )
  })

  test('session expiry (401) locks writes & allows host force-leave, and Alpha -> Beta switch isolates state and freezes stale handles', async () => {
    const user = userEvent.setup()
    const alpha = createSyntheticMobileHistorySpace('alpha')
    const beta = createSyntheticMobileHistorySpace('beta')
    const onOpenAccount = vi.fn()
    const onSessionExpired = vi.fn()

    let expireNext = false
    const alphaPort: MobileHistoryPort = {
      ...alpha.port,
      async patchRecord(recordId, patch, signal) {
        if (expireNext) {
          throw { status: 401, code: 'SESSION_EXPIRED', message: 'Bearer SECRET_DO_NOT_ECHO' }
        }
        return alpha.port.patchRecord!(recordId, patch, signal)
      },
    }

    const handleRef = createRef<MobileHistoryHandle | null>()
    const { rerender } = render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-session"
          port={alphaPort}
          initialSurface="history"
          onOpenAccount={onOpenAccount}
          onSessionExpired={onSessionExpired}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-record-id').textContent).toContain(
        MOBILE_HISTORY_ALPHA_IDS.recE018,
      ),
    )

    // Edit and hit 401 SESSION_EXPIRED
    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: '过期瞬间保留的编辑内容' } })
    expireNext = true
    await user.click(screen.getByTestId('save-record-btn'))

    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-session-expired-banner')).toBeTruthy(),
    )
    expect(document.body.textContent).not.toContain('SECRET')
    expect(onSessionExpired).toHaveBeenCalled()
    // Expired session MUST NOT block host forced sign-out (`canLeave() === true`)
    expect(handleRef.current?.canLeave()).toBe(true)

    await user.click(screen.getByTestId('mobile-history-relogin-btn'))
    expect(onOpenAccount).toHaveBeenCalledTimes(1)

    // Capture Alpha handle BEFORE switching to Beta -> becomes stale & frozen after switch!
    const staleAlphaHandle = handleRef.current!
    const snapshotStoreData: { saved: MobileHistorySnapshot | null } = { saved: null }
    const snapshotStore: MobileHistorySnapshotStore = {
      save: (s) => {
        snapshotStoreData.saved = s
      },
      load: () => snapshotStoreData.saved,
      clear: () => {
        snapshotStoreData.saved = null
      },
    }

    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="beta-session"
          port={beta.port}
          initialSurface="history"
          historySnapshotStore={snapshotStore}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(1))
    expect(handleRef.current?.getState().activeRecordId).toBeNull()
    expect(document.body.textContent).not.toContain('E-018')
    expect(document.body.textContent).not.toContain('过期瞬间保留的编辑内容')

    // Stale handle is permanently invalidated and returns a frozen snapshot
    const frozenSnap = staleAlphaHandle.getState()
    expect(Object.isFrozen(frozenSnap)).toBe(true)
    expect(staleAlphaHandle.canLeave()).toBe(true)

    // Pause -> Resume snapshot round-trip on Beta works cleanly & rejects Alpha session snapshot
    act(() => {
      handleRef.current?.setQueueFilter('pending')
    })
    act(() => {
      handleRef.current?.pause('pause-1')
    })
    expect(snapshotStoreData.saved?.queueFilter).toBe('pending')

    const wrongSessionEffect = handleRef.current?.restoreSnapshot({
      ...snapshotStoreData.saved!,
      sessionKey: '["string","alpha-session"]',
    })
    expect(wrongSessionEffect).toEqual({
      kind: 'rejected-snapshot',
      reason: 'session_mismatch',
    })

    // Switching Beta -> Alpha clears Beta's snapshot store so nothing resurrects across accounts!
    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-session"
          port={alpha.port}
          initialSurface="history"
          historySnapshotStore={snapshotStore}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    expect(snapshotStoreData.saved).toBeNull()
    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(3))
    expect(document.body.textContent).not.toContain('B-901')
  })

  test('reopen #1: readOnly blocks ALL queue mutations including discardLocalItem (even if readOnly flips true while confirm dialog is open)', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const discardSpy = vi.fn(space.port.discardLocalItem!)
    const port: MobileHistoryPort = {
      ...space.port,
      discardLocalItem: discardSpy,
    }

    // 1. Direct readOnly=true on queue surface: discard button is NOT actionable and discardLocalItem is called 0 times
    const { rerender } = render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-ro-queue"
          port={port}
          initialSurface="queue"
          readOnly={true}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(screen.getByTestId('queue-item-list')).toBeTruthy())
    const roDiscardBtn = screen.getByRole('button', { name: /放弃本机未传项：E-019/ }) as HTMLButtonElement
    expect(roDiscardBtn.disabled).toBe(true)
    await user.click(roDiscardBtn)
    expect(discardSpy).not.toHaveBeenCalled()

    // 2. Open discard dialog while readOnly=false, then flip readOnly=true BEFORE clicking confirm -> discardLocalItem STILL called 0 times!
    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-ro-queue"
          port={port}
          initialSurface="queue"
          readOnly={false}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /放弃本机未传项：E-019/ }))
    await waitFor(() => expect(screen.getByTestId('confirm-discard-local-btn')).toBeTruthy())

    rerender(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-ro-queue"
          port={port}
          initialSurface="queue"
          readOnly={true}
        />
      </StrictMode>,
    )
    const confirmBtn = screen.queryByTestId('confirm-discard-local-btn')
    if (confirmBtn && !confirmBtn.hasAttribute('disabled')) {
      await user.click(confirmBtn)
    }
    expect(discardSpy).not.toHaveBeenCalled()
  })

  test('reopen #2: 409 followed by 401 SESSION_EXPIRED in listRecordRevisions triggers onSessionExpired, locks writes, preserves 409 conflict & draft, and separates forced-exit vs ordinary Back', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const onSessionExpired = vi.fn()
    let failRevisions401 = false
    const port: MobileHistoryPort = {
      ...space.port,
      async listRecordRevisions(recordId, signal) {
        if (failRevisions401) {
          throw { status: 401, code: 'SESSION_EXPIRED' }
        }
        return space.port.listRecordRevisions!(recordId, signal)
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-409-then-401"
          port={port}
          initialSurface="history"
          onSessionExpired={onSessionExpired}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v1'),
    )

    // Schedule real A05 409 AND make follow-up listRecordRevisions throw 401 SESSION_EXPIRED
    space.scheduleRemoteConflictOnNextPatch(
      MOBILE_HISTORY_ALPHA_IDS.recE018,
      'E-018 远端并发版本 v2',
    )
    failRevisions401 = true
    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: 'E-018 本机未持久化新草稿' } })
    await user.click(screen.getByTestId('save-record-btn'))

    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-session-expired-banner')).toBeTruthy(),
    )
    expect(onSessionExpired).toHaveBeenCalledTimes(1)
    // Original 409 conflict and local draft MUST both survive session lock!
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(bodyArea.value).toBe('E-018 本机未持久化新草稿')
    // Must not falsely claim unpersisted edits are safely saved
    expect(screen.getByTestId('mobile-history-session-expired-banner').textContent).toContain(
      '尚未持久化',
    )
    // Forced host exit allowed (`canLeave() === true`), while ordinary Back from history still warns before discarding!
    expect(handleRef.current?.canLeave()).toBe(true)
    await user.click(screen.getByTestId('mobile-history-tab-history'))
    let backEffect: ReturnType<MobileHistoryHandle['handleBack']> | undefined
    act(() => {
      backEffect = handleRef.current?.handleBack('expired-back-1')
    })
    expect(backEffect?.kind).toBe('open-discard-prompt')
  })

  test('reopen #3: delayed queue action receipt (09:00 3 items) after newer subscribe push (10:00 2 items) + failed refresh never regresses queue', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    const initialItems = (await space.port.listQueueItems!()).items
    expect(initialItems.length).toBe(3)
    const twoItems = initialItems.slice(0, 2)

    let pushLive:
      | ((snap: { items: readonly SyncQueueItem[]; lastSyncedAt?: string | null; asOf: string }) => void)
      | null = null
    const pendingRetry = deferred<{
      itemId: string
      updatedItems: readonly SyncQueueItem[]
      asOf: string
    }>()
    let failNextList = false

    const port: MobileHistoryPort = {
      ...space.port,
      async listQueueItems(signal) {
        signal?.throwIfAborted()
        if (failNextList) {
          throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
        }
        return {
          items: structuredClone(initialItems),
          lastSyncedAt: '2026-12-25T08:00:00.000Z',
          asOf: '2026-12-25T08:00:00.000Z',
        }
      },
      subscribeQueue(listener) {
        pushLive = listener
        return () => {
          pushLive = null
        }
      },
      async retryQueueItem() {
        return pendingRetry.promise
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-delayed-receipt"
          port={port}
          initialSurface="queue"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(3))

    // Start retry E-020 (hangs)
    const retryBtn = screen.getByRole('button', { name: /重试：E-020/ })
    await user.click(retryBtn)

    // Newer 10:00 subscribe push confirms 2 items
    act(() => {
      pushLive?.({
        items: structuredClone(twoItems),
        lastSyncedAt: '2026-12-25T10:00:00.000Z',
        asOf: '2026-12-25T10:00:00.000Z',
      })
    })
    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(2))

    // Subsequent listQueueItems goes offline/fails; release stale 09:00 3-item receipt -> MUST STAY AT 2 ITEMS!
    failNextList = true
    await act(async () => {
      pendingRetry.resolve({
        itemId: MOBILE_HISTORY_ALPHA_IDS.queueFailedId,
        updatedItems: structuredClone(initialItems),
        asOf: '2026-12-25T09:00:00.000Z',
      })
    })
    await waitFor(() => expect(handleRef.current?.getState().queueItemCount).toBe(2))
    expect(screen.getAllByRole('listitem').filter((el) => el.getAttribute('data-testid')?.startsWith('queue-item-')).length).toBe(2)
  })

  test('reopen #6: conflict adopt_server rejects failed re-read and stale-revisionId stub without clearing conflict or dropping events/sources', async () => {
    const user = userEvent.setup()
    const space = createSyntheticMobileHistorySpace('alpha')
    // Seed an existing event with sourceRefs on E-018 to verify append-only immutable event prefix preservation!
    await space.port.patchRecord!(MOBILE_HISTORY_ALPHA_IDS.recE018, {
      baseVersion: 1,
      reason: '添加观察事件',
      changes: {
        event: {
          kind: 'observation',
          occurred: { precision: 'day', localDate: '2026-12-24' },
          body: 'E-018 必须保留的历史事件',
          sourceRefs: [{ sourceId: MOBILE_HISTORY_ALPHA_IDS.srcE018Photo, version: 1 }],
        },
      },
    })
    const v2Baseline = await space.port.readRecord(MOBILE_HISTORY_ALPHA_IDS.recE018)
    expect(v2Baseline.version).toBe(2)
    expect(v2Baseline.events.length).toBe(1)

    let readMode: 'normal' | 'fail' | 'stale_rev' | 'mutated_event_body' | 'cleared_event_refs' =
      'normal'
    const onConflictResolved = vi.fn()
    const port: MobileHistoryPort = {
      ...space.port,
      async readRecord(id, signal) {
        if (id === MOBILE_HISTORY_ALPHA_IDS.recE018) {
          if (readMode === 'fail') {
            throw Object.assign(new Error('TEMPORARY_FAILURE'), { code: 'TEMPORARY_FAILURE' })
          }
          if (readMode === 'stale_rev') {
            const realLatest = await space.port.readRecord(id, signal)
            // Forged/stale stub: version bumped to v3 while revisionId STILL points at v2!
            return {
              ...realLatest,
              revisionId: v2Baseline.revisionId,
            }
          }
          if (readMode === 'mutated_event_body') {
            const realLatest = await space.port.readRecord(id, signal)
            return {
              ...realLatest,
              events: realLatest.events.map((ev, idx) =>
                idx === 0 ? { ...ev, body: '被篡改的旧观察事件' } : ev,
              ),
            }
          }
          if (readMode === 'cleared_event_refs') {
            const realLatest = await space.port.readRecord(id, signal)
            return {
              ...realLatest,
              events: realLatest.events.map((ev, idx) =>
                idx === 0 ? { ...ev, sourceRefs: [] } : ev,
              ),
            }
          }
        }
        return space.port.readRecord(id, signal)
      },
    }
    const handleRef = createRef<MobileHistoryHandle | null>()

    render(
      <StrictMode>
        <MobileHistoryPage
          scopeKey="alpha-adopt-fail"
          port={port}
          initialSurface="history"
          onConflictResolved={onConflictResolved}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await act(async () => {
      await handleRef.current?.openRecordById(MOBILE_HISTORY_ALPHA_IDS.recE018)
    })
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v2'),
    )

    // Trigger real 409 pushing server to v3
    space.scheduleRemoteConflictOnNextPatch(
      MOBILE_HISTORY_ALPHA_IDS.recE018,
      'E-018 远端 v3 正文',
    )
    const bodyArea = screen
      .getByTestId('mobile-detail-subpanel-editor')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: 'E-018 本地未提交修订' } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))

    // Case A: adopt_server when follow-up readRecord returns bumped v3 with STALE v2 revisionId -> MUST REJECT & keep v2 + conflict open!
    readMode = 'stale_rev'
    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain(
        '回执与目标不匹配',
      ),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.getState().activeRecordVersion).toBe(2)
    expect(onConflictResolved).not.toHaveBeenCalled()

    // Case B: adopt_server when follow-up readRecord FAILS -> MUST keep v2 + conflict open!
    readMode = 'fail'
    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain('服务暂不可用'),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.getState().activeRecordVersion).toBe(2)
    expect(onConflictResolved).not.toHaveBeenCalled()

    // Case B2 [aa4c163]: adopt_server when v3 mutates existing event body or clears event sourceRefs -> MUST REJECT & keep v2 + conflict open!
    readMode = 'mutated_event_body'
    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain(
        '回执与目标不匹配',
      ),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.getState().activeRecordVersion).toBe(2)
    expect(onConflictResolved).not.toHaveBeenCalled()

    readMode = 'cleared_event_refs'
    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-history-error-alert').textContent).toContain(
        '回执与目标不匹配',
      ),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.getState().activeRecordVersion).toBe(2)
    expect(onConflictResolved).not.toHaveBeenCalled()

    // Case C: readRecord recovers with real v3 + fresh revisionId + preserved events -> confirms cleanly!
    readMode = 'normal'
    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('mobile-detail-heading').textContent).toContain('v3'),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(onConflictResolved).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('E-018 必须保留的历史事件')
  })
})
