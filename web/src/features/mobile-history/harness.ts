import { StrictMode, createElement, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  CreateRecord,
  PatchRecord,
  RecordDetail,
  RecordReceipt,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { executeCatalogSearch } from '../../../../server/src/features/catalog/search-engine.ts'
import type { QueueFileSlotStatus, QueueFilter, SyncQueueItem } from '../../views/queue/index.ts'
import type { CatalogRevisionRecord } from '../catalog/index.ts'
import type { SourcePagePreviewAsset } from '../revisions/index.ts'
import { MobileHistoryPage } from './MobileHistoryPage.tsx'
import type {
  MobileHistoryHandle,
  MobileHistoryPort,
  MobileHistoryStateSnapshot,
  MobileHistorySurface,
  MobileQueuePageResult,
} from './types.ts'

// Synthetic 1x1 teal PNG data URL (zero external network requests)
const SYNTHETIC_PNG_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SYNTHETIC_PNG_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export const MOBILE_HISTORY_ALPHA_IDS = {
  recE018: '20000000-0000-4000-8000-000000009201',
  runE018: '20000000-0000-4000-8000-000000009211',
  recE019: '20000000-0000-4000-8000-000000009202',
  runE019: '20000000-0000-4000-8000-000000009212',
  recPendingPhoto: '20000000-0000-4000-8000-000000009203',
  srcE018Photo: '10000000-0000-4000-8000-000000009101',
  srcE018Local1: '10000000-0000-4000-8000-000000009111',
  srcE018File1: '10000000-0000-4000-8000-000000009121',
  srcPendingPhoto: '10000000-0000-4000-8000-000000009102',
  srcPendingLocal1: '10000000-0000-4000-8000-000000009112',
  srcPendingFile1: '10000000-0000-4000-8000-000000009122',
  srcPendingLocal2: '10000000-0000-4000-8000-000000009113',
  srcPendingFile2: '10000000-0000-4000-8000-000000009123',
  queueFailedId: 'q-alpha-failed-1',
  queuePendingId: 'q-alpha-pending-2',
  queueConflictId: 'q-alpha-conflict-3',
  queueSyncedId: 'q-alpha-synced-4',
} as const

export const MOBILE_HISTORY_BETA_IDS = {
  recB901: '40000000-0000-4000-8000-000000009401',
  runB901: '40000000-0000-4000-8000-000000009411',
  srcBetaNote: '40000000-0000-4000-8000-000000009402',
  queueBetaId: 'q-beta-pending-1',
} as const

function makeSyntheticUuid(counter: number): string {
  const hex = counter.toString(16).padStart(12, '0')
  return `90000000-0000-4000-8000-${hex}`
}

export function createSyntheticMobileHistorySpace(account: 'alpha' | 'beta') {
  let seq = account === 'alpha' ? 100 : 500
  const records = new Map<string, RecordDetail>()
  const revisions = new Map<string, CatalogRevisionRecord[]>()
  const sources = new Map<string, SourceDetail[]>()
  const pageAssets = new Map<string, SourcePagePreviewAsset[]>()
  let queueItems: SyncQueueItem[] = []
  let lastSyncedAt: string | null = '2026-12-25T00:30:00.000Z'
  const queueListeners = new Set<(snapshot: MobileQueuePageResult) => void>()

  const notifyQueue = () => {
    const snap: MobileQueuePageResult = {
      items: structuredClone(queueItems),
      lastSyncedAt,
      asOf: new Date().toISOString(),
    }
    for (const fn of queueListeners) fn(snap)
  }

  if (account === 'alpha') {
    const srcE018: SourceDetail = {
      sourceId: MOBILE_HISTORY_ALPHA_IDS.srcE018Photo,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-24T08:00:00.000Z',
      note: '甲账号 E-018 原始纸页扫描',
      files: [
        {
          localFileId: MOBILE_HISTORY_ALPHA_IDS.srcE018Local1,
          fileId: MOBILE_HISTORY_ALPHA_IDS.srcE018File1,
          state: 'verified',
        },
      ],
      source: {
        kind: 'managed',
        title: 'E-018 纸本记录',
        files: [
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcE018Local1,
            name: 'e018-bench-page1.png',
            mediaType: 'image/png',
            bytes: 2048,
            sha256: '1'.repeat(64),
          },
        ],
      },
    }

    const srcPending: SourceDetail = {
      sourceId: MOBILE_HISTORY_ALPHA_IDS.srcPendingPhoto,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-24T09:15:00.000Z',
      note: '手机连拍两页待上传原件',
      files: [
        {
          localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
          fileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingFile1,
          state: 'verified',
        },
        {
          localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
          fileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingFile2,
          state: 'pending',
        },
      ],
      source: {
        kind: 'managed',
        title: '手机连拍实验照片组',
        files: [
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
            name: 'mobile-shot-1.png',
            mediaType: 'image/png',
            bytes: 4096,
            sha256: '2'.repeat(64),
          },
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
            name: 'mobile-shot-2.png',
            mediaType: 'image/png',
            bytes: 5120,
            sha256: '3'.repeat(64),
          },
        ],
      },
    }

    sources.set(srcE018.sourceId, [srcE018])
    sources.set(srcPending.sourceId, [srcPending])
    pageAssets.set(`${srcE018.sourceId}@1`, [
      {
        sourceId: srcE018.sourceId,
        version: 1,
        page: 1,
        imageUrl: SYNTHETIC_PNG_A,
        rawWidth: 640,
        rawHeight: 480,
        orientation: 1,
      },
    ])
    pageAssets.set(`${srcPending.sourceId}@1`, [
      {
        sourceId: srcPending.sourceId,
        version: 1,
        page: 1,
        imageUrl: SYNTHETIC_PNG_A,
        rawWidth: 640,
        rawHeight: 480,
        orientation: 1,
      },
      {
        sourceId: srcPending.sourceId,
        version: 1,
        page: 2,
        imageUrl: SYNTHETIC_PNG_B,
        rawWidth: 640,
        rawHeight: 480,
        orientation: 1,
      },
    ])

    const recE018: RecordDetail = {
      recordId: MOBILE_HISTORY_ALPHA_IDS.recE018,
      version: 1,
      revisionId: makeSyntheticUuid(1),
      kind: 'experiment',
      body: 'E-018 苹果酸 pH 2.5 B 组滴定与析出观察',
      sections: {
        observation: '搅拌 30 分钟后溶液澄清，无异常气泡。',
      },
      occurred: { precision: 'day', localDate: '2026-12-24' },
      execution: 'ended',
      filing: 'archived',
      runId: MOBILE_HISTORY_ALPHA_IDS.runE018,
      sourceRefs: [
        {
          sourceId: MOBILE_HISTORY_ALPHA_IDS.srcE018Photo,
          version: 1,
          locator: { kind: 'page', page: 1 },
        },
      ],
      relatedIds: [],
      createdAt: '2026-12-24T08:10:00.000Z',
      modifiedAt: '2026-12-24T08:10:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    }

    const recE019: RecordDetail = {
      recordId: MOBILE_HISTORY_ALPHA_IDS.recE019,
      version: 1,
      revisionId: makeSyntheticUuid(2),
      kind: 'experiment',
      body: 'E-019 柠檬酸缓冲液对照组复测',
      sections: {},
      occurred: { precision: 'day', localDate: '2026-12-24' },
      execution: 'draft',
      filing: 'unfiled',
      runId: MOBILE_HISTORY_ALPHA_IDS.runE019,
      sourceRefs: [],
      relatedIds: [],
      createdAt: '2026-12-24T08:30:00.000Z',
      modifiedAt: '2026-12-24T08:30:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    }

    const recPendingPhoto: RecordDetail = {
      recordId: MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
      version: 1,
      revisionId: makeSyntheticUuid(3),
      kind: 'observation',
      body: 'E-020 手机现场连拍观察（第 2 页待重传）',
      sections: {},
      occurred: { precision: 'day', localDate: '2026-12-24' },
      execution: 'draft',
      filing: 'unfiled',
      sourceRefs: [{ sourceId: MOBILE_HISTORY_ALPHA_IDS.srcPendingPhoto, version: 1 }],
      relatedIds: [],
      createdAt: '2026-12-24T09:20:00.000Z',
      modifiedAt: '2026-12-24T09:20:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    }

    for (const r of [recE018, recE019, recPendingPhoto]) {
      records.set(r.recordId, r)
      revisions.set(r.recordId, [
        {
          revisionId: r.revisionId,
          version: r.version,
          action: 'edit',
          authorLabel: '甲账号（合成）',
          createdAt: r.createdAt,
          reason: '初始创建',
          snapshot: structuredClone(r),
        },
      ])
    }

    queueItems = [
      {
        id: MOBILE_HISTORY_ALPHA_IDS.queueFailedId,
        recordId: MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto,
        title: 'E-020 手机现场连拍观察',
        kind: 'source',
        saveState: { state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true },
        updatedAt: '2026-12-24T09:21:00.000Z',
        totalSlots: 2,
        verifiedSlots: 1,
        pendingSlots: 0,
        failedSlots: 1,
        externalSlots: 0,
        errorCode: 'NETWORK_INTERRUPTED',
        retryCount: 1,
        canCancel: true,
        canSwitchToExternal: true,
        canDiscardLocal: true,
        slots: [
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal1,
            name: 'mobile-shot-1.png',
            bytes: 4096,
            status: 'verified',
          },
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcPendingLocal2,
            name: 'mobile-shot-2.png',
            bytes: 5120,
            status: 'failed',
            errorCode: 'NETWORK_INTERRUPTED',
          },
        ],
      },
      {
        id: MOBILE_HISTORY_ALPHA_IDS.queuePendingId,
        recordId: MOBILE_HISTORY_ALPHA_IDS.recE019,
        title: 'E-019 柠檬酸缓冲液对照组复测',
        kind: 'record_patch',
        saveState: { state: 'local' },
        updatedAt: '2026-12-24T09:25:00.000Z',
        totalSlots: 0,
        verifiedSlots: 0,
        pendingSlots: 0,
        failedSlots: 0,
        externalSlots: 0,
        canCancel: true,
        canDiscardLocal: true,
      },
      {
        id: MOBILE_HISTORY_ALPHA_IDS.queueSyncedId,
        recordId: MOBILE_HISTORY_ALPHA_IDS.recE018,
        title: 'E-018 苹果酸 pH 2.5 B 组滴定',
        kind: 'source',
        saveState: { state: 'synced' },
        updatedAt: '2026-12-24T08:11:00.000Z',
        totalSlots: 1,
        verifiedSlots: 1,
        pendingSlots: 0,
        failedSlots: 0,
        externalSlots: 0,
        slots: [
          {
            localFileId: MOBILE_HISTORY_ALPHA_IDS.srcE018Local1,
            name: 'e018-bench-page1.png',
            bytes: 2048,
            status: 'verified',
          },
        ],
      },
    ]
  } else {
    const srcBeta: SourceDetail = {
      sourceId: MOBILE_HISTORY_BETA_IDS.srcBetaNote,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-24T10:00:00.000Z',
      note: '乙账号独立空间原件',
      files: [],
      source: { kind: 'text', text: 'B-901 乙账号隔离实验记录' },
    }
    sources.set(srcBeta.sourceId, [srcBeta])
    const recB901: RecordDetail = {
      recordId: MOBILE_HISTORY_BETA_IDS.recB901,
      version: 1,
      revisionId: makeSyntheticUuid(501),
      kind: 'experiment',
      body: 'B-901 乙账号隔离实验记录（绝不可泄漏给甲账号）',
      sections: {},
      occurred: { precision: 'day', localDate: '2026-12-24' },
      execution: 'draft',
      filing: 'unfiled',
      runId: MOBILE_HISTORY_BETA_IDS.runB901,
      sourceRefs: [{ sourceId: srcBeta.sourceId, version: 1 }],
      relatedIds: [],
      createdAt: '2026-12-24T10:05:00.000Z',
      modifiedAt: '2026-12-24T10:05:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    }
    records.set(recB901.recordId, recB901)
    revisions.set(recB901.recordId, [
      {
        revisionId: recB901.revisionId,
        version: 1,
        action: 'edit',
        authorLabel: '乙账号（合成）',
        createdAt: recB901.createdAt,
        reason: '初始创建',
        snapshot: structuredClone(recB901),
      },
    ])
    queueItems = [
      {
        id: MOBILE_HISTORY_BETA_IDS.queueBetaId,
        recordId: MOBILE_HISTORY_BETA_IDS.recB901,
        title: 'B-901 乙账号隔离待传项',
        kind: 'draft',
        saveState: { state: 'local' },
        updatedAt: '2026-12-24T10:06:00.000Z',
        totalSlots: 0,
        verifiedSlots: 0,
        pendingSlots: 0,
        failedSlots: 0,
        externalSlots: 0,
      },
    ]
  }

  let simulatedRemoteBump: { recordId: string, body: string } | null = null

  const port: MobileHistoryPort = {
    async search(req, signal) {
      signal?.throwIfAborted()
      const latestSources = Array.from(sources.values()).map((vers) => {
        const { parentVersion: _p, duplicates: _d, ...rest } = vers[vers.length - 1]!
        return rest
      })
      const pinnedSources = Array.from(sources.values())
        .flat()
        .map(({ parentVersion: _p, duplicates: _d, ...rest }) => rest)
      const out = executeCatalogSearch({
        records: Array.from(records.values()),
        folders: [],
        sources: latestSources,
        pinnedSources,
        hasSourcePort: true,
        query: req.query,
        mode: req.mode,
        filters: {
          ...(req.filters.dateFrom ? { dateFrom: req.filters.dateFrom } : {}),
          ...(req.filters.dateTo ? { dateTo: req.filters.dateTo } : {}),
          ...(req.filters.kinds ? { kinds: req.filters.kinds as never } : {}),
          ...(req.filters.unfiledOnly ? { unfiledOnly: true } : {}),
          ...(req.filters.untranscribedImagesOnly ? { untranscribedImagesOnly: true } : {}),
        },
      })
      const limit = req.limit ?? 20
      const startIdx = req.cursor ? Number.parseInt(req.cursor, 10) || 0 : 0
      const slice = out.candidates.slice(startIdx, startIdx + limit).map((c) => c.hit)
      const nextCursor = startIdx + limit < out.candidates.length ? String(startIdx + limit) : null
      return {
        items: slice,
        nextCursor,
        distinctRunCount: out.distinctRunCount,
        totalMatched: out.candidates.length,
        asOf: '2026-12-25T00:35:00.000Z',
        parsedChips: out.parsedChips,
      }
    },

    async readRecord(recordId, signal) {
      signal?.throwIfAborted()
      const rec = records.get(recordId)
      if (!rec) throw Object.assign(new Error('NOT_FOUND'), { status: 404, message: 'NOT_FOUND' })
      return structuredClone(rec)
    },

    async listRecordRevisions(recordId, signal) {
      signal?.throwIfAborted()
      return structuredClone(revisions.get(recordId) ?? [])
    },

    async patchRecord(recordId, patch: PatchRecord, signal) {
      signal?.throwIfAborted()
      const current = records.get(recordId)
      if (!current) throw Object.assign(new Error('NOT_FOUND'), { status: 404, message: 'NOT_FOUND' })
      if (simulatedRemoteBump && simulatedRemoteBump.recordId === recordId) {
        const bump = simulatedRemoteBump
        simulatedRemoteBump = null
        const prevSnap = structuredClone(current)
        const remoteNext: RecordDetail = {
          ...structuredClone(current),
          version: current.version + 1,
          revisionId: makeSyntheticUuid(++seq),
          body: bump.body,
          modifiedAt: '2026-12-25T00:40:00.000Z',
        }
        records.set(recordId, remoteNext)
        revisions.get(recordId)?.unshift({
          revisionId: remoteNext.revisionId,
          version: remoteNext.version,
          action: 'edit',
          authorLabel: '桌面端并发编辑',
          createdAt: remoteNext.modifiedAt,
          reason: '桌面端先行保存',
          snapshot: structuredClone(remoteNext),
        })
        throw {
          status: 409,
          message: 'VERSION_CONFLICT',
          details: {
            targetId: recordId,
            baseVersion: prevSnap.version,
            currentVersion: remoteNext.version,
            base: {
              body: prevSnap.body,
              sections: prevSnap.sections,
              occurred: prevSnap.occurred,
              execution: prevSnap.execution,
              filing: prevSnap.filing,
              sourceRefs: prevSnap.sourceRefs,
              relatedIds: prevSnap.relatedIds,
              events: prevSnap.events,
            },
            current: {
              body: remoteNext.body,
              sections: remoteNext.sections,
              occurred: remoteNext.occurred,
              execution: remoteNext.execution,
              filing: remoteNext.filing,
              sourceRefs: remoteNext.sourceRefs,
              relatedIds: remoteNext.relatedIds,
              events: remoteNext.events,
            },
          },
        }
      }
      if (patch.baseVersion !== current.version) {
        const prevRev = (revisions.get(recordId) ?? []).find((r) => r.version === patch.baseVersion)
        const baseRec = prevRev?.snapshot ?? current
        throw {
          status: 409,
          message: 'VERSION_CONFLICT',
          details: {
            targetId: recordId,
            baseVersion: patch.baseVersion,
            currentVersion: current.version,
            base: {
              body: baseRec.body,
              sections: baseRec.sections,
              occurred: baseRec.occurred,
              execution: baseRec.execution,
              filing: baseRec.filing,
              sourceRefs: baseRec.sourceRefs,
              relatedIds: baseRec.relatedIds,
              events: baseRec.events,
            },
            current: {
              body: current.body,
              sections: current.sections,
              occurred: current.occurred,
              execution: current.execution,
              filing: current.filing,
              sourceRefs: current.sourceRefs,
              relatedIds: current.relatedIds,
              events: current.events,
            },
          },
        }
      }
      const nextRec: RecordDetail = {
        ...structuredClone(current),
        version: current.version + 1,
        revisionId: makeSyntheticUuid(++seq),
        body: patch.changes.body ?? current.body,
        sections: { ...current.sections, ...(patch.changes.sections ?? {}) },
        occurred: patch.changes.occurred ? structuredClone(patch.changes.occurred) : current.occurred,
        execution: patch.changes.execution ?? current.execution,
        filing: patch.changes.filing ?? current.filing,
        sourceRefs: patch.changes.sourceRefs
          ? structuredClone(patch.changes.sourceRefs)
          : current.sourceRefs,
        relatedIds: patch.changes.relatedIds ? [...patch.changes.relatedIds] : current.relatedIds,
        events: patch.changes.event
          ? [
              ...current.events,
              {
                id: makeSyntheticUuid(++seq),
                ...structuredClone(patch.changes.event),
                recordedAt: '2026-12-25T00:42:00.000Z',
              },
            ]
          : current.events,
        modifiedAt: '2026-12-25T00:42:00.000Z',
      }
      records.set(recordId, nextRec)
      revisions.get(recordId)?.unshift({
        revisionId: nextRec.revisionId,
        version: nextRec.version,
        action: 'edit',
        authorLabel: '手机端编辑',
        createdAt: nextRec.modifiedAt,
        reason: patch.reason ?? null,
        snapshot: structuredClone(nextRec),
      })
      return structuredClone(nextRec)
    },

    async createRecord(payload: CreateRecord, signal): Promise<RecordReceipt> {
      signal?.throwIfAborted()
      const newId = makeSyntheticUuid(++seq)
      const revId = makeSyntheticUuid(++seq)
      const now = '2026-12-25T00:43:00.000Z'
      const created: RecordDetail = {
        recordId: newId,
        version: 1,
        revisionId: revId,
        kind: payload.kind,
        body: payload.body ?? '',
        sections: payload.sections ?? {},
        occurred: payload.occurred
          ? structuredClone(payload.occurred)
          : { precision: 'unknown', localDate: null },
        execution: payload.execution ?? 'draft',
        filing: payload.filing ?? 'unfiled',
        sourceRefs: payload.sourceRefs ? structuredClone(payload.sourceRefs) : [],
        relatedIds: payload.relatedIds ? [...payload.relatedIds] : [],
        createdAt: now,
        modifiedAt: now,
        events: [],
        mergedInto: null,
        mergedIds: [],
      }
      records.set(newId, created)
      revisions.set(newId, [
        {
          revisionId: revId,
          version: 1,
          action: 'edit',
          authorLabel: '另存为新记录',
          createdAt: now,
          reason: '冲突另存为独立记录',
          snapshot: structuredClone(created),
        },
      ])
      return {
        recordId: newId,
        version: 1,
        revisionId: revId,
      }
    },

    async restoreRevision(revisionId, payload, signal) {
      signal?.throwIfAborted()
      for (const [recordId, list] of revisions.entries()) {
        const target = list.find((r) => r.revisionId === revisionId)
        if (!target?.snapshot) continue
        const current = records.get(recordId)
        if (!current) break
        if (payload.baseVersion !== current.version) {
          throw { status: 409, message: 'VERSION_CONFLICT' }
        }
        const restored: RecordDetail = {
          ...structuredClone(target.snapshot),
          recordId,
          version: current.version + 1,
          revisionId: makeSyntheticUuid(++seq),
          modifiedAt: '2026-12-25T00:44:00.000Z',
        }
        records.set(recordId, restored)
        list.unshift({
          revisionId: restored.revisionId,
          version: restored.version,
          action: 'edit',
          authorLabel: '历史版本恢复',
          createdAt: restored.modifiedAt,
          reason: payload.reason,
          snapshot: structuredClone(restored),
        })
        return structuredClone(restored)
      }
      throw Object.assign(new Error('NOT_FOUND'), { status: 404 })
    },

    async listSources(signal) {
      signal?.throwIfAborted()
      return Array.from(sources.values()).map((vers) => structuredClone(vers[vers.length - 1]!))
    },

    async readSourceVersion(sourceId, version, signal) {
      signal?.throwIfAborted()
      const hit = sources.get(sourceId)?.find((v) => v.version === version)
      return hit ? structuredClone(hit) : null
    },

    async listSourceVersions(sourceId, signal) {
      signal?.throwIfAborted()
      return structuredClone(sources.get(sourceId) ?? [])
    },

    getPagePreviewAssets(sourceId, version) {
      return structuredClone(pageAssets.get(`${sourceId}@${version}`) ?? [])
    },

    async listQueueItems(signal) {
      signal?.throwIfAborted()
      return {
        items: structuredClone(queueItems),
        lastSyncedAt,
        asOf: '2026-12-25T00:45:00.000Z',
      }
    },

    subscribeQueue(listener) {
      queueListeners.add(listener)
      return () => {
        queueListeners.delete(listener)
      }
    },

    async retryQueueItem(item: SyncQueueItem, slot?: QueueFileSlotStatus, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const now = '2026-12-25T00:46:00.000Z'
      // When retrying the pending-photo failed slot, mark BOTH the queue item AND the SourceDetail slot verified!
      if (item.recordId === MOBILE_HISTORY_ALPHA_IDS.recPendingPhoto) {
        const srcList = sources.get(MOBILE_HISTORY_ALPHA_IDS.srcPendingPhoto)
        if (srcList?.[0]) {
          srcList[0] = {
            ...srcList[0],
            files: srcList[0].files.map((f) =>
              !slot || f.localFileId === slot.localFileId ? { ...f, state: 'verified' } : f,
            ),
          }
        }
      }
      queueItems = queueItems.map((q) => {
        if (q.id !== item.id) return q
        const nextSlots = q.slots?.map((s) =>
          !slot || s.localFileId === slot.localFileId
            ? { ...s, status: 'verified' as const, errorCode: undefined }
            : s,
        )
        const failedLeft = nextSlots ? nextSlots.filter((s) => s.status === 'failed').length : 0
        const pendingLeft = nextSlots
          ? nextSlots.filter((s) => s.status === 'pending' || s.status === 'uploading').length
          : 0
        const verifiedNow = nextSlots ? nextSlots.filter((s) => s.status === 'verified').length : q.totalSlots
        return {
          ...q,
          saveState:
            failedLeft === 0 && pendingLeft === 0
              ? { state: 'synced' }
              : { state: 'partial', pendingCount: pendingLeft + failedLeft },
          verifiedSlots: verifiedNow,
          failedSlots: failedLeft,
          pendingSlots: pendingLeft,
          errorCode: undefined,
          retryCount: (q.retryCount ?? 0) + 1,
          updatedAt: now,
          ...(nextSlots ? { slots: nextSlots } : {}),
        }
      })
      lastSyncedAt = now
      notifyQueue()
      return {
        itemId: item.id,
        ...(item.recordId ? { recordId: item.recordId } : {}),
        updatedItems: structuredClone(queueItems),
        lastSyncedAt,
        asOf: now,
      }
    },

    async retryAllFailed(items, signal) {
      signal?.throwIfAborted()
      for (const it of items) {
        await port.retryQueueItem!(it, undefined, signal)
      }
      return {
        updatedItems: structuredClone(queueItems),
        lastSyncedAt,
        asOf: '2026-12-25T00:47:00.000Z',
      }
    },

    async cancelQueueItem(item, signal) {
      signal?.throwIfAborted()
      queueItems = queueItems.map((q) =>
        q.id === item.id ? { ...q, saveState: { state: 'local' } } : q,
      )
      notifyQueue()
      return { itemId: item.id, updatedItems: structuredClone(queueItems) }
    },

    async discardLocalItem(item, signal) {
      signal?.throwIfAborted()
      queueItems = queueItems.filter((q) => q.id !== item.id)
      notifyQueue()
      return { itemId: item.id, updatedItems: structuredClone(queueItems) }
    },
  }

  return {
    port,
    getRecord: (id: string) => records.get(id),
    scheduleRemoteConflictOnNextPatch: (recordId: string, remoteBody: string) => {
      simulatedRemoteBump = { recordId, body: remoteBody }
    },
    setQueueItems: (next: SyncQueueItem[]) => {
      queueItems = structuredClone(next)
      notifyQueue()
    },
  }
}

export type MobileHistoryHarnessController = {
  readonly getState: () => MobileHistoryStateSnapshot | null
  readonly switchAccount: (account: 'alpha' | 'beta') => void
  readonly setOffline: (offline: boolean) => void
  readonly setSessionExpired: (expired: boolean) => void
  readonly triggerRemoteConflictOnNextSave: (recordId: string, remoteBody: string) => void
  readonly openRecordById: (recordId: string) => Promise<void>
  readonly handleBack: (eventId?: string) => unknown
  readonly unmount: () => void
}

export function mountMobileHistoryHarness(
  container: HTMLElement,
  options?: {
    readonly initialSurface?: MobileHistorySurface | undefined
    readonly initialQueueFilter?: QueueFilter | undefined
  },
): MobileHistoryHarnessController {
  const alpha = createSyntheticMobileHistorySpace('alpha')
  const beta = createSyntheticMobileHistorySpace('beta')
  const handleRef = createRef<MobileHistoryHandle | null>()

  let setAccountExternal: ((next: 'alpha' | 'beta') => void) | null = null
  let setOfflineExternal: ((next: boolean) => void) | null = null
  let setExpiredExternal: ((next: boolean) => void) | null = null

  function HarnessRoot() {
    const [account, setAccount] = useState<'alpha' | 'beta'>('alpha')
    const [offline, setOffline] = useState(false)
    const [expired, setExpired] = useState(false)
    setAccountExternal = setAccount
    setOfflineExternal = setOffline
    setExpiredExternal = setExpired

    const active = account === 'alpha' ? alpha : beta
    return createElement(MobileHistoryPage, {
      scopeKey: `n09-harness-${account}`,
      port: active.port,
      initialSurface: options?.initialSurface ?? 'history',
      initialQueueFilter: options?.initialQueueFilter ?? 'all',
      offline,
      sessionExpired: expired,
      controllerRef: handleRef,
      onOpenAccount: () => setExpired(false),
    })
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(HarnessRoot)))

  return {
    getState: () => handleRef.current?.getState() ?? null,
    switchAccount: (acc) => setAccountExternal?.(acc),
    setOffline: (val) => setOfflineExternal?.(val),
    setSessionExpired: (val) => setExpiredExternal?.(val),
    triggerRemoteConflictOnNextSave: (recordId, body) =>
      alpha.scheduleRemoteConflictOnNextPatch(recordId, body),
    openRecordById: async (recordId) => {
      await handleRef.current?.openRecordById(recordId)
    },
    handleBack: (eventId) => handleRef.current?.handleBack(eventId),
    unmount: () => root.unmount(),
  }
}
