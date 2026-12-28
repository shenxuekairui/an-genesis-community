import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceCatalogPort, SourceKey, SourceListQuery } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { createCatalogService } from './index.ts'

function createScopeFileSpace() {
  const records: RecordDetail[] = []
  const folders: Folder[] = []
  const sources = new Map<string, SourceDetail[]>()
  let clockMs = Date.parse('2026-12-22T09:00:00.000Z')

  function nextIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addManagedSource(names: readonly string[], opts?: { readonly note?: string | null, readonly title?: string }) {
    const sourceId = randomUUID()
    const localIds = names.map(() => randomUUID())
    const fileIds = names.map(() => randomUUID())
    const detail: SourceDetail = {
      sourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: opts?.note ?? null,
      files: names.map((_, i) => ({
        localFileId: localIds[i]!,
        fileId: fileIds[i]!,
        state: 'verified',
      })),
      source: {
        kind: 'managed',
        ...(opts?.title ? { title: opts.title } : {}),
        files: names.map((name, i) => ({
          localFileId: localIds[i]!,
          name,
          mediaType: 'image/png',
          bytes: 1024 + i * 64,
          sha256: String((i % 9) + 1).repeat(64),
        })),
      },
    }
    sources.set(sourceId, [structuredClone(detail)])
    return { sourceId, version: 1, fileIds, detail }
  }

  function addExternalSource(locator: string, filename?: string) {
    const sourceId = randomUUID()
    const detail: SourceDetail = {
      sourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [],
      source: {
        kind: 'external',
        locator,
        ...(filename ? { details: { filename } } : {}),
      },
    }
    sources.set(sourceId, [structuredClone(detail)])
    return { sourceId, version: 1, detail }
  }

  function addRecord(input: {
    readonly kind?: RecordDetail['kind'] | undefined
    readonly filing: RecordDetail['filing']
    readonly execution?: RecordDetail['execution'] | undefined
    readonly body: string
    readonly sourceRefs: readonly SourceRef[]
  }): RecordDetail {
    const now = nextIso()
    const rec: RecordDetail = {
      recordId: randomUUID(),
      version: 1,
      revisionId: randomUUID(),
      kind: input.kind ?? 'note',
      body: input.body,
      sourceRefs: structuredClone([...input.sourceRefs]),
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: input.execution ?? 'draft',
      sections: {},
      relatedIds: [],
      filing: input.filing,
      createdAt: now,
      modifiedAt: now,
      events: [],
      mergedInto: null,
      mergedIds: [],
    }
    records.push(rec)
    return rec
  }

  function addFolder(kind: Folder['kind'], label: string, recordIds: readonly string[]): Folder {
    const f: Folder = {
      id: randomUUID(),
      kind,
      label,
      version: 1,
      recordIds: [...recordIds].sort(),
      removed: false,
    }
    folders.push(f)
    return f
  }

  const catalogPort: CatalogPort = {
    async list() {
      return { items: records.map((r) => structuredClone(r)), nextCursor: null }
    },
    async folders(): Promise<Folder[]> {
      return folders.filter((f) => !f.removed).map((f) => structuredClone(f))
    },
    async mutate(_cmd: FolderCommand): Promise<Folder> {
      throw new Error('unused')
    },
  }

  const sourcePort: SourceCatalogPort = {
    async list(_query: SourceListQuery, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const latest = Array.from(sources.values())
        .map((vers) => vers[vers.length - 1]!)
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
        .map(({ parentVersion: _p, duplicates: _d, ...rest }) => structuredClone(rest))
      return { items: latest, nextCursor: null }
    },
    async read(key: SourceKey, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const hit = sources.get(key.sourceId)?.find((v) => v.version === key.version)
      return hit ? structuredClone(hit) : null
    },
  }

  const service = createCatalogService({
    catalog: catalogPort,
    sources: sourcePort,
    scopeBinding: 'scope-file-regression',
  })

  return { addManagedSource, addExternalSource, addRecord, addFolder, service }
}

describe('A06 unfiled distinct-name ambiguity & scoped file filing/transcription isolation (SCOPE.patch)', () => {
  test('① unfiled 3-page [plate-X.png, plate-scan-2.png, plate-scan-3.png] smart "plate scan" never falls back to page-1 plate-X.png', async () => {
    const space = createScopeFileSpace()
    const src = space.addManagedSource(['plate-X.png', 'plate-scan-2.png', 'plate-scan-3.png'])

    const res = await space.service.search({
      query: 'plate scan',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(res.items).toHaveLength(1)
    const hit = res.items[0]!
    expect(hit.sourceRefs).toEqual([
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    // Ambiguous distinct-name tie MUST NOT fall back to unrelated page 1 'plate-X.png' or forge a single filename!
    expect(hit.filename).toBeUndefined()
    expect(hit.label).toContain('plate-scan-2.png')
    expect(hit.label).toContain('plate-scan-3.png')
    expect(hit.label).not.toContain('plate-X.png')
    expect(hit.matchReason).toContain('2 页')
    expect(hit.matchReason).toContain('plate-scan-2.png')
    expect(hit.matchReason).toContain('plate-scan-3.png')
    expect(hit.matchReason).not.toContain('plate-X.png')
    expect(hit.snippet).not.toContain('plate-X.png')

    // Counterexample: once page 2 is referenced, page 3 becomes unique -> resolves cleanly to plate-scan-3.png!
    space.addRecord({
      filing: 'archived',
      body: '仅引用第 2 页',
      sourceRefs: [{ sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 2 } }],
    })
    const uniqueRes = await space.service.search({
      query: 'plate scan',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(uniqueRes.items).toHaveLength(1)
    expect(uniqueRes.items[0]?.filename).toBe('plate-scan-3.png')
    expect(uniqueRes.items[0]?.sourceRefs).toEqual([
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
  })

  test('② scoped kinds=["file"] evaluates fileFiling & transcription strictly on the filtered record subset (managed PNG + external file)', async () => {
    const space = createScopeFileSpace()
    // Untitled, no-note P.png + external ext.fid shared by record A (inside project F: unfiled, empty body)
    // and record B (outside F: archived, transcribed body)
    const pSrc = space.addManagedSource(['P.png'])
    const extSrc = space.addExternalSource('/ws/run/ext.fid', 'ext.fid')

    const recA = space.addRecord({
      kind: 'note',
      filing: 'unfiled',
      execution: 'draft',
      body: '',
      sourceRefs: [
        { sourceId: pSrc.sourceId, version: 1 },
        { sourceId: extSrc.sourceId, version: 1 },
      ],
    })
    space.addRecord({
      kind: 'experiment',
      filing: 'archived',
      execution: 'ended',
      body: '项目F外已归档并转写的正文内容',
      sourceRefs: [
        { sourceId: pSrc.sourceId, version: 1 },
        { sourceId: extSrc.sourceId, version: 1 },
      ],
    })
    const projectF = space.addFolder('project', '项目F', [recA.recordId])

    // 1. Inside project F with filing=['unfiled']: P.png MUST hit with filing='unfiled', untranscribed_image!
    const fUnfiledP = await space.service.search({
      query: 'P.png',
      mode: 'smart',
      filters: { kinds: ['file'], folderId: projectF.id, filing: ['unfiled'] },
    })
    expect(fUnfiledP.items).toHaveLength(1)
    expect(fUnfiledP.items[0]).toMatchObject({
      kind: 'file',
      id: pSrc.fileIds[0],
      filename: 'P.png',
      filing: 'unfiled',
      availability: 'untranscribed_image',
      unTranscribed: true,
    })

    // 2. Inside project F with unfiledOnly + untranscribedImagesOnly: P.png MUST NOT be polluted by B outside F!
    const fUntranscribed = await space.service.search({
      query: '',
      mode: 'smart',
      filters: {
        kinds: ['file'],
        folderId: projectF.id,
        unfiledOnly: true,
        untranscribedImagesOnly: true,
      },
    })
    expect(fUntranscribed.items.map((i) => i.id)).toEqual([pSrc.fileIds[0]])

    // 3. Inside project F with filing=['archived']: B outside F MUST NOT make P.png or ext.fid appear archived inside F!
    const fArchived = await space.service.search({
      query: '',
      mode: 'smart',
      filters: { kinds: ['file'], folderId: projectF.id, filing: ['archived'] },
    })
    expect(fArchived.items).toEqual([])

    // 4. External file inside project F with filing=['unfiled']: B outside F MUST NOT pollute ext.fid's filing!
    const fUnfiledExt = await space.service.search({
      query: 'ext.fid',
      mode: 'smart',
      filters: { kinds: ['file'], folderId: projectF.id, filing: ['unfiled'] },
    })
    expect(fUnfiledExt.items).toHaveLength(1)
    expect(fUnfiledExt.items[0]).toMatchObject({
      kind: 'file',
      id: extSrc.sourceId,
      filing: 'unfiled',
      availability: 'external',
    })

    // 5. Same isolation under execution filter (draft = A only -> unfiled & untranscribed; ended = B only -> archived & managed)
    const draftP = await space.service.search({
      query: 'P.png',
      mode: 'smart',
      filters: { kinds: ['file'], execution: ['draft'], filing: ['unfiled'] },
    })
    expect(draftP.items).toHaveLength(1)
    expect(draftP.items[0]?.unTranscribed).toBe(true)

    const endedP = await space.service.search({
      query: 'P.png',
      mode: 'smart',
      filters: { kinds: ['file'], execution: ['ended'], filing: ['archived'] },
    })
    expect(endedP.items).toHaveLength(1)
    expect(endedP.items[0]?.availability).toBe('managed')
    expect(endedP.items[0]?.unTranscribed).toBeUndefined()

    // 6. Unscoped (no folderId/execution/tag): full-space semantics preserved (B's archived + body apply globally)
    const globalP = await space.service.search({
      query: 'P.png',
      mode: 'smart',
      filters: { kinds: ['file'] },
    })
    expect(globalP.items).toHaveLength(1)
    expect(globalP.items[0]).toMatchObject({
      filing: 'archived',
      availability: 'managed',
    })
    expect(globalP.items[0]?.unTranscribed).toBeUndefined()
  })
})
