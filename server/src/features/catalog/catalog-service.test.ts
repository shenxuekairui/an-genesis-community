import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type {
  CreateRecord,
  PatchRecord,
  RecordCommand,
  RecordDetail,
  RecordReceipt,
  SourceRef,
  Undo,
} from '../../../../contracts/records.ts'
import type { SourceCatalogPort, SourceKey, SourceListQuery } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import {
  CatalogFeatureError,
  createCatalogService,
  parsePlainIsoDate,
} from './index.ts'

// ============================================================================
// A05/A04-faithful in-memory space double (strictly for tests; zero PG/FS/HTTP)
// ============================================================================

type RevisionEntry = {
  readonly id: string
  readonly recordId: string
  readonly version: number
  readonly operationId: string
  readonly action: string
  readonly reason?: string | undefined
  readonly undoes?: string | undefined
  readonly snapshot: RecordDetail
  readonly before: RecordDetail | null
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function createSyntheticSpace(spaceLabel: string) {
  const records = new Map<string, RecordDetail>()
  const folders = new Map<string, Folder>()
  const sources = new Map<string, SourceDetail[]>()
  const revisions: RevisionEntry[] = []
  const undoneSplitIds = new Set<string>()
  let clockMs = Date.parse('2026-12-22T08:00:00.000Z')

  function tickIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addSource(detail: SourceDetail): SourceDetail {
    const list = sources.get(detail.sourceId) ?? []
    list.push(structuredClone(detail))
    sources.set(detail.sourceId, list)
    return detail
  }

  function createRecord(input: CreateRecord, action = 'create', reason?: string, opId = randomUUID()): RecordReceipt {
    const now = tickIso()
    const recordId = randomUUID()
    const revisionId = randomUUID()
    const execution = input.execution ?? 'draft'
    const isCounted =
      (input.kind === 'experiment' || input.kind === 'plan') &&
      (execution === 'running' || execution === 'ended' || execution === 'aborted')
    if (isCounted && !input.confirmExecution) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const runId = isCounted ? randomUUID() : undefined
    const detail: RecordDetail = {
      recordId,
      version: 1,
      revisionId,
      ...(runId ? { runId } : {}),
      kind: input.kind,
      body: input.body ?? '',
      sourceRefs: structuredClone(input.sourceRefs ?? []),
      occurred: structuredClone(input.occurred ?? { precision: 'unknown', localDate: null }),
      execution,
      sections: structuredClone(input.sections ?? {}),
      relatedIds: [...(input.relatedIds ?? [])],
      filing: input.filing ?? 'unfiled',
      createdAt: now,
      modifiedAt: now,
      events: [],
      mergedInto: null,
      mergedIds: [],
    }
    records.set(recordId, detail)
    revisions.push({
      id: revisionId,
      recordId,
      version: 1,
      operationId: opId,
      action,
      reason,
      snapshot: structuredClone(detail),
      before: null,
    })
    return { recordId, version: 1, revisionId, ...(runId ? { runId } : {}) }
  }

  function patchRecord(recordId: string, patch: PatchRecord, opId = randomUUID()): RecordDetail {
    const current = records.get(recordId)
    if (!current) throw new CatalogFeatureError(404, 'NOT_FOUND')
    if (current.version !== patch.baseVersion) {
      throw new CatalogFeatureError(409, 'VERSION_CONFLICT', {
        targetId: recordId,
        baseVersion: patch.baseVersion,
        currentVersion: current.version,
        current: structuredClone(current),
      })
    }
    const now = tickIso()
    const revisionId = randomUUID()
    const nextExecution = patch.changes.execution ?? current.execution
    const isCounted =
      (current.kind === 'experiment' || current.kind === 'plan') &&
      (nextExecution === 'running' || nextExecution === 'ended' || nextExecution === 'aborted')
    if (isCounted && !current.runId && !patch.changes.confirmExecution) {
      throw new CatalogFeatureError(400, 'INVALID_INPUT')
    }
    const runId = current.runId ?? (isCounted ? randomUUID() : undefined)
    const nextEvents = patch.changes.event
      ? [...current.events, { ...structuredClone(patch.changes.event), id: randomUUID(), recordedAt: now }]
      : [...current.events]
    const next: RecordDetail = {
      ...structuredClone(current),
      version: current.version + 1,
      revisionId,
      ...(runId ? { runId } : {}),
      body: patch.changes.body ?? current.body,
      sections: { ...current.sections, ...(patch.changes.sections ?? {}) },
      occurred: patch.changes.occurred ? structuredClone(patch.changes.occurred) : current.occurred,
      execution: nextExecution,
      filing: patch.changes.filing ?? current.filing,
      sourceRefs: patch.changes.sourceRefs ? structuredClone(patch.changes.sourceRefs) : current.sourceRefs,
      relatedIds: patch.changes.relatedIds ? [...patch.changes.relatedIds] : current.relatedIds,
      events: nextEvents,
      modifiedAt: now,
    }
    records.set(recordId, next)
    // Match real PG K4 semantics: body-only edits on an undone split child keep it invalidated,
    // while re-adopting (non-archived filing) or updating sourceRefs clears the undone marker.
    if (
      undoneSplitIds.has(recordId) &&
      ((patch.changes.filing !== undefined && patch.changes.filing !== 'archived') ||
        patch.changes.sourceRefs !== undefined)
    ) {
      undoneSplitIds.delete(recordId)
    }
    revisions.push({
      id: revisionId,
      recordId,
      version: next.version,
      operationId: opId,
      action: patch.changes.event ? 'event' : 'edit',
      reason: patch.reason,
      snapshot: structuredClone(next),
      before: structuredClone(current),
    })
    return structuredClone(next)
  }

  function executeCommand(cmd: RecordCommand): { items: RecordReceipt[] } {
    const opId = randomUUID()
    const receipts: RecordReceipt[] = []
    for (const t of cmd.targets) {
      const rec = records.get(t.id)
      if (!rec) throw new CatalogFeatureError(404, 'NOT_FOUND')
      if (rec.version !== t.baseVersion) throw new CatalogFeatureError(409, 'VERSION_CONFLICT')
    }
    if (cmd.action === 'split') {
      const parent = records.get(cmd.targets[0]!.id)!
      const now = tickIso()
      const parentRevId = randomUUID()
      const nextParent: RecordDetail = {
        ...structuredClone(parent),
        version: parent.version + 1,
        revisionId: parentRevId,
        filing: 'partial',
        modifiedAt: now,
      }
      records.set(parent.recordId, nextParent)
      revisions.push({
        id: parentRevId,
        recordId: parent.recordId,
        version: nextParent.version,
        operationId: opId,
        action: 'split',
        reason: cmd.reason,
        snapshot: structuredClone(nextParent),
        before: structuredClone(parent),
      })
      receipts.push({
        recordId: parent.recordId,
        version: nextParent.version,
        revisionId: parentRevId,
        ...(nextParent.runId ? { runId: nextParent.runId } : {}),
      })
      for (const part of cmd.parts ?? []) {
        const childReceipt = createRecord(
          {
            ...part,
            relatedIds: Array.from(new Set([...(part.relatedIds ?? []), parent.recordId])),
          },
          'split',
          cmd.reason,
          opId,
        )
        receipts.push(childReceipt)
      }
      return { items: receipts }
    }
    if (cmd.action === 'merge') {
      const primaryId = cmd.targets[0]!.id
      const secondaryIds = cmd.targets.slice(1).map((t) => t.id)
      for (const t of cmd.targets) {
        const cur = records.get(t.id)!
        if (cur.mergedInto || cur.mergedIds.length > 0) throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        const now = tickIso()
        const revId = randomUUID()
        const next: RecordDetail = {
          ...structuredClone(cur),
          version: cur.version + 1,
          revisionId: revId,
          mergedIds: cur.recordId === primaryId ? secondaryIds : [],
          mergedInto: cur.recordId === primaryId ? null : primaryId,
          modifiedAt: now,
        }
        records.set(cur.recordId, next)
        revisions.push({
          id: revId,
          recordId: cur.recordId,
          version: next.version,
          operationId: opId,
          action: 'merge',
          reason: cmd.reason,
          snapshot: structuredClone(next),
          before: structuredClone(cur),
        })
        receipts.push({
          recordId: cur.recordId,
          version: next.version,
          revisionId: revId,
          ...(next.runId ? { runId: next.runId } : {}),
        })
      }
      return { items: receipts }
    }
    throw new CatalogFeatureError(400, 'INVALID_INPUT')
  }

  function getUndoImpact(revisionId: string) {
    const targetRev = revisions.find((r) => r.id === revisionId)
    if (!targetRev) throw new CatalogFeatureError(404, 'NOT_FOUND')
    const group = revisions
      .filter((r) => r.operationId === targetRev.operationId)
      .sort((a, b) => a.recordId.localeCompare(b.recordId))
    const groupIds = new Set(group.map((g) => g.recordId))
    const links: { id: string, version: number }[] = []
    for (const rec of records.values()) {
      if (groupIds.has(rec.recordId)) continue
      if (rec.relatedIds.some((id) => groupIds.has(id))) {
        links.push({ id: rec.recordId, version: rec.version })
      }
    }
    links.sort((a, b) => a.id.localeCompare(b.id))
    const targets = group.map((g) => {
      const cur = records.get(g.recordId)!
      return { id: cur.recordId, baseVersion: cur.version }
    })
    const later = group
      .filter((g) => records.get(g.recordId)!.version !== g.version)
      .map((g) => g.recordId)
    const dependent = later.length > 0 || links.length > 0
    const alreadyUndone = group.some((g) => revisions.some((r) => r.undoes === g.id))
    const blocked = alreadyUndone ? 'ALREADY_REVERSED' : null
    const preview = sha256Hex(JSON.stringify([revisionId, targets, links, blocked]))
    return {
      group,
      summary: {
        targets,
        references: links.map((l) => l.id),
        later,
        preview,
        blocked,
        compensationRequired: !blocked && dependent,
      },
    }
  }

  function undoRevision(revisionId: string, input: Undo) {
    const { group, summary } = getUndoImpact(revisionId)
    const selected = group.find((g) => g.id === revisionId)!
    const selectedCur = records.get(selected.recordId)!
    if (selectedCur.version !== input.baseVersion) {
      throw new CatalogFeatureError(409, 'VERSION_CONFLICT')
    }
    if (
      summary.blocked ||
      summary.preview !== input.preview ||
      (summary.compensationRequired && !input.confirmCompensation)
    ) {
      throw new CatalogFeatureError(409, 'STALE_PREVIEW', summary)
    }
    const opId = randomUUID()
    const items: RecordReceipt[] = []
    for (const row of group) {
      const cur = records.get(row.recordId)!
      const now = tickIso()
      const revId = randomUUID()
      const next: RecordDetail = {
        ...structuredClone(cur),
        version: cur.version + 1,
        revisionId: revId,
        modifiedAt: now,
      }
      if (row.action === 'merge') {
        next.mergedInto = null
        next.mergedIds = []
      } else if (!row.before) {
        next.filing = 'archived'
        if (row.action === 'split') {
          undoneSplitIds.add(cur.recordId)
        }
      } else {
        next.filing = row.before.filing
      }
      records.set(cur.recordId, next)
      revisions.push({
        id: revId,
        recordId: cur.recordId,
        version: next.version,
        operationId: opId,
        action: summary.compensationRequired ? 'compensate' : 'undo',
        reason: input.reason,
        undoes: row.id,
        snapshot: structuredClone(next),
        before: structuredClone(cur),
      })
      items.push({
        recordId: cur.recordId,
        version: next.version,
        revisionId: revId,
        ...(next.runId ? { runId: next.runId } : {}),
      })
    }
    return { ...summary, items }
  }

  const catalogPort: CatalogPort = {
    async list({ after, limit = 30, folderId }) {
      if (folderId !== undefined) {
        const f = folders.get(folderId)
        if (!f || f.removed) throw new CatalogFeatureError(404, 'NOT_FOUND')
      }
      const allowedSet = folderId ? new Set(folders.get(folderId)!.recordIds) : null
      const sorted = Array.from(records.values())
        .filter((r) => !allowedSet || allowedSet.has(r.recordId))
        .sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0))
      const afterId = after ? after.slice(0, 36) : null
      const filtered = afterId ? sorted.filter((r) => r.recordId > afterId) : sorted
      const slice = filtered.slice(0, limit)
      const nextCursor =
        filtered.length > limit
          ? `${slice[slice.length - 1]!.recordId}.${'a'.repeat(43)}`
          : null
      const pageUndone = slice
        .map((r) => r.recordId)
        .filter((rid) => undoneSplitIds.has(rid))
      return {
        items: slice.map((r) => structuredClone(r)),
        nextCursor,
        ...(pageUndone.length > 0 ? { undoneSplitIds: pageUndone } : {}),
      } as { items: RecordDetail[], nextCursor: string | null }
    },
    async folders() {
      return Array.from(folders.values())
        .filter((f) => !f.removed)
        .map((f) => structuredClone(f))
    },
    async mutate(input: FolderCommand) {
      if (input.action === 'create') {
        const created: Folder = {
          id: randomUUID(),
          kind: input.kind,
          label: input.label,
          version: 1,
          recordIds: [],
          removed: false,
        }
        folders.set(created.id, created)
        return structuredClone(created)
      }
      const existing = folders.get(input.id)
      if (!existing || existing.removed) throw new CatalogFeatureError(404, 'NOT_FOUND')
      if (existing.version !== input.baseVersion) {
        throw new CatalogFeatureError(409, 'VERSION_CONFLICT', {
          targetId: existing.id,
          baseVersion: input.baseVersion,
          currentVersion: existing.version,
          current: structuredClone(existing),
        })
      }
      for (const rid of input.recordIds) {
        if (!records.has(rid)) throw new CatalogFeatureError(404, 'NOT_FOUND')
      }
      const linked = new Set(existing.recordIds)
      if (input.action === 'remove' && input.recordIds.length !== linked.size) {
        throw new CatalogFeatureError(409, 'STALE_PREVIEW')
      }
      if (input.action === 'link') {
        if (input.recordIds.some((id) => linked.has(id))) throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        for (const id of input.recordIds) linked.add(id)
      } else {
        if (input.recordIds.some((id) => !linked.has(id))) throw new CatalogFeatureError(409, 'STALE_PREVIEW')
        for (const id of input.recordIds) linked.delete(id)
      }
      const updated: Folder = {
        ...existing,
        version: existing.version + 1,
        removed: input.action === 'remove',
        recordIds: Array.from(linked).sort(),
      }
      folders.set(updated.id, updated)
      return structuredClone(updated)
    },
  }

  const issuedSourceCursors = new Map<string, string>()
  const sourcePort: SourceCatalogPort = {
    async list(query: SourceListQuery, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const limit = query.limit ?? 30
      const latestRows = Array.from(sources.values())
        .map((vers) => vers[vers.length - 1]!)
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
      const afterId = query.after ? issuedSourceCursors.get(query.after) : null
      if (query.after !== undefined && afterId === undefined) {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      }
      const remaining = afterId ? latestRows.filter((s) => s.sourceId > afterId) : latestRows
      const page = remaining.slice(0, limit).map(({ parentVersion: _p, duplicates: _d, ...rest }) => structuredClone(rest))
      let nextCursor: string | null = null
      if (remaining.length > limit && page.length > 0) {
        nextCursor = randomUUID()
        issuedSourceCursors.set(nextCursor, page[page.length - 1]!.sourceId)
      }
      return { items: page, nextCursor }
    },
    async read(key: SourceKey, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const vers = sources.get(key.sourceId)
      const hit = vers?.find((v) => v.version === key.version)
      return hit ? structuredClone(hit) : null
    },
  }

  return {
    spaceLabel,
    records,
    folders,
    sources,
    addSource,
    createRecord,
    patchRecord,
    executeCommand,
    getUndoImpact,
    undoRevision,
    catalogPort,
    sourcePort,
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('server/src/features/catalog (A06 pure port-bound service)', () => {
  test('static architecture boundary: zero DB/SQL/Fastify/fs/HTTP/env/internal-server imports in production files', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThanOrEqual(6)

    const forbidden = [
      /\bfrom\s+['"]pg['"]/,
      /\bfrom\s+['"]fastify['"]/,
      /\bnode:fs\b/,
      /\bnode:http\b/,
      /\bnode:https\b/,
      /\bnode:net\b/,
      /\bprocess\.env\b/,
      /\bfetch\s*\(/,
      /server\/src\/(?:records|query|platform|identity|sources|storage)/,
      /\.\.\/\.\.\/(?:records|query|platform|identity|sources|storage)/,
    ]
    for (const file of files) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8')
      for (const pattern of forbidden) {
        expect(pattern.test(content), `${file} matched forbidden pattern ${pattern}`).toBe(false)
      }
    }
  })

  test('AC06: real split (2 topics / 4 items -> 2 counted runs) & merge + concurrent undo STALE_PREVIEW + compensation -> immediately queryable', async () => {
    const space = createSyntheticSpace('alpha')
    const srcId = randomUUID()
    const rawNote = '课题一：E-017 苹果酸 pH 1.5 A组电解 3 h；课题二：E-018 苹果酸 pH 2.5 B组电解 −1.40 V 观察到明显气泡；明日14:00核磁仪器预约；关于电位 −1.40 V 与 −1.50 V 说法的讨论摘要；未整理余段：待补测电极阻抗。'
    space.addSource({
      sourceId: srcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: rawNote },
    })
    const parent = space.createRecord({
      kind: 'note',
      body: '快记原始页（含两课题四事项）',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: srcId, version: 1 }],
    })

    // Split parent into 2 counted experiments + 1 reservation + 1 discussion across 2 topic folders
    const splitRes = space.executeCommand({
      action: 'split',
      targets: [{ id: parent.recordId, baseVersion: 1 }],
      reason: '按课题与事项类型拆分',
      parts: [
        {
          kind: 'experiment',
          execution: 'ended',
          confirmExecution: true,
          body: 'E-017 苹果酸 pH 1.5 A组电解 3 h −1.40 V',
          occurred: { precision: 'day', localDate: '2026-12-22' },
          sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 4, end: 24 } }],
        },
        {
          kind: 'experiment',
          execution: 'ended',
          confirmExecution: true,
          body: 'E-018 苹果酸 pH 2.5 B组电解 −1.40 V 观察到明显气泡',
          occurred: { precision: 'day', localDate: '2026-12-22' },
          sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 29, end: 57 } }],
        },
        {
          kind: 'reservation',
          execution: 'draft',
          body: '明日14:00核磁仪器预约',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 58, end: 71 } }],
        },
        {
          kind: 'discussion',
          execution: 'draft',
          body: '关于 E-018 电位 −1.40 V 与 −1.50 V 说法的讨论摘要',
          occurred: { precision: 'day', localDate: '2026-12-22' },
          sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 72, end: 98 } }],
        },
      ],
    })
    expect(splitRes.items).toHaveLength(5)
    const [parentAfterSplit, expA, expB, reservation, discussion] = splitRes.items
    expect(space.records.get(parent.recordId)?.filing).toBe('partial')

    const service = createCatalogService({
      catalog: space.catalogPort,
      sources: space.sourcePort,
      scopeBinding: 'alpha-scope',
      now: () => new Date('2026-12-24T12:00:00.000Z'),
    })

    // Assign to two distinct topic folders via CatalogService
    const topic1 = await service.mutateFolder({ action: 'create', kind: 'project', label: '课题一：酸性对照' })
    const topic2 = await service.mutateFolder({ action: 'create', kind: 'project', label: '课题二：苹果酸电解' })
    await service.mutateFolder({ action: 'link', id: topic1.id, baseVersion: 1, recordIds: [expA!.recordId] })
    await service.mutateFolder({
      action: 'link',
      id: topic2.id,
      baseVersion: 1,
      recordIds: [expB!.recordId, reservation!.recordId, discussion!.recordId],
    })

    // Verify exact run count across ALL 5 records: ONLY 2 counted runs (reservation & discussion NEVER count!)
    const allList = await service.listRecords({ limit: 2 })
    expect(allList.items).toHaveLength(2)
    expect(allList.totalMatched).toBe(5)
    expect(allList.distinctRunCount).toBe(2)
    expect(allList.nextCursor).not.toBeNull()

    // Paginate to end without duplicates
    const page2 = await service.listRecords({ limit: 2, cursor: allList.nextCursor! })
    const page3 = await service.listRecords({ limit: 2, cursor: page2.nextCursor! })
    expect(page3.nextCursor).toBeNull()
    const seenIds = [...allList.items, ...page2.items, ...page3.items].map((i) => i.record.recordId)
    expect(new Set(seenIds).size).toBe(5)

    // Search immediately finds split records AND ranks exact code E-018 #1 above discussion mentioning E-018!
    const codeSearch = await service.search({ query: 'E-018' })
    expect(codeSearch.items[0]?.id).toBe(expB!.recordId)
    expect(codeSearch.items[0]?.matchKind).toBe('exact_code')
    expect(codeSearch.items[0]?.sourceRefs?.[0]?.locator).toEqual({ kind: 'text', start: 29, end: 57 })
    const discussionHit = codeSearch.items.find((i) => i.id === discussion!.recordId)
    expect(discussionHit).toBeDefined()
    expect(discussionHit?.matchKind).not.toBe('exact_code')
    expect(codeSearch.items.findIndex((i) => i.id === expB!.recordId)).toBeLessThan(
      codeSearch.items.findIndex((i) => i.id === discussion!.recordId),
    )

    // Smart query "苹果酸 pH 2.5" emits removable chip and hits E-018
    const smartRes = await service.search({ query: '苹果酸 pH 2.5', mode: 'smart' })
    expect(smartRes.parsedChips.some((c) => c.label === 'pH 2.5' && c.removable)).toBe(true)
    expect(smartRes.items[0]?.id).toBe(expB!.recordId)
    expect(smartRes.distinctRunCount).toBe(1)

    // Unicode minus normalization: ASCII "-1.40 V" matches Unicode "−1.40 V"
    const minusRes = await service.search({ query: '-1.40 V' })
    expect(minusRes.items.some((i) => i.id === expB!.recordId)).toBe(true)

    // Merge expB and discussion, then mutate expB concurrently before undo -> STALE_PREVIEW, then compensate & re-query!
    const mergeRes = space.executeCommand({
      action: 'merge',
      targets: [
        { id: expB!.recordId, baseVersion: 1 },
        { id: discussion!.recordId, baseVersion: 1 },
      ],
      reason: '同组暂时归并',
    })
    const mergeRevId = mergeRes.items[0]!.revisionId
    const impact1 = space.getUndoImpact(mergeRevId)
    expect(impact1.summary.compensationRequired).toBe(false)

    // Concurrent edit to expB between impact1 and undo invalidates impact1 preview!
    space.patchRecord(expB!.recordId, {
      baseVersion: 2,
      changes: { body: 'E-018 苹果酸 pH 2.5 B组电解 −1.40 V 观察到明显气泡（复核补记）' },
      reason: '并发补记',
    })
    expect(() =>
      space.undoRevision(mergeRevId, {
        baseVersion: 3,
        reason: '恢复独立',
        preview: impact1.summary.preview,
      }),
    ).toThrow(CatalogFeatureError)

    // Refresh impact -> compensationRequired = true; omitting confirmCompensation MUST reject; confirming succeeds!
    const impact2 = space.getUndoImpact(mergeRevId)
    expect(impact2.summary.compensationRequired).toBe(true)
    expect(() =>
      space.undoRevision(mergeRevId, {
        baseVersion: 3,
        reason: '恢复独立',
        preview: impact2.summary.preview,
      }),
    ).toThrow(CatalogFeatureError)

    space.undoRevision(mergeRevId, {
      baseVersion: 3,
      reason: '恢复独立并保留并发补记',
      preview: impact2.summary.preview,
      confirmCompensation: true,
    })

    // Post-undo search retains concurrent edit AND clears mergedInto/mergedIds while preserving exact run count 2
    const postUndo = await service.search({ query: '复核补记' })
    expect(postUndo.items[0]?.id).toBe(expB!.recordId)
    expect(space.records.get(expB!.recordId)?.mergedIds).toEqual([])
    expect(space.records.get(discussion!.recordId)?.mergedInto).toBeNull()
    expect(parentAfterSplit).toBeDefined()
    const postFolders = await service.listFolders()
    expect(postFolders.items.find((f) => f.id === topic2.id)?.distinctRunCount).toBe(1)
  })

  test('AC07: local Gregorian calendar preserves unknown dates in undated list and links cross-day returns without double-counting runs', async () => {
    const space = createSyntheticSpace('alpha-cal')
    const exp = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-018 跨午夜电解实验',
      occurred: { precision: 'minute', localDate: '2026-12-22', localTime: '23:40', zone: 'Asia/Shanghai' },
    })
    // Next-day return event on 2026-12-23
    space.patchRecord(exp.recordId, {
      baseVersion: 1,
      changes: {
        event: {
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          body: 'L-18 次日回传核磁谱图，待定量',
        },
      },
      reason: '次日回传',
    })
    // Unknown date historical note — MUST NEVER be inferred onto createdAt date!
    const undated = space.createRecord({
      kind: 'note',
      body: '旧实验本摘录（日期不详）',
      occurred: { precision: 'unknown', localDate: null },
    })

    const service = createCatalogService({
      catalog: space.catalogPort,
      sources: space.sourcePort,
      scopeBinding: 'cal-scope',
    })

    const cal = await service.getCalendar({ from: '2026-12-01', to: '2026-12-31' })
    expect(cal.entriesByDate['2026-12-22']).toHaveLength(1)
    expect(cal.entriesByDate['2026-12-22']?.[0]?.countsAsRun).toBe(true)
    expect(cal.entriesByDate['2026-12-23']).toHaveLength(1)
    expect(cal.entriesByDate['2026-12-23']?.[0]).toMatchObject({
      entryKind: 'return_event',
      isCrossDayEvent: true,
      countsAsRun: false,
      originDate: '2026-12-22',
      originRecordId: exp.recordId,
      originRecordCode: 'E-018',
    })
    expect(cal.daySummaries['2026-12-22']?.distinctRunCount).toBe(1)
    expect(cal.daySummaries['2026-12-23']?.distinctRunCount).toBe(0)
    expect(cal.daySummaries['2026-12-23']?.crossDayReturnCount).toBe(1)
    // Total distinct runs across BOTH days is strictly 1
    expect(cal.distinctRunCount).toBe(1)

    // Unknown date stays strictly in undatedItems, NEVER placed into any day bucket
    expect(cal.undatedItems).toHaveLength(1)
    expect(cal.undatedItems[0]?.recordId).toBe(undated.recordId)
    for (const dayEntries of Object.values(cal.entriesByDate)) {
      expect(dayEntries.some((e) => e.recordId === undated.recordId)).toBe(false)
    }

    // Leap-year date validation rejects impossible dates
    expect(parsePlainIsoDate('2026-02-29')).toBeNull()
    expect(parsePlainIsoDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 })
    await expect(service.getCalendar({ from: '2026-02-29', to: '2026-03-01' })).rejects.toThrow(
      CatalogFeatureError,
    )
  })

  test('AC08: multi-folder unlink, safe cross-folder move (happy path + concurrent conflict preservation), folder removal, external & untranscribed image search, and bounded snippets', async () => {
    const space = createSyntheticSpace('alpha-lib')
    const hugeSourceId = randomUUID()
    const hugeText = `开头说明 ${'实验数据详述'.repeat(600)} 关键命中词：苹果酸缓冲液 ${'尾部数据'.repeat(400)}`
    space.addSource({
      sourceId: hugeSourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: hugeText },
    })
    // Unfiled untranscribed managed PNG image
    const rawImgSourceId = randomUUID()
    const imgLocalId = randomUUID()
    const imgFileId = randomUUID()
    space.addSource({
      sourceId: rawImgSourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T10:00:00.000Z',
      note: null,
      files: [{ localFileId: imgLocalId, fileId: imgFileId, state: 'verified' }],
      source: {
        kind: 'managed',
        files: [
          {
            localFileId: imgLocalId,
            name: 'plate-b-raw-scan.png',
            mediaType: 'image/png',
            bytes: 2048,
            sha256: 'a'.repeat(64),
          },
        ],
      },
    })
    // External reference F1 (zero byte read)
    const extSourceId = randomUUID()
    space.addSource({
      sourceId: extSourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T11:00:00.000Z',
      note: 'B组原谱',
      files: [],
      source: {
        kind: 'external',
        locator: 'NMR_L18/1/fid',
        device: '工作站-NMR01',
        details: { filename: 'fid', device: '工作站-NMR01', note: '需在原设备打开' },
      },
    })

    const rec = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-018 苹果酸实验',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [
        { sourceId: hugeSourceId, version: 1 },
        { sourceId: extSourceId, version: 1 },
      ],
    })

    const service = createCatalogService({
      catalog: space.catalogPort,
      sources: space.sourcePort,
      scopeBinding: 'lib-scope',
    })

    const folderA = await service.mutateFolder({ action: 'create', kind: 'folder', label: '目录甲' })
    const folderB = await service.mutateFolder({ action: 'create', kind: 'folder', label: '目录乙' })
    const folderC = await service.mutateFolder({ action: 'create', kind: 'tag', label: '重点复核' })
    const linkedA = await service.mutateFolder({ action: 'link', id: folderA.id, baseVersion: 1, recordIds: [rec.recordId] })
    const linkedB = await service.mutateFolder({ action: 'link', id: folderB.id, baseVersion: 1, recordIds: [rec.recordId] })

    // Cross-folder move A -> C: target linked, source unlinked, B stays untouched!
    const moved = await service.moveRecordBetweenFolders({
      recordId: rec.recordId,
      fromFolderId: folderA.id,
      fromBaseVersion: linkedA.version,
      toFolderId: folderC.id,
      toBaseVersion: folderC.version,
    })
    expect(moved.moved).toBe(true)
    expect(moved.fromFolder.recordIds).toEqual([])
    expect(moved.toFolder.recordIds).toEqual([rec.recordId])
    const listedFolders = await service.listFolders()
    expect(listedFolders.items.find((f) => f.id === folderB.id)?.recordIds).toEqual([rec.recordId])

    // Concurrent conflict on step 2 (unlink source) preserves record in target AND reports structured details
    const folderD = await service.mutateFolder({ action: 'create', kind: 'series', label: '系列丁' })
    const realMutate = space.catalogPort.mutate
    let calls = 0
    const racingPort: CatalogPort = {
      ...space.catalogPort,
      async mutate(cmd) {
        calls += 1
        if (calls === 2 && cmd.action === 'unlink') {
          throw new CatalogFeatureError(409, 'VERSION_CONFLICT')
        }
        return realMutate(cmd)
      },
    }
    const racingService = createCatalogService({ catalog: racingPort, sources: space.sourcePort })
    await expect(
      racingService.moveRecordBetweenFolders({
        recordId: rec.recordId,
        fromFolderId: folderB.id,
        fromBaseVersion: linkedB.version,
        toFolderId: folderD.id,
        toBaseVersion: folderD.version,
      }),
    ).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { stage: 'unlink_source', recordId: rec.recordId },
    })
    // Record was NEVER orphaned: present in both B and D
    expect(space.folders.get(folderB.id)?.recordIds).toContain(rec.recordId)
    expect(space.folders.get(folderD.id)?.recordIds).toContain(rec.recordId)

    // Removing folderD leaves record and runId intact
    const freshD = space.folders.get(folderD.id)!
    await service.mutateFolder({
      action: 'remove',
      id: freshD.id,
      baseVersion: freshD.version,
      recordIds: freshD.recordIds,
    })
    expect(space.records.get(rec.recordId)?.runId).toBe(rec.runId)

    // Search hits huge source text with BOUNDED snippet (never dumps 5000+ chars!)
    const snippetSearch = await service.search({ query: '苹果酸缓冲液' })
    expect(snippetSearch.items).toHaveLength(1)
    expect(snippetSearch.items[0]?.matchKind).toBe('source_text')
    expect(snippetSearch.items[0]?.snippet?.length ?? 0).toBeLessThanOrEqual(160)
    expect(snippetSearch.items[0]?.snippet).toContain('苹果酸缓冲液')

    // Exact filename/external locator search finds NMR_L18/1/fid at filename priority
    const fidSearch = await service.search({ query: 'NMR_L18/1/fid' })
    expect(fidSearch.items[0]?.matchKind).toBe('filename')
    expect(fidSearch.items[0]?.externalLocator).toBe('NMR_L18/1/fid')

    // Untranscribed managed PNG image is findable both by filename AND by untranscribedImagesOnly filter
    const imgSearch = await service.search({ query: 'plate-b-raw-scan.png' })
    expect(imgSearch.items[0]?.id).toBe(rawImgSourceId)
    expect(imgSearch.items[0]?.kind).toBe('unfiled_source')
    expect(imgSearch.items[0]?.unTranscribed).toBe(true)
    const imgFilterSearch = await service.search({ query: '', filters: { untranscribedImagesOnly: true } })
    expect(imgFilterSearch.items.some((i) => i.id === rawImgSourceId)).toBe(true)
  })

  test('AC02: strict cross-account isolation, statistics separation, and scoped cursor tamper/filter/cross-space rejection', async () => {
    const alpha = createSyntheticSpace('alpha')
    const beta = createSyntheticSpace('beta')

    alpha.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-018 甲账号私有实验',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })
    alpha.createRecord({
      kind: 'experiment',
      execution: 'running',
      confirmExecution: true,
      body: 'E-019 甲账号第二实验',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })
    beta.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'B-901 乙账号私有实验',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })

    // Share the same cursorSecret intentionally to prove scopeBinding STILL isolates cursors!
    const sharedSecret = randomBytes(32)
    const serviceAlpha = createCatalogService({
      catalog: alpha.catalogPort,
      sources: alpha.sourcePort,
      scopeBinding: 'space-alpha-gen-1',
      cursorSecret: sharedSecret,
    })
    const serviceBeta = createCatalogService({
      catalog: beta.catalogPort,
      sources: beta.sourcePort,
      scopeBinding: 'space-beta-gen-1',
      cursorSecret: sharedSecret,
    })

    const alphaPage1 = await serviceAlpha.search({ query: '甲账号', limit: 1 })
    expect(alphaPage1.items).toHaveLength(1)
    expect(alphaPage1.totalMatched).toBe(2)
    expect(alphaPage1.distinctRunCount).toBe(2)
    expect(alphaPage1.nextCursor).not.toBeNull()

    // Beta searches Alpha's keyword -> 0 items, 0 runs, zero leak
    const betaProbe = await serviceBeta.search({ query: '甲账号' })
    expect(betaProbe.items).toHaveLength(0)
    expect(betaProbe.distinctRunCount).toBe(0)
    expect(betaProbe.totalMatched).toBe(0)

    // Beta only sees its own 1 run
    const betaAll = await serviceBeta.listRecords({})
    expect(betaAll.totalMatched).toBe(1)
    expect(betaAll.distinctRunCount).toBe(1)
    expect(betaAll.items[0]?.code).toBe('B-901')

    // Cross-account cursor reuse MUST reject with INVALID_INPUT
    await expect(
      serviceBeta.search({ query: '甲账号', limit: 1, cursor: alphaPage1.nextCursor! }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Changed query/mode with Alpha's cursor MUST reject with INVALID_INPUT
    await expect(
      serviceAlpha.search({ query: '甲账号', mode: 'literal', limit: 1, cursor: alphaPage1.nextCursor! }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Tampered 1 character in cursor MUST reject with INVALID_INPUT
    const c = alphaPage1.nextCursor!
    const flipped = c.slice(0, -1) + (c.endsWith('a') ? 'b' : 'a')
    await expect(
      serviceAlpha.search({ query: '甲账号', limit: 1, cursor: flipped }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Valid page 2 advances cleanly without duplicates
    const alphaPage2 = await serviceAlpha.search({ query: '甲账号', limit: 1, cursor: alphaPage1.nextCursor! })
    expect(alphaPage2.items).toHaveLength(1)
    expect(alphaPage2.items[0]?.id).not.toBe(alphaPage1.items[0]?.id)
    expect(alphaPage2.nextCursor).toBeNull()
  })

  test('respects AbortSignal and rejects cyclical port cursors & forbidden Unicode queries', async () => {
    const space = createSyntheticSpace('abort-test')
    space.createRecord({ kind: 'note', body: '正常笔记' })
    const ac = new AbortController()
    ac.abort()
    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    await expect(service.search({ query: '正常' }, ac.signal)).rejects.toThrow()
    await expect(service.search({ query: '含空字节\u0000查询' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })

    // Cyclical cursor defense
    const loopingPort: CatalogPort = {
      async list() {
        return {
          items: [Array.from(space.records.values())[0]!],
          nextCursor: '00000000-0000-4000-8000-000000000001.' + 'a'.repeat(43),
        }
      },
      async folders() {
        return []
      },
      async mutate() {
        throw new CatalogFeatureError(400, 'INVALID_INPUT')
      },
    }
    const loopService = createCatalogService({ catalog: loopingPort })
    await expect(loopService.listRecords({})).rejects.toMatchObject({ code: 'TEMPORARY_FAILURE' })
  })

  test('Batch 1 hardening: historical pinned source S@1 never falls back to S@2, page-locator availability, and sibling split isolation', async () => {
    const space = createSyntheticSpace('pinned-ver')
    const srcId = randomUUID()
    // v1 has historical wording "老版本配方-Alpha"
    space.addSource({
      sourceId: srcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-20T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '段落甲：老版本配方-Alpha；段落乙：新实验对照-Beta', title: '原始记录标题T1' },
    })
    // v2 derived revision overwrites text with "派生版本配方-Gamma"
    space.addSource({
      sourceId: srcId,
      version: 2,
      parentVersion: 1,
      createdAt: '2026-12-21T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '段落甲：派生版本配方-Gamma；段落乙：派生对照-Delta', title: '派生标题T2' },
    })

    // Multi-page managed source: page 1 verified, page 2 missing
    const pagedSrcId = randomUUID()
    const lf1 = randomUUID()
    const lf2 = randomUUID()
    space.addSource({
      sourceId: pagedSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-20T09:00:00.000Z',
      note: '多页扫描',
      files: [
        { localFileId: lf1, fileId: randomUUID(), state: 'verified' },
        { localFileId: lf2, fileId: randomUUID(), state: 'pending' },
      ],
      source: {
        kind: 'managed',
        title: '扫描合集-M9',
        files: [
          { localFileId: lf1, name: 'page-01-ok.png', mediaType: 'image/png', bytes: 100, sha256: '1'.repeat(64) },
          { localFileId: lf2, name: 'page-02-lost.png', mediaType: 'image/png', bytes: 100, sha256: '2'.repeat(64) },
        ],
      },
    })

    // Record pinned strictly to S@1 locator [0, 15) ("段落甲：老版本配方-Alpha")
    const recV1 = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-101 固定历史版本记录',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 0, end: 15 } }],
    })
    // Record pinned to missing version S@99 (even though S@2 exists!)
    const recMissingPin = space.createRecord({
      kind: 'note',
      body: 'N-102 缺失固定版本',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: srcId, version: 99 }],
    })
    // Record pinned to page 1 (verified) vs page 2 (missing)
    const recPage1 = space.createRecord({
      kind: 'note',
      body: 'N-103 仅引用第1页',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: pagedSrcId, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const recPage2 = space.createRecord({
      kind: 'note',
      body: 'N-104 仅引用第2页',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: pagedSrcId, version: 1, locator: { kind: 'page', page: 2 } }],
    })

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })

    // S@1 historical text is indexed via sources.read() AND sibling slice "新实验对照-Beta" does NOT leak into recV1!
    const v1Hit = await service.search({ query: '老版本配方-Alpha' })
    expect(v1Hit.items.map((i) => i.id)).toEqual([recV1.recordId])
    const siblingProbe = await service.search({ query: '新实验对照-Beta' })
    expect(siblingProbe.items.some((i) => i.id === recV1.recordId)).toBe(false)
    // Derived v2 wording does NOT overwrite recV1's pinned S@1!
    const v2Probe = await service.search({ query: '派生版本配方-Gamma' })
    expect(v2Probe.items.some((i) => i.id === recV1.recordId)).toBe(false)
    // CreateSource.title is indexed!
    const titleHit = await service.search({ query: '原始记录标题T1' })
    expect(titleHit.items.some((i) => i.id === recV1.recordId)).toBe(true)

    // Missing pinned version S@99 is strictly availability: 'missing' (never falls back to S@2!)
    const missingPinHit = await service.search({ query: 'N-102' })
    expect(missingPinHit.items[0]?.availability).toBe('missing')
    expect(missingPinHit.items[0]?.id).toBe(recMissingPin.recordId)

    // Page-locator-scoped availability: page 1 is managed, page 2 is missing!
    const page1Hit = await service.search({ query: 'N-103' })
    expect(page1Hit.items[0]?.id).toBe(recPage1.recordId)
    expect(page1Hit.items[0]?.availability).toBe('managed')
    const page2Hit = await service.search({ query: 'N-104' })
    expect(page2Hit.items[0]?.id).toBe(recPage2.recordId)
    expect(page2Hit.items[0]?.availability).toBe('missing')
  })

  test('Batch 1 hardening: closed-object validation, getter TOCTOU rejection, invalid calendar range pre-port check, and malformed receipt rejection', async () => {
    const space = createSyntheticSpace('hardening-boundary')
    const rec = space.createRecord({ kind: 'note', body: '边界测试记录' })
    let listCalls = 0
    const spyPort: CatalogPort = {
      async list(q) {
        listCalls += 1
        return space.catalogPort.list(q)
      },
      folders: () => space.catalogPort.folders(),
      mutate: (cmd) => space.catalogPort.mutate(cmd),
    }
    const service = createCatalogService({ catalog: spyPort, sources: space.sourcePort })

    // Unknown extra keys (spaceId/userId) rejected BEFORE port calls
    await expect(
      service.search({ query: '边界', spaceId: 'other-space' } as unknown as Parameters<typeof service.search>[0]),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      service.listRecords({ userId: 'other-user' } as unknown as Parameters<typeof service.listRecords>[0]),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Invalid calendar range & empty topicLabel rejected BEFORE port calls
    await expect(service.getCalendar({ from: '2026-12-31', to: '2026-12-01' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      service.getCalendar({ from: '2026-12-01', to: '2026-12-31', topicLabel: '   ' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Empty/null/invalid filter fields rejected BEFORE port calls
    await expect(
      service.search({ query: '', filters: { tag: '  ' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      service.search({ query: '', filters: { kinds: ['invalid_kind' as never] } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Getter TOCTOU trap rejected (single snapshot read!)
    let reads = 0
    const trappyInput = {} as { query: string }
    Object.defineProperty(trappyInput, 'query', {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? '正常' : '恶意\u0000注入'
      },
    })
    await service.search(trappyInput)
    expect(reads).toBe(1)
    expect(listCalls).toBe(1) // Only the valid snapshot search touched the port!

    // Malformed mutateFolder receipt rejected with 500 TEMPORARY_FAILURE
    const badReceiptPort: CatalogPort = {
      ...space.catalogPort,
      async mutate() {
        return {
          id: randomUUID(),
          kind: 'folder',
          label: '伪造目录',
          version: 99, // invalid version for create!
          recordIds: [rec.recordId],
          removed: false,
        }
      },
    }
    const badService = createCatalogService({ catalog: badReceiptPort })
    await expect(
      badService.mutateFolder({ action: 'create', kind: 'folder', label: '真实目录' }),
    ).rejects.toMatchObject({ code: 'TEMPORARY_FAILURE' })

    // Step-2 AbortError & 401 auth error preserved in moveRecordBetweenFolders
    const f1 = await service.mutateFolder({ action: 'create', kind: 'folder', label: '源目录' })
    const f2 = await service.mutateFolder({ action: 'create', kind: 'folder', label: '目标目录' })
    const f1Linked = await service.mutateFolder({ action: 'link', id: f1.id, baseVersion: 1, recordIds: [rec.recordId] })
    let step = 0
    const authFailPort: CatalogPort = {
      ...space.catalogPort,
      async mutate(cmd) {
        step += 1
        if (step === 2) throw new CatalogFeatureError(401, 'SESSION_EXPIRED')
        return space.catalogPort.mutate(cmd)
      },
    }
    const authFailService = createCatalogService({ catalog: authFailPort })
    await expect(
      authFailService.moveRecordBetweenFolders({
        recordId: rec.recordId,
        fromFolderId: f1.id,
        fromBaseVersion: f1Linked.version,
        toFolderId: f2.id,
        toBaseVersion: f2.version,
      }),
    ).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED' })
  })

  test('Batch 1 hardening: literal mode skips pH/related, pH boundary rejects 2.55, filters.kinds strictness, ev.sourceRefs included, RFC3339 offsets, and deterministic primaryTopic', async () => {
    const space = createSyntheticSpace('search-hardening')
    const extId = randomUUID()
    space.addSource({
      sourceId: extId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: '回传附件',
      files: [],
      source: { kind: 'external', locator: 'EV/return.fid', device: 'NMR-02' },
    })
    // Transcribed & archived image source should NOT leak into unfiledOnly + untranscribedImagesOnly
    const archivedImgId = randomUUID()
    const alf = randomUUID()
    space.addSource({
      sourceId: archivedImgId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T07:00:00.000Z',
      note: null,
      files: [{ localFileId: alf, fileId: randomUUID(), state: 'verified' }],
      source: {
        kind: 'managed',
        files: [{ localFileId: alf, name: 'already-filed.png', mediaType: 'image/png', bytes: 512, sha256: '3'.repeat(64) }],
      },
    })

    const recPh255 = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-201 pH 2.55 精密缓冲体系',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      filing: 'archived',
      sourceRefs: [{ sourceId: archivedImgId, version: 1 }],
    })
    const recPh25 = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-202 pH 2.5 标准缓冲体系',
      sections: { materials: '特种钯碳催化剂-PdC99' },
      occurred: { precision: 'day', localDate: '2026-12-22' },
      relatedIds: [recPh255.recordId],
    })
    space.patchRecord(recPh25.recordId, {
      baseVersion: 1,
      changes: {
        event: {
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          body: '回传核磁文件',
          sourceRefs: [{ sourceId: extId, version: 1 }],
        },
      },
    })

    // Unfiled untranscribed raw image
    const rawOnlyId = randomUUID()
    const rlf = randomUUID()
    space.addSource({
      sourceId: rawOnlyId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [{ localFileId: rlf, fileId: randomUUID(), state: 'verified' }],
      source: {
        kind: 'managed',
        files: [{ localFileId: rlf, name: 'unfiled-photo.png', mediaType: 'image/png', bytes: 512, sha256: '4'.repeat(64) }],
      },
    })

    // Assign two projects to recPh25 to verify deterministic primaryTopic ordering
    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    const pZ = await service.mutateFolder({ action: 'create', kind: 'project', label: 'Z课题' })
    const pA = await service.mutateFolder({ action: 'create', kind: 'project', label: 'A课题' })
    await service.mutateFolder({ action: 'link', id: pZ.id, baseVersion: 1, recordIds: [recPh25.recordId] })
    await service.mutateFolder({ action: 'link', id: pA.id, baseVersion: 1, recordIds: [recPh25.recordId] })

    // Smart pH 2.5 MUST NOT match pH 2.55 (digit boundary!), and literal mode MUST NOT emit pH chip or expand related!
    const smartPh = await service.search({ query: 'pH 2.5', mode: 'smart' })
    expect(smartPh.parsedChips.some((c) => c.label === 'pH 2.5')).toBe(true)
    expect(smartPh.items[0]?.id).toBe(recPh25.recordId)
    expect(smartPh.items.filter((i) => i.matchKind !== 'related').some((i) => i.id === recPh255.recordId)).toBe(false)

    const literalPh = await service.search({ query: 'E-202', mode: 'literal' })
    expect(literalPh.parsedChips).toEqual([])
    expect(literalPh.items.some((i) => i.matchKind === 'related')).toBe(false)
    // ev.sourceRefs MUST be included in hit.sourceRefs!
    expect(literalPh.items[0]?.sourceRefs?.some((r) => r.sourceId === extId)).toBe(true)

    // All 8 sections (materials) appear in summary & are searchable!
    const matHit = await service.search({ query: 'PdC99' })
    expect(matHit.items[0]?.id).toBe(recPh25.recordId)

    // filters.kinds: ['file'] does NOT leak unfiled_source!
    const fileKindOnly = await service.search({ query: '', filters: { kinds: ['file'] } })
    expect(fileKindOnly.items.some((i) => i.kind === 'unfiled_source')).toBe(false)

    // unfiledOnly + untranscribedImagesOnly includes rawOnlyId and EXCLUDES archived transcribed recPh255!
    const unfiledImgs = await service.search({
      query: '',
      filters: { unfiledOnly: true, untranscribedImagesOnly: true },
    })
    expect(unfiledImgs.items.map((i) => i.id)).toEqual([rawOnlyId])

    // Deterministic primaryTopic selects A课题 before Z课题 regardless of insertion order
    const cal = await service.getCalendar({ from: '2026-12-01', to: '2026-12-31' })
    const entry202 = cal.entriesByDate['2026-12-22']?.find((e) => e.recordId === recPh25.recordId)
    expect(entry202?.topicLabel).toBe('A课题')
  })

  test('Reopen #1: 502 records pinning distinct historical v1 sources while list returns v2 reads ALL 502 in batches (0 false missing) and fails closed if cap exceeded', async () => {
    const space = createSyntheticSpace('pinned-502')
    let readCount = 0
    const targetRecordIds: string[] = []
    for (let i = 1; i <= 502; i += 1) {
      const sid = randomUUID()
      space.addSource({
        sourceId: sid,
        version: 1,
        parentVersion: null,
        createdAt: '2026-12-20T08:00:00.000Z',
        note: null,
        files: [],
        source: { kind: 'text', text: `历史固定原文-唯一词-${String(i).padStart(4, '0')}` },
      })
      space.addSource({
        sourceId: sid,
        version: 2,
        parentVersion: 1,
        createdAt: '2026-12-21T08:00:00.000Z',
        note: null,
        files: [],
        source: { kind: 'text', text: `派生覆盖原文-${String(i).padStart(4, '0')}` },
      })
      const r = space.createRecord({
        kind: 'note',
        body: `记录-${String(i).padStart(4, '0')}`,
        occurred: { precision: 'day', localDate: '2026-12-22' },
        sourceRefs: [{ sourceId: sid, version: 1 }],
      })
      targetRecordIds.push(r.recordId)
    }

    const countedSourcePort: SourceCatalogPort = {
      list: (q, s) => space.sourcePort.list(q, s),
      async read(key, s) {
        readCount += 1
        return space.sourcePort.read(key, s)
      },
    }

    const service = createCatalogService({ catalog: space.catalogPort, sources: countedSourcePort })
    const res502 = await service.search({ query: '历史固定原文-唯一词-0502', mode: 'literal' })
    expect(readCount).toBe(502)
    expect(res502.items).toHaveLength(1)
    expect(res502.items[0]?.id).toBe(targetRecordIds[501])
    expect(res502.items[0]?.availability).not.toBe('missing')

    // Zero false missing across all 502 records!
    const missingProbe = await service.search({
      query: '',
      filters: { availability: ['missing'] },
    })
    expect(missingProbe.totalMatched).toBe(0)
    expect(missingProbe.items).toEqual([])

    // When configured cap is exceeded, MUST explicitly fail closed (NEVER return fake missing / truncated hits!)
    const cappedService = createCatalogService({
      catalog: space.catalogPort,
      sources: countedSourcePort,
      maxPinnedReads: 100,
    })
    await expect(
      cappedService.search({ query: '历史固定原文-唯一词-0502', mode: 'literal' }),
    ).rejects.toMatchObject({ status: 500, code: 'TEMPORARY_FAILURE' })
  })

  test('Reopen #2: partial text remainder ("甲乙余段丙丁" [0,2)) and unreferenced newer source v2 are findable as unfiled_source with exact locator, never disguised as organized records', async () => {
    const space = createSyntheticSpace('unfiled-remainder')
    // Case A: partial text source where only [0, 2) ("甲乙") is referenced by a partial record
    const splitSrcId = randomUUID()
    space.addSource({
      sourceId: splitSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '甲乙余段丙丁' },
    })
    const partialRec = space.createRecord({
      kind: 'note',
      filing: 'partial',
      body: '已拆前段记录',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: splitSrcId, version: 1, locator: { kind: 'text', start: 0, end: 2 } }],
    })

    // Case B: record only pins v1, while v2 has unique newer text never referenced by any record
    const derivedSrcId = randomUUID()
    space.addSource({
      sourceId: derivedSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-21T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '旧版固定文本V1' },
    })
    space.addSource({
      sourceId: derivedSrcId,
      version: 2,
      parentVersion: 1,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '新版独有文本V2' },
    })
    const pinnedV1Rec = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      filing: 'archived',
      body: 'E-301 仅引v1记录',
      occurred: { precision: 'day', localDate: '2026-12-21' },
      sourceRefs: [{ sourceId: derivedSrcId, version: 1 }],
    })

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })

    // Searching "余段丙丁" finds the unfiled source remainder with exact [2, 6) locator — NEVER disguised as partialRec!
    const remSmart = await service.search({ query: '余段丙丁', mode: 'smart' })
    const remLiteral = await service.search({ query: '余段丙丁', mode: 'literal' })
    for (const res of [remSmart, remLiteral]) {
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.kind).toBe('unfiled_source')
      expect(res.items[0]?.id).toBe(splitSrcId)
      expect(res.items[0]?.version).toBe(1)
      expect(res.items[0]?.id).not.toBe(partialRec.recordId)
      expect(res.items[0]?.sourceRefs).toEqual([
        { sourceId: splitSrcId, version: 1, locator: { kind: 'text', start: 2, end: 6 } },
      ])
      expect(res.distinctRunCount).toBe(0)
    }

    // Searching already-split "甲乙" hits ONLY partialRec (no spurious unfiled duplicate!)
    const headHit = await service.search({ query: '甲乙', mode: 'literal' })
    expect(headHit.items.map((i) => i.id)).toEqual([partialRec.recordId])

    // Searching v2-only text finds unreferenced v2 as unfiled_source — NEVER disguised as pinnedV1Rec!
    const v2Smart = await service.search({ query: '新版独有文本V2', mode: 'smart' })
    const v2Literal = await service.search({ query: '新版独有文本V2', mode: 'literal' })
    for (const res of [v2Smart, v2Literal]) {
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.kind).toBe('unfiled_source')
      expect(res.items[0]?.id).toBe(derivedSrcId)
      expect(res.items[0]?.version).toBe(2)
      expect(res.items[0]?.id).not.toBe(pinnedV1Rec.recordId)
      expect(res.items[0]?.sourceRefs).toEqual([{ sourceId: derivedSrcId, version: 2 }])
      expect(res.distinctRunCount).toBe(0)
    }
  })

  test('Reopen #3: cross-day return/measurement/observation/note events preserve their exact kinds, crossDayReturnCount=1, and distinctRunCount never inflates', async () => {
    const space = createSyntheticSpace('cross-day-kinds')
    const exp = space.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-401 跨日四类事件测试',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })
    space.patchRecord(exp.recordId, {
      baseVersion: 1,
      changes: {
        event: { kind: 'return', occurred: { precision: 'day', localDate: '2026-12-23' }, body: '次日回传谱图' },
      },
    })
    space.patchRecord(exp.recordId, {
      baseVersion: 2,
      changes: {
        event: { kind: 'measurement', occurred: { precision: 'day', localDate: '2026-12-23' }, body: '次日补充测量' },
      },
    })
    space.patchRecord(exp.recordId, {
      baseVersion: 3,
      changes: {
        event: { kind: 'observation', occurred: { precision: 'day', localDate: '2026-12-23' }, body: '次日继续观察' },
      },
    })
    space.patchRecord(exp.recordId, {
      baseVersion: 4,
      changes: {
        event: { kind: 'note', occurred: { precision: 'day', localDate: '2026-12-23' }, body: '次日无附件补记' },
      },
    })

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    const cal = await service.getCalendar({ from: '2026-12-01', to: '2026-12-31' })
    const day23 = cal.entriesByDate['2026-12-23'] ?? []
    expect(day23).toHaveLength(4)
    expect(day23.map((e) => e.entryKind).sort()).toEqual([
      'measurement',
      'note',
      'observation',
      'return_event',
    ])
    for (const entry of day23) {
      expect(entry.isCrossDayEvent).toBe(true)
      expect(entry.countsAsRun).toBe(false)
      expect(entry.originRecordId).toBe(exp.recordId)
      expect(entry.originDate).toBe('2026-12-22')
    }
    expect(cal.daySummaries['2026-12-23']?.crossDayReturnCount).toBe(1)
    expect(cal.daySummaries['2026-12-23']?.distinctRunCount).toBe(0)
    expect(cal.daySummaries['2026-12-22']?.distinctRunCount).toBe(1)
    expect(cal.distinctRunCount).toBe(1)
  })

  test('Reopen #4: filters.tag strictly matches kind="tag" (rejects same-name folder/project/series), and undated records are retrievable by entry time without inventing occurred date', async () => {
    const space = createSyntheticSpace('tag-and-undated')
    const recFolder = space.createRecord({ kind: 'note', body: '同名普通目录记录', occurred: { precision: 'day', localDate: '2026-12-22' } })
    const recProject = space.createRecord({ kind: 'note', body: '同名项目记录', occurred: { precision: 'day', localDate: '2026-12-22' } })
    const recSeries = space.createRecord({ kind: 'note', body: '同名系列记录', occurred: { precision: 'day', localDate: '2026-12-22' } })
    const recTag = space.createRecord({ kind: 'note', body: '同名标签记录', occurred: { precision: 'day', localDate: '2026-12-22' } })
    // Unknown occurred date record (entered on 2026-12-22 via space synthetic clock!)
    const recUndated = space.createRecord({
      kind: 'note',
      body: '历史无发生日手记',
      occurred: { precision: 'unknown', localDate: null },
    })
    const entryDate = space.records.get(recUndated.recordId)!.createdAt.slice(0, 10)

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    const fFolder = await service.mutateFolder({ action: 'create', kind: 'folder', label: '电化学' })
    const fProject = await service.mutateFolder({ action: 'create', kind: 'project', label: '电化学' })
    const fSeries = await service.mutateFolder({ action: 'create', kind: 'series', label: '电化学' })
    const fTag = await service.mutateFolder({ action: 'create', kind: 'tag', label: '电化学' })
    await service.mutateFolder({ action: 'link', id: fFolder.id, baseVersion: 1, recordIds: [recFolder.recordId] })
    await service.mutateFolder({ action: 'link', id: fProject.id, baseVersion: 1, recordIds: [recProject.recordId] })
    await service.mutateFolder({ action: 'link', id: fSeries.id, baseVersion: 1, recordIds: [recSeries.recordId] })
    await service.mutateFolder({ action: 'link', id: fTag.id, baseVersion: 1, recordIds: [recTag.recordId] })

    // filters.tag AND smart #电化学 MUST hit ONLY recTag, NEVER same-name folder/project/series!
    const byFilter = await service.search({ query: '', filters: { tag: '电化学' } })
    expect(byFilter.items.map((i) => i.id)).toEqual([recTag.recordId])
    const byHash = await service.search({ query: '#电化学', mode: 'smart' })
    expect(byHash.items.map((i) => i.id)).toEqual([recTag.recordId])

    // Undated record is retrievable by entry date via dateFrom/dateTo AND query without EVER fabricating occurred!
    const byEntryRange = await service.search({
      query: '历史无发生日手记',
      filters: { dateFrom: entryDate, dateTo: entryDate },
    })
    expect(byEntryRange.items).toHaveLength(1)
    expect(byEntryRange.items[0]?.id).toBe(recUndated.recordId)
    expect(byEntryRange.items[0]?.occurred).toEqual({ precision: 'unknown', localDate: null })

    const byEntryQuery = await service.search({ query: entryDate, mode: 'smart' })
    const undatedHit = byEntryQuery.items.find((i) => i.id === recUndated.recordId)
    expect(undatedHit).toBeDefined()
    expect(undatedHit?.occurred).toEqual({ precision: 'unknown', localDate: null })
    expect(undatedHit?.matchReason).toContain('录入时间')

    // Calendar still NEVER places undated record into any calendar day bucket!
    const cal = await service.getCalendar({ from: '2026-12-01', to: '2026-12-31' })
    expect(cal.undatedItems.some((u) => u.recordId === recUndated.recordId)).toBe(true)
    for (const entries of Object.values(cal.entriesByDate)) {
      expect(entries.some((e) => e.recordId === recUndated.recordId)).toBe(false)
    }
  })

  test('Independent #1: real A05 Failure shape ({ status, message, details } without .code) maps cleanly on move step-2, preserves conflict details, and NEVER leaks details on 401/403', async () => {
    // Exact mirror of server/src/identity/service.ts Failure class (NO .code property!)
    class A05StyleFailure extends Error {
      status: number
      details?: object
      constructor(status: number, code: string, details?: object) {
        super(code)
        this.status = status
        if (details) this.details = details
      }
    }

    const cases: readonly {
      readonly label: string
      readonly thrown: Error
      readonly expectStatus: number
      readonly expectCode: string
      readonly expectNoDetails: boolean
      readonly expectConflictDetailKey?: string
    }[] = [
      {
        label: '409 VERSION_CONFLICT',
        thrown: new A05StyleFailure(409, 'VERSION_CONFLICT', {
          targetId: '00000000-0000-4000-8000-000000000099',
          baseVersion: 2,
          currentVersion: 3,
          base: null,
          current: { version: 3 },
        }),
        expectStatus: 409,
        expectCode: 'VERSION_CONFLICT',
        expectNoDetails: false,
        expectConflictDetailKey: 'currentVersion',
      },
      {
        label: '409 STALE_PREVIEW',
        thrown: new A05StyleFailure(409, 'STALE_PREVIEW', { changed: true }),
        expectStatus: 409,
        expectCode: 'STALE_PREVIEW',
        expectNoDetails: false,
      },
      {
        label: '401 SESSION_EXPIRED (MUST strip details & linkedTargetFolder!)',
        thrown: new A05StyleFailure(401, 'SESSION_EXPIRED', { internal: 'never-leak' }),
        expectStatus: 401,
        expectCode: 'SESSION_EXPIRED',
        expectNoDetails: true,
      },
      {
        label: '403 FORBIDDEN (MUST strip details & linkedTargetFolder!)',
        thrown: new A05StyleFailure(403, 'FORBIDDEN', { internal: 'never-leak' }),
        expectStatus: 403,
        expectCode: 'FORBIDDEN',
        expectNoDetails: true,
      },
      {
        label: '404 NOT_FOUND',
        thrown: new A05StyleFailure(404, 'NOT_FOUND'),
        expectStatus: 404,
        expectCode: 'NOT_FOUND',
        expectNoDetails: false,
      },
      {
        label: 'Untrusted internal error falls closed to 503',
        thrown: new Error('ECONNRESET postgres://secret@internal'),
        expectStatus: 503,
        expectCode: 'TEMPORARY_FAILURE',
        expectNoDetails: false,
      },
    ]

    for (const tc of cases) {
      const space = createSyntheticSpace(`failure-${tc.label}`)
      const rec = space.createRecord({ kind: 'note', body: '移动错误映射记录' })
      const baseService = createCatalogService({ catalog: space.catalogPort })
      const fFrom = await baseService.mutateFolder({ action: 'create', kind: 'folder', label: '原目录' })
      const fTo = await baseService.mutateFolder({ action: 'create', kind: 'folder', label: '目标目录' })
      const fFromLinked = await baseService.mutateFolder({
        action: 'link',
        id: fFrom.id,
        baseVersion: 1,
        recordIds: [rec.recordId],
      })

      let step = 0
      const failingPort: CatalogPort = {
        ...space.catalogPort,
        async mutate(cmd) {
          step += 1
          if (step === 2 && cmd.action === 'unlink') {
            throw tc.thrown
          }
          return space.catalogPort.mutate(cmd)
        },
      }
      const svc = createCatalogService({ catalog: failingPort })
      let caught: unknown
      try {
        await svc.moveRecordBetweenFolders({
          recordId: rec.recordId,
          fromFolderId: fFrom.id,
          fromBaseVersion: fFromLinked.version,
          toFolderId: fTo.id,
          toBaseVersion: fTo.version,
        })
      } catch (err) {
        caught = err
      }
      expect(caught, tc.label).toBeInstanceOf(CatalogFeatureError)
      const cErr = caught as CatalogFeatureError
      expect(cErr.status, tc.label).toBe(tc.expectStatus)
      expect(cErr.code, tc.label).toBe(tc.expectCode)
      if (tc.expectNoDetails) {
        expect(cErr.details, `${tc.label} must NOT leak details or linkedTargetFolder`).toBeUndefined()
      } else {
        expect(cErr.details, tc.label).toMatchObject({
          stage: 'unlink_source',
          recordId: rec.recordId,
        })
        if (tc.expectConflictDetailKey) {
          expect((cErr.details as Record<string, unknown>)[tc.expectConflictDetailKey]).toBe(3)
        }
      }
    }
  })

  test('Independent #2: default smart search finds filenames containing dates and "#" ("2026-12-23.png", "scan-2026-12-23.png", "out#2.png") without mistaking them for filters', async () => {
    const space = createSyntheticSpace('smart-filenames')
    const fileNames = ['2026-12-23.png', 'scan-2026-12-23.png', 'out#2.png'] as const
    const sourceIds: Record<string, string> = {}
    for (const name of fileNames) {
      const sid = randomUUID()
      const lf = randomUUID()
      sourceIds[name] = sid
      // Intentionally give createdAt = 2026-12-20 (DIFFERENT from 2026-12-23 in the filename!)
      space.addSource({
        sourceId: sid,
        version: 1,
        parentVersion: null,
        createdAt: '2026-12-20T09:00:00.000Z',
        note: null,
        files: [{ localFileId: lf, fileId: randomUUID(), state: 'verified' }],
        source: {
          kind: 'managed',
          files: [{ localFileId: lf, name, mediaType: 'image/png', bytes: 1024, sha256: 'a'.repeat(64) }],
        },
      })
    }

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    for (const name of fileNames) {
      const smartRes = await service.search({ query: name }) // default mode = 'smart'
      const literalRes = await service.search({ query: name, mode: 'literal' })
      expect(smartRes.parsedChips, `${name} should emit 0 auto-parsed filter chips`).toEqual([])
      expect(smartRes.items[0]?.id, `smart #1 for ${name}`).toBe(sourceIds[name])
      expect(smartRes.items[0]?.matchKind, `smart matchKind for ${name}`).toBe('filename')
      expect(
        smartRes.items.map((i) => i.id),
        `smart and literal parity for ${name}`,
      ).toEqual(literalRes.items.map((i) => i.id))
      if (name !== '2026-12-23.png') {
        expect(smartRes.items, `exact unique hit for ${name}`).toHaveLength(1)
      }
    }

    // Isolated 1-file check: each of the 3 filenames returns count=1 in BOTH smart and literal!
    for (const name of fileNames) {
      const iso = createSyntheticSpace(`iso-${name}`)
      const sid = randomUUID()
      const lf = randomUUID()
      iso.addSource({
        sourceId: sid,
        version: 1,
        parentVersion: null,
        createdAt: '2026-12-20T09:00:00.000Z',
        note: null,
        files: [{ localFileId: lf, fileId: randomUUID(), state: 'verified' }],
        source: {
          kind: 'managed',
          files: [{ localFileId: lf, name, mediaType: 'image/png', bytes: 1024, sha256: 'a'.repeat(64) }],
        },
      })
      const isoSvc = createCatalogService({ catalog: iso.catalogPort, sources: iso.sourcePort })
      const smartOne = await isoSvc.search({ query: name })
      const literalOne = await isoSvc.search({ query: name, mode: 'literal' })
      expect(smartOne.items.map((i) => i.id)).toEqual([sid])
      expect(literalOne.items.map((i) => i.id)).toEqual([sid])
    }

    // Standalone date and standalone #tag still work in smart mode!
    const tagFolder = await service.mutateFolder({ action: 'create', kind: 'tag', label: '核磁' })
    const rec = space.createRecord({
      kind: 'note',
      body: '独立标签与日期对照',
      occurred: { precision: 'day', localDate: '2026-12-23' },
    })
    await service.mutateFolder({ action: 'link', id: tagFolder.id, baseVersion: 1, recordIds: [rec.recordId] })
    const standaloneRes = await service.search({ query: '2026-12-23 #核磁', mode: 'smart' })
    expect(standaloneRes.parsedChips.some((c) => c.kind === 'date_range')).toBe(true)
    expect(standaloneRes.parsedChips.some((c) => c.kind === 'tag' && c.value === '核磁')).toBe(true)
    expect(standaloneRes.items.map((i) => i.id)).toEqual([rec.recordId])
  })

  test('Adversarial P1-1 & P2-1/2/3: throwing getters, code-vs-message spoofing, unallowlisted details stripped, multi-page managed remainder promotion, bracketed date filenames, fullwidth-space pH, and undated entry-time after dated event', async () => {
    // P1-1: throwing err.name, throwing CatalogFeatureError.details, OPERATION_REUSED + message spoofing, arbitrary details stripped
    const space = createSyntheticSpace('adv-p1-p2')
    const rec = space.createRecord({ kind: 'note', body: '对抗验证记录' })
    const baseSvc = createCatalogService({ catalog: space.catalogPort })
    const f1 = await baseSvc.mutateFolder({ action: 'create', kind: 'folder', label: '源A' })
    const f2 = await baseSvc.mutateFolder({ action: 'create', kind: 'folder', label: '目标B' })
    const f1L = await baseSvc.mutateFolder({ action: 'link', id: f1.id, baseVersion: 1, recordIds: [rec.recordId] })

    const poisonedErrors: readonly { readonly err: unknown, readonly status: number, readonly code: string }[] = [
      {
        err: {
          get name() {
            throw new Error('bomb-name')
          },
          status: 409,
          message: 'VERSION_CONFLICT',
        },
        status: 409,
        code: 'VERSION_CONFLICT',
      },
      {
        err: new CatalogFeatureError(409, 'VERSION_CONFLICT', {
          get currentVersion() {
            throw new Error('bomb-details')
          },
        }),
        status: 409,
        code: 'VERSION_CONFLICT',
      },
      {
        err: {
          status: 409,
          code: 'OPERATION_REUSED',
          message: 'VERSION_CONFLICT',
          details: { sql: 'SELECT secret' },
        },
        status: 503,
        code: 'TEMPORARY_FAILURE',
      },
    ]

    for (const item of poisonedErrors) {
      const s2 = createSyntheticSpace('adv-p1-case')
      const r2 = s2.createRecord({ kind: 'note', body: 'case' })
      const svc0 = createCatalogService({ catalog: s2.catalogPort })
      const a = await svc0.mutateFolder({ action: 'create', kind: 'folder', label: 'A' })
      const b = await svc0.mutateFolder({ action: 'create', kind: 'folder', label: 'B' })
      const aL = await svc0.mutateFolder({ action: 'link', id: a.id, baseVersion: 1, recordIds: [r2.recordId] })
      let step = 0
      const p: CatalogPort = {
        ...s2.catalogPort,
        async mutate(cmd) {
          step += 1
          if (step === 2) throw item.err
          return s2.catalogPort.mutate(cmd)
        },
      }
      const svc = createCatalogService({ catalog: p })
      await expect(
        svc.moveRecordBetweenFolders({
          recordId: r2.recordId,
          fromFolderId: a.id,
          fromBaseVersion: aL.version,
          toFolderId: b.id,
          toBaseVersion: b.version,
        }),
      ).rejects.toMatchObject({ status: item.status, code: item.code })
    }

    // Unallowlisted detail key `sql` MUST be stripped even on genuine 409 VERSION_CONFLICT
    let stepSql = 0
    const sqlLeakPort: CatalogPort = {
      ...space.catalogPort,
      async mutate(cmd) {
        stepSql += 1
        if (stepSql === 2) {
          const e = Object.assign(new Error('VERSION_CONFLICT'), {
            status: 409,
            details: { currentVersion: 5, sql: 'SELECT * FROM secrets' },
          })
          throw e
        }
        return space.catalogPort.mutate(cmd)
      },
    }
    const sqlSvc = createCatalogService({ catalog: sqlLeakPort })
    let sqlCaught: unknown
    try {
      await sqlSvc.moveRecordBetweenFolders({
        recordId: rec.recordId,
        fromFolderId: f1.id,
        fromBaseVersion: f1L.version,
        toFolderId: f2.id,
        toBaseVersion: f2.version,
      })
    } catch (e) {
      sqlCaught = e
    }
    expect(sqlCaught).toBeInstanceOf(CatalogFeatureError)
    const d = (sqlCaught as CatalogFeatureError).details as Record<string, unknown>
    expect(d.currentVersion).toBe(5)
    expect(d.sql).toBeUndefined()

    // P2-1: multi-page managed partial remainder promotes matched page 3 filename/label/sourceRefs[0]
    const mpSpace = createSyntheticSpace('mp-page3')
    const mpSid = randomUUID()
    const l1 = randomUUID()
    const l2 = randomUUID()
    const l3 = randomUUID()
    mpSpace.addSource({
      sourceId: mpSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-20T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: l1, fileId: randomUUID(), state: 'verified' },
        { localFileId: l2, fileId: randomUUID(), state: 'verified' },
        { localFileId: l3, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: l1, name: 'p1.png', mediaType: 'image/png', bytes: 100, sha256: '1'.repeat(64) },
          { localFileId: l2, name: 'scan(2026-12-23).png', mediaType: 'image/png', bytes: 100, sha256: '2'.repeat(64) },
          { localFileId: l3, name: 'plate-3.png', mediaType: 'image/png', bytes: 100, sha256: '3'.repeat(64) },
        ],
      },
    })
    mpSpace.createRecord({
      kind: 'note',
      body: '只引第1页',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: mpSid, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const mpSvc = createCatalogService({ catalog: mpSpace.catalogPort, sources: mpSpace.sourcePort })
    const p3Hit = await mpSvc.search({ query: 'plate-3.png' })
    expect(p3Hit.items).toHaveLength(1)
    expect(p3Hit.items[0]?.filename).toBe('plate-3.png')
    expect(p3Hit.items[0]?.label).toBe('plate-3.png')
    expect(p3Hit.items[0]?.sourceRefs?.[0]).toEqual({
      sourceId: mpSid,
      version: 1,
      locator: { kind: 'page', page: 3 },
    })

    // P2-2: bracketed date filename "scan(2026-12-23).png" stays intact, AND fullwidth-space before pH does not fuse terms!
    const bracketHit = await mpSvc.search({ query: 'scan(2026-12-23).png' })
    expect(bracketHit.parsedChips).toEqual([])
    expect(bracketHit.items).toHaveLength(1)
    expect(bracketHit.items[0]?.filename).toBe('scan(2026-12-23).png')

    mpSpace.createRecord({
      kind: 'note',
      body: '苹果酸体系 pH 2.5 观察到气泡',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })
    const fwPh = await mpSvc.search({ query: '苹果酸\u3000pH 2.5 气泡', mode: 'smart' })
    expect(fwPh.items).toHaveLength(1)

    // P2-3: undated record STILL retrievable by entry date even after appending a dated follow-up event!
    const undated = mpSpace.createRecord({
      kind: 'note',
      body: '未知日期但有后续回传',
      occurred: { precision: 'unknown', localDate: null },
    })
    const undatedEntryDate = mpSpace.records.get(undated.recordId)!.createdAt.slice(0, 10)
    mpSpace.patchRecord(undated.recordId, {
      baseVersion: 1,
      changes: {
        event: {
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-29' },
          body: '后续回传结果',
        },
      },
    })
    const byEntryAfterEvent = await mpSvc.search({
      query: '未知日期但有后续回传',
      filters: { dateFrom: undatedEntryDate, dateTo: undatedEntryDate },
    })
    expect(byEntryAfterEvent.items.map((i) => i.id)).toEqual([undated.recordId])
    expect(byEntryAfterEvent.items[0]?.occurred).toEqual({ precision: 'unknown', localDate: null })
  })

  test('85a7ef6 #2: dual-image source [A.png, B.png] returns exact matched filename B.png BOTH unlinked AND linked (whole-source ref without locator) and keeps page-scoped locators strictly isolated', async () => {
    // Part 1: Unlinked (unfiled) dual-image source [A.png, B.png]
    const unlinkedSpace = createSyntheticSpace('dual-img-unlinked')
    const sid1 = randomUUID()
    const lfA = randomUUID()
    const lfB = randomUUID()
    unlinkedSpace.addSource({
      sourceId: sid1,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: lfA, fileId: randomUUID(), state: 'verified' },
        { localFileId: lfB, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: lfA, name: 'A.png', mediaType: 'image/png', bytes: 100, sha256: 'a'.repeat(64) },
          { localFileId: lfB, name: 'B.png', mediaType: 'image/png', bytes: 100, sha256: 'b'.repeat(64) },
        ],
      },
    })
    const unlinkedSvc = createCatalogService({ catalog: unlinkedSpace.catalogPort, sources: unlinkedSpace.sourcePort })
    for (const mode of ['smart', 'literal'] as const) {
      const hitB = await unlinkedSvc.search({ query: 'B.png', mode })
      expect(hitB.items).toHaveLength(1)
      expect(hitB.items[0]?.kind).toBe('unfiled_source')
      expect(hitB.items[0]?.matchKind).toBe('filename')
      expect(hitB.items[0]?.matchReason).toContain('B.png')
      expect(hitB.items[0]?.filename).toBe('B.png')
      expect(hitB.items[0]?.label).toBe('B.png')
      expect(hitB.items[0]?.snippet).toContain('B.png')
      expect(hitB.items[0]?.snippet).not.toContain('A.png')
      expect(hitB.items[0]?.sourceRefs).toEqual([{ sourceId: sid1, version: 1, locator: { kind: 'page', page: 2 } }])

      const hitA = await unlinkedSvc.search({ query: 'A.png', mode })
      expect(hitA.items).toHaveLength(1)
      expect(hitA.items[0]?.filename).toBe('A.png')
      expect(hitA.items[0]?.label).toBe('A.png')
      expect(hitA.items[0]?.sourceRefs).toEqual([{ sourceId: sid1, version: 1, locator: { kind: 'page', page: 1 } }])
    }

    // Part 2: Linked record with whole-source ref [{ sourceId, version: 1 }] (NO locator)
    const linkedSpace = createSyntheticSpace('dual-img-linked')
    const sid2 = randomUUID()
    const lf2A = randomUUID()
    const lf2B = randomUUID()
    linkedSpace.addSource({
      sourceId: sid2,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: lf2A, fileId: randomUUID(), state: 'verified' },
        { localFileId: lf2B, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: lf2A, name: 'A.png', mediaType: 'image/png', bytes: 100, sha256: 'a'.repeat(64) },
          { localFileId: lf2B, name: 'B.png', mediaType: 'image/png', bytes: 100, sha256: 'b'.repeat(64) },
        ],
      },
    })
    const linkedRec = linkedSpace.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      body: 'E-501 双图整件关联记录',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: sid2, version: 1 }],
    })
    const linkedSvc = createCatalogService({ catalog: linkedSpace.catalogPort, sources: linkedSpace.sourcePort })
    for (const mode of ['smart', 'literal'] as const) {
      const hitB = await linkedSvc.search({ query: 'B.png', mode })
      expect(hitB.items).toHaveLength(1)
      expect(hitB.items[0]?.id).toBe(linkedRec.recordId)
      expect(hitB.items[0]?.matchKind).toBe('filename')
      expect(hitB.items[0]?.matchReason).toContain('B.png')
      expect(hitB.items[0]?.filename).toBe('B.png')
      // Whole-source ref preserved untouched without fabricating a locator or altering order
      expect(hitB.items[0]?.sourceRefs).toEqual([{ sourceId: sid2, version: 1 }])

      const hitA = await linkedSvc.search({ query: 'A.png', mode })
      expect(hitA.items).toHaveLength(1)
      expect(hitA.items[0]?.id).toBe(linkedRec.recordId)
      expect(hitA.items[0]?.filename).toBe('A.png')
    }

    // Part 3: Page-scoped locators MUST NEVER cross pages (page 1 -> A.png only, page 2 -> B.png only)
    const pagedSpace = createSyntheticSpace('dual-img-paged')
    const sid3 = randomUUID()
    const lf3A = randomUUID()
    const lf3B = randomUUID()
    pagedSpace.addSource({
      sourceId: sid3,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: lf3A, fileId: randomUUID(), state: 'verified' },
        { localFileId: lf3B, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: lf3A, name: 'A.png', mediaType: 'image/png', bytes: 100, sha256: 'a'.repeat(64) },
          { localFileId: lf3B, name: 'B.png', mediaType: 'image/png', bytes: 100, sha256: 'b'.repeat(64) },
        ],
      },
    })
    const recPage1 = pagedSpace.createRecord({
      kind: 'note',
      body: '仅关联第一页A图',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: sid3, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const pagedSvc = createCatalogService({ catalog: pagedSpace.catalogPort, sources: pagedSpace.sourcePort })

    // Only page 1 is linked -> searching B.png MUST NOT hit recPage1; hits ONLY unfiled page 2 remainder!
    const onlyPage2Rem = await pagedSvc.search({ query: 'B.png' })
    expect(onlyPage2Rem.items).toHaveLength(1)
    expect(onlyPage2Rem.items[0]?.kind).toBe('unfiled_source')
    expect(onlyPage2Rem.items[0]?.id).toBe(sid3)
    expect(onlyPage2Rem.items[0]?.filename).toBe('B.png')
    expect(onlyPage2Rem.items[0]?.sourceRefs).toEqual([{ sourceId: sid3, version: 1, locator: { kind: 'page', page: 2 } }])

    // Now link page 2 to a second record -> B.png hits ONLY recPage2 (with filename B.png), A.png hits ONLY recPage1 (with filename A.png)!
    const recPage2 = pagedSpace.createRecord({
      kind: 'note',
      body: '仅关联第二页B图',
      occurred: { precision: 'day', localDate: '2026-12-22' },
      sourceRefs: [{ sourceId: sid3, version: 1, locator: { kind: 'page', page: 2 } }],
    })
    const bPaged = await pagedSvc.search({ query: 'B.png' })
    expect(bPaged.items.map((i) => i.id)).toEqual([recPage2.recordId])
    expect(bPaged.items[0]?.filename).toBe('B.png')
    expect(bPaged.items[0]?.sourceRefs).toEqual([{ sourceId: sid3, version: 1, locator: { kind: 'page', page: 2 } }])

    const aPaged = await pagedSvc.search({ query: 'A.png' })
    expect(aPaged.items.map((i) => i.id)).toEqual([recPage1.recordId])
    expect(aPaged.items[0]?.filename).toBe('A.png')
    expect(aPaged.items[0]?.sourceRefs).toEqual([{ sourceId: sid3, version: 1, locator: { kind: 'page', page: 1 } }])

    // Filter-only / body search on recPage2 ALSO reports B.png (never defaults to page 1 A.png!)
    const bodyPage2 = await pagedSvc.search({ query: '仅关联第二页B图' })
    expect(bodyPage2.items[0]?.filename).toBe('B.png')
  })

  test('Real K3 split remainder ("甲段🧪乙段剩余", parent filing=partial whole source + [0,2) [2,5) children -> [5,7)) and all counterexamples (unsplit, archived whole, 100% split, undo split, manual partial without children, nested split, managed page split, historical v1 split)', async () => {
    const space = createSyntheticSpace('k3-real-split')
    const text = '甲段🧪乙段剩余' // 7 code points: 0:甲 1:段 2:🧪 3:乙 4:段 5:剩 6:余
    const srcId = randomUUID()
    space.addSource({
      sourceId: srcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const wholeRef: SourceRef = { sourceId: srcId, version: 1 }
    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })

    // 1. Before split: parent note holds whole source with filing='unfiled' -> NOT an unfiled_source remainder
    const parent = space.createRecord({
      kind: 'note',
      sourceRefs: [wholeRef],
    })
    expect(space.records.get(parent.recordId)?.filing).toBe('unfiled')
    const beforeSplitUnfiled = await service.search({
      query: '剩余',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(beforeSplitUnfiled.items).toEqual([])
    const beforeSplitAll = await service.search({ query: '剩余', mode: 'literal' })
    expect(beforeSplitAll.items.map((i) => i.id)).toEqual([parent.recordId])

    // 2. Real K3 split (exact mirror of tests/core/organization.pg.ts:73-100):
    //    parent retains whole sourceRefs & becomes filing='partial';
    //    two observation children take code-point ranges [0,2) and [2,5) with relatedIds=[parent.recordId].
    const splitRes = space.executeCommand({
      action: 'split',
      targets: [{ id: parent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ ...wholeRef, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ ...wholeRef, locator: { kind: 'text', start: 2, end: 5 } }] },
      ],
    })
    expect(splitRes.items).toHaveLength(3)
    expect(space.records.get(parent.recordId)).toMatchObject({
      filing: 'partial',
      sourceRefs: [wholeRef],
    })

    // Exact PG repro query: returns unfiled_source with code-point locator [5, 7) ("剩余")!
    for (const mode of ['literal', 'smart'] as const) {
      const rem = await service.search({
        query: '剩余',
        mode,
        filters: { kinds: ['unfiled_source'] },
      })
      expect(rem.items, `mode=${mode}`).toHaveLength(1)
      expect(rem.items[0]).toMatchObject({
        kind: 'unfiled_source',
        id: srcId,
        version: 1,
        filing: 'unfiled',
        snippet: '剩余',
        sourceRefs: [{ sourceId: srcId, version: 1, locator: { kind: 'text', start: 5, end: 7 } }],
      })
      expect(rem.distinctRunCount).toBe(0)
    }

    // Also discoverable via unfiledOnly (parent is filing='partial', remainder is filing='unfiled')
    const unfiledOnlyRem = await service.search({
      query: '剩余',
      mode: 'literal',
      filters: { unfiledOnly: true },
    })
    expect(unfiledOnlyRem.items.map((i) => ({ kind: i.kind, id: i.id }))).toEqual([
      { kind: 'unfiled_source', id: srcId },
    ])

    // Already-covered ranges ("甲段" [0,2) and "🧪乙段" [2,5)) MUST NOT appear as unfiled_source!
    for (const coveredTerm of ['甲段', '🧪乙段']) {
      const coveredProbe = await service.search({
        query: coveredTerm,
        mode: 'literal',
        filters: { kinds: ['unfiled_source'] },
      })
      expect(coveredProbe.items, `covered term ${coveredTerm}`).toEqual([])
    }

    // 3. Undo the top-level split (exact mirror of tests/core/organization.pg.ts:95-100):
    //    parent reverts to filing='unfiled' (whole source), children become filing='archived' -> NO ghost remainder!
    const topImpact = space.getUndoImpact(splitRes.items[0]!.revisionId)
    expect(topImpact.summary.blocked).toBeNull()
    expect(topImpact.summary.compensationRequired).toBe(false)
    space.undoRevision(splitRes.items[0]!.revisionId, {
      baseVersion: 2,
      reason: '重新整理',
      preview: topImpact.summary.preview,
    })
    expect(space.records.get(parent.recordId)?.filing).toBe('unfiled')
    expect(space.records.get(splitRes.items[1]!.recordId)?.filing).toBe('archived')
    expect(space.records.get(splitRes.items[2]!.recordId)?.filing).toBe('archived')
    const afterTopUndo = await service.search({
      query: '剩余',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(afterTopUndo.items).toEqual([])

    // 4. Nested split: further split child2 ([2,5)) into [2,3) ("🧪") -> uncovered expands to [3,7) ("乙段剩余");
    //    undoing nested split reverts child2 to filing='unfiled' covering [2,5), returning remainder to [5,7) ("剩余")!
    const nestedSpace = createSyntheticSpace('k3-nested-split')
    const nestedSrcId = randomUUID()
    nestedSpace.addSource({
      sourceId: nestedSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const nestedWholeRef: SourceRef = { sourceId: nestedSrcId, version: 1 }
    const nestedParent = nestedSpace.createRecord({ kind: 'note', sourceRefs: [nestedWholeRef] })
    const nestedTopSplit = nestedSpace.executeCommand({
      action: 'split',
      targets: [{ id: nestedParent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ ...nestedWholeRef, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ ...nestedWholeRef, locator: { kind: 'text', start: 2, end: 5 } }] },
      ],
    })
    const child2Id = nestedTopSplit.items[2]!.recordId
    const nestedSplit = nestedSpace.executeCommand({
      action: 'split',
      targets: [{ id: child2Id, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ ...nestedWholeRef, locator: { kind: 'text', start: 2, end: 3 } }] },
      ],
    })
    const nestedSvc = createCatalogService({ catalog: nestedSpace.catalogPort, sources: nestedSpace.sourcePort })
    const nestedRem = await nestedSvc.search({
      query: '乙段剩余',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(nestedRem.items).toHaveLength(1)
    expect(nestedRem.items[0]?.sourceRefs).toEqual([
      { sourceId: nestedSrcId, version: 1, locator: { kind: 'text', start: 3, end: 7 } },
    ])

    const nestedImpact = nestedSpace.getUndoImpact(nestedSplit.items[0]!.revisionId)
    nestedSpace.undoRevision(nestedSplit.items[0]!.revisionId, {
      baseVersion: 2,
      reason: '撤销子拆分',
      preview: nestedImpact.summary.preview,
    })
    const afterNestedUndo = await nestedSvc.search({
      query: '剩余',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(afterNestedUndo.items).toHaveLength(1)
    expect(afterNestedUndo.items[0]?.sourceRefs).toEqual([
      { sourceId: nestedSrcId, version: 1, locator: { kind: 'text', start: 5, end: 7 } },
    ])

    // 5. Counterexample: Organized/archived whole source (even if another record quotes [0,2)) -> NO remainder!
    const archivedSpace = createSyntheticSpace('k3-archived-whole')
    const archSrcId = randomUUID()
    archivedSpace.addSource({
      sourceId: archSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    archivedSpace.createRecord({
      kind: 'experiment',
      execution: 'ended',
      confirmExecution: true,
      filing: 'archived',
      body: 'E-601 已整理整源实验',
      sourceRefs: [{ sourceId: archSrcId, version: 1 }],
    })
    archivedSpace.createRecord({
      kind: 'note',
      body: '引述片段',
      sourceRefs: [{ sourceId: archSrcId, version: 1, locator: { kind: 'text', start: 0, end: 2 } }],
    })
    const archSvc = createCatalogService({ catalog: archivedSpace.catalogPort, sources: archivedSpace.sourcePort })
    expect(
      (await archSvc.search({ query: '剩余', mode: 'literal', filters: { kinds: ['unfiled_source'] } })).items,
    ).toEqual([])

    // 6. Counterexample: 100% split coverage AND manual filing='partial' with zero split children -> NO remainder!
    const fullSplitSpace = createSyntheticSpace('k3-full-and-manual-partial')
    const fullSrcId = randomUUID()
    fullSplitSpace.addSource({
      sourceId: fullSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const fullParent = fullSplitSpace.createRecord({
      kind: 'note',
      sourceRefs: [{ sourceId: fullSrcId, version: 1 }],
    })
    fullSplitSpace.executeCommand({
      action: 'split',
      targets: [{ id: fullParent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: fullSrcId, version: 1, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ sourceId: fullSrcId, version: 1, locator: { kind: 'text', start: 2, end: 5 } }] },
        { kind: 'observation', sourceRefs: [{ sourceId: fullSrcId, version: 1, locator: { kind: 'text', start: 5, end: 7 } }] },
      ],
    })
    const manualPartialSrcId = randomUUID()
    fullSplitSpace.addSource({
      sourceId: manualPartialSrcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '未拆出子段的手动标记正文' },
    })
    fullSplitSpace.createRecord({
      kind: 'note',
      filing: 'partial',
      sourceRefs: [{ sourceId: manualPartialSrcId, version: 1 }],
    })
    const fullSplitSvc = createCatalogService({
      catalog: fullSplitSpace.catalogPort,
      sources: fullSplitSpace.sourcePort,
    })
    expect(
      (await fullSplitSvc.search({ query: '', filters: { kinds: ['unfiled_source'] } })).items,
    ).toEqual([])

    // 7. Multi-page managed K3 split (parent filing=partial whole + child page 1) -> page 2 B.png remainder!
    //    PLUS pinned historical v1 K3 split while v2 exists -> BOTH v1 [5,7) AND v2 unreferenced found!
    const multiSpace = createSyntheticSpace('k3-managed-and-v1-split')
    const imgSid = randomUUID()
    const lfA = randomUUID()
    const lfB = randomUUID()
    multiSpace.addSource({
      sourceId: imgSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: lfA, fileId: randomUUID(), state: 'verified' },
        { localFileId: lfB, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: lfA, name: 'A.png', mediaType: 'image/png', bytes: 100, sha256: 'a'.repeat(64) },
          { localFileId: lfB, name: 'B.png', mediaType: 'image/png', bytes: 100, sha256: 'b'.repeat(64) },
        ],
      },
    })
    const imgParent = multiSpace.createRecord({
      kind: 'note',
      sourceRefs: [{ sourceId: imgSid, version: 1 }],
    })
    multiSpace.executeCommand({
      action: 'split',
      targets: [{ id: imgParent.recordId, baseVersion: 1 }],
      parts: [{ kind: 'observation', sourceRefs: [{ sourceId: imgSid, version: 1, locator: { kind: 'page', page: 1 } }] }],
    })

    const verSid = randomUUID()
    multiSpace.addSource({
      sourceId: verSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-21T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    multiSpace.addSource({
      sourceId: verSid,
      version: 2,
      parentVersion: 1,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: '新版未引用全文V2' },
    })
    const v1Parent = multiSpace.createRecord({
      kind: 'note',
      sourceRefs: [{ sourceId: verSid, version: 1 }],
    })
    multiSpace.executeCommand({
      action: 'split',
      targets: [{ id: v1Parent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: verSid, version: 1, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ sourceId: verSid, version: 1, locator: { kind: 'text', start: 2, end: 5 } }] },
      ],
    })

    const multiSvc = createCatalogService({ catalog: multiSpace.catalogPort, sources: multiSpace.sourcePort })
    const bRem = await multiSvc.search({ query: 'B.png', mode: 'literal', filters: { kinds: ['unfiled_source'] } })
    expect(bRem.items).toHaveLength(1)
    expect(bRem.items[0]?.filename).toBe('B.png')
    expect(bRem.items[0]?.sourceRefs).toEqual([{ sourceId: imgSid, version: 1, locator: { kind: 'page', page: 2 } }])
    expect(
      (await multiSvc.search({ query: 'A.png', mode: 'literal', filters: { kinds: ['unfiled_source'] } })).items,
    ).toEqual([])

    const v1Rem = await multiSvc.search({ query: '剩余', mode: 'literal', filters: { kinds: ['unfiled_source'] } })
    expect(v1Rem.items).toHaveLength(1)
    expect(v1Rem.items[0]).toMatchObject({
      kind: 'unfiled_source',
      id: verSid,
      version: 1,
      sourceRefs: [{ sourceId: verSid, version: 1, locator: { kind: 'text', start: 5, end: 7 } }],
    })
    const v2Unref = await multiSvc.search({
      query: '新版未引用全文V2',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(v2Unref.items).toHaveLength(1)
    expect(v2Unref.items[0]).toMatchObject({ kind: 'unfiled_source', id: verSid, version: 2 })
  })

  test('Sequential port reads (pg@8 single-client safety): zero overlapping queries across all service operations and immediate stop on mid-read abort', async () => {
    const space = createSyntheticSpace('sequential-pg-safe')
    const recIds: string[] = []
    for (let i = 1; i <= 12; i += 1) {
      const sid = randomUUID()
      space.addSource({
        sourceId: sid,
        version: 1,
        parentVersion: null,
        createdAt: '2026-12-20T08:00:00.000Z',
        note: null,
        files: [],
        source: { kind: 'text', text: `顺序读旧版-${i}` },
      })
      space.addSource({
        sourceId: sid,
        version: 2,
        parentVersion: 1,
        createdAt: '2026-12-21T08:00:00.000Z',
        note: null,
        files: [],
        source: { kind: 'text', text: `顺序读新版-${i}` },
      })
      const r = space.createRecord({
        kind: 'note',
        body: `顺序读记录-${i}`,
        occurred: { precision: 'day', localDate: '2026-12-22' },
        sourceRefs: [{ sourceId: sid, version: 1 }],
      })
      recIds.push(r.recordId)
    }

    const baseSvc = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })
    const f1 = await baseSvc.mutateFolder({ action: 'create', kind: 'folder', label: '顺序源目录' })
    const f2 = await baseSvc.mutateFolder({ action: 'create', kind: 'folder', label: '顺序目标目录' })
    const f1L = await baseSvc.mutateFolder({
      action: 'link',
      id: f1.id,
      baseVersion: 1,
      recordIds: [recIds[0]!],
    })

    let inFlight = 0
    let maxInFlight = 0
    let totalPortCalls = 0
    let sourceReadCalls = 0
    let abortOnReadNum: number | null = null
    let activeController: AbortController | null = null

    async function track<T>(fn: () => Promise<T>): Promise<T> {
      inFlight += 1
      totalPortCalls += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        // Yield across a macrotask tick so any concurrent Promise.all call overlaps deterministically!
        await new Promise((resolve) => setTimeout(resolve, 0))
        return await fn()
      } finally {
        inFlight -= 1
      }
    }

    const serialCatalogPort: CatalogPort = {
      list: (q) => track(() => space.catalogPort.list(q)),
      folders: () => track(() => space.catalogPort.folders()),
      mutate: (cmd) => track(() => space.catalogPort.mutate(cmd)),
    }
    const serialSourcePort: SourceCatalogPort = {
      list: (q, s) => track(() => space.sourcePort.list(q, s)),
      read: (key, s) =>
        track(async () => {
          sourceReadCalls += 1
          if (abortOnReadNum !== null && sourceReadCalls === abortOnReadNum) {
            activeController?.abort()
          }
          return space.sourcePort.read(key, s)
        }),
    }

    const service = createCatalogService({ catalog: serialCatalogPort, sources: serialSourcePort })
    await service.listFolders()
    await service.listRecords({})
    await service.getCalendar({ from: '2026-12-01', to: '2026-12-31' })
    const found = await service.search({ query: '顺序读旧版-12', mode: 'literal' })
    expect(found.items).toHaveLength(1)
    await service.moveRecordBetweenFolders({
      recordId: recIds[0]!,
      fromFolderId: f1.id,
      fromBaseVersion: f1L.version,
      toFolderId: f2.id,
      toBaseVersion: f2.version,
    })

    expect(totalPortCalls).toBeGreaterThan(30)
    expect(maxInFlight).toBe(1)

    // Mid-read AbortSignal MUST stop immediately after the 2nd sources.read() without issuing reads 3..12!
    sourceReadCalls = 0
    abortOnReadNum = 2
    activeController = new AbortController()
    await expect(
      service.search({ query: '顺序读旧版-12', mode: 'literal' }, activeController.signal),
    ).rejects.toThrow()
    expect(sourceReadCalls).toBe(2)
    expect(maxInFlight).toBe(1)
  })

  test('Pagination cursor normalizes query/tag consistently across fingerprint, search, and scope.query while strictly rejecting changed criteria', async () => {
    const space = createSyntheticSpace('cursor-query-norm')
    const r1 = space.createRecord({
      kind: 'note',
      body: 'first record entry alpha',
      occurred: { precision: 'day', localDate: '2026-12-22' },
    })
    const r2 = space.createRecord({
      kind: 'note',
      body: 'second record entry beta',
      occurred: { precision: 'day', localDate: '2026-12-23' },
    })
    const service = createCatalogService({
      catalog: space.catalogPort,
      sources: space.sourcePort,
      scopeBinding: 'cursor-norm-scope',
    })
    const tagFolder = await service.mutateFolder({ action: 'create', kind: 'tag', label: '核磁' })
    await service.mutateFolder({
      action: 'link',
      id: tagFolder.id,
      baseVersion: 1,
      recordIds: [r1.recordId, r2.recordId],
    })

    for (const mode of ['smart', 'literal'] as const) {
      // Page 1 with leading/trailing whitespace: returns scope.query === 'record' and non-null nextCursor
      const page1 = await service.search({ query: ' record ', mode, limit: 1 })
      expect(page1.scope.query, `mode=${mode}`).toBe('record')
      expect(page1.totalMatched, `mode=${mode}`).toBe(2)
      expect(page1.items, `mode=${mode}`).toHaveLength(1)
      expect(page1.nextCursor, `mode=${mode}`).not.toBeNull()

      // Continuing with returned scope.query ('record') MUST succeed and return the second distinct item!
      const page2FromScope = await service.search({
        query: page1.scope.query,
        mode,
        limit: 1,
        cursor: page1.nextCursor!,
      })
      expect(page2FromScope.scope.query, `mode=${mode}`).toBe('record')
      expect(page2FromScope.items, `mode=${mode}`).toHaveLength(1)
      expect(page2FromScope.items[0]?.id, `mode=${mode}`).not.toBe(page1.items[0]?.id)
      expect(page2FromScope.nextCursor, `mode=${mode}`).toBeNull()
      expect(
        new Set([page1.items[0]!.id, page2FromScope.items[0]!.id]),
        `mode=${mode}`,
      ).toEqual(new Set([r1.recordId, r2.recordId]))

      // Continuing with original padded query (' record ') ALSO succeeds identically!
      const page2FromRaw = await service.search({
        query: ' record ',
        mode,
        limit: 1,
        cursor: page1.nextCursor!,
      })
      expect(page2FromRaw.items.map((i) => i.id), `mode=${mode}`).toEqual(
        page2FromScope.items.map((i) => i.id),
      )

      // Different query MUST still reject with 400 INVALID_INPUT!
      await expect(
        service.search({ query: 'other', mode, limit: 1, cursor: page1.nextCursor! }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })

      // Different mode MUST still reject with 400 INVALID_INPUT!
      const otherMode = mode === 'smart' ? 'literal' : 'smart'
      await expect(
        service.search({ query: page1.scope.query, mode: otherMode, limit: 1, cursor: page1.nextCursor! }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })

      // Different filter MUST still reject with 400 INVALID_INPUT!
      await expect(
        service.search({
          query: page1.scope.query,
          mode,
          limit: 1,
          filters: { tag: '核磁' },
          cursor: page1.nextCursor!,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })
    }

    // Padded filters.tag (' 核磁 ') vs trimmed ('核磁') also stays consistent across pagination
    const tagP1 = await service.search({
      query: ' record ',
      mode: 'literal',
      limit: 1,
      filters: { tag: ' 核磁 ' },
    })
    expect(tagP1.nextCursor).not.toBeNull()
    const tagP2 = await service.search({
      query: tagP1.scope.query,
      mode: 'literal',
      limit: 1,
      filters: { tag: '核磁' },
      cursor: tagP1.nextCursor!,
    })
    expect(tagP2.items).toHaveLength(1)
    expect(tagP2.items[0]?.id).not.toBe(tagP1.items[0]?.id)
    expect(tagP2.nextCursor).toBeNull()

    // Changed tag still rejects with INVALID_INPUT
    await expect(
      service.search({
        query: tagP1.scope.query,
        mode: 'literal',
        limit: 1,
        filters: { tag: '另一标签' },
        cursor: tagP1.nextCursor!,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' })
  })

  test('PG undoneSplitIds: split -> undo -> re-split exposes BOTH uncovered ranges (text & multi-page), preserves history, keeps normal archived covered, handles body-edit vs re-adopt, and fails closed on malformed field', async () => {
    // 1. Exact PG repro: "先拆再拆剩余" (6 code points) -> split [0,2) -> undo -> body-edit undone child -> re-split v3 [2,4)
    const space = createSyntheticSpace('undone-split-text')
    const text = '先拆再拆剩余'
    const srcId = randomUUID()
    space.addSource({
      sourceId: srcId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const wholeRef: SourceRef = { sourceId: srcId, version: 1 }
    const parent = space.createRecord({ kind: 'note', sourceRefs: [wholeRef] })

    // Split #1: [0, 2) "先拆"
    const split1 = space.executeCommand({
      action: 'split',
      targets: [{ id: parent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ ...wholeRef, locator: { kind: 'text', start: 0, end: 2 } }] },
      ],
    })
    const undoneChildId = split1.items[1]!.recordId

    // Undo Split #1: parent -> v3 (unfiled), undoneChild -> v2 (archived + marked in undoneSplitIds)
    const undoImpact1 = space.getUndoImpact(split1.items[0]!.revisionId)
    space.undoRevision(split1.items[0]!.revisionId, {
      baseVersion: 2,
      reason: '撤销第一次拆分',
      preview: undoImpact1.summary.preview,
    })
    expect(space.records.get(parent.recordId)?.version).toBe(3)
    expect(space.records.get(parent.recordId)?.filing).toBe('unfiled')

    // Body-only edit on undone child MUST still leave it excluded from unfiled coverage!
    space.patchRecord(undoneChildId, {
      baseVersion: 2,
      changes: { body: '已撤销子项补充历史备注' },
      reason: '仅补写备注',
    })

    // Split #2 from parent v3: [2, 4) "再拆"
    space.executeCommand({
      action: 'split',
      targets: [{ id: parent.recordId, baseVersion: 3 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ ...wholeRef, locator: { kind: 'text', start: 2, end: 4 } }] },
      ],
    })

    const service = createCatalogService({ catalog: space.catalogPort, sources: space.sourcePort })

    // Unfiled remainder MUST include BOTH [0, 2) "先拆" AND [4, 6) "剩余"!
    const allRem = await service.search({
      query: '',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(allRem.items).toHaveLength(1)
    expect(allRem.items[0]?.sourceRefs).toEqual([
      { sourceId: srcId, version: 1, locator: { kind: 'text', start: 0, end: 2 } },
      { sourceId: srcId, version: 1, locator: { kind: 'text', start: 4, end: 6 } },
    ])

    // Searching '先拆' promotes [0, 2); searching '剩余' promotes [4, 6); covered '再拆' returns []
    const headRem = await service.search({
      query: '先拆',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(headRem.items).toHaveLength(1)
    expect(headRem.items[0]?.sourceRefs?.[0]).toEqual({
      sourceId: srcId,
      version: 1,
      locator: { kind: 'text', start: 0, end: 2 },
    })
    const tailRem = await service.search({
      query: '剩余',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(tailRem.items).toHaveLength(1)
    expect(tailRem.items[0]?.sourceRefs?.[0]).toEqual({
      sourceId: srcId,
      version: 1,
      locator: { kind: 'text', start: 4, end: 6 },
    })
    expect(
      (await service.search({ query: '再拆', mode: 'literal', filters: { kinds: ['unfiled_source'] } })).items,
    ).toEqual([])

    // History is NEVER deleted: undoneChild is still present in listRecords & record search!
    const historyCheck = await service.listRecords({})
    expect(historyCheck.items.some((e) => e.record.recordId === undoneChildId)).toBe(true)
    const noteHit = await service.search({ query: '已撤销子项补充历史备注', mode: 'literal' })
    expect(noteHit.items.some((i) => i.id === undoneChildId)).toBe(true)

    // Re-adopting undoneChild (filing='unfiled') clears undoneSplitIds marker -> [0, 2) is covered again!
    space.patchRecord(undoneChildId, {
      baseVersion: 3,
      changes: { filing: 'unfiled' },
      reason: '重新采用',
    })
    const afterReadopt = await service.search({
      query: '',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(afterReadopt.items[0]?.sourceRefs).toEqual([
      { sourceId: srcId, version: 1, locator: { kind: 'text', start: 4, end: 6 } },
    ])

    // 2. Normal archived child (NOT in undoneSplitIds) MUST remain covered!
    const normSpace = createSyntheticSpace('normal-archived-stays-covered')
    const normSid = randomUUID()
    normSpace.addSource({
      sourceId: normSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const normParent = normSpace.createRecord({ kind: 'note', sourceRefs: [{ sourceId: normSid, version: 1 }] })
    const normSplit = normSpace.executeCommand({
      action: 'split',
      targets: [{ id: normParent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: normSid, version: 1, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ sourceId: normSid, version: 1, locator: { kind: 'text', start: 2, end: 4 } }] },
      ],
    })
    // Archive child1 normally (NOT via undo!)
    normSpace.patchRecord(normSplit.items[1]!.recordId, {
      baseVersion: 1,
      changes: { filing: 'archived' },
      reason: '正常整理归档',
    })
    const normSvc = createCatalogService({ catalog: normSpace.catalogPort, sources: normSpace.sourcePort })
    const normRem = await normSvc.search({
      query: '',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(normRem.items).toHaveLength(1)
    expect(normRem.items[0]?.sourceRefs).toEqual([
      { sourceId: normSid, version: 1, locator: { kind: 'text', start: 4, end: 6 } },
    ])

    // 3. Nested split: undone sub-child is excluded from BOTH nested parentage AND coverage!
    const nestedSpace = createSyntheticSpace('undone-nested-split')
    const nestedSid = randomUUID()
    nestedSpace.addSource({
      sourceId: nestedSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    })
    const nParent = nestedSpace.createRecord({ kind: 'note', sourceRefs: [{ sourceId: nestedSid, version: 1 }] })
    const nTop = nestedSpace.executeCommand({
      action: 'split',
      targets: [{ id: nParent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: nestedSid, version: 1, locator: { kind: 'text', start: 0, end: 2 } }] },
        { kind: 'observation', sourceRefs: [{ sourceId: nestedSid, version: 1, locator: { kind: 'text', start: 2, end: 6 } }] },
      ],
    })
    const subParentId = nTop.items[2]!.recordId
    const nSub1 = nestedSpace.executeCommand({
      action: 'split',
      targets: [{ id: subParentId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: nestedSid, version: 1, locator: { kind: 'text', start: 2, end: 4 } }] },
      ],
    })
    const nSubUndoImpact = nestedSpace.getUndoImpact(nSub1.items[0]!.revisionId)
    nestedSpace.undoRevision(nSub1.items[0]!.revisionId, {
      baseVersion: 2,
      reason: '撤销子拆再重拆',
      preview: nSubUndoImpact.summary.preview,
    })
    // Re-split subParent (now v3) on [4, 6) -> undone [2, 4) MUST remain uncovered!
    nestedSpace.executeCommand({
      action: 'split',
      targets: [{ id: subParentId, baseVersion: 3 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: nestedSid, version: 1, locator: { kind: 'text', start: 4, end: 6 } }] },
      ],
    })
    const nestedSvc = createCatalogService({ catalog: nestedSpace.catalogPort, sources: nestedSpace.sourcePort })
    const nestedRem = await nestedSvc.search({
      query: '再拆',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(nestedRem.items).toHaveLength(1)
    expect(nestedRem.items[0]?.sourceRefs).toEqual([
      { sourceId: nestedSid, version: 1, locator: { kind: 'text', start: 2, end: 4 } },
    ])

    // 4. Multi-page managed source [A.png, B.png, C.png]: split page 1 -> undo -> re-split page 2 -> BOTH page 1 (A.png) & page 3 (C.png) uncovered!
    const mpSpace = createSyntheticSpace('undone-split-multipage')
    const mpSid = randomUUID()
    const lA = randomUUID()
    const lB = randomUUID()
    const lC = randomUUID()
    mpSpace.addSource({
      sourceId: mpSid,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      note: null,
      files: [
        { localFileId: lA, fileId: randomUUID(), state: 'verified' },
        { localFileId: lB, fileId: randomUUID(), state: 'verified' },
        { localFileId: lC, fileId: randomUUID(), state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: lA, name: 'A.png', mediaType: 'image/png', bytes: 100, sha256: '1'.repeat(64) },
          { localFileId: lB, name: 'B.png', mediaType: 'image/png', bytes: 100, sha256: '2'.repeat(64) },
          { localFileId: lC, name: 'C.png', mediaType: 'image/png', bytes: 100, sha256: '3'.repeat(64) },
        ],
      },
    })
    const mpParent = mpSpace.createRecord({ kind: 'note', sourceRefs: [{ sourceId: mpSid, version: 1 }] })
    const mpSplit1 = mpSpace.executeCommand({
      action: 'split',
      targets: [{ id: mpParent.recordId, baseVersion: 1 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: mpSid, version: 1, locator: { kind: 'page', page: 1 } }] },
      ],
    })
    const mpImpact = mpSpace.getUndoImpact(mpSplit1.items[0]!.revisionId)
    mpSpace.undoRevision(mpSplit1.items[0]!.revisionId, {
      baseVersion: 2,
      reason: '撤销第1页拆分',
      preview: mpImpact.summary.preview,
    })
    mpSpace.executeCommand({
      action: 'split',
      targets: [{ id: mpParent.recordId, baseVersion: 3 }],
      parts: [
        { kind: 'observation', sourceRefs: [{ sourceId: mpSid, version: 1, locator: { kind: 'page', page: 2 } }] },
      ],
    })
    const mpSvc = createCatalogService({ catalog: mpSpace.catalogPort, sources: mpSpace.sourcePort })
    const mpAllRem = await mpSvc.search({
      query: '',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(mpAllRem.items).toHaveLength(1)
    expect(mpAllRem.items[0]?.sourceRefs).toEqual([
      { sourceId: mpSid, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: mpSid, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    const mpHitA = await mpSvc.search({
      query: 'A.png',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(mpHitA.items[0]?.filename).toBe('A.png')
    expect(mpHitA.items[0]?.sourceRefs).toEqual([
      { sourceId: mpSid, version: 1, locator: { kind: 'page', page: 1 } },
    ])
    expect(
      (await mpSvc.search({ query: 'B.png', mode: 'literal', filters: { kinds: ['unfiled_source'] } })).items,
    ).toEqual([])

    // 5. Malformed undoneSplitIds on port page fails closed with 500 TEMPORARY_FAILURE
    const badUndonePort: CatalogPort = {
      ...mpSpace.catalogPort,
      async list(q) {
        const res = await mpSpace.catalogPort.list(q)
        return { ...res, undoneSplitIds: ['not-a-valid-uuid'] } as typeof res
      },
    }
    const badUndoneSvc = createCatalogService({ catalog: badUndonePort, sources: mpSpace.sourcePort })
    await expect(badUndoneSvc.search({ query: '' })).rejects.toMatchObject({
      status: 500,
      code: 'TEMPORARY_FAILURE',
    })
  })
})
