// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { createSessionClient } from './session-client.ts'
import { ModelDesk } from './ModelDesk.tsx'

afterEach(cleanup)

const modelId = 'synthetic.test'
const sources = ['保留的原文', '移除的原文'].map(text => ({
  sourceId: crypto.randomUUID(), version: 1, source: { kind: 'text', text },
  files: [], note: null, createdAt: '2026-12-27T00:00:00.000Z',
}))
const pins = sources.map(({ sourceId, version, source }) => ({
  sourceId, version, locator: { kind: 'text', start: 0, end: Array.from(source.text).length },
}))
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const confirm = '确认发送给模型'
const prepare = '预览发送内容'
const readAgain = '重新读取建议'
const job = (jobId: string, status: 'queued' | 'succeeded', code = 202) =>
  Response.json({ jobId, modelId, status, failure: null, elapsedMs: 1 }, { status: code })
const result = (transcript: string) => Response.json({ transcript, suggestions: [] })
const rejected = () => new Response(null, { status: 503 })
const endpoint = (id: string) => '/api/v1/ai/jobs/' + id + '/review'

function delayed() {
  let resolve!: (reply: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function choose(index: number) {
  const value = sources[index]!.sourceId + '/1'
  fireEvent.change(screen.getByLabelText('已保存的来源'), { target: { value } })
  fireEvent.click(button('添加全文'))
}

async function submit() {
  fireEvent.click(button(prepare))
  fireEvent.click(await screen.findByRole('button', { name: confirm }))
}

type Reply = Promise<Response> | Response
async function desk(jobs: Reply[], results: Reply[], queuedId?: string) {
  const scopes: PreviewRequest[] = []
  const posts: string[] = []
  const reads: { path: string, signal: AbortSignal }[] = []
  const unexpected: string[] = []
  const client = createSessionClient(async (url, init) => {
    const path = String(url)
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (path === '/api/v1/preferences') return Response.json({
      home: 'workbench', pins: [], aiEnabled: true, textModelId: modelId, visionModelId: null, version: 1,
    })
    if (path === '/api/v1/models') return Response.json({ items: [
      { modelId, service: '本地合成', name: '文字', text: true, vision: false },
    ] })
    if (path === '/api/v1/sources?limit=30') return Response.json({ items: sources, nextCursor: null })
    if (path === '/api/v1/ai/previews' && init?.method === 'POST') {
      const scope: PreviewRequest = JSON.parse(String(init.body))
      scopes.push(scope)
      const items = scope.sourceRefs.map(ref => sources.find(row => row.sourceId === ref.sourceId)!.source)
      return Response.json({
        modelId, previewId: crypto.randomUUID(), scopeDigest: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 290000).toISOString(), renderedInputs: { context: scope.context, items },
      })
    }
    if (init?.method === 'POST' && !path.endsWith('/review')) {
      posts.push(path)
      if (path === '/api/v1/ai/jobs' && jobs.length) return jobs.shift()!
    }
    if (init?.method === 'POST' && path.endsWith('/review')) {
      reads.push({ path, signal: init.signal! })
      if (results.length) return results.shift()!
    }
    if (queuedId && path === '/api/v1/jobs/' + queuedId && init?.method === 'GET') return job(queuedId, 'queued', 200)
    unexpected.push(path)
    throw new Error('Unexpected request')
  })
  const user = await client.current()
  const props = {
    models: client.bindModels(user), preferences: client.bindPreferences(user),
    catalog: client.bindSourceBrowser(user), signal: new AbortController().signal,
  }
  // Match web-main: the same session and desk remain mounted across area changes.
  const panel = (active: boolean) => <div hidden={!active} inert={!active}>
    <ModelDesk {...props} active={active} offline={false} />
  </div>
  const { rerender } = render(panel(true))
  await screen.findByLabelText('已保存的来源')
  choose(0)
  return { scopes, posts, reads, unexpected, show: (active: boolean) => rerender(panel(active)) }
}

test('G21-04 移除第二来源后切离再恢复只预览首项，清空再返回不能预览', async () => {
  const { show, scopes, posts, unexpected } = await desk([], [])
  choose(1)
  fireEvent.change(screen.getByLabelText('本次上下文'), { target: { value: '已脱敏' } })
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: confirm })
  expect(scopes[0]?.sourceRefs).toEqual(pins)
  fireEvent.click(button('移除第 2 项'))
  expect(screen.queryByText(confirm)).toBeNull()
  show(false)
  show(true)
  expect(screen.queryByText(confirm)).toBeNull()
  expect(screen.queryByRole('button', { name: '移除第 2 项' })).toBeNull()
  expect(screen.getByLabelText<HTMLTextAreaElement>('本次上下文').value).toBe('已脱敏')
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: confirm })
  const preview = within(screen.getByRole('region', { name: '发送预览' }))
  expect(preview.getByText('保留的原文')).toBeTruthy()
  expect(preview.queryByText('移除的原文')).toBeNull()
  expect(scopes[1]).toEqual({ modelId, sourceRefs: [pins[0]], targetVersions: [], context: '已脱敏' })
  fireEvent.click(button('清空选区'))
  show(false)
  show(true)
  expect(button(prepare).disabled).toBe(true)
  expect(screen.queryByText(confirm)).toBeNull()
  expect(scopes).toHaveLength(2)
  expect(posts).toEqual([])
  expect(unexpected).toEqual([])
})

test('G21-06 第二笔已排队时首笔建议迟到失败，保留两个编号，手动核对仅重读首笔', async () => {
  const first = crypto.randomUUID(), second = crypto.randomUUID()
  const pending = delayed()
  const { show, reads, posts, unexpected } = await desk(
    [job(first, 'succeeded'), job(second, 'queued')], [pending.promise, result('首笔建议')], second,
  )
  await submit()
  await waitFor(() => expect(reads).toHaveLength(1))
  await submit()
  await screen.findByText('任务编号 ' + second)
  await act(async () => pending.resolve(rejected()))
  await screen.findByRole('button', { name: readAgain })
  show(false)
  show(true)
  expect(screen.getByText('任务编号 ' + first)).toBeTruthy()
  expect(screen.getByText('任务编号 ' + second)).toBeTruthy()
  expect(screen.getByText('整理完成')).toBeTruthy()
  expect(screen.getByText('正在整理')).toBeTruthy()
  expect(reads).toHaveLength(1)
  fireEvent.click(button(readAgain))
  await screen.findByText('首笔建议')
  const cards = screen.getAllByRole('article')
  expect(cards).toHaveLength(2)
  const original = cards.find(card => within(card).queryByText('任务编号 ' + first))!
  expect(within(original).getByText('首笔建议')).toBeTruthy()
  expect(reads.map(r => r.path)).toEqual([endpoint(first), endpoint(first)])
  expect(posts).toEqual(['/api/v1/ai/jobs', '/api/v1/ai/jobs'])
  expect(unexpected).toEqual([])
})

test.each(['登记回执前', '读取建议中'])('G21-10 %s切离，恢复后建议拒收，保留完成编号且不重复提交', async timing => {
  const id = crypto.randomUUID(), confirmed = delayed(), original = delayed()
  const started = timing === '读取建议中'
  const { show, reads, posts, unexpected } = await desk([confirmed.promise], [
    ...(started ? [original.promise] : []), rejected(), result('手动核对成功'),
  ])
  await submit()
  if (!started) show(false)
  await act(async () => confirmed.resolve(job(id, 'succeeded')))
  if (started) {
    await waitFor(() => expect(reads).toHaveLength(1))
    show(false)
    expect(reads[0]!.signal.aborted).toBe(true)
  }
  expect(screen.getByText('建议待读取。')).toBeTruthy()
  expect(screen.getByText('任务编号 ' + id)).toBeTruthy()
  show(true)
  await screen.findByRole('button', { name: readAgain })
  if (started) await act(async () => original.resolve(result('已失效的旧响应')))
  expect(screen.queryByText('已失效的旧响应')).toBeNull()
  expect(screen.getByText('整理完成')).toBeTruthy()
  expect(screen.getByText('任务编号 ' + id)).toBeTruthy()
  expect(screen.queryByText('重试原确认')).toBeNull()
  expect(posts).toEqual(['/api/v1/ai/jobs'])
  fireEvent.click(button(readAgain))
  await screen.findByText('手动核对成功')
  expect(screen.getAllByText('任务编号 ' + id)).toHaveLength(1)
  expect(reads.map(r => r.path)).toEqual(Array(started ? 3 : 2).fill(endpoint(id)))
  expect(posts).toEqual(['/api/v1/ai/jobs'])
  expect(unexpected).toEqual([])
})
