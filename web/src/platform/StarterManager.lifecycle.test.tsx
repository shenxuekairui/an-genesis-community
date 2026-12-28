// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { createBlankStarterTemplate } from '../../../modules/templates/catalog.ts'
import type { starterClient } from './starter-client.ts'
import { StarterManager } from './StarterManager.tsx'

afterEach(cleanup)

type Client = ReturnType<typeof starterClient>
type Visibility = { active?: boolean, offline?: boolean }
const builtIn = '查看内置模板「空白记录模板」'
const installed = '查看已安装模板「空白记录模板」'

function mount(initial: Visibility = {}) {
  const content = createBlankStarterTemplate()
  const copy = { templateId: crypto.randomUUID(), version: 1, removed: false, content, pins: [] }
  if (!isTemplateVersion(copy)) throw new Error('Invalid synthetic template')
  const page = {
    items: [{ templateId: copy.templateId, version: 1, title: content.title, removed: false }], next: null,
  }
  const client = {
    list: vi.fn<Client['list']>().mockResolvedValue(page),
    read: vi.fn<Client['read']>().mockResolvedValue(copy),
    install: vi.fn<Client['install']>().mockResolvedValue(copy),
    prepareRevision: vi.fn<Client['prepareRevision']>(),
    remove: vi.fn<Client['remove']>().mockResolvedValue({ ...copy, version: 2, removed: true }),
  }
  // Page switches and network changes leave the account binding intact.
  const props = { client, generation: crypto.randomUUID(), signal: new AbortController().signal }
  const view = render(<StarterManager {...props} {...initial} />)
  return {
    client, copy,
    update(next: Visibility) { view.rerender(<StarterManager {...props} {...next} />) },
  }
}

async function enabled(name: string) {
  return waitFor(() => {
    const button = screen.getByRole('button', { name })
    expect(button.hasAttribute('disabled')).toBe(false)
    return button
  })
}

async function preview(action: 'install' | 'remove') {
  fireEvent.click(await enabled(action === 'install' ? builtIn : installed))
  if (action === 'remove') fireEvent.click(await enabled('移除模板'))
  return enabled(action === 'install' ? '安装副本' : '确认移除')
}

test('an offline first mount waits for a visible online page before listing templates', async () => {
  const { client, update } = mount({ offline: true })
  expect(client.list).not.toHaveBeenCalled()
  update({ active: false, offline: true })
  update({ active: false, offline: false })
  expect(client.list).not.toHaveBeenCalled()
  update({ active: true, offline: false })
  await enabled(installed)
  expect(client.list).toHaveBeenCalledTimes(1)
})

test.each(['hidden', 'visible again'])('a stale preview resolving while %s cannot open a modal', async phase => {
  const { client, copy, update } = mount()
  let finish!: (value: TemplateVersion) => void
  // Deliberately ignore the signal to exercise the panel's own late-result guard.
  client.read.mockImplementationOnce(() => new Promise<TemplateVersion>(resolve => { finish = resolve }))
  fireEvent.click(await enabled(installed))
  expect(client.read).toHaveBeenCalledTimes(1)
  const signal = client.read.mock.calls[0]![2]
  expect(signal?.aborted).toBe(false)
  update({ active: false })
  expect(signal?.aborted).toBe(true)
  if (phase === 'visible again') update({ active: true })
  await act(async () => finish(copy))
  // A native modal can occupy the top layer even when an ancestor is hidden.
  expect(document.querySelector('dialog[open]')).toBeNull()
  if (phase === 'hidden') update({ active: true })
  const fresh = await enabled(installed)
  expect(document.querySelector('dialog[open]')).toBeNull()
  fireEvent.click(fresh)
  await enabled('移除模板')
  expect(client.read).toHaveBeenCalledTimes(2)
})

test.each(['install', 'remove'] as const)('going offline with an open %s preview blocks submission', async action => {
  const { client, update } = mount()
  const submit = await preview(action)
  expect(screen.getByRole('dialog')).toBeTruthy()
  update({ offline: true })
  expect(document.querySelector('dialog[open]')).toBeNull()
  fireEvent.click(submit)
  expect(client.install).not.toHaveBeenCalled()
  expect(client.remove).not.toHaveBeenCalled()
  update({ offline: false })
  expect(document.querySelector('dialog[open]')).toBeNull()
  expect(client.install).not.toHaveBeenCalled()
  expect(client.remove).not.toHaveBeenCalled()
})

test.each(['install', 'remove'] as const)('a lost %s receipt keeps the original key across navigation and reconnect', async action => {
  const { client, copy, update } = mount()
  const write = action === 'install' ? client.install : client.remove
  const label = action === 'install' ? '重试安装' : '重试移除'
  write.mockRejectedValueOnce({ code: 'NETWORK_INTERRUPTED', retryable: true })
  fireEvent.click(await preview(action))
  await enabled(label)
  expect(write).toHaveBeenCalledTimes(1)
  const [target, operationId] = write.mock.calls[0]!
  expect(target).toBe(action === 'install' ? copy.content.key : copy)
  expect(operationId).toMatch(/^[a-f0-9-]{36}$/)

  update({ active: false })
  update({ active: false, offline: true })
  update({ active: true, offline: true })
  const blocked = screen.getByRole('button', { name: label })
  expect(blocked.hasAttribute('disabled')).toBe(true)
  fireEvent.click(blocked)
  expect(write).toHaveBeenCalledTimes(1)
  update({ active: true, offline: false })
  const retry = await enabled(label)
  expect(write).toHaveBeenCalledTimes(1)
  if (action === 'remove') client.list.mockResolvedValue({ items: [], next: null })
  fireEvent.click(retry)
  await enabled('刷新列表')
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.calls[1]![0]).toBe(target)
  expect(write.mock.calls[1]![1]).toBe(operationId)
  expect(screen.queryByRole('button', { name: label })).toBeNull()
})

test('an installation acknowledged offline refreshes the list on reconnect without resubmitting', async () => {
  const { client, copy, update } = mount()
  let confirm!: (value: TemplateVersion) => void
  client.install.mockImplementationOnce(() => new Promise<TemplateVersion>(resolve => { confirm = resolve }))
  fireEvent.click(await preview('install'))
  expect(client.install).toHaveBeenCalledTimes(1)
  update({ offline: true })
  await act(async () => confirm(copy))
  expect(client.read).not.toHaveBeenCalled()
  expect(client.list).toHaveBeenCalledTimes(1)
  update({ offline: false })
  await enabled(installed)
  expect(client.list).toHaveBeenCalledTimes(2)
  expect(client.install).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: '重试安装' })).toBeNull()
})
