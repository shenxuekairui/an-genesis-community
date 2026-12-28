import { Check } from '@sinclair/typebox/value'
import { describe, expect, test } from 'vitest'
import {
  createRecord as createRecordSchema,
  patchRecord as patchRecordSchema,
  type RecordDetail,
  type SourceRef,
} from '../../contracts/records.ts'
import {
  buildPendingRevisionSubmission,
  buildThreeWayRevisionDiff,
  computeTextDiffHunks,
  recordDetailToRevisionSnapshot,
  type RecordRevisionSnapshot,
  type SubsequentRevisionSummary,
} from './index.ts'

const RECORD_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const SRC_A_ID = '11111111-1111-4111-8111-111111111111'
const SRC_B_ID = '22222222-2222-4222-8222-222222222222'
const REL_1_ID = '66666666-6666-4666-8666-666666666666'
const REL_2_ID = '77777777-7777-4777-8777-777777777777'
const REL_3_ID = '88888888-8888-4888-8888-888888888888'
const REV_2_ID = '99999999-9999-4999-8999-999999999992'
const REV_3_ID = '99999999-9999-4999-8999-999999999993'

const REF_TEXT_V1: SourceRef = {
  sourceId: SRC_A_ID,
  version: 1,
  locator: { kind: 'text', start: 0, end: 8 },
}
const REF_REGION_V1: SourceRef = {
  sourceId: SRC_B_ID,
  version: 1,
  locator: { kind: 'region', page: 1, x: 0.1, y: 0.2, w: 0.4, h: 0.3 },
}
const REF_WHOLE_V1: SourceRef = {
  sourceId: SRC_B_ID,
  version: 1,
}

function makeBaseSnapshot(): RecordRevisionSnapshot {
  return {
    body: '🧪基线记录：阴极电位 −1.40 V，控温 25.0 ℃。',
    sections: {
      purpose: '评估 Pt/C 催化层稳定性',
      procedure: '1. 氮气吹扫 15 min\n2. 恒电位极化 30 min',
      result: '法拉第效率 86.2%',
    },
    occurred: { precision: 'day', localDate: '2026-04-12' },
    execution: 'running',
    filing: 'partial',
    sourceRefs: [REF_TEXT_V1],
    relatedIds: [REL_1_ID],
    runId: RUN_ID,
    events: [
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        kind: 'measurement',
        occurred: { precision: 'minute', localDate: '2026-04-12', localTime: '09:30' },
        body: '首次 CV 扫描完成',
        sourceRefs: [REF_TEXT_V1],
        recordedAt: '2026-04-12T09:35:00.000Z',
      },
    ],
    mergedInto: null,
    mergedIds: [],
  }
}

describe('modules/evidence three-way revision diff & conflict safety', () => {
  test('computeTextDiffHunks preserves Chinese + astral emoji without ever splitting surrogate pairs', () => {
    const before = '🧪实验A：温度 25.0℃，结果✅'
    const after = '🧪实验B：温度 26.5℃，结果🔬✅'
    const hunks = computeTextDiffHunks(before, after)

    const reconstructedBefore = hunks
      .filter((h) => h.kind !== 'added')
      .map((h) => h.text)
      .join('')
    const reconstructedAfter = hunks
      .filter((h) => h.kind !== 'removed')
      .map((h) => h.text)
      .join('')

    expect(reconstructedBefore).toBe(before)
    expect(reconstructedAfter).toBe(after)

    for (const hunk of hunks) {
      // No hunk may start or end with a lone UTF-16 surrogate
      for (let i = 0; i < hunk.text.length; i += 1) {
        const c = hunk.text.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = hunk.text.charCodeAt(i + 1)
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
          i += 1
        } else {
          expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
        }
      }
    }
  })

  test('classifies unchanged, local_only, remote_only, converged, and conflict fields with subsequent revisions', () => {
    const base = makeBaseSnapshot()
    const local: RecordRevisionSnapshot = {
      ...base,
      body: '🧪本机修改：阴极电位 −1.45 V，补充 50 μL 缓冲液。', // conflict
      sections: {
        ...base.sections,
        purpose: '评估 Pt/C 与 Ru 掺杂催化层稳定性', // local_only
        result: '法拉第效率 89.4%（本机核算）', // conflict
        todo: '复测 EIS 阻抗谱', // converged with server
      },
      filing: 'archived', // local_only
      sourceRefs: [REF_TEXT_V1, REF_REGION_V1], // conflict (server added REF_WHOLE_V1)
      relatedIds: [REL_1_ID, REL_2_ID], // conflict (server added REL_3_ID)
    }
    const current: RecordRevisionSnapshot = {
      ...base,
      body: '🧪协作者修改：阴极电位 −1.50 V，延长极化至 45 min。', // conflict
      sections: {
        ...base.sections,
        procedure: '1. 氮气吹扫 20 min\n2. 恒电位极化 45 min', // remote_only
        result: '法拉第效率 88.1%（服务器复核）', // conflict
        todo: '复测 EIS 阻抗谱', // converged
      },
      sourceRefs: [REF_TEXT_V1, REF_WHOLE_V1], // conflict
      relatedIds: [REL_1_ID, REL_3_ID], // conflict
      events: [
        ...(base.events ?? []),
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
          kind: 'note',
          occurred: { precision: 'minute', localDate: '2026-04-12', localTime: '10:15' },
          body: '协作者补充记录',
          sourceRefs: [REF_WHOLE_V1],
          recordedAt: '2026-04-12T10:16:00.000Z',
        },
      ],
    }

    const subsequentRevisions: SubsequentRevisionSummary[] = [
      {
        revisionId: REV_3_ID,
        version: 3,
        action: 'patch',
        authorLabel: '林工',
        createdAt: '2026-04-12T10:20:00.000Z',
        reason: '同步服务器复核结果与整件引用',
      },
      {
        revisionId: REV_2_ID,
        version: 2,
        action: 'patch',
        authorLabel: '陈博',
        createdAt: '2026-04-12T10:05:00.000Z',
        reason: '更新吹扫步骤',
      },
    ]

    const diffRes = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'experiment',
      baseVersion: 1,
      currentVersion: 3,
      base,
      local,
      current,
      subsequentRevisions,
    })

    expect(diffRes.ok).toBe(true)
    if (!diffRes.ok) return

    const byKey = new Map(diffRes.fields.map((f) => [f.key, f]))
    expect(byKey.get('body')?.status).toBe('conflict')
    expect(byKey.get('section:purpose')?.status).toBe('local_only')
    expect(byKey.get('section:procedure')?.status).toBe('remote_only')
    expect(byKey.get('section:result')?.status).toBe('conflict')
    expect(byKey.get('section:todo')?.status).toBe('converged')
    expect(byKey.get('occurred')?.status).toBe('unchanged')
    expect(byKey.get('filing')?.status).toBe('local_only')
    expect(byKey.get('sourceRefs')?.status).toBe('conflict')
    expect(byKey.get('relatedIds')?.status).toBe('conflict')

    expect(diffRes.conflictKeys).toEqual(['body', 'section:result', 'sourceRefs', 'relatedIds'])
    // Subsequent revisions sorted ascending by version (v2 then v3)
    expect(diffRes.subsequentRevisions.map((r) => r.version)).toEqual([2, 3])
    expect(diffRes.preservedRunId).toBe(RUN_ID)
    expect(diffRes.preservedEventCount).toBe(2)

    // HARD SAFETY GATE: Submitting merge_selected without deciding all conflicts MUST block!
    const blocked = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: {
        body: 'local',
        // Missing section:result, sourceRefs, relatedIds!
      },
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.code).toBe('UNRESOLVED_CONFLICTS')
      expect(blocked.unresolvedKeys).toEqual(['section:result', 'sourceRefs', 'relatedIds'])
    }

    // Explicit resolution: body=custom merge, result=server, sourceRefs=union, relatedIds=union
    const customBody = '🧪合并结果：电位 −1.45 V（含 −1.50 V 复核对照），补加 50 μL 并延长至 45 min。'
    const merged = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: {
        body: 'custom',
        'section:result': 'server',
        sourceRefs: 'union',
        relatedIds: 'union',
      },
      customTexts: {
        body: customBody,
      },
      reason: '三方冲突人工核对并合并双方原件引用',
      evidence: [REF_REGION_V1],
    })

    expect(merged.ok).toBe(true)
    if (!merged.ok || merged.kind !== 'patch') {
      throw new Error('Expected valid PatchRecord submission')
    }

    expect(Check(patchRecordSchema, merged.patch)).toBe(true)
    expect(merged.patch.baseVersion).toBe(3)
    expect(merged.patch.reason).toBe('三方冲突人工核对并合并双方原件引用')
    expect(merged.patch.evidence).toEqual([REF_REGION_V1])
    expect(merged.patch.changes.body).toBe(customBody)
    // local_only section:purpose carried forward; remote_only section:procedure NOT clobbered!
    expect(merged.patch.changes.sections).toEqual({
      purpose: '评估 Pt/C 与 Ru 掺杂催化层稳定性',
    })
    expect(merged.patch.changes.filing).toBe('archived')
    // Union preserves both server REF_WHOLE_V1 and local REF_REGION_V1 alongside REF_TEXT_V1
    expect(merged.patch.changes.sourceRefs).toEqual([REF_TEXT_V1, REF_WHOLE_V1, REF_REGION_V1])
    expect(merged.patch.changes.relatedIds).toEqual([REL_1_ID, REL_3_ID, REL_2_ID])
    // Preserved runId & events stay untouched on resolvedSnapshot
    expect(merged.resolvedSnapshot.runId).toBe(RUN_ID)
    expect(merged.resolvedSnapshot.events).toHaveLength(2)
  })

  test('treats all differing fields as missing_base_diff requiring explicit choice when base snapshot is null', () => {
    const base = makeBaseSnapshot()
    const local: RecordRevisionSnapshot = {
      ...base,
      body: '本机编辑内容',
    }
    const current: RecordRevisionSnapshot = {
      ...base,
      body: '服务器最新内容',
    }

    const diffRes = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'experiment',
      baseVersion: 1,
      currentVersion: 2,
      base: null,
      local,
      current,
    })
    expect(diffRes.ok).toBe(true)
    if (!diffRes.ok) return

    expect(diffRes.hasBaseSnapshot).toBe(false)
    expect(diffRes.conflictKeys).toEqual(['body'])
    const bodyDiff = diffRes.fields.find((f) => f.key === 'body')
    expect(bodyDiff?.status).toBe('missing_base_diff')
    expect(bodyDiff?.requiresExplicitChoice).toBe(true)

    const blocked = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: {},
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('UNRESOLVED_CONFLICTS')
  })

  test('supports adopt_server, no_op when choices match server, save_as_new, and enforces confirmExecution', () => {
    const base: RecordRevisionSnapshot = {
      ...makeBaseSnapshot(),
      execution: 'draft',
      runId: undefined,
      events: [],
    }
    const local: RecordRevisionSnapshot = {
      ...base,
      body: '本机启动运行',
      execution: 'running',
    }
    const current: RecordRevisionSnapshot = {
      ...base,
      body: '服务器草稿更新',
      execution: 'draft',
    }

    const diffRes = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'experiment',
      baseVersion: 1,
      currentVersion: 2,
      base,
      local,
      current,
    })
    expect(diffRes.ok).toBe(true)
    if (!diffRes.ok) return

    // Merge choosing local execution='running' WITHOUT confirmExecution MUST fail
    const missingConfirm = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'local', execution: 'local' },
    })
    expect(missingConfirm.ok).toBe(false)
    if (!missingConfirm.ok) expect(missingConfirm.code).toBe('CONFIRM_EXECUTION_REQUIRED')

    // With confirmExecution: true -> valid K3 PatchRecord with confirmExecution: true
    const confirmedPatch = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'local', execution: 'local' },
      confirmExecution: true,
    })
    expect(confirmedPatch.ok).toBe(true)
    if (confirmedPatch.ok && confirmedPatch.kind === 'patch') {
      expect(confirmedPatch.patch.changes.confirmExecution).toBe(true)
      expect(Check(patchRecordSchema, confirmedPatch.patch)).toBe(true)
    }

    // Choosing server on all changed fields produces clean no_op
    const noOp = buildPendingRevisionSubmission(diffRes, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'server', execution: 'server' },
    })
    expect(noOp.ok && noOp.kind === 'no_op').toBe(true)

    // adopt_server returns exact current server snapshot
    const adopted = buildPendingRevisionSubmission(diffRes, { strategy: 'adopt_server' })
    expect(adopted.ok && adopted.kind === 'adopt_server' && adopted.targetVersion === 2).toBe(true)

    // save_as_new requires confirmExecution when execution is running, then produces K3 CreateRecord
    const saveNewBlocked = buildPendingRevisionSubmission(diffRes, { strategy: 'save_as_new' })
    expect(saveNewBlocked.ok).toBe(false)

    const saveNewOk = buildPendingRevisionSubmission(diffRes, {
      strategy: 'save_as_new',
      confirmExecution: true,
    })
    expect(saveNewOk.ok).toBe(true)
    if (saveNewOk.ok && saveNewOk.kind === 'save_as_new') {
      expect(Check(createRecordSchema, saveNewOk.createPayload)).toBe(true)
      expect(saveNewOk.createPayload.body).toBe('本机启动运行')
      expect(saveNewOk.createPayload.confirmExecution).toBe(true)
    }
  })

  test('rejects invalid version range, downgraded versions, forbidden Unicode, and converts RecordDetail cleanly', () => {
    const detail: RecordDetail = {
      recordId: RECORD_ID,
      version: 2,
      revisionId: REV_2_ID,
      kind: 'note',
      body: '普通笔记正文',
      sections: { observation: '无异常' },
      occurred: { precision: 'unknown', localDate: null },
      execution: 'draft',
      filing: 'unfiled',
      sourceRefs: [REF_WHOLE_V1],
      relatedIds: [],
      events: [],
      mergedInto: null,
      mergedIds: [],
      createdAt: '2026-04-12T08:00:00.000Z',
      modifiedAt: '2026-04-12T08:10:00.000Z',
    }
    const snap = recordDetailToRevisionSnapshot(detail, '王研究员')
    expect(snap.authorLabel).toBe('王研究员')
    expect(snap.occurred).toEqual({ precision: 'unknown', localDate: null })

    // Downgraded version (currentVersion < baseVersion) rejected
    const badRange = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'note',
      baseVersion: 3,
      currentVersion: 2,
      base: snap,
      local: snap,
      current: snap,
    })
    expect(badRange.ok).toBe(false)
    if (!badRange.ok) expect(badRange.code).toBe('INVALID_VERSION_RANGE')

    // Forbidden Unicode in custom merged text or reason rejected
    const validDiff = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'note',
      baseVersion: 1,
      currentVersion: 2,
      base: snap,
      local: { ...snap, body: '本机改' },
      current: { ...snap, body: '服务器改' },
    })
    expect(validDiff.ok).toBe(true)
    if (!validDiff.ok) return

    const badCustom = buildPendingRevisionSubmission(validDiff, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'custom' },
      customTexts: { body: '包含\u0000空字符' },
    })
    expect(badCustom.ok).toBe(false)
    if (!badCustom.ok) expect(badCustom.code).toBe('FORBIDDEN_UNICODE')

    const badReason = buildPendingRevisionSubmission(validDiff, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'local' },
      reason: '孤立代理\uD800原因',
    })
    expect(badReason.ok).toBe(false)
    if (!badReason.ok) expect(badReason.code).toBe('FORBIDDEN_UNICODE')

    // Astral-heavy reason exceeding 4096 UTF-16 code units returns INVALID_REASON (matching K3 maxLength)
    const longEmojiReason = buildPendingRevisionSubmission(validDiff, {
      strategy: 'merge_selected',
      fieldChoices: { body: 'local' },
      reason: '🧪'.repeat(2049), // 2049 code points, 4098 UTF-16 code units
    })
    expect(longEmojiReason.ok).toBe(false)
    if (!longEmojiReason.ok) expect(longEmojiReason.code).toBe('INVALID_REASON')

    // Malformed runtime snapshot (null sourceRef / bad execution enum) returns error instead of throwing TypeError
    const malformedSnap = {
      ...snap,
      execution: 'bogus_exec' as unknown as RecordDetail['execution'],
      sourceRefs: [null as unknown as SourceRef],
    }
    const malformedDiff = buildThreeWayRevisionDiff({
      recordId: RECORD_ID,
      recordKind: 'note',
      baseVersion: 1,
      currentVersion: 2,
      base: snap,
      local: snap,
      current: malformedSnap,
    })
    expect(malformedDiff.ok).toBe(false)
    if (!malformedDiff.ok) expect(malformedDiff.code).toBe('INVALID_SNAPSHOT')
  })
})
