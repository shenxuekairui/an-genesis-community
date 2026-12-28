import { StrictMode } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { expect, vi } from 'vitest'
import {
  HARNESS_FOLDER_IDS,
  HARNESS_RECORD_IDS,
  createDefaultHarnessFolders,
  createDefaultHarnessRecords,
} from '../harness.ts'
import { LibraryView, LIBRARY_ERROR_MESSAGES, type LibraryViewProps } from '../index.ts'

// Keep all four retries on the same mounted library and its original live status.
export async function verifyMutationReceipts() {
  const user = userEvent.setup()
  const folders = createDefaultHarnessFolders()
  const malic = folders[0]!
  const weekly = folders[1]!
  const pendingTag = folders[3]!

  const onSelectFolder = vi.fn<NonNullable<LibraryViewProps['onSelectFolder']>>()
  const onRemoveFolder = vi
    .fn<NonNullable<LibraryViewProps['onRemoveFolder']>>()
    // 1) Returns another unremoved folder (exact REQ-G06-01 #2 probe)
    .mockResolvedValueOnce(weekly)
    // 2) Returns same folder with removed: false
    .mockResolvedValueOnce({ ...malic, version: 3, recordIds: [], removed: false })
    // 3) Returns valid removed receipt
    .mockResolvedValueOnce({
      id: malic.id,
      kind: malic.kind,
      label: malic.label,
      version: 3,
      recordIds: [],
      removed: true,
    })

  const onCreateFolder = vi
    .fn<NonNullable<LibraryViewProps['onCreateFolder']>>()
    // 1) Returns wrong label
    .mockResolvedValueOnce({
      id: '44444444-4444-4444-8444-000000000001',
      kind: 'series',
      label: '其他未请求目录',
      version: 1,
      recordIds: [],
      removed: false,
    })
    // 2) Returns valid receipt
    .mockResolvedValueOnce({
      id: '44444444-4444-4444-8444-000000000002',
      kind: 'series',
      label: '新电解系列',
      version: 1,
      recordIds: [],
      removed: false,
    })

  const onLinkRecords = vi
    .fn<NonNullable<LibraryViewProps['onLinkRecords']>>()
    // 1) Returns wrong folder (weekly instead of pendingTag)
    .mockResolvedValueOnce({ ...weekly, version: 2 })
    // 2) Returns valid receipt
    .mockResolvedValueOnce({
      id: pendingTag.id,
      kind: pendingTag.kind,
      label: pendingTag.label,
      version: 2,
      recordIds: [HARNESS_RECORD_IDS.e019, HARNESS_RECORD_IDS.e018],
      removed: false,
    })

  const onUnlinkRecord = vi
    .fn<NonNullable<LibraryViewProps['onUnlinkRecord']>>()
    // 1) Returns folder still containing E-018
    .mockResolvedValueOnce({ ...malic, version: 3 })
    // 2) Returns valid receipt
    .mockResolvedValueOnce({
      id: malic.id,
      kind: malic.kind,
      label: malic.label,
      version: 3,
      recordIds: [HARNESS_RECORD_IDS.e017, HARNESS_RECORD_IDS.e019],
      removed: false,
    })

  render(
    <StrictMode>
      <LibraryView
        libraryKey="req-g06-receipts"
        folders={folders}
        records={createDefaultHarnessRecords()}
        onSelectFolder={onSelectFolder}
        onRemoveFolder={onRemoveFolder}
        onCreateFolder={onCreateFolder}
        onLinkRecords={onLinkRecords}
        onUnlinkRecord={onUnlinkRecord}
      />
    </StrictMode>,
  )

  const statusRegion = screen.getByRole('status')
  const sidebarNav = screen.getByRole('navigation', { name: '实验库目录树' })

  const folderCard = within(sidebarNav.parentElement!)
  const recordActions = () => within(screen.getByTestId('library-record-scroll')
    .querySelector<HTMLElement>('[data-record-id="' + HARNESS_RECORD_IDS.e018 + '"]')!)

  // A) Remove 「苹果酸筛选」 -> bad receipt (returns unremoved 「本周复核」)
  await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
  onSelectFolder.mockClear()
  await user.click(within(screen.getByRole('heading', { name: '课题：苹果酸筛选' })
    .parentElement!.parentElement!).getByRole('button', { name: '删除目录：苹果酸筛选' }))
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

  // Same folder with removed: false is ALSO rejected
  await user.click(within(removeDialog).getByRole('button', { name: '确认删除目录' }))
  await waitFor(() => {
    expect(onRemoveFolder).toHaveBeenCalledTimes(2)
  })
  expect(within(removeDialog).getByRole('alert').textContent).toBe(
    LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
  )
  expect(statusRegion.textContent).not.toContain('已删除目录')

  // Valid removed receipt succeeds
  await user.click(within(removeDialog).getByRole('button', { name: '确认删除目录' }))
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  expect(statusRegion.textContent).toContain('已删除目录「苹果酸筛选」')
  expect(onSelectFolder).toHaveBeenCalledWith(null, expect.any(Object))

  // B) Create folder -> bad receipt preserves form & typed label without announcing creation
  await user.click(folderCard.getByRole('button', { name: '新建目录' }))
  await user.selectOptions(folderCard.getByLabelText('目录类型'), 'series')
  await user.type(folderCard.getByLabelText('目录名称'), '新电解系列')
  await user.click(folderCard.getByRole('button', { name: '创建目录' }))

  await waitFor(() => {
    expect(screen.getByRole('alert').textContent).toBe(LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT)
  })
  expect((folderCard.getByLabelText('目录名称') as HTMLInputElement).value).toBe('新电解系列')
  expect(statusRegion.textContent).not.toContain('已创建')

  // Retry with valid create receipt succeeds
  await user.click(folderCard.getByRole('button', { name: '创建目录' }))
  await waitFor(() => {
    expect(screen.queryByLabelText('目录名称')).toBeNull()
  })
  expect(statusRegion.textContent).toContain('已创建系列「新电解系列」')

  // C) Link E-018 -> bad receipt keeps dialog open & suppresses success announcement
  await user.click(recordActions().getByRole('button', { name: /添加到目录：E-018/ }))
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

  // Retry with valid link receipt succeeds
  await user.click(within(linkDialog).getByRole('button', { name: '确认添加到目录' }))
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  expect(statusRegion.textContent).toContain('关联到目录「待定量」')

  // D) Unlink E-018 -> bad receipt (E-018 still in recordIds) keeps dialog open & suppresses success announcement
  await user.click(within(sidebarNav).getByRole('button', { name: /^苹果酸筛选/ }))
  await user.click(recordActions().getByRole('button', { name: /移出目录：E-018/ }))
  const unlinkDialog = screen.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
  await user.click(within(unlinkDialog).getByRole('button', { name: '确认移出目录' }))

  await waitFor(() => {
    expect(within(unlinkDialog).getByRole('alert').textContent).toBe(
      LIBRARY_ERROR_MESSAGES.INVALID_RECEIPT,
    )
  })
  expect(statusRegion.textContent).not.toContain('移出「苹果酸筛选」')

  // Retry with valid unlink receipt succeeds
  await user.click(within(unlinkDialog).getByRole('button', { name: '确认移出目录' }))
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  expect(statusRegion.textContent).toContain('移出「苹果酸筛选」')
}
