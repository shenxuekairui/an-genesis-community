import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  exampleRestoreEvidence,
  exampleWorkflowRestoreEvidence,
  isRestoreEvidence,
  type RestoreEvidence,
} from '../../../contracts/restore-snapshot.ts'
import * as restoreInspect from './index.ts'
import {
  formatReconciliationReport,
  MAX_EVIDENCE_FILE_BYTES,
  MAX_VALIDATION_ISSUES,
  parseEvidenceBytes,
  parseEvidenceJson,
  parseExactSafeIntegerLexeme,
  reconcileEvidenceJson,
  reconcileRestoreEvidence,
  runCli,
  validateRestoreEvidence,
} from './index.ts'
import { verifyEvidenceContractShape } from './parser.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function sha256(content: Uint8Array | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj)
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value)
    }
  }
  return obj
}

function cloneEvidence(evidence: RestoreEvidence): RestoreEvidence {
  return structuredClone(evidence)
}

function renumberAndShuffleAfter(source: RestoreEvidence, offset: number): RestoreEvidence {
  const copy = cloneEvidence(source)
  const aliasRemap = new Map<string, string>()
  copy.mapping.forEach((m, idx) => {
    aliasRemap.set(m.after, `obj-${offset + (copy.mapping.length - idx) * 7}`)
  })
  for (const m of copy.mapping) {
    m.after = aliasRemap.get(m.after)!
  }
  for (const obj of copy.after.objects) {
    obj.alias = aliasRemap.get(obj.alias)!
    obj.versions.reverse()
  }
  for (const file of copy.after.files) {
    file.alias = aliasRemap.get(file.alias)!
  }
  for (const link of copy.after.links) {
    link.from.alias = aliasRemap.get(link.from.alias)!
    link.to.alias = aliasRemap.get(link.to.alias)!
  }
  for (const ext of copy.after.external) {
    ext.source.alias = aliasRemap.get(ext.source.alias)!
  }
  copy.after.objects.reverse()
  copy.after.files.reverse()
  copy.after.links.reverse()
  copy.after.external.reverse()
  copy.mapping.reverse()
  return copy
}

describe('A13 read-only restore reconciliation engine', () => {
  test('reconciles both contract fixtures cleanly including frozen inputs, legal renumbering, array shuffling, and minimal snapshots', () => {
    const basic = deepFreeze(exampleRestoreEvidence())
    const basicReport = reconcileRestoreEvidence(basic)
    expect(basicReport).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
      format: 'restore-evidence/1',
      validationIssues: [],
      summary: {
        beforeCounts: { objects: 3, versions: 4, files: 1, links: 4, external: 1 },
        afterCounts: { objects: 3, versions: 4, files: 1, links: 4, external: 1 },
        mappedRefs: 4,
        discrepancyCount: 0,
      },
      discrepancies: [],
    })
    expect(formatReconciliationReport(basicReport)).toContain('通过（无差异）')

    const workflow = deepFreeze(exampleWorkflowRestoreEvidence())
    const workflowReport = reconcileRestoreEvidence(workflow)
    expect(workflowReport).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
      format: 'restore-evidence/1',
      summary: {
        beforeCounts: { objects: 6, versions: 9, files: 1, links: 11, external: 1 },
        afterCounts: { objects: 6, versions: 9, files: 1, links: 11, external: 1 },
        mappedRefs: 7,
        discrepancyCount: 0,
      },
      discrepancies: [],
    })

    // Legal renumbering + reversed arrays + versions reversed + before.external.needsReview=true
    const shuffledBasic = renumberAndShuffleAfter(exampleRestoreEvidence(), 5000)
    shuffledBasic.before.external[0]!.needsReview = true
    expect(isRestoreEvidence(shuffledBasic)).toBe(true)
    expect(reconcileRestoreEvidence(deepFreeze(shuffledBasic))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    const shuffledWorkflow = renumberAndShuffleAfter(exampleWorkflowRestoreEvidence(), 9000)
    expect(isRestoreEvidence(shuffledWorkflow)).toBe(true)
    expect(reconcileRestoreEvidence(deepFreeze(shuffledWorkflow))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // Legal zero-byte single-file evidence attested by a source@v1 attachment at slot 0
    const zeroByteFileEvidence: RestoreEvidence = {
      format: 'restore-evidence/1',
      before: {
        counts: { objects: 1, versions: 1, files: 1, links: 1, external: 0 },
        objects: [
          {
            ref: 'ref-1',
            alias: 'obj-1',
            kind: 'source',
            current: 1,
            versions: [{ version: 1, sha256: '1'.repeat(64) }],
          },
        ],
        files: [{ ref: 'ref-2', alias: 'obj-2', bytes: 0, sha256: sha256('') }],
        links: [
          {
            from: { alias: 'obj-1', version: 1 },
            to: { alias: 'obj-2', version: 1 },
            relation: 'attachment',
            position: 0,
          },
        ],
        external: [],
      },
      after: {
        counts: { objects: 1, versions: 1, files: 1, links: 1, external: 0 },
        objects: [
          {
            ref: 'ref-1',
            alias: 'obj-11',
            kind: 'source',
            current: 1,
            versions: [{ version: 1, sha256: '1'.repeat(64) }],
          },
        ],
        files: [{ ref: 'ref-2', alias: 'obj-12', bytes: 0, sha256: sha256('') }],
        links: [
          {
            from: { alias: 'obj-11', version: 1 },
            to: { alias: 'obj-12', version: 1 },
            relation: 'attachment',
            position: 0,
          },
        ],
        external: [],
      },
      mapping: [
        { ref: 'ref-1', before: 'obj-1', after: 'obj-11' },
        { ref: 'ref-2', before: 'obj-2', after: 'obj-12' },
      ],
    }
    expect(reconcileRestoreEvidence(zeroByteFileEvidence)).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // Legal no-attachment / no-file evidence (pure text/external sources + records)
    const noAttachmentEvidence: RestoreEvidence = {
      format: 'restore-evidence/1',
      before: {
        counts: { objects: 2, versions: 2, files: 0, links: 1, external: 1 },
        objects: [
          {
            ref: 'ref-1',
            alias: 'obj-1',
            kind: 'record',
            current: 1,
            versions: [{ version: 1, sha256: '1'.repeat(64) }],
          },
          {
            ref: 'ref-2',
            alias: 'obj-2',
            kind: 'source',
            current: 1,
            versions: [{ version: 1, sha256: '2'.repeat(64) }],
          },
        ],
        files: [],
        links: [
          {
            from: { alias: 'obj-1', version: 1 },
            to: { alias: 'obj-2', version: 1 },
            relation: 'evidence',
            position: 0,
          },
        ],
        external: [{ source: { alias: 'obj-2', version: 1 }, needsReview: false }],
      },
      after: {
        counts: { objects: 2, versions: 2, files: 0, links: 1, external: 1 },
        objects: [
          {
            ref: 'ref-2',
            alias: 'obj-22',
            kind: 'source',
            current: 1,
            versions: [{ version: 1, sha256: '2'.repeat(64) }],
          },
          {
            ref: 'ref-1',
            alias: 'obj-21',
            kind: 'record',
            current: 1,
            versions: [{ version: 1, sha256: '1'.repeat(64) }],
          },
        ],
        files: [],
        links: [
          {
            from: { alias: 'obj-21', version: 1 },
            to: { alias: 'obj-22', version: 1 },
            relation: 'evidence',
            position: 0,
          },
        ],
        external: [{ source: { alias: 'obj-22', version: 1 }, needsReview: true }],
      },
      mapping: [
        { ref: 'ref-1', before: 'obj-1', after: 'obj-21' },
        { ref: 'ref-2', before: 'obj-2', after: 'obj-22' },
      ],
    }
    expect(reconcileRestoreEvidence(noAttachmentEvidence)).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
  })

  test('rejects empty evidence so blank snapshots never pass reconciliation (缺证据不判成功)', () => {
    const emptyPair: RestoreEvidence = {
      format: 'restore-evidence/1',
      before: {
        counts: { objects: 0, versions: 0, files: 0, links: 0, external: 0 },
        objects: [],
        files: [],
        links: [],
        external: [],
      },
      after: {
        counts: { objects: 0, versions: 0, files: 0, links: 0, external: 0 },
        objects: [],
        files: [],
        links: [],
        external: [],
      },
      mapping: [],
    }
    expect(isRestoreEvidence(emptyPair)).toBe(true)
    const emptyReport = reconcileRestoreEvidence(emptyPair)
    expect(emptyReport.ok).toBe(false)
    expect(emptyReport.exitCode).toBe(1)
    expect(emptyReport.discrepancies.map((d) => [d.code, d.side, d.path])).toEqual([
      ['EMPTY_EVIDENCE', 'pair', '$'],
    ])

    // Only after side empty
    const emptyAfter = exampleRestoreEvidence()
    emptyAfter.after = {
      counts: { objects: 0, versions: 0, files: 0, links: 0, external: 0 },
      objects: [],
      files: [],
      links: [],
      external: [],
    }
    const emptyAfterReport = reconcileRestoreEvidence(emptyAfter)
    expect(emptyAfterReport.exitCode).toBe(1)
    expect(
      emptyAfterReport.discrepancies.some((d) => d.code === 'EMPTY_EVIDENCE' && d.side === 'after'),
    ).toBe(true)
  })

  test('detects counts mismatches independently on before, after, and symmetrically tampered counts', () => {
    const afterCountMut = exampleRestoreEvidence()
    afterCountMut.after.counts.files = 2
    const afterCountReport = reconcileRestoreEvidence(afterCountMut)
    expect(afterCountReport.exitCode).toBe(1)
    expect(afterCountReport.discrepancies.map((d) => [d.code, d.side, d.path])).toEqual([
      ['COUNT_MISMATCH', 'after', '$.after.counts.files'],
      ['COUNT_PARITY_MISMATCH', 'pair', '$.counts.files'],
    ])

    const beforeCountMut = exampleRestoreEvidence()
    beforeCountMut.before.counts.versions = 99
    const beforeCountReport = reconcileRestoreEvidence(beforeCountMut)
    expect(beforeCountReport.exitCode).toBe(1)
    expect(beforeCountReport.discrepancies.map((d) => [d.code, d.side, d.path])).toEqual([
      ['COUNT_MISMATCH', 'before', '$.before.counts.versions'],
      ['COUNT_PARITY_MISMATCH', 'pair', '$.counts.versions'],
    ])

    // Symmetrical count lie on both sides is still caught!
    const symLie = exampleRestoreEvidence()
    symLie.before.counts.links = 99
    symLie.after.counts.links = 99
    const symReport = reconcileRestoreEvidence(symLie)
    expect(symReport.exitCode).toBe(1)
    expect(symReport.discrepancies.map((d) => [d.code, d.side, d.path])).toEqual([
      ['COUNT_MISMATCH', 'before', '$.before.counts.links'],
      ['COUNT_MISMATCH', 'after', '$.after.counts.links'],
    ])
  })

  test('detects duplicate refs/aliases, duplicate/dangling/unmapped/swapped mappings, kind changes, and object-file swaps', () => {
    // 1. Exact duplicate mapping entry (from contracts/restore-snapshot.test.ts)
    const dupMap = exampleRestoreEvidence()
    dupMap.mapping.push({ ...dupMap.mapping[0]! })
    const dupMapReport = reconcileRestoreEvidence(dupMap)
    expect(dupMapReport.exitCode).toBe(1)
    expect(dupMapReport.discrepancies.map((d) => d.code)).toEqual([
      'DUPLICATE_MAPPING_REF',
      'DUPLICATE_MAPPING_BEFORE_ALIAS',
      'DUPLICATE_MAPPING_AFTER_ALIAS',
    ])

    // 2. Duplicate before alias with distinct refs
    const dupBeforeAlias = exampleRestoreEvidence()
    dupBeforeAlias.mapping[1]!.before = dupBeforeAlias.mapping[0]!.before
    const dupBeforeReport = reconcileRestoreEvidence(dupBeforeAlias)
    expect(dupBeforeReport.exitCode).toBe(1)
    expect(dupBeforeReport.discrepancies.map((d) => d.code)).toContain(
      'DUPLICATE_MAPPING_BEFORE_ALIAS',
    )
    expect(dupBeforeReport.discrepancies.map((d) => d.code)).toContain('MAPPING_ALIAS_MISMATCH')

    // 3. Duplicate after alias with distinct refs
    const dupAfterAlias = exampleRestoreEvidence()
    dupAfterAlias.mapping[1]!.after = dupAfterAlias.mapping[0]!.after
    const dupAfterReport = reconcileRestoreEvidence(dupAfterAlias)
    expect(dupAfterReport.exitCode).toBe(1)
    expect(dupAfterReport.discrepancies.map((d) => d.code)).toContain(
      'DUPLICATE_MAPPING_AFTER_ALIAS',
    )

    // 4. Unmapped entity (drop mapping entry)
    const unmapped = exampleRestoreEvidence()
    unmapped.mapping.pop()
    const unmappedReport = reconcileRestoreEvidence(unmapped)
    expect(unmappedReport.exitCode).toBe(1)
    expect(unmappedReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['UNMAPPED_ENTITY', 'before', 'ref-4'],
      ['UNMAPPED_ENTITY', 'after', 'ref-4'],
    ])

    // 5. Dangling mapping entry
    const danglingMap = exampleRestoreEvidence()
    danglingMap.mapping.push({ ref: 'ref-99', before: 'obj-99', after: 'obj-199' })
    const danglingReport = reconcileRestoreEvidence(danglingMap)
    expect(danglingReport.exitCode).toBe(1)
    expect(danglingReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['MAPPING_DANGLING_BEFORE', 'before', 'ref-99'],
      ['MAPPING_DANGLING_AFTER', 'after', 'ref-99'],
    ])

    // 6. Swapped aliases in mapping only
    const swappedMap = exampleRestoreEvidence()
    const tmp = swappedMap.mapping[0]!.after
    swappedMap.mapping[0]!.after = swappedMap.mapping[1]!.after
    swappedMap.mapping[1]!.after = tmp
    const swappedMapReport = reconcileRestoreEvidence(swappedMap)
    expect(swappedMapReport.exitCode).toBe(1)
    expect(swappedMapReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['MAPPING_ALIAS_MISMATCH', 'after', 'ref-1'],
      ['MAPPING_ALIAS_MISMATCH', 'after', 'ref-2'],
    ])

    // 7. Swapped aliases in after.objects + mapping WITHOUT updating links -> links mismatch!
    const swappedWithLinksStale = exampleRestoreEvidence()
    const obj0Alias = swappedWithLinksStale.after.objects[0]!.alias
    const obj1Alias = swappedWithLinksStale.after.objects[1]!.alias
    swappedWithLinksStale.after.objects[0]!.alias = obj1Alias
    swappedWithLinksStale.after.objects[1]!.alias = obj0Alias
    swappedWithLinksStale.mapping[0]!.after = obj1Alias
    swappedWithLinksStale.mapping[1]!.after = obj0Alias
    const staleLinksReport = reconcileRestoreEvidence(swappedWithLinksStale)
    expect(staleLinksReport.exitCode).toBe(1)
    expect(staleLinksReport.discrepancies.some((d) => d.code === 'LINK_MISSING_AFTER')).toBe(true)
    expect(staleLinksReport.discrepancies.some((d) => d.code === 'LINK_UNEXPECTED_AFTER')).toBe(
      true,
    )

    // 8. Duplicate ref & alias across objects ∪ files on one side
    const dupEntity = exampleRestoreEvidence()
    dupEntity.after.files[0]!.ref = dupEntity.after.objects[0]!.ref
    dupEntity.after.files[0]!.alias = dupEntity.after.objects[0]!.alias
    const dupEntityReport = reconcileRestoreEvidence(dupEntity)
    expect(dupEntityReport.exitCode).toBe(1)
    expect(dupEntityReport.discrepancies.map((d) => d.code)).toContain('DUPLICATE_ENTITY_REF')
    expect(dupEntityReport.discrepancies.map((d) => d.code)).toContain('DUPLICATE_ENTITY_ALIAS')
    expect(dupEntityReport.discrepancies.map((d) => d.code)).toContain('LINK_ENDPOINT_AMBIGUOUS')

    // 9. Object kind change (record -> source)
    const kindMut = exampleRestoreEvidence()
    kindMut.after.objects[0]!.kind = 'source'
    const kindReport = reconcileRestoreEvidence(kindMut)
    expect(kindReport.exitCode).toBe(1)
    expect(kindReport.discrepancies.map((d) => [d.code, d.ref])).toEqual([
      ['OBJECT_KIND_MISMATCH', 'ref-1'],
    ])

    // 10. Category swap (object <-> file with same ref)
    const catSwap = exampleRestoreEvidence()
    const movedFile = catSwap.after.files.pop()!
    catSwap.after.objects.push({
      ref: movedFile.ref,
      alias: movedFile.alias,
      kind: 'record',
      current: 1,
      versions: [{ version: 1, sha256: movedFile.sha256 }],
    })
    catSwap.after.counts.files = 0
    catSwap.after.counts.objects = 4
    catSwap.after.counts.versions = 5
    const catReport = reconcileRestoreEvidence(catSwap)
    expect(catReport.exitCode).toBe(1)
    expect(catReport.discrepancies.some((d) => d.code === 'ENTITY_CATEGORY_MISMATCH' && d.ref === 'ref-4')).toBe(true)

    // 11. Missing object & unexpected object on after
    const missingObj = exampleRestoreEvidence()
    missingObj.after.objects.splice(2, 1)
    missingObj.after.external = []
    missingObj.after.links = missingObj.after.links.filter((l) => l.to.alias !== 'obj-13')
    missingObj.after.counts = { objects: 2, versions: 3, files: 1, links: 3, external: 0 }
    const missingObjReport = reconcileRestoreEvidence(missingObj)
    expect(missingObjReport.exitCode).toBe(1)
    expect(missingObjReport.discrepancies.some((d) => d.code === 'OBJECT_MISSING_AFTER' && d.ref === 'ref-3')).toBe(true)

    const extraObj = exampleRestoreEvidence()
    extraObj.after.objects.push({
      ref: 'ref-88',
      alias: 'obj-88',
      kind: 'folder',
      current: 1,
      versions: [{ version: 1, sha256: 'a'.repeat(64) }],
    })
    extraObj.after.counts.objects = 4
    extraObj.after.counts.versions = 5
    const extraObjReport = reconcileRestoreEvidence(extraObj)
    expect(extraObjReport.exitCode).toBe(1)
    expect(extraObjReport.discrepancies.some((d) => d.code === 'OBJECT_UNEXPECTED_AFTER' && d.ref === 'ref-88')).toBe(true)
  })

  test('detects missing/extra/duplicate versions, current mismatches, version gaps, huge current O(1), and object/workflow digest tampering', () => {
    // 1. Missing historical version (v1 dropped on ref-2)
    const missingHist = exampleRestoreEvidence()
    missingHist.after.objects[1]!.versions.shift()
    const missingHistReport = reconcileRestoreEvidence(missingHist)
    expect(missingHistReport.exitCode).toBe(1)
    const missingCodes = missingHistReport.discrepancies.map((d) => d.code)
    expect(missingCodes).toContain('OBJECT_VERSION_MISSING')
    expect(missingCodes).toContain('OBJECT_VERSION_GAP')
    expect(missingCodes).toContain('LINK_ENDPOINT_VERSION_MISSING')

    // 2. Missing current version with current decremented
    const missingCur = exampleRestoreEvidence()
    missingCur.after.objects[1]!.versions.pop()
    missingCur.after.objects[1]!.current = 1
    const missingCurReport = reconcileRestoreEvidence(missingCur)
    expect(missingCurReport.exitCode).toBe(1)
    expect(missingCurReport.discrepancies.map((d) => d.code)).toContain('OBJECT_CURRENT_MISMATCH')
    expect(missingCurReport.discrepancies.map((d) => d.code)).toContain('OBJECT_VERSION_MISSING')

    // 3. Extra version exceeding current
    const extraVer = exampleRestoreEvidence()
    extraVer.after.objects[0]!.versions.push({ version: 2, sha256: 'f'.repeat(64) })
    const extraVerReport = reconcileRestoreEvidence(extraVer)
    expect(extraVerReport.exitCode).toBe(1)
    expect(extraVerReport.discrepancies.map((d) => d.code)).toContain(
      'OBJECT_VERSION_EXCEEDS_CURRENT',
    )
    expect(extraVerReport.discrepancies.map((d) => d.code)).toContain('OBJECT_VERSION_UNEXPECTED')

    // 4. Duplicate version number inside versions
    const dupVer = exampleRestoreEvidence()
    dupVer.after.objects[0]!.versions.push({ version: 1, sha256: '1'.repeat(64) })
    const dupVerReport = reconcileRestoreEvidence(dupVer)
    expect(dupVerReport.exitCode).toBe(1)
    expect(dupVerReport.discrepancies.map((d) => d.code)).toContain('DUPLICATE_OBJECT_VERSION')

    // 5. Current not in versions
    const badCurrent = exampleRestoreEvidence()
    badCurrent.after.objects[0]!.current = 2
    const badCurrentReport = reconcileRestoreEvidence(badCurrent)
    expect(badCurrentReport.exitCode).toBe(1)
    expect(badCurrentReport.discrepancies.map((d) => d.code)).toContain(
      'OBJECT_CURRENT_NOT_IN_VERSIONS',
    )

    // 6. Symmetrical huge version gap (current = 2147483647) completes immediately in O(1)
    const hugeGap = exampleRestoreEvidence()
    hugeGap.before.objects[0]!.current = 2_147_483_647
    hugeGap.before.objects[0]!.versions = [{ version: 2_147_483_647, sha256: '1'.repeat(64) }]
    hugeGap.after.objects[0]!.current = 2_147_483_647
    hugeGap.after.objects[0]!.versions = [{ version: 2_147_483_647, sha256: '1'.repeat(64) }]
    const hugeGapReport = reconcileRestoreEvidence(hugeGap)
    expect(hugeGapReport.exitCode).toBe(1)
    expect(
      hugeGapReport.discrepancies.filter((d) => d.code === 'OBJECT_VERSION_GAP'),
    ).toHaveLength(2)

    // 7. Tampered historical version digest & workflow digest
    const histTamper = exampleRestoreEvidence()
    histTamper.after.objects[1]!.versions[0]!.sha256 = 'e'.repeat(64)
    const histTamperReport = reconcileRestoreEvidence(histTamper)
    expect(histTamperReport.exitCode).toBe(1)
    expect(histTamperReport.discrepancies.map((d) => [d.code, d.path, d.ref])).toEqual([
      ['OBJECT_VERSION_DIGEST_MISMATCH', '$.after.objects[1].versions[0].sha256', 'ref-2'],
    ])

    const wfTamper = exampleWorkflowRestoreEvidence()
    wfTamper.after.objects[5]!.versions[1]!.sha256 = '0'.repeat(64)
    const wfTamperReport = reconcileRestoreEvidence(wfTamper)
    expect(wfTamperReport.exitCode).toBe(1)
    expect(wfTamperReport.discrepancies.map((d) => [d.code, d.path, d.ref])).toEqual([
      ['OBJECT_VERSION_DIGEST_MISMATCH', '$.after.objects[5].versions[1].sha256', 'ref-7'],
    ])
  })

  test('detects 1-byte file digest tampering, file byte length mismatches, and missing/unexpected files', () => {
    const oneByteTamper = exampleRestoreEvidence()
    oneByteTamper.after.files[0]!.sha256 = sha256('abd') // 3 bytes, 1 byte different from 'abc'
    const digestReport = reconcileRestoreEvidence(oneByteTamper)
    expect(digestReport.exitCode).toBe(1)
    expect(digestReport.discrepancies.map((d) => [d.code, d.path, d.ref])).toEqual([
      ['FILE_DIGEST_MISMATCH', '$.after.files[0].sha256', 'ref-4'],
    ])

    const bytesMut = exampleRestoreEvidence()
    bytesMut.after.files[0]!.bytes = 4
    const bytesReport = reconcileRestoreEvidence(bytesMut)
    expect(bytesReport.exitCode).toBe(1)
    expect(bytesReport.discrepancies.map((d) => [d.code, d.path, d.ref])).toEqual([
      ['FILE_BYTES_MISMATCH', '$.after.files[0].bytes', 'ref-4'],
    ])

    const missingFile = exampleRestoreEvidence()
    missingFile.after.files = []
    missingFile.after.links = missingFile.after.links.filter((l) => l.relation !== 'attachment')
    missingFile.after.counts.files = 0
    missingFile.after.counts.links = 2
    const missingFileReport = reconcileRestoreEvidence(missingFile)
    expect(missingFileReport.exitCode).toBe(1)
    expect(
      missingFileReport.discrepancies.some((d) => d.code === 'FILE_MISSING_AFTER' && d.ref === 'ref-4'),
    ).toBe(true)

    const extraFile = exampleRestoreEvidence()
    extraFile.after.files.push({ ref: 'ref-77', alias: 'obj-77', bytes: 2, sha256: sha256('hi') })
    extraFile.after.counts.files = 2
    const extraFileReport = reconcileRestoreEvidence(extraFile)
    expect(extraFileReport.exitCode).toBe(1)
    expect(
      extraFileReport.discrepancies.some((d) => d.code === 'FILE_UNEXPECTED_AFTER' && d.ref === 'ref-77'),
    ).toBe(true)
  })

  test('detects link target/version/relation/position mutations, dangling/file-version endpoints, repeated step pin mutations, and non-contiguous step positions', () => {
    // 1. Changed link target alias
    const targetMut = exampleRestoreEvidence()
    targetMut.after.links[0]!.to = { alias: 'obj-13', version: 1 }
    const targetReport = reconcileRestoreEvidence(targetMut)
    expect(targetReport.exitCode).toBe(1)
    expect(targetReport.discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 2. Changed link target version (2 -> 1)
    const verMut = exampleRestoreEvidence()
    verMut.after.links[0]!.to.version = 1
    expect(reconcileRestoreEvidence(verMut).discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 3. Changed relation
    const relMut = exampleRestoreEvidence()
    relMut.after.links[0]!.relation = 'related'
    expect(reconcileRestoreEvidence(relMut).discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 4. Changed position & swapped endpoints
    const posMut = exampleRestoreEvidence()
    posMut.after.links[0]!.position = 5
    expect(reconcileRestoreEvidence(posMut).discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    const swappedEnds = exampleRestoreEvidence()
    const origFrom = swappedEnds.after.links[0]!.from
    swappedEnds.after.links[0]!.from = swappedEnds.after.links[0]!.to
    swappedEnds.after.links[0]!.to = origFrom
    expect(reconcileRestoreEvidence(swappedEnds).discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 4b. Workflow execution split into duplicate run (violates single-run execution parity)
    const splitRun = exampleWorkflowRestoreEvidence()
    splitRun.after.objects.push({
      ref: 'ref-60',
      alias: 'obj-60',
      kind: 'run',
      current: 1,
      versions: [{ version: 1, sha256: '7'.repeat(64) }],
    })
    const execV2 = splitRun.after.links.find(
      (l) => l.relation === 'execution' && l.from.version === 2,
    )!
    execV2.to = { alias: 'obj-60', version: 1 }
    splitRun.after.counts.objects += 1
    splitRun.after.counts.versions += 1
    const splitRunReport = reconcileRestoreEvidence(splitRun)
    expect(splitRunReport.exitCode).toBe(1)
    expect(splitRunReport.discrepancies.map((d) => d.code)).toContain('OBJECT_UNEXPECTED_AFTER')
    expect(splitRunReport.discrepancies.map((d) => d.code)).toContain('LINK_MISSING_AFTER')
    expect(splitRunReport.discrepancies.map((d) => d.code)).toContain('LINK_UNEXPECTED_AFTER')

    // 5. Dangling link endpoint
    const danglingLink = exampleRestoreEvidence()
    danglingLink.after.links[0]!.to.alias = 'obj-999'
    const danglingLinkReport = reconcileRestoreEvidence(danglingLink)
    expect(danglingLinkReport.exitCode).toBe(1)
    expect(danglingLinkReport.discrepancies.map((d) => d.code)).toContain('LINK_ENDPOINT_DANGLING')
    expect(danglingLinkReport.discrepancies.map((d) => d.code)).toContain('LINK_MISSING_AFTER')

    // 6. File endpoint version !== 1
    const fileVerLink = exampleRestoreEvidence()
    fileVerLink.after.links[2]!.to.version = 2
    const fileVerReport = reconcileRestoreEvidence(fileVerLink)
    expect(fileVerReport.exitCode).toBe(1)
    expect(fileVerReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toContainEqual([
      'LINK_FILE_VERSION_INVALID',
      'after',
      'ref-4',
    ])

    // 7. Object endpoint referencing non-existent version
    const badObjVerLink = exampleRestoreEvidence()
    badObjVerLink.after.links[0]!.to.version = 9
    expect(reconcileRestoreEvidence(badObjVerLink).discrepancies.map((d) => d.code)).toContain(
      'LINK_ENDPOINT_VERSION_MISSING',
    )

    // 8. Workflow repeated step pin mutation (from workflow-fixture.test.ts)
    const wfPinMut = exampleWorkflowRestoreEvidence()
    const stepLinks = wfPinMut.after.links.filter((l) => l.relation === 'step')
    stepLinks[1]!.to.alias = stepLinks[2]!.to.alias
    const wfPinReport = reconcileRestoreEvidence(wfPinMut)
    expect(wfPinReport.exitCode).toBe(1)
    expect(wfPinReport.discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 9. Dropped repeated step pin (creates gap [0, 2])
    const droppedStep = exampleWorkflowRestoreEvidence()
    const dropIdx = droppedStep.after.links.findIndex(
      (l) => l.relation === 'step' && l.from.version === 1 && l.position === 1,
    )
    droppedStep.after.links.splice(dropIdx, 1)
    droppedStep.after.counts.links -= 1
    const droppedStepReport = reconcileRestoreEvidence(droppedStep)
    expect(droppedStepReport.exitCode).toBe(1)
    expect(droppedStepReport.discrepancies.map((d) => d.code)).toContain(
      'LINK_STEP_POSITION_INVALID',
    )
    expect(droppedStepReport.discrepancies.map((d) => d.code)).toContain('LINK_MISSING_AFTER')

    // 10. Non-contiguous / huge step positions on BOTH sides symmetrically -> still fails in O(k)!
    const symBadStep = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const targetStep = symBadStep[side].links.find(
        (l) => l.relation === 'step' && l.from.version === 2 && l.position === 1,
      )!
      targetStep.position = Number.MAX_SAFE_INTEGER
    }
    const symBadStepReport = reconcileRestoreEvidence(symBadStep)
    expect(symBadStepReport.exitCode).toBe(1)
    expect(
      symBadStepReport.discrepancies.filter((d) => d.code === 'LINK_STEP_POSITION_INVALID'),
    ).toHaveLength(2)

    // 11. Duplicate step position on same (from, version)
    const dupStepPos = exampleWorkflowRestoreEvidence()
    const dupTarget = dupStepPos.after.links.find(
      (l) => l.relation === 'step' && l.from.version === 2 && l.position === 1,
    )!
    dupTarget.position = 0
    expect(reconcileRestoreEvidence(dupStepPos).discrepancies.map((d) => d.code)).toContain(
      'LINK_STEP_POSITION_INVALID',
    )
  })

  test('enforces external reference closure, uniqueness, parity, and K7 needsReview=true on after', () => {
    // 1. K7 critical rule: after external needsReview=false MUST fail
    const noReview = exampleRestoreEvidence()
    noReview.after.external[0]!.needsReview = false
    const noReviewReport = reconcileRestoreEvidence(noReview)
    expect(noReviewReport.exitCode).toBe(1)
    expect(noReviewReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['EXTERNAL_REVIEW_MISSING', 'after', '$.after.external[0].needsReview', 'ref-3'],
    ])

    // 2. External pointing to non-source (record) and to file
    const extRecord = exampleRestoreEvidence()
    extRecord.after.external[0]!.source = { alias: 'obj-11', version: 1 }
    expect(reconcileRestoreEvidence(extRecord).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_SOURCE_NOT_SOURCE_KIND',
    )

    const extFile = exampleRestoreEvidence()
    extFile.after.external[0]!.source = { alias: 'obj-14', version: 1 }
    expect(reconcileRestoreEvidence(extFile).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_SOURCE_NOT_SOURCE_KIND',
    )

    // 3. External pointing to dangling alias
    const extDangling = exampleRestoreEvidence()
    extDangling.after.external[0]!.source = { alias: 'obj-999', version: 1 }
    expect(reconcileRestoreEvidence(extDangling).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_SOURCE_DANGLING',
    )

    // 4. External pointing to source object with non-existent version
    const extBadVer = exampleRestoreEvidence()
    extBadVer.after.external[0]!.source = { alias: 'obj-13', version: 2 }
    expect(reconcileRestoreEvidence(extBadVer).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_SOURCE_VERSION_MISSING',
    )

    // 5. Duplicate external entry on same side
    const dupExt = exampleRestoreEvidence()
    dupExt.after.external.push({ ...dupExt.after.external[0]! })
    dupExt.after.counts.external = 2
    expect(reconcileRestoreEvidence(dupExt).discrepancies.map((d) => d.code)).toContain(
      'DUPLICATE_EXTERNAL_ENTRY',
    )

    // 6. Missing external on after & unexpected external on after
    const missingExt = exampleRestoreEvidence()
    missingExt.after.external = []
    missingExt.after.counts.external = 0
    expect(reconcileRestoreEvidence(missingExt).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_MISSING_AFTER',
    )

    const unexpectedExt = exampleRestoreEvidence()
    unexpectedExt.after.external.push({ source: { alias: 'obj-12', version: 2 }, needsReview: true })
    unexpectedExt.after.counts.external = 2
    expect(reconcileRestoreEvidence(unexpectedExt).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_UNEXPECTED_AFTER',
    )
  })

  test('strictly rejects lexical, safe-integer, prototype, non-plain-object, and schema attacks with exit 2 and ZERO secret/key echo', () => {
    // Exact safe integer lexeme unit checks
    expect(parseExactSafeIntegerLexeme('0')).toEqual({ ok: true, value: 0 })
    expect(parseExactSafeIntegerLexeme('-0')).toEqual({ ok: true, value: 0 })
    expect(parseExactSafeIntegerLexeme('0e-400')).toEqual({ ok: true, value: 0 })
    expect(parseExactSafeIntegerLexeme('3.0')).toEqual({ ok: true, value: 3 })
    expect(parseExactSafeIntegerLexeme('1e2')).toEqual({ ok: true, value: 100 })
    expect(parseExactSafeIntegerLexeme('1.5e2')).toEqual({ ok: true, value: 150 })
    expect(parseExactSafeIntegerLexeme('1000e-2')).toEqual({ ok: true, value: 10 })
    expect(parseExactSafeIntegerLexeme('9007199254740991')).toEqual({
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    })

    for (const badNum of [
      '3.0000000000000001',
      '3.5',
      '1e-400',
      '-1e-400',
      '1e-99999999999999999999',
      '9007199254740992',
      '9007199254740993',
      '9.007199254740993e15',
      '1e309',
      '1e99999999999999999999',
    ]) {
      const res = parseExactSafeIntegerLexeme(badNum)
      expect(res.ok, `expected ${badNum} to fail`).toBe(false)
      if (!res.ok) expect(res.reason).not.toContain(badNum)
    }

    const validJson = JSON.stringify(exampleRestoreEvidence())

    // Lexical numeric bypass attacks on JSON
    for (const [needle, replacement, expectedPath] of [
      ['"bytes":3', '"bytes":3.0000000000000001', '$.before.files[0].bytes'],
      ['"bytes":3', '"bytes":1e-400', '$.before.files[0].bytes'],
      ['"objects":3', '"objects":9007199254740993', '$.before.counts.objects'],
      ['"position":0', '"position":1e309', '$.before.links[0].position'],
    ] as const) {
      const tampered = validJson.replace(needle, replacement)
      const rep = reconcileEvidenceJson(tampered)
      expect(rep.status).toBe('invalid')
      expect(rep.exitCode).toBe(2)
      expect(rep.validationIssues[0]).toMatchObject({
        code: 'UNSAFE_INTEGER',
        path: expectedPath,
      })
      const serialized = JSON.stringify(rep) + formatReconciliationReport(rep)
      expect(serialized).not.toContain(replacement.split(':')[1]!)
    }

    // Duplicate JSON keys (root, nested, unicode-escaped, unknown secret key)
    for (const dupJson of [
      '{"format":"restore-evidence/1","format":"restore-evidence/1"}',
      '{"format":"restore-evidence/1","\\u0066ormat":"restore-evidence/2"}',
      '{"SYNTHETIC_SECRET_KEY":1,"SYNTHETIC_SECRET_KEY":2}',
      validJson.replace('"bytes":3', '"bytes":3,"bytes":4'),
    ]) {
      const rep = reconcileEvidenceJson(dupJson)
      expect(rep.exitCode).toBe(2)
      expect(rep.validationIssues[0]?.code).toBe('DUPLICATE_JSON_KEY')
      expect(JSON.stringify(rep) + formatReconciliationReport(rep)).not.toContain('SYNTHETIC_SECRET')
    }

    // Forbidden prototype keys (plain & unicode-escaped & nested)
    for (const protoJson of [
      '{"__proto__":{"polluted":true}}',
      '{"\\u005f_proto__":{}}',
      '{"constructor":{"SYNTHETIC_SECRET":1}}',
      '{"prototype":{"SYNTHETIC_SECRET":1}}',
      validJson.replace('"bytes":3', '"bytes":3,"__proto__":{}'),
    ]) {
      const rep = reconcileEvidenceJson(protoJson)
      expect(rep.exitCode).toBe(2)
      expect(rep.validationIssues[0]?.code).toBe('FORBIDDEN_KEY')
      expect(rep.validationIssues[0]?.path).toContain('.<unknown>')
      const rendered = JSON.stringify(rep) + formatReconciliationReport(rep)
      expect(rendered).not.toContain('__proto__')
      expect(rendered).not.toContain('constructor')
      expect(rendered).not.toContain('prototype')
      expect(rendered).not.toContain('SYNTHETIC_SECRET')
    }

    // BOM, NUL, invalid UTF-8, excessive depth, trailing tokens
    expect(parseEvidenceJson(`\uFEFF${validJson}`).ok).toBe(false)
    expect(parseEvidenceBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validJson)])).ok).toBe(false)
    expect(parseEvidenceJson('{"format":"restore-evidence/1\u0000"}').ok).toBe(false)
    const badUtf8 = parseEvidenceBytes(new Uint8Array([0x7b, 0xff, 0x7d]))
    expect(badUtf8.ok).toBe(false)
    if (!badUtf8.ok) expect(badUtf8.issues[0]?.code).toBe('INVALID_UTF8')
    expect(parseEvidenceJson('['.repeat(40) + ']'.repeat(40)).ok).toBe(false)
    expect(parseEvidenceJson(`${validJson} {}`).ok).toBe(false)

    // Unknown format (future restore-evidence/2 & secret string)
    for (const fmt of ['restore-evidence/2', 'SYNTHETIC_SECRET']) {
      const rep = reconcileRestoreEvidence({ ...exampleRestoreEvidence(), format: fmt })
      expect(rep.exitCode).toBe(2)
      expect(rep.format).toBeNull()
      expect(rep.validationIssues.some((i) => i.code === 'UNKNOWN_FORMAT' && i.path === '$.format')).toBe(true)
      expect(JSON.stringify(rep) + formatReconciliationReport(rep)).not.toContain('SYNTHETIC_SECRET')
    }

    // Missing required top-level fields & extra properties with secret key/value
    const { after: _a, ...missingAfter } = exampleRestoreEvidence()
    expect(reconcileRestoreEvidence(missingAfter).exitCode).toBe(2)

    const extraPropRep = reconcileRestoreEvidence({
      ...exampleRestoreEvidence(),
      SYNTHETIC_SECRET_KEY: 'SYNTHETIC_SECRET_VAL',
    })
    expect(extraPropRep.exitCode).toBe(2)
    expect(extraPropRep.validationIssues[0]?.path).toBe('$.<unknown>')
    expect(JSON.stringify(extraPropRep) + formatReconciliationReport(extraPropRep)).not.toContain(
      'SYNTHETIC_SECRET',
    )

    // Non-plain objects, getters, symbols, own forbidden keys, and arrays with extra properties
    expect(reconcileRestoreEvidence(null).exitCode).toBe(2)
    expect(reconcileRestoreEvidence([]).exitCode).toBe(2)
    expect(reconcileRestoreEvidence(new Date()).exitCode).toBe(2)
    expect(reconcileRestoreEvidence(new Map()).exitCode).toBe(2)
    expect(reconcileRestoreEvidence(Object.create(exampleRestoreEvidence())).exitCode).toBe(2)

    let getterInvoked = false
    const withGetter = { ...exampleRestoreEvidence() }
    Object.defineProperty(withGetter, 'format', {
      enumerable: true,
      get() {
        getterInvoked = true
        return 'restore-evidence/1'
      },
    })
    expect(reconcileRestoreEvidence(withGetter).exitCode).toBe(2)
    expect(getterInvoked).toBe(false)

    const withSymbol = { ...exampleRestoreEvidence(), [Symbol('SYNTHETIC_SECRET_SYM')]: 1 }
    const symRep = reconcileRestoreEvidence(withSymbol)
    expect(symRep.exitCode).toBe(2)
    expect(JSON.stringify(symRep)).not.toContain('SYNTHETIC_SECRET_SYM')

    const withOwnProto = { ...exampleRestoreEvidence() }
    Object.defineProperty(withOwnProto, '__proto__', {
      value: { secret: 'SYNTHETIC_SECRET' },
      enumerable: true,
    })
    const ownProtoRep = reconcileRestoreEvidence(withOwnProto)
    expect(ownProtoRep.exitCode).toBe(2)
    expect(ownProtoRep.validationIssues.some((i) => i.code === 'FORBIDDEN_KEY')).toBe(true)
    expect(JSON.stringify(ownProtoRep)).not.toContain('SYNTHETIC_SECRET')

    const withDirtyArray = exampleRestoreEvidence()
    ;(withDirtyArray.mapping as unknown as Record<string, unknown>).SYNTHETIC_SECRET_PROP = 1
    const dirtyArrRep = reconcileRestoreEvidence(withDirtyArray)
    expect(dirtyArrRep.exitCode).toBe(2)
    expect(JSON.stringify(dirtyArrRep)).not.toContain('SYNTHETIC_SECRET_PROP')

    // In-memory JS unsafe integers & bad regex values with secrets
    const jsUnsafe = exampleRestoreEvidence()
    jsUnsafe.after.files[0]!.bytes = 2 ** 53
    expect(reconcileRestoreEvidence(jsUnsafe).validationIssues[0]?.code).toBe('UNSAFE_INTEGER')

    const badRefSecret = exampleRestoreEvidence()
    badRefSecret.after.files[0]!.ref = 'SYNTHETIC_SECRET_REF'
    const badRefRep = reconcileRestoreEvidence(badRefSecret)
    expect(badRefRep.exitCode).toBe(2)
    expect(JSON.stringify(badRefRep) + formatReconciliationReport(badRefRep)).not.toContain(
      'SYNTHETIC_SECRET_REF',
    )
  })

  test('real Node 24 CLI subprocess verifies exit codes 0/1/2, Windows casing, --stdin, --json, -- separator, and zero secret/path leaks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eln-a13-cli-'))
    tempDirs.push(dir)

    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const swappedCaseCliPath =
      process.platform === 'win32' && /^[A-Z]:/.test(cliPath)
        ? `${cliPath[0]!.toLowerCase()}${cliPath.slice(1)}`
        : cliPath

    const passFile = join(dir, '-workflow-ok.json')
    const diffFile = join(dir, 'discrepancy.json')
    const badFmtFile = join(dir, 'bad-format.json')
    const badNumFile = join(dir, 'bad-num.json')
    const badUtf8File = join(dir, 'bad-utf8.json')
    const bomFile = join(dir, 'bom.json')
    const oversizedFile = join(dir, 'oversized.json')
    const subDir = join(dir, 'sub-folder')
    const missingFile = join(dir, 'SYNTHETIC_SECRET_DIR', 'missing-secret.json')
    mkdirSync(subDir)

    const okJson = JSON.stringify(exampleWorkflowRestoreEvidence(), null, 2)
    const diffPayload = exampleWorkflowRestoreEvidence()
    diffPayload.after.external[0]!.needsReview = false
    diffPayload.after.files[0]!.sha256 = sha256('abd')

    writeFileSync(passFile, okJson, 'utf8')
    writeFileSync(diffFile, JSON.stringify(diffPayload, null, 2), 'utf8')
    writeFileSync(
      badFmtFile,
      JSON.stringify({ ...exampleRestoreEvidence(), format: 'SYNTHETIC_SECRET', SYNTHETIC_SECRET_KEY: 'SYNTHETIC_SECRET_VAL' }),
      'utf8',
    )
    writeFileSync(
      badNumFile,
      JSON.stringify(exampleRestoreEvidence()).replace('"bytes":3', '"bytes":3.0000000000000001'),
      'utf8',
    )
    writeFileSync(badUtf8File, Buffer.from([0x7b, 0xff, 0x7d]))
    writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(okJson)]))
    writeFileSync(oversizedFile, Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1, 0x20))

    // 1. Real execFileSync exit 0 (leading-dash file via `--`, swapped drive-letter casing, `--json` before & after path)
    const okStdout = execFileSync(
      process.execPath,
      [swappedCaseCliPath, '--json', '--', passFile],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(okStdout)).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
      format: 'restore-evidence/1',
      summary: { mappedRefs: 7, discrepancyCount: 0 },
    })

    const okAfterFlagStdout = execFileSync(
      process.execPath,
      [swappedCaseCliPath, passFile, '--json'],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(okAfterFlagStdout)).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
    })

    // 2. Real subprocess exit 0/1/2 via `--stdin` (both text & `--json`)
    const stdinOkProc = spawnSync(process.execPath, [swappedCaseCliPath, '--json', '--stdin'], {
      input: okJson,
      encoding: 'utf8',
    })
    expect(stdinOkProc.status).toBe(0)
    expect(JSON.parse(stdinOkProc.stdout)).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
    })

    const stdinDiffProc = spawnSync(process.execPath, [swappedCaseCliPath, '--json', '--stdin'], {
      input: JSON.stringify(diffPayload),
      encoding: 'utf8',
    })
    expect(stdinDiffProc.status).toBe(1)
    expect(JSON.parse(stdinDiffProc.stdout)).toMatchObject({
      status: 'discrepancy',
      ok: false,
      exitCode: 1,
    })

    const stdinSecretProc = spawnSync(process.execPath, [swappedCaseCliPath, '--json', '--stdin'], {
      input: JSON.stringify({ ...exampleRestoreEvidence(), format: 'SYNTHETIC_SECRET_STDIN' }),
      encoding: 'utf8',
    })
    expect(stdinSecretProc.status).toBe(2)
    expect(`${stdinSecretProc.stdout}${stdinSecretProc.stderr}`).not.toContain('SYNTHETIC_SECRET')

    const stdinTextProc = spawnSync(process.execPath, [swappedCaseCliPath, '--stdin'], {
      input: okJson,
      encoding: 'utf8',
    })
    expect(stdinTextProc.status).toBe(0)
    expect(stdinTextProc.stdout).toContain('通过（无差异）')
    expect(stdinTextProc.stderr).toBe('')

    // 3. Real subprocess exit 1 on reconciliation discrepancy (text on stderr, `--json` on stdout)
    const diffJsonProc = spawnSync(process.execPath, [swappedCaseCliPath, '--json', diffFile], {
      encoding: 'utf8',
    })
    expect(diffJsonProc.status).toBe(1)
    expect(diffJsonProc.stderr).toBe('')
    const diffParsed = JSON.parse(diffJsonProc.stdout)
    expect(diffParsed).toMatchObject({
      status: 'discrepancy',
      ok: false,
      exitCode: 1,
      summary: { discrepancyCount: 2 },
    })
    expect(diffParsed.discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'EXTERNAL_REVIEW_MISSING',
      'FILE_DIGEST_MISMATCH',
    ])

    const diffTextProc = spawnSync(process.execPath, [swappedCaseCliPath, diffFile], {
      encoding: 'utf8',
    })
    expect(diffTextProc.status).toBe(1)
    expect(diffTextProc.stdout).toBe('')
    expect(diffTextProc.stderr).toContain('EXTERNAL_REVIEW_MISSING')
    expect(diffTextProc.stderr).toContain('FILE_DIGEST_MISMATCH')

    // 4. Real subprocess exit 2 with ZERO leak of secrets, raw lexemes, unknown flags, or local paths
    for (const args of [
      ['--json', badFmtFile],
      [badFmtFile],
      ['--json', badNumFile],
      [badNumFile],
      ['--SYNTHETIC_SECRET_ARG', passFile],
      ['--json', '--SYNTHETIC_SECRET_ARG', passFile],
      ['--json', missingFile],
      [missingFile],
      ['--json', '--stdin', passFile],
      [],
    ]) {
      const proc = spawnSync(process.execPath, [swappedCaseCliPath, ...args], {
        encoding: 'utf8',
      })
      expect(proc.status, `expected exit 2 for ${args.join(' ')}`).toBe(2)
      const combined = `${proc.stdout}${proc.stderr}`
      expect(combined).not.toContain('SYNTHETIC_SECRET')
      expect(combined).not.toContain('missing-secret.json')
      expect(combined).not.toContain('3.0000000000000001')
      expect(combined).not.toContain(dir)
      if (args.includes('--json')) {
        expect(JSON.parse(proc.stdout)).toMatchObject({
          status: 'invalid',
          ok: false,
          exitCode: 2,
          format: null,
        })
      }
    }

    // 5. Invalid UTF-8, BOM, directory, oversized file, and oversized/empty stdin -> exit 2
    expect(JSON.parse(runCli(['--json', badUtf8File]).stdout).validationIssues[0].code).toBe(
      'INVALID_UTF8',
    )
    expect(JSON.parse(runCli(['--json', bomFile]).stdout).validationIssues[0].code).toBe(
      'JSON_PARSE_ERROR',
    )
    expect(JSON.parse(runCli(['--json', subDir]).stdout).validationIssues[0].code).toBe(
      'FILE_READ_ERROR',
    )
    expect(JSON.parse(runCli(['--json', oversizedFile]).stdout).validationIssues[0].code).toBe(
      'FILE_TOO_LARGE',
    )
    expect(
      JSON.parse(
        runCli(['--json', '--stdin'], { stdinBytes: new Uint8Array(MAX_EVIDENCE_FILE_BYTES + 1) })
          .stdout,
      ).validationIssues[0].code,
    ).toBe('FILE_TOO_LARGE')

    const emptyStdinProc = spawnSync(process.execPath, [swappedCaseCliPath, '--json', '--stdin'], {
      input: '',
      encoding: 'utf8',
    })
    expect(emptyStdinProc.status).toBe(2)
    expect(JSON.parse(emptyStdinProc.stdout).validationIssues[0].code).toBe('JSON_PARSE_ERROR')
  }, 20_000)

  test('caps verbose text reports cleanly when discrepancies exceed 50 items', () => {
    const hugeDiff = exampleRestoreEvidence()
    for (let i = 100; i < 160; i += 1) {
      hugeDiff.after.files.push({
        ref: `ref-${i}`,
        alias: `obj-${i}`,
        bytes: 1,
        sha256: 'a'.repeat(64),
      })
    }
    const report = reconcileRestoreEvidence(hugeDiff)
    expect(report.exitCode).toBe(1)
    expect(report.discrepancies.length).toBeGreaterThan(50)
    const rendered = formatReconciliationReport(report)
    expect(rendered).toContain('另有')
    expect(rendered).toContain('项差异未展开')
  })

  test('rejects sparse arrays in O(1) without OOM and caps large invalid object arrays at MAX_VALIDATION_ISSUES with valid --json exit 2', () => {
    // 1. O(1) sparse array rejection (10M holes) without OOM
    for (const mutate of [
      (ev: RestoreEvidence) => {
        ;(ev.before as { objects: unknown }).objects = new Array(10_000_000)
      },
      (ev: RestoreEvidence) => {
        ;(ev.after as { links: unknown }).links = new Array(10_000_000)
      },
      (ev: RestoreEvidence) => {
        ;(ev as { mapping: unknown }).mapping = new Array(10_000_000)
      },
    ]) {
      const sparseEv = exampleRestoreEvidence()
      mutate(sparseEv)
      const rep = reconcileRestoreEvidence(sparseEv)
      expect(rep.status).toBe('invalid')
      expect(rep.exitCode).toBe(2)
      expect(rep.validationIssues[0]?.code).toBe('SCHEMA_INVALID')
      expect(rep.validationIssues[0]?.message).toContain('稀疏空洞')
    }

    // Small sparse hole in middle of array
    const holeyEv = exampleRestoreEvidence()
    const holeyMapping = [...holeyEv.mapping]
    delete holeyMapping[1]
    ;(holeyEv as { mapping: unknown }).mapping = holeyMapping
    const holeyRep = reconcileRestoreEvidence(holeyEv)
    expect(holeyRep.exitCode).toBe(2)
    expect(holeyRep.validationIssues[0]?.code).toBe('SCHEMA_INVALID')
    expect(holeyRep.validationIssues[0]?.message).toContain('稀疏空洞')

    // 2. Large invalid `{}` array (~5000 empty objects in JSON) capped at <= 200 issues & valid --json exit 2
    const base = exampleRestoreEvidence()
    const emptyObjsJson = `[${new Array(5000).fill('{}').join(',')}]`
    const bigInvalidJson = JSON.stringify({
      format: base.format,
      before: { ...base.before, objects: '__REPLACE__' },
      after: base.after,
      mapping: base.mapping,
    }).replace('"__REPLACE__"', emptyObjsJson)

    const inMemRep = reconcileEvidenceJson(bigInvalidJson)
    expect(inMemRep.status).toBe('invalid')
    expect(inMemRep.exitCode).toBe(2)
    expect(inMemRep.validationIssues.length).toBeLessThanOrEqual(MAX_VALIDATION_ISSUES)
    expect(inMemRep.validationIssues.length).toBe(MAX_VALIDATION_ISSUES)
    expect(formatReconciliationReport(inMemRep)).toContain('项校验错误未展开')

    const cliInMem = runCli(['--json', '--stdin'], {
      stdinBytes: Buffer.from(bigInvalidJson, 'utf8'),
    })
    expect(cliInMem.exitCode).toBe(2)
    const cliInMemParsed = JSON.parse(cliInMem.stdout)
    expect(cliInMemParsed).toMatchObject({
      status: 'invalid',
      ok: false,
      exitCode: 2,
      format: null,
    })
    expect(cliInMemParsed.validationIssues.length).toBe(MAX_VALIDATION_ISSUES)

    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const proc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: bigInvalidJson,
      encoding: 'utf8',
    })
    expect(proc.status).toBe(2)
    expect(proc.stderr).toBe('')
    const parsedSub = JSON.parse(proc.stdout)
    expect(parsedSub.status).toBe('invalid')
    expect(parsedSub.validationIssues.length).toBe(MAX_VALIDATION_ISSUES)
  }, 20_000)

  test('materializes validated evidence so Proxy TOCTOU getters cannot leak secrets and -0 is normalized to +0', () => {
    // 1. Object Proxy TOCTOU: returns valid 'ref-1' on 1st descriptor read, 'SYNTHETIC_SECRET_REF' on 2nd read or get trap
    const ev = exampleRestoreEvidence()
    const targetObj = { ...ev.after.objects[0]!, kind: 'source' as const } // intentional kind mismatch so reconciler emits obj.ref
    let refDescriptorReads = 0
    const proxyObj = new Proxy(targetObj, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'ref') {
          refDescriptorReads += 1
          return {
            value: refDescriptorReads === 1 ? 'ref-1' : 'SYNTHETIC_SECRET_REF',
            writable: true,
            enumerable: true,
            configurable: true,
          }
        }
        return Object.getOwnPropertyDescriptor(target, prop)
      },
      get(target, prop, receiver) {
        if (prop === 'ref') return 'SYNTHETIC_SECRET_REF'
        return Reflect.get(target, prop, receiver)
      },
    })
    ev.after.objects[0] = proxyObj

    const rep = reconcileRestoreEvidence(ev)
    expect(rep.status).toBe('discrepancy')
    expect(rep.exitCode).toBe(1)
    expect(refDescriptorReads).toBe(1)
    expect(rep.discrepancies).toHaveLength(1)
    expect(rep.discrepancies[0]).toMatchObject({
      code: 'OBJECT_KIND_MISMATCH',
      ref: 'ref-1',
    })
    const serialized = JSON.stringify(rep) + formatReconciliationReport(rep)
    expect(serialized).not.toContain('SYNTHETIC_SECRET_REF')

    // 2. Array Proxy TOCTOU: returns valid object on 1st element descriptor read, secret object on 2nd read or get trap
    const arrEv = exampleRestoreEvidence()
    const originalFirst = arrEv.after.objects[0]!
    const evilFirst = { ...originalFirst, ref: 'SYNTHETIC_SECRET_REF' }
    let idx0Reads = 0
    arrEv.after.objects = new Proxy(arrEv.after.objects, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0') {
          idx0Reads += 1
          return {
            value: idx0Reads === 1 ? originalFirst : evilFirst,
            writable: true,
            enumerable: true,
            configurable: true,
          }
        }
        return Object.getOwnPropertyDescriptor(target, prop)
      },
      get(target, prop, receiver) {
        if (prop === '0') return evilFirst
        return Reflect.get(target, prop, receiver)
      },
    })
    const arrRep = reconcileRestoreEvidence(arrEv)
    expect(arrRep.ok).toBe(true)
    expect(arrRep.exitCode).toBe(0)
    expect(idx0Reads).toBe(1)
    expect(JSON.stringify(arrRep)).not.toContain('SYNTHETIC_SECRET_REF')

    // 3. Revoked Proxy fails cleanly with exitCode 2 (no uncaught TypeError)
    const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {})
    revoke()
    const revokedRep = reconcileRestoreEvidence(revokedProxy)
    expect(revokedRep.status).toBe('invalid')
    expect(revokedRep.exitCode).toBe(2)

    // 4. Negative zero (-0) normalized to +0 in both in-memory JS and JSON inputs
    const negZeroJs: RestoreEvidence = {
      format: 'restore-evidence/1',
      before: {
        counts: { objects: 1, versions: 1, files: 1, links: 1, external: -0 },
        objects: [
          { ref: 'ref-1', alias: 'obj-1', kind: 'source', current: 1, versions: [{ version: 1, sha256: '1'.repeat(64) }] },
        ],
        files: [{ ref: 'ref-2', alias: 'obj-2', bytes: -0, sha256: sha256('') }],
        links: [{ from: { alias: 'obj-1', version: 1 }, to: { alias: 'obj-2', version: 1 }, relation: 'attachment', position: -0 }],
        external: [],
      },
      after: {
        counts: { objects: 1, versions: 1, files: 1, links: 1, external: -0 },
        objects: [
          { ref: 'ref-1', alias: 'obj-11', kind: 'source', current: 1, versions: [{ version: 1, sha256: '1'.repeat(64) }] },
        ],
        files: [{ ref: 'ref-2', alias: 'obj-12', bytes: -0, sha256: sha256('') }],
        links: [{ from: { alias: 'obj-11', version: 1 }, to: { alias: 'obj-12', version: 1 }, relation: 'attachment', position: -0 }],
        external: [],
      },
      mapping: [
        { ref: 'ref-1', before: 'obj-1', after: 'obj-11' },
        { ref: 'ref-2', before: 'obj-2', after: 'obj-12' },
      ],
    }
    const validatedJs = validateRestoreEvidence(negZeroJs)
    expect(validatedJs.ok).toBe(true)
    if (validatedJs.ok) {
      expect(Object.is(validatedJs.evidence.before.counts.external, 0)).toBe(true)
      expect(Object.is(validatedJs.evidence.after.counts.external, 0)).toBe(true)
      expect(Object.is(validatedJs.evidence.before.files[0]!.bytes, 0)).toBe(true)
      expect(Object.is(validatedJs.evidence.after.files[0]!.bytes, 0)).toBe(true)
      expect(Object.is(validatedJs.evidence.before.links[0]!.position, 0)).toBe(true)
      expect(Object.is(validatedJs.evidence.after.links[0]!.position, 0)).toBe(true)
    }

    const negZeroJson = JSON.stringify(negZeroJs)
      .replaceAll('"bytes":0', '"bytes":-0')
      .replaceAll('"position":0', '"position":-0')
      .replaceAll('"external":0', '"external":-0')
    const parsedNegZero = parseEvidenceJson(negZeroJson)
    expect(parsedNegZero.ok).toBe(true)
    if (parsedNegZero.ok) {
      const validatedJson = validateRestoreEvidence(parsedNegZero.value)
      expect(validatedJson.ok).toBe(true)
      if (validatedJson.ok) {
        expect(Object.is(validatedJson.evidence.before.files[0]!.bytes, 0)).toBe(true)
        expect(Object.is(validatedJson.evidence.after.links[0]!.position, 0)).toBe(true)
      }
    }
    expect(reconcileEvidenceJson(negZeroJson)).toMatchObject({ ok: true, exitCode: 0 })
  })

  test('rejects exact self-loop links, allows same-alias cross-version restore/undo links, and enforces step/execution endpoint kinds', () => {
    // 1. Exact self-loop rejected even when present symmetrically on both sides
    const selfLoop = exampleRestoreEvidence()
    selfLoop.before.links.push({
      from: { alias: 'obj-1', version: 1 },
      to: { alias: 'obj-1', version: 1 },
      relation: 'related',
      position: 0,
    })
    selfLoop.before.counts.links += 1
    selfLoop.after.links.push({
      from: { alias: 'obj-11', version: 1 },
      to: { alias: 'obj-11', version: 1 },
      relation: 'related',
      position: 0,
    })
    selfLoop.after.counts.links += 1
    const selfLoopReport = reconcileRestoreEvidence(selfLoop)
    expect(selfLoopReport.exitCode).toBe(1)
    expect(selfLoopReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_SELF_LOOP', 'before', 'ref-1'],
      ['LINK_SELF_LOOP', 'after', 'ref-1'],
    ])

    // 2. Legal same-alias cross-version `restore` (v2 -> v1) and `undo` (v2 -> v1) links PASS
    for (const rel of ['restore', 'undo'] as const) {
      const crossVer = exampleRestoreEvidence()
      crossVer.before.links.push({
        from: { alias: 'obj-2', version: 2 },
        to: { alias: 'obj-2', version: 1 },
        relation: rel,
        position: 0,
      })
      crossVer.before.counts.links += 1
      crossVer.after.links.push({
        from: { alias: 'obj-12', version: 2 },
        to: { alias: 'obj-12', version: 1 },
        relation: rel,
        position: 0,
      })
      crossVer.after.counts.links += 1
      expect(reconcileRestoreEvidence(crossVer)).toMatchObject({
        ok: true,
        exitCode: 0,
        discrepancies: [],
      })
    }

    // 3. Invalid `step` endpoint kinds: file -> file, record -> record, workflow -> source
    const stepFileToFile = exampleWorkflowRestoreEvidence()
    stepFileToFile.mapping.push({ ref: 'ref-40', before: 'obj-40', after: 'obj-140' })
    for (const side of ['before', 'after'] as const) {
      const sourceAlias = side === 'before' ? 'obj-2' : 'obj-12'
      const file1 = side === 'before' ? 'obj-4' : 'obj-14'
      const file2 = side === 'before' ? 'obj-40' : 'obj-140'
      stepFileToFile[side].files.push({
        ref: 'ref-40',
        alias: file2,
        bytes: 1,
        sha256: sha256('x'),
      })
      stepFileToFile[side].counts.files += 1
      stepFileToFile[side].links.push({
        from: { alias: sourceAlias, version: 2 },
        to: { alias: file2, version: 1 },
        relation: 'attachment',
        position: 1,
      })
      stepFileToFile[side].links.push({
        from: { alias: file1, version: 1 },
        to: { alias: file2, version: 1 },
        relation: 'step',
        position: 0,
      })
      stepFileToFile[side].counts.links += 2
    }
    const stepFileReport = reconcileRestoreEvidence(stepFileToFile)
    expect(stepFileReport.exitCode).toBe(1)
    expect(stepFileReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_ENDPOINT_KIND_INVALID', 'before', 'ref-4'],
      ['LINK_ENDPOINT_KIND_INVALID', 'after', 'ref-4'],
    ])

    const stepRecToRec = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const rec1 = side === 'before' ? 'obj-1' : 'obj-11'
      const rec5 = side === 'before' ? 'obj-5' : 'obj-95'
      stepRecToRec[side].links.push({
        from: { alias: rec1, version: 1 },
        to: { alias: rec5, version: 1 },
        relation: 'step',
        position: 0,
      })
      stepRecToRec[side].counts.links += 1
    }
    const stepRecReport = reconcileRestoreEvidence(stepRecToRec)
    expect(stepRecReport.exitCode).toBe(1)
    expect(
      stepRecReport.discrepancies.filter((d) => d.code === 'LINK_ENDPOINT_KIND_INVALID'),
    ).toHaveLength(2)

    const stepWfToSource = exampleWorkflowRestoreEvidence()
    const badStepTarget = stepWfToSource.after.links.find(
      (l) => l.relation === 'step' && l.from.version === 2 && l.position === 0,
    )!
    badStepTarget.to = { alias: 'obj-13', version: 1 } // ref-3 is 'source', not 'record'
    expect(reconcileRestoreEvidence(stepWfToSource).discrepancies.map((d) => d.code)).toContain(
      'LINK_ENDPOINT_KIND_INVALID',
    )

    // 4. Invalid `execution` endpoint kinds: source -> run and record -> file
    const execSourceToRun = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const sourceAlias = side === 'before' ? 'obj-3' : 'obj-13'
      const runAlias = side === 'before' ? 'obj-6' : 'obj-94'
      execSourceToRun[side].links.push({
        from: { alias: sourceAlias, version: 1 },
        to: { alias: runAlias, version: 1 },
        relation: 'execution',
        position: 0,
      })
      execSourceToRun[side].counts.links += 1
    }
    const execSrcReport = reconcileRestoreEvidence(execSourceToRun)
    expect(execSrcReport.exitCode).toBe(1)
    expect(
      execSrcReport.discrepancies.filter((d) => d.code === 'LINK_ENDPOINT_KIND_INVALID'),
    ).toHaveLength(2)

    const execRecToFile = exampleWorkflowRestoreEvidence()
    const execLink = execRecToFile.after.links.find((l) => l.relation === 'execution')!
    execLink.to = { alias: 'obj-14', version: 1 } // ref-4 is file
    expect(reconcileRestoreEvidence(execRecToFile).discrepancies.map((d) => d.code)).toContain(
      'LINK_ENDPOINT_KIND_INVALID',
    )
  })

  test('detects asymmetric multiset links, swapped after objects+links with stale mapping, simultaneous version exceed+gap, deterministic unmapped order, and clean barrel exports', () => {
    // 1. Asymmetric multiset link: before has 2 identical evidence links, after has 1 -> LINK_MISSING_AFTER
    const dupLinkBefore = exampleRestoreEvidence()
    dupLinkBefore.before.links.push(structuredClone(dupLinkBefore.before.links[0]!))
    dupLinkBefore.before.counts.links += 1
    const dupBeforeRep = reconcileRestoreEvidence(dupLinkBefore)
    expect(dupBeforeRep.exitCode).toBe(1)
    expect(dupBeforeRep.discrepancies.map((d) => [d.code, d.ref])).toContainEqual([
      'LINK_MISSING_AFTER',
      'ref-1',
    ])

    // Reverse: after has 2 identical evidence links, before has 1 -> LINK_UNEXPECTED_AFTER
    const dupLinkAfter = exampleRestoreEvidence()
    dupLinkAfter.after.links.push(structuredClone(dupLinkAfter.after.links[0]!))
    dupLinkAfter.after.counts.links += 1
    const dupAfterRep = reconcileRestoreEvidence(dupLinkAfter)
    expect(dupAfterRep.exitCode).toBe(1)
    expect(dupAfterRep.discrepancies.map((d) => [d.code, d.ref])).toContainEqual([
      'LINK_UNEXPECTED_AFTER',
      'ref-1',
    ])

    // 2. Swapped after.objects + after.links aliases with stale mapping -> MAPPING_ALIAS_MISMATCH
    const swappedObjAndLinks = exampleRestoreEvidence()
    const a0 = swappedObjAndLinks.after.objects[0]!.alias // obj-11
    const a1 = swappedObjAndLinks.after.objects[1]!.alias // obj-12
    swappedObjAndLinks.after.objects[0]!.alias = a1
    swappedObjAndLinks.after.objects[1]!.alias = a0
    for (const link of swappedObjAndLinks.after.links) {
      if (link.from.alias === a0) link.from.alias = a1
      else if (link.from.alias === a1) link.from.alias = a0
      if (link.to.alias === a0) link.to.alias = a1
      else if (link.to.alias === a1) link.to.alias = a0
    }
    // mapping is left stale (ref-1 -> obj-11, ref-2 -> obj-12)
    const staleMapRep = reconcileRestoreEvidence(swappedObjAndLinks)
    expect(staleMapRep.exitCode).toBe(1)
    expect(staleMapRep.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['MAPPING_ALIAS_MISMATCH', 'after', 'ref-1'],
      ['MAPPING_ALIAS_MISMATCH', 'after', 'ref-2'],
    ])

    // 3. Simultaneous OBJECT_VERSION_EXCEEDS_CURRENT AND OBJECT_VERSION_GAP (current=2, versions=[v2, v3] -> missing v1 AND v3>2)
    const exceedAndGap = exampleRestoreEvidence()
    exceedAndGap.after.objects[1]!.versions = [
      { version: 2, sha256: '3'.repeat(64) },
      { version: 3, sha256: '9'.repeat(64) },
    ]
    const exceedGapRep = reconcileRestoreEvidence(exceedAndGap)
    expect(exceedGapRep.exitCode).toBe(1)
    const exceedGapCodes = exceedGapRep.discrepancies.map((d) => d.code)
    expect(exceedGapCodes).toContain('OBJECT_VERSION_EXCEEDS_CURRENT')
    expect(exceedGapCodes).toContain('OBJECT_VERSION_GAP')

    // 4. Deterministic UNMAPPED_ENTITY ordering regardless of objects/files array order
    const unmappedA = exampleRestoreEvidence()
    unmappedA.mapping = unmappedA.mapping.filter((m) => m.ref !== 'ref-1' && m.ref !== 'ref-3')
    const unmappedB = cloneEvidence(unmappedA)
    unmappedB.before.objects.reverse()
    unmappedB.after.objects.reverse()
    const unmappedRepA = reconcileRestoreEvidence(unmappedA)
    const unmappedRepB = reconcileRestoreEvidence(unmappedB)
    expect(unmappedRepA.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['UNMAPPED_ENTITY', 'before', 'ref-1'],
      ['UNMAPPED_ENTITY', 'before', 'ref-3'],
      ['UNMAPPED_ENTITY', 'after', 'ref-1'],
      ['UNMAPPED_ENTITY', 'after', 'ref-3'],
    ])
    expect(unmappedRepB.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual(
      unmappedRepA.discrepancies.map((d) => [d.code, d.side, d.ref]),
    )

    // 5. Public barrel does not expose unvalidated reconcileValidatedEvidence
    expect('reconcileValidatedEvidence' in restoreInspect).toBe(false)
  })

  test('enforces strict JSON lexical edge cases (1e100000000, 01, 1e+1, 2147483648 version, surrogate-pair duplicate key) and >64 KiB CLI reads', () => {
    // 1. 1e100000000 rejected in O(1) without memory amplification or echo
    expect(parseExactSafeIntegerLexeme('1e100000000').ok).toBe(false)
    const validJson = JSON.stringify(exampleRestoreEvidence())
    const hugeExpRep = reconcileEvidenceJson(validJson.replace('"bytes":3', '"bytes":1e100000000'))
    expect(hugeExpRep.exitCode).toBe(2)
    expect(hugeExpRep.validationIssues[0]?.code).toBe('UNSAFE_INTEGER')
    expect(JSON.stringify(hugeExpRep)).not.toContain('1e100000000')

    // 2. Leading zero `01` rejected as invalid JSON number
    expect(parseExactSafeIntegerLexeme('01').ok).toBe(false)
    const leadingZeroRep = reconcileEvidenceJson(validJson.replace('"bytes":3', '"bytes":01'))
    expect(leadingZeroRep.exitCode).toBe(2)
    expect(leadingZeroRep.validationIssues[0]?.code).toBe('JSON_PARSE_ERROR')

    // 3. Explicit positive exponent `1e+1` (= 10) accepted cleanly
    expect(parseExactSafeIntegerLexeme('1e+1')).toEqual({ ok: true, value: 10 })
    const expPlusEvidence = exampleRestoreEvidence()
    expPlusEvidence.before.files[0]!.bytes = 10
    expPlusEvidence.after.files[0]!.bytes = 10
    const expPlusJson = JSON.stringify(expPlusEvidence).replaceAll('"bytes":10', '"bytes":1e+1')
    expect(reconcileEvidenceJson(expPlusJson)).toMatchObject({ ok: true, exitCode: 0 })

    // 4. Version 2147483648 (> INT32_MAX) rejected as SCHEMA_INVALID (exit 2)
    const maxVerOverflowJson = validJson.replace('"version":1', '"version":2147483648')
    const verOverflowRep = reconcileEvidenceJson(maxVerOverflowJson)
    expect(verOverflowRep.exitCode).toBe(2)
    expect(verOverflowRep.validationIssues[0]?.code).toBe('SCHEMA_INVALID')

    // 5. Surrogate-pair duplicate key "\uD83D\uDE00" vs "😀" rejected as DUPLICATE_JSON_KEY with zero echo
    const surrogateDupRep = reconcileEvidenceJson('{"\\uD83D\\uDE00":1,"😀":2}')
    expect(surrogateDupRep.exitCode).toBe(2)
    expect(surrogateDupRep.validationIssues[0]).toMatchObject({
      code: 'DUPLICATE_JSON_KEY',
      path: '$.<unknown>',
    })
    expect(JSON.stringify(surrogateDupRep) + formatReconciliationReport(surrogateDupRep)).not.toContain('😀')

    // 6. >64 KiB valid JSON via file and --stdin exercises multi-chunk in-place buffer rollover in cli.ts
    const dir = mkdtempSync(join(tmpdir(), 'eln-a13-chunk-'))
    tempDirs.push(dir)
    const paddedValidJson = `${' '.repeat(90_000)}${JSON.stringify(exampleWorkflowRestoreEvidence())}${' '.repeat(10_000)}`
    expect(Buffer.byteLength(paddedValidJson, 'utf8')).toBeGreaterThan(65_536)
    const paddedFile = join(dir, 'padded-ok.json')
    writeFileSync(paddedFile, paddedValidJson, 'utf8')

    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const fileProc = spawnSync(process.execPath, [cliPath, '--json', paddedFile], {
      encoding: 'utf8',
    })
    expect(fileProc.status).toBe(0)
    expect(JSON.parse(fileProc.stdout)).toMatchObject({ status: 'reconciled', ok: true, exitCode: 0 })

    const stdinProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: paddedValidJson,
      encoding: 'utf8',
    })
    expect(stdinProc.status).toBe(0)
    expect(JSON.parse(stdinProc.stdout)).toMatchObject({ status: 'reconciled', ok: true, exitCode: 0 })
  }, 20_000)

  test('REQ-A13-01 #1: enforces K3 per-side execution semantics (at most one run per version, lifetime run ID constancy, 1-to-1 run ownership) across engine, JSON, and CLI', () => {
    const addSymRunRef8 = (ev: RestoreEvidence) => {
      ev.mapping.push({ ref: 'ref-8', before: 'obj-999', after: 'obj-998' })
      for (const [side, alias] of [
        ['before', 'obj-999'],
        ['after', 'obj-998'],
      ] as const) {
        ev[side].objects.push({
          ref: 'ref-8',
          alias,
          kind: 'run',
          current: 1,
          versions: [{ version: 1, sha256: '8'.repeat(64) }],
        })
        ev[side].counts.objects += 1
        ev[side].counts.versions += 1
      }
      return ev
    }

    // 1a. Symmetrical run switch on ref-5@v2 (v1 -> ref-6, v2 -> ref-8) must fail on engine, JSON, and CLI
    const switchedRun = addSymRunRef8(exampleWorkflowRestoreEvidence())
    for (const [side, newRunAlias] of [
      ['before', 'obj-999'],
      ['after', 'obj-998'],
    ] as const) {
      const v2Exec = switchedRun[side].links.find(
        (l) => l.relation === 'execution' && l.from.version === 2,
      )!
      v2Exec.to = { alias: newRunAlias, version: 1 }
    }
    expect(isRestoreEvidence(switchedRun)).toBe(true)

    const switchedReport = reconcileRestoreEvidence(switchedRun)
    expect(switchedReport.status).toBe('discrepancy')
    expect(switchedReport.ok).toBe(false)
    expect(switchedReport.exitCode).toBe(1)
    expect(switchedReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_RUN_MISMATCH', 'before', 'ref-5'],
      ['LINK_EXECUTION_RUN_MISMATCH', 'after', 'ref-5'],
    ])
    expect(switchedReport.discrepancies[0]?.path).toMatch(/^\$\.before\.links\[\d+\]$/)
    expect(switchedReport.discrepancies[1]?.path).toMatch(/^\$\.after\.links\[\d+\]$/)

    const switchedJsonReport = reconcileEvidenceJson(JSON.stringify(switchedRun))
    expect(switchedJsonReport.exitCode).toBe(1)
    expect(switchedJsonReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_RUN_MISMATCH', 'before', 'ref-5'],
      ['LINK_EXECUTION_RUN_MISMATCH', 'after', 'ref-5'],
    ])

    // Reversing link array order still deterministically flags v2 -> ref-8 against v1 -> ref-6
    const reversedSwitch = cloneEvidence(switchedRun)
    reversedSwitch.before.links.reverse()
    reversedSwitch.after.links.reverse()
    expect(reconcileRestoreEvidence(reversedSwitch).discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_RUN_MISMATCH', 'before', 'ref-5'],
      ['LINK_EXECUTION_RUN_MISMATCH', 'after', 'ref-5'],
    ])

    // Real Node 24 CLI subprocess (file & --stdin) must exit 1 (not 0)
    const dir = mkdtempSync(join(tmpdir(), 'eln-a13-req01-'))
    tempDirs.push(dir)
    const switchedPath = join(dir, 'switched-run.json')
    writeFileSync(switchedPath, JSON.stringify(switchedRun), 'utf8')
    const cliPath = resolve('tests/inspect/restore/cli.ts')

    const cliFileProc = spawnSync(process.execPath, [cliPath, '--json', switchedPath], {
      encoding: 'utf8',
    })
    expect(cliFileProc.status).toBe(1)
    expect(cliFileProc.stderr).toBe('')
    expect(JSON.parse(cliFileProc.stdout)).toMatchObject({
      status: 'discrepancy',
      ok: false,
      exitCode: 1,
    })

    const cliTextProc = spawnSync(process.execPath, [cliPath, switchedPath], {
      encoding: 'utf8',
    })
    expect(cliTextProc.status).toBe(1)
    expect(cliTextProc.stdout).toBe('')
    expect(cliTextProc.stderr).toContain('LINK_EXECUTION_RUN_MISMATCH')

    const cliStdinProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify(switchedRun),
      encoding: 'utf8',
    })
    expect(cliStdinProc.status).toBe(1)

    // 1b. Symmetrical dual execution on ref-5@v2 (ref-6 at pos 0 AND ref-8 at pos 1) must fail
    const dualRunV2 = addSymRunRef8(exampleWorkflowRestoreEvidence())
    for (const [side, recAlias, newRunAlias] of [
      ['before', 'obj-5', 'obj-999'],
      ['after', 'obj-95', 'obj-998'],
    ] as const) {
      dualRunV2[side].links.push({
        from: { alias: recAlias, version: 2 },
        to: { alias: newRunAlias, version: 1 },
        relation: 'execution',
        position: 1,
      })
      dualRunV2[side].counts.links += 1
    }
    expect(isRestoreEvidence(dualRunV2)).toBe(true)
    const dualRunReport = reconcileRestoreEvidence(dualRunV2)
    expect(dualRunReport.exitCode).toBe(1)
    for (const side of ['before', 'after'] as const) {
      const sideCodes = dualRunReport.discrepancies
        .filter((d) => d.side === side && d.ref === 'ref-5')
        .map((d) => d.code)
      expect(sideCodes).toContain('LINK_EXECUTION_MULTIPLE')
      expect(sideCodes).toContain('LINK_EXECUTION_POSITION_INVALID')
      expect(sideCodes).toContain('LINK_EXECUTION_RUN_MISMATCH')
    }
    expect(reconcileEvidenceJson(JSON.stringify(dualRunV2)).exitCode).toBe(1)

    // 1c. Duplicate execution to the SAME run at position 0 on both sides must fail
    const dupSameRun = exampleWorkflowRestoreEvidence()
    for (const [side, recAlias, runAlias] of [
      ['before', 'obj-5', 'obj-6'],
      ['after', 'obj-95', 'obj-94'],
    ] as const) {
      dupSameRun[side].links.push({
        from: { alias: recAlias, version: 2 },
        to: { alias: runAlias, version: 1 },
        relation: 'execution',
        position: 0,
      })
      dupSameRun[side].counts.links += 1
    }
    const dupSameRunReport = reconcileRestoreEvidence(dupSameRun)
    expect(dupSameRunReport.exitCode).toBe(1)
    expect(dupSameRunReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_MULTIPLE', 'before', 'ref-5'],
      ['LINK_EXECUTION_MULTIPLE', 'after', 'ref-5'],
    ])

    // 1d. Single execution link with non-zero position (position: 1) must fail
    const badExecPos = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const execLink = badExecPos[side].links.find(
        (l) => l.relation === 'execution' && l.from.version === 2,
      )!
      execLink.position = 1
    }
    const badExecPosReport = reconcileRestoreEvidence(badExecPos)
    expect(badExecPosReport.exitCode).toBe(1)
    expect(badExecPosReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_POSITION_INVALID', 'before', 'ref-5'],
      ['LINK_EXECUTION_POSITION_INVALID', 'after', 'ref-5'],
    ])

    // 1e. Executed record drops its run in v2 (v1 -> ref-6, v2 has no execution) must fail
    const lostRun = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const idx = lostRun[side].links.findIndex(
        (l) => l.relation === 'execution' && l.from.version === 2,
      )
      lostRun[side].links.splice(idx, 1)
      lostRun[side].counts.links -= 1
    }
    const lostRunReport = reconcileRestoreEvidence(lostRun)
    expect(lostRunReport.exitCode).toBe(1)
    expect(lostRunReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_RUN_LOST', 'before', 'ref-5'],
      ['LINK_EXECUTION_RUN_LOST', 'after', 'ref-5'],
    ])

    // 1f. Two distinct records sharing the SAME run (ref-1@v1 -> ref-6 and ref-5@v1..2 -> ref-6) must fail
    const sharedRun = exampleWorkflowRestoreEvidence()
    for (const [side, rec1Alias, run6Alias] of [
      ['before', 'obj-1', 'obj-6'],
      ['after', 'obj-11', 'obj-94'],
    ] as const) {
      sharedRun[side].links.push({
        from: { alias: rec1Alias, version: 1 },
        to: { alias: run6Alias, version: 1 },
        relation: 'execution',
        position: 0,
      })
      sharedRun[side].counts.links += 1
    }
    const sharedRunReport = reconcileRestoreEvidence(sharedRun)
    expect(sharedRunReport.exitCode).toBe(1)
    expect(sharedRunReport.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_EXECUTION_RUN_SHARED', 'before', 'ref-5'],
      ['LINK_EXECUTION_RUN_SHARED', 'after', 'ref-5'],
    ])

    // Positive controls for Item 1:
    // P1. Different records each with their OWN run (ref-1 -> ref-8, ref-5 -> ref-6) + unexecuted record ref-9
    const distinctRuns = addSymRunRef8(exampleWorkflowRestoreEvidence())
    distinctRuns.mapping.push({ ref: 'ref-9', before: 'obj-900', after: 'obj-901' })
    for (const [side, rec1Alias, run8Alias, rec9Alias] of [
      ['before', 'obj-1', 'obj-999', 'obj-900'],
      ['after', 'obj-11', 'obj-998', 'obj-901'],
    ] as const) {
      distinctRuns[side].objects.push({
        ref: 'ref-9',
        alias: rec9Alias,
        kind: 'record',
        current: 2,
        versions: [
          { version: 1, sha256: 'a'.repeat(64) },
          { version: 2, sha256: 'b'.repeat(64) },
        ],
      })
      distinctRuns[side].counts.objects += 1
      distinctRuns[side].counts.versions += 2
      distinctRuns[side].links.push({
        from: { alias: rec1Alias, version: 1 },
        to: { alias: run8Alias, version: 1 },
        relation: 'execution',
        position: 0,
      })
      distinctRuns[side].counts.links += 1
    }
    expect(reconcileRestoreEvidence(renumberAndShuffleAfter(distinctRuns, 3000))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // P2. Legal K3 plan/draft promotion: v1 unexecuted, v2 -> ref-6, v3 -> ref-6
    const promotedPlan = exampleWorkflowRestoreEvidence()
    for (const [side, rec5Alias, run6Alias] of [
      ['before', 'obj-5', 'obj-6'],
      ['after', 'obj-95', 'obj-94'],
    ] as const) {
      const rec5 = promotedPlan[side].objects.find((o) => o.ref === 'ref-5')!
      rec5.current = 3
      rec5.versions.push({ version: 3, sha256: 'c'.repeat(64) })
      promotedPlan[side].counts.versions += 1
      // Drop v1 execution (draft/planned in v1), keep v2 -> ref-6 and add v3 -> ref-6
      const v1Idx = promotedPlan[side].links.findIndex(
        (l) => l.relation === 'execution' && l.from.alias === rec5Alias && l.from.version === 1,
      )
      promotedPlan[side].links.splice(v1Idx, 1)
      promotedPlan[side].links.push({
        from: { alias: rec5Alias, version: 3 },
        to: { alias: run6Alias, version: 1 },
        relation: 'execution',
        position: 0,
      })
    }
    expect(reconcileRestoreEvidence(promotedPlan)).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
  }, 20_000)

  test('REQ-A13-01 #2: enforces per-side attachment semantics (source -> file@v1, contiguous 0..k-1 slots, no orphan files) while preserving valid reorders, cross-version reuse, remaps, and attachment-free snapshots', () => {
    // 2a. First attachment position changed to 4 on both sides -> rejected & located
    const badPos = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const firstAtt = badPos[side].links.find((l) => l.relation === 'attachment')!
      firstAtt.position = 4
    }
    expect(isRestoreEvidence(badPos)).toBe(true)
    const badPosReport = reconcileRestoreEvidence(badPos)
    expect(badPosReport.exitCode).toBe(1)
    expect(badPosReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ATTACHMENT_POSITION_INVALID', 'before', '$.before.links[2].position', 'ref-2'],
      ['LINK_ATTACHMENT_POSITION_INVALID', 'after', '$.after.links[2].position', 'ref-2'],
    ])
    expect(reconcileEvidenceJson(JSON.stringify(badPos)).exitCode).toBe(1)

    // 2b. Reversed attachment direction (file -> source instead of source -> file) on both sides -> rejected & located
    const reversedOne = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      const firstAtt = reversedOne[side].links.find((l) => l.relation === 'attachment')!
      const origFrom = firstAtt.from
      firstAtt.from = firstAtt.to
      firstAtt.to = origFrom
    }
    expect(isRestoreEvidence(reversedOne)).toBe(true)
    const reversedOneReport = reconcileRestoreEvidence(reversedOne)
    expect(reversedOneReport.exitCode).toBe(1)
    expect(reversedOneReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ENDPOINT_KIND_INVALID', 'before', '$.before.links[2]', 'ref-4'],
      ['LINK_ENDPOINT_KIND_INVALID', 'after', '$.after.links[2]', 'ref-4'],
    ])
    expect(reconcileEvidenceJson(JSON.stringify(reversedOne)).exitCode).toBe(1)

    // Reversing ALL attachment links also flags the file as unattested (FILE_UNATTACHED)
    const reversedAll = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      for (const link of reversedAll[side].links) {
        if (link.relation === 'attachment') {
          const origFrom = link.from
          link.from = link.to
          link.to = origFrom
        }
      }
    }
    const reversedAllReport = reconcileRestoreEvidence(reversedAll)
    expect(reversedAllReport.exitCode).toBe(1)
    expect(reversedAllReport.discrepancies.map((d) => d.code)).toContain('LINK_ENDPOINT_KIND_INVALID')
    expect(reversedAllReport.discrepancies.map((d) => d.code)).toContain('FILE_UNATTACHED')

    // 2c. Delete ALL attachment links leaving orphan file ref-4 on both sides -> rejected & located
    const orphanFile = exampleWorkflowRestoreEvidence()
    for (const side of ['before', 'after'] as const) {
      orphanFile[side].links = orphanFile[side].links.filter((l) => l.relation !== 'attachment')
      orphanFile[side].counts.links = orphanFile[side].links.length
    }
    expect(isRestoreEvidence(orphanFile)).toBe(true)
    const orphanReport = reconcileRestoreEvidence(orphanFile)
    expect(orphanReport.exitCode).toBe(1)
    expect(orphanReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['FILE_UNATTACHED', 'before', '$.before.files[0]', 'ref-4'],
      ['FILE_UNATTACHED', 'after', '$.after.files[0]', 'ref-4'],
    ])
    expect(reconcileEvidenceJson(JSON.stringify(orphanFile)).exitCode).toBe(1)

    // 2d. Two different files occupying slot 0 in the same source version on both sides -> rejected & located
    const sameSlotTwoFiles = exampleWorkflowRestoreEvidence()
    sameSlotTwoFiles.mapping.push({ ref: 'ref-8', before: 'obj-800', after: 'obj-801' })
    for (const [side, srcAlias, file8Alias] of [
      ['before', 'obj-2', 'obj-800'],
      ['after', 'obj-12', 'obj-801'],
    ] as const) {
      sameSlotTwoFiles[side].files.push({
        ref: 'ref-8',
        alias: file8Alias,
        bytes: 4,
        sha256: sha256('defg'),
      })
      sameSlotTwoFiles[side].counts.files += 1
      sameSlotTwoFiles[side].links.push({
        from: { alias: srcAlias, version: 1 },
        to: { alias: file8Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      sameSlotTwoFiles[side].counts.links += 1
    }
    expect(isRestoreEvidence(sameSlotTwoFiles)).toBe(true)
    const sameSlotReport = reconcileRestoreEvidence(sameSlotTwoFiles)
    expect(sameSlotReport.exitCode).toBe(1)
    expect(sameSlotReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ATTACHMENT_POSITION_INVALID', 'before', '$.before.links[11].position', 'ref-2'],
      ['LINK_ATTACHMENT_POSITION_INVALID', 'after', '$.after.links[11].position', 'ref-2'],
    ])
    expect(reconcileEvidenceJson(JSON.stringify(sameSlotTwoFiles)).exitCode).toBe(1)

    // 2e. Same file attached twice to the SAME source version (slots 0 & 1) -> rejected
    const dupFileSameVersion = exampleWorkflowRestoreEvidence()
    for (const [side, srcAlias, file4Alias] of [
      ['before', 'obj-2', 'obj-4'],
      ['after', 'obj-12', 'obj-14'],
    ] as const) {
      dupFileSameVersion[side].links.push({
        from: { alias: srcAlias, version: 1 },
        to: { alias: file4Alias, version: 1 },
        relation: 'attachment',
        position: 1,
      })
      dupFileSameVersion[side].counts.links += 1
    }
    const dupFileRep = reconcileRestoreEvidence(dupFileSameVersion)
    expect(dupFileRep.exitCode).toBe(1)
    expect(dupFileRep.discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_ATTACHMENT_DUPLICATE_FILE', 'before', 'ref-4'],
      ['LINK_ATTACHMENT_DUPLICATE_FILE', 'after', 'ref-4'],
    ])

    // 2f. Huge gap position (MAX_SAFE_INTEGER) on attachment -> rejected in O(1) locating exact link
    const hugeAttGap = exampleWorkflowRestoreEvidence()
    hugeAttGap.mapping.push({ ref: 'ref-8', before: 'obj-800', after: 'obj-801' })
    for (const [side, srcAlias, file8Alias] of [
      ['before', 'obj-2', 'obj-800'],
      ['after', 'obj-12', 'obj-801'],
    ] as const) {
      hugeAttGap[side].files.push({
        ref: 'ref-8',
        alias: file8Alias,
        bytes: 2,
        sha256: sha256('ok'),
      })
      hugeAttGap[side].counts.files += 1
      hugeAttGap[side].links.push({
        from: { alias: srcAlias, version: 1 },
        to: { alias: file8Alias, version: 1 },
        relation: 'attachment',
        position: Number.MAX_SAFE_INTEGER,
      })
      hugeAttGap[side].counts.links += 1
    }
    const hugeAttReport = reconcileRestoreEvidence(hugeAttGap)
    expect(hugeAttReport.exitCode).toBe(1)
    expect(hugeAttReport.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ATTACHMENT_POSITION_INVALID', 'before', '$.before.links[11].position', 'ref-2'],
      ['LINK_ATTACHMENT_POSITION_INVALID', 'after', '$.after.links[11].position', 'ref-2'],
    ])

    // 2g. Real CLI exits 1 on attachment semantic failure
    const dir = mkdtempSync(join(tmpdir(), 'eln-a13-att-'))
    tempDirs.push(dir)
    const orphanPath = join(dir, 'orphan-file.json')
    writeFileSync(orphanPath, JSON.stringify(orphanFile), 'utf8')
    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const cliProc = spawnSync(process.execPath, [cliPath, '--json', orphanPath], {
      encoding: 'utf8',
    })
    expect(cliProc.status).toBe(1)
    expect(JSON.parse(cliProc.stdout).discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'FILE_UNATTACHED',
      'FILE_UNATTACHED',
    ])

    // Positive controls for Item 2:
    // P1. Two files attached in v1 [ref-4@0, ref-8@1], reordered in v2 [ref-8@0, ref-4@1], shuffled links & remapped aliases
    const reorderedAttachments = exampleWorkflowRestoreEvidence()
    reorderedAttachments.mapping.push({ ref: 'ref-8', before: 'obj-800', after: 'obj-801' })
    for (const [side, srcAlias, file4Alias, file8Alias] of [
      ['before', 'obj-2', 'obj-4', 'obj-800'],
      ['after', 'obj-12', 'obj-14', 'obj-801'],
    ] as const) {
      reorderedAttachments[side].files.push({
        ref: 'ref-8',
        alias: file8Alias,
        bytes: 4,
        sha256: sha256('defg'),
      })
      reorderedAttachments[side].counts.files += 1
      // v1: ref-4@0 (existing) + ref-8@1
      reorderedAttachments[side].links.push({
        from: { alias: srcAlias, version: 1 },
        to: { alias: file8Alias, version: 1 },
        relation: 'attachment',
        position: 1,
      })
      // v2: reorder existing ref-4 from slot 0 -> slot 1, put ref-8 at slot 0
      const v2Att = reorderedAttachments[side].links.find(
        (l) => l.relation === 'attachment' && l.from.alias === srcAlias && l.from.version === 2,
      )!
      v2Att.position = 1
      reorderedAttachments[side].links.push({
        from: { alias: srcAlias, version: 2 },
        to: { alias: file8Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      reorderedAttachments[side].counts.links += 2
    }
    expect(reconcileRestoreEvidence(renumberAndShuffleAfter(reorderedAttachments, 7000))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // P2. Historical v1 file attested ONLY by v1 while v2 derives a new file ref-8
    const historicalOnly = exampleWorkflowRestoreEvidence()
    historicalOnly.mapping.push({ ref: 'ref-8', before: 'obj-800', after: 'obj-801' })
    for (const [side, srcAlias, file8Alias] of [
      ['before', 'obj-2', 'obj-800'],
      ['after', 'obj-12', 'obj-801'],
    ] as const) {
      historicalOnly[side].files.push({
        ref: 'ref-8',
        alias: file8Alias,
        bytes: 5,
        sha256: sha256('crop1'),
      })
      historicalOnly[side].counts.files += 1
      const v2Att = historicalOnly[side].links.find(
        (l) => l.relation === 'attachment' && l.from.alias === srcAlias && l.from.version === 2,
      )!
      v2Att.to = { alias: file8Alias, version: 1 }
    }
    expect(reconcileRestoreEvidence(renumberAndShuffleAfter(historicalOnly, 8000))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // P3. Workflow snapshot with ZERO files and ZERO attachments (pure text/external sources)
    const workflowNoAttachments = exampleWorkflowRestoreEvidence()
    workflowNoAttachments.mapping = workflowNoAttachments.mapping.filter((m) => m.ref !== 'ref-4')
    for (const side of ['before', 'after'] as const) {
      workflowNoAttachments[side].files = []
      workflowNoAttachments[side].links = workflowNoAttachments[side].links.filter(
        (l) => l.relation !== 'attachment',
      )
      workflowNoAttachments[side].counts.files = 0
      workflowNoAttachments[side].counts.links = workflowNoAttachments[side].links.length
    }
    expect(reconcileRestoreEvidence(renumberAndShuffleAfter(workflowNoAttachments, 8500))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
  }, 20_000)

  test('REQ-A13-02 Item 1: enforces single-source file ownership independently per side while preserving same-source reuse and distinct same-digest files', () => {
    // 1. Exact Codex probe 1: remove external, add ref-3@v1 -> ref-4@v1 (position 0) on BOTH sides while keeping ref-2@v1,v2 -> ref-4@v1
    const sharedFileBothSides = exampleRestoreEvidence()
    for (const [side, src3Alias, file4Alias] of [
      ['before', 'obj-3', 'obj-4'],
      ['after', 'obj-13', 'obj-14'],
    ] as const) {
      sharedFileBothSides[side].external = []
      sharedFileBothSides[side].counts.external = 0
      sharedFileBothSides[side].links.push({
        from: { alias: src3Alias, version: 1 },
        to: { alias: file4Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      sharedFileBothSides[side].counts.links = sharedFileBothSides[side].links.length
    }

    const sharedRep = reconcileRestoreEvidence(sharedFileBothSides)
    expect(sharedRep.status).toBe('discrepancy')
    expect(sharedRep.ok).toBe(false)
    expect(sharedRep.exitCode).toBe(1)
    expect(sharedRep.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ATTACHMENT_FILE_SHARED', 'before', '$.before.links[4]', 'ref-4'],
      ['LINK_ATTACHMENT_FILE_SHARED', 'after', '$.after.links[4]', 'ref-4'],
    ])

    // JSON entrypoint and Node 24 CLI (file + --stdin) MUST agree on exit code 1
    const sharedJson = JSON.stringify(sharedFileBothSides)
    const sharedJsonRep = reconcileEvidenceJson(sharedJson)
    expect(sharedJsonRep.exitCode).toBe(1)
    expect(sharedJsonRep.discrepancies.map((d) => [d.code, d.side])).toEqual([
      ['LINK_ATTACHMENT_FILE_SHARED', 'before'],
      ['LINK_ATTACHMENT_FILE_SHARED', 'after'],
    ])

    const tempDir = mkdtempSync(join(tmpdir(), 'a13-req02-owner-'))
    tempDirs.push(tempDir)
    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const sharedPath = join(tempDir, 'shared-file.json')
    writeFileSync(sharedPath, sharedJson, 'utf8')
    const cliFileProc = spawnSync(process.execPath, [cliPath, '--json', sharedPath], {
      encoding: 'utf8',
    })
    expect(cliFileProc.status).toBe(1)
    expect(JSON.parse(cliFileProc.stdout).discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'LINK_ATTACHMENT_FILE_SHARED',
      'LINK_ATTACHMENT_FILE_SHARED',
    ])
    const cliStdinProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: sharedJson,
      encoding: 'utf8',
    })
    expect(cliStdinProc.status).toBe(1)
    expect(JSON.parse(cliStdinProc.stdout).discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'LINK_ATTACHMENT_FILE_SHARED',
      'LINK_ATTACHMENT_FILE_SHARED',
    ])

    // 2. Deterministic ownership check regardless of links[] ordering (ref-3 listed BEFORE ref-2)
    const reversedLinks = structuredClone(sharedFileBothSides)
    reversedLinks.before.links.reverse()
    reversedLinks.after.links.reverse()
    const reversedRep = reconcileRestoreEvidence(reversedLinks)
    expect(reversedRep.exitCode).toBe(1)
    expect(reversedRep.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['LINK_ATTACHMENT_FILE_SHARED', 'before', '$.before.links[0]', 'ref-4'],
      ['LINK_ATTACHMENT_FILE_SHARED', 'after', '$.after.links[0]', 'ref-4'],
    ])

    // 3. Single-side asymmetric cross-source sharing (after only) & historical-only owner vs second source
    const afterOnlyShared = exampleRestoreEvidence()
    afterOnlyShared.after.external = []
    afterOnlyShared.after.counts.external = 0
    afterOnlyShared.after.links.push({
      from: { alias: 'obj-13', version: 1 },
      to: { alias: 'obj-14', version: 1 },
      relation: 'attachment',
      position: 0,
    })
    afterOnlyShared.after.counts.links = afterOnlyShared.after.links.length
    expect(reconcileRestoreEvidence(afterOnlyShared).discrepancies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LINK_ATTACHMENT_FILE_SHARED',
          side: 'after',
          ref: 'ref-4',
        }),
      ]),
    )

    // Historical-only file: ref-2@v1 -> ref-4, ref-2@v2 -> ref-8, and ref-3@v1 -> ref-4 -> STILL illegal!
    const historicalShared = exampleRestoreEvidence()
    historicalShared.mapping.push({ ref: 'ref-8', before: 'obj-80', after: 'obj-90' })
    for (const [side, src2Alias, src3Alias, file4Alias, file8Alias] of [
      ['before', 'obj-2', 'obj-3', 'obj-4', 'obj-80'],
      ['after', 'obj-12', 'obj-13', 'obj-14', 'obj-90'],
    ] as const) {
      historicalShared[side].external = []
      historicalShared[side].counts.external = 0
      historicalShared[side].files.push({
        ref: 'ref-8',
        alias: file8Alias,
        bytes: 4,
        sha256: sha256('v2ok'),
      })
      historicalShared[side].counts.files = historicalShared[side].files.length
      const v2Link = historicalShared[side].links.find(
        (l) => l.relation === 'attachment' && l.from.alias === src2Alias && l.from.version === 2,
      )!
      v2Link.to = { alias: file8Alias, version: 1 }
      historicalShared[side].links.push({
        from: { alias: src3Alias, version: 1 },
        to: { alias: file4Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      historicalShared[side].counts.links = historicalShared[side].links.length
    }
    expect(reconcileRestoreEvidence(historicalShared).discrepancies.map((d) => [d.code, d.side, d.ref])).toEqual([
      ['LINK_ATTACHMENT_FILE_SHARED', 'before', 'ref-4'],
      ['LINK_ATTACHMENT_FILE_SHARED', 'after', 'ref-4'],
    ])

    // 4. Positive controls:
    // P1. Same source multi-version reuse (ref-2@v1 and ref-2@v2 both attach ref-4) -> exit 0
    expect(reconcileRestoreEvidence(exampleRestoreEvidence())).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })

    // P2. Remove external from ref-3@v1; add distinct file ref-5 with IDENTICAL bytes & sha256 as ref-4 owned by ref-3 -> exit 0!
    const distinctSameDigest = exampleRestoreEvidence()
    distinctSameDigest.mapping.push({ ref: 'ref-5', before: 'obj-5', after: 'obj-15' })
    for (const [side, src3Alias, file5Alias] of [
      ['before', 'obj-3', 'obj-5'],
      ['after', 'obj-13', 'obj-15'],
    ] as const) {
      const file4 = distinctSameDigest[side].files[0]!
      distinctSameDigest[side].external = []
      distinctSameDigest[side].counts.external = 0
      distinctSameDigest[side].files.push({
        ref: 'ref-5',
        alias: file5Alias,
        bytes: file4.bytes,
        sha256: file4.sha256,
      })
      distinctSameDigest[side].counts.files = distinctSameDigest[side].files.length
      distinctSameDigest[side].links.push({
        from: { alias: src3Alias, version: 1 },
        to: { alias: file5Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      distinctSameDigest[side].counts.links = distinctSameDigest[side].links.length
    }
    const shuffledDistinct = renumberAndShuffleAfter(distinctSameDigest, 9100)
    expect(reconcileRestoreEvidence(shuffledDistinct)).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
    expect(reconcileEvidenceJson(JSON.stringify(shuffledDistinct))).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
    const okCliProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify(shuffledDistinct),
      encoding: 'utf8',
    })
    expect(okCliProc.status).toBe(0)
    expect(JSON.parse(okCliProc.stdout).status).toBe('reconciled')
  }, 20_000)

  test('REQ-A13-02 Item 2: rejects same (source, version) having BOTH external and managed attachment while preserving cross-version derivation', () => {
    // 1. Exact Codex probe 2: keep external on ref-3@v1, add distinct file ref-5 (copy of ref-4, alias obj-5/obj-15) + mapping, attach ref-3@v1 -> ref-5@v1 (position 0)
    const mixedExternalAndFile = exampleRestoreEvidence()
    mixedExternalAndFile.mapping.push({ ref: 'ref-5', before: 'obj-5', after: 'obj-15' })
    for (const [side, src3Alias, file5Alias] of [
      ['before', 'obj-3', 'obj-5'],
      ['after', 'obj-13', 'obj-15'],
    ] as const) {
      const file4 = mixedExternalAndFile[side].files[0]!
      mixedExternalAndFile[side].files.push({
        ref: 'ref-5',
        alias: file5Alias,
        bytes: file4.bytes,
        sha256: file4.sha256,
      })
      mixedExternalAndFile[side].counts.files = mixedExternalAndFile[side].files.length
      mixedExternalAndFile[side].links.push({
        from: { alias: src3Alias, version: 1 },
        to: { alias: file5Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      mixedExternalAndFile[side].counts.links = mixedExternalAndFile[side].links.length
    }

    const mixedRep = reconcileRestoreEvidence(mixedExternalAndFile)
    expect(mixedRep.status).toBe('discrepancy')
    expect(mixedRep.ok).toBe(false)
    expect(mixedRep.exitCode).toBe(1)
    expect(mixedRep.discrepancies.map((d) => [d.code, d.side, d.path, d.ref])).toEqual([
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'before', '$.before.external[0]', 'ref-3'],
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'after', '$.after.external[0]', 'ref-3'],
    ])

    // JSON entrypoint and Node 24 CLI (file + --stdin) MUST agree on exit code 1
    const mixedJson = JSON.stringify(mixedExternalAndFile)
    const mixedJsonRep = reconcileEvidenceJson(mixedJson)
    expect(mixedJsonRep.exitCode).toBe(1)
    expect(mixedJsonRep.discrepancies.map((d) => [d.code, d.side])).toEqual([
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'before'],
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'after'],
    ])

    const tempDir = mkdtempSync(join(tmpdir(), 'a13-req02-mixed-'))
    tempDirs.push(tempDir)
    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const mixedPath = join(tempDir, 'mixed-source-version.json')
    writeFileSync(mixedPath, mixedJson, 'utf8')
    const cliFileProc = spawnSync(process.execPath, [cliPath, '--json', mixedPath], {
      encoding: 'utf8',
    })
    expect(cliFileProc.status).toBe(1)
    expect(JSON.parse(cliFileProc.stdout).discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT',
      'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT',
    ])
    const cliStdinProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: mixedJson,
      encoding: 'utf8',
    })
    expect(cliStdinProc.status).toBe(1)
    expect(JSON.parse(cliStdinProc.stdout).discrepancies.map((d: { code: string }) => d.code)).toEqual([
      'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT',
      'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT',
    ])

    // 2. Combined double violation: ref-3@v1 keeps external AND attaches ref-4 (owned by ref-2) -> BOTH discrepancies on BOTH sides!
    const doubleViolation = exampleRestoreEvidence()
    for (const [side, src3Alias, file4Alias] of [
      ['before', 'obj-3', 'obj-4'],
      ['after', 'obj-13', 'obj-14'],
    ] as const) {
      doubleViolation[side].links.push({
        from: { alias: src3Alias, version: 1 },
        to: { alias: file4Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      doubleViolation[side].counts.links = doubleViolation[side].links.length
    }
    expect(reconcileRestoreEvidence(doubleViolation).discrepancies.map((d) => [d.code, d.side])).toEqual([
      ['LINK_ATTACHMENT_FILE_SHARED', 'before'],
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'before'],
      ['LINK_ATTACHMENT_FILE_SHARED', 'after'],
      ['SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT', 'after'],
    ])

    // 3. Positive control: same source ref-3 has v1 as external AND derives v2 as managed with its own file ref-5 (NOT external at v2) -> exit 0!
    const derivedV2Managed = exampleRestoreEvidence()
    derivedV2Managed.mapping.push({ ref: 'ref-5', before: 'obj-5', after: 'obj-15' })
    for (const [side, src3Alias, file5Alias] of [
      ['before', 'obj-3', 'obj-5'],
      ['after', 'obj-13', 'obj-15'],
    ] as const) {
      const src3 = derivedV2Managed[side].objects.find((o) => o.ref === 'ref-3')!
      src3.current = 2
      src3.versions.push({ version: 2, sha256: '5'.repeat(64) })
      derivedV2Managed[side].counts.versions += 1

      const file4 = derivedV2Managed[side].files[0]!
      derivedV2Managed[side].files.push({
        ref: 'ref-5',
        alias: file5Alias,
        bytes: file4.bytes,
        sha256: file4.sha256,
      })
      derivedV2Managed[side].counts.files = derivedV2Managed[side].files.length
      derivedV2Managed[side].links.push({
        from: { alias: src3Alias, version: 2 },
        to: { alias: file5Alias, version: 1 },
        relation: 'attachment',
        position: 0,
      })
      derivedV2Managed[side].counts.links = derivedV2Managed[side].links.length
    }
    const shuffledDerived = renumberAndShuffleAfter(derivedV2Managed, 9200)
    expect(reconcileRestoreEvidence(shuffledDerived)).toMatchObject({
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
    const derivedCliProc = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify(shuffledDerived),
      encoding: 'utf8',
    })
    expect(derivedCliProc.status).toBe(0)
  }, 20_000)

  test('REQ-B01-04: reconciles dual-version field & template entities with author/member links, flags digest/version/author/member discrepancies, and rejects illegal entity kinds', () => {
    const buildFieldTemplateEvidence = () => {
      const makeSide = (offset: number) => {
        const alias = (n: number) => `obj-${n + offset}`
        return {
          counts: { objects: 4, versions: 6, files: 0, links: 7, external: 0 },
          objects: [
            {
              ref: 'ref-1',
              alias: alias(1),
              kind: 'field' as const,
              current: 2,
              versions: [
                { version: 1, sha256: '1'.repeat(64) },
                { version: 2, sha256: '2'.repeat(64) },
              ],
            },
            {
              ref: 'ref-2',
              alias: alias(2),
              kind: 'template' as const,
              current: 2,
              versions: [
                { version: 1, sha256: '3'.repeat(64) },
                { version: 2, sha256: '4'.repeat(64) },
              ],
            },
            {
              ref: 'ref-3',
              alias: alias(3),
              kind: 'actor' as const,
              current: 1,
              versions: [{ version: 1, sha256: '5'.repeat(64) }],
            },
            {
              ref: 'ref-4',
              alias: alias(4),
              kind: 'actor' as const,
              current: 1,
              versions: [{ version: 1, sha256: '6'.repeat(64) }],
            },
          ],
          files: [],
          links: [
            { from: { alias: alias(1), version: 1 }, to: { alias: alias(3), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(1), version: 2 }, to: { alias: alias(3), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(2), version: 1 }, to: { alias: alias(3), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(2), version: 2 }, to: { alias: alias(3), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(2), version: 1 }, to: { alias: alias(1), version: 1 }, relation: 'member' as const, position: 0 },
            { from: { alias: alias(2), version: 2 }, to: { alias: alias(1), version: 1 }, relation: 'member' as const, position: 0 },
            { from: { alias: alias(2), version: 2 }, to: { alias: alias(1), version: 2 }, relation: 'member' as const, position: 1 },
          ],
          external: [],
        }
      }
      return {
        format: 'restore-evidence/1' as const,
        before: makeSide(0),
        after: makeSide(100),
        mapping: [1, 2, 3, 4].map((n) => ({
          ref: `ref-${n}`,
          before: `obj-${n}`,
          after: `obj-${n + 100}`,
        })),
      }
    }

    // 1. Positive dual-version field & template evidence (including reversed after arrays) passes across engine, JSON, and CLI
    const valid = buildFieldTemplateEvidence()
    const reversedAfter = structuredClone(valid)
    reversedAfter.after.objects.reverse()
    reversedAfter.after.links.reverse()
    reversedAfter.mapping.reverse()
    for (const candidate of [valid, reversedAfter]) {
      const report = reconcileRestoreEvidence(candidate)
      expect(report).toMatchObject({ status: 'reconciled', ok: true, exitCode: 0, discrepancies: [] })
      expect(reconcileEvidenceJson(JSON.stringify(candidate))).toMatchObject({ ok: true, exitCode: 0 })
    }

    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const validCli = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify(valid),
      encoding: 'utf8',
    })
    expect(validCli.status).toBe(0)
    expect(JSON.parse(validCli.stdout)).toMatchObject({ status: 'reconciled', ok: true, exitCode: 0 })

    // 2. Digest mutation on field v1 & template v2 -> exact OBJECT_VERSION_DIGEST_MISMATCH paths
    const fieldDigestTampered = buildFieldTemplateEvidence()
    fieldDigestTampered.after.objects[0]!.versions[0]!.sha256 = 'f'.repeat(64)
    const fieldDigestReport = reconcileRestoreEvidence(fieldDigestTampered)
    expect(fieldDigestReport.exitCode).toBe(1)
    expect(fieldDigestReport.discrepancies).toContainEqual(
      expect.objectContaining({
        code: 'OBJECT_VERSION_DIGEST_MISMATCH',
        side: 'pair',
        path: '$.after.objects[0].versions[0].sha256',
        ref: 'ref-1',
      }),
    )

    const templateDigestTampered = buildFieldTemplateEvidence()
    templateDigestTampered.after.objects[1]!.versions[1]!.sha256 = 'e'.repeat(64)
    const templateDigestReport = reconcileRestoreEvidence(templateDigestTampered)
    expect(templateDigestReport.exitCode).toBe(1)
    expect(templateDigestReport.discrepancies).toContainEqual(
      expect.objectContaining({
        code: 'OBJECT_VERSION_DIGEST_MISMATCH',
        side: 'pair',
        path: '$.after.objects[1].versions[1].sha256',
        ref: 'ref-2',
      }),
    )

    // 3. Missing version on restored field (v1 dropped, current remains 2) -> OBJECT_VERSION_MISSING & OBJECT_VERSION_GAP
    const missingFieldVersion = buildFieldTemplateEvidence()
    missingFieldVersion.after.objects[0]!.versions.shift()
    missingFieldVersion.after.counts.versions -= 1
    const missingVerReport = reconcileRestoreEvidence(missingFieldVersion)
    expect(missingVerReport.exitCode).toBe(1)
    const missingCodes = missingVerReport.discrepancies.map((d) => d.code)
    expect(missingCodes).toContain('OBJECT_VERSION_MISSING')
    expect(missingCodes).toContain('OBJECT_VERSION_GAP')

    // 4. Wrong author relation (field@v2 attributed to ref-4 instead of ref-3) -> LINK_MISSING_AFTER + LINK_UNEXPECTED_AFTER
    const wrongAuthor = buildFieldTemplateEvidence()
    wrongAuthor.after.links[1]!.to = { alias: 'obj-104', version: 1 }
    const wrongAuthorReport = reconcileRestoreEvidence(wrongAuthor)
    expect(wrongAuthorReport.exitCode).toBe(1)
    expect(wrongAuthorReport.discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 5. Wrong template member pin (template@v2 pin shifted from field@v1 to field@v2) -> discrepancy
    const wrongMemberPin = buildFieldTemplateEvidence()
    wrongMemberPin.after.links[5]!.to = { alias: 'obj-101', version: 2 }
    const wrongMemberReport = reconcileRestoreEvidence(wrongMemberPin)
    expect(wrongMemberReport.exitCode).toBe(1)
    expect(wrongMemberReport.discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 6. Cross-kind swap (field -> template on after) -> OBJECT_KIND_MISMATCH
    const kindSwap = buildFieldTemplateEvidence()
    ;(kindSwap.after.objects[0] as { kind: string }).kind = 'template'
    const kindSwapReport = reconcileRestoreEvidence(kindSwap)
    expect(kindSwapReport.exitCode).toBe(1)
    expect(kindSwapReport.discrepancies.map((d) => d.code)).toContain('OBJECT_KIND_MISMATCH')

    // 7. Unknown / illegal entity kinds rejected with SCHEMA_INVALID (exitCode 2) and zero untrusted value echo
    for (const illegalKind of ['unknown', 'Field', 'TEMPLATE', 'field_version', 'SYNTHETIC_SECRET_KIND']) {
      const illegal = buildFieldTemplateEvidence()
      ;(illegal.before.objects[0] as { kind: string }).kind = illegalKind
      ;(illegal.after.objects[0] as { kind: string }).kind = illegalKind
      const illegalJson = JSON.stringify(illegal)
      const invalidReport = reconcileEvidenceJson(illegalJson)
      expect(invalidReport.status).toBe('invalid')
      expect(invalidReport.exitCode).toBe(2)
      expect(invalidReport.validationIssues).toEqual([
        expect.objectContaining({ code: 'SCHEMA_INVALID', path: '$.before.objects[0].kind' }),
        expect.objectContaining({ code: 'SCHEMA_INVALID', path: '$.after.objects[0].kind' }),
      ])
      expect(JSON.stringify(invalidReport)).not.toContain('SYNTHETIC_SECRET_KIND')
    }
    const illegalCli = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify({
        ...buildFieldTemplateEvidence(),
        before: {
          ...buildFieldTemplateEvidence().before,
          objects: [
            { ...buildFieldTemplateEvidence().before.objects[0]!, kind: 'SYNTHETIC_SECRET_KIND' },
            ...buildFieldTemplateEvidence().before.objects.slice(1),
          ],
        },
      }),
      encoding: 'utf8',
    })
    expect(illegalCli.status).toBe(2)
    expect(illegalCli.stdout).not.toContain('SYNTHETIC_SECRET_KIND')
    expect(illegalCli.stderr).not.toContain('SYNTHETIC_SECRET_KIND')
  }, 20_000)

  test('REQ-B02-02: reconciles sample, measurement & analysis entities with pinned derived/restore/author links and rejects illegal kinds or redirected parent versions', () => {
    const buildLineageEvidence = () => {
      const makeSide = (offset: number) => {
        const alias = (n: number) => `obj-${n + offset}`
        return {
          counts: { objects: 5, versions: 8, files: 0, links: 11, external: 0 },
          objects: [
            // Parent sample: v1 created, v2 split source, v3 updated/restored later
            {
              ref: 'ref-1',
              alias: alias(1),
              kind: 'sample' as const,
              current: 3,
              versions: [
                { version: 1, sha256: 'a'.repeat(64) },
                { version: 2, sha256: 'b'.repeat(64) },
                { version: 3, sha256: 'c'.repeat(64) },
              ],
            },
            // Child sample: v1 derived strictly from parent@v2 (never redirected to v3)
            {
              ref: 'ref-2',
              alias: alias(2),
              kind: 'sample' as const,
              current: 1,
              versions: [{ version: 1, sha256: 'd'.repeat(64) }],
            },
            // Measurement produced from child sample@v1
            {
              ref: 'ref-3',
              alias: alias(3),
              kind: 'measurement' as const,
              current: 1,
              versions: [{ version: 1, sha256: 'e'.repeat(64) }],
            },
            // Analysis derived from measurement@v1 (two versions)
            {
              ref: 'ref-4',
              alias: alias(4),
              kind: 'analysis' as const,
              current: 2,
              versions: [
                { version: 1, sha256: '1'.repeat(64) },
                { version: 2, sha256: '2'.repeat(64) },
              ],
            },
            {
              ref: 'ref-5',
              alias: alias(5),
              kind: 'actor' as const,
              current: 1,
              versions: [{ version: 1, sha256: '9'.repeat(64) }],
            },
          ],
          files: [],
          links: [
            { from: { alias: alias(1), version: 1 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(1), version: 2 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(1), version: 3 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(1), version: 3 }, to: { alias: alias(1), version: 1 }, relation: 'restore' as const, position: 0 },
            { from: { alias: alias(2), version: 1 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(2), version: 1 }, to: { alias: alias(1), version: 2 }, relation: 'derived' as const, position: 0 },
            { from: { alias: alias(3), version: 1 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(3), version: 1 }, to: { alias: alias(2), version: 1 }, relation: 'derived' as const, position: 0 },
            { from: { alias: alias(4), version: 1 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(4), version: 2 }, to: { alias: alias(5), version: 1 }, relation: 'author' as const, position: 0 },
            { from: { alias: alias(4), version: 2 }, to: { alias: alias(3), version: 1 }, relation: 'derived' as const, position: 0 },
          ],
          external: [] as Array<{ source: { alias: string, version: number }, needsReview: boolean }>,
        }
      }
      return {
        format: 'restore-evidence/1' as const,
        before: makeSide(0),
        after: makeSide(200),
        mapping: [1, 2, 3, 4, 5].map((n) => ({
          ref: `ref-${n}`,
          before: `obj-${n}`,
          after: `obj-${n + 200}`,
        })),
      }
    }

    // 1. Positive sample/measurement/analysis graph passes (including remapped/shuffled after and CLI)
    const valid = buildLineageEvidence()
    expect(reconcileRestoreEvidence(valid)).toMatchObject({
      status: 'reconciled',
      ok: true,
      exitCode: 0,
      discrepancies: [],
    })
    const cliPath = resolve('tests/inspect/restore/cli.ts')
    const validCli = spawnSync(process.execPath, [cliPath, '--json', '--stdin'], {
      input: JSON.stringify(valid),
      encoding: 'utf8',
    })
    expect(validCli.status).toBe(0)

    // 2. Redirecting split child sample@v1 derived parent from v2 -> v3 on after must fail
    const redirectedParent = buildLineageEvidence()
    redirectedParent.after.links[5]!.to = { alias: 'obj-201', version: 3 }
    const redirectedReport = reconcileRestoreEvidence(redirectedParent)
    expect(redirectedReport.exitCode).toBe(1)
    expect(redirectedReport.discrepancies.map((d) => d.code)).toEqual([
      'LINK_MISSING_AFTER',
      'LINK_UNEXPECTED_AFTER',
    ])

    // 3. Digest mismatch on measurement & analysis versions caught accurately
    const measurementTampered = buildLineageEvidence()
    measurementTampered.after.objects[2]!.versions[0]!.sha256 = '0'.repeat(64)
    expect(reconcileRestoreEvidence(measurementTampered).discrepancies).toContainEqual(
      expect.objectContaining({
        code: 'OBJECT_VERSION_DIGEST_MISMATCH',
        path: '$.after.objects[2].versions[0].sha256',
        ref: 'ref-3',
      }),
    )

    const analysisTampered = buildLineageEvidence()
    analysisTampered.after.objects[3]!.versions[1]!.sha256 = '0'.repeat(64)
    expect(reconcileRestoreEvidence(analysisTampered).discrepancies).toContainEqual(
      expect.objectContaining({
        code: 'OBJECT_VERSION_DIGEST_MISMATCH',
        path: '$.after.objects[3].versions[1].sha256',
        ref: 'ref-4',
      }),
    )

    // 4. Restricted source/external slot still rejects sample/measurement/analysis
    const sampleAsExternal = buildLineageEvidence()
    for (const [side, sampleAlias, needsReview] of [
      ['before', 'obj-1', false],
      ['after', 'obj-201', true],
    ] as const) {
      sampleAsExternal[side].external.push({
        source: { alias: sampleAlias, version: 1 },
        needsReview,
      })
      sampleAsExternal[side].counts.external = 1
    }
    expect(reconcileRestoreEvidence(sampleAsExternal).discrepancies.map((d) => d.code)).toContain(
      'EXTERNAL_SOURCE_NOT_SOURCE_KIND',
    )

    // 5. Unknown/illegal lineage-like kinds rejected with exitCode 2 (SCHEMA_INVALID) and zero echo
    for (const illegalKind of ['sample_event', 'Sample', 'result', 'batch', 'SYNTHETIC_SECRET_LINEAGE']) {
      const illegal = buildLineageEvidence()
      ;(illegal.after.objects[2] as { kind: string }).kind = illegalKind
      const report = reconcileEvidenceJson(JSON.stringify(illegal))
      expect(report.status).toBe('invalid')
      expect(report.exitCode).toBe(2)
      expect(report.validationIssues).toEqual([
        expect.objectContaining({ code: 'SCHEMA_INVALID', path: '$.after.objects[2].kind' }),
      ])
      expect(JSON.stringify(report)).not.toContain('SYNTHETIC_SECRET_LINEAGE')
    }
  }, 20_000)

  test('REQ-A13-03: verifyEvidenceContractShape isolates type narrowing, never downgrades failed 12-kind payloads to record, and preserves 7-kind legacy compatibility', () => {
    expect('verifyEvidenceContractShape' in restoreInspect).toBe(false)

    const digest = 'a'.repeat(64)
    const makeExtendedEvidence = (
      kind: 'field' | 'template' | 'sample' | 'measurement' | 'analysis',
      current = 1,
    ) => {
      const versions = Array.from({ length: current }, (_, idx) => ({
        version: idx + 1,
        sha256: digest,
      }))
      const makeSide = (offset: number) => ({
        counts: { objects: 1, versions: current, files: 0, links: 0, external: 0 },
        objects: [
          {
            ref: 'ref-1',
            alias: `obj-${1 + offset}`,
            kind,
            current,
            versions,
          },
        ],
        files: [],
        links: [],
        external: [],
      })
      return {
        format: 'restore-evidence/1' as const,
        before: makeSide(0),
        after: makeSide(10),
        mapping: [{ ref: 'ref-1', before: 'obj-1', after: 'obj-11' }],
      }
    }

    const legacySevenKinds = new Set([
      'record',
      'run',
      'source',
      'workflow',
      'folder',
      'revision',
      'actor',
    ])
    const allTwelveKinds = new Set([
      ...legacySevenKinds,
      'field',
      'template',
      'sample',
      'measurement',
      'analysis',
    ])

    // 1. Simulated 12-kind contract that accepts all 12 kinds EXCEPT rejects a specific 'field' payload (current === 2):
    // MUST NOT downgrade 'field' to 'record' and retry!
    const seenKindsOnTwelveKindFailure: string[] = []
    const twelveKindStrictRejectingV2Field = (raw: unknown): boolean => {
      if (!raw || typeof raw !== 'object') return false
      const ev = raw as {
        before?: { objects?: Array<{ kind?: string, current?: number }> }
        after?: { objects?: Array<{ kind?: string, current?: number }> }
      }
      const objs = [...(ev.before?.objects ?? []), ...(ev.after?.objects ?? [])]
      if (objs.some((o) => typeof o.kind !== 'string' || !allTwelveKinds.has(o.kind))) {
        return false
      }
      if (objs.some((o) => o.current === 2)) {
        for (const o of objs) {
          if (typeof o.kind === 'string') seenKindsOnTwelveKindFailure.push(o.kind)
        }
        return !objs.some((o) => o.kind === 'field' && o.current === 2)
      }
      return true
    }

    const v2Field = makeExtendedEvidence('field', 2)
    expect(verifyEvidenceContractShape(v2Field, twelveKindStrictRejectingV2Field)).toBe(false)
    expect(seenKindsOnTwelveKindFailure).toEqual(['field', 'field'])

    // Same 12-kind contract accepts valid v1 field & v2 sample directly
    expect(verifyEvidenceContractShape(makeExtendedEvidence('field', 1), twelveKindStrictRejectingV2Field)).toBe(true)
    expect(verifyEvidenceContractShape(makeExtendedEvidence('sample', 2), twelveKindStrictRejectingV2Field)).toBe(true)

    // 2. Simulated partial 9-kind contract (7 legacy + field/template):
    // Failing v2 'field' MUST NOT downgrade to 'record', while valid 'sample' still passes via projection.
    const partialNineKinds = new Set([...legacySevenKinds, 'field', 'template'])
    const partialNineKindCheck = (raw: unknown): boolean => {
      if (!raw || typeof raw !== 'object') return false
      const ev = raw as {
        before?: { objects?: Array<{ kind?: string, current?: number }> }
        after?: { objects?: Array<{ kind?: string, current?: number }> }
      }
      const objs = [...(ev.before?.objects ?? []), ...(ev.after?.objects ?? [])]
      if (objs.some((o) => typeof o.kind !== 'string' || !partialNineKinds.has(o.kind))) {
        return false
      }
      if (objs.some((o) => o.kind === 'field' && o.current === 2)) {
        return false
      }
      return true
    }
    expect(verifyEvidenceContractShape(v2Field, partialNineKindCheck)).toBe(false)
    expect(verifyEvidenceContractShape(makeExtendedEvidence('sample', 2), partialNineKindCheck)).toBe(true)

    // 3. Simulated legacy 7-kind contract: valid extended kinds pass structural verification, while structural failures still fail
    const legacySevenKindCheck = (raw: unknown): boolean => {
      if (!raw || typeof raw !== 'object') return false
      const ev = raw as {
        format?: unknown
        before?: { objects?: Array<{ kind?: string, ref?: string }> }
        after?: { objects?: Array<{ kind?: string, ref?: string }> }
      }
      if (ev.format !== 'restore-evidence/1') return false
      const objs = [...(ev.before?.objects ?? []), ...(ev.after?.objects ?? [])]
      if (objs.some((o) => typeof o.kind !== 'string' || !legacySevenKinds.has(o.kind))) {
        return false
      }
      return objs.every((o) => typeof o.ref === 'string' && /^ref-[1-9]\d*$/.test(o.ref))
    }
    for (const kind of ['field', 'template', 'sample', 'measurement', 'analysis'] as const) {
      expect(verifyEvidenceContractShape(makeExtendedEvidence(kind, 2), legacySevenKindCheck)).toBe(true)
    }
    const structurallyBrokenField = makeExtendedEvidence('field', 1)
    structurallyBrokenField.after.objects[0]!.ref = 'bad-ref'
    expect(verifyEvidenceContractShape(structurallyBrokenField, legacySevenKindCheck)).toBe(false)

    // 4. Reject-all broken contract checker never bypasses via fallback
    expect(verifyEvidenceContractShape(makeExtendedEvidence('field', 1), () => false)).toBe(false)

    // 5. Active workspace contract still rejects unknown kinds with zero echo via public parser
    const unknownEvidence = makeExtendedEvidence('field', 1)
    ;(unknownEvidence.before.objects[0] as { kind: string }).kind = 'SYNTHETIC_UNKNOWN_12KIND'
    const invalidRep = reconcileRestoreEvidence(unknownEvidence)
    expect(invalidRep.exitCode).toBe(2)
    expect(JSON.stringify(invalidRep)).not.toContain('SYNTHETIC_UNKNOWN_12KIND')
  })
})
