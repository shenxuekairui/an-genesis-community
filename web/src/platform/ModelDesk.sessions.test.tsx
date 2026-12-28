// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { ModelDesk } from './ModelDesk.tsx'
import { createSessionClient } from './session-client.ts'

afterEach(cleanup)

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const note = () => screen.getByLabelText<HTMLTextAreaElement>('本次上下文')
const setNote = (value: string) => fireEvent.change(note(), { target: { value } })
const send = '确认发送给模型'
const prepare = '预览发送内容'
const modelId = 'synthetic.test'
const text = '合成同文'
const preferences = (version: number) => Response.json({
  home: 'workbench', pins: [], aiEnabled: true, textModelId: modelId, visionModelId: null, version,
})
const session = (account: typeof exampleSession) =>
  Response.json(account, { headers: { 'X-CSRF-Token': 'synthetic' } })
const sources = (sourceId: string) => Response.json({ items: [
  { sourceId, version: 1, source: { kind: 'text', text }, files: [], note: null, createdAt: '2026-12-27T00:00:00.000Z' },
], nextCursor: null })
function preview(context: string, content = text) {
  return Response.json({
    modelId, previewId: crypto.randomUUID(), scopeDigest: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 290000).toISOString(),
    renderedInputs: { context, items: [{ kind: 'text', text: content }] },
  })
}
function delayed() {
  let resolve!: (result: Response) => void
  const response = new Promise<Response>(done => { resolve = done })
  return { response, resolve }
}

type Reply = Response | Promise<Response>
async function host(queues: { settings: Reply[], catalog: Reply[], previews: Reply[], jobs?: Reply[], results?: Reply[] }) {
  const scopes: PreviewRequest[] = []
  const signals: AbortSignal[] = []
  const submissions: string[] = []
  const suggestions: string[] = []
  const login = delayed()
  const unexpected: string[] = []
  function next(items: Reply[] | undefined, path: string) {
    const result = items?.shift()
    if (!result) { unexpected.push(path); throw new Error('unexpected request') }
    return result
  }
  // Only the HTTP transport is synthetic. A delayed reply intentionally
  // ignores abort to exercise the actual session and component guards.
  const client = createSessionClient(async (url, request) => {
    const path = String(url)
    if (path === '/api/v1/session') return session(exampleSession)
    if (path === '/api/v1/sessions') return login.response
    if (path === '/api/v1/models') return Response.json({ items: [
      { modelId, service: '合成', name: '本地文字', text: true, vision: false },
    ] })
    if (path === '/api/v1/preferences') return next(queues.settings, path)
    if (path === '/api/v1/sources?limit=30') return next(queues.catalog, path)
    if (path === '/api/v1/ai/previews') {
      scopes.push(JSON.parse(String(request?.body)))
      signals.push(request!.signal!)
      return next(queues.previews, path)
    }
    if (path === '/api/v1/ai/jobs') {
      submissions.push(String(request?.body))
      return next(queues.jobs, path)
    }
    if (path.endsWith('/review')) {
      suggestions.push(path)
      return next(queues.results, path)
    }
    return next(undefined, path)
  })
  function bind(account: typeof exampleSession) {
    const controller = new AbortController()
    const generation = crypto.randomUUID()
    const props = {
      models: client.bindModels(account), preferences: client.bindPreferences(account),
      catalog: client.bindSourceBrowser(account), signal: controller.signal,
    }
    // The shell keys Workspace by owner.generation, retaining the same
    // mounted desk and ports on temporary navigation or connectivity loss.
    const panel = (active = true) => <ModelDesk key={generation} {...props} active={active} offline={false} />
    return { panel, controller }
  }
  let bound = bind(await client.current())
  const { rerender } = render(bound.panel())
  async function switchToBeta() {
    bound.controller.abort()
    rerender(<></>)
    const pending = client.login('synthetic', 'synthetic')
    expect(screen.queryByLabelText('本次上下文')).toBeNull()
    login.resolve(session({ ...exampleSession, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }))
    bound = bind(await pending)
    rerender(bound.panel())
  }
  return { scopes, signals, submissions, suggestions, unexpected, switchToBeta,
    show: (active: boolean) => rerender(bound.panel(active)) }
}

async function choose(sourceId: string) {
  fireEvent.change(await screen.findByLabelText('已保存的来源'), { target: { value: sourceId + '/1' } })
  fireEvent.click(button('添加全文'))
}

test.each(['偏好', '来源', '预览', '提交'] as const)(
  'G21-01 换号后甲的迟到%s不进入乙的首帧，乙可用低版偏好重新选择同文',
  async channel => {
    const alpha = crypto.randomUUID(), beta = crypto.randomUUID()
    const delayedAlpha = delayed(), betaSettings = delayed()
    const alphaJob = crypto.randomUUID()
    const aSettings = channel === '偏好' ? delayedAlpha.response : preferences(8)
    const aCatalog = channel === '来源' ? delayedAlpha.response : sources(alpha)
    const aPreview = channel === '预览' ? delayedAlpha.response : preview('甲的上下文')
    const transport = await host({
      settings: [aSettings, betaSettings.response],
      catalog: [...(channel === '偏好' ? [] : [aCatalog]), sources(beta)],
      previews: [...(channel === '预览' || channel === '提交' ? [aPreview] : []), preview('')],
      jobs: [delayedAlpha.response],
    })
    if (channel === '偏好') await waitFor(() => expect(screen.getByText('正在核对设置…')).toBeTruthy())
    else if (channel === '来源') await screen.findByText('正在读取来源…')
    else {
      await choose(alpha)
      setNote('甲的上下文')
      fireEvent.click(button(prepare))
      if (channel === '提交') fireEvent.click(await screen.findByRole('button', { name: send }))
      expect(transport.scopes[0]?.sourceRefs[0]?.sourceId).toBe(alpha)
    }
    await transport.switchToBeta()
    expect(screen.queryByLabelText('启用 AI 整理')).toBeNull()
    expect(screen.queryByLabelText('已保存的来源')).toBeNull()
    expect(screen.queryByText('甲的上下文')).toBeNull()
    await act(async () => betaSettings.resolve(preferences(1)))
    await choose(beta)
    expect(note().value).toBe('')
    await act(async () => delayedAlpha.resolve(channel === '偏好' ? preferences(8) :
      channel === '来源' ? sources(alpha) : channel === '预览' ? preview('甲的上下文') :
        Response.json({ jobId: alphaJob, modelId, status: 'succeeded', failure: null, elapsedMs: 20 }, { status: 202 })))
    expect(screen.queryByText(send)).toBeNull()
    expect(screen.queryByText('任务编号 ' + alphaJob)).toBeNull()
    expect(note().value).toBe('')
    const selector = screen.getByLabelText<HTMLSelectElement>('已保存的来源')
    expect(Array.from(selector.options, option => option.value)).toEqual(['', beta + '/1'])
    fireEvent.click(button(prepare))
    await screen.findByRole('button', { name: send })
    expect(transport.scopes.at(-1)).toMatchObject({ context: '', sourceRefs: [{ sourceId: beta, version: 1 }] })
    expect(transport.suggestions).toEqual([])
    expect(transport.submissions).toHaveLength(channel === '提交' ? 1 : 0)
    expect(transport.unexpected).toEqual([])
  },
)

test.each(['', '乙的脱敏内容'])('G21-02 正文改为“%s”时中止在途预览，错文不沿用，恢复后保留本机删改', async next => {
  const id = crypto.randomUUID(), late = delayed()
  const transport = await host({
    settings: [preferences(1)], catalog: [sources(id)],
    previews: [late.response, preview(next, '错绑甲文'), preview(next)],
  })
  await choose(id)
  setNote('原始说明')
  fireEvent.click(button(prepare))
  expect(transport.signals[0]?.aborted).toBe(false)
  setNote(next)
  expect(transport.signals[0]?.aborted).toBe(true)
  await act(async () => late.resolve(preview('原始说明')))
  expect(screen.queryByText(send)).toBeNull()
  fireEvent.click(button(prepare))
  await screen.findByText(/预览和已选材料不一致/)
  expect(screen.queryByText('错绑甲文')).toBeNull()
  expect(screen.queryByText(send)).toBeNull()
  transport.show(false)
  transport.show(true)
  expect(note().value).toBe(next)
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: send })
  expect(transport.scopes.map(s => s.context)).toEqual(['原始说明', next, next])
  expect(transport.submissions).toEqual([])
  expect(transport.unexpected).toEqual([])
})

test('G21-07 重用同一宿主和材料，移除后重选、停用后恢复均不能复用原预览', async () => {
  const id = crypto.randomUUID()
  const transport = await host({
    settings: [preferences(1)], catalog: [sources(id)], previews: [preview(''), preview(''), preview('')],
  })
  await choose(id)
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: send })
  fireEvent.click(button('移除第 1 项'))
  expect(button(prepare).disabled).toBe(true)
  fireEvent.click(button('添加全文'))
  expect(screen.queryByText(send)).toBeNull()
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: send })
  fireEvent.click(screen.getByLabelText('启用 AI 整理'))
  expect(screen.queryByText(send)).toBeNull()
  fireEvent.click(screen.getByLabelText('启用 AI 整理'))
  expect(screen.queryByText(send)).toBeNull()
  fireEvent.click(button(prepare))
  await screen.findByRole('button', { name: send })
  expect(transport.scopes).toHaveLength(3)
  expect(transport.scopes).toEqual(Array(3).fill(transport.scopes[0]))
  expect(transport.submissions).toEqual([])
  expect(transport.unexpected).toEqual([])
})

test('G21-01 材料改变后首笔任务与建议仍只读关联首笔编号，不能触发第二次提交', async () => {
  const id = crypto.randomUUID(), jobId = crypto.randomUUID(), pending = delayed()
  const transport = await host({
    settings: [preferences(1)], catalog: [sources(id)], previews: [preview('')], results: [pending.response],
    jobs: [Response.json({ jobId, modelId, status: 'succeeded', failure: null, elapsedMs: 20 }, { status: 202 })],
  })
  await choose(id)
  fireEvent.click(button(prepare))
  fireEvent.click(await screen.findByRole('button', { name: send }))
  await waitFor(() => expect(transport.suggestions).toEqual(['/api/v1/ai/jobs/' + jobId + '/review']))
  fireEvent.click(button('清空选区'))
  setNote('下一次整理')
  await act(async () => pending.resolve(Response.json({ transcript: '首笔原文', suggestions: [] })))
  const receipt = within(screen.getByRole('region', { name: '本次登录的整理任务' }))
  expect(receipt.getByText('任务编号 ' + jobId)).toBeTruthy()
  expect(receipt.getByText('首笔原文')).toBeTruthy()
  expect(note().value).toBe('下一次整理')
  expect(button(prepare).disabled).toBe(true)
  expect(transport.submissions).toHaveLength(1)
  expect(transport.unexpected).toEqual([])
})
