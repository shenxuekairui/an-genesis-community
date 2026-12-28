// @vitest-environment jsdom
import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { StoredView } from '../../../../contracts/structured-views.ts'
import type { CatalogWorkspaceHandle } from '../catalog/index.ts'
import { createSyntheticBrowserCatalogSpace, HARNESS_ALPHA_IDS } from '../catalog/harness.ts'
import { CatalogHost, type Destination } from '../../platform/CatalogHost.tsx'
import type { StructuredPort } from './port.ts'

afterEach(cleanup)
function makeView(label: string): StoredView {
  return { id: crypto.randomUUID(), version: 1, removed: false, settings: {
    label, pinned: true, mode: 'confirmed', presentation: 'cards', showCommon: false, columns: null,
    criteria: { keyword: label },
  } }
}
function host() {
  const a = makeView('视图甲')
  const b = makeView('视图乙')
  let views = [a, b]
  const list = vi.fn<StructuredPort['list']>(async () => ({ nextCursor: null, items: views }))
  const save = vi.fn<StructuredPort['save']>(async cmd => {
    const item = cmd.action === 'create' ? makeView('新增') : views.find(v => v.id === cmd.id)!
    const receipt = { ...item, version: cmd.action === 'create' ? 1 : cmd.baseVersion + 1,
      settings: cmd.action === 'remove' ? item.settings : cmd.settings, removed: cmd.action === 'remove' }
    views = views.filter(v => v.id !== item.id)
    if (!receipt.removed) views.push(receipt)
    return receipt
  })
  const query = vi.fn<StructuredPort['query']>(async input => ({
    criteria: input.criteria, mode: input.mode, nextCursor: null, totalMatched: 1, distinctRunCount: 1,
    asOf: '2026-12-24T00:00:00.000Z', items: [{
      recordId: HARNESS_ALPHA_IDS.recE018, title: '命中实验', version: 1, execution: 'ended', kind: 'experiment',
      filing: 'partial', occurred: { localDate: null, precision: 'unknown' }, modifiedAt: '2026-12-24T00:00:00.000Z',
      sources: [], sourceCount: 0,
    }],
  }))
  const port = { ...createSyntheticBrowserCatalogSpace('alpha').port, structured: { list, save, query } }
  const ref = createRef<CatalogWorkspaceHandle>()
  const home = (): Destination => ({ tab: 'library', structuredViewId: a.id })
  const page = (destination: Destination, offline = false, generation = 0) =>
    <CatalogHost key={generation} destination={destination} offline={offline} scopeKey="alpha"
      controllerRef={ref} port={port} embedInShell={false} />
  const destination = home()
  const { rerender } = render(page(destination))
  return { a, b, list, save, query, ref, home, destination, reload: (...args: Parameters<typeof page>) => rerender(page(...args)),
    replace(items: StoredView[]) { views = items } }
}
const name = () => (screen.getByLabelText('视图名称') as HTMLInputElement).value

async function returnFromDetail(s: ReturnType<typeof host>) {
  const hit = await screen.findByText('命中实验')
  await act(async () => { fireEvent.click(hit) })
  await waitFor(() => expect(s.ref.current?.getState().activeTab).toBe('detail'))
  // The detail tab may already be visible while the final record read still
  // owns navigation. Only exercise Back once the user can activate it.
  const back = screen.getByText<HTMLButtonElement>('返回筛选结果')
  await waitFor(() => expect(back.disabled).toBe(false))
  await act(async () => { fireEvent.click(back) })
}

test('repeat home selection reads the current version even after another view or collapsing the panel', async () => {
  const s = host()
  await waitFor(() => expect(name()).toBe('视图甲'))
  fireEvent.click(screen.getByText('已固定 · 视图乙'))
  expect(name()).toBe('视图乙')
  const changed = { ...s.a, version: 2, settings: { ...s.a.settings, label: '新版甲' } }
  s.replace([changed, s.b])
  s.reload(s.home())
  await waitFor(() => expect(name()).toBe('新版甲'))
  fireEvent.click(screen.getByText('收起结果'))
  expect(screen.queryByLabelText('视图名称')).toBeNull()
  s.reload(s.home())
  await waitFor(() => expect(name()).toBe('新版甲'))
  s.replace([s.b])
  s.reload(s.home())
  expect(await screen.findByText(/此固定视图已移除或取消固定/)).toBeTruthy()
  expect(screen.queryByLabelText('视图名称')).toBeNull()
  expect(s.list.mock.calls.length).toBeGreaterThanOrEqual(4)
})

test('unresolved creation owns one command through detail, offline, host reset and explicit retry', async () => {
  const s = host()
  const find: Destination = { tab: 'find', query: '苹果酸 pH 2.5' }
  s.reload(find)
  await screen.findByText('保存为智能视图')
  fireEvent.change(screen.getByLabelText('视图名称'), { target: { value: '原始名称' } })
  s.save.mockRejectedValueOnce(new Error('LOST_REPLY'))
  fireEvent.click(screen.getByText('保存为智能视图'))
  await screen.findByText('重试保存')
  expect(screen.getByLabelText('视图名称').matches(':disabled')).toBe(true)
  fireEvent.change(screen.getByLabelText('视图名称'), { target: { value: '变更名称' } })
  fireEvent.click(screen.getByText('保存为智能视图'))
  expect(s.save).toHaveBeenCalledTimes(1)
  fireEvent.click(await screen.findByText('命中实验'))
  await waitFor(() => expect(s.ref.current?.getState().activeTab).toBe('detail'))
  expect(screen.getByText('重试保存')).toBeTruthy()
  s.reload({ tab: 'library' }, true)
  expect(screen.getByText('重试保存').matches(':disabled')).toBe(true)
  s.reload(s.home(), false, 1)
  await screen.findByText('更新智能视图')
  fireEvent.click(screen.getByText('更新智能视图'))
  expect(s.save).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('重试保存'))
  await screen.findByText('已保存智能视图「原始名称」')
  expect(s.save).toHaveBeenCalledTimes(2)
  expect(s.save.mock.calls[1]!.slice(0, 2)).toEqual(s.save.mock.calls[0]!.slice(0, 2))
  expect(s.save.mock.calls[1]![0]).toMatchObject({ action: 'create', settings: { label: '原始名称' } })
  expect(name()).toBe('视图甲')
})

test.each([2, 3])('lost update receipt keeps the reopened pin at its latest revision %i', async version => {
  const s = host()
  await waitFor(() => expect(name()).toBe('视图甲'))
  const saved = { ...s.a, version: 2, settings: { ...s.a.settings, label: '已确认甲' } }
  const reopened = { ...saved, version, settings: { ...saved.settings, label: version > 2 ? '此后已改名' : saved.settings.label } }
  s.save.mockRejectedValueOnce(new Error('lost receipt')).mockResolvedValueOnce(saved)
  fireEvent.change(screen.getByLabelText('视图名称'), { target: { value: saved.settings.label } })
  fireEvent.click(screen.getByText('更新智能视图'))
  await screen.findByText('重试保存')
  s.replace([reopened, s.b])
  s.reload(s.home())
  await waitFor(() => expect(name()).toBe(reopened.settings.label))
  fireEvent.click(screen.getByText('重试保存'))
  await waitFor(() => expect(screen.queryByText('重试保存')).toBeNull())
  expect(name()).toBe(reopened.settings.label)
  expect(s.save.mock.calls[1]!.slice(0, 2)).toEqual(s.save.mock.calls[0]!.slice(0, 2))
  fireEvent.click(screen.getByText('更新智能视图'))
  await waitFor(() => expect(s.save.mock.calls[2]?.[0]).toMatchObject({ action: 'update', baseVersion: version }))
})

test.each(['remove', 'update', 'conflict'])('detail snapshot is invalidated by %s before returning to library', async action => {
  const s = host()
  await returnFromDetail(s)
  await screen.findByText('移除视图')
  if (action === 'conflict') {
    s.replace([s.b])
    s.save.mockRejectedValueOnce({ code: 'STALE_PREVIEW', status: 409, retryable: false })
  }
  fireEvent.change(screen.getByLabelText('视图名称'), { target: { value: '新版甲' } })
  fireEvent.click(screen.getByText(action === 'remove' ? '移除视图' : '更新智能视图'))
  await screen.findByText(action === 'remove' ? /已移除视图，/ : action === 'update' ? /已保存智能视图「新版甲/ : /重新打开后核对/)
  await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '每日记录' })) })
  await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '实验库与目录' })) })
  if (action === 'update') {
    await waitFor(() => expect(name()).toBe('新版甲'))
  } else {
    await screen.findByText(/此固定视图已移除或取消固定/)
    expect(screen.queryByLabelText('视图名称')).toBeNull()
  }
})

test('after detail return, a parent render cannot restore a removed condition from the original home pin', async () => {
  const s = host()
  await returnFromDetail(s)
  await screen.findByText('已固定 · 视图甲')
  const chip = '移除条件 关键词 视图甲'
  fireEvent.click(await screen.findByLabelText(chip))
  await waitFor(() => expect(s.query.mock.calls.at(-1)?.[0].criteria).toEqual({}))
  s.reload(s.destination)
  expect(screen.queryByLabelText(chip)).toBeNull()
  expect(s.query.mock.calls.at(-1)?.[0].criteria).toEqual({})
  await act(async () => { s.reload(s.home()) })
  expect(await screen.findByLabelText(chip)).toBeTruthy()
})
