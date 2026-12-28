import type { CreateSource } from '../../../contracts/core.ts'
import {
  countCodePoints,
  createDeterministicPng,
  deterministicBytes,
  deterministicUuidV4,
  findForbiddenUnicode,
  sha256Hex,
} from './prng.ts'
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_PROMPT_BYTES,
  SCALED_MAX_FILE_BYTES,
  SCALED_PROMPT_BYTES,
  type ExpectedK2Validity,
  type ExpectedLimitBand,
  type ExternalLocatorCase,
  type FixtureCategory,
  type FixtureFileEntry,
  type OversizedPreset,
  type OversizedPresetInfo,
} from './types.ts'

export const MAX_K2_NAME_CODE_POINTS = 255
export const MAX_K2_LOCATOR_CODE_POINTS = 4096

export const OVERSIZED_PRESETS: readonly OversizedPresetInfo[] = [
  {
    preset: 'prompt_minus_1',
    name: 'threshold-25mib-minus-1.bin',
    bytes: DEFAULT_PROMPT_BYTES - 1,
    mediaType: 'application/octet-stream',
    expectedLimitBand: 'within_limit',
    description: 'Exact 25 MiB - 1 B (26,214,399 B): stays within K2 managed prompt threshold.',
  },
  {
    preset: 'prompt_exact',
    name: 'threshold-25mib-exact.bin',
    bytes: DEFAULT_PROMPT_BYTES,
    mediaType: 'application/octet-stream',
    expectedLimitBand: 'within_limit',
    description: 'Exact 25 MiB (26,214,400 B): upper inclusive boundary of default prompt threshold.',
  },
  {
    preset: 'prompt_plus_1',
    name: 'threshold-25mib-plus-1.bin',
    bytes: DEFAULT_PROMPT_BYTES + 1,
    mediaType: 'application/octet-stream',
    expectedLimitBand: 'over_prompt_threshold',
    description: 'Exact 25 MiB + 1 B (26,214,401 B): triggers explicit managed confirmation or external switch.',
  },
  {
    preset: 'hard_exact',
    name: 'threshold-100mib-exact.bin',
    bytes: DEFAULT_MAX_FILE_BYTES,
    mediaType: 'application/octet-stream',
    expectedLimitBand: 'over_prompt_threshold',
    description: 'Exact 100 MiB (104,857,600 B): maximum managed file size allowed after prompt confirmation.',
  },
  {
    preset: 'hard_plus_1',
    name: 'threshold-100mib-plus-1.bin',
    bytes: DEFAULT_MAX_FILE_BYTES + 1,
    mediaType: 'application/octet-stream',
    expectedLimitBand: 'over_hard_limit',
    description: 'Exact 100 MiB + 1 B (104,857,601 B): must be rejected by K2 hard limit (413 / switch to external).',
  },
] as const

export function getOversizedPresetInfo(preset: OversizedPreset): OversizedPresetInfo {
  const found = OVERSIZED_PRESETS.find((item) => item.preset === preset)
  if (!found) {
    throw new Error(`Unknown oversized preset: ${String(preset)}`)
  }
  return found
}

export function classifyLimitBand(
  bytes: number,
  promptBytes: number,
  maxFileBytes: number,
): ExpectedLimitBand {
  if (bytes > maxFileBytes) return 'over_hard_limit'
  if (bytes > promptBytes) return 'over_prompt_threshold'
  return 'within_limit'
}

export type MaterializedFixtureBlueprint = {
  entry: FixtureFileEntry
  content: Buffer
}

function buildEntry(params: {
  seed: string
  id: string
  category: FixtureCategory
  logicalName: string
  relativePath: string
  mediaType: string
  content: Buffer
  corrupted: boolean
  expectedValidity: ExpectedK2Validity
  limitScale: 'default_k2' | 'scaled_100_200'
  description: string
}): MaterializedFixtureBlueprint {
  const localFileId = deterministicUuidV4(params.seed, `file:${params.id}`)
  const sha256 = sha256Hex(params.content)
  const bytes = params.content.byteLength
  const promptBytes =
    params.limitScale === 'scaled_100_200' ? SCALED_PROMPT_BYTES : DEFAULT_PROMPT_BYTES
  const maxFileBytes =
    params.limitScale === 'scaled_100_200' ? SCALED_MAX_FILE_BYTES : DEFAULT_MAX_FILE_BYTES
  const expectedLimitBand = classifyLimitBand(bytes, promptBytes, maxFileBytes)

  const k2SourcePreview: CreateSource | undefined =
    params.expectedValidity === 'valid'
      ? {
          kind: 'managed',
          files: [
            {
              localFileId,
              name: params.logicalName,
              bytes,
              sha256,
              mediaType: params.mediaType,
            },
          ],
        }
      : undefined

  return {
    content: params.content,
    entry: {
      id: params.id,
      category: params.category,
      localFileId,
      logicalName: params.logicalName,
      relativePath: params.relativePath,
      mediaType: params.mediaType,
      bytes,
      sha256,
      corrupted: params.corrupted,
      expectedValidity: params.expectedValidity,
      limitScale: params.limitScale,
      expectedLimitBand,
      description: params.description,
      ...(k2SourcePreview !== undefined ? { k2SourcePreview } : {}),
    },
  }
}

/**
 * Builds the default compact deterministic file corpus (< 50 KiB total on disk).
 * Never generates multi-megabyte files unless callers explicitly invoke oversized presets.
 */
export function buildDefaultCorpusBlueprints(seed: string): MaterializedFixtureBlueprint[] {
  const seedTag = sha256Hex(`corpus-tag:${seed}`).slice(0, 12)

  // 1. Same-name, different-content pairs (multi-page lab notebook photos + text notes).
  const pagePngA = createDeterministicPng(8, 6, seed, 'same-name-page-a')
  const pagePngB = createDeterministicPng(10, 6, seed, 'same-name-page-b')
  const noteTxtA = Buffer.from(
    `[SYNTHETIC A14 ${seedTag}] 第 1 页：合成电解观察，电位 −1.40 V vs Ag/AgCl，未见析氢。\n`,
    'utf8',
  )
  const noteTxtB = Buffer.from(
    `[SYNTHETIC A14 ${seedTag}] 第 2 页：30 min 后复测，出现细小气泡，记录编号 T-18。\n`,
    'utf8',
  )

  // 2. Same-name, identical-content pair (batch-local identical digest must NOT auto-merge).
  const dupCsv = Buffer.from(
    `sample_id,potential_v,temp_c,note\nS-01,-1.40,25.0,"合成重复对照 ${seedTag}"\n`,
    'utf8',
  )

  // 3. Zero-byte fixtures (must remain 0 bytes with exact EMPTY_SHA256).
  const zeroBuf = Buffer.alloc(0)

  // 4. Corrupted media/text/JSON fixtures (exact raw bytes preserved; decoders must reject).
  const validPngBase = createDeterministicPng(4, 4, seed, 'corrupt-base')
  // Cut mid-IDAT (18 bytes before EOF removes tail of IDAT + IDAT CRC + 12-byte IEND).
  const truncatedPng = Buffer.from(validPngBase.subarray(0, validPngBase.byteLength - 18))
  const badCrcPng = Buffer.from(validPngBase)
  badCrcPng[badCrcPng.byteLength - 13] = (badCrcPng[badCrcPng.byteLength - 13] ?? 0) ^ 0xff // Corrupt IDAT CRC
  const malformedJpg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
    deterministicBytes(seed, 'corrupt-jpg-tail', 21),
  ])
  // Ensure malformedJpg never accidentally ends with JPEG EOI (0xFF 0xD9).
  if (
    malformedJpg[malformedJpg.byteLength - 2] === 0xff &&
    malformedJpg[malformedJpg.byteLength - 1] === 0xd9
  ) {
    malformedJpg[malformedJpg.byteLength - 1] = 0x00
  }
  const invalidUtf8 = Buffer.concat([
    Buffer.from([0x80, 0xc0, 0xfe, 0xff, 0xc3, 0x28, 0xe2, 0x28, 0xa1]),
    deterministicBytes(seed, 'invalid-utf8-tail', 16),
  ])
  const truncatedJson = Buffer.from(
    `{"synthetic":true,"seedTag":"${seedTag}","measurements":[1.25,-0.5`,
    'utf8',
  )

  // 5. Valid multi-format control fixtures.
  const validNotebookP1 = createDeterministicPng(12, 8, seed, 'valid-notebook-p1')
  const validNotebookP2 = createDeterministicPng(12, 10, seed, 'valid-notebook-p2')
  const validUtf8Note = Buffer.from(
    [
      `合成实验快记（种子标识 ${seedTag}）`,
      '条件：pH 2.5 ± 0.1，温度 25.0 °C，加样 50 μL，参比 −1.40 V',
      '表情与多行往返校验：🧪🔬⚗️',
      '',
    ].join('\n'),
    'utf8',
  )
  const validCsv = Buffer.from(
    [
      'run_code,concentration_mm,yield_status,comment',
      `R-01,100,unrecorded,"合成多行\n含引号""与负数,-1.50"`,
      `R-02,0.0,below_loq,"显式零与非定量对照 ${seedTag}"`,
    ].join('\n') + '\n',
    'utf8',
  )
  const allByteValues = Buffer.alloc(256)
  for (let b = 0; b < 256; b += 1) {
    allByteValues[b] = b
  }
  const binaryBlob = Buffer.concat([allByteValues, deterministicBytes(seed, 'binary-extra', 64)])

  // 6. Filename length & whitespace boundary fixtures (valid UTF-8 text payloads for text/plain fixtures).
  const name1 = 'a'
  const name255Ascii = `${'f'.repeat(251)}.txt`
  const name255Emoji = `${'🧪'.repeat(251)}.txt` // 255 Unicode code points (506 UTF-16 code units)
  const name256Ascii = `${'f'.repeat(252)}.txt` // 256 code points — invalid K2
  const name256Emoji = `${'🧪'.repeat(252)}.txt` // 256 code points — invalid K2
  const nameWhitespace = '  spaced  sample.txt  '

  const utf8FixtureText = (tag: string): Buffer =>
    Buffer.from(`SYNTHETIC_A14:${seedTag}:${tag}:${sha256Hex(`${seed}:${tag}`).slice(0, 16)}\n`, 'utf8')

  // 7. Scaled size threshold boundaries (promptBytes = 100, maxFileBytes = 200).
  const scaled100 = deterministicBytes(seed, 'scaled-100', SCALED_PROMPT_BYTES)
  const scaled101 = deterministicBytes(seed, 'scaled-101', SCALED_PROMPT_BYTES + 1)
  const scaled200 = deterministicBytes(seed, 'scaled-200', SCALED_MAX_FILE_BYTES)
  const scaled201 = deterministicBytes(seed, 'scaled-201', SCALED_MAX_FILE_BYTES + 1)

  return [
    // Same-name, different-content
    buildEntry({
      seed,
      id: 'same-name-page-1',
      category: 'same_name_different_content',
      logicalName: 'page.png',
      relativePath: 'same-name/batch-1/page.png',
      mediaType: 'image/png',
      content: pagePngA,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'First slot named page.png (8x6 valid synthetic PNG).',
    }),
    buildEntry({
      seed,
      id: 'same-name-page-2',
      category: 'same_name_different_content',
      logicalName: 'page.png',
      relativePath: 'same-name/batch-2/page.png',
      mediaType: 'image/png',
      content: pagePngB,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Second slot also named page.png with distinct dimensions/bytes/SHA-256.',
    }),
    buildEntry({
      seed,
      id: 'same-name-note-1',
      category: 'same_name_different_content',
      logicalName: 'notes.txt',
      relativePath: 'same-name/note-a/notes.txt',
      mediaType: 'text/plain',
      content: noteTxtA,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'First UTF-8 note named notes.txt.',
    }),
    buildEntry({
      seed,
      id: 'same-name-note-2',
      category: 'same_name_different_content',
      logicalName: 'notes.txt',
      relativePath: 'same-name/note-b/notes.txt',
      mediaType: 'text/plain',
      content: noteTxtB,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Second UTF-8 note named notes.txt with distinct content and digest.',
    }),

    // Same-name, identical-content (batch-local duplicate must keep both distinct slots)
    buildEntry({
      seed,
      id: 'same-content-dup-1',
      category: 'same_name_same_content',
      logicalName: 'spectrum.csv',
      relativePath: 'same-name/dup-1/spectrum.csv',
      mediaType: 'text/csv',
      content: dupCsv,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'First copy of spectrum.csv for batch-local identical-digest non-auto-merge test.',
    }),
    buildEntry({
      seed,
      id: 'same-content-dup-2',
      category: 'same_name_same_content',
      logicalName: 'spectrum.csv',
      relativePath: 'same-name/dup-2/spectrum.csv',
      mediaType: 'text/csv',
      content: Buffer.from(dupCsv),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Second identical copy of spectrum.csv with distinct localFileId.',
    }),

    // Zero-byte files
    buildEntry({
      seed,
      id: 'zero-byte-bin',
      category: 'zero_byte',
      logicalName: 'zero.bin',
      relativePath: 'empty/zero.bin',
      mediaType: 'application/octet-stream',
      content: zeroBuf,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Zero-byte binary file with EMPTY_SHA256.',
    }),
    buildEntry({
      seed,
      id: 'zero-byte-txt',
      category: 'zero_byte',
      logicalName: 'empty.txt',
      relativePath: 'empty/empty.txt',
      mediaType: 'text/plain',
      content: Buffer.alloc(0),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Zero-byte text file with EMPTY_SHA256.',
    }),

    // Corrupted samples (raw bytes must remain intact; parsers/decoders must reject cleanly)
    buildEntry({
      seed,
      id: 'corrupt-truncated-png',
      category: 'corrupted',
      logicalName: 'truncated.png',
      relativePath: 'corrupted/truncated.png',
      mediaType: 'image/png',
      content: truncatedPng,
      corrupted: true,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'PNG header + IHDR + tEXt truncated mid-IDAT with missing IDAT CRC and IEND.',
    }),
    buildEntry({
      seed,
      id: 'corrupt-bad-crc-png',
      category: 'corrupted',
      logicalName: 'bad-crc.png',
      relativePath: 'corrupted/bad-crc.png',
      mediaType: 'image/png',
      content: badCrcPng,
      corrupted: true,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Complete PNG chunk framing with deliberately flipped IDAT CRC32.',
    }),
    buildEntry({
      seed,
      id: 'corrupt-malformed-jpg',
      category: 'corrupted',
      logicalName: 'malformed.jpg',
      relativePath: 'corrupted/malformed.jpg',
      mediaType: 'image/jpeg',
      content: malformedJpg,
      corrupted: true,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'JPEG SOI/APP0 header followed by truncated invalid payload without EOI.',
    }),
    buildEntry({
      seed,
      id: 'corrupt-invalid-utf8',
      category: 'corrupted',
      logicalName: 'invalid-utf8.txt',
      relativePath: 'corrupted/invalid-utf8.txt',
      mediaType: 'application/octet-stream',
      content: invalidUtf8,
      corrupted: true,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Invalid UTF-8 byte sequence (0x80/0xC0/0xFE/0xFF) that must never be mangled.',
    }),
    buildEntry({
      seed,
      id: 'corrupt-truncated-json',
      category: 'corrupted',
      logicalName: 'truncated.json',
      relativePath: 'corrupted/truncated.json',
      mediaType: 'application/json',
      content: truncatedJson,
      corrupted: true,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Unclosed JSON fragment for malformed structured-file resilience tests.',
    }),

    // Valid multi-format controls
    buildEntry({
      seed,
      id: 'valid-notebook-p1',
      category: 'valid_sample',
      logicalName: 'notebook-page-1.png',
      relativePath: 'valid/notebook-page-1.png',
      mediaType: 'image/png',
      content: validNotebookP1,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Valid decodable 12x8 synthetic notebook page PNG.',
    }),
    buildEntry({
      seed,
      id: 'valid-notebook-p2',
      category: 'valid_sample',
      logicalName: 'notebook-page-2.png',
      relativePath: 'valid/notebook-page-2.png',
      mediaType: 'image/png',
      content: validNotebookP2,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Valid decodable 12x10 synthetic notebook page PNG.',
    }),
    buildEntry({
      seed,
      id: 'valid-lab-note-utf8',
      category: 'valid_sample',
      logicalName: 'lab-note-utf8.txt',
      relativePath: 'valid/lab-note-utf8.txt',
      mediaType: 'text/plain',
      content: validUtf8Note,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Valid UTF-8 Chinese, scientific symbols (± °C μL −1.40 V), and emoji text.',
    }),
    buildEntry({
      seed,
      id: 'valid-table-csv',
      category: 'valid_sample',
      logicalName: 'table-sample.csv',
      relativePath: 'valid/table-sample.csv',
      mediaType: 'text/csv',
      content: validCsv,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Valid synthetic CSV with multiline quoted cells, negative numbers, and explicit zero.',
    }),
    buildEntry({
      seed,
      id: 'valid-binary-all-bytes',
      category: 'valid_sample',
      logicalName: 'binary-all-bytes.bin',
      relativePath: 'valid/binary-all-bytes.bin',
      mediaType: 'application/octet-stream',
      content: binaryBlob,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Binary payload containing every byte value 0x00..0xFF plus deterministic tail.',
    }),

    // Filename length & whitespace boundaries
    buildEntry({
      seed,
      id: 'boundary-name-1',
      category: 'filename_boundary',
      logicalName: name1,
      relativePath: 'boundaries/name-1.bin',
      mediaType: 'application/octet-stream',
      content: deterministicBytes(seed, 'boundary-name-1', 16),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Minimum valid K2 filename length (1 code point).',
    }),
    buildEntry({
      seed,
      id: 'boundary-name-255-ascii',
      category: 'filename_boundary',
      logicalName: name255Ascii,
      relativePath: 'boundaries/name-255-ascii.txt',
      mediaType: 'text/plain',
      content: utf8FixtureText('boundary-name-255-ascii'),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Maximum valid K2 ASCII filename (exact 255 code points).',
    }),
    buildEntry({
      seed,
      id: 'boundary-name-255-emoji',
      category: 'filename_boundary',
      logicalName: name255Emoji,
      relativePath: 'boundaries/name-255-emoji.txt',
      mediaType: 'text/plain',
      content: utf8FixtureText('boundary-name-255-emoji'),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Maximum valid K2 Unicode filename (exact 255 code points / 506 UTF-16 units).',
    }),
    buildEntry({
      seed,
      id: 'boundary-name-256-ascii-invalid',
      category: 'filename_boundary',
      logicalName: name256Ascii,
      relativePath: 'boundaries/name-256-ascii-invalid.txt',
      mediaType: 'text/plain',
      content: utf8FixtureText('boundary-name-256-ascii'),
      corrupted: false,
      expectedValidity: 'invalid_name_too_long',
      limitScale: 'default_k2',
      description: 'Negative K2 boundary: 256 ASCII chars exceeds 255 limit (must reject without truncation).',
    }),
    buildEntry({
      seed,
      id: 'boundary-name-256-emoji-invalid',
      category: 'filename_boundary',
      logicalName: name256Emoji,
      relativePath: 'boundaries/name-256-emoji-invalid.txt',
      mediaType: 'text/plain',
      content: utf8FixtureText('boundary-name-256-emoji'),
      corrupted: false,
      expectedValidity: 'invalid_name_too_long',
      limitScale: 'default_k2',
      description: 'Negative K2 boundary: 256 Unicode code points exceeds 255 limit.',
    }),
    buildEntry({
      seed,
      id: 'boundary-name-whitespace',
      category: 'filename_boundary',
      logicalName: nameWhitespace,
      relativePath: 'boundaries/name-whitespace.txt',
      mediaType: 'text/plain',
      content: utf8FixtureText('boundary-name-whitespace'),
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'default_k2',
      description: 'Filename with intentional leading/trailing/internal spaces (must be preserved).',
    }),

    // Scaled threshold boundaries (promptBytes=100, maxFileBytes=200)
    buildEntry({
      seed,
      id: 'scaled-threshold-100b',
      category: 'size_boundary_scaled',
      logicalName: 'scaled-100b.bin',
      relativePath: 'boundaries/scaled-100b.bin',
      mediaType: 'application/octet-stream',
      content: scaled100,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'scaled_100_200',
      description: 'Exact scaled prompt threshold (100 B): within_limit.',
    }),
    buildEntry({
      seed,
      id: 'scaled-threshold-101b',
      category: 'size_boundary_scaled',
      logicalName: 'scaled-101b.bin',
      relativePath: 'boundaries/scaled-101b.bin',
      mediaType: 'application/octet-stream',
      content: scaled101,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'scaled_100_200',
      description: 'Scaled prompt threshold + 1 (101 B): over_prompt_threshold.',
    }),
    buildEntry({
      seed,
      id: 'scaled-threshold-200b',
      category: 'size_boundary_scaled',
      logicalName: 'scaled-200b.bin',
      relativePath: 'boundaries/scaled-200b.bin',
      mediaType: 'application/octet-stream',
      content: scaled200,
      corrupted: false,
      expectedValidity: 'valid',
      limitScale: 'scaled_100_200',
      description: 'Exact scaled hard limit (200 B): over_prompt_threshold (allowed if confirmed).',
    }),
    buildEntry({
      seed,
      id: 'scaled-threshold-201b',
      category: 'size_boundary_scaled',
      logicalName: 'scaled-201b.bin',
      relativePath: 'boundaries/scaled-201b.bin',
      mediaType: 'application/octet-stream',
      content: scaled201,
      corrupted: false,
      expectedValidity: 'over_hard_limit',
      limitScale: 'scaled_100_200',
      description: 'Scaled hard limit + 1 (201 B): over_hard_limit (must block managed upload).',
    }),
  ]
}

export function evaluateExternalLocatorCase(input: {
  locator: string
  device?: string | undefined
  title?: string | undefined
}): {
  locatorCodePoints: number
  expectedValid: boolean
  expectedFailureReason?: ExternalLocatorCase['expectedFailureReason']
} {
  const locatorCodePoints = countCodePoints(input.locator)
  const deviceCodePoints = input.device !== undefined ? countCodePoints(input.device) : 0
  const titleCodePoints = input.title !== undefined ? countCodePoints(input.title) : 0
  const locatorBad = findForbiddenUnicode(input.locator)
  const deviceBad = input.device !== undefined ? findForbiddenUnicode(input.device) : null
  const titleBad = input.title !== undefined ? findForbiddenUnicode(input.title) : null

  let expectedFailureReason: ExternalLocatorCase['expectedFailureReason']
  if (input.locator.trim().length === 0) {
    expectedFailureReason = 'empty'
  } else if (input.device !== undefined && input.device.trim().length === 0) {
    expectedFailureReason = 'empty_device'
  } else if (input.title !== undefined && input.title.trim().length === 0) {
    expectedFailureReason = 'empty_title'
  } else if (locatorBad !== null) {
    expectedFailureReason = locatorBad
  } else if (deviceBad !== null) {
    expectedFailureReason = deviceBad
  } else if (titleBad !== null) {
    expectedFailureReason = titleBad
  } else if (locatorCodePoints > MAX_K2_LOCATOR_CODE_POINTS) {
    expectedFailureReason = 'locator_too_long'
  } else if (deviceCodePoints > MAX_K2_NAME_CODE_POINTS) {
    expectedFailureReason = 'device_too_long'
  } else if (titleCodePoints > MAX_K2_NAME_CODE_POINTS) {
    expectedFailureReason = 'title_too_long'
  }

  return {
    locatorCodePoints,
    expectedValid: expectedFailureReason === undefined,
    ...(expectedFailureReason !== undefined ? { expectedFailureReason } : {}),
  }
}

function makeExternalCase(input: {
  id: string
  locator: string
  device?: string | undefined
  title?: string | undefined
  description: string
}): ExternalLocatorCase {
  const evaluated = evaluateExternalLocatorCase(input)
  const k2SourcePreview: CreateSource | undefined = evaluated.expectedValid
    ? {
        kind: 'external',
        locator: input.locator,
        ...(input.device !== undefined ? { device: input.device } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
      }
    : undefined

  return {
    id: input.id,
    locator: input.locator,
    ...(input.device !== undefined ? { device: input.device } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    locatorCodePoints: evaluated.locatorCodePoints,
    expectedValid: evaluated.expectedValid,
    ...(evaluated.expectedFailureReason !== undefined
      ? { expectedFailureReason: evaluated.expectedFailureReason }
      : {}),
    description: input.description,
    ...(k2SourcePreview !== undefined ? { k2SourcePreview } : {}),
  }
}

export function buildExternalLocatorCases(): ExternalLocatorCase[] {
  return [
    makeExternalCase({
      id: 'ext-nmr-fid',
      locator: 'NMR_L18/1/fid',
      device: '实验室工作站 A',
      title: 'F1 核磁原始谱图位置',
      description: 'Canonical K2 external locator (zero bytes read or uploaded).',
    }),
    makeExternalCase({
      id: 'ext-whitespace-preserved',
      locator: '  /mnt/lab-nas/raw/F2_batch/  ',
      device: '  Bruker-400  ',
      description: 'Intentional leading and trailing whitespace must be preserved verbatim.',
    }),
    makeExternalCase({
      id: 'ext-locator-4096-ascii',
      locator: 'L'.repeat(4096),
      description: 'Exact 4096 ASCII locator boundary (valid K2).',
    }),
    makeExternalCase({
      id: 'ext-locator-4096-emoji',
      locator: '🧪'.repeat(4096),
      description: 'Exact 4096 Unicode code-point locator (8192 UTF-16 units; valid K2).',
    }),
    makeExternalCase({
      id: 'ext-locator-4097-ascii-invalid',
      locator: 'L'.repeat(4097),
      description: 'Negative boundary: 4097 ASCII chars must be rejected without truncation.',
    }),
    makeExternalCase({
      id: 'ext-locator-4097-emoji-invalid',
      locator: '🧪'.repeat(4097),
      description: 'Negative boundary: 4097 Unicode code points must be rejected without truncation.',
    }),
    makeExternalCase({
      id: 'ext-locator-whitespace-only-invalid',
      locator: '   \t\n  ',
      description: 'Negative boundary: whitespace-only locator must be rejected.',
    }),
    makeExternalCase({
      id: 'ext-locator-nul-invalid',
      locator: 'NMR_L18/\u0000/fid',
      description: 'Negative boundary: U+0000 NUL byte must be rejected.',
    }),
    makeExternalCase({
      id: 'ext-locator-lone-surrogate-invalid',
      locator: 'NMR_L18/\uD800/fid',
      description: 'Negative boundary: unpaired UTF-16 surrogate (escaped JSON string) must be rejected.',
    }),
    makeExternalCase({
      id: 'ext-device-255-emoji',
      locator: 'NMR_L18/2/fid',
      device: '🔬'.repeat(255),
      description: 'Exact 255 Unicode code-point device label (valid K2).',
    }),
    makeExternalCase({
      id: 'ext-device-256-emoji-invalid',
      locator: 'NMR_L18/2/fid',
      device: '🔬'.repeat(256),
      description: 'Negative boundary: 256 Unicode code-point device label exceeds 255 limit.',
    }),
    makeExternalCase({
      id: 'ext-title-255-emoji',
      locator: 'NMR_L18/3/fid',
      title: '⚗'.repeat(255),
      description: 'Exact 255 Unicode code-point title (valid K2).',
    }),
    makeExternalCase({
      id: 'ext-title-256-emoji-invalid',
      locator: 'NMR_L18/3/fid',
      title: '⚗'.repeat(256),
      description: 'Negative boundary: 256 Unicode code-point title exceeds 255 limit.',
    }),
  ]
}
