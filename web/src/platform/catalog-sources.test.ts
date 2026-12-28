import { expect, test, vi } from 'vitest'
import type { SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import { exampleSources } from '../../../contracts/examples.ts'
import { catalogSources } from './catalog-sources.ts'

const id = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const text = exampleSources.find(s => s.kind === 'text')!
const row = (n: number) => ({
  createdAt: '2026-12-21T03:04:05.000Z', note: null, version: n,
  files: [], sourceId: id(n), source: text,
})
const details = (n: number) => ({ ...row(n), parentVersion: n === 1 ? null : n - 1 })

test('catalog walks authorized pages in ID order without fetching any files', async () => {
  const load = vi.fn()
  const sources: SourceCatalogPort = {
    async list({ after }) {
      return after ? { items: [row(2)], nextCursor: null } : { items: [row(1)], nextCursor: 'more' }
    },
    read: vi.fn(),
  }
  const port = catalogSources(sources, load, new AbortController().signal, () => {})
  expect(await port.listSources!()).toEqual([details(1), details(2)])
  expect(sources.read).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
})

test('catalog refuses cross-page repeats and incorrect pins', async () => {
  const load = vi.fn()
  const sources: SourceCatalogPort = {
    async list() { return { items: [row(1)], nextCursor: 'more' } },
    async read() { return details(2) },
  }
  const port = catalogSources(sources, load, new AbortController().signal, () => {})
  await expect(port.listSources!()).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.readSourceVersion!(id(1), 1)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.prepareOrganizePreview!(id(2), 1, 3, new AbortController().signal)).rejects.toThrow('INVALID_RESPONSE')
  expect(load).not.toHaveBeenCalled()
})

test('logout discards late evidence, never attempts to fetch a different page or version', async () => {
  const lifetime = new AbortController()
  const load = vi.fn()
  const sources: SourceCatalogPort = {
    list: vi.fn(),
    async read() { lifetime.abort(new Error('STALE_SESSION')); return details(1) },
  }
  const port = catalogSources(sources, load, lifetime.signal, () => {})
  await expect(port.prepareOrganizePreview!(id(1), 1, 1, new AbortController().signal)).rejects.toThrow('STALE_SESSION')
  expect(() => port.getPagePreviewAssets!(id(1), 1)).toThrow('STALE_SESSION')
  expect(load).not.toHaveBeenCalled()
})
