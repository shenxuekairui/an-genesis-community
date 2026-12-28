// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { createGeneralExperimentStarterTemplate } from '../../../modules/templates/catalog.ts'
import { SessionRequestError } from './session-client.ts'
import { starterClient } from './starter-client.ts'
import { StarterManager } from './StarterManager.tsx'

afterEach(cleanup)

const route = '/record-templates'
type Transport = Parameters<typeof starterClient>[0]

function version(): TemplateVersion {
  const content = createGeneralExperimentStarterTemplate()
  const pins = content.modules.flatMap(section => section.fields).map(field => ({
    key: field.key, version: 1, fieldId: crypto.randomUUID(), fieldVersionId: crypto.randomUUID(),
  }))
  const result = { templateId: crypto.randomUUID(), content, pins, version: 1, removed: false }
  if (!isTemplateVersion(result)) throw new Error('Invalid synthetic starter')
  return result
}

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function page(template?: TemplateVersion) {
  if (!template) return { items: [], next: null }
  const { templateId, version, removed, content } = template
  return { items: [{ templateId, version, removed, title: content.title }], next: null }
}

function bind(reply: Transport) {
  const lifetime = new AbortController()
  const transport = vi.fn<Transport>(reply)
  const client = starterClient(transport, () => {}, lifetime.signal, code => new SessionRequestError(code))
  const props = { client, generation: crypto.randomUUID(), signal: lifetime.signal, onLock: vi.fn() }
  const writes = () => transport.mock.calls.flatMap(([path, request, status]) =>
    request.method === 'POST' ? [{ path, ...request, status }] : [])
  const reads = () => transport.mock.calls.flatMap(([path, request]) => request.method === 'GET' ? [path] : [])
  return { props, lifetime, transport, reads, writes }
}

const builtIn = '查看内置模板「通用实验记录」'
const installed = '查看已安装模板「通用实验记录」'
const button = (name: string) => screen.findByRole('button', { name })
async function click(name: string) {
  fireEvent.click(await button(name))
}

test('preview is read-only and a lost installation reply retries once with the same key', async () => {
  const item = version()
  const lost = pending<TemplateVersion>()
  let attempts = 0
  const host = bind(async (path, request) => {
    if (request.method === 'POST') return ++attempts === 1 ? lost.promise : item
    if (path === route + '/' + item.templateId) return structuredClone(item)
    return page(attempts > 1 ? item : undefined)
  })
  render(<StarterManager {...host.props} />)
  await click(builtIn)
  expect((await screen.findByRole('dialog')).textContent).toContain(item.content.title)
  await click('关闭对话框')
  expect(screen.queryByRole('dialog')).toBeNull()
  await click(builtIn)
  const install = await button('安装副本')
  expect(host.reads()).toEqual([route])
  expect(host.writes()).toEqual([])
  act(() => {
    fireEvent.click(install)
    fireEvent.click(install)
  })
  await waitFor(() => expect(host.writes()).toHaveLength(1))
  await act(async () => lost.reject(new SessionRequestError('NETWORK_INTERRUPTED', 0, true)))
  const retry = await button('重试安装')
  expect(host.writes()).toHaveLength(1)
  expect(screen.queryByRole('button', { name: installed })).toBeNull()
  fireEvent.click(retry)
  await button(installed)
  const writes = host.writes()
  expect(writes).toHaveLength(2)
  for (const write of writes) {
    expect(write.path).toBe(route + '/starters')
    expect(write.status).toBe(201)
    expect(write.body).toEqual({ key: item.content.key })
    expect(write.operationId).toBe(writes[0]!.operationId)
  }
  expect(host.reads()).toEqual([route, route + '/' + item.templateId, route])
})

test('an installation receipt for a retired copy cannot reopen its historical version for removal', async () => {
  const item = version()
  const host = bind(async (path, request) => {
    if (request.method === 'POST') return item
    if (path === route + '/' + item.templateId) return { ...item, version: 2, removed: true }
    return page()
  })
  render(<StarterManager {...host.props} />)
  await click(builtIn)
  await click('安装副本')
  await screen.findByText(/该副本已移除/)
  expect(host.reads()).toContain(route + '/' + item.templateId)
  expect(host.writes()).toHaveLength(1)
  expect(screen.queryByRole('button', { name: installed })).toBeNull()
  expect(screen.queryByRole('button', { name: '移除模板' })).toBeNull()
})

test('removal needs explicit confirmation and retries the pinned version without deleting history', async () => {
  const item = version()
  let attempts = 0
  const host = bind(async (path, request) => {
    if (request.method === 'POST') {
      if (++attempts === 1) throw new SessionRequestError('NETWORK_INTERRUPTED', 0, true)
      return { ...item, version: item.version + 1, removed: true }
    }
    if (path === route + '/' + item.templateId) return item
    return page(attempts > 1 ? undefined : item)
  })
  render(<StarterManager {...host.props} />)
  await click(installed)
  await click('移除模板')
  expect(screen.getByRole('dialog').textContent).toContain('历史记录')
  await click('取消')
  await button('移除模板')
  expect(host.reads()).toEqual([route, route + '/' + item.templateId])
  expect(host.writes()).toEqual([])
  await click('移除模板')
  await click('确认移除')
  const retry = await button('重试移除')
  expect(host.writes()).toHaveLength(1)
  fireEvent.click(retry)
  await waitFor(() => {
    expect(host.reads()).toEqual([route, route + '/' + item.templateId, route])
    expect(screen.queryByRole('button', { name: installed })).toBeNull()
  })
  const writes = host.writes()
  expect(writes).toHaveLength(2)
  for (const write of writes) {
    expect(write.path).toBe(route)
    expect(write.status).toBe(201)
    expect(write.operationId).toBe(writes[0]!.operationId)
    expect(write.body).toEqual({ action: 'remove', templateId: item.templateId, baseVersion: item.version })
  }
})

test('the same catalog choice in another account starts a separate installation', async () => {
  const lost: Transport = async (_, request) => {
    if (request.method === 'POST') throw new SessionRequestError('NETWORK_INTERRUPTED', 0, true)
    return page()
  }
  const first = bind(lost)
  const second = bind(lost)
  const view = render(<StarterManager {...first.props} />)
  await click(builtIn)
  await click('安装副本')
  await button('重试安装')
  view.rerender(<StarterManager {...second.props} />)
  await waitFor(() => expect(second.reads()).toEqual([route]))
  expect(screen.queryByRole('button', { name: '重试安装' })).toBeNull()
  expect(second.writes()).toEqual([])
  await click(builtIn)
  await click('安装副本')
  await button('重试安装')
  expect(first.writes()).toHaveLength(1)
  expect(second.writes()).toHaveLength(1)
  expect(second.writes()[0]!.body).toEqual(first.writes()[0]!.body)
  expect(second.writes()[0]!.operationId).not.toBe(first.writes()[0]!.operationId)
})

test.each(['switch', 'sign-out'])('a late template read is discarded after %s', async change => {
  const item = version()
  item.content.title = '合成甲账号专用结构'
  const late = pending<TemplateVersion>()
  const old = bind(async path => path === route ? page(item) : late.promise)
  const view = render(<StarterManager {...old.props} />)
  await click('查看已安装模板「合成甲账号专用结构」')
  const request = old.transport.mock.calls.find(([path]) => path === route + '/' + item.templateId)
  expect(request?.[1].signal.aborted).toBe(false)

  if (change === 'switch') {
    const next = bind(async () => page())
    view.rerender(<StarterManager {...next.props} />)
    await waitFor(() => expect(next.reads()).toEqual([route]))
  } else {
    act(() => old.lifetime.abort())
  }
  expect(request?.[1].signal.aborted).toBe(true)
  await act(async () => late.resolve(item))
  expect(document.body.textContent).not.toContain(item.content.title)
  expect(screen.queryByRole('button', { name: '移除模板' })).toBeNull()
  expect(old.writes()).toEqual([])
})
