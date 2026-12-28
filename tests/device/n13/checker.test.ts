import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { exampleSnapshot, type DeviceSnapshot } from '../../../contracts/device-snapshot.ts'
import {
  compareUpgradeSnapshots,
  formatDiffReport,
  MAX_SNAPSHOT_FILE_BYTES,
  parseSnapshotJson,
  runCli,
} from './index.ts'
import { parseExactSafeIntegerLexeme } from './checker.ts'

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

function makeRichSnapshot(versionCode: number): DeviceSnapshot {
  const page1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03])
  const page2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x04, 0x05, 0x06, 0x07])
  const page3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x08, 0x09, 0x0a, 0x0b, 0x0c])
  return {
    format: 'device-snapshot/1',
    packageName: 'org.angenesis.eln.debug',
    versionCode,
    certificateSha256: 'a'.repeat(64),
    partitionAlias: 'test-a',
    drafts: [
      {
        id: 'draft-1',
        revision: 3,
        textSha256: sha256('苹果酸电解 B 组纸本第 34 页'),
        slots: [
          { localFileId: 'slot-1', bytes: page1.byteLength, sha256: sha256(page1) },
          { localFileId: 'slot-2', bytes: page2.byteLength, sha256: sha256(page2) },
          { localFileId: 'slot-3', bytes: page3.byteLength, sha256: sha256(page3) },
        ],
        pendingKeys: ['op-create-1', 'op-put-slot-1', 'op-put-slot-2'],
      },
      {
        id: 'draft-2',
        revision: 1,
        textSha256: sha256('仅文字离线草稿'),
        slots: [],
        pendingKeys: ['op-create-2'],
      },
    ],
  }
}

describe('N13 offline upgrade snapshot diff checker', () => {
  test('passes a clean offline upgrade with incremented versionCode, reordered draft/key sets, prototype-named ids, and frozen inputs', () => {
    const before = deepFreeze({
      ...makeRichSnapshot(1),
      drafts: [
        { ...makeRichSnapshot(1).drafts[0]!, id: '__proto__' },
        { ...makeRichSnapshot(1).drafts[1]!, id: 'constructor' },
      ],
    })
    const afterBase = makeRichSnapshot(2)
    const after = deepFreeze<DeviceSnapshot>({
      ...afterBase,
      drafts: [
        { ...afterBase.drafts[1]!, id: 'constructor' },
        {
          ...afterBase.drafts[0]!,
          id: '__proto__',
          pendingKeys: ['op-put-slot-2', 'op-create-1', 'op-put-slot-1'],
        },
      ],
    })

    const report = compareUpgradeSnapshots(before, after)
    expect(report.ok).toBe(true)
    expect(report.exitCode).toBe(0)
    expect(report.diffs).toEqual([])
    expect(formatDiffReport(report)).toContain('通过（无差异）')
  })

  test('detects single-byte tampering in draft text, slot attachment bytes, and slot byte count', () => {
    const before = makeRichSnapshot(1)
    const tamperedText = makeRichSnapshot(2)
    tamperedText.drafts[0]!.textSha256 = sha256('苹果酸电解 B 组纸本第 35 页')

    const textReport = compareUpgradeSnapshots(before, tamperedText)
    expect(textReport.ok).toBe(false)
    expect(textReport.exitCode).toBe(1)
    expect(textReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['DRAFT_TEXT_MISMATCH', '$.drafts[draft-1].textSha256'],
    ])

    // Flip 1 bit in page2 while keeping identical byte length
    const flippedPage2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x04, 0x05, 0x06, 0x08])
    const tamperedSlot = makeRichSnapshot(2)
    tamperedSlot.drafts[0]!.slots[1] = {
      localFileId: 'slot-2',
      bytes: flippedPage2.byteLength,
      sha256: sha256(flippedPage2),
    }

    const slotReport = compareUpgradeSnapshots(before, tamperedSlot)
    expect(slotReport.exitCode).toBe(1)
    expect(slotReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['SLOT_DIGEST_MISMATCH', '$.drafts[draft-1].slots[1].sha256'],
    ])

    // Slot bytes length mismatch
    const changedBytes = makeRichSnapshot(2)
    changedBytes.drafts[0]!.slots[0]!.bytes += 1
    expect(compareUpgradeSnapshots(before, changedBytes).diffs.map((d) => d.code)).toEqual([
      'SLOT_BYTES_MISMATCH',
    ])
  })

  test('detects missing slot (漏槽), unexpected slot, pure reorder (顺序改变), and partial overlap + reorder', () => {
    const before = makeRichSnapshot(1)

    // Missing slot
    const missingSlot = makeRichSnapshot(2)
    missingSlot.drafts[0]!.slots = [missingSlot.drafts[0]!.slots[0]!, missingSlot.drafts[0]!.slots[2]!]
    const missingReport = compareUpgradeSnapshots(before, missingSlot)
    expect(missingReport.exitCode).toBe(1)
    expect(missingReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['SLOT_MISSING', '$.drafts[draft-1].slots[1]'],
    ])

    // Unexpected extra slot
    const extraSlot = makeRichSnapshot(2)
    extraSlot.drafts[0]!.slots.push({
      localFileId: 'slot-9',
      bytes: 4,
      sha256: sha256('abcd'),
    })
    const extraReport = compareUpgradeSnapshots(before, extraSlot)
    expect(extraReport.exitCode).toBe(1)
    expect(extraReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['SLOT_UNEXPECTED', '$.drafts[draft-1].slots[3]'],
    ])

    // Swapped order of identical slots
    const reordered = makeRichSnapshot(2)
    reordered.drafts[0]!.slots = [
      reordered.drafts[0]!.slots[1]!,
      reordered.drafts[0]!.slots[0]!,
      reordered.drafts[0]!.slots[2]!,
    ]
    const orderReport = compareUpgradeSnapshots(before, reordered)
    expect(orderReport.exitCode).toBe(1)
    expect(orderReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['SLOT_ORDER_CHANGED', '$.drafts[draft-1].slots'],
    ])

    // Partial overlap + reorder: [slot-1, slot-2, slot-3] -> [slot-3, slot-1, slot-4]
    const mixed = makeRichSnapshot(2)
    mixed.drafts[0]!.slots = [
      mixed.drafts[0]!.slots[2]!,
      mixed.drafts[0]!.slots[0]!,
      { localFileId: 'slot-4', bytes: 2, sha256: sha256('xy') },
    ]
    const mixedReport = compareUpgradeSnapshots(before, mixed)
    expect(mixedReport.exitCode).toBe(1)
    expect(mixedReport.diffs.map((d) => d.code)).toEqual([
      'SLOT_MISSING',
      'SLOT_UNEXPECTED',
      'SLOT_ORDER_CHANGED',
    ])
  })

  test('detects draft missing, draft unexpected, draft revision mismatch, wrong cert, version not incremented, and partition mismatch', () => {
    const before = makeRichSnapshot(2)

    // Draft missing & unexpected & revision mismatch
    const mutatedDrafts = makeRichSnapshot(3)
    mutatedDrafts.drafts = [
      { ...mutatedDrafts.drafts[0]!, revision: 4 },
      {
        id: 'draft-new',
        revision: 1,
        textSha256: sha256('unexpected'),
        slots: [],
        pendingKeys: [],
      },
    ]
    const draftReport = compareUpgradeSnapshots(before, mutatedDrafts)
    expect(draftReport.diffs.map((d) => d.code)).toEqual([
      'DRAFT_REVISION_MISMATCH',
      'DRAFT_MISSING',
      'DRAFT_UNEXPECTED',
    ])

    // Wrong certificate (错签)
    const wrongCert: DeviceSnapshot = { ...makeRichSnapshot(3), certificateSha256: 'b'.repeat(64) }
    expect(compareUpgradeSnapshots(before, wrongCert).diffs.map((d) => d.code)).toEqual([
      'CERTIFICATE_MISMATCH',
    ])

    // Same version & downgrade
    expect(compareUpgradeSnapshots(before, makeRichSnapshot(2)).diffs.map((d) => d.code)).toEqual([
      'VERSION_NOT_INCREMENTED',
    ])
    expect(compareUpgradeSnapshots(before, makeRichSnapshot(1)).diffs.map((d) => d.code)).toEqual([
      'VERSION_NOT_INCREMENTED',
    ])

    // Partition mismatch shows before -> after in formatted report
    const wrongPartition: DeviceSnapshot = { ...makeRichSnapshot(3), partitionAlias: 'test-b' }
    const partReport = compareUpgradeSnapshots(before, wrongPartition)
    expect(partReport.diffs.map((d) => d.code)).toEqual(['PARTITION_MISMATCH'])
    expect(formatDiffReport(partReport)).toContain('test-a -> test-b')
  })

  test('detects offline unsynced-turned-synced (未传转已传) and unexpected pending keys', () => {
    const before = makeRichSnapshot(1)
    const droppedPending = makeRichSnapshot(2)
    droppedPending.drafts[0]!.pendingKeys = ['op-create-1', 'op-put-slot-1']

    const droppedReport = compareUpgradeSnapshots(before, droppedPending)
    expect(droppedReport.exitCode).toBe(1)
    expect(droppedReport.diffs.map((d) => [d.code, d.path])).toEqual([
      ['PENDING_KEY_DROPPED_OFFLINE', '$.drafts[draft-1].pendingKeys'],
    ])

    const addedPending = makeRichSnapshot(2)
    addedPending.drafts[1]!.pendingKeys = ['op-create-2', 'op-extra-9']
    expect(compareUpgradeSnapshots(before, addedPending).diffs.map((d) => d.code)).toEqual([
      'PENDING_KEY_UNEXPECTED',
    ])
  })

  test('rejects unknown format, extra/missing fields, duplicate IDs (incl. cross-draft & Ajv __proto__ pendingKeys bug), unsafe integers, and duplicate JSON keys', () => {
    const validAfter = { ...exampleSnapshot, versionCode: 2 }

    // Unknown format
    const unknownFmt = compareUpgradeSnapshots(
      { ...exampleSnapshot, format: 'device-snapshot/2' },
      validAfter,
    )
    expect(unknownFmt.status).toBe('invalid')
    expect(unknownFmt.exitCode).toBe(2)
    expect(unknownFmt.validationIssues.some((i) => i.code === 'UNKNOWN_FORMAT')).toBe(true)

    // Non-object root
    expect(compareUpgradeSnapshots([], validAfter).exitCode).toBe(2)
    expect(compareUpgradeSnapshots(null, validAfter).exitCode).toBe(2)

    // Extra field & missing field
    expect(compareUpgradeSnapshots(exampleSnapshot, { ...validAfter, token: 'secret' }).exitCode).toBe(2)
    const { certificateSha256: _removed, ...missingCert } = validAfter
    expect(compareUpgradeSnapshots(exampleSnapshot, missingCert).exitCode).toBe(2)

    // Duplicate draft ID
    const dupDraft: DeviceSnapshot = {
      ...validAfter,
      drafts: [validAfter.drafts[0]!, { ...validAfter.drafts[0]!, slots: [], pendingKeys: [] }],
    }
    const dupDraftReport = compareUpgradeSnapshots(exampleSnapshot, dupDraft)
    expect(dupDraftReport.exitCode).toBe(2)
    expect(dupDraftReport.validationIssues.some((i) => i.code === 'DUPLICATE_DRAFT_ID')).toBe(true)

    // Duplicate slot ID within same draft AND across drafts
    const dupSlotSame: DeviceSnapshot = {
      ...validAfter,
      drafts: [
        {
          ...validAfter.drafts[0]!,
          slots: [validAfter.drafts[0]!.slots[0]!, validAfter.drafts[0]!.slots[0]!],
        },
      ],
    }
    expect(
      compareUpgradeSnapshots(exampleSnapshot, dupSlotSame).validationIssues.some(
        (i) => i.code === 'DUPLICATE_SLOT_ID',
      ),
    ).toBe(true)

    const dupSlotCross: DeviceSnapshot = {
      ...validAfter,
      drafts: [
        validAfter.drafts[0]!,
        { ...validAfter.drafts[0]!, id: 'draft-2', pendingKeys: ['op-2'] },
      ],
    }
    expect(
      compareUpgradeSnapshots(exampleSnapshot, dupSlotCross).validationIssues.some(
        (i) => i.code === 'DUPLICATE_SLOT_ID',
      ),
    ).toBe(true)

    // P0-3: Duplicate "__proto__" in pendingKeys (bypasses Ajv uniqueItems unless checked explicitly!)
    const protoDupBefore: DeviceSnapshot = {
      ...exampleSnapshot,
      drafts: [{ ...exampleSnapshot.drafts[0]!, pendingKeys: ['__proto__', '__proto__'] }],
    }
    const protoDupReport = compareUpgradeSnapshots(protoDupBefore, validAfter)
    expect(protoDupReport.exitCode).toBe(2)
    expect(protoDupReport.validationIssues.some((i) => i.code === 'DUPLICATE_PENDING_KEY')).toBe(true)

    // Cross-draft duplicate pendingKey
    const crossKey: DeviceSnapshot = {
      ...validAfter,
      drafts: [
        validAfter.drafts[0]!,
        { ...validAfter.drafts[0]!, id: 'draft-2', slots: [], pendingKeys: ['op-1'] },
      ],
    }
    expect(
      compareUpgradeSnapshots(exampleSnapshot, crossKey).validationIssues.some(
        (i) => i.code === 'DUPLICATE_PENDING_KEY',
      ),
    ).toBe(true)

    // P0-4: Unsafe integer (> Number.MAX_SAFE_INTEGER) rejected in bytes / revision / versionCode
    const unsafeBytes: DeviceSnapshot = {
      ...validAfter,
      drafts: [
        {
          ...validAfter.drafts[0]!,
          slots: [{ ...validAfter.drafts[0]!.slots[0]!, bytes: Number.MAX_SAFE_INTEGER + 1 }],
        },
      ],
    }
    const unsafeReport = compareUpgradeSnapshots(exampleSnapshot, unsafeBytes)
    expect(unsafeReport.exitCode).toBe(2)
    expect(unsafeReport.validationIssues.some((i) => i.code === 'UNSAFE_INTEGER')).toBe(true)

    // P0-2: Duplicate JSON keys (plain & unicode-escaped), BOM, NUL, and malformed JSON rejected
    const dupKeyRaw = '{"format":"device-snapshot/1","versionCode":1,"versionCode":2}'
    const dupKeyParsed = parseSnapshotJson(dupKeyRaw, 'before')
    expect(dupKeyParsed.ok).toBe(false)
    if (!dupKeyParsed.ok) {
      expect(dupKeyParsed.issues[0]?.code).toBe('DUPLICATE_JSON_KEY')
    }

    const escapedDupRaw = '{"format":"device-snapshot/1","\\u0066ormat":"device-snapshot/2"}'
    const escapedDupParsed = parseSnapshotJson(escapedDupRaw, 'after')
    expect(escapedDupParsed.ok).toBe(false)
    if (!escapedDupParsed.ok) {
      expect(escapedDupParsed.issues[0]?.code).toBe('DUPLICATE_JSON_KEY')
    }

    expect(parseSnapshotJson('\uFEFF{}', 'before').ok).toBe(false)
    expect(parseSnapshotJson('{"a":"\u0000"}', 'before').ok).toBe(false)
    expect(parseSnapshotJson('{broken', 'before').ok).toBe(false)
  })

  test('CLI handles Windows casing, --json on all exit codes, -- separator, invalid UTF-8, missing/dir/oversized files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eln-n13-'))
    tempDirs.push(dir)

    const beforeFile = join(dir, '-before.json')
    const okAfterFile = join(dir, 'after-ok.json')
    const badAfterFile = join(dir, 'after-bad.json')
    const unknownFmtFile = join(dir, 'after-v2.json')
    const badUtf8File = join(dir, 'bad-utf8.json')
    const oversizedFile = join(dir, 'too-big.json')
    const subDir = join(dir, 'folder')
    mkdirSync(subDir)

    const before = makeRichSnapshot(1)
    const okAfter = makeRichSnapshot(2)
    const badAfter = makeRichSnapshot(2)
    badAfter.drafts[0]!.pendingKeys = []

    writeFileSync(beforeFile, JSON.stringify(before, null, 2), 'utf8')
    writeFileSync(okAfterFile, JSON.stringify(okAfter, null, 2), 'utf8')
    writeFileSync(badAfterFile, JSON.stringify(badAfter, null, 2), 'utf8')
    writeFileSync(
      unknownFmtFile,
      JSON.stringify({ ...okAfter, format: 'device-snapshot/99' }),
      'utf8',
    )
    writeFileSync(badUtf8File, Buffer.from([0x7b, 0xff, 0x7d]))
    writeFileSync(oversizedFile, Buffer.alloc(MAX_SNAPSHOT_FILE_BYTES + 1, 0x20))

    // Test Windows drive-letter casing difference explicitly in subprocess
    const cliPath = resolve('tests/device/n13/cli.ts')
    const swappedCaseCliPath =
      process.platform === 'win32' && /^[A-Z]:/.test(cliPath)
        ? `${cliPath[0]!.toLowerCase()}${cliPath.slice(1)}`
        : cliPath

    // Leading-dash filename via `--` + `--json` -> exit 0, stdout JSON
    const passProc = spawnSync(
      process.execPath,
      [swappedCaseCliPath, '--json', '--', beforeFile, okAfterFile],
      { encoding: 'utf8' },
    )
    expect(passProc.status).toBe(0)
    expect(JSON.parse(passProc.stdout)).toMatchObject({ status: 'pass', ok: true, exitCode: 0 })

    // Diff with `--json` -> exit 1 AND structured JSON on stdout (not empty!)
    const diffJsonProc = spawnSync(
      process.execPath,
      [swappedCaseCliPath, '--json', '--', beforeFile, badAfterFile],
      { encoding: 'utf8' },
    )
    expect(diffJsonProc.status).toBe(1)
    expect(JSON.parse(diffJsonProc.stdout)).toMatchObject({ status: 'diff', ok: false, exitCode: 1 })

    // Text mode diff -> exit 1 on stderr with pinpointed path
    const diffTextProc = spawnSync(
      process.execPath,
      [swappedCaseCliPath, '--', beforeFile, badAfterFile],
      { encoding: 'utf8' },
    )
    expect(diffTextProc.status).toBe(1)
    expect(diffTextProc.stderr).toContain('PENDING_KEY_DROPPED_OFFLINE')
    expect(diffTextProc.stderr).toContain('$.drafts[draft-1].pendingKeys')

    // Invalid format with `--json` -> exit 2 AND JSON on stdout
    const invalidProc = spawnSync(
      process.execPath,
      [swappedCaseCliPath, '--json', '--', beforeFile, unknownFmtFile],
      { encoding: 'utf8' },
    )
    expect(invalidProc.status).toBe(2)
    expect(JSON.parse(invalidProc.stdout)).toMatchObject({ status: 'invalid', exitCode: 2 })

    // Invalid UTF-8, directory, missing file, oversized file -> exit 2 structured errors
    expect(runCli(['--json', '--', beforeFile, badUtf8File]).exitCode).toBe(2)
    expect(JSON.parse(runCli(['--json', '--', beforeFile, badUtf8File]).stdout).validationIssues[0].code).toBe(
      'INVALID_UTF8',
    )
    expect(JSON.parse(runCli(['--json', '--', beforeFile, subDir]).stdout).validationIssues[0].code).toBe(
      'FILE_READ_ERROR',
    )
    expect(
      JSON.parse(runCli(['--json', '--', beforeFile, join(dir, 'missing.json')]).stdout).validationIssues[0].code,
    ).toBe('FILE_READ_ERROR')
    expect(
      JSON.parse(runCli(['--json', '--', beforeFile, oversizedFile]).stdout).validationIssues[0].code,
    ).toBe('FILE_TOO_LARGE')

    // Bad CLI args return exitCode 2
    expect(runCli([]).exitCode).toBe(2)
    expect(runCli(['--unknown', beforeFile, okAfterFile]).exitCode).toBe(2)
  })

  test('REQ-N13-01: validates exact safe integer lexemes before float rounding/underflow and preserves valid inputs', () => {
    // Valid exact safe integer lexemes
    expect(parseExactSafeIntegerLexeme('0')).toEqual({ ok: true, value: 0 })
    expect(parseExactSafeIntegerLexeme('-0')).toEqual({ ok: true, value: 0 })
    expect(parseExactSafeIntegerLexeme('3')).toEqual({ ok: true, value: 3 })
    expect(parseExactSafeIntegerLexeme('3.0')).toEqual({ ok: true, value: 3 })
    expect(parseExactSafeIntegerLexeme('1e2')).toEqual({ ok: true, value: 100 })
    expect(parseExactSafeIntegerLexeme('1.5e2')).toEqual({ ok: true, value: 150 })
    expect(parseExactSafeIntegerLexeme('1000e-2')).toEqual({ ok: true, value: 10 })
    expect(parseExactSafeIntegerLexeme('9007199254740991')).toEqual({
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    })
    expect(parseExactSafeIntegerLexeme('-1')).toEqual({ ok: true, value: -1 })

    // Invalid fractional tail, exponential underflow, precision loss, overflow
    const rejectedLexemes = [
      '3.0000000000000001',
      '3.5',
      '1e-400',
      '-1e-400',
      '1e-99999999999999999999',
      '0.0000000000000000000000000000000001',
      '9007199254740991.4',
      '9007199254740992',
      '9007199254740993',
      '9.007199254740993e15',
      '-9007199254740992',
      '1e309',
      '1e99999999999999999999',
    ]
    for (const raw of rejectedLexemes) {
      const res = parseExactSafeIntegerLexeme(raw)
      expect(res.ok, `expected ${raw} to be rejected`).toBe(false)
      if (!res.ok) {
        expect(res.reason).not.toContain(raw)
      }
    }

    const dir = mkdtempSync(join(tmpdir(), 'eln-n13-req01-num-'))
    tempDirs.push(dir)
    const cliPath = resolve('tests/device/n13/cli.ts')

    const beforeFile = join(dir, 'before.json')
    const validAfterFile = join(dir, 'after-valid.json')
    const diffBytesFile = join(dir, 'after-bytes-4.json')
    const fracTailFile = join(dir, 'after-frac-tail.json')
    const underflowFile = join(dir, 'after-underflow.json')
    const unsafeVersionFile = join(dir, 'after-unsafe-version.json')
    const negBytesFile = join(dir, 'after-neg-bytes.json')

    const validAfter = { ...exampleSnapshot, versionCode: 2 }
    const validAfterJson = JSON.stringify(validAfter)
    writeFileSync(beforeFile, JSON.stringify(exampleSnapshot), 'utf8')
    writeFileSync(validAfterFile, validAfterJson, 'utf8')
    writeFileSync(diffBytesFile, validAfterJson.replace('"bytes":3', '"bytes":4'), 'utf8')
    writeFileSync(
      fracTailFile,
      validAfterJson.replace('"bytes":3', '"bytes":3.0000000000000001'),
      'utf8',
    )
    writeFileSync(underflowFile, validAfterJson.replace('"bytes":3', '"bytes":1e-400'), 'utf8')
    writeFileSync(
      unsafeVersionFile,
      validAfterJson.replace('"versionCode":2', '"versionCode":9007199254740993'),
      'utf8',
    )
    writeFileSync(negBytesFile, validAfterJson.replace('"bytes":3', '"bytes":-1'), 'utf8')

    // Valid exampleSnapshot upgrade still exits 0; bytes: 4 still exits 1
    const passProc = spawnSync(process.execPath, [cliPath, '--json', beforeFile, validAfterFile], {
      encoding: 'utf8',
    })
    expect(passProc.status).toBe(0)
    expect(JSON.parse(passProc.stdout)).toMatchObject({ status: 'pass', ok: true, exitCode: 0 })

    const diffProc = spawnSync(process.execPath, [cliPath, '--json', beforeFile, diffBytesFile], {
      encoding: 'utf8',
    })
    expect(diffProc.status).toBe(1)
    expect(JSON.parse(diffProc.stdout)).toMatchObject({ status: 'diff', ok: false, exitCode: 1 })

    // Codex repro: bytes=3.0000000000000001 MUST exit 2 (never 0) and not echo raw lexeme
    const fracProc = spawnSync(process.execPath, [cliPath, '--json', beforeFile, fracTailFile], {
      encoding: 'utf8',
    })
    expect(fracProc.status).toBe(2)
    expect(`${fracProc.stdout}${fracProc.stderr}`).not.toContain('3.0000000000000001')
    expect(JSON.parse(fracProc.stdout)).toMatchObject({
      status: 'invalid',
      ok: false,
      exitCode: 2,
      validationIssues: [
        {
          side: 'after',
          code: 'UNSAFE_INTEGER',
          path: '$.drafts[0].slots[0].bytes',
        },
      ],
    })

    // Exponential underflow: bytes=1e-400 MUST exit 2
    const underflowProc = spawnSync(
      process.execPath,
      [cliPath, '--json', beforeFile, underflowFile],
      { encoding: 'utf8' },
    )
    expect(underflowProc.status).toBe(2)
    expect(`${underflowProc.stdout}${underflowProc.stderr}`).not.toContain('1e-400')
    expect(JSON.parse(underflowProc.stdout).validationIssues[0]).toMatchObject({
      side: 'after',
      code: 'UNSAFE_INTEGER',
      path: '$.drafts[0].slots[0].bytes',
    })

    // Precision loss > MAX_SAFE_INTEGER: versionCode=9007199254740993 MUST exit 2
    const unsafeVerProc = spawnSync(
      process.execPath,
      [cliPath, '--json', beforeFile, unsafeVersionFile],
      { encoding: 'utf8' },
    )
    expect(unsafeVerProc.status).toBe(2)
    expect(`${unsafeVerProc.stdout}${unsafeVerProc.stderr}`).not.toContain('9007199254740993')
    expect(JSON.parse(unsafeVerProc.stdout).validationIssues[0]).toMatchObject({
      side: 'after',
      code: 'UNSAFE_INTEGER',
      path: '$.versionCode',
    })

    // Negative integer bytes=-1 rejected cleanly by schema (exit 2)
    const negProc = spawnSync(process.execPath, [cliPath, '--json', beforeFile, negBytesFile], {
      encoding: 'utf8',
    })
    expect(negProc.status).toBe(2)
    expect(JSON.parse(negProc.stdout).validationIssues[0]).toMatchObject({
      side: 'after',
      code: 'SCHEMA_INVALID',
      path: '$.drafts[0].slots[0].bytes',
    })
  }, 15_000)

  test('REQ-N13-01: never reflects unvalidated values, unknown keys, unknown CLI args, or host file paths on exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eln-n13-req01-noecho-'))
    tempDirs.push(dir)
    const cliPath = resolve('tests/device/n13/cli.ts')

    const beforeFile = join(dir, 'before.json')
    const badFormatFile = join(dir, 'bad-format.json')
    const extraKeyFile = join(dir, 'extra-key.json')
    const extraBadNumFile = join(dir, 'extra-bad-num.json')
    const dupUnknownKeyFile = join(dir, 'dup-unknown-key.json')
    const badEscapeFile = join(dir, 'bad-escape.json')
    const dupIdsFile = join(dir, 'dup-ids.json')
    const missingFile = join(dir, 'SYNTHETIC_SECRET_DIR', 'missing.json')

    const validAfter = { ...exampleSnapshot, versionCode: 2 }
    writeFileSync(beforeFile, JSON.stringify(exampleSnapshot), 'utf8')
    writeFileSync(
      badFormatFile,
      JSON.stringify({ ...validAfter, format: 'SYNTHETIC_SECRET' }),
      'utf8',
    )
    writeFileSync(
      extraKeyFile,
      JSON.stringify({ ...validAfter, SYNTHETIC_SECRET_KEY: 'SYNTHETIC_SECRET_VAL' }),
      'utf8',
    )
    writeFileSync(
      extraBadNumFile,
      '{"SYNTHETIC_SECRET_KEY":3.0000000000000001}',
      'utf8',
    )
    writeFileSync(
      dupUnknownKeyFile,
      '{"SYNTHETIC_SECRET_KEY":1,"SYNTHETIC_SECRET_KEY":2}',
      'utf8',
    )
    writeFileSync(
      badEscapeFile,
      '{"format":"SYNTHETIC_SECRET_ESC\\q"}',
      'utf8',
    )
    writeFileSync(
      dupIdsFile,
      JSON.stringify({
        ...validAfter,
        drafts: [
          {
            ...validAfter.drafts[0]!,
            id: 'SYNTHETIC_SECRET_DRAFT',
            slots: [
              { ...validAfter.drafts[0]!.slots[0]!, localFileId: 'SYNTHETIC_SECRET_SLOT' },
              { ...validAfter.drafts[0]!.slots[0]!, localFileId: 'SYNTHETIC_SECRET_SLOT' },
            ],
            pendingKeys: ['SYNTHETIC_SECRET_PENDING'],
          },
          {
            ...validAfter.drafts[0]!,
            id: 'SYNTHETIC_SECRET_DRAFT',
            slots: [],
            pendingKeys: ['SYNTHETIC_SECRET_PENDING'],
          },
        ],
      }),
      'utf8',
    )

    // Exhaustive in-process CLI checks across JSON & text modes
    for (const file of [
      badFormatFile,
      extraKeyFile,
      extraBadNumFile,
      dupUnknownKeyFile,
      badEscapeFile,
      dupIdsFile,
    ]) {
      for (const args of [
        ['--json', beforeFile, file],
        [beforeFile, file],
      ]) {
        const res = runCli(args)
        expect(res.exitCode).toBe(2)
        expect(`${res.stdout}${res.stderr}`).not.toContain('SYNTHETIC_SECRET')
      }
    }

    for (const args of [
      ['--SYNTHETIC_SECRET_ARG', beforeFile, beforeFile],
      ['--json', '--SYNTHETIC_SECRET_ARG', beforeFile, beforeFile],
    ]) {
      const res = runCli(args)
      expect(res.exitCode).toBe(2)
      expect(`${res.stdout}${res.stderr}`).not.toContain('SYNTHETIC_SECRET_ARG')
    }

    for (const args of [
      ['--json', beforeFile, missingFile],
      [beforeFile, missingFile],
    ]) {
      const res = runCli(args)
      expect(res.exitCode).toBe(2)
      const combined = `${res.stdout}${res.stderr}`
      expect(combined).not.toContain('SYNTHETIC_SECRET_DIR')
      expect(combined).not.toContain('missing.json')
    }

    // Node 24 CLI subprocess regressions for Codex repros
    for (const args of [
      ['--json', beforeFile, badFormatFile],
      [beforeFile, badFormatFile],
      ['--json', beforeFile, extraKeyFile],
    ]) {
      const proc = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
      expect(proc.status).toBe(2)
      expect(`${proc.stdout}${proc.stderr}`).not.toContain('SYNTHETIC_SECRET')
    }

    const argProc = spawnSync(
      process.execPath,
      [cliPath, '--SYNTHETIC_SECRET_ARG', beforeFile, beforeFile],
      { encoding: 'utf8' },
    )
    expect(argProc.status).toBe(2)
    expect(`${argProc.stdout}${argProc.stderr}`).not.toContain('SYNTHETIC_SECRET_ARG')

    const missingProc = spawnSync(
      process.execPath,
      [cliPath, '--json', beforeFile, missingFile],
      { encoding: 'utf8' },
    )
    expect(missingProc.status).toBe(2)
    const missingCombined = `${missingProc.stdout}${missingProc.stderr}`
    expect(missingCombined).not.toContain('SYNTHETIC_SECRET_DIR')
    expect(missingCombined).not.toContain('missing.json')
  }, 15_000)
})
