// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { createSessionClient } from './session-client.ts'
import { ModelDesk } from './ModelDesk.tsx'

afterEach(cleanup)

const modelId = 'synthetic.test'
const [a, b] = [crypto.randomUUID(), crypto.randomUUID()] as const
const source = (sourceId: string, version = 1) => ({
  sourceId, version, source: { kind: 'text', text: sourceId === a ? '保留的原文' : '移除的原文' },
  files: [], note: null, createdAt: '2026-12-27T00:00:00.000Z',
})
const page = (items: ReturnType<typeof source>[], nextCursor: string | null = null) =>
  Response.json({ items, nextCursor })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const refresh = () => button('刷新来源')
const note = () => screen.getByLabelText<HTMLTextAreaElement>('本次上下文')
const picker = () => screen.getByLabelText<HTMLSelectElement>('已保存的来源')
const prepare = '预览发送内容'
const confirm = '确认发送给模型'
const choose = (id: string, version = 1) => {
  fireEvent.change(picker(), { target: { value: id + '/' + version } })
  fireEvent.click(button('添加全文'))
}

async function setup(pages: Response[], delayPreview?: Promise<void>) {
  const scopes: PreviewRequest[] = []
  const signals: AbortSignal[] = []
  const reads: string[] = []
  const writes: { key: string | null, body: string }[] = []
  const jobId = crypto.randomUUID()
  const client = createSessionClient(async (url, init) => {
    const path = String(url)
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (path === '/api/v1/preferences') return Response.json({
      home: 'workbench', pins: [], aiEnabled: true, textModelId: modelId, visionModelId: null, version: 1,
    })
    if (path === '/api/v1/models') return Response.json({ items: [
      { modelId, service: '本地合成', name: '文字', text: true, vision: false },
    ] })
    if (path.startsWith('/api/v1/sources?')) {
      reads.push(path)
      return pages.shift()!
    }
    if (path === '/api/v1/ai/previews') {
      const scope: PreviewRequest = JSON.parse(String(init?.body))
      scopes.push(scope)
      signals.push(init!.signal!)
      if (scopes.length === 1 && delayPreview) await delayPreview
      const items = scope.sourceRefs.map(ref => source(ref.sourceId).source)
      return Response.json({ modelId, previewId: crypto.randomUUID(), scopeDigest: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 290000).toISOString(), renderedInputs: { context: scope.context, items } })
    }
    if (path === '/api/v1/ai/jobs') {
      writes.push({ key: new Headers(init?.headers).get('Idempotency-Key'), body: String(init?.body) })
      if (writes.length === 1) return new Response(null, { status: 503 })
      return Response.json({ jobId, modelId, status: 'succeeded', failure: null, elapsedMs: 1 }, { status: 202 })
    }
    if (path === '/api/v1/ai/jobs/' + jobId + '/review') {
      return Response.json({ transcript: '首笔转写', suggestions: [] })
    }
    throw new Error('Unexpected request')
  })
  const user = await client.current()
  const props = { models: client.bindModels(user), preferences: client.bindPreferences(user),
    catalog: client.bindSourceBrowser(user), signal: new AbortController().signal }
  const panel = (active: boolean) => <ModelDesk {...props} active={active} offline={false} />
  const { rerender } = render(panel(true))
  await screen.findByLabelText('已保存的来源')
  return { scopes, signals, reads, writes, jobId, show: (active: boolean) => rerender(panel(active)) }
}

test('G21-04 空列表切离后刷新可选择新增来源，已移除的选区不会被恢复', async () => {
  const { show, writes } = await setup([page([]), page([source(a)]), page([source(a)])])
  expect(picker().disabled).toBe(true)
  show(false)
  show(true)
  fireEvent.click(refresh())
  await waitFor(() => expect(picker().disabled).toBe(false))
  choose(a)
  fireEvent.click(button('清空选区'))
  fireEvent.click(refresh())
  await screen.findByText(/已刷新来源/)
  expect(button(prepare).disabled).toBe(true)
  expect(writes).toHaveLength(0)
})

test('G21-02/07 刷新中止迟到预览，跨页只保留原版选区，升版即使同文也必须重选', async () => {
  let finish!: () => void
  const delay = new Promise<void>(resolve => { finish = resolve })
  const { scopes, signals, reads, writes } = await setup([
    page([source(b)], 'first'), page([source(a)]), page([source(b, 2)], 'second'), page([source(a)]),
  ], delay)
  choose(b)
  fireEvent.click(button('加载更多来源'))
  await waitFor(() => expect(picker().options).toHaveLength(3))
  choose(a)
  fireEvent.change(note(), { target: { value: '已脱敏' } })
  fireEvent.click(button(prepare))
  await waitFor(() => expect(signals).toHaveLength(1))
  fireEvent.click(refresh())
  expect(signals[0]!.aborted).toBe(true)
  await screen.findByText(/已移除 1 个选区/)
  await act(async () => finish())
  expect(screen.queryByText(confirm)).toBeNull()
  expect(note().value).toBe('已脱敏')
  expect(reads.map(path => path.split('&after=')[1])).toEqual([undefined, 'first', undefined, 'second'])
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: confirm })
  expect(scopes[1]!.sourceRefs).toMatchObject([{ sourceId: a, version: 1 }])
  choose(b, 2)
  expect(screen.queryByText(confirm)).toBeNull()
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: confirm })
  expect(scopes[2]!.sourceRefs).toMatchObject([{ sourceId: a, version: 1 }, { sourceId: b, version: 2 }])
  expect(writes).toHaveLength(0)
})

test('G21-07 原确认未决禁刷新，核实后刷新失败保留任务和选区，原预览失效', async () => {
  const { reads, writes, jobId } = await setup([page([source(a)]), new Response(null, { status: 503 })])
  choose(a)
  fireEvent.click(button(prepare))
  fireEvent.click(await screen.findByRole('button', { name: confirm }))
  expect(refresh().disabled).toBe(true)
  const retry = await screen.findByRole('button', { name: '重试原确认' })
  expect(refresh().disabled).toBe(true)
  fireEvent.click(refresh())
  expect(reads).toHaveLength(1)
  fireEvent.click(retry)
  await screen.findByText('首笔转写')
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: confirm })
  fireEvent.click(refresh())
  await screen.findByText(/未能刷新/)
  expect(screen.queryByText(confirm)).toBeNull()
  expect(button(prepare).disabled).toBe(false)
  expect(screen.getByText('任务编号 ' + jobId)).toBeTruthy()
  expect(screen.getByText('首笔转写')).toBeTruthy()
  expect(writes).toHaveLength(2)
  expect(writes[0]!.key).toBeTruthy()
  expect(writes[1]).toEqual(writes[0])
})
