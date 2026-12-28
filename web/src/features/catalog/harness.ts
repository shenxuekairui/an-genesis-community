import { StrictMode, createElement, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type {
  CreateRecord,
  PatchRecord,
  RecordCommand,
  RecordDetail,
  RecordReceipt,
  Undo,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { buildLocalCalendarProjection } from '../../../../server/src/features/catalog/calendar-engine.ts'
import {
  executeCatalogSearch,
  isCountedRunRecord,
} from '../../../../server/src/features/catalog/search-engine.ts'
import type { DomainClaimDispute } from '../../views/detail/index.ts'
import type { FindFilterChip } from '../../views/find/index.ts'
import type { UndoImpactPreview } from '../../views/organize/index.ts'
import type { SourcePagePreviewAsset } from '../revisions/index.ts'
import { CatalogWorkspace } from './CatalogWorkspace.tsx'
import type {
  CatalogRevisionRecord,
  CatalogWorkspaceHandle,
  CatalogWorkspacePort,
  CatalogWorkspaceSnapshot,
  CatalogWorkspaceTab,
} from './types.ts'

// Valid 1x1 teal PNG data URL (synthetic test fixture, zero external requests)
const SYNTHETIC_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

export const HARNESS_ALPHA_IDS = {
  srcQuickNote: '10000000-0000-4000-8000-000000000101',
  srcRawImage: '10000000-0000-4000-8000-000000000102',
  srcExternalF1: '10000000-0000-4000-8000-000000000103',
  imgLocalFile: '10000000-0000-4000-8000-000000000112',
  imgFileId: '10000000-0000-4000-8000-000000000122',
  recE018: '20000000-0000-4000-8000-000000000201',
  runE018: '20000000-0000-4000-8000-000000000211',
  recE019: '20000000-0000-4000-8000-000000000202',
  runE019: '20000000-0000-4000-8000-000000000212',
  recQuickParent: '20000000-0000-4000-8000-000000000203',
  recUndated: '20000000-0000-4000-8000-000000000204',
  folderProject: '30000000-0000-4000-8000-000000000301',
  folderReview: '30000000-0000-4000-8000-000000000302',
  folderSeries: '30000000-0000-4000-8000-000000000303',
} as const

export const HARNESS_BETA_IDS = {
  recB901: '40000000-0000-4000-8000-000000000401',
  runB901: '40000000-0000-4000-8000-000000000411',
  folderBeta: '50000000-0000-4000-8000-000000000501',
} as const

type StoredRevision = CatalogRevisionRecord & {
  readonly recordId: string
  readonly operationId: string
  readonly before: RecordDetail | null
  readonly undoes?: string | undefined
}

function deterministicHex64(seed: string): string {
  // Pure deterministic 64-hex preview digest for synthetic browser tests (zero node:crypto)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  const part = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
  return part.repeat(4).slice(0, 64)
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return '99999999-9999-4999-8999-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0')
}

export type SyntheticCatalogSpace = {
  readonly port: CatalogWorkspacePort
  readonly disputesByRecordId: Readonly<Record<string, readonly DomainClaimDispute[]>>
  readonly injectNextPatchVersionConflict: () => void
  readonly injectNextMoveUnlinkConflict: () => void
  readonly injectConcurrentEditOnRecord: (recordId: string, appendText: string) => void
  readonly getRecord: (recordId: string) => RecordDetail | undefined
}

export function createSyntheticBrowserCatalogSpace(account: 'alpha' | 'beta'): SyntheticCatalogSpace {
  const records = new Map<string, RecordDetail>()
  const folders = new Map<string, Folder>()
  const sources = new Map<string, SourceDetail[]>()
  const revisions: StoredRevision[] = []
  const pageAssetsBySource = new Map<string, readonly SourcePagePreviewAsset[]>()
  let nextPatchConflict = false
  let nextMoveUnlinkConflict = false
  let clockMs = Date.parse('2026-12-22T09:00:00.000Z')

  function tickIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addSource(detail: SourceDetail, assets?: readonly SourcePagePreviewAsset[]): void {
    const list = sources.get(detail.sourceId) ?? []
    list.push(structuredClone(detail))
    sources.set(detail.sourceId, list)
    if (assets) {
      pageAssetsBySource.set(`${detail.sourceId}@${detail.version}`, assets)
    }
  }

  function seedRecord(detail: RecordDetail, action: CatalogRevisionRecord['action'] = 'edit', reason?: string): void {
    records.set(detail.recordId, structuredClone(detail))
    revisions.push({
      revisionId: detail.revisionId,
      recordId: detail.recordId,
      version: detail.version,
      baseVersion: detail.version,
      operationId: makeUuid(),
      action,
      authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
      reason: reason ?? '初始合成样本',
      createdAt: detail.modifiedAt,
      canUndo: detail.version > 1,
      snapshot: structuredClone(detail),
      before: null,
    })
  }

  const disputesByRecordId: Record<string, readonly DomainClaimDispute[]> = {}

  if (account === 'alpha') {
    const rawQuickText =
      '课题一：E-017 苹果酸 pH 1.5 A组电解 3 h −1.40 V；课题二：E-018 苹果酸 pH 2.5 B组电解 −1.40 V 明显气泡；明日14:00核磁仪器预约；关于电位 −1.40 V 与 −1.50 V 说法的讨论摘要；未整理余段：待补电极阻抗。'
    addSource({
      sourceId: HARNESS_ALPHA_IDS.srcQuickNote,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T08:30:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text: rawQuickText },
    })

    addSource(
      {
        sourceId: HARNESS_ALPHA_IDS.srcRawImage,
        version: 1,
        parentVersion: null,
        createdAt: '2026-12-22T09:10:00.000Z',
        note: null,
        files: [
          {
            localFileId: HARNESS_ALPHA_IDS.imgLocalFile,
            fileId: HARNESS_ALPHA_IDS.imgFileId,
            state: 'verified',
          },
        ],
        source: {
          kind: 'managed',
          files: [
            {
              localFileId: HARNESS_ALPHA_IDS.imgLocalFile,
              name: 'plate-b-raw-scan.png',
              mediaType: 'image/png',
              bytes: 2048,
              sha256: 'a'.repeat(64),
            },
          ],
        },
      },
      [
        {
          sourceId: HARNESS_ALPHA_IDS.srcRawImage,
          version: 1,
          page: 1,
          imageUrl: SYNTHETIC_PNG_DATA_URL,
          rawWidth: 600,
          rawHeight: 400,
          orientation: 6,
          alt: 'B组原始纸本扫描图（EXIF 6）',
        },
      ],
    )

    addSource({
      sourceId: HARNESS_ALPHA_IDS.srcExternalF1,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-23T08:00:00.000Z',
      note: 'L-18 核磁原始谱图目录',
      files: [],
      source: {
        kind: 'external',
        locator: 'NMR_L18/1/fid',
        device: '工作站-NMR01',
        details: {
          filename: 'fid',
          device: '工作站-NMR01',
          note: '仅登记位置，需在原设备打开',
        },
      },
    })

    seedRecord({
      recordId: HARNESS_ALPHA_IDS.recE018,
      version: 1,
      revisionId: '90000000-0000-4000-8000-000000000001',
      runId: HARNESS_ALPHA_IDS.runE018,
      kind: 'experiment',
      body: 'E-018 苹果酸 pH 2.5 B组电解 −1.40 V 观察到明显气泡',
      sections: {
        purpose: '比较不同 pH 下苹果酸电解气泡现象',
        result: 'B组 −1.40 V 持续析出气泡，电极来自 P-06（T-18）',
        todo: '核对次日核磁定量结果',
      },
      occurred: {
        precision: 'minute',
        localDate: '2026-12-22',
        localTime: '23:30',
        zone: 'Asia/Shanghai',
      },
      execution: 'ended',
      filing: 'archived',
      sourceRefs: [
        {
          sourceId: HARNESS_ALPHA_IDS.srcQuickNote,
          version: 1,
          locator: { kind: 'text', start: 29, end: 55 },
        },
        {
          sourceId: HARNESS_ALPHA_IDS.srcExternalF1,
          version: 1,
        },
      ],
      relatedIds: [],
      createdAt: '2026-12-22T15:30:00.000Z',
      modifiedAt: '2026-12-23T09:00:00.000Z',
      events: [
        {
          id: '91000000-0000-4000-8000-000000000001',
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          body: 'L-18 次日回传核磁谱图（NMR_L18/1/fid），待定量',
          recordedAt: '2026-12-23T09:00:00.000Z',
          sourceRefs: [{ sourceId: HARNESS_ALPHA_IDS.srcExternalF1, version: 1 }],
        },
      ],
      mergedInto: null,
      mergedIds: [],
    })

    seedRecord({
      recordId: HARNESS_ALPHA_IDS.recE019,
      version: 1,
      revisionId: '90000000-0000-4000-8000-000000000002',
      runId: HARNESS_ALPHA_IDS.runE019,
      kind: 'experiment',
      body: 'E-019 苹果酸 pH 4.2 C组对照电解（参考 E-018 条件，无明显气泡）',
      sections: { result: 'C组对照 3 h 无气泡，待检测' },
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'ended',
      filing: 'archived',
      sourceRefs: [],
      relatedIds: [HARNESS_ALPHA_IDS.recE018],
      createdAt: '2026-12-22T16:00:00.000Z',
      modifiedAt: '2026-12-22T16:00:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    })

    seedRecord({
      recordId: HARNESS_ALPHA_IDS.recQuickParent,
      version: 1,
      revisionId: '90000000-0000-4000-8000-000000000003',
      kind: 'note',
      body: 'S2 纸本快记汇总（含两课题四事项待拆分）',
      sections: {},
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'draft',
      filing: 'unfiled',
      sourceRefs: [{ sourceId: HARNESS_ALPHA_IDS.srcQuickNote, version: 1 }],
      relatedIds: [],
      createdAt: '2026-12-22T08:40:00.000Z',
      modifiedAt: '2026-12-22T08:40:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    })

    seedRecord({
      recordId: HARNESS_ALPHA_IDS.recUndated,
      version: 1,
      revisionId: '90000000-0000-4000-8000-000000000004',
      kind: 'note',
      body: '旧实验本历史笔记（日期不详，P-06 电极前处理备注）',
      sections: {},
      occurred: { precision: 'unknown', localDate: null },
      execution: 'draft',
      filing: 'unfiled',
      sourceRefs: [],
      relatedIds: [],
      createdAt: '2026-12-20T10:00:00.000Z',
      modifiedAt: '2026-12-20T10:00:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    })

    folders.set(HARNESS_ALPHA_IDS.folderProject, {
      id: HARNESS_ALPHA_IDS.folderProject,
      kind: 'project',
      label: '电化学课题',
      version: 1,
      recordIds: [HARNESS_ALPHA_IDS.recE018, HARNESS_ALPHA_IDS.recE019],
      removed: false,
    })
    folders.set(HARNESS_ALPHA_IDS.folderReview, {
      id: HARNESS_ALPHA_IDS.folderReview,
      kind: 'folder',
      label: '待复核目录',
      version: 1,
      recordIds: [HARNESS_ALPHA_IDS.recE018],
      removed: false,
    })
    folders.set(HARNESS_ALPHA_IDS.folderSeries, {
      id: HARNESS_ALPHA_IDS.folderSeries,
      kind: 'series',
      label: '系列对照',
      version: 1,
      recordIds: [],
      removed: false,
    })

    disputesByRecordId[HARNESS_ALPHA_IDS.recE018] = [
      {
        id: 'dispute-d1-potential',
        fieldLabel: 'B组施加电位（说法争议）',
        status: 'open',
        positions: [
          {
            id: 'pos-s2',
            label: 'S2 原始纸本',
            value: '−1.40 V vs Ag/AgCl',
            sourceLabel: 'S2 · 纸本节选',
            sourceRef: {
              sourceId: HARNESS_ALPHA_IDS.srcQuickNote,
              version: 1,
              locator: { kind: 'text', start: 29, end: 55 },
            },
          },
          {
            id: 'pos-s4',
            label: 'S4 讨论摘要',
            value: '−1.50 V vs Ag/AgCl',
            sourceLabel: 'S4 · 讨论摘要',
          },
        ],
      },
    ]
  } else {
    seedRecord({
      recordId: HARNESS_BETA_IDS.recB901,
      version: 1,
      revisionId: '90000000-0000-4000-8000-000000000901',
      runId: HARNESS_BETA_IDS.runB901,
      kind: 'experiment',
      body: 'B-901 乙账号私有催化测试（隔离空间）',
      sections: { result: '乙账号独立运行完成' },
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'ended',
      filing: 'archived',
      sourceRefs: [],
      relatedIds: [],
      createdAt: '2026-12-22T12:00:00.000Z',
      modifiedAt: '2026-12-22T12:00:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    })
    folders.set(HARNESS_BETA_IDS.folderBeta, {
      id: HARNESS_BETA_IDS.folderBeta,
      kind: 'project',
      label: '乙账号课题',
      version: 1,
      recordIds: [HARNESS_BETA_IDS.recB901],
      removed: false,
    })
  }

  function allSourcesList(): SourceDetail[] {
    const out: SourceDetail[] = []
    for (const vers of sources.values()) {
      for (const s of vers) out.push(structuredClone(s))
    }
    return out
  }

  function latestSourcesList(): SourceDetail[] {
    return Array.from(sources.values()).map((vers) => structuredClone(vers[vers.length - 1]!))
  }

  function computeUndoImpact(revisionId: string): {
    group: StoredRevision[]
    summary: UndoImpactPreview
  } {
    const targetRev = revisions.find((r) => r.revisionId === revisionId)
    if (!targetRev) {
      throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
    }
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
    const targets = group.map((g) => {
      const cur = records.get(g.recordId)!
      return { id: cur.recordId, baseVersion: cur.version, label: cur.body.slice(0, 24) }
    })
    const later = group
      .filter((g) => records.get(g.recordId)!.version !== g.version)
      .map((g) => g.recordId)
    const dependent = later.length > 0 || links.length > 0
    const alreadyUndone = group.some((g) => revisions.some((r) => r.undoes === g.revisionId))
    const blocked = alreadyUndone ? ['ALREADY_REVERSED'] : []
    const preview = deterministicHex64(JSON.stringify([revisionId, targets, links, blocked]))
    const selectedCur = records.get(targetRev.recordId)!
    return {
      group,
      summary: {
        revisionId,
        preview,
        baseVersion: selectedCur.version,
        targets,
        references: links.map((l) => l.id),
        later,
        blocked,
        compensationRequired: blocked.length === 0 && dependent,
      },
    }
  }

  const port: CatalogWorkspacePort = {
    async listFolders(signal) {
      signal?.throwIfAborted()
      return Array.from(folders.values())
        .filter((f) => !f.removed)
        .map((f) => structuredClone(f))
    },

    async mutateFolder(cmd: FolderCommand, signal) {
      signal?.throwIfAborted()
      if (cmd.action === 'create') {
        const created: Folder = {
          id: makeUuid(),
          kind: cmd.kind,
          label: cmd.label,
          version: 1,
          recordIds: [],
          removed: false,
        }
        folders.set(created.id, created)
        return structuredClone(created)
      }
      const existing = folders.get(cmd.id)
      if (!existing || existing.removed) {
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
      }
      if (existing.version !== cmd.baseVersion) {
        throw Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' })
      }
      const linked = new Set(existing.recordIds)
      if (cmd.action === 'remove' && cmd.recordIds.length !== linked.size) {
        throw Object.assign(new Error('STALE_PREVIEW'), { code: 'STALE_PREVIEW' })
      }
      if (cmd.action === 'link') {
        for (const id of cmd.recordIds) linked.add(id)
      } else {
        for (const id of cmd.recordIds) linked.delete(id)
      }
      const updated: Folder = {
        ...existing,
        version: existing.version + 1,
        removed: cmd.action === 'remove',
        recordIds: Array.from(linked).sort(),
      }
      folders.set(updated.id, updated)
      return structuredClone(updated)
    },

    async moveRecordBetweenFolders(input, signal) {
      signal?.throwIfAborted()
      const toFolder = await port.mutateFolder(
        {
          action: 'link',
          id: input.toFolderId,
          baseVersion: input.toBaseVersion,
          recordIds: [input.recordId],
        },
        signal,
      )
      if (nextMoveUnlinkConflict) {
        nextMoveUnlinkConflict = false
        throw Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' })
      }
      const fromFolder = await port.mutateFolder(
        {
          action: 'unlink',
          id: input.fromFolderId,
          baseVersion: input.fromBaseVersion,
          recordIds: [input.recordId],
        },
        signal,
      )
      return { fromFolder, toFolder }
    },

    async listRecords(query, signal) {
      signal?.throwIfAborted()
      const allowedSet = query.folderId
        ? new Set(folders.get(query.folderId)?.recordIds ?? [])
        : null
      const all = Array.from(records.values())
        .filter((r) => !allowedSet || allowedSet.has(r.recordId))
        .sort((a, b) => (a.modifiedAt > b.modifiedAt ? -1 : a.recordId.localeCompare(b.recordId)))
      const runIds = new Set<string>()
      for (const r of all) {
        if (isCountedRunRecord(r) && r.runId) runIds.add(r.runId)
      }
      const limit = query.limit ?? 50
      const startIdx = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0
      const slice = all.slice(startIdx, startIdx + limit)
      return {
        items: slice.map((r) => structuredClone(r)),
        nextCursor: startIdx + limit < all.length ? String(startIdx + limit) : null,
        distinctRunCount: runIds.size,
        asOf: new Date().toISOString(),
      }
    },

    async search(req, signal) {
      signal?.throwIfAborted()
      const srcEntries = latestSourcesList().map(({ parentVersion: _p, duplicates: _d, ...rest }) => rest)
      const pinnedEntries = allSourcesList().map(({ parentVersion: _p, duplicates: _d, ...rest }) => rest)
      const res = executeCatalogSearch({
        records: Array.from(records.values()),
        folders: Array.from(folders.values()),
        sources: srcEntries,
        pinnedSources: pinnedEntries,
        hasSourcePort: true,
        query: req.query,
        mode: req.mode,
        filters: {
          folderId: req.filters.folderId,
          dateFrom: req.filters.dateFrom,
          dateTo: req.filters.dateTo,
          execution: req.filters.execution,
          filing: req.filters.filing,
          unfiledOnly: req.filters.unfiledOnly,
          untranscribedImagesOnly: req.filters.untranscribedImagesOnly,
          availability: req.filters.availability,
        },
      })
      const limit = req.limit ?? 30
      const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0
      const slice = res.candidates.slice(offset, offset + limit).map((c) => c.hit)
      const parsedChips: readonly FindFilterChip[] = res.parsedChips.map((c) => ({ ...c }))
      return {
        items: slice,
        nextCursor: offset + limit < res.candidates.length ? String(offset + limit) : null,
        distinctRunCount: res.distinctRunCount,
        totalMatched: res.candidates.length,
        asOf: new Date().toISOString(),
        scopeLabel: account === 'alpha' ? '甲账号空间' : '乙账号空间',
        parsedChips,
      }
    },

    async getCalendar(query, signal) {
      signal?.throwIfAborted()
      const srcEntries = latestSourcesList().map(({ parentVersion: _p, duplicates: _d, ...rest }) => rest)
      const pinnedEntries = allSourcesList().map(({ parentVersion: _p, duplicates: _d, ...rest }) => rest)
      const proj = buildLocalCalendarProjection({
        records: Array.from(records.values()),
        folders: Array.from(folders.values()),
        sources: srcEntries,
        pinnedSources: pinnedEntries,
        hasSourcePort: true,
        query: {
          from: query.from,
          to: query.to,
          ...(query.topicFolderId ? { topicFolderId: query.topicFolderId } : {}),
          ...(query.topicLabel ? { topicLabel: query.topicLabel } : {}),
        },
        asOf: new Date().toISOString(),
      })
      return {
        from: proj.from,
        to: proj.to,
        entriesByDate: proj.entriesByDate,
        daySummaries: proj.daySummaries,
        undatedItems: proj.undatedItems,
        availableTopics: proj.availableTopics,
        distinctRunCount: proj.distinctRunCount,
        asOf: proj.asOf,
      }
    },

    async readRecord(recordId, signal) {
      signal?.throwIfAborted()
      const rec = records.get(recordId)
      if (!rec) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
      return structuredClone(rec)
    },

    async listRecordRevisions(recordId, signal) {
      signal?.throwIfAborted()
      return revisions
        .filter((r) => r.recordId === recordId)
        .map((r) => structuredClone(r))
    },

    async patchRecord(recordId, patch: PatchRecord, signal) {
      signal?.throwIfAborted()
      const cur = records.get(recordId)
      if (!cur) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })

      if (nextPatchConflict) {
        nextPatchConflict = false
        const baseSnap = structuredClone(cur)
        const serverNow = tickIso()
        const serverRevId = makeUuid()
        const advancedServer: RecordDetail = {
          ...structuredClone(cur),
          version: cur.version + 1,
          revisionId: serverRevId,
          body: `${cur.body}（协作者已于远端补记）`,
          modifiedAt: serverNow,
        }
        records.set(recordId, advancedServer)
        revisions.push({
          revisionId: serverRevId,
          recordId,
          version: advancedServer.version,
          baseVersion: advancedServer.version,
          operationId: makeUuid(),
          action: 'edit',
          authorLabel: '协作者远端修订',
          reason: '并发编辑',
          createdAt: serverNow,
          canUndo: true,
          snapshot: structuredClone(advancedServer),
          before: baseSnap,
        })
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: recordId,
            baseVersion: patch.baseVersion,
            currentVersion: advancedServer.version,
            base: {
              body: baseSnap.body,
              sections: baseSnap.sections,
              occurred: baseSnap.occurred,
              execution: baseSnap.execution,
              filing: baseSnap.filing,
              sourceRefs: baseSnap.sourceRefs,
              relatedIds: baseSnap.relatedIds,
              runId: baseSnap.runId,
              events: baseSnap.events,
            },
            current: {
              body: advancedServer.body,
              sections: advancedServer.sections,
              occurred: advancedServer.occurred,
              execution: advancedServer.execution,
              filing: advancedServer.filing,
              sourceRefs: advancedServer.sourceRefs,
              relatedIds: advancedServer.relatedIds,
              runId: advancedServer.runId,
              events: advancedServer.events,
            },
          },
        })
      }

      if (cur.version !== patch.baseVersion) {
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: recordId,
            baseVersion: patch.baseVersion,
            currentVersion: cur.version,
            base: null,
            current: {
              body: cur.body,
              sections: cur.sections,
              occurred: cur.occurred,
              execution: cur.execution,
              filing: cur.filing,
              sourceRefs: cur.sourceRefs,
              relatedIds: cur.relatedIds,
              runId: cur.runId,
              events: cur.events,
            },
          },
        })
      }

      const now = tickIso()
      const revId = makeUuid()
      const nextExec = patch.changes.execution ?? cur.execution
      const counted =
        (cur.kind === 'experiment' || cur.kind === 'plan') &&
        (nextExec === 'running' || nextExec === 'ended' || nextExec === 'aborted')
      const nextRunId = cur.runId ?? (counted ? makeUuid() : undefined)
      const nextEvents = patch.changes.event
        ? [...cur.events, { ...structuredClone(patch.changes.event), id: makeUuid(), recordedAt: now }]
        : [...cur.events]

      const next: RecordDetail = {
        ...structuredClone(cur),
        version: cur.version + 1,
        revisionId: revId,
        ...(nextRunId ? { runId: nextRunId } : {}),
        body: patch.changes.body ?? cur.body,
        sections: { ...cur.sections, ...(patch.changes.sections ?? {}) },
        occurred: patch.changes.occurred ? structuredClone(patch.changes.occurred) : cur.occurred,
        execution: nextExec,
        filing: patch.changes.filing ?? cur.filing,
        sourceRefs: patch.changes.sourceRefs ? structuredClone(patch.changes.sourceRefs) : cur.sourceRefs,
        relatedIds: patch.changes.relatedIds ? [...patch.changes.relatedIds] : cur.relatedIds,
        events: nextEvents,
        modifiedAt: now,
      }
      records.set(recordId, next)
      revisions.push({
        revisionId: revId,
        recordId,
        version: next.version,
        baseVersion: next.version,
        operationId: makeUuid(),
        action: 'edit',
        authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
        reason: patch.reason ?? '更新记录',
        createdAt: now,
        canUndo: true,
        snapshot: structuredClone(next),
        before: structuredClone(cur),
      })
      return structuredClone(next)
    },

    async createRecord(payload: CreateRecord, signal) {
      signal?.throwIfAborted()
      const now = tickIso()
      const recordId = makeUuid()
      const revisionId = makeUuid()
      const execution = payload.execution ?? 'draft'
      const counted =
        (payload.kind === 'experiment' || payload.kind === 'plan') &&
        (execution === 'running' || execution === 'ended' || execution === 'aborted')
      const runId = counted ? makeUuid() : undefined
      const created: RecordDetail = {
        recordId,
        version: 1,
        revisionId,
        ...(runId ? { runId } : {}),
        kind: payload.kind,
        body: payload.body ?? '',
        sections: structuredClone(payload.sections ?? {}),
        occurred: structuredClone(payload.occurred ?? { precision: 'unknown', localDate: null }),
        execution,
        filing: payload.filing ?? 'unfiled',
        sourceRefs: structuredClone(payload.sourceRefs ?? []),
        relatedIds: [...(payload.relatedIds ?? [])],
        createdAt: now,
        modifiedAt: now,
        events: [],
        mergedInto: null,
        mergedIds: [],
      }
      seedRecord(created, 'edit', '另存新建')
      return { recordId, version: 1, revisionId, ...(runId ? { runId } : {}) }
    },

    async executeRecordCommand(cmd: RecordCommand, signal) {
      signal?.throwIfAborted()
      const opId = makeUuid()
      const receipts: RecordReceipt[] = []
      for (const t of cmd.targets) {
        const rec = records.get(t.id)
        if (!rec) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
        if (rec.version !== t.baseVersion) {
          throw Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' })
        }
      }
      if (cmd.action === 'split') {
        const parent = records.get(cmd.targets[0]!.id)!
        const now = tickIso()
        const revId = makeUuid()
        const nextParent: RecordDetail = {
          ...structuredClone(parent),
          version: parent.version + 1,
          revisionId: revId,
          filing: 'partial',
          modifiedAt: now,
        }
        records.set(parent.recordId, nextParent)
        revisions.push({
          revisionId: revId,
          recordId: parent.recordId,
          version: nextParent.version,
          baseVersion: nextParent.version,
          operationId: opId,
          action: 'split',
          authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
          reason: cmd.reason ?? '拆分来源',
          summary: `拆分为 ${(cmd.parts ?? []).length} 条记录`,
          createdAt: now,
          canUndo: true,
          snapshot: structuredClone(nextParent),
          before: structuredClone(parent),
        })
        receipts.push({ recordId: parent.recordId, version: nextParent.version, revisionId: revId })
        for (const part of cmd.parts ?? []) {
          const cNow = tickIso()
          const cId = makeUuid()
          const cRev = makeUuid()
          const exec = part.execution ?? 'draft'
          const counted =
            (part.kind === 'experiment' || part.kind === 'plan') &&
            (exec === 'running' || exec === 'ended' || exec === 'aborted')
          const runId = counted ? makeUuid() : undefined
          const child: RecordDetail = {
            recordId: cId,
            version: 1,
            revisionId: cRev,
            ...(runId ? { runId } : {}),
            kind: part.kind,
            body: part.body ?? '',
            sections: structuredClone(part.sections ?? {}),
            occurred: structuredClone(part.occurred ?? { precision: 'unknown', localDate: null }),
            execution: exec,
            filing: part.filing ?? 'unfiled',
            sourceRefs: structuredClone(part.sourceRefs ?? []),
            relatedIds: Array.from(new Set([...(part.relatedIds ?? []), parent.recordId])),
            createdAt: cNow,
            modifiedAt: cNow,
            events: [],
            mergedInto: null,
            mergedIds: [],
          }
          records.set(cId, child)
          revisions.push({
            revisionId: cRev,
            recordId: cId,
            version: 1,
            baseVersion: 1,
            operationId: opId,
            action: 'split',
            authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
            reason: cmd.reason ?? '拆分生成',
            createdAt: cNow,
            canUndo: true,
            snapshot: structuredClone(child),
            before: null,
          })
          receipts.push({ recordId: cId, version: 1, revisionId: cRev, ...(runId ? { runId } : {}) })
        }
        return { items: receipts }
      }
      if (cmd.action === 'merge') {
        const primaryId = cmd.targets[0]!.id
        const secondaryIds = cmd.targets.slice(1).map((t) => t.id)
        for (const t of cmd.targets) {
          const cur = records.get(t.id)!
          const now = tickIso()
          const revId = makeUuid()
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
            revisionId: revId,
            recordId: cur.recordId,
            version: next.version,
            baseVersion: next.version,
            operationId: opId,
            action: 'merge',
            authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
            reason: cmd.reason ?? '逻辑合并',
            summary: '逻辑合并记录',
            createdAt: now,
            canUndo: true,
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
      for (const t of cmd.targets) {
        const cur = records.get(t.id)!
        const now = tickIso()
        const revId = makeUuid()
        const next: RecordDetail = {
          ...structuredClone(cur),
          version: cur.version + 1,
          revisionId: revId,
          filing: cmd.action === 'archive' ? 'archived' : cur.filing,
          sourceRefs:
            cmd.action === 'reference' && cmd.sourceRefs
              ? [...cur.sourceRefs, ...cmd.sourceRefs]
              : cur.sourceRefs,
          modifiedAt: now,
        }
        records.set(cur.recordId, next)
        revisions.push({
          revisionId: revId,
          recordId: cur.recordId,
          version: next.version,
          baseVersion: next.version,
          operationId: opId,
          action: cmd.action,
          authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
          reason: cmd.reason ?? cmd.action,
          createdAt: now,
          canUndo: true,
          snapshot: structuredClone(next),
          before: structuredClone(cur),
        })
        receipts.push({ recordId: cur.recordId, version: next.version, revisionId: revId })
      }
      return { items: receipts }
    },

    async getUndoImpact(revisionId, signal) {
      signal?.throwIfAborted()
      return computeUndoImpact(revisionId).summary
    },

    async undoRevision(revisionId, payload: Undo, signal) {
      signal?.throwIfAborted()
      const { group, summary } = computeUndoImpact(revisionId)
      if (
        summary.blocked.length > 0 ||
        summary.preview !== payload.preview ||
        (summary.compensationRequired && !payload.confirmCompensation)
      ) {
        throw Object.assign(new Error('STALE_PREVIEW'), { code: 'STALE_PREVIEW' })
      }
      const opId = makeUuid()
      const receipts: RecordReceipt[] = []
      for (const row of group) {
        const cur = records.get(row.recordId)!
        const now = tickIso()
        const revId = makeUuid()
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
        } else {
          next.filing = row.before.filing
        }
        records.set(cur.recordId, next)
        revisions.push({
          revisionId: revId,
          recordId: cur.recordId,
          version: next.version,
          baseVersion: next.version,
          operationId: opId,
          action: 'edit',
          authorLabel: account === 'alpha' ? '测试账号甲' : '测试账号乙',
          reason: payload.reason,
          undoes: row.revisionId,
          createdAt: now,
          canUndo: false,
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
    },

    async listSources(signal) {
      signal?.throwIfAborted()
      return latestSourcesList()
    },

    async readSourceVersion(sourceId, version, signal) {
      signal?.throwIfAborted()
      const list = sources.get(sourceId)
      const hit = list?.find((s) => s.version === version)
      return hit ? structuredClone(hit) : null
    },

    async listSourceVersions(sourceId, signal) {
      signal?.throwIfAborted()
      return (sources.get(sourceId) ?? []).map((s) => structuredClone(s))
    },

    getPagePreviewAssets(sourceId, version) {
      return pageAssetsBySource.get(`${sourceId}@${version}`) ?? []
    },
  }

  return {
    port,
    disputesByRecordId,
    injectNextPatchVersionConflict: () => {
      nextPatchConflict = true
    },
    injectNextMoveUnlinkConflict: () => {
      nextMoveUnlinkConflict = true
    },
    injectConcurrentEditOnRecord: (recordId, appendText) => {
      const cur = records.get(recordId)
      if (!cur) return
      const now = tickIso()
      const revId = makeUuid()
      const next: RecordDetail = {
        ...structuredClone(cur),
        version: cur.version + 1,
        revisionId: revId,
        body: `${cur.body}${appendText}`,
        modifiedAt: now,
      }
      records.set(recordId, next)
      revisions.push({
        revisionId: revId,
        recordId,
        version: next.version,
        baseVersion: next.version,
        operationId: makeUuid(),
        action: 'edit',
        authorLabel: '并发窗口',
        reason: '并发补记',
        createdAt: now,
        canUndo: true,
        snapshot: structuredClone(next),
        before: structuredClone(cur),
      })
    },
    getRecord: (id) => records.get(id),
  }
}

export type CatalogHarnessController = {
  readonly getState: () => CatalogWorkspaceSnapshot
  readonly switchToAccountBeta: () => void
  readonly switchToAccountAlpha: () => void
  readonly injectNextPatchVersionConflict: () => void
  readonly injectNextMoveUnlinkConflict: () => void
  readonly injectConcurrentEditOnRecord: (recordId: string, appendText: string) => void
  readonly unmount: () => void
}

export function mountCatalogHarness(
  container: HTMLElement,
  options?: { readonly initialTab?: CatalogWorkspaceTab | undefined, readonly embedInShell?: boolean | undefined },
): CatalogHarnessController {
  const alpha = createSyntheticBrowserCatalogSpace('alpha')
  const beta = createSyntheticBrowserCatalogSpace('beta')
  const workspaceRef = createRef<CatalogWorkspaceHandle | null>()

  type HarnessState = {
    account: 'alpha' | 'beta'
    scopeSeq: number
  }
  let setHarnessState: ((updater: (prev: HarnessState) => HarnessState) => void) | null = null

  function HarnessHost() {
    const [hState, setHState] = useState<HarnessState>({ account: 'alpha', scopeSeq: 1 })
    setHarnessState = setHState
    const active = hState.account === 'alpha' ? alpha : beta
    return createElement(
      StrictMode,
      null,
      createElement(CatalogWorkspace, {
        scopeKey: `${hState.account}:${hState.scopeSeq}`,
        port: active.port,
        initialTab: options?.initialTab ?? 'library',
        todayDate: '2026-12-23',
        embedInShell: options?.embedInShell ?? true,
        eyebrow: hState.account === 'alpha' ? '甲账号个人空间' : '乙账号个人空间',
        disputesByRecordId: active.disputesByRecordId,
        controllerRef: workspaceRef,
      }),
    )
  }

  const root: Root = createRoot(container)
  root.render(createElement(HarnessHost))

  return {
    getState: () =>
      workspaceRef.current?.getState() ?? {
        scopeIdentity: '',
        activeTab: 'library',
        detailSubTab: 'detail',
        selectedFolderId: null,
        folderCount: 0,
        recordCount: 0,
        distinctRunCount: 0,
        searchQuery: '',
        searchResultCount: 0,
        searchDistinctRunCount: 0,
        calendarMonth: '2026-12',
        calendarDate: '2026-12-23',
        undatedCount: 0,
        activeRecordId: null,
        activeRecordVersion: null,
        hasActiveConflict: false,
        organizeSourceId: null,
        loading: false,
        errorMessage: null,
      },
    switchToAccountBeta: () => {
      setHarnessState?.((prev) => ({ account: 'beta', scopeSeq: prev.scopeSeq + 1 }))
    },
    switchToAccountAlpha: () => {
      setHarnessState?.((prev) => ({ account: 'alpha', scopeSeq: prev.scopeSeq + 1 }))
    },
    injectNextPatchVersionConflict: () => {
      alpha.injectNextPatchVersionConflict()
    },
    injectNextMoveUnlinkConflict: () => {
      alpha.injectNextMoveUnlinkConflict()
    },
    injectConcurrentEditOnRecord: (recordId, appendText) => {
      alpha.injectConcurrentEditOnRecord(recordId, appendText)
    },
    unmount: () => {
      root.unmount()
    },
  }
}
