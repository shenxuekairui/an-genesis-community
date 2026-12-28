// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { Check } from '@sinclair/typebox/value'
import { Ajv } from 'ajv'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  folder as folderSchema,
  folderCommand,
  type Folder,
  type FolderCommand,
} from '../../../../contracts/catalog.ts'
import {
  HARNESS_FOLDER_IDS,
  HARNESS_RECORD_IDS,
  HARNESS_RUN_IDS,
  applyHarnessFolderCommand,
  createDefaultHarnessFolders,
  createDefaultHarnessPinnedViews,
  createDefaultHarnessRecentLocations,
  createDefaultHarnessRecords,
  mountLibraryViewHarness,
} from './harness.ts'
import {
  ALLOWED_LIBRARY_ERROR_CODES,
  LIBRARY_ERROR_MESSAGES,
  LibraryView,
  buildCreateFolderCommand,
  buildLibraryIdentity,
  buildLinkCommand,
  buildRemoveFolderCommand,
  buildUnlinkCommand,
  countDistinctRunsInScope,
  formatUnlinkImpactMessage,
  getRemainingFoldersAfterUnlink,
  isValidFolderCommand,
  mapLibraryError,
  validateFolderLabel,
  validateFolderMutationResult,
  type LibraryFolderItem,
  type LibraryRecordItem,
  type LibraryReturnState,
  type LibraryViewProps,
} from './index.ts'
import { verifyMutationReceipts } from './tests/mutation-receipts.tsx'

const ajv = new Ajv()

function assertContractValidCommand(cmd: unknown): asserts cmd is FolderCommand {
  expect(Check(folderCommand, cmd)).toBe(true)
  expect(ajv.validate(folderCommand, cmd)).toBe(true)
  expect(isValidFolderCommand(cmd)).toBe(true)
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

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderLibrary(overrides: Partial<LibraryViewProps> = {}) {
  const user = userEvent.setup()
  const onSelectFolder = vi.fn<NonNullable<LibraryViewProps['onSelectFolder']>>()
  const onOpenRecord = vi.fn<NonNullable<LibraryViewProps['onOpenRecord']>>()
  const onOpenRecentLocation = vi.fn<NonNullable<LibraryViewProps['onOpenRecentLocation']>>()
  const onOpenPinnedView = vi.fn<NonNullable<LibraryViewProps['onOpenPinnedView']>>()
  const onTogglePinFolder = vi.fn<NonNullable<LibraryViewProps['onTogglePinFolder']>>()
  const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>()
  const onLinkRecords = vi.fn<NonNullable<LibraryViewProps['onLinkRecords']>>()
  const onUnlinkRecord = vi.fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
  const onRemoveFolder = vi.fn<NonNullable<LibraryViewProps['onRemoveFolder']>>()
  const onLoadMore = vi.fn<NonNullable<LibraryViewProps['onLoadMore']>>()

  const props: LibraryViewProps = {
    libraryKey: 'space-alpha',
    folders: createDefaultHarnessFolders(),
    records: createDefaultHarnessRecords(),
    recentLocations: createDefaultHarnessRecentLocations(),
    pinnedViews: createDefaultHarnessPinnedViews(),
    onSelectFolder,
    onOpenRecord,
    onOpenRecentLocation,
    onOpenPinnedView,
    onTogglePinFolder,
    onCreateFolder,
    onLinkRecords,
    onUnlinkRecord,
    onRemoveFolder,
    onLoadMore,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <LibraryView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    props,
    onSelectFolder,
    onOpenRecord,
    onOpenRecentLocation,
    onOpenPinnedView,
    onTogglePinFolder,
    onCreateFolder,
    onLinkRecords,
    onUnlinkRecord,
    onRemoveFolder,
    onLoadMore,
  }
}

describe('library-state pure helpers & contracts/catalog.ts compliance', () => {
  test('default synthetic harness folders satisfy contracts/catalog.ts folder schema', () => {
    for (const item of createDefaultHarnessFolders()) {
      const { pinned: _pinned, ...contractFolder } = item
      expect(Check(folderSchema, contractFolder)).toBe(true)
      expect(ajv.validate(folderSchema, contractFolder)).toBe(true)
    }
  })

  test('buildLibraryIdentity isolates 0, -0, "0", NaN, "NaN", null, and undefined strictly', () => {
    const keys = [0, -0, '0', Number.NaN, 'NaN', 1, '1', null, undefined, '']
    const identities = keys.map((k) => buildLibraryIdentity(k))
    expect(new Set(identities).size).toBe(keys.length)
    expect(buildLibraryIdentity(Number.NaN)).toBe(buildLibraryIdentity(Number.NaN))
    expect(buildLibraryIdentity(-0)).not.toBe(buildLibraryIdentity(0))
  })

  test('command builders emit TypeBox & Ajv valid FolderCommands and reject invalid inputs', () => {
    const folders = createDefaultHarnessFolders()
    const malic = folders[0]!

    const createRes = buildCreateFolderCommand('project', '  苹果酸重复筛选  ')
    expect(createRes.ok).toBe(true)
    if (createRes.ok) {
      expect(createRes.command).toEqual({
        action: 'create',
        kind: 'project',
        label: '苹果酸重复筛选',
      })
      assertContractValidCommand(createRes.command)
    }

    const linkRes = buildLinkCommand(malic, [HARNESS_RECORD_IDS.n004, HARNESS_RECORD_IDS.n004])
    expect(linkRes.ok).toBe(true)
    if (linkRes.ok) {
      expect(linkRes.command).toEqual({
        action: 'link',
        id: malic.id,
        baseVersion: malic.version,
        recordIds: [HARNESS_RECORD_IDS.n004],
      })
      assertContractValidCommand(linkRes.command)
    }

    const unlinkRes = buildUnlinkCommand(malic, [HARNESS_RECORD_IDS.e018])
    expect(unlinkRes.ok).toBe(true)
    if (unlinkRes.ok) {
      expect(unlinkRes.command).toEqual({
        action: 'unlink',
        id: malic.id,
        baseVersion: malic.version,
        recordIds: [HARNESS_RECORD_IDS.e018],
      })
      assertContractValidCommand(unlinkRes.command)
    }

    const removeRes = buildRemoveFolderCommand(malic)
    expect(removeRes.ok).toBe(true)
    if (removeRes.ok) {
      expect(removeRes.command).toEqual({
        action: 'remove',
        id: malic.id,
        baseVersion: malic.version,
        recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
      })
      assertContractValidCommand(removeRes.command)
    }

    // Empty folder removal is also contract-valid
    const emptyFolder: LibraryFolderItem = { ...malic, recordIds: [] }
    const emptyRemoveRes = buildRemoveFolderCommand(emptyFolder)
    expect(emptyRemoveRes.ok).toBe(true)
    if (emptyRemoveRes.ok) {
      assertContractValidCommand(emptyRemoveRes.command)
    }

    // Reject whitespace-only, >255 code points, NUL, lone surrogates, invalid UUID, version < 1, removed folder
    expect(validateFolderLabel('   \t\n  ').ok).toBe(false)
    expect(validateFolderLabel('测'.repeat(255)).ok).toBe(true)
    expect(validateFolderLabel('测'.repeat(256)).ok).toBe(false)
    expect(validateFolderLabel('🧪'.repeat(128)).ok).toBe(false)
    expect(validateFolderLabel('目录\u0000非法').ok).toBe(false)
    expect(validateFolderLabel('目录\uD800非法').ok).toBe(false)
    expect(validateFolderLabel('目录\uDC00非法').ok).toBe(false)
    expect(buildLinkCommand(malic, ['not-a-uuid']).ok).toBe(false)
    expect(buildUnlinkCommand(malic, []).ok).toBe(false)
    expect(buildRemoveFolderCommand({ ...malic, version: 0 }).ok).toBe(false)
    expect(buildRemoveFolderCommand({ ...malic, removed: true }).ok).toBe(false)
  })

  test('getRemainingFoldersAfterUnlink & formatUnlinkImpactMessage report accurate surviving directories', () => {
    const folders = createDefaultHarnessFolders()
    const remaining = getRemainingFoldersAfterUnlink(
      HARNESS_RECORD_IDS.e018,
      HARNESS_FOLDER_IDS.malicProject,
      folders,
    )
    expect(remaining.map((f) => f.label)).toEqual(['本周复核'])
    expect(formatUnlinkImpactMessage('苹果酸筛选', remaining)).toBe(
      '移出「苹果酸筛选」后，该记录仍保留在实验库及「本周复核」等 1 个目录中，不会被删除。',
    )

    const noneRemaining = getRemainingFoldersAfterUnlink(
      HARNESS_RECORD_IDS.n004,
      HARNESS_FOLDER_IDS.weeklyFolder,
      folders,
    )
    expect(noneRemaining).toEqual([])
    expect(formatUnlinkImpactMessage('本周复核', noneRemaining)).toBe(
      '移出后该记录不再属于任何目录，但仍保留在全部记录库中，不会被删除。',
    )
  })

  test('countDistinctRunsInScope deduplicates by runId across duplicate/multi-folder records and excludes non-runs', () => {
    const baseRecords = createDefaultHarnessRecords()
    // 3 executed experiments (E-017, E-018, E-019) + 1 draft note + 1 planned reservation
    expect(countDistinctRunsInScope(baseRecords)).toBe(3)

    // Duplicating E-018 (same runId across two folders) or adding a second record sharing RUN_018 MUST still count 3!
    const duplicatedWithExtraEvent: LibraryRecordItem[] = [
      ...baseRecords,
      baseRecords[1]!,
      {
        ...baseRecords[1]!,
        id: '99999999-9999-4999-8999-999999999999',
        runId: HARNESS_RUN_IDS.e018,
      },
      {
        ...baseRecords[0]!,
        id: '88888888-8888-4888-8888-888888888888',
        execution: 'cancelled',
        runId: '77777777-7777-4777-8777-777777777777',
      },
    ]
    expect(countDistinctRunsInScope(duplicatedWithExtraEvent)).toBe(3)
  })

  test('mapLibraryError maps all allowlisted codes and never echoes raw URLs, paths, or tokens', () => {
    for (const code of ALLOWED_LIBRARY_ERROR_CODES) {
      expect(mapLibraryError({ code })).toEqual({
        code,
        message: LIBRARY_ERROR_MESSAGES[code],
      })
      expect(mapLibraryError({ error: { code } }).code).toBe(code)
      expect(mapLibraryError(new Error(code)).code).toBe(code)
    }

    const secretErrors = [
      new Error('POST https://internal.lab.local/api/folders failed with Bearer eyJhbGciOiJIUzI1NiJ9'),
      { code: 'SQL_ERROR_SELECT_FROM_USERS', message: 'C:\\secret\\vault\\token.txt' },
      { message: '/var/lib/postgresql/data/pg_hba.conf leaked' },
      'raw string error secret-token-xyz',
    ]
    for (const err of secretErrors) {
      const mapped = mapLibraryError(err)
      expect(mapped.code).toBe('UNKNOWN_FAILURE')
      expect(mapped.message).toBe(LIBRARY_ERROR_MESSAGES.UNKNOWN_FAILURE)
      expect(mapped.message).not.toMatch(/https?:|Bearer|eyJ|secret|pg_hba|C:\\|SQL/i)
    }
  })
})

describe('LibraryView AC08 multi-directory workflows & confirmation dialogs', () => {
  test('AC08: record in 2 folders -> unlink dialog shows remaining folder, accurate verb, valid unlink command, and keeps remaining reference intact', async () => {
    const user = userEvent.setup()
    const emitted: FolderCommand[] = []

    function StatefulHarness() {
      const [folders, setFolders] = useState<LibraryFolderItem[]>(() =>
        createDefaultHarnessFolders(),
      )
      const [records, setRecords] = useState<LibraryRecordItem[]>(() =>
        createDefaultHarnessRecords(),
      )

      return (
        <LibraryView
          libraryKey="ac08-test"
          folders={folders}
          records={records}
          onUnlinkRecord={(cmd) => {
            emitted.push(cmd)
            const applied = applyHarnessFolderCommand(folders, records, cmd, 1)
            setFolders(applied.folders)
            setRecords(applied.records)
            return applied.mutated
          }}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      )
    }

    render(
      <StrictMode>
        <StatefulHarness />
      </StrictMode>,
    )

    // Initially in 全部记录: E-018 displays multi-directory membership (苹果酸筛选 + 本周复核) and distinct runs = 3
    expect(screen.getByText('独立运行 3 次')).toBeTruthy()
    const e018Card = screen.getByText('苹果酸 pH 2.5 电解（B 组）').closest('li')!
    expect(within(e018Card).getByText('课题 · 苹果酸筛选')).toBeTruthy()
    expect(within(e018Card).getByText('普通文件夹 · 本周复核')).toBeTruthy()
    expect(within(e018Card).getByText('多目录引用 ×2')).toBeTruthy()

    // Select 课题「苹果酸筛选」
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /苹果酸筛选/ }))
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()

    // Accurate verb: button is "移出目录", NEVER "删除记录"
    expect(screen.queryByRole('button', { name: /删除记录/ })).toBeNull()
    const unlinkBtn = screen.getByRole('button', { name: /移出目录：E-018/ })
    await user.click(unlinkBtn)

    // Confirmation Dialog opens with safe initial focus on 取消 and truthful remaining-folder copy
    const dialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    const cancelBtn = within(dialog).getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)
    expect(
      within(dialog).getByText(
        '移出「苹果酸筛选」后，该记录仍保留在实验库及「本周复核」等 1 个目录中，不会被删除。',
      ),
    ).toBeTruthy()
    expect(within(dialog).getAllByText(/此操作仅移除目录引用，不会删除原始记录或实验原件/).length).toBeGreaterThan(0)
    expect(within(dialog).getByText('本周复核')).toBeTruthy()

    // Confirm unlink
    await user.click(within(dialog).getByRole('button', { name: '确认移出目录' }))

    expect(emitted).toHaveLength(1)
    assertContractValidCommand(emitted[0])
    expect(emitted[0]).toEqual({
      action: 'unlink',
      id: HARNESS_FOLDER_IDS.malicProject,
      baseVersion: 2,
      recordIds: [HARNESS_RECORD_IDS.e018],
    })

    // E-018 is gone from 「苹果酸筛选」
    expect(screen.queryByText('苹果酸 pH 2.5 电解（B 组）')).toBeNull()
    // Focus did NOT strand on document.body even though E-018's unlink button was removed!
    expect(document.activeElement).not.toBe(document.body)

    // Switch to 「本周复核」: E-018 is STILL intact there!
    await user.click(within(sidebarNav).getByRole('button', { name: /本周复核/ }))
    expect(screen.getByText('苹果酸 pH 2.5 电解（B 组）')).toBeTruthy()

    // Now test unlinking E-018 from its LAST remaining directory 「本周复核」
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
    const secondDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    expect(
      within(secondDialog).getByText(
        '移出后该记录不再属于任何目录，但仍保留在全部记录库中，不会被删除。',
      ),
    ).toBeTruthy()
    await user.click(within(secondDialog).getByRole('button', { name: '确认移出目录' }))

    // Switch to 「全部记录」: E-018 is STILL safely in the library!
    await user.click(within(sidebarNav).getByRole('button', { name: /全部记录/ }))
    expect(screen.getByText('苹果酸 pH 2.5 电解（B 组）')).toBeTruthy()
    expect(screen.getByText('独立运行 3 次')).toBeTruthy()
  })

  test('delete folder dialog lists affected members before confirming, emits full remove FolderCommand, and keeps records in 全部记录', async () => {
    const user = userEvent.setup()
    const emitted: FolderCommand[] = []

    function StatefulRemoveHarness() {
      const [folders, setFolders] = useState<LibraryFolderItem[]>(() =>
        createDefaultHarnessFolders(),
      )
      const [records, setRecords] = useState<LibraryRecordItem[]>(() =>
        createDefaultHarnessRecords(),
      )

      return (
        <LibraryView
          libraryKey="remove-test"
          folders={folders}
          records={records}
          onRemoveFolder={(cmd) => {
            emitted.push(cmd)
            const applied = applyHarnessFolderCommand(folders, records, cmd, 1)
            setFolders(applied.folders)
            setRecords(applied.records)
            return applied.mutated
          }}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
          onUnlinkRecord={() => undefined}
        />
      )
    }

    render(
      <StrictMode>
        <StatefulRemoveHarness />
      </StrictMode>,
    )

    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))

    const dialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    // Safe initial focus on 取消
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    // Lists all 3 affected items beforehand
    expect(within(dialog).getByText(/E-017 · 苹果酸 pH 1.5 电解对照（A 组）/)).toBeTruthy()
    expect(within(dialog).getByText(/E-018 · 苹果酸 pH 2.5 电解（B 组）/)).toBeTruthy()
    expect(within(dialog).getByText(/E-019 · 苹果酸 pH 4.2 电解（C 组）/)).toBeTruthy()
    expect(
      within(dialog).getAllByText(
        /删除目录不会删除任何实验记录或原件，全部成员记录仍保留在「全部记录」中/,
      ).length,
    ).toBeGreaterThan(0)

    await user.click(within(dialog).getByRole('button', { name: '确认删除目录' }))

    expect(emitted).toHaveLength(1)
    assertContractValidCommand(emitted[0])
    expect(emitted[0]).toEqual({
      action: 'remove',
      id: HARNESS_FOLDER_IDS.malicProject,
      baseVersion: 2,
      recordIds: [
        HARNESS_RECORD_IDS.e017,
        HARNESS_RECORD_IDS.e018,
        HARNESS_RECORD_IDS.e019,
      ],
    })

    // Folder removed from active sidebar, view returns to 全部记录, and ALL 3 experiments remain intact!
    expect(within(sidebarNav).queryByRole('button', { name: /苹果酸筛选/ })).toBeNull()
    expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()
    expect(screen.getByText('苹果酸 pH 1.5 电解对照（A 组）')).toBeTruthy()
    expect(screen.getByText('苹果酸 pH 2.5 电解（B 组）')).toBeTruthy()
    expect(screen.getByText('苹果酸 pH 4.2 电解（C 组）')).toBeTruthy()
    expect(screen.getByText('独立运行 3 次')).toBeTruthy()
    expect(document.activeElement).not.toBe(document.body)
  })

  test('create folder validates blank / >255 / NUL / lone surrogate with accessible aria-invalid, guards IME Enter, and emits valid create + link commands', async () => {
    const { user, onCreateFolder, onLinkRecords } = renderLibrary()

    await user.click(screen.getByRole('button', { name: '新建目录' }))
    const labelInput = screen.getByLabelText('目录名称')
    const kindSelect = screen.getByLabelText('目录类型')

    // 1) Whitespace-only rejected with aria-invalid + aria-describedby alert
    await user.type(labelInput, '   ')
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(labelInput.getAttribute('aria-invalid')).toBe('true')
    const describedBy = labelInput.getAttribute('aria-describedby') ?? ''
    const errorEl = screen.getByRole('alert')
    expect(describedBy.split(/\s+/)).toContain(errorEl.id)

    // 2) >255 code points rejected
    fireEvent.change(labelInput, { target: { value: '样'.repeat(256) } })
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/255/)

    // 3) NUL rejected
    fireEvent.change(labelInput, { target: { value: '坏目录\u0000' } })
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/U\+0000/)

    // 4) Lone UTF-16 surrogate rejected
    fireEvent.change(labelInput, { target: { value: '代理\uD800目录' } })
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/代理/)

    // 5) IME composition Enter MUST NOT submit prematurely
    fireEvent.change(labelInput, { target: { value: '电解液对照' } })
    fireEvent.compositionStart(labelInput)
    const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(imeEvent, 'keyCode', { value: 229 })
    labelInput.dispatchEvent(imeEvent)
    expect(imeEvent.defaultPrevented).toBe(true)
    expect(onCreateFolder).not.toHaveBeenCalled()
    fireEvent.compositionEnd(labelInput)

    // 6) Valid create submission emits TypeBox & Ajv valid FolderCommand
    await user.selectOptions(kindSelect, 'series')
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(onCreateFolder).toHaveBeenCalledTimes(1)
    const createCmd = onCreateFolder.mock.calls[0]![0]
    assertContractValidCommand(createCmd)
    expect(createCmd).toEqual({
      action: 'create',
      kind: 'series',
      label: '电解液对照',
    })

    // 7) Link E-018 into 「电解系列 A」 emits TypeBox & Ajv valid FolderCommand
    await user.click(screen.getByRole('button', { name: /添加到目录：E-018/ }))
    const linkDialog = screen.getByRole('dialog', { name: '添加到其他目录' })
    const targetSelect = within(linkDialog).getByLabelText('选择目标目录')
    await user.selectOptions(targetSelect, HARNESS_FOLDER_IDS.electrolysisSeries)
    await user.click(within(linkDialog).getByRole('button', { name: '确认添加到目录' }))

    expect(onLinkRecords).toHaveBeenCalledTimes(1)
    const linkCmd = onLinkRecords.mock.calls[0]![0]
    assertContractValidCommand(linkCmd)
    expect(linkCmd).toEqual({
      action: 'link',
      id: HARNESS_FOLDER_IDS.electrolysisSeries,
      baseVersion: 3,
      recordIds: [HARNESS_RECORD_IDS.e018],
    })
  })
})

describe('LibraryView pinned entries, recent locations & return-state preservation', () => {
  test('triggers pinned view, pin toggle, recent location callbacks and preserves/restores folder, filter, search, selection & scrollTop', async () => {
    const { user, onOpenPinnedView, onOpenRecentLocation, onTogglePinFolder, onOpenRecord } =
      renderLibrary()

    // Select folder 「苹果酸筛选」, filter kind = experiment, search "2.5", scroll list
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.selectOptions(screen.getByLabelText('记录类型'), 'experiment')
    await user.type(screen.getByLabelText('目录内筛选'), '2.5')

    const scrollRegion = screen.getByTestId('library-record-scroll')
    scrollRegion.scrollTop = 184
    fireEvent.scroll(scrollRegion)

    // Open E-018 detail -> captures exact LibraryReturnState
    await user.click(screen.getByRole('button', { name: /打开详情：E-018/ }))
    expect(onOpenRecord).toHaveBeenCalledTimes(1)
    const [openedId, capturedReturnState] = onOpenRecord.mock.calls[0]!
    expect(openedId).toBe(HARNESS_RECORD_IDS.e018)
    expect(capturedReturnState).toEqual<LibraryReturnState>({
      selectedFolderId: HARNESS_FOLDER_IDS.malicProject,
      kindFilter: 'experiment',
      searchText: '2.5',
      selectedRecordId: HARNESS_RECORD_IDS.e018,
      scrollTop: 184,
    })

    // Pinned view & Recent location & Pin toggle callbacks
    await user.click(screen.getByRole('button', { name: /苹果酸 pH 2.5 筛选/ }))
    expect(onOpenPinnedView).toHaveBeenCalledWith(
      'view-malic-ph25',
      capturedReturnState,
      expect.any(HTMLButtonElement),
    )

    await user.click(screen.getByRole('button', { name: /2026-12-22 每日记录/ }))
    expect(onOpenRecentLocation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'day-2026-12-22', kind: 'calendar' }),
      capturedReturnState,
      expect.any(HTMLButtonElement),
    )

    await user.click(
      screen.getByRole('button', { name: '已固定：苹果酸筛选（点击取消固定）' }),
    )
    expect(onTogglePinFolder).toHaveBeenCalledWith(HARNESS_FOLDER_IDS.malicProject, false)

    // Unmount and remount with initialReturnState -> restores exact folder, filters, selection, scrollTop!
    cleanup()
    renderLibrary({ initialReturnState: capturedReturnState })

    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect((screen.getByLabelText('记录类型') as HTMLSelectElement).value).toBe('experiment')
    expect((screen.getByLabelText('目录内筛选') as HTMLInputElement).value).toBe('2.5')
    const restoredCard = screen.getByText('苹果酸 pH 2.5 电解（B 组）').closest('li')!
    expect(restoredCard.getAttribute('data-selected')).toBe('true')
    expect(screen.getByTestId('library-record-scroll').scrollTop).toBe(184)
  })
})

describe('LibraryView honesty, accessibility, error handling & concurrency isolation', () => {
  test('omitted mutation callbacks honestly disable controls and display non-blocking read-only note', async () => {
    const user = userEvent.setup()
    render(
      <StrictMode>
        <LibraryView
          libraryKey="readonly-space"
          folders={createDefaultHarnessFolders()}
          records={createDefaultHarnessRecords()}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('library-readonly-note').textContent).toMatch(/未连接以下目录写入能力/)
    expect((screen.getByRole('button', { name: '新建目录' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Select a folder -> 删除目录 and 移出目录 and 添加到目录 are all disabled honestly
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /苹果酸筛选/ }))
    expect(
      (screen.getByRole('button', { name: '删除目录：苹果酸筛选' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /移出目录：E-018/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /添加到目录：E-018/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  test('Escape restores focus to trigger or fallback target when trigger is hidden, and rejected dialog shows safe alert without closing', async () => {
    const deferred = createDeferred<void>()
    const onUnlinkRecord = vi
      .fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
      .mockImplementationOnce(() => deferred.promise)
      .mockRejectedValueOnce(
        new Error('https://api.secret.local/folders Bearer token-xyz-9999'),
      )

    const { user } = renderLibrary({ onUnlinkRecord })
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))

    // 1) Open unlink dialog, press Escape -> closes and restores focus to trigger button
    const triggerBtn = screen.getByRole('button', { name: /移出目录：E-018/ })
    await user.click(triggerBtn)
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(document.activeElement).toBe(triggerBtn)

    // 2) Open again, hide trigger button before Escape -> fallback focus activates (NEVER document.body!)
    await user.click(triggerBtn)
    triggerBtn.hidden = true
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(
      within(sidebarNav).getByRole('button', { name: /全部记录/ }),
    )
    triggerBtn.hidden = false

    // 3) While submitting (in-flight promise), Escape is blocked and duplicate confirm is ignored
    await user.click(triggerBtn)
    const dialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    const confirmBtn = within(dialog).getByRole('button', { name: '确认移出目录' })
    await user.click(confirmBtn)
    expect(onUnlinkRecord).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()

    // Reject with allowlisted VERSION_CONFLICT -> dialog STAYS open and renders role="alert" inside dialog
    await act(async () => {
      deferred.reject({ code: 'VERSION_CONFLICT' })
      await Promise.resolve()
    })
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()
    expect(within(dialog).getByRole('alert').textContent).toBe(
      LIBRARY_ERROR_MESSAGES.VERSION_CONFLICT,
    )

    // 4) Retry with raw secret error -> dialog STAYS open and echoes ZERO raw URL/Bearer/token!
    await user.click(within(dialog).getByRole('button', { name: '确认移出目录' }))
    await waitFor(() => {
      expect(within(dialog).getByRole('alert').textContent).toBe(
        LIBRARY_ERROR_MESSAGES.UNKNOWN_FAILURE,
      )
    })
    expect(within(dialog).getByRole('alert').textContent).not.toMatch(/secret|Bearer|token|https/i)
  })

  test('synchronous libraryKey switch (0 -> -0 and NaN -> "NaN") resets dialogs/drafts immediately and discards late async promises', async () => {
    const user = userEvent.setup()
    const lateRemove = createDeferred<void>()
    const onRemoveFolder = vi
      .fn<NonNullable<LibraryViewProps['onRemoveFolder']>>()
      .mockReturnValue(lateRemove.promise)
    const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>()

    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey={0}
          folders={folders}
          records={records}
          onRemoveFolder={onRemoveFolder}
          onCreateFolder={onCreateFolder}
          onUnlinkRecord={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    // Open create form, type draft, select folder, open remove dialog & start in-flight promise
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '空间 0 草稿')
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))
    const dialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    await user.click(within(dialog).getByRole('button', { name: '确认删除目录' }))
    expect(onRemoveFolder).toHaveBeenCalledTimes(1)

    // Switch libraryKey from 0 to -0 -> MUST synchronously reset dialog, draft, and selection!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey={-0}
          folders={folders}
          records={records}
          onRemoveFolder={onRemoveFolder}
          onCreateFolder={onCreateFolder}
          onUnlinkRecord={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByLabelText('目录名称')).toBeNull()
    expect(screen.getByRole('heading', { name: '全部记录' })).toBeTruthy()

    // Late rejection from scope 0 MUST be silently discarded (zero stale alert in scope -0)
    await act(async () => {
      lateRemove.reject({ code: 'VERSION_CONFLICT' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()

    // NaN -> NaN preserves local draft; NaN -> "NaN" hard-resets!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey={Number.NaN}
          folders={folders}
          records={records}
          onCreateFolder={onCreateFolder}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '保留草稿')

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey={Number.NaN}
          folders={folders}
          records={records}
          onCreateFolder={onCreateFolder}
        />
      </StrictMode>,
    )
    expect((screen.getByLabelText('目录名称') as HTMLInputElement).value).toBe('保留草稿')

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="NaN"
          folders={folders}
          records={records}
          onCreateFolder={onCreateFolder}
        />
      </StrictMode>,
    )
    expect(screen.queryByLabelText('目录名称')).toBeNull()
  })

  test('mountLibraryViewHarness smoke test: interactive AC08 unlink, create, and remove with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const user = userEvent.setup()

    const harness = mountLibraryViewHarness(host)
    try {
      await waitFor(() => {
        expect(screen.getByTestId('library-harness-status').textContent).toBe('ready')
      })

      // Select 「苹果酸筛选」 and unlink E-018
      const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
      await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
      await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
      const dialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
      await user.click(within(dialog).getByRole('button', { name: '确认移出目录' }))

      await waitFor(() => {
        expect(screen.getByTestId('library-harness-status').textContent).toBe(
          'unlinked:苹果酸筛选:v3',
        )
      })

      expect(harness.log.commands).toHaveLength(1)
      assertContractValidCommand(harness.log.commands[0])

      // Verify remaining folder 「本周复核」 still contains E-018
      const weekly = harness
        .getState()
        .folders.find((f) => f.id === HARNESS_FOLDER_IDS.weeklyFolder)!
      expect(weekly.recordIds).toContain(HARNESS_RECORD_IDS.e018)

      // Create a new folder via interactive harness
      await user.click(screen.getByRole('button', { name: '新建目录' }))
      await user.type(screen.getByLabelText('目录名称'), '复测标签')
      await user.selectOptions(screen.getByLabelText('目录类型'), 'tag')
      await user.click(screen.getByRole('button', { name: '创建目录' }))

      await waitFor(() => {
        expect(screen.getByTestId('library-harness-status').textContent).toBe('created:复测标签')
      })
      assertContractValidCommand(harness.log.commands[1])

      // Zero network requests!
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      act(() => {
        harness.unmount()
      })
      host.remove()
    }
  })

  test('renders SaveStatus when provided, excludes removed folders from active tree & link targets, and handles loadMore + Escape in create form', async () => {
    const onInspectConflict = vi.fn()
    const onLoadMore = vi.fn().mockRejectedValueOnce({ code: 'NETWORK_INTERRUPTED' })
    const removedFolder: LibraryFolderItem = {
      id: '55555555-5555-4555-8555-555555555501',
      kind: 'folder',
      label: '已归档旧目录',
      version: 4,
      recordIds: [HARNESS_RECORD_IDS.e018],
      removed: true,
    }

    const { user } = renderLibrary({
      folders: [...createDefaultHarnessFolders(), removedFolder],
      saveState: { state: 'conflict', baseVersion: 2, currentVersion: 3 },
      onInspectConflict,
      hasMore: true,
      onLoadMore,
      showRemovedFolders: true,
    })

    // SaveStatus renders conflict and triggers callback
    await user.click(screen.getByRole('button', { name: '查看差异' }))
    expect(onInspectConflict).toHaveBeenCalledTimes(1)

    // Removed folder is excluded from active directory nav tree and shown only in separated removed list
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    expect(within(sidebarNav).queryByRole('button', { name: /已归档旧目录/ })).toBeNull()
    expect(screen.getByText(/已归档旧目录（已删除）/)).toBeTruthy()

    // Pressing Escape inside create form closes it and restores focus to 新建目录 button
    const createBtn = screen.getByRole('button', { name: '新建目录' })
    await user.click(createBtn)
    const labelInput = screen.getByLabelText('目录名称')
    fireEvent.keyDown(labelInput, { key: 'Escape' })
    expect(screen.queryByLabelText('目录名称')).toBeNull()
    expect(document.activeElement).toBe(createBtn)

    // Load more button calls onLoadMore and maps rejection safely
    await user.click(screen.getByRole('button', { name: '加载更多记录' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      expect(
        alerts.some((node) => node.textContent === LIBRARY_ERROR_MESSAGES.NETWORK_INTERRUPTED),
      ).toBe(true)
    })
  })
})

describe('LibraryView adversarial audit regressions', () => {
  test('STALE_PREVIEW maps to specific Chinese guidance rather than generic unknown failure', () => {
    expect(ALLOWED_LIBRARY_ERROR_CODES).toContain('STALE_PREVIEW')
    expect(LIBRARY_ERROR_MESSAGES.STALE_PREVIEW).toBe(
      '目录成员列表已发生变化，请刷新目录后重新确认操作。',
    )

    const direct = mapLibraryError({ code: 'STALE_PREVIEW' })
    expect(direct).toEqual({
      code: 'STALE_PREVIEW',
      message: '目录成员列表已发生变化，请刷新目录后重新确认操作。',
    })
    expect(direct.code).not.toBe('UNKNOWN_FAILURE')
    expect(direct.message).not.toBe(LIBRARY_ERROR_MESSAGES.UNKNOWN_FAILURE)

    expect(mapLibraryError({ error: { code: 'STALE_PREVIEW' } })).toEqual(direct)
    expect(mapLibraryError(new Error('STALE_PREVIEW'))).toEqual(direct)
  })

  test('concurrent prop disappearance during in-flight unlink and remove rejections preserves role="alert" with snapshotted labels', async () => {
    const user = userEvent.setup()
    const initialFolders = createDefaultHarnessFolders()
    const initialRecords = createDefaultHarnessRecords()

    // 1) In-flight unlink: live record disappears while submitting, then rejects with STALE_PREVIEW
    const unlinkDeferred = createDeferred<void>()
    const onUnlinkRecord = vi
      .fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
      .mockReturnValueOnce(unlinkDeferred.promise)

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="concurrent-unlink"
          folders={initialFolders}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))

    const unlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    await user.click(within(unlinkDialog).getByRole('button', { name: '确认移出目录' }))
    expect(onUnlinkRecord).toHaveBeenCalledTimes(1)

    // Concurrently remove the live record & target folder from props while request is in flight
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="concurrent-unlink"
          folders={initialFolders.filter((f) => f.id !== HARNESS_FOLDER_IDS.malicProject)}
          records={initialRecords.filter((r) => r.id !== HARNESS_RECORD_IDS.e018)}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    // Dialog MUST stay open while submitting with snapshotted labels
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()
    expect(unlinkDialog.textContent).toContain('苹果酸筛选')
    expect(unlinkDialog.textContent).toContain('E-018 · 苹果酸 pH 2.5 电解（B 组）')

    // Reject the in-flight unlink -> alert MUST be preserved (never swallowed!)
    await act(async () => {
      unlinkDeferred.reject({ code: 'STALE_PREVIEW' })
      await Promise.resolve()
    })

    const openUnlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    expect(within(openUnlinkDialog).getByRole('alert').textContent).toBe(
      LIBRARY_ERROR_MESSAGES.STALE_PREVIEW,
    )
    expect(
      (within(openUnlinkDialog).getByRole('button', { name: '确认移出目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    // Closing after reading error restores focus to fallback target (never document.body)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)

    cleanup()

    // 2) In-flight remove: live folder disappears while submitting, then rejects with STALE_PREVIEW
    const removeDeferred = createDeferred<void>()
    const onRemoveFolder = vi
      .fn<NonNullable<LibraryViewProps['onRemoveFolder']>>()
      .mockReturnValueOnce(removeDeferred.promise)

    const removeRender = render(
      <StrictMode>
        <LibraryView
          libraryKey="concurrent-remove"
          folders={initialFolders}
          records={initialRecords}
          onRemoveFolder={onRemoveFolder}
          onUnlinkRecord={() => undefined}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    const removeNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(removeNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))

    const removeDialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    await user.click(within(removeDialog).getByRole('button', { name: '确认删除目录' }))
    expect(onRemoveFolder).toHaveBeenCalledTimes(1)

    // Concurrently mark folder removed in props while request is in flight
    removeRender.rerender(
      <StrictMode>
        <LibraryView
          libraryKey="concurrent-remove"
          folders={initialFolders.map((f) =>
            f.id === HARNESS_FOLDER_IDS.malicProject ? { ...f, removed: true } : f,
          )}
          records={initialRecords}
          onRemoveFolder={onRemoveFolder}
          onUnlinkRecord={() => undefined}
          onCreateFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })).toBeTruthy()
    expect(removeDialog.textContent).toContain('苹果酸筛选')

    // Reject the in-flight remove -> role="alert" MUST stay visible inside dialog with snapshotted label
    await act(async () => {
      removeDeferred.reject({ code: 'STALE_PREVIEW' })
      await Promise.resolve()
    })

    const openRemoveDialog = screen.getByRole('dialog', {
      name: '确认删除目录（记录仍保留在库中）',
    })
    expect(within(openRemoveDialog).getByRole('alert').textContent).toBe(
      LIBRARY_ERROR_MESSAGES.STALE_PREVIEW,
    )
    expect(
      (within(openRemoveDialog).getByRole('button', { name: '确认删除目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
  })

  test('rapid double-click on "加载更多记录" invokes onLoadMore strictly once and resets after settle or libraryKey switch', async () => {
    const firstLoad = createDeferred<void>()
    const secondLoad = createDeferred<void>()
    const onLoadMore = vi
      .fn<NonNullable<LibraryViewProps['onLoadMore']>>()
      .mockReturnValueOnce(firstLoad.promise)
      .mockReturnValueOnce(secondLoad.promise)

    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="load-more-a"
          folders={folders}
          records={records}
          hasMore={true}
          loadingMore={false}
          onLoadMore={onLoadMore}
        />
      </StrictMode>,
    )

    // Synchronous rapid double-click before parent updates loadingMore
    const loadMoreBtn = screen.getByRole('button', { name: '加载更多记录' }) as HTMLButtonElement
    fireEvent.click(loadMoreBtn)
    fireEvent.click(loadMoreBtn)
    expect(onLoadMore).toHaveBeenCalledTimes(1)

    // Button immediately transitions to disabled pending state
    const busyBtn = screen.getByRole('button', { name: '正在加载更多…' }) as HTMLButtonElement
    expect(busyBtn.disabled).toBe(true)
    fireEvent.click(busyBtn)
    expect(onLoadMore).toHaveBeenCalledTimes(1)

    // After settle, button re-enables
    await act(async () => {
      firstLoad.resolve()
      await Promise.resolve()
    })
    const readyBtn = screen.getByRole('button', { name: '加载更多记录' }) as HTMLButtonElement
    expect(readyBtn.disabled).toBe(false)

    // Trigger second load, then switch libraryKey synchronously -> pendingLoadMore resets cleanly
    fireEvent.click(readyBtn)
    expect(onLoadMore).toHaveBeenCalledTimes(2)
    expect((screen.getByRole('button', { name: '正在加载更多…' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="load-more-b"
          folders={folders}
          records={records}
          hasMore={true}
          loadingMore={false}
          onLoadMore={onLoadMore}
        />
      </StrictMode>,
    )

    const switchedBtn = screen.getByRole('button', { name: '加载更多记录' }) as HTMLButtonElement
    expect(switchedBtn.disabled).toBe(false)

    // Late rejection from scope A MUST be discarded in scope B
    await act(async () => {
      secondLoad.reject({ code: 'NETWORK_INTERRUPTED' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('scroll restoration works cleanly after loading: true -> false transition', () => {
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()
    const returnState: Partial<LibraryReturnState> = {
      selectedFolderId: HARNESS_FOLDER_IDS.malicProject,
      scrollTop: 216,
    }

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="scroll-async"
          folders={[]}
          records={[]}
          loading={true}
          initialReturnState={returnState}
        />
      </StrictMode>,
    )

    // While loading, list container is not yet mounted
    expect(screen.queryByTestId('library-record-scroll')).toBeNull()

    // Once loading finishes and folders/records populate, scrollTop restores automatically
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="scroll-async"
          folders={folders}
          records={records}
          loading={false}
          initialReturnState={returnState}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(screen.getByTestId('library-record-scroll').scrollTop).toBe(216)
  })

  test('fallback focus skips ancestor-hidden targets, open create form disables on !canCreateFolder & resets IME on blur, and pin mutex disables all pin buttons', async () => {
    const user = userEvent.setup()
    const pinDeferred = createDeferred<void>()
    const onTogglePinFolder = vi
      .fn<NonNullable<LibraryViewProps['onTogglePinFolder']>>()
      .mockReturnValueOnce(pinDeferred.promise)
    const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>()
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="p2-guards"
          folders={folders}
          records={records}
          onTogglePinFolder={onTogglePinFolder}
          onCreateFolder={onCreateFolder}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    // 1) Pin mutex disables ALL pin toggle buttons while one pin request is in flight
    const pinMalicBtn = screen.getByRole('button', {
      name: '已固定：苹果酸筛选（点击取消固定）',
    }) as HTMLButtonElement
    const pinSeriesBtn = screen.getByRole('button', {
      name: '固定：电解系列 A',
    }) as HTMLButtonElement
    await user.click(pinMalicBtn)
    expect(onTogglePinFolder).toHaveBeenCalledTimes(1)
    expect(pinMalicBtn.disabled).toBe(true)
    expect(pinSeriesBtn.disabled).toBe(true)

    await act(async () => {
      pinDeferred.resolve()
      await Promise.resolve()
    })
    expect(pinMalicBtn.disabled).toBe(false)
    expect(pinSeriesBtn.disabled).toBe(false)

    // 2) Fallback focus skips candidate whose ancestor has display: none and moves to search input
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    const triggerBtn = screen.getByRole('button', { name: /移出目录：E-018/ })
    await user.click(triggerBtn)
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()

    triggerBtn.hidden = true
    const sidebarAside = document.querySelector('aside[aria-label="目录、固定入口与最近位置"]') as HTMLElement
    sidebarAside.style.display = 'none'
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(document.activeElement).toBe(screen.getByLabelText('目录内筛选'))
    sidebarAside.style.display = ''
    triggerBtn.hidden = false

    // 3) Open create form resets IME state on blur and disables controls when disabled/!canCreateFolder
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    const labelInput = screen.getByLabelText('目录名称') as HTMLInputElement
    const kindSelect = screen.getByLabelText('目录类型') as HTMLSelectElement
    const submitBtn = screen.getByRole('button', { name: '创建目录' }) as HTMLButtonElement

    fireEvent.compositionStart(labelInput)
    fireEvent.blur(labelInput)
    const enterAfterBlur = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    labelInput.dispatchEvent(enterAfterBlur)
    expect(enterAfterBlur.defaultPrevented).toBe(false)

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="p2-guards"
          folders={folders}
          records={records}
          disabled={true}
          onTogglePinFolder={onTogglePinFolder}
          onCreateFolder={onCreateFolder}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onLinkRecords={() => undefined}
        />
      </StrictMode>,
    )

    expect(kindSelect.disabled).toBe(true)
    expect(labelInput.disabled).toBe(true)
    expect(submitBtn.disabled).toBe(true)
  })
})

describe('LibraryView REQ-G06-01 stale baseline, membership, and mutation receipt validation', () => {
  test('validateFolderMutationResult enforces result type, target, version, and effect across create/link/unlink/remove', () => {
    const folders = createDefaultHarnessFolders()
    const malic = folders[0]! // id: malicProject, v2, [e017, e018, e019]
    const weekly = folders[1]! // id: weeklyFolder, v1, [e018, n004]
    const pendingTag = folders[3]! // id: pendingQuantTag, v1, [e019]

    const removeCmd: FolderCommand = {
      action: 'remove',
      id: malic.id,
      baseVersion: malic.version,
      recordIds: [...malic.recordIds],
    }
    const linkCmd: FolderCommand = {
      action: 'link',
      id: pendingTag.id,
      baseVersion: pendingTag.version,
      recordIds: [HARNESS_RECORD_IDS.e018],
    }
    const unlinkCmd: FolderCommand = {
      action: 'unlink',
      id: malic.id,
      baseVersion: malic.version,
      recordIds: [HARNESS_RECORD_IDS.e018],
    }
    const createCmd: FolderCommand = {
      action: 'create',
      kind: 'series',
      label: '合成新系列',
    }

    // void (undefined) callback remains valid
    expect(validateFolderMutationResult(removeCmd, undefined).ok).toBe(true)
    expect(validateFolderMutationResult(createCmd, undefined).ok).toBe(true)

    // Invalid result types rejected
    for (const badType of [null, 'ok', 42, true, [], {}, { id: malic.id, removed: true }]) {
      expect(validateFolderMutationResult(removeCmd, badType).ok).toBe(false)
      expect(validateFolderMutationResult(linkCmd, badType).ok).toBe(false)
      expect(validateFolderMutationResult(unlinkCmd, badType).ok).toBe(false)
      expect(validateFolderMutationResult(createCmd, badType).ok).toBe(false)
    }

    // Remove: valid vs wrong target / unremoved / wrong version / non-empty recordIds / extra keys
    expect(
      validateFolderMutationResult(
        removeCmd,
        {
          id: malic.id,
          kind: malic.kind,
          label: malic.label,
          version: 3,
          recordIds: [],
          removed: true,
        },
        { kind: malic.kind, label: malic.label, recordIds: malic.recordIds },
      ).ok,
    ).toBe(true)
    expect(validateFolderMutationResult(removeCmd, weekly).ok).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        ...malic,
        version: 3,
        recordIds: [],
        removed: false,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        ...malic,
        version: 2,
        recordIds: [],
        removed: true,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        ...malic,
        version: 4,
        recordIds: [],
        removed: true,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        ...malic,
        version: 3,
        recordIds: [HARNESS_RECORD_IDS.e018],
        removed: true,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        id: malic.id,
        kind: malic.kind,
        label: malic.label,
        version: 3,
        recordIds: [],
        removed: true,
        unexpectedKey: 'leak',
      }).ok,
    ).toBe(false)

    // Link: valid vs wrong target / wrong version / removed / missing linked id / dropped existing member
    expect(
      validateFolderMutationResult(
        linkCmd,
        {
          id: pendingTag.id,
          kind: pendingTag.kind,
          label: pendingTag.label,
          version: 2,
          recordIds: [HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
          removed: false,
        },
        { kind: pendingTag.kind, label: pendingTag.label, recordIds: pendingTag.recordIds },
      ).ok,
    ).toBe(true)
    expect(validateFolderMutationResult(linkCmd, weekly).ok).toBe(false)
    expect(
      validateFolderMutationResult(
        linkCmd,
        {
          ...pendingTag,
          version: 2,
          recordIds: [HARNESS_RECORD_IDS.e019],
          removed: false,
        },
        { recordIds: pendingTag.recordIds },
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(
        linkCmd,
        {
          ...pendingTag,
          version: 2,
          recordIds: [HARNESS_RECORD_IDS.e018],
          removed: false,
        },
        { recordIds: pendingTag.recordIds },
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(linkCmd, {
        ...pendingTag,
        version: 2,
        recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.e018],
        removed: true,
      }).ok,
    ).toBe(false)

    // Unlink: valid vs wrong target / wrong version / removed / record still present / dropped unrelated member
    expect(
      validateFolderMutationResult(
        unlinkCmd,
        {
          id: malic.id,
          kind: malic.kind,
          label: malic.label,
          version: 3,
          recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019],
          removed: false,
        },
        { kind: malic.kind, label: malic.label, recordIds: malic.recordIds },
      ).ok,
    ).toBe(true)
    expect(
      validateFolderMutationResult(
        unlinkCmd,
        {
          ...malic,
          version: 3,
          recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
          removed: false,
        },
        { recordIds: malic.recordIds },
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(
        unlinkCmd,
        {
          ...malic,
          version: 3,
          recordIds: [HARNESS_RECORD_IDS.e017],
          removed: false,
        },
        { recordIds: malic.recordIds },
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(unlinkCmd, {
        ...malic,
        version: 3,
        recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019],
        removed: true,
      }).ok,
    ).toBe(false)

    // Create: valid vs wrong kind / wrong label / version != 1 / removed / non-empty recordIds
    const createdId = '44444444-4444-4444-8444-000000000099'
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'series',
        label: '合成新系列',
        version: 1,
        recordIds: [],
        removed: false,
      }).ok,
    ).toBe(true)
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'folder',
        label: '合成新系列',
        version: 1,
        recordIds: [],
        removed: false,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'series',
        label: '其他名称',
        version: 1,
        recordIds: [],
        removed: false,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'series',
        label: '合成新系列',
        version: 2,
        recordIds: [],
        removed: false,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'series',
        label: '合成新系列',
        version: 1,
        recordIds: [],
        removed: true,
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(createCmd, {
        id: createdId,
        kind: 'series',
        label: '合成新系列',
        version: 1,
        recordIds: [HARNESS_RECORD_IDS.e018],
        removed: false,
      }).ok,
    ).toBe(false)

    // LibraryFolderItem optional boolean pinned is accepted; non-boolean pinned is rejected
    expect(
      validateFolderMutationResult(removeCmd, {
        id: malic.id,
        kind: malic.kind,
        label: malic.label,
        version: 3,
        recordIds: [],
        removed: true,
        pinned: false,
      }).ok,
    ).toBe(true)
    expect(
      validateFolderMutationResult(linkCmd, {
        id: pendingTag.id,
        kind: pendingTag.kind,
        label: pendingTag.label,
        version: 2,
        recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.e018],
        removed: false,
        pinned: true,
      }).ok,
    ).toBe(true)
    expect(
      validateFolderMutationResult(linkCmd, {
        id: pendingTag.id,
        kind: pendingTag.kind,
        label: pendingTag.label,
        version: 2,
        recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.e018],
        removed: false,
        pinned: undefined,
      }).ok,
    ).toBe(true)
    expect(
      validateFolderMutationResult(removeCmd, {
        id: malic.id,
        kind: malic.kind,
        label: malic.label,
        version: 3,
        recordIds: [],
        removed: true,
        pinned: 'yes',
      }).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(removeCmd, {
        id: malic.id,
        kind: malic.kind,
        label: malic.label,
        version: 3,
        recordIds: [],
        removed: true,
        pinned: null,
      }).ok,
    ).toBe(false)
  })

  test('REQ-G06-01 #1a: link dialog blocks silently falling back to an unselected folder when selected target is removed or changes version, and allows explicit re-selection', async () => {
    const user = userEvent.setup()
    const onLinkRecords = vi.fn<NonNullable<LibraryViewProps['onLinkRecords']>>()
    const initialFolders = createDefaultHarnessFolders()
    const initialRecords = createDefaultHarnessRecords()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-link"
          folders={initialFolders}
          records={initialRecords}
          onLinkRecords={onLinkRecords}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )

    // 1) Open "添加到目录" for E-018 and explicitly choose 「待定量」
    await user.click(screen.getByRole('button', { name: /添加到目录：E-018/ }))
    const dialog = screen.getByRole('dialog', { name: '添加到其他目录' })
    const select = within(dialog).getByLabelText('选择目标目录') as HTMLSelectElement
    await user.selectOptions(select, HARNESS_FOLDER_IDS.pendingQuantTag)
    expect(select.value).toBe(HARNESS_FOLDER_IDS.pendingQuantTag)

    // 2) Refresh removing 「待定量」 (only 「电解系列 A」 remains) -> MUST NOT fall back to 「电解系列 A」!
    const withoutPendingTag = initialFolders.filter(
      (f) => f.id !== HARNESS_FOLDER_IDS.pendingQuantTag,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-link"
          folders={withoutPendingTag}
          records={initialRecords}
          onLinkRecords={onLinkRecords}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('dialog', { name: '添加到其他目录' })).toBeTruthy()
    expect(select.value).not.toBe(HARNESS_FOLDER_IDS.electrolysisSeries)
    expect(within(dialog).getByRole('alert').textContent).toMatch(/待定量/)
    const confirmBtn = within(dialog).getByRole('button', {
      name: '确认添加到目录',
    }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    // Attempting to click confirm does NOT emit link to 「电解系列 A」
    await user.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onLinkRecords).not.toHaveBeenCalled()

    // 3) Explicitly re-selecting 「电解系列 A」 clears stale block and emits intentional link command
    await user.selectOptions(select, HARNESS_FOLDER_IDS.electrolysisSeries)
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(confirmBtn.disabled).toBe(false)

    // Refreshing with identical structuredClone MUST NOT falsely block
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-link"
          folders={structuredClone(withoutPendingTag)}
          records={structuredClone(initialRecords)}
          onLinkRecords={onLinkRecords}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(confirmBtn.disabled).toBe(false)

    // Bumping 「电解系列 A」 version 3 -> 4 MUST block until user explicitly re-selects v4
    const bumpedSeries = withoutPendingTag.map((f) =>
      f.id === HARNESS_FOLDER_IDS.electrolysisSeries ? { ...f, version: 4 } : f,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-link"
          folders={bumpedSeries}
          records={initialRecords}
          onLinkRecords={onLinkRecords}
          onUnlinkRecord={() => undefined}
          onRemoveFolder={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(dialog).getByRole('alert').textContent).toMatch(/v3.*v4/)
    expect(confirmBtn.disabled).toBe(true)
    expect(onLinkRecords).not.toHaveBeenCalled()

    // Explicitly re-selecting 「电解系列 A」(v4) succeeds with baseVersion: 4
    await user.selectOptions(select, HARNESS_FOLDER_IDS.electrolysisSeries)
    expect(confirmBtn.disabled).toBe(false)
    await user.click(confirmBtn)
    expect(onLinkRecords).toHaveBeenCalledTimes(1)
    expect(onLinkRecords).toHaveBeenCalledWith({
      action: 'link',
      id: HARNESS_FOLDER_IDS.electrolysisSeries,
      baseVersion: 4,
      recordIds: [HARNESS_RECORD_IDS.e018],
    })
  })

  test('REQ-G06-01 #1b: unlink & remove dialogs block stale membership, folder version bump, or changed surviving-folder impact while allowing identical structuredClone', async () => {
    const user = userEvent.setup()
    const onUnlinkRecord = vi.fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
    const onRemoveFolder = vi.fn<NonNullable<LibraryViewProps['onRemoveFolder']>>()
    const initialFolders = createDefaultHarnessFolders()
    const initialRecords = createDefaultHarnessRecords()

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={initialFolders}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )

    // Select 「苹果酸筛选」 and open unlink dialog for E-018 (baseline v2)
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
    const unlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    const confirmUnlinkBtn = within(unlinkDialog).getByRole('button', {
      name: '确认移出目录',
    }) as HTMLButtonElement

    // 1) Identical structuredClone keeps unlink dialog valid
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={structuredClone(initialFolders)}
          records={structuredClone(initialRecords)}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(unlinkDialog).queryByRole('alert')).toBeNull()
    expect(confirmUnlinkBtn.disabled).toBe(false)

    // 2) Refresh bumping 「苹果酸筛选」 to v3 and removing E-018 -> MUST keep dialog open, block, and emit 0 unlink commands!
    const refreshedWithoutE018 = initialFolders.map((f) =>
      f.id === HARNESS_FOLDER_IDS.malicProject
        ? { ...f, version: 3, recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019] }
        : f,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={refreshedWithoutE018}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })).toBeTruthy()
    expect(within(unlinkDialog).getByRole('alert').textContent).toMatch(/已不在目录/)
    expect(confirmUnlinkBtn.disabled).toBe(true)
    await user.click(confirmUnlinkBtn)
    fireEvent.click(confirmUnlinkBtn)
    expect(onUnlinkRecord).not.toHaveBeenCalled()

    // 3) Close stale unlink dialog -> focus restores cleanly without stranding on body
    await user.click(within(unlinkDialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)

    // 4) Also verify version-only bump (E-018 still a member) AND remaining-folder change both block unlink
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={initialFolders}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
    const unlinkDialog2 = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={initialFolders.map((f) =>
            f.id === HARNESS_FOLDER_IDS.weeklyFolder
              ? { ...f, version: 2, recordIds: [HARNESS_RECORD_IDS.n004] }
              : f,
          )}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(unlinkDialog2).getByRole('alert').textContent).toMatch(/影响说明已过期/)
    expect(
      (within(unlinkDialog2).getByRole('button', { name: '确认移出目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(unlinkDialog2).getByRole('button', { name: '取消' }))

    // 5) Open remove dialog on 「苹果酸筛选」(v2), then bump version/members -> MUST block remove!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={initialFolders}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))
    const removeDialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    const confirmRemoveBtn = within(removeDialog).getByRole('button', {
      name: '确认删除目录',
    }) as HTMLButtonElement
    expect(confirmRemoveBtn.disabled).toBe(false)

    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-unlink-remove"
          folders={initialFolders.map((f) =>
            f.id === HARNESS_FOLDER_IDS.malicProject
              ? { ...f, version: 3, recordIds: [...f.recordIds, HARNESS_RECORD_IDS.n004] }
              : f,
          )}
          records={initialRecords}
          onUnlinkRecord={onUnlinkRecord}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={() => undefined}
          onCreateFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(removeDialog).getByRole('alert').textContent).toMatch(/版本或成员列表已变化/)
    expect(confirmRemoveBtn.disabled).toBe(true)
    await user.click(confirmRemoveBtn)
    expect(onRemoveFolder).not.toHaveBeenCalled()
  })

  test('REQ-G06-01 #2: mismatched or malformed mutation receipts never announce success or clear state across remove, create, link, and unlink', verifyMutationReceipts)

  test('P1-1 & P1-2 regressions: stale refresh supersedes prior settled retryable error, and async onCreateFolder restores focus after submitting ends', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()

    // A) Settled retryable error superseded by subsequent stale prop refresh in unlink dialog
    const onUnlinkRecord = vi
      .fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
      .mockRejectedValueOnce({ code: 'NETWORK_INTERRUPTED' })

    const firstCreate = createDeferred<void>()
    const secondCreate = createDeferred<unknown>()
    const thirdCreate = createDeferred<void>()
    const onCreateFolder = vi
      .fn<NonNullable<LibraryViewProps['onCreateFolder']>>()
      .mockReturnValueOnce(firstCreate.promise)
      .mockReturnValueOnce(secondCreate.promise as Promise<void>)
      .mockReturnValueOnce(thirdCreate.promise)

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-p1-regressions"
          folders={folders}
          records={records}
          onUnlinkRecord={onUnlinkRecord}
          onCreateFolder={onCreateFolder}
          onLinkRecords={() => undefined}
          onRemoveFolder={() => undefined}
        />
      </StrictMode>,
    )

    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
    const unlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    await user.click(within(unlinkDialog).getByRole('button', { name: '确认移出目录' }))

    await waitFor(() => {
      expect(within(unlinkDialog).getByRole('alert').textContent).toBe(
        LIBRARY_ERROR_MESSAGES.NETWORK_INTERRUPTED,
      )
    })

    // While dialog is idle with settled NETWORK_INTERRUPTED, folder updates removing E-018 -> stale alert MUST supersede!
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-p1-regressions"
          folders={folders.map((f) =>
            f.id === HARNESS_FOLDER_IDS.malicProject
              ? { ...f, version: 3, recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019] }
              : f,
          )}
          records={records}
          onUnlinkRecord={onUnlinkRecord}
          onCreateFolder={onCreateFolder}
          onLinkRecords={() => undefined}
          onRemoveFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(unlinkDialog).getByRole('alert').textContent).toMatch(/已不在目录/)
    expect(
      (within(unlinkDialog).getByRole('button', { name: '确认移出目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    await user.click(within(unlinkDialog).getByRole('button', { name: '取消' }))

    // B) Async onCreateFolder focus restoration on rejection, invalid receipt, and success (never stranded on document.body!)
    const createToggleBtn = screen.getByRole('button', { name: '新建目录' })
    await user.click(createToggleBtn)
    const labelInput = screen.getByLabelText('目录名称') as HTMLInputElement
    await user.type(labelInput, '异步目录测试')
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(labelInput.disabled).toBe(true)

    // 1) Async rejection -> focus returns to enabled labelInput
    await act(async () => {
      firstCreate.reject({ code: 'NETWORK_INTERRUPTED' })
      await Promise.resolve()
    })
    expect(labelInput.disabled).toBe(false)
    expect(document.activeElement).toBe(labelInput)

    // 2) Async invalid receipt -> focus returns to enabled labelInput
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    expect(labelInput.disabled).toBe(true)
    await act(async () => {
      secondCreate.resolve(null)
      await Promise.resolve()
    })
    expect(labelInput.disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
    expect(document.activeElement).toBe(labelInput)

    // 3) Async valid completion -> form closes and focus returns to enabled 新建目录 button
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    await act(async () => {
      thirdCreate.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByLabelText('目录名称')).toBeNull()
    expect(document.activeElement).toBe(createToggleBtn)
  })
})

describe('LibraryView REQ-G06-02 create existing-ID rejection, pre-call command snapshots, and remove-dialog live other-folder updates', () => {
  test('REQ-G06-02 #1: rejects create receipt reusing any pre-existing folder ID (active or removed), while accepting brand-new ID and parent pre-echo before resolve', async () => {
    const user = userEvent.setup()
    const baseFolders = createDefaultHarnessFolders()
    const removedExistingId = '11111111-1111-4111-8111-111111111199'
    const foldersWithRemoved = [
      ...baseFolders,
      {
        id: removedExistingId,
        kind: 'folder' as const,
        label: '历史已删目录',
        version: 2,
        recordIds: [],
        removed: true,
      },
    ]
    const records = createDefaultHarnessRecords()
    const brandNewId1 = '44444444-4444-4444-8444-000000000101'
    const brandNewId2 = '44444444-4444-4444-8444-000000000102'

    // Unit-level check on validateFolderMutationResult with existingFolderIds baseline
    const createCmd: FolderCommand = { action: 'create', kind: 'folder', label: '实验袋' }
    expect(
      validateFolderMutationResult(
        createCmd,
        {
          id: HARNESS_FOLDER_IDS.malicProject,
          kind: 'folder',
          label: '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        },
        { existingFolderIds: new Set([HARNESS_FOLDER_IDS.malicProject, removedExistingId]) },
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMutationResult(
        createCmd,
        {
          id: brandNewId1,
          kind: 'folder',
          label: '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        },
        { existingFolderIds: [HARNESS_FOLDER_IDS.malicProject, removedExistingId] },
      ).ok,
    ).toBe(true)

    let createCall = 0
    let rerenderView!: (nextFolders: typeof foldersWithRemoved) => void
    const deferredEchoCreate = createDeferred<Folder>()

    const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>((cmd) => {
      createCall += 1
      if (createCall === 1) {
        // Exact REQ-G06-02 #1 attack: every field matches except id === existing malicProject
        return Promise.resolve({
          id: HARNESS_FOLDER_IDS.malicProject,
          kind: 'folder',
          label: '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        })
      }
      if (createCall === 2) {
        // Also reject reusing a previously removed folder ID
        return Promise.resolve({
          id: removedExistingId,
          kind: 'folder',
          label: '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        })
      }
      if (createCall === 3) {
        // Legitimate brand-new ID without pre-echo
        return Promise.resolve({
          id: brandNewId1,
          kind: cmd.action === 'create' ? cmd.kind : 'folder',
          label: cmd.action === 'create' ? cmd.label : '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        })
      }
      // Call 4: parent echoes brandNewId2 into folders prop BEFORE Promise resolves!
      const createdEcho: Folder = {
        id: brandNewId2,
        kind: 'folder',
        label: '父层先回显目录',
        version: 1,
        recordIds: [],
        removed: false,
      }
      rerenderView([...foldersWithRemoved, createdEcho])
      return deferredEchoCreate.promise
    })

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-create-id"
          folders={foldersWithRemoved}
          records={records}
          onCreateFolder={onCreateFolder}
        />
      </StrictMode>,
    )

    rerenderView = (nextFolders) => {
      rerender(
        <StrictMode>
          <LibraryView
            libraryKey="req-g06-02-create-id"
            folders={nextFolders}
            records={records}
            onCreateFolder={onCreateFolder}
          />
        </StrictMode>,
      )
    }

    const statusRegion = screen.getByRole('status')

    // 1) Existing active ID (malicProject) -> MUST reject, keep form & input value, no success announcement
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '实验袋')
    await user.click(screen.getByRole('button', { name: '创建目录' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
    })
    expect((screen.getByLabelText('目录名称') as HTMLInputElement).value).toBe('实验袋')
    expect(statusRegion.textContent).not.toContain('已创建')

    // 2) Existing removed ID -> MUST also reject
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    await waitFor(() => {
      expect(onCreateFolder).toHaveBeenCalledTimes(2)
    })
    expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
    expect((screen.getByLabelText('目录名称') as HTMLInputElement).value).toBe('实验袋')
    expect(statusRegion.textContent).not.toContain('已创建')

    // 3) Brand-new UUID -> MUST succeed
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    await waitFor(() => {
      expect(screen.queryByLabelText('目录名称')).toBeNull()
    })
    expect(statusRegion.textContent).toContain('已创建普通文件夹「实验袋」')

    // 4) Parent echoes new folder into folders prop BEFORE Promise resolves -> MUST succeed
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '父层先回显目录')
    await user.click(screen.getByRole('button', { name: '创建目录' }))

    await act(async () => {
      deferredEchoCreate.resolve({
        id: brandNewId2,
        kind: 'folder',
        label: '父层先回显目录',
        version: 1,
        recordIds: [],
        removed: false,
      })
      await Promise.resolve()
    })

    expect(screen.queryByLabelText('目录名称')).toBeNull()
    expect(statusRegion.textContent).toContain('已创建普通文件夹「父层先回显目录」')
  })

  test('REQ-G06-02 #2: validates create/remove/link/unlink against pre-call snapshots even when callback mutates command fields and nested recordIds in place', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()
    const onSelectFolder = vi.fn<NonNullable<LibraryViewProps['onSelectFolder']>>()

    // 1) Remove 「苹果酸筛选」: callback mutates cmd.id -> weeklyFolder & returns weeklyFolder v3 removed=true
    const onRemoveFolder = vi.fn<NonNullable<LibraryViewProps['onRemoveFolder']>>((cmd) => {
      if (cmd.action === 'remove') {
        ;(cmd as { id: string }).id = HARNESS_FOLDER_IDS.weeklyFolder
        cmd.recordIds.splice(0, cmd.recordIds.length)
      }
      return Promise.resolve({
        id: HARNESS_FOLDER_IDS.weeklyFolder,
        kind: 'project',
        label: '苹果酸筛选',
        version: 3,
        recordIds: [],
        removed: true,
      })
    })

    // 2) Create: callback mutates cmd.label & cmd.kind and returns matching tampered receipt
    const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>((cmd) => {
      if (cmd.action === 'create') {
        ;(cmd as { label: string; kind: Folder['kind'] }).label = '篡改后的目录名'
        ;(cmd as { label: string; kind: Folder['kind'] }).kind = 'tag'
      }
      return Promise.resolve({
        id: '44444444-4444-4444-8444-000000000201',
        kind: 'tag',
        label: '篡改后的目录名',
        version: 1,
        recordIds: [],
        removed: false,
      })
    })

    // 3) Link E-018 to 「待定量」: callback mutates nested cmd.recordIds[0] -> r001 and returns matching tampered receipt
    const onLinkRecords = vi.fn<NonNullable<LibraryViewProps['onLinkRecords']>>((cmd) => {
      if (cmd.action === 'link') {
        cmd.recordIds.splice(0, cmd.recordIds.length, HARNESS_RECORD_IDS.r001)
      }
      return Promise.resolve({
        id: HARNESS_FOLDER_IDS.pendingQuantTag,
        kind: 'tag',
        label: '待定量',
        version: 2,
        recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.r001],
        removed: false,
      })
    })

    // 4) Unlink E-018 from 「苹果酸筛选」: callback mutates nested cmd.recordIds[0] -> e017 and returns matching tampered receipt
    const onUnlinkRecord = vi.fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>((cmd) => {
      if (cmd.action === 'unlink') {
        cmd.recordIds[0] = HARNESS_RECORD_IDS.e017
      }
      return Promise.resolve({
        id: HARNESS_FOLDER_IDS.malicProject,
        kind: 'project',
        label: '苹果酸筛选',
        version: 3,
        recordIds: [HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
        removed: false,
      })
    })

    render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-mutate-cmd"
          folders={folders}
          records={records}
          onSelectFolder={onSelectFolder}
          onCreateFolder={onCreateFolder}
          onRemoveFolder={onRemoveFolder}
          onLinkRecords={onLinkRecords}
          onUnlinkRecord={onUnlinkRecord}
        />
      </StrictMode>,
    )

    const statusRegion = screen.getByRole('status')
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })

    // A) Exact REQ-G06-02 #2 remove attack -> MUST reject, keep dialog open & folder selected
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    onSelectFolder.mockClear()
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))
    const removeDialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    await user.click(within(removeDialog).getByRole('button', { name: '确认删除目录' }))

    await waitFor(() => {
      expect(within(removeDialog).getByRole('alert').textContent).toBe(
        LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
      )
    })
    expect(statusRegion.textContent).not.toContain('已删除目录')
    expect(screen.getByRole('heading', { name: '课题：苹果酸筛选' })).toBeTruthy()
    expect(onSelectFolder).not.toHaveBeenCalled()
    await user.click(within(removeDialog).getByRole('button', { name: '取消' }))

    // B) Unlink nested recordIds mutation -> MUST reject
    await user.click(screen.getByRole('button', { name: /移出目录：E-018/ }))
    const unlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
    await user.click(within(unlinkDialog).getByRole('button', { name: '确认移出目录' }))
    await waitFor(() => {
      expect(within(unlinkDialog).getByRole('alert').textContent).toBe(
        LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
      )
    })
    expect(statusRegion.textContent).not.toContain('移出「苹果酸筛选」')
    await user.click(within(unlinkDialog).getByRole('button', { name: '取消' }))

    // C) Link nested recordIds mutation -> MUST reject
    await user.click(screen.getByRole('button', { name: /添加到目录：E-018/ }))
    const linkDialog = screen.getByRole('dialog', { name: '添加到其他目录' })
    await user.selectOptions(
      within(linkDialog).getByLabelText('选择目标目录'),
      HARNESS_FOLDER_IDS.pendingQuantTag,
    )
    await user.click(within(linkDialog).getByRole('button', { name: '确认添加到目录' }))
    await waitFor(() => {
      expect(within(linkDialog).getByRole('alert').textContent).toBe(
        LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
      )
    })
    expect(statusRegion.textContent).not.toContain('关联到目录')
    await user.click(within(linkDialog).getByRole('button', { name: '取消' }))

    // D) Create command field mutation -> MUST reject
    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '实验袋')
    await user.click(screen.getByRole('button', { name: '创建目录' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
    })
    expect((screen.getByLabelText('目录名称') as HTMLInputElement).value).toBe('实验袋')
    expect(statusRegion.textContent).not.toContain('已创建')
  })

  test('REQ-G06-02 #3: remove dialog live-updates E-018 remaining folder status when another folder (本周复核) removes E-018, without blocking non-destructive target deletion', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()
    const onRemoveFolder = vi.fn<NonNullable<LibraryViewProps['onRemoveFolder']>>(async (cmd) => {
      if (cmd.action !== 'remove') return undefined
      return {
        id: cmd.id,
        kind: 'project',
        label: '苹果酸筛选',
        version: cmd.baseVersion + 1,
        recordIds: [],
        removed: true,
      }
    })

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-other-folder"
          folders={folders}
          records={records}
          onRemoveFolder={onRemoveFolder}
        />
      </StrictMode>,
    )

    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))

    const removeDialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    const e018RowBefore = within(removeDialog)
      .getByText(/E-018 · 苹果酸 pH 2\.5 电解/)
      .closest('li')!
    expect(e018RowBefore.textContent).toContain('仍在其他 1 个目录中')
    expect(within(removeDialog).queryByTestId('remove-other-folders-updated-note')).toBeNull()

    // While Remove Dialog for 「苹果酸筛选」 stays open, 「本周复核」 removes E-018 (malicProject itself unchanged)
    const updatedFolders = folders.map((entry) =>
      entry.id === HARNESS_FOLDER_IDS.weeklyFolder
        ? { ...entry, version: entry.version + 1, recordIds: [HARNESS_RECORD_IDS.n004] }
        : entry,
    )
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-other-folder"
          folders={updatedFolders}
          records={records}
          onRemoveFolder={onRemoveFolder}
        />
      </StrictMode>,
    )

    // Dialog truthfully updates E-018 badge to 保留在全部记录 + shows non-blocking sync hint; confirm stays valid
    const e018RowAfter = within(removeDialog)
      .getByText(/E-018 · 苹果酸 pH 2\.5 电解/)
      .closest('li')!
    expect(e018RowAfter.textContent).toContain('保留在全部记录')
    expect(e018RowAfter.textContent).not.toContain('仍在其他 1 个目录中')
    expect(within(removeDialog).getByTestId('remove-other-folders-updated-note')).toBeTruthy()
    const confirmBtn = within(removeDialog).getByRole('button', {
      name: '确认删除目录',
    }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)

    await user.click(confirmBtn)
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(onRemoveFolder).toHaveBeenCalledTimes(1)
    expect(onRemoveFolder).toHaveBeenCalledWith({
      action: 'remove',
      id: HARNESS_FOLDER_IDS.malicProject,
      baseVersion: 2,
      recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e018, HARNESS_RECORD_IDS.e019],
    })
    // Original record E-018 stays safely visible in 全部记录
    expect(screen.getByText(/苹果酸 pH 2\.5 电解（B 组）/)).toBeTruthy()
  })

  test('REQ-G06-02 adversarial hardening: blocks __proto__/getter/sparse-array/throwing-getter receipts, rejects async live-folder contradiction, handles unloaded records & folder swap in remove dialog', async () => {
    const user = userEvent.setup()
    const folders = createDefaultHarnessFolders()
    const records = createDefaultHarnessRecords()
    const createCmd: FolderCommand = { action: 'create', kind: 'folder', label: '实验袋' }

    // 1) __proto__ own-key prototype injection & throwing getter MUST fail with INVALID_RECEIPT (never throw!)
    const protoInjected = JSON.parse(
      '{"__proto__":{"id":"44444444-4444-4444-8444-000000000999","kind":"folder","label":"实验袋","version":1,"recordIds":[],"removed":false}}',
    )
    expect(validateFolderMutationResult(createCmd, protoInjected).ok).toBe(false)

    const throwingReceipt = {
      id: '44444444-4444-4444-8444-000000000998',
      kind: 'folder',
      get label() {
        throw { code: 'SESSION_EXPIRED' }
      },
      version: 1,
      recordIds: [],
      removed: false,
    }
    const throwCheck = validateFolderMutationResult(createCmd, throwingReceipt)
    expect(throwCheck.ok).toBe(false)
    if (!throwCheck.ok) expect(throwCheck.code).toBe('INVALID_RECEIPT')

    // Case-insensitive existingFolderIds check + sparse recordIds rejection
    expect(
      validateFolderMutationResult(
        createCmd,
        {
          id: HARNESS_FOLDER_IDS.malicProject,
          kind: 'folder',
          label: '实验袋',
          version: 1,
          recordIds: [],
          removed: false,
        },
        { existingFolderIds: [HARNESS_FOLDER_IDS.malicProject.toUpperCase()] },
      ).ok,
    ).toBe(false)

    const sparseIds: string[] = []
    sparseIds.length = 1
    expect(
      validateFolderMutationResult(
        {
          action: 'link',
          id: HARNESS_FOLDER_IDS.pendingQuantTag,
          baseVersion: 1,
          recordIds: [HARNESS_RECORD_IDS.e018],
        },
        {
          id: HARNESS_FOLDER_IDS.pendingQuantTag,
          kind: 'tag',
          label: '待定量',
          version: 2,
          recordIds: sparseIds,
          removed: false,
        },
      ).ok,
    ).toBe(false)

    // 2) Async create where a contradicting concurrent folder arrives in folders before resolve -> rejected!
    const concurrentOtherId = '44444444-4444-4444-8444-000000000777'
    const deferredCreate = createDeferred<Folder>()
    const onCreateFolder = vi.fn<NonNullable<LibraryViewProps['onCreateFolder']>>(
      () => deferredCreate.promise,
    )

    const { rerender } = render(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-adv"
          folders={folders}
          records={records.filter((r) => r.id !== HARNESS_RECORD_IDS.e018)}
          onCreateFolder={onCreateFolder}
          onRemoveFolder={() => undefined}
        />
      </StrictMode>,
    )

    await user.click(screen.getByRole('button', { name: '新建目录' }))
    await user.type(screen.getByLabelText('目录名称'), '实验袋')
    await user.click(screen.getByRole('button', { name: '创建目录' }))

    // Different concurrent folder with concurrentOtherId arrives while create is in flight
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-adv"
          folders={[
            ...folders,
            {
              id: concurrentOtherId,
              kind: 'project',
              label: '并发其他课题',
              version: 2,
              recordIds: [HARNESS_RECORD_IDS.e017],
              removed: false,
            },
          ]}
          records={records.filter((r) => r.id !== HARNESS_RECORD_IDS.e018)}
          onCreateFolder={onCreateFolder}
          onRemoveFolder={() => undefined}
        />
      </StrictMode>,
    )

    await act(async () => {
      deferredCreate.resolve({
        id: concurrentOtherId,
        kind: 'folder',
        label: '实验袋',
        version: 1,
        recordIds: [],
        removed: false,
      })
      await Promise.resolve()
    })

    expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
    expect((screen.getByLabelText('目录名称') as HTMLInputElement).value).toBe('实验袋')
    await user.click(screen.getByRole('button', { name: '取消' }))

    // 3) Remove Dialog: unloaded record E-018 still accurately shows 仍在其他 1 个目录中, and detects 1->1 folder swap!
    const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })
    await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
    await user.click(screen.getByRole('button', { name: '删除目录：苹果酸筛选' }))
    const removeDialog = screen.getByRole('dialog', { name: '确认删除目录（记录仍保留在库中）' })
    const unloadedRow = within(removeDialog)
      .getByText(/当前页未展开/)
      .closest('li')!
    expect(unloadedRow.textContent).toContain('仍在其他 1 个目录中')
    expect(within(removeDialog).queryByTestId('remove-other-folders-updated-note')).toBeNull()

    // Swap E-018 from weeklyFolder to pendingQuantTag (count stays 1, but folder ID set changed!)
    const swappedFolders = folders.map((f) => {
      if (f.id === HARNESS_FOLDER_IDS.weeklyFolder) {
        return { ...f, version: f.version + 1, recordIds: [HARNESS_RECORD_IDS.n004] }
      }
      if (f.id === HARNESS_FOLDER_IDS.pendingQuantTag) {
        return {
          ...f,
          version: f.version + 1,
          recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.e018],
        }
      }
      return f
    })
    rerender(
      <StrictMode>
        <LibraryView
          libraryKey="req-g06-02-adv"
          folders={swappedFolders}
          records={records.filter((r) => r.id !== HARNESS_RECORD_IDS.e018)}
          onCreateFolder={onCreateFolder}
          onRemoveFolder={() => undefined}
        />
      </StrictMode>,
    )
    expect(within(removeDialog).getByTestId('remove-other-folders-updated-note')).toBeTruthy()
  })
})
