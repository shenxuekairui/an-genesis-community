// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { createGeneralExperimentStarterTemplate } from '../../../modules/templates/catalog.ts'
import { SessionRequestError } from './request-error.ts'
import { starterClient } from './starter-client.ts'
import { StarterManager } from './StarterManager.tsx'

afterEach(cleanup)
const path = '/record-templates'
const change = { key: 'actual_reaction_temp', title: '合成新版', label: '控制温度', unit: 'K' }
function fixture() {
  const content = createGeneralExperimentStarterTemplate()
  const pins = content.modules.flatMap(m => m.fields).map(f => ({
    key: f.key, fieldId: crypto.randomUUID(), fieldVersionId: crypto.randomUUID(), version: 1,
  }))
  const initial = { templateId: crypto.randomUUID(), content, pins, version: 1, removed: false }
  if (!isTemplateVersion(initial)) throw new Error('invalid fixture')
  const head: TemplateVersion = structuredClone(initial)
  const original: FieldVersion = { ...pins[3]!, definition: head.content.modules[1]!.fields[0]!.definition }
  const { fieldId, fieldVersionId, version, definition } = original
  const field = { fieldId, fieldVersionId, version, definition }
  const next: TemplateVersion = structuredClone(initial)
  next.version++
  next.content.title = change.title
  const newer = { fieldId, fieldVersionId: crypto.randomUUID(), version: 2,
    definition: { ...definition, label: change.label, input: { kind: 'quantity' as const, unit: change.unit } } }
  next.content.modules[1]!.fields[0]!.definition = newer.definition
  next.pins[3] = { key: change.key, fieldId, fieldVersionId: newer.fieldVersionId, version: 2 }
  return { head, next, field, newer }
}

type Transport = Parameters<typeof starterClient>[0]
function bind(transport: Transport) {
  const controller = new AbortController()
  const client = starterClient(transport, () => {}, controller.signal, code => new Error(code))
  return { client, controller, signal: controller.signal, generation: 1 }
}

test('commits the exact revised pin and replays each lost receipt independently', async () => {
  const { head, field, next, newer } = fixture()
  const writes: { url: string, operationId: string, body: unknown }[] = []
  const { client } = bind(async (url, request) => {
    if (request.method === 'GET') return url.startsWith(path) ? head : field
    writes.push({ url, operationId: request.operationId, body: structuredClone(request.body) })
    if (writes.length % 2) throw new Error('NETWORK_INTERRUPTED')
    return url === path ? next : newer
  })
  const original = await client.read(head.templateId)
  await expect(client.prepareRevision(structuredClone(original), change)).rejects.toThrow('INVALID_INPUT')
  await expect(client.prepareRevision(original, { title: ' ' })).rejects.toThrow('INVALID_INPUT')
  const review = await client.prepareRevision(original, change)
  expect(writes).toEqual([])
  await expect(review.save()).rejects.toThrow('NETWORK_INTERRUPTED')
  await expect(review.save()).rejects.toThrow('NETWORK_INTERRUPTED')
  expect(review.fieldWritten).toBe(true)
  expect(await review.save()).toEqual(next)
  expect(writes).toHaveLength(4)
  expect(writes[0]).toEqual(writes[1])
  expect(writes[2]).toEqual(writes[3])
  expect(writes[0]!.operationId).not.toBe(writes[2]!.operationId)
  expect(writes[0]!.body).toEqual({ fieldId: field.fieldId, baseVersion: 1, definition: newer.definition })
  expect(writes[2]!.body).toEqual({ action: 'revise', templateId: head.templateId, baseVersion: 1,
    content: next.content, pins: next.pins })
  expect(original.content.title).toBe('通用实验记录')
  expect(original.pins[3]!.version).toBe(1)
})

test('rejects a substituted field receipt and stops before saving the template on session expiry', async () => {
  const { head, field, newer } = fixture()
  let writes = 0
  const { client, controller } = bind(async (url, request) => {
    if (request.method === 'GET') return url.startsWith(path) ? head : field
    if (++writes === 1) return { ...newer, fieldId: crypto.randomUUID() }
    controller.abort()
    return newer
  })
  const review = await client.prepareRevision(await client.read(head.templateId), change)
  await expect(review.save()).rejects.toThrow('INVALID_RESPONSE')
  await expect(review.save()).rejects.toMatchObject({ name: 'AbortError' })
  expect(writes).toBe(2)
})

async function click(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }))
}

test('opening an editor or restoring all changes leaves the host free to sync other drafts', async () => {
  const { head } = fixture()
  const props = bind(async url => url === path
    ? { items: [{ templateId: head.templateId, title: head.content.title, version: 1, removed: false }], next: null }
    : head)
  const dirty = vi.fn()
  const view = render(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('查看已安装模板「通用实验记录」')
  await click('修订模板')
  view.rerender(<StarterManager {...props} onDirtyChange={dirty} active={false} />)
  expect(dirty).not.toHaveBeenCalledWith(true)
  view.rerender(<StarterManager {...props} onDirtyChange={dirty} />)
  fireEvent.change(screen.getByLabelText('模板名称'), { target: { value: '仅本次修改' } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  fireEvent.change(screen.getByLabelText('显示单位'), { target: { value: 'K' } })
  fireEvent.change(screen.getByLabelText('模板名称'), { target: { value: head.content.title } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  await click('还原字段修改')
  expect(dirty).toHaveBeenLastCalledWith(false)
  view.rerender(<StarterManager {...props} onDirtyChange={dirty} active={false} />)
  expect(dirty).toHaveBeenLastCalledWith(false)
})

test('a pending removal keeps the host protected until its original request is confirmed', async () => {
  const { head } = fixture()
  let interrupt!: () => void
  let writes = 0
  const props = bind(async (url, request) => {
    if (request.method === 'POST') {
      if (++writes === 1) return new Promise((_, reject) => { interrupt = () => reject(new Error('NETWORK_INTERRUPTED')) })
      return { ...head, removed: true, version: 2 }
    }
    if (url === path) return { items: writes ? [] : [
      { templateId: head.templateId, title: head.content.title, version: 1, removed: false },
    ], next: null }
    return head
  })
  const dirty = vi.fn()
  render(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('查看已安装模板「通用实验记录」')
  await click('移除模板')
  expect(dirty).toHaveBeenLastCalledWith(false)
  await click('确认移除')
  expect(dirty).toHaveBeenLastCalledWith(true)
  await act(async () => interrupt())
  expect(dirty).toHaveBeenLastCalledWith(true)
  await click('重试移除')
  await screen.findByText(/已移除「通用实验记录」/)
  expect(dirty).toHaveBeenLastCalledWith(false)
})

const forbidden = () => new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false)

test('a forbidden installation retry cannot release the unknown first installation or allocate another key', async () => {
  const { head } = fixture()
  const keys: string[] = []
  const props = bind(async (url, request) => {
    if (request.method === 'POST') {
      keys.push(request.operationId)
      if (keys.length === 1) throw new Error('NETWORK_INTERRUPTED')
      if (keys.length === 2) throw forbidden()
      return head
    }
    if (url === path) return { items: keys.length ? [
      { templateId: head.templateId, title: head.content.title, version: 1, removed: false },
    ] : [], next: null }
    return head
  })
  const dirty = vi.fn()
  render(<StarterManager {...props} onDirtyChange={dirty} />)
  const install = '查看内置模板「通用实验记录」'
  await click(install)
  await click('安装副本')
  await click('重试安装')
  await waitFor(() => expect(keys).toHaveLength(2))
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(screen.getByRole('button', { name: install }).hasAttribute('disabled')).toBe(true)
  await click('重试安装')
  await screen.findByText(/已安装「通用实验记录」/)
  expect(keys).toEqual([keys[0], keys[0], keys[0]])
  expect(dirty).toHaveBeenLastCalledWith(false)
})

test('a forbidden revision retry keeps the same operation and frozen review until the receipt is verified', async () => {
  const { head } = fixture()
  const saved = { ...head, version: 2, content: { ...head.content, title: change.title } }
  const writes: { operationId: string, body: unknown }[] = []
  const props = bind(async (url, request) => {
    if (request.method === 'POST') {
      writes.push({ operationId: request.operationId, body: structuredClone(request.body) })
      if (writes.length === 1) throw new Error('NETWORK_INTERRUPTED')
      if (writes.length === 2) throw forbidden()
      return saved
    }
    const current = writes.length ? saved : head
    if (url === path) return { items: [{ templateId: head.templateId, title: current.content.title,
      version: current.version, removed: false }], next: null }
    return current
  })
  const dirty = vi.fn()
  render(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('查看已安装模板「通用实验记录」')
  await click('修订模板')
  fireEvent.change(screen.getByLabelText('模板名称'), { target: { value: change.title } })
  await click('核对修改')
  await click('确认保存新版')
  await click('重试保存')
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull()
  expect(screen.getByLabelText('模板名称').matches(':disabled')).toBe(true)
  expect(dirty).toHaveBeenLastCalledWith(true)
  await click('重试保存')
  await screen.findByText('已保存「合成新版」第 2 版。')
  expect(writes).toEqual([writes[0], writes[0], writes[0]])
  expect(dirty).toHaveBeenLastCalledWith(false)
})

test('confirming the field replay allows a first template conflict to be reviewed', async () => {
  const { head, field, newer } = fixture()
  const keys: string[] = []
  const props = bind(async (url, request) => {
    if (request.method === 'GET') {
      if (url === path) return { items: [{ templateId: head.templateId, title: head.content.title,
        version: 1, removed: false }], next: null }
      return url.startsWith(path) ? head : field
    }
    keys.push(request.operationId)
    if (url === path) throw new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false)
    if (keys.length === 1) throw new Error('NETWORK_INTERRUPTED')
    if (keys.length === 2) throw forbidden()
    return newer
  })
  const dirty = vi.fn()
  render(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('查看已安装模板「通用实验记录」')
  await click('修订模板')
  fireEvent.change(screen.getByLabelText('字段显示名称'), { target: { value: change.label } })
  fireEvent.change(screen.getByLabelText('显示单位'), { target: { value: change.unit } })
  await click('核对修改')
  await click('确认保存新版')
  await click('重试保存')
  await click('重试保存')
  await screen.findByText(/字段版本已保存，模板尚未更新。版本已变化/)
  expect(keys).toHaveLength(4)
  expect(keys.slice(0, 3)).toEqual([keys[0], keys[0], keys[0]])
  expect(keys[3]).not.toBe(keys[0])
  expect(screen.getByRole('button', { name: '对照最新版本' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull()
  expect(dirty).toHaveBeenLastCalledWith(true)
})

test('stale edits survive comparison, explicit rebase, offline state and a lost revision reply', async () => {
  const { head, next } = fixture()
  let current = head
  const keys: string[] = []
  const props = bind(async (url, request) => {
    if (request.method === 'POST') {
      keys.push(request.operationId)
      current = { ...next, version: 3, content: { ...next.content, title: '保留甲修改' } }
      if (keys.length === 1) throw new Error('NETWORK_INTERRUPTED')
      return current
    }
    if (url === path) return { items: [{ templateId: head.templateId, title: current.content.title,
      version: current.version, removed: false }], next: null }
    return current
  })
  const dirty = vi.fn()
  const view = render(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('查看已安装模板「通用实验记录」')
  await click('修订模板')
  fireEvent.change(screen.getByLabelText('模板名称'), { target: { value: '保留甲修改' } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  current = next
  await click('核对修改')
  await screen.findByText(/版本已变化/)
  expect(keys).toHaveLength(0)
  await click('对照最新版本')
  await click('在新版上继续编辑')
  expect(screen.getByLabelText<HTMLInputElement>('模板名称').value).toBe('保留甲修改')
  expect(screen.getByLabelText<HTMLInputElement>('显示单位').value).toBe('K')
  await click('核对修改')
  await click('确认保存新版')
  await screen.findByText(/尚未收到完整回执/)
  view.rerender(<StarterManager {...props} onDirtyChange={dirty} offline />)
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(screen.getByRole('button', { name: '重试保存' }).hasAttribute('disabled')).toBe(true)
  expect(screen.queryByRole('button', { name: '放弃修改' })).toBeNull()
  view.rerender(<StarterManager {...props} onDirtyChange={dirty} />)
  await click('重试保存')
  await screen.findByText('已保存「保留甲修改」第 3 版。')
  expect(keys).toHaveLength(2)
  expect(keys[0]).toBe(keys[1])
  await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(false))
})

test('removed copies are opt-in and earlier snapshots are read-only and cleared on logout', async () => {
  const { head } = fixture()
  const removed = { ...head, removed: true, version: 2 }
  const props = bind(async url => {
    if (url === path) return { items: [], next: null }
    if (url === path + '?includeRemoved=true') return { items: [{ templateId: head.templateId,
      title: head.content.title, version: 2, removed: true }], next: null }
    if (url === path + '/' + head.templateId + '?version=1') return head
    return removed
  })
  render(<StarterManager {...props} />)
  await screen.findByText(/还没有可用/)
  await click('显示已移除模板')
  await click('查看已移除模板「通用实验记录」')
  await click('上一版')
  await screen.findByRole('dialog', { name: '历史版本' })
  expect(screen.queryByRole('button', { name: '移除模板' })).toBeNull()
  expect(screen.queryByRole('button', { name: '修订模板' })).toBeNull()
  act(() => props.controller.abort())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('通用实验记录')).toBeNull()
})
