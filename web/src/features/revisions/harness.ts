import { createElement, createRef, StrictMode, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  CreateRecord,
  PatchRecord,
  RecordDetail,
  RecordReceipt,
  SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  RecordRevisionSnapshot,
  ResolvedPinnedSourceRef,
  SubsequentRevisionSummary,
} from '../../../../modules/evidence/index.ts'
import { RevisionEvidenceWorkspace } from './RevisionEvidenceWorkspace.tsx'
import type {
  ActiveRevisionConflict,
  RevisionEvidencePort,
  RevisionEvidenceWorkspaceHandle,
  RevisionEvidenceWorkspaceStateSnapshot,
  RevisionResolutionOutcome,
  SourcePagePreviewAsset,
} from './types.ts'

// --- Pure browser/Node synthetic raster PNG builder (zlib stored blocks, ZERO SVG, ZERO Node imports) ---

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table.push(c >>> 0)
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    const entry = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff] ?? 0
    crc = entry ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let a = 1
  let b = 0
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff
  buf[offset + 1] = (value >>> 16) & 0xff
  buf[offset + 2] = (value >>> 8) & 0xff
  buf[offset + 3] = value & 0xff
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  writeU32BE(out, 0, data.length)
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i)
  }
  out.set(data, 8)
  const crc = crc32(out.subarray(4, 8 + data.length))
  writeU32BE(out, 8 + data.length, crc)
  return out
}

function zlibStore(raw: Uint8Array): Uint8Array {
  // Single uncompressed deflate block (valid for payloads up to 65535 bytes)
  const len = raw.length
  const out = new Uint8Array(2 + 5 + len + 4)
  out[0] = 0x78
  out[1] = 0x01
  out[2] = 0x01 // BFINAL=1, BTYPE=00
  out[3] = len & 0xff
  out[4] = (len >>> 8) & 0xff
  const nlen = ~len & 0xffff
  out[5] = nlen & 0xff
  out[6] = (nlen >>> 8) & 0xff
  out.set(raw, 7)
  writeU32BE(out, 7 + len, adler32(raw))
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

export function createSyntheticQuadrantPngDataUrl(width = 60, height = 40): string {
  const ihdr = new Uint8Array(13)
  writeU32BE(ihdr, 0, width)
  writeU32BE(ihdr, 4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = 1 + width * 3
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      const right = x >= width / 2
      const bottom = y >= height / 2
      // 4 distinct quadrants so EXIF rotation is visually verifiable
      if (!right && !bottom) {
        raw[px] = 12
        raw[px + 1] = 104
        raw[px + 2] = 93
      } else if (right && !bottom) {
        raw[px] = 30
        raw[px + 1] = 64
        raw[px + 2] = 175
      } else if (!right && bottom) {
        raw[px] = 217
        raw[px + 1] = 119
        raw[px + 2] = 6
      } else {
        raw[px] = 185
        raw[px + 1] = 28
        raw[px + 2] = 28
      }
    }
  }

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunks = [
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlibStore(raw)),
    makePngChunk('IEND', new Uint8Array(0)),
  ]
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0)
  const merged = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return `data:image/png;base64,${bytesToBase64(merged)}`
}

// --- Synthetic A12 fixtures (strictly synthetic data, zero real lab files) ---

export const HARNESS_RECORD_A_ID = '11111111-1111-4111-8111-111111111111'
export const HARNESS_RECORD_B_ID = '22222222-2222-4222-8222-222222222222'
export const HARNESS_CREATED_ID = '33333333-3333-4333-8333-333333333333'
export const HARNESS_RUN_ID = '44444444-4444-4444-8444-444444444444'
export const HARNESS_SRC_TEXT_ID = '55555555-5555-4555-8555-555555555551'
export const HARNESS_SRC_MANAGED_ID = '55555555-5555-4555-8555-555555555552'
export const HARNESS_SRC_EXTERNAL_ID = '55555555-5555-4555-8555-555555555553'
export const HARNESS_REL_1_ID = '66666666-6666-4666-8666-666666666661'
export const HARNESS_REL_2_ID = '66666666-6666-4666-8666-666666666662'
export const HARNESS_REL_3_ID = '66666666-6666-4666-8666-666666666663'

const FILE_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const FILE_B_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const FILE_C_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const FILE_DERIVED_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
const LOCAL_A_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const LOCAL_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const LOCAL_C_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'
const LOCAL_DERIVED_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4'
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)
const SHA_DERIVED = 'd'.repeat(64)

export const HARNESS_SAMPLE_TEXT =
  '🧪催化体系B组：阴极电位−1.40 V，🇨🇳控温25.0℃，👨‍🔬补加50 μL缓冲液。\n复测结果✅稳定。'

const REF_TEXT_PINNED: SourceRef = {
  sourceId: HARNESS_SRC_TEXT_ID,
  version: 1,
  locator: { kind: 'text', start: 8, end: 27 }, // 阴极电位−1.40 V，🇨🇳控温25.0℃
}

const REF_REGION_PINNED: SourceRef = {
  sourceId: HARNESS_SRC_MANAGED_ID,
  version: 1,
  locator: { kind: 'region', page: 1, x: 0.1, y: 0.15, w: 0.45, h: 0.35 },
}

const REF_CELL_PINNED: SourceRef = {
  sourceId: HARNESS_SRC_EXTERNAL_ID,
  version: 1,
  locator: { kind: 'cell', sheet: '电化学汇总', row: 12, column: 28 },
}

const REF_WHOLE_PINNED: SourceRef = {
  sourceId: HARNESS_SRC_EXTERNAL_ID,
  version: 1,
}

export function createHarnessSourceVersions(): readonly SourceDetail[] {
  return [
    {
      sourceId: HARNESS_SRC_TEXT_ID,
      version: 1,
      parentVersion: null,
      note: '原始合成文本日志',
      files: [],
      source: { kind: 'text', text: HARNESS_SAMPLE_TEXT },
      createdAt: '2026-04-12T08:00:00.000Z',
    },
    {
      sourceId: HARNESS_SRC_MANAGED_ID,
      version: 1,
      parentVersion: null,
      note: '初始三页板图（page-A 居首）',
      files: [
        { localFileId: LOCAL_A_ID, fileId: FILE_A_ID, state: 'verified' },
        { localFileId: LOCAL_B_ID, fileId: FILE_B_ID, state: 'verified' },
        { localFileId: LOCAL_C_ID, fileId: FILE_C_ID, state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: LOCAL_A_ID, name: 'plate-A-exif6.png', bytes: 7240, mediaType: 'image/png', sha256: SHA_A },
          { localFileId: LOCAL_B_ID, name: 'plate-B-eis.png', bytes: 7241, mediaType: 'image/png', sha256: SHA_B },
          { localFileId: LOCAL_C_ID, name: 'plate-C-notes.png', bytes: 7242, mediaType: 'image/png', sha256: SHA_C },
        ],
      },
      createdAt: '2026-04-12T08:05:00.000Z',
    },
    {
      sourceId: HARNESS_SRC_MANAGED_ID,
      version: 2,
      parentVersion: 1,
      note: '重排页序 [C, A, B]：原第 1 页 plate-A 移至第 2 页',
      files: [
        { localFileId: LOCAL_C_ID, fileId: FILE_C_ID, state: 'verified' },
        { localFileId: LOCAL_A_ID, fileId: FILE_A_ID, state: 'verified' },
        { localFileId: LOCAL_B_ID, fileId: FILE_B_ID, state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: LOCAL_C_ID, name: 'plate-C-notes.png', bytes: 7242, mediaType: 'image/png', sha256: SHA_C },
          { localFileId: LOCAL_A_ID, name: 'plate-A-exif6.png', bytes: 7240, mediaType: 'image/png', sha256: SHA_A },
          { localFileId: LOCAL_B_ID, name: 'plate-B-eis.png', bytes: 7241, mediaType: 'image/png', sha256: SHA_B },
        ],
      },
      createdAt: '2026-04-12T08:15:00.000Z',
    },
    {
      sourceId: HARNESS_SRC_MANAGED_ID,
      version: 3,
      parentVersion: 2,
      note: '派生重扫版本（原 plate-A 已替换）',
      files: [
        { localFileId: LOCAL_DERIVED_ID, fileId: FILE_DERIVED_ID, state: 'verified' },
        { localFileId: LOCAL_B_ID, fileId: FILE_B_ID, state: 'verified' },
      ],
      source: {
        kind: 'managed',
        files: [
          { localFileId: LOCAL_DERIVED_ID, name: 'plate-A-rescan.png', bytes: 7300, mediaType: 'image/png', sha256: SHA_DERIVED },
          { localFileId: LOCAL_B_ID, name: 'plate-B-eis.png', bytes: 7241, mediaType: 'image/png', sha256: SHA_B },
        ],
      },
      createdAt: '2026-04-12T08:25:00.000Z',
    },
    {
      sourceId: HARNESS_SRC_EXTERNAL_ID,
      version: 1,
      parentVersion: null,
      note: '工作站表格位置登记',
      files: [],
      source: {
        kind: 'external',
        locator: 'D:/synthetic-lab/cv-summary-2026.xlsx',
        device: '电化学工作站-A2',
      },
      createdAt: '2026-04-12T08:10:00.000Z',
    },
  ]
}

export function createHarnessPageAssets(): readonly SourcePagePreviewAsset[] {
  const pngUrl = createSyntheticQuadrantPngDataUrl(60, 40)
  return [
    {
      sourceId: HARNESS_SRC_MANAGED_ID,
      version: 1,
      page: 1,
      imageUrl: pngUrl,
      rawWidth: 60,
      rawHeight: 40,
      orientation: 6,
      alt: '合成四象限板图 plate-A（EXIF 6 顺时针 90°）',
    },
    {
      sourceId: HARNESS_SRC_MANAGED_ID,
      version: 2,
      page: 2,
      imageUrl: pngUrl,
      rawWidth: 60,
      rawHeight: 40,
      orientation: 6,
      alt: '合成四象限板图 plate-A（v2 重排至第 2 页）',
    },
  ]
}

export function createHarnessRecordA(): RecordDetail {
  return {
    recordId: HARNESS_RECORD_A_ID,
    version: 2,
    revisionId: '99999999-9999-4999-8999-999999999902',
    runId: HARNESS_RUN_ID,
    kind: 'experiment',
    body: '🧪协作者 v2 正文：阴极电位 −1.50 V，延长极化 45 min。',
    sections: {
      purpose: '评估 Pt/C 催化层稳定性',
      procedure: '1. 氮气吹扫 20 min\n2. 恒电位极化 45 min',
      result: '法拉第效率 88.1%（服务器 v2 复核）',
    },
    occurred: { precision: 'day', localDate: '2026-04-12' },
    execution: 'running',
    filing: 'partial',
    sourceRefs: [REF_TEXT_PINNED, REF_REGION_PINNED, REF_CELL_PINNED, REF_WHOLE_PINNED],
    relatedIds: [HARNESS_REL_1_ID, HARNESS_REL_3_ID],
    events: [
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        kind: 'measurement',
        occurred: { precision: 'minute', localDate: '2026-04-12', localTime: '09:30' },
        body: '完成首轮 CV 扫描测定',
        sourceRefs: [REF_TEXT_PINNED],
        recordedAt: '2026-04-12T09:35:00.000Z',
      },
    ],
    mergedInto: null,
    mergedIds: [],
    createdAt: '2026-04-12T08:00:00.000Z',
    modifiedAt: '2026-04-12T09:40:00.000Z',
  }
}

export function createHarnessRecordB(): RecordDetail {
  return {
    recordId: HARNESS_RECORD_B_ID,
    version: 1,
    revisionId: '99999999-9999-4999-8999-9999999999b1',
    kind: 'note',
    body: '账号 B 独立研究记录（无冲突、无跨账号草稿泄漏）。',
    sections: {},
    occurred: { precision: 'unknown', localDate: null },
    execution: 'draft',
    filing: 'unfiled',
    sourceRefs: [],
    relatedIds: [],
    events: [],
    mergedInto: null,
    mergedIds: [],
    createdAt: '2026-04-12T10:00:00.000Z',
    modifiedAt: '2026-04-12T10:00:00.000Z',
  }
}

export function createHarnessConflictV2(): ActiveRevisionConflict {
  const base: RecordRevisionSnapshot = {
    body: '🧪基线 v1 正文：阴极电位 −1.40 V，控温 25.0 ℃。',
    sections: {
      purpose: '评估 Pt/C 催化层稳定性',
      procedure: '1. 氮气吹扫 15 min\n2. 恒电位极化 30 min',
      result: '法拉第效率 86.2%',
    },
    occurred: { precision: 'day', localDate: '2026-04-12' },
    execution: 'running',
    filing: 'partial',
    sourceRefs: [REF_TEXT_PINNED, REF_REGION_PINNED],
    relatedIds: [HARNESS_REL_1_ID],
    runId: HARNESS_RUN_ID,
    events: createHarnessRecordA().events,
  }
  const local: RecordRevisionSnapshot = {
    ...base,
    body: '🧪本机修改正文：阴极电位 −1.45 V，补加 50 μL 缓冲液。',
    sections: {
      ...base.sections,
      purpose: '评估 Pt/C 与 Ru 掺杂催化层稳定性',
      result: '法拉第效率 89.4%（本机核算）',
    },
    sourceRefs: [REF_TEXT_PINNED, REF_REGION_PINNED, REF_CELL_PINNED],
    relatedIds: [HARNESS_REL_1_ID, HARNESS_REL_2_ID],
  }
  const current: RecordRevisionSnapshot = {
    ...base,
    body: '🧪协作者 v2 正文：阴极电位 −1.50 V，延长极化 45 min。',
    sections: {
      ...base.sections,
      procedure: '1. 氮气吹扫 20 min\n2. 恒电位极化 45 min',
      result: '法拉第效率 88.1%（服务器 v2 复核）',
    },
    sourceRefs: [REF_TEXT_PINNED, REF_REGION_PINNED, REF_WHOLE_PINNED],
    relatedIds: [HARNESS_REL_1_ID, HARNESS_REL_3_ID],
  }
  const subsequentRevisions: SubsequentRevisionSummary[] = [
    {
      revisionId: '99999999-9999-4999-8999-999999999902',
      version: 2,
      action: 'patch',
      authorLabel: '陈博',
      createdAt: '2026-04-12T09:40:00.000Z',
      reason: '补充极化时间与 v2 复核结果',
    },
  ]
  return {
    recordId: HARNESS_RECORD_A_ID,
    baseVersion: 1,
    currentVersion: 2,
    base,
    local,
    current,
    subsequentRevisions,
  }
}

export function createHarnessConflictV3(): ActiveRevisionConflict {
  const v2 = createHarnessConflictV2()
  return {
    ...v2,
    currentVersion: 3,
    current: {
      ...v2.current,
      body: '🧪协作者 v3 最新正文：阴极电位 −1.52 V，延长极化 60 min。',
      sections: {
        ...v2.current.sections,
        result: '法拉第效率 88.9%（服务器 v3 终审）',
      },
    },
    subsequentRevisions: [
      ...(v2.subsequentRevisions ?? []),
      {
        revisionId: '99999999-9999-4999-8999-999999999903',
        version: 3,
        action: 'patch',
        authorLabel: '林工',
        createdAt: '2026-04-12T10:05:00.000Z',
        reason: 'v3 终审补充 60 min 极化数据',
      },
    ],
  }
}

export type RevisionHarnessScenario = 'default' | 'conflict' | 'read-only' | 'offline'

export type RevisionHarnessEventLog = {
  patches: Array<{ readonly recordId: string, readonly patch: PatchRecord }>
  creates: CreateRecord[]
  createdSourceRefs: SourceRef[]
  inspectedRefs: Array<{ readonly ref: SourceRef, readonly resolved: ResolvedPinnedSourceRef }>
  resolvedOutcomes: RevisionResolutionOutcome[]
}

export type MountRevisionHarnessOptions = {
  readonly scenario?: RevisionHarnessScenario | undefined
  readonly scopeKey?: string | number | undefined
  readonly initialTab?: 'evidence' | 'revisions' | undefined
  readonly readOnly?: boolean | undefined
  readonly offline?: boolean | undefined
}

export type RevisionHarnessController = {
  readonly getLog: () => RevisionHarnessEventLog
  readonly getState: () => RevisionEvidenceWorkspaceStateSnapshot
  readonly switchToScopeB: () => void
  readonly switchToScopeA: () => void
  readonly remountScopeAConflictV2: () => void
  readonly pushNewerConflictV3: () => void
  readonly pushRecordVersionV3: () => void
  readonly pushUpdatedLocalBodySameVersion: (nextLocalBody: string) => void
  readonly injectNextPatchConflictV3: () => void
  readonly injectNextPatchCrossRecordConflictB: () => void
  readonly injectNextPatchReusedRevisionId: () => void
  readonly injectNextPatchMutatedRunId: () => void
  readonly injectNextPatchDroppedEventsDetail: () => void
  readonly injectNextCreateReusedSourceRecordId: () => void
  readonly injectNextObserverThrow: () => void
  readonly injectNextPatchMalformedReceipt: () => void
  readonly injectNextPatchSecretError: () => void
  readonly unmount: () => void
}

type HarnessPatch = {
  scopeKey?: string | number | undefined
  record?: RecordDetail | undefined
  activeConflict?: ActiveRevisionConflict | null | undefined
  readOnly?: boolean | undefined
  offline?: boolean | undefined
}

export function mountRevisionEvidenceHarness(
  container: HTMLElement,
  options: MountRevisionHarnessOptions = {},
): RevisionHarnessController {
  const log: RevisionHarnessEventLog = {
    patches: [],
    creates: [],
    createdSourceRefs: [],
    inspectedRefs: [],
    resolvedOutcomes: [],
  }

  let remountSeq = 0
  let nextPatchBehavior:
    | 'ok'
    | 'conflict_v3'
    | 'conflict_record_b'
    | 'reused_revision_id'
    | 'mutated_run_id'
    | 'dropped_events_detail'
    | 'malformed_receipt'
    | 'secret_error' = 'ok'
  let nextCreateBehavior: 'ok' | 'reused_source_record_id' = 'ok'
  let nextObserverThrows = false

  const port: RevisionEvidencePort = {
    async patchRecord(recordId, patch): Promise<RecordDetail | RecordReceipt> {
      log.patches.push({ recordId, patch })
      const behavior = nextPatchBehavior
      nextPatchBehavior = 'ok'
      if (behavior === 'conflict_v3') {
        const v2 = createHarnessConflictV2()
        const v3 = createHarnessConflictV3()
        // Mirror real A05 server/src/records/store.ts:baseline(db, id, patch.baseVersion):
        // baseVersion === patch.baseVersion (2) and base === server snapshot at v2!
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: v3.recordId,
            baseVersion: patch.baseVersion,
            currentVersion: v3.currentVersion,
            base: v2.current,
            current: v3.current,
            subsequentRevisions: (v3.subsequentRevisions ?? []).filter(
              (rev) => rev.version > patch.baseVersion,
            ),
          },
        })
      }
      if (behavior === 'conflict_record_b') {
        const recB = createHarnessRecordB()
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: HARNESS_RECORD_B_ID,
            baseVersion: patch.baseVersion,
            currentVersion: patch.baseVersion + 1,
            base: null,
            current: {
              body: recB.body,
              sections: recB.sections,
              occurred: recB.occurred,
              execution: recB.execution,
              filing: recB.filing,
              sourceRefs: recB.sourceRefs,
              relatedIds: recB.relatedIds,
            },
          },
        })
      }
      if (behavior === 'reused_revision_id') {
        return {
          recordId,
          version: patch.baseVersion + 1,
          revisionId: createHarnessRecordA().revisionId,
          runId: HARNESS_RUN_ID,
        }
      }
      if (behavior === 'mutated_run_id') {
        return {
          recordId,
          version: patch.baseVersion + 1,
          revisionId: '99999999-9999-4999-8999-9999999999f1',
          runId: '44444444-4444-4444-8444-999999999999',
        }
      }
      if (behavior === 'dropped_events_detail') {
        const baseRec = createHarnessRecordA()
        return {
          ...baseRec,
          recordId,
          version: patch.baseVersion + 1,
          revisionId: '99999999-9999-4999-8999-9999999999f2',
          body: patch.changes.body ?? baseRec.body,
          events: [],
        }
      }
      if (behavior === 'malformed_receipt') {
        return {
          recordId: HARNESS_RECORD_B_ID,
          version: patch.baseVersion,
          revisionId: '99999999-9999-4999-8999-9999999999ee',
        }
      }
      if (behavior === 'secret_error') {
        throw Object.assign(
          new Error('Bearer SECRET_A12_TOKEN_999 failed at https://internal.local/db'),
          { code: 'TEMPORARY_FAILURE' },
        )
      }
      return {
        recordId,
        version: patch.baseVersion + 1,
        revisionId: '99999999-9999-4999-8999-999999999904',
        runId: HARNESS_RUN_ID,
      }
    },
    async createRecord(payload): Promise<RecordReceipt> {
      log.creates.push(payload)
      const createBehavior = nextCreateBehavior
      nextCreateBehavior = 'ok'
      if (createBehavior === 'reused_source_record_id') {
        return {
          recordId: HARNESS_RECORD_A_ID,
          version: 1,
          revisionId: '99999999-9999-4999-8999-9999999999c2',
        }
      }
      return {
        recordId: HARNESS_CREATED_ID,
        version: 1,
        revisionId: '99999999-9999-4999-8999-9999999999c1',
      }
    },
  }

  const initialRecord = createHarnessRecordA()
  const initialConflict =
    options.scenario === 'conflict' || options.scenario === 'read-only' || options.scenario === 'offline'
      ? createHarnessConflictV2()
      : createHarnessConflictV2()
  const sourceVersions = createHarnessSourceVersions()
  const pageAssets = createHarnessPageAssets()
  const controllerRef = createRef<RevisionEvidenceWorkspaceHandle | null>()

  let applyPatch: ((patch: HarnessPatch) => void) | null = null
  const queued: HarnessPatch[] = []
  const dispatchPatch = (patch: HarnessPatch) => {
    if (applyPatch) applyPatch(patch)
    else queued.push(patch)
  }

  function Harness() {
    const [scopeKey, setScopeKey] = useState<string | number>(options.scopeKey ?? 'scope-a')
    const [record, setRecord] = useState<RecordDetail>(initialRecord)
    const [activeConflict, setActiveConflict] = useState<ActiveRevisionConflict | null>(
      options.scenario === 'default' ? null : initialConflict,
    )
    const [readOnly, setReadOnly] = useState<boolean>(
      options.readOnly ?? options.scenario === 'read-only',
    )
    const [offline, setOffline] = useState<boolean>(
      options.offline ?? options.scenario === 'offline',
    )

    useEffect(() => {
      const handler = (patch: HarnessPatch) => {
        if (patch.scopeKey !== undefined) setScopeKey(patch.scopeKey)
        if (patch.record !== undefined) setRecord(patch.record)
        if ('activeConflict' in patch) setActiveConflict(patch.activeConflict ?? null)
        if (patch.readOnly !== undefined) setReadOnly(patch.readOnly)
        if (patch.offline !== undefined) setOffline(patch.offline)
      }
      applyPatch = handler
      while (queued.length > 0) {
        const next = queued.shift()
        if (next) handler(next)
      }
      return () => {
        if (applyPatch === handler) applyPatch = null
      }
    }, [])

    return createElement(RevisionEvidenceWorkspace, {
      scopeKey,
      record,
      displayCode: record.recordId === HARNESS_RECORD_A_ID ? 'E-2026-A12' : 'N-2026-B01',
      title:
        record.recordId === HARNESS_RECORD_A_ID
          ? 'Pt/C 催化层极化与片段证据核验'
          : '账号 B 独立研究记录',
      sourceVersions,
      pageAssets,
      revisions: initialConflict.subsequentRevisions,
      activeConflict,
      port,
      initialTab: options.initialTab ?? (options.scenario === 'conflict' ? 'revisions' : 'evidence'),
      readOnly,
      offline,
      controllerRef,
      onSourceRefCreated: (ref) => {
        log.createdSourceRefs.push(ref)
      },
      onInspectPinnedRef: (ref, resolved) => {
        log.inspectedRefs.push({ ref, resolved })
      },
      onConflictResolved: (outcome) => {
        log.resolvedOutcomes.push(outcome)
        if (nextObserverThrows) {
          nextObserverThrows = false
          throw new Error('SYNTHETIC_OBSERVER_FAILURE')
        }
      },
    })
  }

  const root: Root = createRoot(container)
  root.render(createElement(StrictMode, null, createElement(Harness)))

  return {
    getLog: () => log,
    getState: () => {
      if (!controllerRef.current) {
        throw new Error('A12_HARNESS_NOT_MOUNTED')
      }
      return controllerRef.current.getState()
    },
    switchToScopeB: () => {
      dispatchPatch({
        scopeKey: 'scope-b',
        record: createHarnessRecordB(),
        activeConflict: null,
      })
    },
    switchToScopeA: () => {
      dispatchPatch({
        scopeKey: 'scope-a',
        record: createHarnessRecordA(),
        activeConflict: createHarnessConflictV2(),
      })
    },
    remountScopeAConflictV2: () => {
      remountSeq += 1
      dispatchPatch({
        scopeKey: `scope-a-remount-${remountSeq}`,
        record: createHarnessRecordA(),
        activeConflict: createHarnessConflictV2(),
      })
    },
    pushNewerConflictV3: () => {
      dispatchPatch({
        activeConflict: createHarnessConflictV3(),
      })
    },
    pushRecordVersionV3: () => {
      dispatchPatch({
        record: {
          ...createHarnessRecordA(),
          version: 3,
          revisionId: '99999999-9999-4999-8999-999999999903',
        },
      })
    },
    pushUpdatedLocalBodySameVersion: (nextLocalBody: string) => {
      const v2 = createHarnessConflictV2()
      dispatchPatch({
        activeConflict: {
          ...v2,
          local: {
            ...v2.local,
            body: nextLocalBody,
          },
        },
      })
    },
    injectNextPatchConflictV3: () => {
      nextPatchBehavior = 'conflict_v3'
    },
    injectNextPatchCrossRecordConflictB: () => {
      nextPatchBehavior = 'conflict_record_b'
    },
    injectNextPatchReusedRevisionId: () => {
      nextPatchBehavior = 'reused_revision_id'
    },
    injectNextPatchMutatedRunId: () => {
      nextPatchBehavior = 'mutated_run_id'
    },
    injectNextPatchDroppedEventsDetail: () => {
      nextPatchBehavior = 'dropped_events_detail'
    },
    injectNextCreateReusedSourceRecordId: () => {
      nextCreateBehavior = 'reused_source_record_id'
    },
    injectNextObserverThrow: () => {
      nextObserverThrows = true
    },
    injectNextPatchMalformedReceipt: () => {
      nextPatchBehavior = 'malformed_receipt'
    },
    injectNextPatchSecretError: () => {
      nextPatchBehavior = 'secret_error'
    },
    unmount: () => {
      root.unmount()
    },
  }
}

declare global {
  interface Window {
    __ELN_A12_HARNESS__?: {
      readonly mount: typeof mountRevisionEvidenceHarness
    }
  }
}

if (typeof window !== 'undefined') {
  window.__ELN_A12_HARNESS__ = {
    mount: mountRevisionEvidenceHarness,
  }
}
