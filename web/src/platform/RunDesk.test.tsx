// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleUseCommand } from '../../../contracts/run-samples.ts'
import type { PlanClient } from './plan-client.ts'
import { sampleClient } from './sample-client.ts'
import { runClient, type RunClient } from './run-client.ts'
import { readRun } from './run-workspace.ts'
import { RunDesk } from './RunDesk.tsx'

afterEach(cleanup)
const id = () => crypto.randomUUID()
const stamp = '2026-12-27T00:00:00.000Z'
const pin = { recordId: id(), revisionId: id(), runId: id(), version: 1 }
const record: RecordDetail = { ...pin, kind: 'experiment', createdAt: stamp, modifiedAt: stamp, filing: 'unfiled',
  body: '合成运行', execution: 'ended', relatedIds: [], mergedIds: [], mergedInto: null, sections: {},
  sourceRefs: [], events: [], occurred: { precision: 'unknown', localDate: null } }
const state = { sampleId: id(), eventId: id(), version: 1, label: '冷藏样品', state: '未转移', consumed: false }
const empty = { items: [], next: null }
const error = (code: string) => new Error(code)
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

async function mount(transport: Parameters<typeof runClient>[0]) {
  const lifetime = new AbortController()
  const client = runClient(transport, () => {}, lifetime.signal, error)
  const samples = sampleClient(async () => ({ items: [state], next: null }), () => {}, lifetime.signal, error)
  const plans = { list: async () => ({ items: [record], nextCursor: null, distinctRunCount: 1 }) } as unknown as PlanClient
  const props = { client, samples, plans, offline: false, onLock: vi.fn(), onDirtyChange: vi.fn() }
  const view = render(<RunDesk {...props} active />)
  fireEvent.click(await screen.findByRole('button', { name: /合成运行/ }))
  const picker = await screen.findByLabelText('选择样品')
  fireEvent.change(picker, { target: { value: state.sampleId } })
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true)
  return { ...props, lifetime, show: (active: boolean) => view.rerender(<RunDesk {...props} active={active} />) }
}

test('interrupted save and refused replay keep the same key until the user acknowledges uncertainty', async () => {
  const posts: { body: unknown, key: string }[] = []
  const desk = await mount(async (_, request) => {
    if (request.method === 'GET') return empty
    posts.push({ body: request.body, key: request.operationId })
    if (posts.length > 1) throw error('STALE_PREVIEW')
    return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(error('CANCELLED'))))
  })
  fireEvent.click(button('确认绑定样品'))
  desk.show(false)
  desk.show(true)
  fireEvent.click(button('用原请求重试'))
  await screen.findByText(/保存结果尚不确定/)
  expect(posts).toHaveLength(2)
  expect(posts[1]).toEqual(posts[0])
  expect(button('刷新运行列表').disabled).toBe(true)
  fireEvent.click(screen.getByText('无法核对首次保存'))
  const end = button('停止重试并放弃草稿')
  expect(end.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: /我了解结果仍不确定/ }))
  fireEvent.click(end)
  expect(button('刷新运行列表').disabled).toBe(false)
  expect(screen.getByRole('status').textContent).toMatch(/首次保存结果仍不确定/)
  expect(posts).toHaveLength(2)
  expect(desk.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('a confirmed save with missing readback repeats only reads, and lock removes all private content', async () => {
  let saved: (SampleUseCommand & { eventId: string }) | undefined
  let posts = 0
  let ready = false
  const desk = await mount(async (path, request) => {
    if (request.method === 'POST') {
      posts++
      saved = { ...request.body as SampleUseCommand, eventId: id() }
      return saved
    }
    return ready && saved && path.endsWith('/samples') ? { items: [{ use: saved, state }], next: null } : empty
  })
  fireEvent.click(button('确认绑定样品'))
  const retry = await screen.findByRole('button', { name: '重新核对已保存内容' })
  expect(screen.queryByText('用原请求重试')).toBeNull()
  ready = true
  fireEvent.click(retry)
  await screen.findByText('已核对运行与样品快照。')
  expect(posts).toBe(1)
  expect(desk.onDirtyChange).toHaveBeenLastCalledWith(false)
  act(() => desk.lifetime.abort())
  expect(screen.queryByText(/冷藏样品/)).toBeNull()
  expect(screen.queryByText(/合成运行/)).toBeNull()
})

test('a future or mismatched analysis pin is rejected even when its measurement belongs to this record', async () => {
  const analysisId = id()
  const measurementId = id()
  const summary = { analysisId, sequence: 1, latestVersion: 1, selectedVersion: null }
  const signal = new AbortController().signal
  for (const run of [{ ...pin, version: 2 }, { ...pin, revisionId: id() }, { ...pin, runId: id() }, pin]) {
    const client: RunClient = runClient(async path => {
      if (path.endsWith('/measurements')) return { items: [{ measurementId, record: pin, label: '初测', assets: [],
        readings: [{ label: '温度', status: 'pending' }] }], next: null }
      if (path.endsWith('/analyses')) return { items: [summary], next: null }
      if (path.startsWith('/analyses/')) return { ...summary, next: null, items: [{
        analysisId, action: 'revise', baseSequence: 0, sequence: 1, version: 1, label: '合成分析', body: '对照',
        readings: [], inputs: { runs: [run], measurementIds: [measurementId] },
      }] }
      return empty
    }, () => {}, signal, error)
    if (run === pin) expect((await readRun(client, record, signal)).histories).toHaveLength(1)
    else await expect(readRun(client, record, signal)).rejects.toThrow('STALE_PREVIEW')
  }
})

test('a late response after leaving the run does not restore the previous sample selection', async () => {
  let resolve!: (value: unknown) => void
  const delayed = new Promise<unknown>(done => { resolve = done })
  let lists = 0
  const desk = await mount(async path => path.endsWith('/samples') && ++lists === 2 ? delayed : empty)
  fireEvent.click(button('放弃绑定'))
  fireEvent.click(button(/合成运行/))
  expect(lists).toBe(2)
  desk.show(false)
  desk.show(true)
  await waitFor(() => expect(button(/合成运行/).disabled).toBe(false))
  await act(async () => { resolve(empty); await delayed })
  expect(screen.queryByLabelText('选择样品')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})
