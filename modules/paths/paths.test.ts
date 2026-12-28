import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PATH_PREVIEW_LIMITS,
  MAX_PATH_LOCATOR_CODE_POINTS,
  applyAmbiguityResolution,
  canonicalDirectoryPathKey,
  countPathCodePoints,
  isValidCaptureTimestamp,
  normalizePathLocator,
  parsePastedPathLines,
  previewDirectoryFiles,
  type PathMatchCandidate,
  type RawPathFileInput,
} from './index.ts'

// Exact pure mirror of integration contracts/directory.ts (keeps standalone codex/antigravity tests self-contained).
const CONTRACT_RESERVED_RE =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/iu

function validCaptureTime(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(value)) {
    return false
  }
  const civil = value.slice(0, 19)
  return Number.isFinite(Date.parse(value)) && new Date(civil + 'Z').toISOString().slice(0, 19) === civil
}

function validDirectory(
  files: readonly {
    readonly localFileId?: string | undefined
    readonly name: string
    readonly relativePath?: string | undefined
    readonly bytes?: number | undefined
    readonly sha256?: string | undefined
    readonly mediaType?: string | undefined
    readonly capturedAt?: string | undefined
  }[],
): boolean {
  for (const entry of files) {
    if (!entry || (entry.capturedAt !== undefined && !validCaptureTime(entry.capturedAt))) {
      return false
    }
  }
  if (!files.some((f) => f.relativePath !== undefined)) return true
  const directories = new Set<string>()
  const leaves = new Set<string>()
  for (const { relativePath, name } of files) {
    if (!relativePath || relativePath.length > 4096) return false
    const parts = relativePath.split('/')
    if (parts.length > 128 || parts.at(-1) !== name) return false
    let path = ''
    for (const part of parts) {
      if (
        !part ||
        part.length > 255 ||
        part.trim() !== part ||
        part.endsWith('.') ||
        CONTRACT_RESERVED_RE.test(part) ||
        /[\\:*?"<>|\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(part) ||
        !/[^\s\p{Cf}]/u.test(part)
      ) {
        return false
      }
      if (path) directories.add(path)
      path += '/' + part.normalize('NFC').toUpperCase().normalize('NFC')
      if (leaves.has(path)) return false
    }
    if (directories.has(path)) return false
    leaves.add(path)
  }
  return true
}

describe('modules/paths — normalization & safety guards', () => {
  it('normalizes relative, Windows, POSIX, and UNC paths while preserving hierarchy', () => {
    const rel = normalizePathLocator('NMR_L18\\1\\fid')
    expect(rel.ok).toBe(true)
    expect(rel.normalized).toBe('NMR_L18/1/fid')
    expect(rel.directory).toBe('NMR_L18/1')
    expect(rel.basename).toBe('fid')
    expect(rel.segments).toEqual(['NMR_L18', '1', 'fid'])

    const win = normalizePathLocator('D:\\Instruments\\Bruker-400\\NMR_L18\\1\\fid')
    expect(win.ok).toBe(true)
    expect(win.normalized).toBe('D:/Instruments/Bruker-400/NMR_L18/1/fid')
    expect(win.isAbsoluteLike).toBe(true)

    const unc = normalizePathLocator('\\\\nas-lab\\nmr-data\\L18\\1\\fid')
    expect(unc.ok).toBe(true)
    expect(unc.isUncPath).toBe(true)
    expect(unc.normalized).toBe('//nas-lab/nmr-data/L18/1/fid')
    expect(unc.basename).toBe('fid')
  })

  it('rejects traversal (..), NUL bytes, bidi overrides, lone surrogates, and >4096 code points', () => {
    expect(normalizePathLocator('NMR_L18/../../etc/passwd').ok).toBe(false)
    expect(normalizePathLocator('NMR_L18/../../etc/passwd').issues.some((i) => i.code === 'path_traversal')).toBe(true)
    expect(normalizePathLocator('//lab-nas/../secret/T18.tif').ok).toBe(false)
    expect(normalizePathLocator('//lab-nas/../secret/T18.tif').issues.some((i) => i.code === 'path_traversal')).toBe(true)

    expect(normalizePathLocator('NMR_L18/1/\u0000fid').issues.some((i) => i.code === 'nul_byte')).toBe(true)
    expect(normalizePathLocator('NMR_L18/1/\u202efid').issues.some((i) => i.code === 'bidi_control')).toBe(true)
    expect(normalizePathLocator(`NMR_L18/\uD800/fid`).issues.some((i) => i.code === 'lone_surrogate')).toBe(true)

    const exact4096 = 'a'.repeat(MAX_PATH_LOCATOR_CODE_POINTS)
    expect(countPathCodePoints(exact4096)).toBe(4096)
    expect(normalizePathLocator(exact4096).ok).toBe(true)

    const over4097 = 'a'.repeat(MAX_PATH_LOCATOR_CODE_POINTS + 1)
    const tooLong = normalizePathLocator(over4097)
    expect(tooLong.ok).toBe(false)
    expect(tooLong.issues.some((i) => i.code === 'locator_too_long')).toBe(true)

    // Emoji counts as 1 Unicode code point (not 2 UTF-16 code units).
    const emoji4096 = '🧪'.repeat(MAX_PATH_LOCATOR_CODE_POINTS)
    expect(countPathCodePoints(emoji4096)).toBe(4096)
    expect(normalizePathLocator(emoji4096).ok).toBe(true)
  })

  it('strips C:\\fakepath\\ without ever fabricating a real local absolute path', () => {
    const fake = normalizePathLocator('C:\\fakepath\\spectrum.fid')
    expect(fake.ok).toBe(false)
    expect(fake.isBrowserFakePath).toBe(true)
    expect(fake.normalized).toBe('')
    expect(fake.basename).toBe('spectrum.fid')
    expect(fake.issues.some((i) => i.code === 'browser_fakepath')).toBe(true)
  })
})

describe('modules/paths — same-name hierarchy, permission denied, no-real-path, paste & ambiguity staging', () => {
  it('preserves same-name files across distinct directories (NMR_L18/1/fid vs NMR_L18/2/fid) without overwriting', () => {
    const preview = previewDirectoryFiles([
      {
        id: 'f1',
        name: 'fid',
        relativePath: 'NMR_L18/1/fid',
        bytes: 4096,
        externalOnly: true,
        origin: 'directory_picker',
      },
      {
        id: 'f2',
        name: 'acqus',
        relativePath: 'NMR_L18/1/acqus',
        bytes: 1024,
        externalOnly: true,
        origin: 'directory_picker',
      },
      {
        id: 'f3',
        name: 'fid',
        relativePath: 'NMR_L18/2/fid',
        bytes: 8192,
        externalOnly: true,
        origin: 'directory_picker',
      },
    ])

    expect(preview.entries).toHaveLength(3)
    expect(preview.entries[0]?.normalizedPath).toBe('NMR_L18/1/fid')
    expect(preview.entries[2]?.normalizedPath).toBe('NMR_L18/2/fid')
    expect(preview.entries[0]?.directory).toBe('NMR_L18/1')
    expect(preview.entries[2]?.directory).toBe('NMR_L18/2')
    expect(preview.entries[0]?.sameNameGroup).toBe('fid')
    expect(preview.entries[2]?.sameNameGroup).toBe('fid')
    expect(preview.entries[1]?.sameNameGroup).toBeNull()
    expect(preview.summary.sameNameGroupCount).toBe(1)
    expect(preview.summary.duplicatePathCount).toBe(0)
    expect(preview.summary.knownTotalBytes).toBe(4096 + 1024 + 8192)
    expect(preview.tree).toHaveLength(1)
    expect(preview.tree[0]?.name).toBe('NMR_L18')
    expect(preview.tree[0]?.hasSameNameCollision).toBe(true)
    expect(preview.tree[0]?.children.map((c) => c.name)).toEqual(['1', '2'])
  })

  it('isolates permission-denied and browser-no-real-path items without losing valid sibling entries or fabricating paths', () => {
    const preview = previewDirectoryFiles([
      {
        id: 'ok-1',
        name: 'page-01.png',
        relativePath: 'field-site-A/day1/page-01.png',
        bytes: 2048,
        origin: 'directory_picker',
        timestamps: {
          capturedAt: '2026-12-22T08:10:00+08:00',
          occurred: { localDate: '2026-12-22', localTime: '08:05', zone: '+08:00', precision: 'minute' },
          syncedAt: '2026-12-23T09:00:00Z',
        },
      },
      {
        id: 'denied-1',
        name: 'locked.raw',
        relativePath: 'field-site-A/day1/locked.raw',
        permissionDenied: true,
        origin: 'directory_picker',
      },
      {
        id: 'no-path-1',
        name: 'large-dataset.bin',
        hasRealPath: false,
        externalOnly: true,
        bytes: DEFAULT_PATH_PREVIEW_LIMITS.maxFileBytes + 1,
        origin: 'file_picker',
      },
    ])

    expect(preview.summary.totalEntries).toBe(3)
    expect(preview.summary.managedCandidateCount).toBe(1)
    expect(preview.summary.permissionDeniedCount).toBe(1)
    expect(preview.summary.needsManualLocatorCount).toBe(1)
    expect(preview.summary.overHardLimitCount).toBe(1)

    // Order & distinct timestamps strictly preserved
    expect(preview.entries[0]?.orderIndex).toBe(0)
    expect(preview.entries[0]?.timestamps?.capturedAt).toBe('2026-12-22T08:10:00+08:00')
    expect(preview.entries[0]?.timestamps?.occurred?.localDate).toBe('2026-12-22')
    expect(preview.entries[0]?.timestamps?.syncedAt).toBe('2026-12-23T09:00:00Z')

    // Permission denied isolated
    expect(preview.entries[1]?.availability).toBe('permission_denied')
    expect(preview.entries[1]?.permissionDenied).toBe(true)

    // No-real-path never fabricates an absolute path
    expect(preview.entries[2]?.availability).toBe('needs_manual_locator')
    expect(preview.entries[2]?.normalizedPath).toBeNull()
    expect(preview.entries[2]?.requiresManualLocator).toBe(true)
    expect(preview.entries[2]?.issues.some((i) => i.code === 'no_real_path')).toBe(true)
  })

  it('parses multi-line pasted paths with device shorthand, quotes, blank lines, and isolates bad lines', () => {
    const pasted = [
      '',
      '  "NMR_L18/1/fid"  ',
      'Bruker-400::D:\\Data\\NMR_L18\\2\\fid',
      'C:\\fakepath\\secret.raw',
      '../escape/bad.txt',
      'NMR_L18/1/fid',
    ].join('\n')

    const parsed = parsePastedPathLines(pasted, { defaultDevice: 'Lab-PC-01' })
    expect(parsed.skippedBlankLines).toBe(1)
    expect(parsed.inputs).toHaveLength(5)
    expect(parsed.inputs[0]?.device).toBe('Lab-PC-01')
    expect(parsed.inputs[1]?.device).toBe('Bruker-400')

    const preview = previewDirectoryFiles(parsed.inputs)
    expect(preview.entries[0]?.availability).toBe('external_only')
    expect(preview.entries[0]?.duplicatePathGroup).toBe('NMR_L18/1/fid')
    expect(preview.entries[1]?.availability).toBe('external_only')
    expect(preview.entries[1]?.sameNameGroup).toBe('fid')
    expect(preview.entries[2]?.availability).toBe('needs_manual_locator')
    expect(preview.entries[2]?.normalizedPath).toBeNull()
    expect(preview.entries[3]?.availability).toBe('invalid')
    expect(preview.entries[3]?.issues.some((i) => i.code === 'path_traversal')).toBe(true)
    expect(preview.summary.duplicatePathCount).toBe(2)
  })

  it('stages ambiguous candidate matches instead of auto-committing and resolves explicitly via applyAmbiguityResolution', () => {
    const candidates: PathMatchCandidate[] = [
      { targetId: 'sample-l18', targetKind: 'sample', label: 'L-18（B 组液相）', matchTokens: ['L18', 'fid'] },
      { targetId: 'sample-l19', targetKind: 'sample', label: 'L-19（C 组液相）', matchTokens: ['L19', 'fid'] },
      { targetId: 'site-station-01', targetKind: 'site', label: '站点计算配置', matchTokens: ['station-cfg.yaml'] },
    ]

    const preview = previewDirectoryFiles(
      [
        { id: 'e-ambig', name: 'fid', relativePath: 'raw/fid', externalOnly: true, origin: 'pasted_text' },
        { id: 'e-site', name: 'station-cfg.yaml', relativePath: 'compute/station-cfg.yaml', bytes: 512, origin: 'directory_picker' },
        { id: 'e-unmatched', name: 'notes.txt', relativePath: 'misc/notes.txt', bytes: 128, origin: 'directory_picker' },
      ],
      { candidates },
    )

    expect(preview.summary.ambiguousCount).toBe(1)
    expect(preview.summary.matchedCount).toBe(1)
    expect(preview.summary.unmatchedCount).toBe(1)

    const ambig = preview.entries[0]!
    expect(ambig.matchStatus).toBe('ambiguous')
    expect(ambig.selectedCandidateId).toBeNull()
    expect(ambig.matchCandidates.map((c) => c.targetId)).toEqual(['sample-l18', 'sample-l19'])

    // Explicit resolution selects chosen candidate by (targetKind, targetId); invalid candidate or wrong kind is ignored safely
    const ignored = applyAmbiguityResolution(ambig, {
      action: 'select_candidate',
      candidateKind: 'sample',
      candidateId: 'non-existent',
    })
    expect(ignored.matchStatus).toBe('ambiguous')
    expect(ignored.selectedCandidate).toBeNull()
    expect(ignored.selectedCandidateId).toBeNull()

    const wrongKind = applyAmbiguityResolution(ambig, {
      action: 'select_candidate',
      candidateKind: 'run',
      candidateId: 'sample-l18',
    })
    expect(wrongKind.matchStatus).toBe('ambiguous')
    expect(wrongKind.selectedCandidate).toBeNull()

    const chosen = applyAmbiguityResolution(ambig, {
      action: 'select_candidate',
      candidateKind: 'sample',
      candidateId: 'sample-l18',
    })
    expect(chosen.matchStatus).toBe('matched')
    expect(chosen.selectedCandidate).toEqual({ targetKind: 'sample', targetId: 'sample-l18' })
    expect(chosen.selectedCandidateKey).toBe('sample:sample-l18')
    expect(chosen.selectedCandidateId).toBe('sample-l18')

    const unlinked = applyAmbiguityResolution(ambig, { action: 'stage_unlinked' })
    expect(unlinked.matchStatus).toBe('unmatched')
    expect(unlinked.selectedCandidate).toBeNull()
    expect(unlinked.selectedCandidateId).toBeNull()
  })

  it('flags duplicate content digests for reuse advisory without merging distinct runs', () => {
    const sha = 'a'.repeat(64)
    const preview = previewDirectoryFiles([
      { id: 'p1', name: 'page.png', relativePath: 'run1/page.png', bytes: 500, sha256: sha },
      { id: 'p2', name: 'page.png', relativePath: 'run2/page.png', bytes: 500, sha256: sha },
    ])
    expect(preview.summary.duplicateDigestGroupCount).toBe(1)
    expect(preview.entries[0]?.duplicateDigestGroup).toBe(sha)
    expect(preview.entries[1]?.duplicateDigestGroup).toBe(sha)
    expect(preview.entries[0]?.sameNameGroup).toBe('page.png')
    expect(preview.entries[1]?.sameNameGroup).toBe('page.png')
  })

  it('rejects fakepath traversal, malformed roots, drive-relative, device paths, URL schemes, trailing dots/spaces, and full Bidi_Control', () => {
    const fakeTrav = normalizePathLocator('C:\\fakepath\\..\\..\\etc\\passwd')
    expect(fakeTrav.ok).toBe(false)
    expect(fakeTrav.issues.some((i) => i.code === 'path_traversal' && i.severity === 'error')).toBe(true)
    expect(fakeTrav.basename).toBe('')
    const fakeTravPreview = previewDirectoryFiles([
      { id: 'ft', name: 'C:\\fakepath\\..\\..\\etc\\passwd', locator: 'C:\\fakepath\\..\\..\\etc\\passwd', externalOnly: true },
    ])
    expect(fakeTravPreview.entries[0]?.availability).toBe('invalid')

    const maliciousCases = [
      '///etc/passwd',
      '\\\\\\host\\share\\a',
      '//secret',
      '\\/etc/passwd',
      '/\\etc/passwd',
      '\\Windows\\System32\\cmd.exe',
      'C:..\\secret.txt',
      '\\\\?\\C:\\secret\\fid',
      '\\\\.\\PhysicalDrive0',
      'file:///etc/passwd',
      'https://evil.example/a',
      'javascript:alert(1)',
      'dir/.. /fid',
      'dir/.../fid',
      'dir/fid.',
      'dir /fid',
      '/',
      'C:\\',
      '\\\\host\\share',
      '\tNMR_L18/1/fid',
      'NMR_L18/1/fid\n',
      'NMR_L18/\u061Cfid',
      'NMR_L18/\u200Efid',
      'NMR_L18/\u200Ffid',
    ]
    for (const bad of maliciousCases) {
      const res = normalizePathLocator(bad, { allowAbsolute: true })
      expect(res.ok, `Expected rejection for ${JSON.stringify(bad)}`).toBe(false)
      expect(res.issues.some((i) => i.severity === 'error')).toBe(true)
      const relRes = normalizePathLocator(bad, { allowAbsolute: false })
      expect(relRes.ok, `Expected allowAbsolute:false rejection for ${JSON.stringify(bad)}`).toBe(false)
    }

    // Raw name character validation runs even with permissionDenied or valid explicit locator
    const badNamePreview = previewDirectoryFiles([
      { id: 'bn1', name: 'evil\u200F.fid', locator: 'NMR/1/fid', externalOnly: true },
      { id: 'bn2', name: 'bad\u0000.fid', relativePath: 'NMR/2/fid', permissionDenied: true },
    ])
    expect(badNamePreview.entries[0]?.availability).toBe('invalid')
    expect(badNamePreview.entries[0]?.issues.some((i) => i.code === 'bidi_control')).toBe(true)
    expect(badNamePreview.entries[1]?.issues.some((i) => i.code === 'nul_byte')).toBe(true)
    expect(badNamePreview.entries[1]?.basename).toBe('')
  })

  it('separates distinct drives/UNC roots in hierarchy tree, preserves :: in POSIX paths, allows managed small browser files without real path, and enforces maxEntries & invalid_size', () => {
    const multiRoot = previewDirectoryFiles([
      { id: 'r1', name: 'fid', locator: 'D:/Data/fid', externalOnly: true, origin: 'pasted_text' },
      { id: 'r2', name: 'fid', locator: 'E:/Data/fid', externalOnly: true, origin: 'pasted_text' },
      { id: 'r3', name: 'fid', locator: '//nas-a/share/Data/fid', externalOnly: true, origin: 'pasted_text' },
      { id: 'r4', name: 'fid', relativePath: 'Data/fid', externalOnly: true, origin: 'directory_picker' },
    ])
    expect(multiRoot.tree.map((node) => node.name)).toEqual(['D:', 'E:', '//nas-a/share', 'Data'])
    expect(multiRoot.summary.sameNameGroupCount).toBe(1)

    const parsedColon = parsePastedPathLines('archive/run::01/fid\nBruker-400::D:\\NMR\\fid')
    expect(parsedColon.inputs[0]?.locator).toBe('archive/run::01/fid')
    expect(parsedColon.inputs[0]?.device).toBeUndefined()
    expect(parsedColon.inputs[1]?.device).toBe('Bruker-400')
    expect(parsedColon.inputs[1]?.locator).toBe('D:\\NMR\\fid')

    // Small browser-picked File without real path is stageable as managed_candidate without fabricating absolute path
    const smallPicked = previewDirectoryFiles([
      { id: 'small-1', name: 'gel-01.png', relativePath: null, hasRealPath: false, bytes: 4096, origin: 'file_picker' },
    ])
    expect(smallPicked.entries[0]?.availability).toBe('managed_candidate')
    expect(smallPicked.entries[0]?.normalizedPath).toBeNull()
    expect(smallPicked.entries[0]?.hasRealPath).toBe(false)
    expect(smallPicked.entries[0]?.issues.some((i) => i.code === 'no_real_path')).toBe(true)

    // Invalid size & maxEntries truncation
    const capped = previewDirectoryFiles(
      [
        { id: 'bad-sz', name: 'a.dat', relativePath: 'd/a.dat', bytes: -5 },
        { id: 'ok-2', name: 'b.dat', relativePath: 'd/b.dat', bytes: 10 },
        { id: 'cut-3', name: 'c.dat', relativePath: 'd/c.dat', bytes: 10 },
      ],
      { limits: { promptBytes: 100, maxFileBytes: 1000, maxEntries: 2 } },
    )
    expect(capped.summary.truncated).toBe(true)
    expect(capped.entries).toHaveLength(2)
    expect(capped.entries[0]?.availability).toBe('invalid')
    expect(capped.entries[0]?.issues.some((i) => i.code === 'invalid_size')).toBe(true)
    expect(capped.issues.some((i) => i.code === 'entry_limit_exceeded')).toBe(true)
  })

  it('Codex 5398aae regressions: blocks ./C:/, ./file:///, ./C:/fakepath/, trailing space, idempotency, composite (targetKind,targetId) disambiguation, and explicit vs auto entryId collisions', () => {
    // 1. ./C:/data/fid and ./file:///a MUST be rejected even with allowAbsolute:false (and true)
    for (const smuggled of [
      './C:/data/fid',
      '.\\C:\\data\\fid',
      '././C:/data/fid',
      './file:///a',
      './https://evil.example/a',
      './C:/fakepath/a',
      '.\\C:\\fakepath\\a',
      'dir/fid ',
      ' dir/fid',
    ]) {
      const rel = normalizePathLocator(smuggled, { allowAbsolute: false })
      expect(rel.ok, `Expected allowAbsolute:false rejection for ${JSON.stringify(smuggled)}`).toBe(false)
      expect(rel.normalized).toBe('')
      const abs = normalizePathLocator(smuggled, { allowAbsolute: true })
      expect(abs.ok, `Expected allowAbsolute:true rejection for ${JSON.stringify(smuggled)}`).toBe(false)
      expect(abs.normalized).toBe('')
    }

    // 2. ./C:/fakepath/a in previewDirectoryFiles MUST NOT become external_only, and preserves rawName verbatim
    const fakeWrap = previewDirectoryFiles([
      { name: 'a', locator: './C:/fakepath/a', externalOnly: true, origin: 'pasted_text' },
      { name: 'a', locator: 'C:/fakepath/a', externalOnly: true, origin: 'pasted_text' },
      { name: 'fid ', relativePath: 'dir/fid ', bytes: 64, origin: 'directory_picker' },
      { name: 'fid ', relativePath: null, hasRealPath: false, bytes: 64, origin: 'file_picker' },
      { name: 'a', locator: 'C://fakepath/a', externalOnly: true, origin: 'pasted_text' },
      { name: 'a', locator: 'C:/./fakepath/a', externalOnly: true, origin: 'pasted_text' },
    ])
    expect(fakeWrap.entries[0]?.availability).toBe('invalid')
    expect(fakeWrap.entries[0]?.normalizedPath).toBeNull()
    expect(fakeWrap.entries[0]?.hasRealPath).toBe(false)
    expect(fakeWrap.entries[1]?.availability).toBe('needs_manual_locator')
    expect(fakeWrap.entries[1]?.normalizedPath).toBeNull()
    expect(fakeWrap.entries[2]?.availability).toBe('invalid')
    expect(fakeWrap.entries[2]?.rawName).toBe('fid ')
    expect(fakeWrap.entries[3]?.availability).toBe('invalid')
    expect(fakeWrap.entries[3]?.rawName).toBe('fid ')
    expect(fakeWrap.entries[4]?.availability).toBe('invalid')
    expect(fakeWrap.entries[4]?.normalizedPath).toBeNull()
    expect(fakeWrap.entries[4]?.hasRealPath).toBe(false)
    expect(fakeWrap.entries[5]?.availability).toBe('invalid')
    expect(fakeWrap.entries[5]?.normalizedPath).toBeNull()
    expect(fakeWrap.entries[5]?.hasRealPath).toBe(false)

    // Paste syntax trims outer unquoted whitespace, while quoted trailing space is preserved and rejected
    const quotedTrailing = parsePastedPathLines('  "dir/fid "  \n  NMR_L18/1/fid  ')
    expect(quotedTrailing.inputs[0]?.locator).toBe('dir/fid ')
    expect(quotedTrailing.inputs[1]?.locator).toBe('NMR_L18/1/fid')
    const quotedPreview = previewDirectoryFiles(quotedTrailing.inputs)
    expect(quotedPreview.entries[0]?.availability).toBe('invalid')
    expect(quotedPreview.entries[1]?.availability).toBe('external_only')

    // 3. Idempotency check across valid relative/Windows/POSIX/UNC paths
    for (const valid of [
      'NMR_L18/1/fid',
      './NMR_L18/1/fid',
      'D:\\Data\\NMR_L18\\1\\fid',
      '/mnt/lab/NMR_L18/1/fid',
      '\\\\nas-lab\\share\\NMR_L18\\1\\fid',
    ]) {
      const first = normalizePathLocator(valid, { allowAbsolute: true })
      expect(first.ok, `Expected valid for ${valid}`).toBe(true)
      const second = normalizePathLocator(first.normalized, { allowAbsolute: true })
      expect(second.ok).toBe(true)
      expect(second.normalized).toBe(first.normalized)
      expect(second.isAbsoluteLike).toBe(first.isAbsoluteLike)
      expect(second.isUncPath).toBe(first.isUncPath)
    }

    // 4. Composite (targetKind, targetId) disambiguation: sample/42 & run/42 with token 'fid' MUST be ambiguous in BOTH orders!
    const candSample: PathMatchCandidate = {
      targetId: '42',
      targetKind: 'sample',
      label: '样品 42',
      matchTokens: ['fid'],
    }
    const candRun: PathMatchCandidate = {
      targetId: '42',
      targetKind: 'run',
      label: '运行 42',
      matchTokens: ['fid'],
    }
    const fwd = previewDirectoryFiles(
      [{ id: 'raw-1', name: 'fid', relativePath: 'raw/fid', externalOnly: true }],
      { candidates: [candSample, candRun] },
    )
    const rev = previewDirectoryFiles(
      [{ id: 'raw-1', name: 'fid', relativePath: 'raw/fid', externalOnly: true }],
      { candidates: [candRun, candSample] },
    )
    expect(fwd.entries[0]?.matchStatus).toBe('ambiguous')
    expect(fwd.entries[0]?.selectedCandidate).toBeNull()
    expect(fwd.entries[0]?.matchCandidates.map((c) => `${c.targetKind}:${c.targetId}`)).toEqual([
      'run:42',
      'sample:42',
    ])
    expect(rev.entries[0]?.matchStatus).toBe('ambiguous')
    expect(rev.entries[0]?.selectedCandidate).toBeNull()
    expect(rev.entries[0]?.matchCandidates.map((c) => `${c.targetKind}:${c.targetId}`)).toEqual([
      'run:42',
      'sample:42',
    ])

    const pickedRun = applyAmbiguityResolution(fwd.entries[0]!, {
      action: 'select_candidate',
      candidateKind: 'run',
      candidateId: '42',
    })
    expect(pickedRun.matchStatus).toBe('matched')
    expect(pickedRun.selectedCandidate).toEqual({ targetKind: 'run', targetId: '42' })

    // 5. Explicit `path-entry-2` + missing-ID input b MUST NOT produce duplicate entryIds
    const idCollisionCheck = previewDirectoryFiles([
      { id: 'path-entry-2', name: 'a.fid', relativePath: 'dir1/a.fid', bytes: 10 },
      { name: 'b.fid', relativePath: 'dir2/b.fid', bytes: 20 },
      { name: 'c.fid', relativePath: 'dir3/c.fid', bytes: 30 },
      { id: 'path-entry-2', name: 'dup.fid', relativePath: 'dir4/dup.fid', bytes: 40 },
    ])
    const allIds = idCollisionCheck.entries.map((e) => e.entryId)
    expect(new Set(allIds).size).toBe(4)
    expect(idCollisionCheck.entries[0]?.entryId).toBe('path-entry-2')
    expect(idCollisionCheck.entries[1]?.entryId).not.toBe('path-entry-2')
    expect(idCollisionCheck.entries[3]?.issues.some((i) => i.code === 'duplicate_entry_id')).toBe(true)
  })

  it('Rehearsal G12-P1a: enforces contracts/directory.ts parity for Windows reserved names, forbidden chars, leading whitespace, format-only segments, depth/length limits, NFC dupes, and prefix collisions', () => {
    const invalidManagedPaths = [
      'COM1/fid',
      'aux.log/fid',
      'Lpt¹/fid',
      'dir/a|b<c>?.fid',
      'dir/ fid',
      '\u200B/fid',
      'a\u2028b/fid',
      `${'x'.repeat(256)}/fid`,
      `${'x/'.repeat(128)}fid`,
    ]
    for (const p of invalidManagedPaths) {
      expect(normalizePathLocator(p, { allowAbsolute: false }).ok, p).toBe(false)
    }
    expect(normalizePathLocator('//host/ share/fid', { allowAbsolute: true }).ok).toBe(false)

    // NFC-equivalent duplicate paths detected
    const nfcDup = previewDirectoryFiles([
      { name: 'fid', relativePath: '\u00e9/fid', bytes: 10 },
      { name: 'fid', relativePath: 'e\u0301/fid', bytes: 10 },
    ])
    expect(nfcDup.summary.duplicatePathCount).toBe(2)

    // File-vs-directory prefix collisions rejected as invalid
    const prefixCollision = previewDirectoryFiles([
      { name: 'fid', relativePath: '甲/fid', bytes: 10 },
      { name: 'child', relativePath: '甲/fid/child', bytes: 10 },
    ])
    expect(prefixCollision.entries.every((e) => e.availability === 'invalid')).toBe(true)
    expect(prefixCollision.entries.every((e) => e.issues.some((i) => i.code === 'duplicate_path' && i.severity === 'error'))).toBe(true)
  })

  it('A2-F2 & A2-F7: managed allowAbsolute:false rejects non-canonical slashes/dot-segments and >4096 UTF-16 length while keeping allowAbsolute!=false intact', () => {
    // Non-canonical managed relative paths rejected when allowAbsolute: false
    const nonCanonicalManaged = [
      'NMR_L18\\1\\fid',
      'a\\b',
      'a//b',
      'a/b/',
      '/a/b',
      './fid',
      'a/./fid',
      `${'a/'.repeat(127)}./fid`,
      'dir/.',
    ]
    for (const p of nonCanonicalManaged) {
      const res = normalizePathLocator(p, { allowAbsolute: false })
      expect(res.ok, `Expected allowAbsolute:false rejection for ${JSON.stringify(p)}`).toBe(false)
      expect(res.issues.some((i) => i.code === 'path_traversal' && i.severity === 'error')).toBe(true)
    }

    // External/non-managed (allowAbsolute !== false) keeps existing normalization
    expect(normalizePathLocator('NMR_L18\\1\\fid').ok).toBe(true)
    expect(normalizePathLocator('./NMR_L18/1/fid', { allowAbsolute: true }).ok).toBe(true)

    // A2-F7: UTF-16 length > 4096 rejected for managed directory paths even when codePoints <= 4096
    // 17 segments of 120 emoji (240 UTF-16 each + 1 '/') = 4097 UTF-16, plus 'a' -> 4098 UTF-16, 2058 code points
    const over4096Utf16 = `${'🧪'.repeat(120)}/`.repeat(17) + 'a'
    expect(over4096Utf16.length).toBe(4098)
    expect(countPathCodePoints(over4096Utf16)).toBe(2058)
    const managedTooLong = normalizePathLocator(over4096Utf16, { allowAbsolute: false })
    expect(managedTooLong.ok).toBe(false)
    expect(managedTooLong.issues.some((i) => i.code === 'locator_too_long' && i.severity === 'error')).toBe(true)
    expect(
      validDirectory([
        {
          localFileId: 'lf-1',
          name: 'a',
          relativePath: over4096Utf16,
          bytes: 1,
          sha256: 'a'.repeat(64),
          mediaType: 'application/octet-stream',
        },
      ]),
    ).toBe(false)

    // Exact 4096 UTF-16 managed path is accepted (matches validDirectory)
    const seg200 = '🧪'.repeat(100) // 200 UTF-16, 100 code points
    const exact4096Path = `${seg200}/`.repeat(20) + 'x'.repeat(76) // 20*201 + 76 = 4096
    expect(exact4096Path.length).toBe(4096)
    expect(normalizePathLocator(exact4096Path, { allowAbsolute: false }).ok).toBe(true)
    expect(
      validDirectory([
        {
          localFileId: 'lf-2',
          name: 'x'.repeat(76),
          relativePath: exact4096Path,
          bytes: 1,
          sha256: 'a'.repeat(64),
          mediaType: 'application/octet-stream',
        },
      ]),
    ).toBe(true)
  })

  it('A2-F1, A2-F4, A2-F5, A2-F9: Unicode case-folding parity, managed duplicate rejection, device scoping, and permission_denied isolation', () => {
    const sha = 'a'.repeat(64)
    // A2-F4 + A2-F1: Unicode case-folding collisions match contracts/directory.ts validDirectory === false
    const collidingPairs: readonly [string, string][] = [
      ['\u00B5/fid', '\u03BC/fid'], // µ vs μ
      ['\u00DF/fid', 'SS/fid'], // ß vs SS
      ['\u03C2/fid', '\u03C3/fid'], // ς vs σ
      ['\u0131/fid', 'I/fid'], // ı vs I
      ['\u00E9/fid', 'e\u0301/fid'], // NFC vs NFD
    ]
    for (const [p1, p2] of collidingPairs) {
      expect(canonicalDirectoryPathKey(p1)).toBe(canonicalDirectoryPathKey(p2))
      expect(
        validDirectory([
          {
            localFileId: 'lf-1',
            name: 'fid',
            relativePath: p1,
            bytes: 10,
            sha256: sha,
            mediaType: 'application/octet-stream',
          },
          {
            localFileId: 'lf-2',
            name: 'fid',
            relativePath: p2,
            bytes: 10,
            sha256: sha,
            mediaType: 'application/octet-stream',
          },
        ]),
      ).toBe(false)
      const res = previewDirectoryFiles([
        { name: 'fid', relativePath: p1, bytes: 10 },
        { name: 'fid', relativePath: p2, bytes: 10 },
      ])
      expect(res.summary.duplicatePathCount, `${p1} vs ${p2}`).toBe(2)
      expect(res.entries.every((e) => e.availability === 'invalid'), `${p1} vs ${p2}`).toBe(true)
      expect(
        res.entries.every((e) => e.issues.some((i) => i.code === 'duplicate_path' && i.severity === 'error')),
        `${p1} vs ${p2}`,
      ).toBe(true)
    }

    // Reverse false-positive check: ß vs ẞ and Θ vs ϴ MUST NOT collide (validDirectory === true)
    const nonCollidingPairs: readonly [string, string][] = [
      ['\u00DF/fid', '\u1E9E/fid'], // ß vs ẞ
      ['\u0398/fid', '\u03F4/fid'], // Θ vs ϴ
    ]
    for (const [p1, p2] of nonCollidingPairs) {
      expect(canonicalDirectoryPathKey(p1)).not.toBe(canonicalDirectoryPathKey(p2))
      expect(
        validDirectory([
          {
            localFileId: 'lf-1',
            name: 'fid',
            relativePath: p1,
            bytes: 10,
            sha256: sha,
            mediaType: 'application/octet-stream',
          },
          {
            localFileId: 'lf-2',
            name: 'fid',
            relativePath: p2,
            bytes: 10,
            sha256: sha,
            mediaType: 'application/octet-stream',
          },
        ]),
      ).toBe(true)
      const res = previewDirectoryFiles([
        { name: 'fid', relativePath: p1, bytes: 10 },
        { name: 'fid', relativePath: p2, bytes: 10 },
      ])
      expect(res.summary.duplicatePathCount, `${p1} vs ${p2}`).toBe(0)
      expect(res.entries.every((e) => e.availability === 'managed_candidate'), `${p1} vs ${p2}`).toBe(true)
    }

    // A2-F5: Managed candidates ignore device (collide across different devices), while external_only scopes by device
    const managedDiffDev = previewDirectoryFiles([
      { name: 'fid', relativePath: 'dir/fid', bytes: 10, device: 'Dev-A' },
      { name: 'fid', relativePath: 'dir/fid', bytes: 20, device: 'Dev-B' },
    ])
    expect(managedDiffDev.summary.duplicatePathCount).toBe(2)
    expect(managedDiffDev.entries.every((e) => e.availability === 'invalid')).toBe(true)

    const externalDiffDev = previewDirectoryFiles([
      { name: 'fid', locator: 'D:/data/fid', externalOnly: true, device: 'Dev-A' },
      { name: 'fid', locator: 'D:/data/fid', externalOnly: true, device: 'Dev-B' },
    ])
    expect(externalDiffDev.summary.duplicatePathCount).toBe(0)
    expect(externalDiffDev.entries.every((e) => e.availability === 'external_only')).toBe(true)

    const externalSameDev = previewDirectoryFiles([
      { name: 'fid', locator: 'D:/data/fid', externalOnly: true, device: 'Dev-A' },
      { name: 'fid', locator: 'D:/data/fid', externalOnly: true, device: 'Dev-A' },
    ])
    expect(externalSameDev.summary.duplicatePathCount).toBe(2)
    expect(externalSameDev.entries.every((e) => e.availability === 'external_only')).toBe(true)
    expect(
      externalSameDev.entries.every((e) => e.issues.some((i) => i.code === 'duplicate_path' && i.severity === 'warning')),
    ).toBe(true)

    // A2-F9: permission_denied never enters collision sets, keeps availability='permission_denied', and never poisons valid siblings
    const deniedExact = previewDirectoryFiles([
      { id: 'ok', name: 'fid', relativePath: 'dir/fid', bytes: 10 },
      { id: 'denied', name: 'fid', relativePath: 'dir/fid', permissionDenied: true },
    ])
    expect(deniedExact.entries[0]?.availability).toBe('managed_candidate')
    expect(deniedExact.entries[1]?.availability).toBe('permission_denied')
    expect(deniedExact.summary.duplicatePathCount).toBe(0)

    const deniedPrefix = previewDirectoryFiles([
      { id: 'ok', name: 'fid', relativePath: 'dir/fid', bytes: 10 },
      { id: 'denied-child', name: 'child', relativePath: 'dir/fid/child', permissionDenied: true },
    ])
    expect(deniedPrefix.entries[0]?.availability).toBe('managed_candidate')
    expect(deniedPrefix.entries[1]?.availability).toBe('permission_denied')
    expect(deniedPrefix.summary.duplicatePathCount).toBe(0)
  })

  it('A2-F3, A2-F8, A2-F10: leaf name mismatch, mixed directory+bare managed batch, and capturedAt timestamp validation', () => {
    // A2-F3: managed name vs relativePath leaf mismatch rejected as invalid
    const leafMismatch = previewDirectoryFiles([
      { id: 'm1', name: 'spoof.fid', relativePath: 'dir/real.fid', bytes: 10 },
      { id: 'm2', name: 'fid', relativePath: 'dir/FID', bytes: 10 },
      { id: 'm3', name: 'dir/real.fid', relativePath: 'dir/real.fid', bytes: 10 },
      { id: 'm4', name: 'real.fid', relativePath: 'dir/real.fid', bytes: 10 },
    ])
    expect(leafMismatch.entries[0]?.availability).toBe('invalid')
    expect(leafMismatch.entries[0]?.issues.some((i) => i.code === 'path_traversal' && i.severity === 'error')).toBe(true)
    expect(leafMismatch.entries[1]?.availability).toBe('invalid')
    expect(leafMismatch.entries[2]?.availability).toBe('invalid')
    expect(leafMismatch.entries[3]?.availability).toBe('managed_candidate')

    // A2-F8: mixed directory relativePath + bare managed file forces bare entry to needs_manual_locator
    const mixedBatch = previewDirectoryFiles([
      { id: 'dir-1', name: 'fid', relativePath: 'NMR_L18/1/fid', bytes: 128, origin: 'directory_picker' },
      { id: 'bare-1', name: 'notes.txt', relativePath: null, hasRealPath: false, bytes: 64, origin: 'file_picker' },
    ])
    expect(mixedBatch.entries[0]?.availability).toBe('managed_candidate')
    expect(mixedBatch.entries[1]?.availability).toBe('needs_manual_locator')
    expect(mixedBatch.entries[1]?.requiresManualLocator).toBe(true)
    expect(mixedBatch.entries[1]?.issues.some((i) => i.code === 'no_real_path' && i.severity === 'warning')).toBe(true)

    // Absolute manual external locator resolves to external_only (never managed directory),
    // so a standalone bare managed file alongside it remains stageable as flat managed_candidate
    const manualAbsPlusBare = previewDirectoryFiles([
      { id: 'man-1', name: 'gel.tif', locator: 'D:/Imaging/gel.tif', bytes: 128, origin: 'manual_locator' },
      { id: 'bare-2', name: 'notes.txt', relativePath: null, hasRealPath: false, bytes: 64, origin: 'file_picker' },
    ])
    expect(manualAbsPlusBare.entries[0]?.availability).toBe('external_only')
    expect(manualAbsPlusBare.entries[0]?.externalOnly).toBe(true)
    expect(manualAbsPlusBare.entries[0]?.basename).toBe('gel.tif')
    expect(manualAbsPlusBare.entries[1]?.availability).toBe('managed_candidate')

    // Relative manual managed locator DOES count as a managed directory entry, so bare siblings are demoted
    const manualRelPlusBare = previewDirectoryFiles([
      { id: 'man-rel', name: 'raw.tif', locator: 'L/2/raw.tif', bytes: 128, origin: 'manual_locator' },
      { id: 'bare-3', name: 'other.tif', relativePath: null, hasRealPath: false, bytes: 64, origin: 'file_picker' },
    ])
    expect(manualRelPlusBare.entries[0]?.availability).toBe('managed_candidate')
    expect(manualRelPlusBare.entries[1]?.availability).toBe('needs_manual_locator')

    // A2-F10: capturedAt parity with contracts/directory.ts validCaptureTime
    const badTimestamps = [
      '2026-02-30T10:00:00Z',
      '2026-12-22T24:00:00Z',
      '2026-12-22T08:10:00',
      '2026-12-22T08:10:00Z ',
      'not-a-timestamp',
    ]
    for (const ts of badTimestamps) {
      expect(validCaptureTime(ts)).toBe(false)
      expect(isValidCaptureTimestamp(ts)).toBe(false)
    }
    expect(isValidCaptureTimestamp('2026-12-22T08:10:00+08:00')).toBe(true)
    expect(isValidCaptureTimestamp('2026-12-22T08:10:00.123456789Z')).toBe(true)

    const tsPreview = previewDirectoryFiles([
      {
        id: 'ts-bad',
        name: 'a.fid',
        relativePath: 'dir/a.fid',
        bytes: 10,
        timestamps: { capturedAt: '2026-02-30T10:00:00Z' },
      },
      {
        id: 'ts-ok',
        name: 'b.fid',
        relativePath: 'dir/b.fid',
        bytes: 10,
        timestamps: { capturedAt: '2026-12-22T08:10:00+08:00' },
      },
    ])
    expect(tsPreview.entries[0]?.availability).toBe('invalid')
    expect(
      tsPreview.entries[0]?.issues.some((i) => i.code === 'invalid_timestamp' && i.severity === 'error'),
    ).toBe(true)
    expect(tsPreview.entries[1]?.availability).toBe('managed_candidate')
  })

  it('G12 511abe8 rework: enforces managed relative rules & original filename parity on manual locators, never leaks absolute paths or bypasses conflicts', () => {
    // 1. Absolute manual locator on local file converts to external_only and preserves original basename
    const absManual = previewDirectoryFiles([
      { id: 'd1', name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' },
      { id: 'm-abs', name: 'raw.tif', locator: 'C:/Lab/not-raw.tif', bytes: 64, origin: 'manual_locator' },
    ])
    expect(absManual.entries[0]?.availability).toBe('managed_candidate')
    expect(absManual.entries[1]?.availability).toBe('external_only')
    expect(absManual.entries[1]?.externalOnly).toBe(true)
    expect(absManual.entries[1]?.rawName).toBe('raw.tif')
    expect(absManual.entries[1]?.basename).toBe('raw.tif')
    expect(absManual.entries[1]?.normalizedPath).toBe('C:/Lab/not-raw.tif')

    // 2. Relative manual locator enforces leaf match, canonical relative syntax, and directory limits
    const badRelCases = [
      { id: 'spoof', name: 'raw.tif', locator: 'L/2/not-raw.tif', bytes: 64, origin: 'manual_locator' as const },
      { id: 'dot', name: 'raw.tif', locator: 'L/./raw.tif', bytes: 64, origin: 'manual_locator' as const },
      { id: 'bslash', name: 'raw.tif', locator: 'L\\2\\raw.tif', bytes: 64, origin: 'manual_locator' as const },
      { id: 'empty-seg', name: 'raw.tif', locator: 'L//raw.tif', bytes: 64, origin: 'manual_locator' as const },
      { id: 'trailing', name: 'raw.tif', locator: 'L/2/raw.tif/', bytes: 64, origin: 'manual_locator' as const },
      { id: 'depth', name: 'raw.tif', locator: `${'a/'.repeat(128)}raw.tif`, bytes: 64, origin: 'manual_locator' as const },
      { id: 'utf16', name: 'raw.tif', locator: `${'😀'.repeat(100)}/${'😀'.repeat(100)}/${'x'.repeat(200)}/${'y'.repeat(200)}/${'z'.repeat(200)}`.slice(0, 10) + `${'a/'.repeat(2050)}raw.tif`, bytes: 64, origin: 'manual_locator' as const },
      { id: 'picker-spoof', name: 'raw.tif', locator: 'L/1/fid', bytes: 64, origin: 'file_picker' as const },
    ]
    const badRel = previewDirectoryFiles([
      { id: 'ok-fid', name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' },
      ...badRelCases,
    ])
    // Valid sibling L/1/fid is NOT poisoned by invalid leaf-mismatched manual entries
    expect(badRel.entries[0]?.availability).toBe('managed_candidate')
    for (let i = 1; i < badRel.entries.length; i += 1) {
      expect(badRel.entries[i]?.availability, badRelCases[i - 1]?.id).toBe('invalid')
      expect(badRel.entries[i]?.basename, badRelCases[i - 1]?.id).toBe('raw.tif')
      expect(badRel.entries[i]?.normalizedPath, badRelCases[i - 1]?.id).toBeNull()
    }

    // 3. Relative manual locator CANNOT bypass managed duplicate or file-vs-directory prefix collisions
    const manualDup = previewDirectoryFiles([
      { id: 'd1', name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' },
      { id: 'm-dup', name: 'fid', locator: 'l/1/fid', device: 'Dev-X', bytes: 32, origin: 'manual_locator' },
    ])
    expect(manualDup.summary.duplicatePathCount).toBe(2)
    expect(manualDup.entries.every((e) => e.availability === 'invalid')).toBe(true)

    const manualPrefix = previewDirectoryFiles([
      { id: 'd1', name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' },
      { id: 'm-child', name: 'raw.tif', locator: 'L/1/fid/raw.tif', bytes: 32, origin: 'manual_locator' },
    ])
    expect(manualPrefix.summary.duplicatePathCount).toBe(2)
    expect(manualPrefix.entries.every((e) => e.availability === 'invalid')).toBe(true)

    // 4. External manual locator CANNOT bypass external prefix collisions
    const extPrefix = previewDirectoryFiles([
      { id: 'e1', name: 'raw.tif', locator: 'C:/Lab/not-raw.tif', bytes: 32, origin: 'manual_locator' },
      { id: 'e2', name: 'child.tif', locator: 'C:/Lab/not-raw.tif/child.tif', externalOnly: true, origin: 'pasted_text' },
    ])
    expect(extPrefix.entries.every((e) => e.availability === 'invalid')).toBe(true)

    // 5. Positive control: valid relative backfill L/2/raw.tif passes validDirectory alongside L/1/fid
    const legalBackfill = previewDirectoryFiles([
      { id: 'd1', name: 'fid', relativePath: 'L/1/fid', bytes: 16, origin: 'directory_picker' },
      { id: 'm-ok', name: 'raw.tif', locator: 'L/2/raw.tif', bytes: 64, origin: 'manual_locator' },
    ])
    expect(legalBackfill.entries.every((e) => e.availability === 'managed_candidate')).toBe(true)
    const sha = 'a'.repeat(64)
    expect(
      validDirectory(
        legalBackfill.entries.map((e) => ({
          localFileId: e.entryId,
          name: e.basename,
          relativePath: e.normalizedPath!,
          bytes: e.bytes!,
          sha256: sha,
          mediaType: 'application/octet-stream',
        })),
      ),
    ).toBe(true)

    // 6. Whitespace-only relativePath/locator and empty/whitespace capturedAt are rejected on managed entries
    const wsAndEmpty = previewDirectoryFiles([
      { id: 'ws-rel', name: 'a.fid', relativePath: '   ', bytes: 10 },
      { id: 'ws-loc', name: 'b.fid', locator: '\t', bytes: 10, origin: 'manual_locator' },
      { id: 'empty-cap', name: 'c.fid', relativePath: 'L/c.fid', bytes: 10, timestamps: { capturedAt: '' } },
      { id: 'ws-cap', name: 'd.fid', relativePath: 'L/d.fid', bytes: 10, timestamps: { capturedAt: '   ' } },
    ])
    expect(wsAndEmpty.entries.every((e) => e.availability === 'invalid')).toBe(true)

    // 7. Invalid colliding entries do not spuriously mark a surviving sibling as sameNameGroup
    const postCollisionSameName = previewDirectoryFiles([
      { id: 'bad-1', name: 'fid', relativePath: 'a/fid', bytes: 10 },
      { id: 'bad-2', name: 'fid', relativePath: 'a/fid', bytes: 20 },
      { id: 'ok-1', name: 'fid', relativePath: 'b/fid', bytes: 30 },
    ])
    expect(postCollisionSameName.entries[0]?.availability).toBe('invalid')
    expect(postCollisionSameName.entries[1]?.availability).toBe('invalid')
    expect(postCollisionSameName.entries[2]?.availability).toBe('managed_candidate')
    expect(postCollisionSameName.entries[2]?.sameNameGroup).toBeNull()
    expect(postCollisionSameName.summary.sameNameGroupCount).toBe(0)
  })

  it('e3f22d7 perf: handles 200 paths sharing 125 levels of data/ plus a deep external path without quadratic prefix overhead or relaxing depth/length/collision rules', () => {
    const deepPrefix = Array.from({ length: 125 }, () => 'data').join('/')
    const inputs: RawPathFileInput[] = Array.from({ length: 200 }, (_, i) => ({
      id: `deep-${i}`,
      name: `f_${String(i).padStart(3, '0')}.fid`,
      relativePath: `${deepPrefix}/f_${String(i).padStart(3, '0')}.fid`,
      bytes: 16,
      origin: 'directory_picker',
    }))
    // Single deep external locator control
    inputs.push({
      id: 'deep-ext',
      name: 'deep_ext.raw',
      locator: `D:/${deepPrefix}/deep_ext.raw`,
      externalOnly: true,
      origin: 'pasted_text',
    })

    const t0 = performance.now()
    const preview = previewDirectoryFiles(inputs)
    const elapsedMs = performance.now() - t0

    expect(preview.summary.managedCandidateCount).toBe(200)
    expect(preview.summary.externalOnlyCount).toBe(1)
    expect(preview.summary.invalidCount).toBe(0)
    expect(preview.summary.duplicatePathCount).toBe(0)
    expect(elapsedMs).toBeLessThan(250)

    // Depth limit (>128), total UTF-16 length (>4096), and mid-tree prefix collision remain strictly enforced
    const overDepth = previewDirectoryFiles([
      { id: 'over-depth', name: 'x.fid', relativePath: `${'data/'.repeat(128)}x.fid`, bytes: 10 },
    ])
    expect(overDepth.entries[0]?.availability).toBe('invalid')

    const midPrefix = Array.from({ length: 60 }, () => 'data').join('/')
    const midCollision = previewDirectoryFiles([
      ...inputs.slice(0, 5),
      { id: 'mid-file', name: 'data', relativePath: midPrefix, bytes: 10 },
    ])
    expect(midCollision.summary.duplicatePathCount).toBe(6)
    expect(midCollision.entries.every((e) => e.availability === 'invalid')).toBe(true)

    const deepExtCollision = previewDirectoryFiles([
      { id: 'ext-1', name: 'deep_ext.raw', locator: `D:/${deepPrefix}/deep_ext.raw`, externalOnly: true, origin: 'pasted_text' },
      { id: 'ext-2', name: 'data', locator: `D:/${midPrefix}`, externalOnly: true, origin: 'pasted_text' },
    ])
    expect(deepExtCollision.entries.every((e) => e.availability === 'invalid')).toBe(true)
  })
})
