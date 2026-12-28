// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { SourceShelf } from './SourceShelf.tsx'
import { sourceBrowser } from './source-browser.ts'
import { sourceLocations } from './source-location-client.ts'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
const id = crypto.randomUUID()
const checkedAt = '2026-12-24T00:01:05+08:00'
const device = '合成设备甲', locator = '旧目录/1/fid'
const original = { kind: 'external' as const, locator, device, details: { checkedAt, note: '合成备注' } }
const moved = { kind: 'external' as const, locator: '新目录/2/fid', device: '乙',
  details: { device: '乙', note: '合成备注' } }
const receipt = (version: number) => ({ sourceId: id, version, files: [] })
function detail(version: number): SourceDetail {
  return { ...receipt(version), note: null, parentVersion: version === 1 ? null : version - 1,
    createdAt: '2026-12-25T00:00:00.000Z', source: version === 3 ? moved : version === 2 ?
      { ...original, details: { ...original.details, missing: true } } : original }
}

function mount() {
  const { parentVersion: _, ...row } = detail(1)
  const get = vi.fn(async (path: string) => {
    if (path.startsWith('/sources?')) return { items: [row], nextCursor: null }
    for (const v of [1, 2, 3]) if (path === '/sources/' + id + '?version=' + v) return detail(v)
    throw new Error('unexpected')
  })
  const write = vi.fn()
  const browser = sourceBrowser(get, () => {}, code => new SessionRequestError(code))
  const catalog = sourceLocations(browser, write, () => {})
  const onLock = vi.fn()
  const view = render(<SourceShelf catalog={catalog} onLock={onLock} />)
  return { get, write, onLock, view }
}

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }))
const location = () => within(screen.getByRole('region', { name: '外部位置' }))
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

test('位置仅可手选，缺失与重新定位各追加一版，旧设备、旧核验日期和原备注按版保留', async () => {
  const { write } = mount()
  write.mockResolvedValueOnce(receipt(2)).mockResolvedValueOnce(receipt(3))
  fireEvent.click(await screen.findByText('粘贴路径核对原件'))
  fill('待核对路径', 'fid')
  await click('核对路径')
  fireEvent.click(await screen.findByRole('radio'))
  await click('确认并打开来源')
  await click('选中位置')
  expect(window.getSelection()?.toString()).toBe(locator)
  expect(location().queryByRole('link')).toBeNull()
  expect(location().getByText(/需在原设备打开/)).toBeTruthy()
  await click('标记缺失')
  expect(write).not.toHaveBeenCalled()
  await click('确认标记缺失')
  await screen.findByText(/已保存并核对第 2 版/)
  expect(location().getByText(/已标记缺失/)).toBeTruthy()
  expect(location().getByText(new RegExp(checkedAt.slice(0, 19)))).toBeTruthy()
  expect(location().queryByRole('button', { name: '标记缺失' })).toBeNull()
  await click('重新定位')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '上一版来源' }).disabled).toBe(true)
  fill('新位置', '../fid')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '核对新位置' }).disabled).toBe(true)
  fill('新位置', moved.locator)
  fill('所在设备', moved.device)
  await click('核对新位置')
  expect(screen.getByLabelText<HTMLTextAreaElement>('新位置').readOnly).toBe(true)
  expect(write).toHaveBeenCalledOnce()
  await click('确认重新定位')
  await screen.findByText(/已保存并核对第 3 版/)
  expect(location().getByText(moved.locator)).toBeTruthy()
  expect(location().getByText(moved.device)).toBeTruthy()
  expect(location().getByText('合成备注')).toBeTruthy()
  expect(location().getByText('上次核对 未登记')).toBeTruthy()
  expect(location().queryByText(/已标记缺失/)).toBeNull()
  await click('上一版来源')
  await screen.findByText(/历史版本仅供查看/)
  expect(location().getByText(/已标记缺失/)).toBeTruthy()
  expect(location().queryByRole('button', { name: '重新定位' })).toBeNull()
  await click('上一版来源')
  await screen.findByText(/历史版本仅供查看/)
  expect(location().getByText(locator)).toBeTruthy()
  expect(location().getByText(device)).toBeTruthy()
  expect(location().queryByText(/已标记缺失/)).toBeNull()
  await click('回到列表版本')
  await screen.findByText(moved.locator)
  await click('关闭对话框')
  expect(screen.getByLabelText<HTMLTextAreaElement>('待核对路径').value).toBe('fid')
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.getByRole('button', { name: /新目录.*版本 3/ })).toBeTruthy()
  expect(write.mock.calls.map(call => call[1].body)).toEqual([
    { baseVersion: 1, change: { kind: 'missing' } },
    { baseVersion: 2, change: { kind: 'location', locator: moved.locator, details: { device: moved.device } } },
  ])
})

test('冲突保留手填值，不改挂到更新版或复用未确认的设备', async () => {
  const { write } = mount()
  write.mockRejectedValueOnce(new SessionRequestError('VERSION_CONFLICT', 409, false, { current: '不应显示' }, 0, false))
  await click(/旧目录.*版本 1/)
  await click('重新定位')
  fill('新位置', moved.locator)
  await click('核对新位置')
  await click('确认重新定位')
  await screen.findByText(/来源版本已变化/)
  expect(screen.getByLabelText<HTMLTextAreaElement>('新位置').value).toBe(moved.locator)
  expect(document.body.textContent).not.toContain('不应显示')
  await click('取消编辑')
  expect(location().getByText(locator)).toBeTruthy()
  expect(write).toHaveBeenCalledOnce()
})

test('断线原键重试，回执后的失败只重读，不允许对话框关闭时丢掉待核对请求', async () => {
  const { get, write } = mount()
  write.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(receipt(2))
  await click(/旧目录.*版本 1/)
  await click('标记缺失')
  await click('确认标记缺失')
  await screen.findByText(/保存结果未确认/)
  await click('关闭对话框')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '结束核对' }).disabled).toBe(true)
  get.mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
  await click('原样重试保存')
  await click('重新读取新版本')
  await screen.findByText(/已保存并核对第 2 版/)
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.calls[0]![1].operationId).toBe(write.mock.calls[1]![1].operationId)
})

test('会话失效时取消编辑并清除来源详情', async () => {
  const { write, onLock } = mount()
  write.mockRejectedValueOnce(new SessionRequestError('SESSION_EXPIRED', 401))
  await click(/旧目录.*版本 1/)
  await click('标记缺失')
  await click('确认标记缺失')
  await screen.findByText(/登录已失效/)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain(locator)
  expect(onLock).toHaveBeenCalledOnce()
})
