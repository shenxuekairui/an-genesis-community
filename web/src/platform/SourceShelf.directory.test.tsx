// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SourceDetail } from '../../../contracts/sources.ts'
import type { TracePort } from '../../../contracts/trace.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { stageLocation, type PathDrafts } from './SourceShelfDraft.tsx'
import { SourceShelf } from './SourceShelf.tsx'
import { sourceBrowser } from './source-browser.ts'
import { lookupPaths } from './source-shelf-paths.ts'

afterEach(cleanup)

const id = () => crypto.randomUUID()
const capturedAt = '2026-12-24T15:03:02.123456+08:00'
const paths = ['原始数据/乙/sample.txt', '原始数据/甲/sample.txt']

test('逐行本机草稿只落指定设备和位置，回执丢失重试不追加，不在换号后写入', async () => {
  const { userId, spaceId } = exampleSession
  const owner = { instanceId: 'test', userId, spaceId, generation: id() }
  const lifetime = new AbortController()
  let stored: DraftInput | undefined
  const save = vi.fn(async (_owner: unknown, input: DraftInput, blobs: Map<string, Blob>) => {
    expect(blobs.size).toBe(0)
    stored = structuredClone(input)
    throw new Error('LOST_RECEIPT')
  })
  const db = {
    active: async () => owner, save,
    load: async () => stored ? { input: stored, version: 1, state: { state: 'local' } } : null,
  } as unknown as PathDrafts['db']
  const open = vi.fn()
  const drafts = { owner, db, signal: lifetime.signal, account: exampleSession, open }
  const transport = vi.fn(async () => ({ items: [], nextCursor: null }))
  const catalog = sourceBrowser(transport, () => {}, code => new Error(code))
  render(<SourceShelf catalog={catalog} drafts={drafts} onLock={vi.fn()} />)
  fireEvent.click(await screen.findByText('粘贴路径核对原件'))
  fireEvent.change(screen.getByLabelText('待核对路径'), { target: { value: '甲::目录/1/fid\n乙::目录/2/fid\n../x' } })
  fireEvent.click(screen.getByText('核对路径'))
  const buttons = await screen.findAllByRole('button', { name: '暂存为未关联的本机草稿' })
  expect(buttons).toHaveLength(2)
  fireEvent.click(buttons[1]!)
  fireEvent.click(await screen.findByText('核实本机草稿'))
  fireEvent.click(await screen.findByText('打开这份草稿'))
  expect(save).toHaveBeenCalledOnce()
  expect(stored).toEqual({ draftId: expect.any(String), expectedVersion: 0, files: [], text: '',
    external: [{ kind: 'external', locator: '目录/2/fid', device: '乙' }] })
  expect(open).toHaveBeenCalledWith(stored!.draftId)
  expect(transport).toHaveBeenCalledTimes(2)
  lifetime.abort()
  await expect(stageLocation(drafts, stored!.external[0]!, id(), new AbortController().signal)).rejects.toThrow()
  expect(save).toHaveBeenCalledOnce()
})

function fixture(metadata: { relativePath?: string, capturedAt?: string }[]): SourceDetail {
  const files = metadata.map(fields => ({
    name: 'sample.txt', bytes: 30, mediaType: 'text/plain', sha256: 'a'.repeat(64), localFileId: id(), ...fields,
  }))
  return {
    sourceId: id(), version: 2, parentVersion: 1, note: null, createdAt: '2026-12-25T00:00:00.000Z',
    source: { kind: 'managed', files },
    files: files.map(file => ({ localFileId: file.localFileId, fileId: id(), state: 'verified' })),
  }
}

function show(detail: SourceDetail, previous?: SourceDetail) {
  const { parentVersion: _, ...row } = detail
  const read = vi.fn<TracePort['read']>(async () => null)
  const catalog = sourceBrowser(async path => {
    if (path === '/sources?limit=20' || path === '/sources?limit=100') return { items: [row], nextCursor: null }
    if (path === '/sources/' + row.sourceId + '?version=2') return detail
    if (path === '/sources/' + row.sourceId + '?version=1' && previous) return previous
    throw new Error('Unexpected request')
  }, () => {}, code => new Error(code))
  render(<SourceShelf catalog={catalog} onLock={vi.fn()} trace={{ scopeId: id(), port: { read } }} />)
  return read
}

test('按行消歧后固定到原件，查看历史按来源版本重新定位，不沿用文件序号', async () => {
  const detail = fixture(paths.map(relativePath => ({ relativePath })))
  const prior = structuredClone(detail)
  prior.version = 1
  prior.parentVersion = null
  prior.note = '前一版目录'
  if (prior.source.kind === 'managed') prior.source.files.reverse()
  prior.files.reverse()
  const read = show(detail, prior)
  fireEvent.click(await screen.findByText('粘贴路径核对原件'))
  const area = screen.getByLabelText('待核对路径')
  fireEvent.change(area, { target: { value: 'sample.txt\n"原始数据\\甲\\sample.txt"\n错误目录/sample.txt\nC:\\fakepath\\sample.txt' } })
  fireEvent.click(screen.getByText('核对路径'))
  const rows = await screen.findAllByRole('group', { name: /^第 \d+ 行/ })
  expect(rows).toHaveLength(4)
  const first = within(rows[0]!)
  expect(first.getAllByRole('radio')).toHaveLength(2)
  expect(first.getByRole<HTMLButtonElement>('button', { name: '确认并打开来源' }).disabled).toBe(true)
  expect(within(rows[1]!).getAllByRole('radio')).toHaveLength(1)
  expect(rows[2]!.textContent).toContain('没有对应')
  expect(rows[3]!.textContent).toContain('路径不可用')
  fireEvent.click(first.getByText('暂存待核对'))
  expect(first.queryByRole('radio')).toBeNull()
  fireEvent.click(first.getByText('继续核对'))
  fireEvent.click(first.getByRole('radio', { name: /原始数据\/甲/ }))
  fireEvent.click(first.getByText('确认并打开来源'))
  const dialog = within(await screen.findByRole('dialog'))
  expect((await dialog.findByText('已定位文件 2')).closest('li')?.textContent).toContain(detail.files[1]!.fileId)
  fireEvent.click(dialog.getByText('查看来源追溯'))
  await waitFor(() => expect(read.mock.calls.at(-1)?.[0]).toEqual({
    kind: 'file', id: detail.files[1]!.fileId, version: 1,
  }))
  fireEvent.click(dialog.getByText('上一版来源'))
  await dialog.findByText(/前一版目录/)
  expect(dialog.getAllByRole('listitem')[0]!.textContent).toContain(paths[1])
  expect(dialog.queryByText(/已定位文件/)).toBeNull()
  fireEvent.click(dialog.getByText('查看来源追溯'))
  await waitFor(() => expect(read.mock.calls.at(-1)?.[0]).toEqual({
    kind: 'source', id: detail.sourceId, version: 1,
  }))
  fireEvent.click(dialog.getByText('回到列表版本'))
  await waitFor(() => expect(dialog.getAllByRole('listitem')[0]!.textContent).toContain(paths[0]))
  fireEvent.click(dialog.getByRole('button', { name: '关闭对话框' }))
  fireEvent.change(area, { target: { value: 'sample.txt' } })
  expect(screen.queryByRole('radio')).toBeNull()
})

test('路径核对不能以第一页宣称唯一，不向服务提交输入，也不能给平铺同名原件编造目录', async () => {
  const { parentVersion: _, ...flat } = fixture([{}])
  const { parentVersion: __, ...dir } = fixture([{ relativePath: paths[1]! }])
  const requests: string[] = []
  const catalog = sourceBrowser(async path => {
    requests.push(path)
    return requests.length === 1 ? { items: [flat], nextCursor: 'opaque' } : { items: [dir], nextCursor: null }
  }, () => {}, code => new Error(code))
  const result = await lookupPaths('sample.txt\n原始数据/甲/sample.txt\n../sample.txt', catalog,
    new AbortController().signal)
  expect(requests).toEqual(['/sources?limit=100', '/sources?limit=100&after=opaque'])
  expect(result.map(line => line.candidates.map(c => c.fileId))).toEqual([
    [flat.files[0]!.fileId, dir.files[0]!.fileId], [dir.files[0]!.fileId], [],
  ])
  expect(result[2]!.error).toBeTruthy()
})

test('同账号另一个会话新加同名文件后，重复核对从新首页消歧并丢弃上次选择', async () => {
  const { parentVersion: _, ...first } = fixture([{ relativePath: paths[0]! }])
  const { parentVersion: __, ...second } = fixture([{ relativePath: paths[1]! }])
  const items = [first]
  const calls: string[] = []
  const catalog = sourceBrowser(async path => {
    calls.push(path)
    return { items: [...items], nextCursor: null }
  }, () => {}, code => new Error(code))
  render(<SourceShelf catalog={catalog} onLock={vi.fn()} />)
  fireEvent.click(await screen.findByText('粘贴路径核对原件'))
  fireEvent.change(screen.getByLabelText('待核对路径'), { target: { value: 'sample.txt' } })
  fireEvent.click(screen.getByText('核对路径'))
  fireEvent.click(await screen.findByRole('radio'))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认并打开来源' }).disabled).toBe(false)
  items.unshift(second)
  fireEvent.click(screen.getByText('核对路径'))
  await screen.findByText(/有 2 项候选/)
  expect(screen.getAllByRole('radio')).toHaveLength(2)
  expect(screen.queryByRole('radio', { checked: true })).toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认并打开来源' }).disabled).toBe(true)
  expect(calls).toEqual(['/sources?limit=20', '/sources?limit=100', '/sources?limit=100'])
})

test('同名目录原件在库和详情分别对应本版本回执，追溯按所选文件标识读取', async () => {
  const detail = fixture([{ relativePath: paths[0]!, capturedAt }, { relativePath: paths[1]! }])
  const read = show(detail)
  const row = await screen.findByRole('button', { name: /sample\.txt.*2 份原件.*版本 2.*原始数据\/乙/ })
  fireEvent.click(row)
  const dialog = await screen.findByRole('dialog', { name: '来源详情' })
  const originals = await within(dialog).findAllByRole('listitem')
  expect(originals).toHaveLength(2)
  for (const area of [row, dialog]) {
    expect(area.textContent).toContain('来源登记时间')
    expect(area.querySelector('time')?.dateTime).toBe(detail.createdAt)
    expect(area.querySelectorAll('time')).toHaveLength(2)
    expect(area.querySelector('a')).toBeNull()
    for (const [index, path] of paths.entries()) {
      const group = within(area).getByText(path).parentElement!.parentElement!
      const file = detail.files[index]!
      expect(group.querySelector('code')?.textContent).toBe(file.fileId)
      expect(area.textContent).not.toContain(file.localFileId)
      expect(group.querySelector('time')?.dateTime).toBe(index ? undefined : capturedAt)
      if (!index) expect(group.textContent).toContain('采集时间 ' + capturedAt)
      else expect(group.textContent).not.toContain('采集时间')
      expect(originals[index]!.textContent).toContain(path)
      expect(originals[index]!.textContent).toContain('30 字节 · text/plain · 已核验')
    }
  }
  fireEvent.click(within(dialog).getByRole('button', { name: '查看来源追溯' }))
  const targets = within(await within(dialog).findByRole('navigation', { name: '可切换追溯目标' }, { timeout: 3000 }))
  await waitFor(() => expect(read.mock.calls.at(-1)?.[0]).toEqual({ kind: 'source', id: detail.sourceId, version: 2 }))
  for (const [index, path] of paths.entries()) {
    fireEvent.click(targets.getByRole('button', {
      name: name => name.replace(/\s+/g, '') === '文件' + (index + 1) + path,
    }))
    await waitFor(() => expect(read.mock.calls.at(-1)?.[0]).toEqual({
      kind: 'file', id: detail.files[index]!.fileId, version: 1,
    }))
  }
})

test('无路径的旧版同名文件保留原按钮，缺失采集时间时不以登记时间填充', async () => {
  show(fixture([{}, {}]))
  fireEvent.click(await screen.findByRole('button', { name: /^sample\.txt\s*2 份原件 · 版本 2$/ }))
  fireEvent.click(await screen.findByRole('button', { name: '查看来源追溯' }))
  expect(await screen.findByRole('button', { name: '文件 1' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '文件 2' })).toBeTruthy()
  expect(screen.queryByText(/相对路径|采集时间/)).toBeNull()
})

test('平铺文件有显式采集时间时只标注对应原件，保留无路径的追溯目标', async () => {
  const detail = fixture([{}, { capturedAt }])
  show(detail)
  const row = await screen.findByRole('button', { name: /文件 2.*sample\.txt.*采集时间/ })
  expect(row.textContent).toContain(detail.files[1]!.fileId)
  fireEvent.click(row)
  const dialog = within(await screen.findByRole('dialog', { name: '来源详情' }))
  const originals = await dialog.findAllByRole('listitem')
  expect(originals[0]!.textContent).not.toContain('采集时间')
  expect(originals[1]!.textContent).toContain(capturedAt)
  expect(originals[1]!.textContent).toContain(detail.files[1]!.fileId)
  fireEvent.click(dialog.getByRole('button', { name: '查看来源追溯' }))
  expect(await dialog.findByRole('button', { name: '文件 2' })).toBeTruthy()
  expect(screen.queryByText(/相对路径/)).toBeNull()
})

test('多图按该版本的清单排序，同名跨日采集时间跟随原件，未登记的图片不借用其他日期', async () => {
  const times = ['2026-12-24T00:02:03.456789+08:00', '2026-12-23T23:59:57+08:00']
  const detail = fixture([{ capturedAt: times[0]! }, { capturedAt: times[1]! }, {}])
  if (detail.source.kind !== 'managed') throw new Error('fixture')
  for (const file of detail.source.files) Object.assign(file, { name: 'station.png', mediaType: 'image/png' })
  const prior = structuredClone(detail)
  prior.version = 1
  prior.parentVersion = null
  if (prior.source.kind === 'managed') prior.source.files.reverse()
  prior.files.reverse()
  const read = show(detail, prior)
  const row = await screen.findByRole('button', { name: /station\.png.*3 份原件/ })
  expect(Array.from(row.querySelectorAll('time'), item => item.dateTime)).toEqual([detail.createdAt, ...times])
  fireEvent.click(screen.getByText('粘贴路径核对原件'))
  fireEvent.change(screen.getByLabelText('待核对路径'), { target: { value: 'station.png' } })
  fireEvent.click(screen.getByText('核对路径'))
  const choices = await screen.findAllByRole('radio')
  expect(choices).toHaveLength(3)
  expect(choices[1]!.closest('label')?.querySelector('time')?.dateTime).toBe(times[1])
  fireEvent.click(choices[1]!)
  fireEvent.click(screen.getByText('确认并打开来源'))
  const dialog = within(await screen.findByRole('dialog'))
  async function check(indices: number[]) {
    const items = await dialog.findAllByRole('listitem')
    expect(items).toHaveLength(3)
    for (const [position, index] of indices.entries()) {
      const item = items[position]!
      expect(item.textContent).toContain('原件顺序 ' + (position + 1) + ' / 3')
      expect(item.textContent).toContain(detail.files[index]!.fileId)
      expect(item.querySelector('time')?.dateTime).toBe(times[index])
      if (index === 2) expect(item.textContent).toContain('采集时间未登记')
    }
  }
  await check([0, 1, 2])
  fireEvent.click(dialog.getByText('查看来源追溯'))
  const targets = await dialog.findByRole('navigation', { name: '可切换追溯目标' })
  expect(targets.textContent).toContain(times[1])
  await waitFor(() => expect(read.mock.calls.at(-1)?.[0]).toEqual({
    kind: 'file', id: detail.files[1]!.fileId, version: 1,
  }))
  fireEvent.click(dialog.getByText('上一版来源'))
  await check([2, 1, 0])
})

test('来源读取权限按请求处理，拒绝续页不展示部分匹配，拒绝详情不开放追溯', async () => {
  const { parentVersion: _, ...row } = fixture([{}])
  const denial = { status: 403, message: '不应显示的错误详情' }
  const replies = [denial, { items: [row], nextCursor: null }, { items: [row], nextCursor: 'next' }, denial,
    denial, { status: 404, code: 'NOT_FOUND' }]
  const catalog = sourceBrowser(async () => {
    const answer = replies.shift()!
    if ('status' in answer) throw answer
    return answer
  }, () => {}, code => new Error(code))
  const read = vi.fn()
  const onLock = vi.fn()
  render(<SourceShelf catalog={catalog} onLock={onLock} trace={{ scopeId: id(), port: { read } }} />)
  expect((await screen.findByRole('alert')).textContent).toContain('无权读取来源列表')
  fireEvent.click(screen.getByText('刷新首页'))
  fireEvent.click(await screen.findByText('粘贴路径核对原件'))
  const area = screen.getByLabelText<HTMLTextAreaElement>('待核对路径')
  fireEvent.change(area, { target: { value: 'sample.txt' } })
  fireEvent.click(screen.getByText('核对路径'))
  await screen.findByText(/无权读取来源列表，未采用部分结果/)
  expect(area.value).toBe('sample.txt')
  expect(screen.queryByRole('radio')).toBeNull()
  for (const expected of ['当前账号无权读取该版本', '该版本不存在或无权访问']) {
    fireEvent.click(screen.getByRole('button', { name: /sample\.txt/ }))
    const dialog = within(await screen.findByRole('dialog'))
    expect((await dialog.findByRole('alert')).textContent).toContain(expected)
    expect(dialog.queryByText('查看来源追溯')).toBeNull()
    expect(document.body.textContent).not.toContain(denial.message)
    fireEvent.click(dialog.getByRole('button', { name: '关闭对话框' }))
  }
  expect(onLock).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

test('拒绝读取单张原图及另一份附件时不展示或下载内容，也不推断原件存在', async () => {
  const detail = fixture([{}, {}])
  if (detail.source.kind !== 'managed') throw new Error('fixture')
  Object.assign(detail.source.files[0]!, { name: 'station.png', mediaType: 'image/png' })
  const { parentVersion: _, ...row } = detail
  const catalog = sourceBrowser(async path => path.includes('?limit=') ? { items: [row], nextCursor: null }
    : detail, () => {}, code => new Error(code))
  const load = vi.fn().mockRejectedValueOnce({ status: 403, message: '不应显示的错误详情' })
    .mockRejectedValueOnce({ status: 404, code: 'INVALID_RESPONSE' })
  const onLock = vi.fn()
  render(<SourceShelf catalog={catalog} load={load} onLock={onLock} />)
  fireEvent.click(await screen.findByRole('button', { name: /station\.png/ }))
  const dialog = within(await screen.findByRole('dialog'))
  fireEvent.click(await dialog.findByText('查看原图'))
  await dialog.findByText(/无权读取这份原件/)
  fireEvent.click(dialog.getByText('下载附件 2'))
  await dialog.findByText(/原件不存在或无权访问/)
  expect(dialog.queryByRole('img')).toBeNull()
  expect(dialog.queryByRole('link')).toBeNull()
  expect(dialog.queryByText('下载附件 1')).toBeNull()
  expect(document.body.textContent).not.toContain('不应显示的错误详情')
  expect(onLock).not.toHaveBeenCalled()
  expect(load.mock.calls.map(args => args[0])).toEqual(detail.files.map(file => file.fileId))
})

test('来源库拒绝绝对路径或回执错位，不把错误条目呈现为可打开文件', async () => {
  const absolute = fixture([{ relativePath: 'C:/synthetic/sample.txt' }])
  const misaligned = fixture(paths.map(relativePath => ({ relativePath })))
  misaligned.files.reverse()
  for (const invalid of [absolute, misaligned]) {
    show(invalid)
    expect((await screen.findByRole('alert')).textContent).toContain('无法读取这一页')
    expect(screen.queryByText(/sample\.txt/)).toBeNull()
    cleanup()
  }
})
