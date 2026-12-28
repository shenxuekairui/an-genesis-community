import { StrictMode } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { expect, vi } from 'vitest'
import {
  HARNESS_FOLDER_IDS,
  createDefaultHarnessFolders,
  createG13HarnessExperimentColumns,
  createG13HarnessRecords,
  createG13HarnessSmartViews,
} from '../harness.ts'
import { LibraryView, type LibraryReturnState, type SmartViewItem } from '../index.ts'

export function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function scopeBar() {
  return within(screen.getByTestId('smart-view-conditions').parentElement!)
}

function setup() {
  const user = userEvent.setup()
  const folders = createDefaultHarnessFolders()
  const records = createG13HarnessRecords()
  const columns = createG13HarnessExperimentColumns()
  const [rawA, rawB] = createG13HarnessSmartViews()
  const viewA: SmartViewItem = { ...rawA!, pinned: false }
  const viewB: SmartViewItem = { ...rawB!, pinned: false }
  return { user, folders, records, columns, viewA, viewB }
}

export async function pinResolvedDuringCreate() {
  const { user, folders, records, columns, viewA, viewB } = setup()
  // 1) Exact Codex repro: Pin A hangs -> switch B -> Create B hangs (disabled=true) -> Pin A resolves -> Confirm STAYS disabled=true & create count stays 1!
  const pinADeferred = createDeferred<SmartViewItem>()
  const createBDeferred = createDeferred<void>()
  const onTogglePin = vi.fn(() => pinADeferred.promise)
  const onCreate = vi.fn(() => createBDeferred.promise)

  render(
    <StrictMode>
      <LibraryView
        libraryKey="repro-pin-create-race"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        experimentColumns={columns}
        enableExperimentTable
        onTogglePinSmartView={onTogglePin}
        onCreateRecordFromSmartView={onCreate}
      />
    </StrictMode>,
  )

  // Click Pin on view A in sidebar (hangs)
  await user.click(within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', { name: `固定智能视图：${viewA.label}` }))
  expect(onTogglePin).toHaveBeenCalledTimes(1)

  // Switch to view B, open New Record dialog, click Confirm (hangs)
  const svCard = screen.getByTestId('smart-views-sidebar-card')
  await user.click(within(svCard).getByRole('button', { name: new RegExp(`^${viewB.label}`) }))
  await user.click(scopeBar().getByRole('button', { name: '基于此视图新建记录' }))
  const confirmBtn = within(screen.getByRole('dialog')).getByRole('button', { name: '确认新建记录' }) as HTMLButtonElement
  expect(confirmBtn.disabled).toBe(false)
  await user.click(confirmBtn)
  expect(onCreate).toHaveBeenCalledTimes(1)
  expect(confirmBtn.disabled).toBe(true)

  // Resolve Pin A while Create B is STILL in flight -> B's Confirm button MUST STAY disabled!
  await act(async () => {
    pinADeferred.resolve({ ...viewA, version: viewA.version + 1, pinned: true })
    await Promise.resolve()
  })
  expect(confirmBtn.disabled).toBe(true)
  fireEvent.click(confirmBtn)
  expect(onCreate).toHaveBeenCalledTimes(1)

  // Finish Create B -> closes cleanly
  await act(async () => {
    createBDeferred.resolve()
    await Promise.resolve()
  })
  expect(screen.queryByRole('dialog')).toBeNull()
}

export async function pinRejectedDuringCreate() {
  const { user, folders, records, columns, viewA, viewB } = setup()

  // 1b) Also verify Pin A REJECTION while Create B is in flight keeps B locked and does NOT inject foreign error onto B!
  const pinARejectDeferred = createDeferred<SmartViewItem>()
  const createBDeferred2 = createDeferred<void>()
  const onCreate2 = vi.fn(() => createBDeferred2.promise)
  render(
    <StrictMode>
      <LibraryView
        libraryKey="repro-pin-reject-create-race"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        experimentColumns={columns}
        enableExperimentTable
        onTogglePinSmartView={() => pinARejectDeferred.promise}
        onCreateRecordFromSmartView={onCreate2}
      />
    </StrictMode>,
  )
  await user.click(within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', { name: `固定智能视图：${viewA.label}` }))
  await user.click(
    within(screen.getByTestId('smart-views-sidebar-card')).getByRole('button', {
      name: new RegExp(`^${viewB.label}`),
    }),
  )
  await user.click(scopeBar().getByRole('button', { name: '基于此视图新建记录' }))
  const confirmBtn2 = within(screen.getByRole('dialog')).getByRole('button', { name: '确认新建记录' }) as HTMLButtonElement
  await user.click(confirmBtn2)
  expect(onCreate2).toHaveBeenCalledTimes(1)
  expect(confirmBtn2.disabled).toBe(true)

  await act(async () => {
    pinARejectDeferred.reject({ code: 'VERSION_CONFLICT' })
    await Promise.resolve()
  })
  expect(confirmBtn2.disabled).toBe(true)
  expect(screen.queryByTestId('smart-view-error')).toBeNull()
  fireEvent.click(confirmBtn2)
  expect(onCreate2).toHaveBeenCalledTimes(1)
  await act(async () => {
    createBDeferred2.resolve()
    await Promise.resolve()
  })
}

export async function lateCreateOnControlledReturn() {
  const { user, folders, records, columns, viewA, viewB } = setup()

  // 2) Controlled switch A -> B -> A: late resolve AND late reject from old A create/remove MUST NOT close new dialog, inject old error, or unlock newer op!
  const oldCreateA = createDeferred<void>()
  const newCreateA = createDeferred<void>()
  let createSeq = 0
  const onControlledCreate = vi.fn(() => {
    createSeq += 1
    return createSeq === 1 ? oldCreateA.promise : newCreateA.promise
  })
  const { rerender } = render(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-aba-race"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewA.id}
        experimentColumns={columns}
        enableExperimentTable
        onCreateRecordFromSmartView={onControlledCreate}
      />
    </StrictMode>,
  )
  await user.click(scopeBar().getByRole('button', { name: '基于此视图新建记录' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认新建记录' }))
  expect(onControlledCreate).toHaveBeenCalledTimes(1)

  // Controlled A -> B -> A
  rerender(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-aba-race"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewB.id}
        experimentColumns={columns}
        enableExperimentTable
        onCreateRecordFromSmartView={onControlledCreate}
      />
    </StrictMode>,
  )
  expect(screen.queryByRole('dialog')).toBeNull()
  rerender(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-aba-race"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewA.id}
        experimentColumns={columns}
        enableExperimentTable
        onCreateRecordFromSmartView={onControlledCreate}
      />
    </StrictMode>,
  )
  await user.click(scopeBar().getByRole('button', { name: '基于此视图新建记录' }))
  const newConfirmA = within(screen.getByRole('dialog')).getByRole('button', { name: '确认新建记录' }) as HTMLButtonElement
  await user.click(newConfirmA)
  expect(onControlledCreate).toHaveBeenCalledTimes(2)
  expect(newConfirmA.disabled).toBe(true)

  // Old A create resolves -> MUST NOT close new dialog or unlock newConfirmA!
  await act(async () => {
    oldCreateA.resolve()
    await Promise.resolve()
  })
  expect(screen.getByTestId('smart-view-new-record-dialog')).toBeTruthy()
  expect(newConfirmA.disabled).toBe(true)
  fireEvent.click(newConfirmA)
  expect(onControlledCreate).toHaveBeenCalledTimes(2)

  await act(async () => {
    newCreateA.resolve()
    await Promise.resolve()
  })
  expect(screen.queryByRole('dialog')).toBeNull()
}

export async function lateRemoveOnControlledReturn() {
  const { user, folders, records, columns, viewA, viewB } = setup()

  // Old A remove_condition rejection after controlled A -> B -> A MUST NOT pollute A with stale error!
  const oldRemoveA = createDeferred<SmartViewItem>()
  const { rerender: rerenderRemove } = render(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-remove-aba"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewA.id}
        experimentColumns={columns}
        enableExperimentTable
        onRemoveSmartViewCondition={() => oldRemoveA.promise}
      />
    </StrictMode>,
  )
  await user.click(within(screen.getByTestId('smart-view-conditions')).getByRole('button', { name: '移除条件：pH = 2.5' }))
  rerenderRemove(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-remove-aba"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewB.id}
        experimentColumns={columns}
        enableExperimentTable
        onRemoveSmartViewCondition={() => oldRemoveA.promise}
      />
    </StrictMode>,
  )
  rerenderRemove(
    <StrictMode>
      <LibraryView
        libraryKey="controlled-remove-aba"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        selectedSmartViewId={viewA.id}
        experimentColumns={columns}
        enableExperimentTable
        onRemoveSmartViewCondition={() => oldRemoveA.promise}
      />
    </StrictMode>,
  )
  await act(async () => {
    oldRemoveA.reject({ code: 'VERSION_CONFLICT' })
    await Promise.resolve()
  })
  expect(screen.queryByTestId('smart-view-error')).toBeNull()
}

export async function filterChangeDuringColumns() {
  const { user, folders, records, columns, viewB } = setup()

  // 3) Changing searchText & kindFilter while onUpdateSmartViewColumns is in flight MUST NOT write back stale filters!
  const pendingCols = createDeferred<SmartViewItem>()
  const emittedStates: LibraryReturnState[] = []
  render(
    <StrictMode>
      <LibraryView
        libraryKey="col-filter-live-ref"
        folders={folders}
        records={records}
        smartViews={[viewB]}
        initialReturnState={{
          selectedSmartViewId: viewB.id,
          presentation: 'table',
          searchText: '苹果酸',
          kindFilter: 'all',
        }}
        experimentColumns={columns}
        enableExperimentTable
        onUpdateSmartViewColumns={() => pendingCols.promise}
        onReturnStateChange={(st) => emittedStates.push(st)}
      />
    </StrictMode>,
  )

  await user.click(screen.getByTestId('toggle-common-columns-btn'))
  const searchInput = screen.getByLabelText('目录内筛选') as HTMLInputElement
  await user.clear(searchInput)
  await user.type(searchInput, '新词')
  await user.selectOptions(screen.getByLabelText('记录类型'), 'experiment')

  await act(async () => {
    pendingCols.resolve({
      ...viewB,
      version: viewB.version + 1,
      visibleColumnKeys: columns.map((c) => c.key),
      showCommonColumns: true,
    })
    await Promise.resolve()
  })

  const finalState = emittedStates[emittedStates.length - 1]
  expect(finalState?.showCommonColumns).toBe(true)
  expect(finalState?.searchText).toBe('新词')
  expect(finalState?.kindFilter).toBe('experiment')
}

export async function switchWithoutColumnState() {
  const { user, folders, records, columns, viewA, viewB } = setup()

  // 4) Switching Smart View -> Folder / All Records / Smart View NEVER carries over prior scroll or column prefs!
  const switchStates: LibraryReturnState[] = []
  render(
    <StrictMode>
      <LibraryView
        libraryKey="switch-no-carryover"
        folders={folders}
        records={records}
        smartViews={[viewA, viewB]}
        initialReturnState={{
          selectedSmartViewId: viewB.id,
          presentation: 'table',
        }}
        experimentColumns={columns}
        enableExperimentTable
        onReturnStateChange={(st) => switchStates.push(st)}
      />
    </StrictMode>,
  )

  // Scroll table and customize columns on view B
  const tableScrollB = screen.getByTestId('experiment-table-scroll')
  tableScrollB.scrollTop = 240
  tableScrollB.scrollLeft = 180
  fireEvent.scroll(tableScrollB)
  await user.click(screen.getByTestId('column-picker-toggle'))
  await user.click(within(screen.getByTestId('column-picker-panel')).getByLabelText(/pH/))

  // Switch Smart View B -> Folder ('本周复核') -> scroll & column prefs MUST reset to 0 / default!
  const folderNav = screen.getByRole('navigation', { name: '实验库目录树' })
  await user.click(within(folderNav).getByRole('button', { name: /^本周复核/ }))
  const afterFolderSwitch = switchStates[switchStates.length - 1]
  expect(afterFolderSwitch?.selectedSmartViewId).toBeNull()
  expect(afterFolderSwitch?.selectedFolderId).toBe(HARNESS_FOLDER_IDS.weeklyFolder)
  expect(afterFolderSwitch?.scrollTop).toBe(0)
  expect(afterFolderSwitch?.tableScrollLeft).toBe(0)
  expect(afterFolderSwitch?.showCommonColumns).toBe(false)
  expect(afterFolderSwitch?.visibleColumnKeys).toBeUndefined()
  const tableScrollFolder = screen.getByTestId('experiment-table-scroll')
  expect(tableScrollFolder.scrollTop).toBe(0)
  expect(tableScrollFolder.scrollLeft).toBe(0)
}

export function setupSemiControlled() {
  const user = userEvent.setup()
  const folders = createDefaultHarnessFolders()
  const records = createG13HarnessRecords()
  const smartViews = createG13HarnessSmartViews()
  const columns = createG13HarnessExperimentColumns()
  const getVisibleRecordCount = () => document.querySelectorAll('[data-record-id]').length
  return { user, folders, records, smartViews, columns, getVisibleRecordCount }
}
