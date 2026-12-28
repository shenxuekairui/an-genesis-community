// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { Preferences } from '../../../contracts/identity.ts'
import { createSessionClient } from './session-client.ts'
import { ModelDesk } from './ModelDesk.tsx'

afterEach(cleanup)

const modelId = 'synthetic.test'
const text = '合成观察'
const sourceId = crypto.randomUUID()
const initial: Preferences = {
  home: 'workbench', pins: [], aiEnabled: true, textModelId: modelId, visionModelId: null, version: 1,
}
const closed = { ...initial, aiEnabled: false, version: 2 }
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const enabled = () => screen.getByLabelText<HTMLInputElement>('启用 AI 整理')
const lost = () => new TypeError('interrupted')
const job = (jobId: string) => Response.json({
  jobId, modelId, status: 'succeeded', failure: null, elapsedMs: 20,
}, { status: 202 })
const suggestions = (transcript: string) => Response.json({ transcript, suggestions: [] })
const conflict = (baseVersion: number, version: number) => Response.json({ error: {
  code: 'VERSION_CONFLICT', retryable: false,
  details: { targetId: exampleSession.spaceId, baseVersion, currentVersion: version, current: { ...initial, version } },
} }, { status: 409 })

function deferred() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

type Reply = Response | Promise<Response> | Error
async function desk({ preferences = [], jobs = [], results = [] }: {
  preferences?: Reply[], jobs?: Reply[], results?: Reply[]
} = {}) {
  const writes: { key: string | null, body: string }[] = []
  const submissions: typeof writes = []
  const reads: string[] = []
  const first = [Response.json(initial), ...preferences]
  function next(queue: Reply[]) {
    const response = queue.shift()
    if (!response || response instanceof Error) throw response ?? new Error('unexpected request')
    return response
  }
  const client = createSessionClient(async (path, init) => {
    const request = { key: new Headers(init?.headers).get('Idempotency-Key'), body: String(init?.body) }
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (path === '/api/v1/preferences') {
      if (init?.method === 'PATCH') writes.push(request)
      return next(first)
    }
    if (path === '/api/v1/models') return Response.json({ items: [
      { modelId, service: '本地合成', name: '文字', text: true, vision: false },
    ] })
    if (path === '/api/v1/sources?limit=30') return Response.json({ items: [
      { sourceId, version: 1, source: { kind: 'text', text }, files: [], note: null, createdAt: '2026-12-27T00:00:00.000Z' },
    ], nextCursor: null })
    if (path === '/api/v1/ai/previews') return Response.json({
      previewId: crypto.randomUUID(), scopeDigest: 'b'.repeat(64), modelId,
      expiresAt: new Date(Date.now() + 290000).toISOString(),
      renderedInputs: { items: [{ kind: 'text', text }], context: '' },
    })
    if (path === '/api/v1/ai/jobs') {
      submissions.push(request)
      return next(jobs)
    }
    if (String(path).endsWith('/review')) {
      reads.push(String(path))
      return next(results)
    }
    throw new Error('unexpected request')
  })
  const user = await client.current()
  const props = {
    models: client.bindModels(user), preferences: client.bindPreferences(user),
    catalog: client.bindSourceBrowser(user), signal: new AbortController().signal,
  }
  const panel = (active: boolean, offline: boolean) => <ModelDesk {...props} active={active} offline={offline} />
  const { rerender } = render(panel(true, false))
  const source = await screen.findByLabelText('已保存的来源')
  fireEvent.change(source, { target: { value: sourceId + '/1' } })
  fireEvent.click(button('添加全文'))
  return { writes, submissions, reads, show: (active: boolean, offline = false) => rerender(panel(active, offline)) }
}

function disable() {
  fireEvent.click(enabled())
  fireEvent.click(button('保存模型设置'))
}

async function submit() {
  fireEvent.click(button('预览发送内容'))
  fireEvent.click(await screen.findByRole('button', { name: '确认发送给模型' }))
}

test('G21-04/08 关闭设置写入未决，同版回读和离线切换保留关闭意图及原操作编号', async () => {
  const { writes, show } = await desk({ preferences: [lost(), Response.json(initial), Response.json(closed)] })
  disable()
  fireEvent.click(await screen.findByRole('button', { name: '重新读取设置' }))
  await waitFor(() => expect(screen.queryByText('正在核对设置…')).toBeNull())
  expect(enabled().checked).toBe(false)
  expect(screen.queryByText('放弃修改')).toBeNull()
  expect(screen.queryByText('预览发送内容')).toBeNull()
  show(true, true)
  expect(button('保存模型设置').matches(':disabled')).toBe(true)
  show(true)
  fireEvent.click(button('保存模型设置'))
  await screen.findByText('AI 整理已关闭。')
  expect(writes).toHaveLength(2)
  expect(writes[0]!.key).toBeTruthy()
  expect(writes[1]).toEqual(writes[0])
})

test('G21-05/09 新版异值需本人核对，第二次冲突后不接受迟到版本，匹配新版可解决', async () => {
  const { writes } = await desk({ preferences: [
    lost(), Response.json({ ...initial, version: 3 }), conflict(3, 5),
    lost(), Response.json({ ...closed, version: 4 }), Response.json({ ...closed, version: 6 }),
  ] })
  disable()
  fireEvent.click(await screen.findByRole('button', { name: '重新读取设置' }))
  fireEvent.click(await screen.findByRole('button', { name: '保留我的选择，重新核对' }))
  fireEvent.click(button('保存模型设置'))
  await screen.findByText(/第 5 版/)
  fireEvent.click(button('保留我的选择，重新核对'))
  fireEvent.click(button('保存模型设置'))
  fireEvent.click(await screen.findByRole('button', { name: '重新读取设置' }))
  await screen.findByRole('button', { name: '重新读取设置' })
  expect(enabled().checked).toBe(false)
  expect(screen.queryByText('预览发送内容')).toBeNull()
  fireEvent.click(button('重新读取设置'))
  await screen.findByText('AI 整理已关闭。')
  expect(writes.map(w => JSON.parse(w.body).baseVersion)).toEqual([1, 3, 5])
  expect(new Set(writes.map(w => w.key)).size).toBe(3)
})

test('G21-06/10 任务确认未回时换页、离线，保留同一次确认且不自动重发', async () => {
  const first = deferred()
  const id = crypto.randomUUID()
  const { submissions, show } = await desk({ jobs: [first.promise, job(id)], results: [suggestions('已取回')] })
  await submit()
  show(false)
  show(true)
  expect(screen.queryByText('预览发送内容')).toBeNull()
  expect(button('正在确认任务…').disabled).toBe(true)
  show(true, true)
  await act(async () => first.resolve(new Response(null, { status: 503 })))
  show(true)
  expect(screen.queryByText('预览发送内容')).toBeNull()
  expect(submissions).toHaveLength(1)
  // The preview has expired while offline, but this is the same operation.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300000)
  try { fireEvent.click(button('重试原确认')) } finally { clock.mockRestore() }
  await screen.findByText('已取回')
  expect(submissions).toHaveLength(2)
  expect(submissions[0]!.key).toBeTruthy()
  expect(submissions[1]).toEqual(submissions[0])
  expect(screen.getByText('任务编号 ' + id)).toBeTruthy()
})

test('G21-06/10 首笔完成后建议未决，第二笔提交中仍保留首笔编号与迟到失败，只重读建议', async () => {
  const a = crypto.randomUUID(), b = crypto.randomUUID()
  const pending = deferred(), late = deferred()
  const { submissions, reads } = await desk({
    jobs: [job(a), pending.promise], results: [late.promise, suggestions('第一笔转写'), suggestions('第二笔转写')],
  })
  await submit()
  await waitFor(() => expect(reads).toHaveLength(1))
  expect(screen.getByText('整理完成')).toBeTruthy()
  expect(screen.getByText('正在读取建议…')).toBeTruthy()
  await submit()
  await act(async () => late.resolve(new Response(null, { status: 503 })))
  expect(screen.getByText('任务编号 ' + a)).toBeTruthy()
  fireEvent.click(button('重新读取建议'))
  await screen.findByText('第一笔转写')
  await act(async () => pending.resolve(job(b)))
  await screen.findByText('第二笔转写')
  expect(screen.getByText('第一笔转写')).toBeTruthy()
  expect(submissions).toHaveLength(2)
  expect(reads).toEqual([a, a, b].map(id => '/api/v1/ai/jobs/' + id + '/review'))
})
