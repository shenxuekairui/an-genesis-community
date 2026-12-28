import { randomUUID } from 'node:crypto'
import type {
  FieldDefinition as ContractFieldDefinition,
  FieldInput,
  FieldVersion,
} from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import {
  isStarterTemplate,
  type StarterTemplate,
} from '../../../contracts/record-template.ts'
import type { RowKind } from '../../../contracts/table.ts'
import {
  isWriteTemplate,
  type TemplatePin,
  type TemplateVersion,
  type WriteTemplate,
} from '../../../contracts/template-version.ts'
import {
  BUILT_IN_STARTER_TEMPLATE_KEYS,
  auditStarterTemplateHygiene,
  buildCreateTemplateCommand,
  cloneStarterTemplate,
  createBlankStarterTemplate,
  createComputationalNoSampleStarterTemplate,
  createFieldObservationStarterTemplate,
  createGeneralExperimentStarterTemplate,
  createMeasurementReadingStarterTemplate,
  createSamplePreparationStarterTemplate,
  validateStarterTemplate,
  type StarterTemplateAuditIssue,
  type StarterTemplateAuditIssueCode,
  type StarterTemplateKey,
  type StarterTemplateValidationResult,
} from '../../../modules/templates/index.ts'
import { defineField } from '../../../server/src/fields/versions.ts'
import type { Inventory } from '../../../server/src/recovery/recovery-inventory.ts'
import type { HistoricalField } from '../../../server/src/templates/plan.ts'
import { defineTemplate } from '../../../server/src/templates/versions.ts'

// ============================================================================
// 1. Canonical Constants, Factory Map & Independent Hygiene Scanners (CR-001)
// ============================================================================

export const ALL_FIELD_INPUT_KINDS = [
  'text',
  'quantity',
  'datetime',
  'single',
  'multiple',
  'reference',
  'table',
] as const satisfies readonly FieldInput['kind'][]

export const ALL_ROW_KINDS = ['run', 'sample', 'reading'] as const satisfies readonly RowKind[]

export const NON_QUANTITATIVE_DETECTIONS = [
  'unrecorded',
  'pending',
  'received',
  'failed',
  'not_detected',
  'below_loq',
] as const satisfies readonly NonNullable<FieldValue['detection']>[]

export const EXPLICIT_ZERO_QUANTITY_STRINGS = [
  '0',
  '0.00',
  '-0.00',
  '−0.00',
] as const

export const EXPECTED_BUILT_IN_STARTER_KEYS = [
  'blank_record',
  'general_experiment_run',
  'sample_preparation_batch',
  'measurement_reading_sheet',
  'computational_simulation_nosample',
  'field_station_observation',
] as const satisfies readonly StarterTemplateKey[]

export const ZERO_SAMPLE_STARTER_KEYS = [
  'blank_record',
  'computational_simulation_nosample',
  'field_station_observation',
] as const satisfies readonly StarterTemplateKey[]

export const BUILT_IN_STARTER_FACTORIES: Readonly<Record<StarterTemplateKey, () => StarterTemplate>> = {
  blank_record: createBlankStarterTemplate,
  general_experiment_run: createGeneralExperimentStarterTemplate,
  sample_preparation_batch: createSamplePreparationStarterTemplate,
  measurement_reading_sheet: createMeasurementReadingStarterTemplate,
  computational_simulation_nosample: createComputationalNoSampleStarterTemplate,
  field_station_observation: createFieldObservationStarterTemplate,
}

export const PROTOTYPE_POLLUTION_LOOKUP_KEYS: readonly string[] = [
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'prototype',
  '',
  'unknown_starter_template',
]

/**
 * Deterministic RFC-4122 v4 synthetic UUIDs reserved exclusively for CR-001 test vectors.
 */
export const SYNTHETIC_TEST_IDS = {
  decoyObjectId: '00000000-0000-4000-8000-000000000099',
  templateHintId: '00000000-0000-4000-8000-000000000101',
  recordId: '00000000-0000-4000-8000-000000000201',
  revisionId: '00000000-0000-4000-8000-000000000202',
  runId: '00000000-0000-4000-8000-000000000203',
  relatedRecordId: '00000000-0000-4000-8000-000000000204',
  sourceId: '00000000-0000-4000-8000-000000000205',
  sampleRefId: '00000000-0000-4000-8000-000000000206',
  measurementRefId: '00000000-0000-4000-8000-000000000207',
} as const

export const SYNTHETIC_TIMESTAMPS = {
  createdAt: '2026-12-24T10:00:00.000000Z',
  modifiedAt: '2026-12-24T10:05:00.000000Z',
  committedV1: '2026-12-24T11:00:00.000100Z',
  committedV2: '2026-12-24T11:00:01.000200Z',
  committedV3: '2026-12-24T11:00:02.000300Z',
} as const

/**
 * Independent regex detectors used by B08 scenarios to audit serialized built-in starters.
 */
export const INDEPENDENT_HYGIENE_SCANNERS = {
  prohibitedKeyJson: /"(?:\w*Id|\w*Ids|value|values|default|files|attachments|rows|samples)":/i,
  uuid: /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i,
  email:
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/i,
  windowsPath: /(?<![A-Za-z0-9+.-])[A-Za-z]:\\/u,
  uncPath:
    /(?:\\\\[A-Za-z0-9_.-]+\\|(?<![:/\\A-Za-z0-9._-])\/\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[^\s\\/:*?"<>|]+\/[^\s\\/:*?"<>|]+|(?:(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z][A-Za-z0-9-]{0,62}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,63})\/[^\s\\/:*?"<>|]+))/u,
  posixPrivatePath:
    /(?:(?<![A-Za-z0-9._-])(?:~\/|\/(?:Users|home|sdcard)\/|\/data\/(?:user|user_de|data|local|media)\/)|(?<![\p{Script=Han}A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\/|(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\/[A-Za-z0-9._-]+|(?<![A-Za-z0-9+.-])(?:file|content|android\.resource):\/\/)[^\s"'<>|]*/iu,
  historicalCode: /\b(?:E|L|T|P|S)-\d{2,4}\b/,
  calendarDate: /\b(?:19|20)\d{2}[-/.](?:0[1-9]|1[0-2])[-/.](?:0[1-9]|[12]\d|3[01])\b/,
  aiBuzzword: /\b(?:ai[- ]?generated|auto[- ]?filled|llm|chatgpt|copilot|openai|gemini|claude|magic[- ]?fill)\b|AI生成|自动生成|大模型/i,
  physicalSampleTerm:
    /样品|分装|合批|制样|样本编号|试样|(?<![A-Za-z])(?:samples?|aliquots?|specimens?)(?![A-Za-z])/i,
} as const

export interface IndependentHygieneViolation {
  readonly rule: keyof typeof INDEPENDENT_HYGIENE_SCANNERS
  readonly match: string
}

const INDEPENDENT_SINGLE_CHAR_EXTS = new Set<string>(['c', 'h', 'r', 'm'])
const INDEPENDENT_DIGIT_LEADING_EXTS = new Set<string>(['7z', '3gp', '3ds', '3mf'])
const INDEPENDENT_WEB_TLDS = new Set<string>(['com', 'org', 'net', 'gov', 'edu', 'io'])
const INDEPENDENT_DOTTED_PROSE_ABBREVS = new Set<string>([
  'cat.no', 'mol.wt', 'sp.gr', 'std.dev', 'rel.hum', 'at.wt', 'et.al', 'conc.aq', 'sat.aq', 'approx.val', 'eq.wt',
])
const INDEPENDENT_SCIENTIFIC_EXP_EXT_RE = /^e\d+$/i
const INDEPENDENT_LATIN_SPECIES_RE = /^[a-z]{3,10}(?:[aei]|us|is|es|as|ns|um)$/
const INDEPENDENT_WINDOWS_KNOWN_ROOT_RE =
  /^(?:Users|Windows|Program|Temp|Data|Lab|Work|Home|var|tmp|srv|opt|etc)(?=[/\s"'<>|]|$)/i
const INDEPENDENT_CITATION_PREFIXES = new Set<string>([
  'fig', 'tab', 'table', 'eq', 'sec', 'app', 'ref', 'vol', 'no', 'ch', 'pt', 'supp', 'ext',
  'part', 'phase', 'method', 'grade', 'step',
])
const INDEPENDENT_UNIT_TOKENS = new Set<string>([
  'mg', 'g', 'kg', 'μg', 'µg', 'ug', 'ng', 'pg', 'fg',
  'mL', 'ml', 'dL', 'dl', 'L', 'l', 'μL', 'µL', 'uL', 'ul', 'nL', 'nl',
  'mol', 'mmol', 'μmol', 'µmol', 'umol', 'nmol', 'pmol',
  'kJ', 'J', 'kcal', 'cal', 'eV', 'keV', 'MeV',
  'Pa', 'kPa', 'MPa', 'GPa', 'bar', 'mbar', 'atm', 'Torr', 'mmHg',
  'min', 's', 'ms', 'μs', 'µs', 'us', 'ns', 'h', 'hr', 'd', 'wk',
  'Hz', 'kHz', 'MHz', 'GHz', 'rpm', 'r.p.m.', 'a.u.', 'p.a.', 'AU', 'OD',
  'V', 'mV', 'kV', 'A', 'mA', 'μA', 'µA', 'uA', 'W', 'mW', 'kW', 'Ω', 'kΩ', 'MΩ',
  'K', '℃', '°C', '°F', '°', 'deg', 'C',
  'v', 'w', 'wt', 'vol', 'm', 'cm', 'mm', 'μm', 'µm', 'um', 'nm', 'Å',
  'cm2', 'cm3', 'm2', 'm3', 'mm2', 'mm3',
  'CFU', 'PFU', 'copies', 'cells', 'bp', 'kb', 'Mb',
  'U', 'IU', 'eq', 'ppm', 'ppb', 'N', 'mN', 'kN', 'cP', 'mPa·s', 'Oe', 'T', 'G', 'M', 'mM', 'μM', 'µM', 'uM', 'nM',
])

const INDEPENDENT_INVISIBLE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Variation_Selector}]/gu
const INDEPENDENT_DASH_RE = /[\u2010-\u2015\u2212]/g
const INDEPENDENT_WIN_PRE_NFKC_BREAK_RE = /[；？]|(?<=\p{Script=Han}[ABab])：(?=\/)|：(?!\/|／|\\|＼)/gu
const INDEPENDENT_POSIX_PRE_NFKC_BREAK_RE = /[，；？！。]|：(?!\/|／|\\|＼)/g
const INDEPENDENT_POSIX_EXPLICIT_CUE_RE =
  /(?:路径|目录|文件|附件|原件|原图|照片|图片|扫描件|导出[到至]?|导入自?|保存[到至]?|存放[在于]?|存于|位于|来自|打开|读取|加载|写入[到至]?|本机|本地|手机|设备|相册|下载)$/u
const INDEPENDENT_DOTTED_UNIT_ONLY_RE =
  /^(?:a\.u\.|p\.a\.|r\.p\.m\.)(?:\/[A-Za-z0-9·^−+-]+)?(?=$|[\s,，;；。：、)）\]】”"'<>|])/i
const INDEPENDENT_DECIMAL_RATIO_PREFIX_RE = /^[-+−]?\d+\.\d+(?:e[-+−]?\d+)?(?=$|[\s,，;；。：？！)）\]】])/i
const INDEPENDENT_PURE_NUM_RE = /^[-+−]?\d+(?:\.\d+)?$/
const INDEPENDENT_DIR_HINT_RE =
  /(?:^|[\s/])(?:My Documents|My Pictures|My Music|My Videos|Program Files|Application Data|Local Settings|AppData|OneDrive|iCloud Drive|Google Drive|Dropbox|Desktop|Downloads|Documents|Shared Folder|Research Data)(?=$|[\s/])|(?:工作\s+资料|合成\s+数据|我的文档|下载目录|文件夹)/i
const INDEPENDENT_PROSE_CONJ_RE = /\s(?:与|和|及|或)\s/

function isIndAsciiLetter(cc: number): boolean {
  return (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122)
}

function isIndAsciiDigit(cc: number): boolean {
  return cc >= 48 && cc <= 57
}

function isIndAsciiAlnum(cc: number): boolean {
  return isIndAsciiLetter(cc) || isIndAsciiDigit(cc)
}

function isIndWhitespace(cc: number): boolean {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 160 || cc === 0x3000
}

function isIndWinClauseBreak(cc: number): boolean {
  return (
    cc === 10 || cc === 13 || cc === 59 || cc === 63 || cc === 58 ||
    cc === 34 || cc === 60 || cc === 62 || cc === 124 ||
    cc === 0xFF1B || cc === 0xFF1A || cc === 0xFF1F
  )
}

function isIndPosixClauseBreak(cc: number): boolean {
  return isIndWinClauseBreak(cc) || cc === 0xFF0C || cc === 0xFF01 || cc === 0x3002
}

function isIndOpenBracket(cc: number): boolean {
  return cc === 40 || cc === 91 || cc === 0xFF08 || cc === 0x3010 || cc === 0x300A || cc === 0x201C
}

function isIndCapitalizedIdent(text: string, start: number, end: number): boolean {
  const len = end - start
  if (len < 2 || len > 16) return false
  const first = text.charCodeAt(start)
  if (first < 65 || first > 90) return false
  for (let i = start + 1; i < end; i += 1) {
    if (!isIndAsciiAlnum(text.charCodeAt(i))) return false
  }
  return true
}

function findIndWinClauseEnd(text: string, start: number): number {
  let i = start
  const len = text.length
  while (i < len) {
    const cc = text.charCodeAt(i)
    if (isIndWinClauseBreak(cc)) break
    if (
      cc === 92 &&
      i + 1 < len &&
      (text.charCodeAt(i + 1) === 110 || text.charCodeAt(i + 1) === 114 || text.charCodeAt(i + 1) === 34)
    ) {
      break
    }
    i += 1
  }
  return i
}

function findIndPosixClauseEnd(text: string, start: number): number {
  let i = start
  const len = text.length
  while (i < len) {
    const cc = text.charCodeAt(i)
    if (isIndPosixClauseBreak(cc)) break
    if (
      cc === 44 &&
      i + 1 < len &&
      (isIndWhitespace(text.charCodeAt(i + 1)) || text.charCodeAt(i + 1) > 127)
    ) {
      break
    }
    if (
      cc === 92 &&
      i + 1 < len &&
      (text.charCodeAt(i + 1) === 110 || text.charCodeAt(i + 1) === 114 || text.charCodeAt(i + 1) === 34)
    ) {
      break
    }
    i += 1
  }
  return i
}

function isIndAtClauseStart(text: string, index: number): boolean {
  let i = index - 1
  while (i >= 0) {
    const cc = text.charCodeAt(i)
    if (isIndWhitespace(cc) || isIndOpenBracket(cc) || cc === 39) {
      i -= 1
      continue
    }
    if (i >= 1 && (cc === 110 || cc === 114 || cc === 34) && text.charCodeAt(i - 1) === 92) {
      return true
    }
    return isIndPosixClauseBreak(cc) || cc === 0x3002
  }
  return true
}

function scanIndRangeForExt(
  text: string,
  start: number,
  end: number,
  skipProseNumericSingleExt: boolean,
  allowProseAbbrevGuards: boolean,
): number {
  let segStart = start
  let wordStart = start
  let asciiStart = start
  let prevDotIdx = -1
  let wordHasDigit = false
  let wordOnlySignAndDigits = true
  let hasSlash = false
  let parenDepth = 0

  for (let i = start; i < end; i += 1) {
    const cc = text.charCodeAt(i)
    if (cc === 47) {
      if (i > start && i < end - 1) hasSlash = true
      segStart = i + 1
      wordStart = i + 1
      asciiStart = i + 1
      prevDotIdx = -1
      wordHasDigit = false
      wordOnlySignAndDigits = true
      continue
    }
    if (cc === 40 || cc === 0xFF08) {
      parenDepth += 1
      wordStart = i + 1
      asciiStart = i + 1
      prevDotIdx = -1
      wordHasDigit = false
      wordOnlySignAndDigits = true
      continue
    }
    if (cc === 41 || cc === 0xFF09) {
      if (parenDepth > 0) parenDepth -= 1
      asciiStart = i + 1
      wordOnlySignAndDigits = false
      continue
    }
    if (isIndWhitespace(cc) || isIndOpenBracket(cc)) {
      wordStart = i + 1
      asciiStart = i + 1
      prevDotIdx = -1
      wordHasDigit = false
      wordOnlySignAndDigits = true
      continue
    }
    if (cc !== 46) {
      if (!isIndAsciiLetter(cc)) asciiStart = i + 1
      if (isIndAsciiDigit(cc)) wordHasDigit = true
      else if (!(i === wordStart && (cc === 43 || cc === 45 || cc === 0x2212))) wordOnlySignAndDigits = false
      continue
    }

    const isPureNumericStem = wordHasDigit && wordOnlySignAndDigits
    wordOnlySignAndDigits = false

    if (i <= start) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }
    const prevCc = text.charCodeAt(i - 1)
    if (
      isIndWhitespace(prevCc) || prevCc === 47 || prevCc === 92 ||
      prevCc === 46 || prevCc === 34 || prevCc === 60 || prevCc === 62 || prevCc === 124
    ) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    let extEnd = i + 1
    const maxExtEnd = Math.min(end, i + 12)
    while (extEnd < maxExtEnd && isIndAsciiAlnum(text.charCodeAt(extEnd))) {
      extEnd += 1
    }
    const extLen = extEnd - (i + 1)
    if (extLen < 1 || extLen > 10 || (extEnd < end && isIndAsciiAlnum(text.charCodeAt(extEnd)))) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    const afterChar = extEnd < end ? text[extEnd] : undefined
    const afterIsEscapedQuote =
      afterChar === '\\' && extEnd + 1 < text.length && text.charCodeAt(extEnd + 1) === 34
    if (
      !(
        afterChar === undefined ||
        afterIsEscapedQuote ||
        afterChar.charCodeAt(0) > 127 ||
        /[\s"'<>|,;.)\].']/.test(afterChar)
      )
    ) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    const rawExt = text.slice(i + 1, extEnd)
    const extLower = rawExt.toLowerCase()
    const directlyAfterSlash = wordStart === segStart
    const asciiStemLen = i - asciiStart
    const asciiBoundaryClean = asciiStart === wordStart || text.charCodeAt(asciiStart - 1) > 127
    const isDottedChain = prevDotIdx === i - 2 && isIndAsciiLetter(prevCc)
    const isSingleLetterStem = asciiStemLen === 1 && isIndAsciiLetter(prevCc) && asciiBoundaryClean
    const isCitationPrefix =
      !directlyAfterSlash &&
      asciiBoundaryClean &&
      asciiStemLen >= 2 &&
      asciiStemLen <= 6 &&
      INDEPENDENT_CITATION_PREFIXES.has(text.slice(asciiStart, i).toLowerCase())

    if (extLen === 1) {
      if (
        INDEPENDENT_SINGLE_CHAR_EXTS.has(extLower) &&
        !isDottedChain &&
        !(isSingleLetterStem && (!directlyAfterSlash || afterChar === '.')) &&
        !(skipProseNumericSingleExt && isPureNumericStem && !directlyAfterSlash && !hasSlash) &&
        !isCitationPrefix
      ) {
        return extEnd
      }
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    if (isIndAsciiLetter(rawExt.charCodeAt(0))) {
      if (isPureNumericStem && INDEPENDENT_SCIENTIFIC_EXP_EXT_RE.test(rawExt)) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      if (isCitationPrefix) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      if (allowProseAbbrevGuards && !directlyAfterSlash && !hasSlash) {
        if (
          asciiStart === wordStart &&
          isSingleLetterStem &&
          prevCc >= 65 &&
          prevCc <= 90 &&
          INDEPENDENT_LATIN_SPECIES_RE.test(rawExt)
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        if (
          afterChar === '.' &&
          asciiStart === wordStart &&
          asciiStemLen >= 2 &&
          asciiStemLen <= 6 &&
          extLen <= 3 &&
          INDEPENDENT_DOTTED_PROSE_ABBREVS.has(`${text.slice(asciiStart, i).toLowerCase()}.${extLower}`)
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        const nextAfterDot = afterChar === '.' && extEnd + 1 < end ? text[extEnd + 1] : undefined
        if (
          parenDepth > 0 &&
          (afterChar === ')' || afterChar === '）' || nextAfterDot === ')' || nextAfterDot === '）')
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        if (INDEPENDENT_WEB_TLDS.has(extLower) && asciiStart === wordStart && asciiStemLen >= 2) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
      }
      if (
        extLower === 'js' &&
        !directlyAfterSlash &&
        !hasSlash &&
        isIndCapitalizedIdent(text, wordStart, i)
      ) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      return extEnd
    }

    if (INDEPENDENT_DIGIT_LEADING_EXTS.has(extLower)) {
      return extEnd
    }

    prevDotIdx = i
    asciiStart = i + 1
  }
  return -1
}

function isIndNonDirSlash(text: string, clauseStart: number, slashIdx: number, clauseEnd: number): boolean {
  let leftStart = slashIdx - 1
  while (leftStart >= clauseStart) {
    const cc = text.charCodeAt(leftStart)
    if (isIndWhitespace(cc) || isIndOpenBracket(cc) || cc === 47) break
    leftStart -= 1
  }
  const leftTok = text.slice(leftStart + 1, slashIdx)
  if (leftTok.length === 0) return true

  let rightEnd = slashIdx + 1
  while (rightEnd < clauseEnd) {
    const cc = text.charCodeAt(rightEnd)
    if (isIndWhitespace(cc) || cc === 47 || cc === 41 || cc === 93 || cc === 0xFF09 || cc === 0x3011 || cc === 44) {
      break
    }
    rightEnd += 1
  }
  const rightTok = text.slice(slashIdx + 1, rightEnd)
  if (rightTok.length === 0) return true
  if (INDEPENDENT_UNIT_TOKENS.has(leftTok) && INDEPENDENT_UNIT_TOKENS.has(rightTok)) return true
  if (INDEPENDENT_PURE_NUM_RE.test(leftTok) && INDEPENDENT_PURE_NUM_RE.test(rightTok)) return true
  if (
    INDEPENDENT_UNIT_TOKENS.has(rightTok) &&
    leftStart >= clauseStart &&
    isIndWhitespace(text.charCodeAt(leftStart))
  ) {
    let prevEnd = leftStart
    while (prevEnd > clauseStart && isIndWhitespace(text.charCodeAt(prevEnd - 1))) prevEnd -= 1
    let prevStart = prevEnd - 1
    while (prevStart >= clauseStart) {
      const cc = text.charCodeAt(prevStart)
      if (isIndWhitespace(cc) || isIndOpenBracket(cc) || cc === 47) break
      prevStart -= 1
    }
    if (INDEPENDENT_PURE_NUM_RE.test(text.slice(prevStart + 1, prevEnd))) return true
  }
  return false
}

function hasIndSlashInRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 47) return true
  }
  return false
}

function matchIndependentWindowsFilePath(text: string): string | null {
  const driveRe = /(?<![A-Za-z0-9+.-])[A-Za-z]:\//gu
  let m: RegExpExecArray | null
  while ((m = driveRe.exec(text)) !== null) {
    const driveIdx = m.index
    const startAfterSlash = driveIdx + m[0].length
    if (startAfterSlash >= text.length) continue

    let firstTokEnd = startAfterSlash
    while (firstTokEnd < text.length) {
      const cc = text.charCodeAt(firstTokEnd)
      if (
        isIndWhitespace(cc) ||
        cc === 58 ||
        cc === 63 ||
        cc === 34 ||
        cc === 60 ||
        cc === 62 ||
        cc === 124 ||
        cc === 0xFF1B ||
        cc === 0xFF1F ||
        (cc === 92 && firstTokEnd + 1 < text.length && text.charCodeAt(firstTokEnd + 1) === 34)
      ) {
        break
      }
      firstTokEnd += 1
    }
    const firstToken = text.slice(startAfterSlash, firstTokEnd)
    if (firstToken.length === 0 || INDEPENDENT_DOTTED_UNIT_ONLY_RE.test(firstToken)) continue

    const atClauseStart = isIndAtClauseStart(text, driveIdx)
    if (!atClauseStart && INDEPENDENT_DECIMAL_RATIO_PREFIX_RE.test(firstToken)) {
      continue
    }
    if (INDEPENDENT_WINDOWS_KNOWN_ROOT_RE.test(firstToken)) {
      return text.slice(driveIdx, firstTokEnd)
    }
    const firstSlash = firstToken.indexOf('/')
    if (firstSlash > 0 && firstSlash < firstToken.length - 1) {
      return text.slice(driveIdx, firstTokEnd)
    }

    const firstExtEnd = scanIndRangeForExt(text, startAfterSlash, firstTokEnd, false, false)
    if (firstExtEnd !== -1) return text.slice(driveIdx, firstExtEnd)

    const clauseEnd = findIndWinClauseEnd(text, startAfterSlash)
    if (clauseEnd <= firstTokEnd) continue

    const clauseHasSlash = hasIndSlashInRange(text, startAfterSlash, clauseEnd)
    const driveUpper = text.charCodeAt(driveIdx) & ~32
    const isNonWindowsDriveLabel = driveUpper < 67 || driveUpper > 90
    const skipProseNumericSingleExt = !atClauseStart && isNonWindowsDriveLabel
    const clauseExtEnd = scanIndRangeForExt(
      text,
      startAfterSlash,
      clauseEnd,
      skipProseNumericSingleExt,
      isNonWindowsDriveLabel,
    )
    if (clauseExtEnd !== -1) return text.slice(driveIdx, clauseExtEnd)

    if (
      clauseHasSlash &&
      driveUpper >= 67 &&
      driveUpper <= 90 &&
      !INDEPENDENT_DECIMAL_RATIO_PREFIX_RE.test(firstToken)
    ) {
      let parenDepth = 0
      let firstValidSlash = -1
      for (let i = startAfterSlash; i < clauseEnd; i += 1) {
        const cc = text.charCodeAt(i)
        if (cc === 40 || cc === 0xFF08) parenDepth += 1
        else if (cc === 41 || cc === 0xFF09) parenDepth = Math.max(0, parenDepth - 1)
        else if (cc === 47 && parenDepth === 0 && i > startAfterSlash && i < clauseEnd - 1) {
          if (!isIndNonDirSlash(text, startAfterSlash, i, clauseEnd)) {
            if (firstValidSlash === -1) firstValidSlash = i
          }
        }
      }
      if (firstValidSlash !== -1) {
        const beforeFirstSlash = text.slice(startAfterSlash, firstValidSlash)
        if (!INDEPENDENT_PROSE_CONJ_RE.test(beforeFirstSlash)) {
          if (INDEPENDENT_DIR_HINT_RE.test(beforeFirstSlash)) {
            return text.slice(driveIdx, clauseEnd)
          }
          if (atClauseStart) {
            for (let i = firstValidSlash + 1; i < clauseEnd; i += 1) {
              const cc = text.charCodeAt(i)
              if (isIndWhitespace(cc) || cc === 47) return text.slice(driveIdx, clauseEnd)
            }
          }
        }
      }
    }
  }
  return null
}

function findIndPosixSubdirTailEnd(text: string, start: number): number {
  const clauseEnd = findIndPosixClauseEnd(text, start)
  let wordStart = start
  for (let i = start; i < clauseEnd; i += 1) {
    const cc = text.charCodeAt(i)
    if (isIndWhitespace(cc)) {
      wordStart = i + 1
      continue
    }
    if (cc === 47 && wordStart > start) {
      return wordStart
    }
  }
  return clauseEnd
}

function matchIndependentPosixExplicitCuePath(text: string): string | null {
  const rootRe =
    /(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\//giu
  let m: RegExpExecArray | null
  while ((m = rootRe.exec(text)) !== null) {
    const startAfterSlash = m.index + m[0].length
    if (startAfterSlash >= text.length) continue
    const prefixSlice = text.slice(Math.max(0, m.index - 12), m.index)
    if (!INDEPENDENT_POSIX_EXPLICIT_CUE_RE.test(prefixSlice)) continue
    const winClauseEnd = findIndWinClauseEnd(text, startAfterSlash)
    if (winClauseEnd > startAfterSlash) {
      const extEnd = scanIndRangeForExt(text, startAfterSlash, winClauseEnd, false, false)
      if (extEnd !== -1) return text.slice(m.index, extEnd)
      rootRe.lastIndex = winClauseEnd
    }
  }
  return null
}

function matchIndependentPosixSubdirPath(text: string): string | null {
  const rootRe =
    /(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\//giu
  let m: RegExpExecArray | null
  while ((m = rootRe.exec(text)) !== null) {
    const startAfterSlash = m.index + m[0].length
    if (startAfterSlash >= text.length) continue
    const prefixSlice = text.slice(Math.max(0, m.index - 12), m.index)
    if (INDEPENDENT_POSIX_EXPLICIT_CUE_RE.test(prefixSlice)) continue
    const winClauseEnd = findIndWinClauseEnd(text, startAfterSlash)
    let tokIdx = startAfterSlash
    let subdirSlashIdx = -1
    while (tokIdx < winClauseEnd && !isIndWhitespace(text.charCodeAt(tokIdx))) {
      if (text.charCodeAt(tokIdx) === 47 && tokIdx > startAfterSlash && tokIdx < winClauseEnd - 1) {
        subdirSlashIdx = tokIdx
        break
      }
      tokIdx += 1
    }
    if (subdirSlashIdx !== -1) {
      const tailStart = subdirSlashIdx + 1
      const tailClauseEnd = findIndPosixSubdirTailEnd(text, tailStart)
      if (tailClauseEnd > tailStart) {
        const extEnd = scanIndRangeForExt(text, tailStart, tailClauseEnd, false, true)
        if (extEnd !== -1) return text.slice(m.index, extEnd)
        rootRe.lastIndex = tailClauseEnd
      }
    }
  }
  return null
}

function matchIndependentPosixOrdinaryPath(text: string): string | null {
  const rootRe =
    /(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\//giu
  let m: RegExpExecArray | null
  while ((m = rootRe.exec(text)) !== null) {
    const startAfterSlash = m.index + m[0].length
    if (startAfterSlash >= text.length) continue
    const prefixSlice = text.slice(Math.max(0, m.index - 12), m.index)
    const hasExplicitCue = INDEPENDENT_POSIX_EXPLICIT_CUE_RE.test(prefixSlice)
    const clauseEnd = findIndPosixClauseEnd(text, startAfterSlash)
    if (clauseEnd > startAfterSlash) {
      const extEnd = scanIndRangeForExt(text, startAfterSlash, clauseEnd, false, !hasExplicitCue)
      if (extEnd !== -1) return text.slice(m.index, extEnd)
      rootRe.lastIndex = clauseEnd
    }
  }
  return null
}

export function scanSerializedStarterTemplate(template: StarterTemplate): readonly IndependentHygieneViolation[] {
  const serialized = JSON.stringify(template)
  const stripped = serialized.replace(INDEPENDENT_INVISIBLE_RE, '').replace(INDEPENDENT_DASH_RE, '-')
  const normalized = stripped
    .normalize('NFKC')
    .replace(INDEPENDENT_INVISIBLE_RE, '')
    .replace(INDEPENDENT_DASH_RE, '-')
  const winNormalized = stripped
    .replace(INDEPENDENT_WIN_PRE_NFKC_BREAK_RE, '\n')
    .normalize('NFKC')
    .replace(INDEPENDENT_INVISIBLE_RE, '')
    .replace(INDEPENDENT_DASH_RE, '-')
  const posixNormalized = stripped
    .replace(INDEPENDENT_POSIX_PRE_NFKC_BREAK_RE, '\n')
    .normalize('NFKC')
    .replace(INDEPENDENT_INVISIBLE_RE, '')
    .replace(INDEPENDENT_DASH_RE, '-')
  const violations: IndependentHygieneViolation[] = []
  const rules: readonly (keyof typeof INDEPENDENT_HYGIENE_SCANNERS)[] = [
    'prohibitedKeyJson',
    'uuid',
    'email',
    'windowsPath',
    'uncPath',
    'posixPrivatePath',
    'historicalCode',
    'calendarDate',
    'aiBuzzword',
  ]
  for (const rule of rules) {
    let candidates: string[]
    if (rule === 'prohibitedKeyJson') {
      candidates = [serialized]
    } else if (rule === 'windowsPath' || rule === 'uncPath') {
      candidates = [serialized]
      if (stripped !== serialized) candidates.push(stripped)
      if (winNormalized !== serialized && winNormalized !== stripped) candidates.push(winNormalized)
    } else if (rule === 'posixPrivatePath') {
      candidates = [serialized]
      if (stripped !== serialized) candidates.push(stripped)
      if (posixNormalized !== serialized && posixNormalized !== stripped) candidates.push(posixNormalized)
    } else {
      candidates = normalized === serialized ? [serialized] : [serialized, normalized]
    }
    let foundMatch: string | null = null
    for (const text of candidates) {
      const matched = INDEPENDENT_HYGIENE_SCANNERS[rule].exec(text)
      if (matched) {
        foundMatch = matched[0]
        break
      }
      if (rule === 'windowsPath') {
        foundMatch = matchIndependentWindowsFilePath(text)
        if (foundMatch !== null) break
      } else if (rule === 'posixPrivatePath') {
        foundMatch = matchIndependentPosixOrdinaryPath(text)
        if (foundMatch !== null) break
      }
    }
    if (foundMatch === null && rule === 'posixPrivatePath') {
      const winCandidates = [serialized]
      if (stripped !== serialized) winCandidates.push(stripped)
      if (winNormalized !== serialized && winNormalized !== stripped) winCandidates.push(winNormalized)
      for (const text of winCandidates) {
        foundMatch =
          matchIndependentPosixExplicitCuePath(text) ?? matchIndependentPosixSubdirPath(text)
        if (foundMatch !== null) break
      }
    }
    if (foundMatch !== null) {
      violations.push({ rule, match: foundMatch })
    }
  }
  return violations
}

export function scanForPhysicalSampleTerms(template: StarterTemplate): readonly string[] {
  const hits: string[] = []
  if (template.rowKind === 'sample') {
    hits.push('rowKind:sample')
  }
  const check = (path: string, text: string | undefined): void => {
    if (text !== undefined && INDEPENDENT_HYGIENE_SCANNERS.physicalSampleTerm.test(text)) {
      hits.push(`${path}=${text}`)
    }
  }
  check('key', template.key)
  check('title', template.title)
  for (const section of template.modules) {
    check(`modules.${section.key}.key`, section.key)
    check(`modules.${section.key}.label`, section.label)
    for (const field of section.fields) {
      check(`fields.${field.key}.key`, field.key)
      check(`fields.${field.key}.hint`, field.hint)
      check(`fields.${field.key}.label`, field.definition.label)
      check(`fields.${field.key}.meaning`, field.definition.meaning)
      check(`fields.${field.key}.subject`, field.definition.subject)
      check(`fields.${field.key}.method`, field.definition.method)
      check(`fields.${field.key}.timepoint`, field.definition.timepoint)
      check(`fields.${field.key}.reference`, field.definition.reference)
      const { input } = field.definition
      if (input.kind === 'quantity') {
        check(`fields.${field.key}.unit`, input.unit)
      } else if (input.kind === 'single' || input.kind === 'multiple') {
        input.options.forEach((option, optionIndex) => {
          check(`fields.${field.key}.options[${optionIndex}]`, option)
        })
      } else if (input.kind === 'table') {
        for (const col of input.columns) {
          check(`fields.${field.key}.columns.${col.key}.key`, col.key)
          check(`fields.${field.key}.columns.${col.key}.label`, col.label)
          if (col.input.kind === 'quantity') {
            check(`fields.${field.key}.columns.${col.key}.unit`, col.input.unit)
          } else if (col.input.kind === 'single' || col.input.kind === 'multiple') {
            col.input.options.forEach((option, optionIndex) => {
              check(`fields.${field.key}.columns.${col.key}.options[${optionIndex}]`, option)
            })
          }
        }
      }
    }
  }
  return hits
}

export function isStarterValidationAccepted(result: StarterTemplateValidationResult): boolean {
  return result.ok
}

export function readStarterValidationIssues(
  result: StarterTemplateValidationResult,
): readonly StarterTemplateAuditIssue[] {
  return result.ok ? [] : result.issues
}

// ============================================================================
// 2. Mutable Clone Helper & Synthetic Starter Builders
// ============================================================================

type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T

function toMutableClone(template: StarterTemplate): Mutable<StarterTemplate> {
  return structuredClone(cloneStarterTemplate(template)) as Mutable<StarterTemplate>
}

function makeSyntheticTextField(key: string, label: string): Mutable<StarterTemplate>['modules'][number]['fields'][number] {
  return {
    key,
    hidden: false,
    compare: false,
    archivePrompt: false,
    definition: {
      label,
      meaning: '合成字段含义',
      subject: '合成对象',
      method: '手工录入',
      role: 'planned',
      input: { kind: 'text' },
    },
  }
}

// ============================================================================
// 3. Negative Mutation Suites: Contract Schema & Hostile Inputs
// ============================================================================

export type ContractNegativeCategory =
  | 'stored_value_or_default'
  | 'account_or_object_link'
  | 'duplicate_key'
  | 'invalid_content_key'
  | 'cardinality_limit'
  | 'incompatible_input'
  | 'forbidden_text'
  | 'non_object_or_hostile'

export interface StarterNegativeMutationCase {
  readonly id: string
  readonly category: ContractNegativeCategory
  readonly description: string
  readonly hostileGetter?: boolean | undefined
  readonly buildCandidate: () => unknown
}

export function buildStarterContractNegativeMutationCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly StarterNegativeMutationCase[] {
  const decoyId = SYNTHETIC_TEST_IDS.decoyObjectId

  const findSlotLocation = (
    tpl: Mutable<StarterTemplate>,
    predicate: (field: Mutable<StarterTemplate>['modules'][number]['fields'][number]) => boolean,
  ): { moduleIndex: number; fieldIndex: number } => {
    for (let m = 0; m < tpl.modules.length; m += 1) {
      const mod = tpl.modules[m]
      if (!mod) continue
      for (let f = 0; f < mod.fields.length; f += 1) {
        const fld = mod.fields[f]
        if (fld && predicate(fld)) return { moduleIndex: m, fieldIndex: f }
      }
    }
    return { moduleIndex: 0, fieldIndex: 0 }
  }

  const getMutableSlot = (
    tpl: Mutable<StarterTemplate>,
    loc: { moduleIndex: number; fieldIndex: number },
  ): Mutable<StarterTemplate>['modules'][number]['fields'][number] => {
    const mod = tpl.modules[loc.moduleIndex]
    const fld = mod?.fields[loc.fieldIndex]
    if (!mod || !fld) {
      throw new Error('Base starter template must contain at least one module and one field')
    }
    return fld
  }

  const probe = toMutableClone(baseTemplate)
  const quantityLoc = findSlotLocation(probe, (f) => f.definition.input.kind === 'quantity')
  const tableLoc = findSlotLocation(probe, (f) => f.definition.input.kind === 'table')
  const hiddenLoc = findSlotLocation(probe, (f) => f.hidden)

  const cases: StarterNegativeMutationCase[] = [
    // --- Stored defaults / values ---
    {
      id: 'stored-field-value-zero',
      category: 'stored_value_or_default',
      description: '字段槽夹带 value: 0 被闭集合拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, quantityLoc)
        Object.assign(slot, { value: 0 })
        return copy
      },
    },
    {
      id: 'stored-definition-default-zero',
      category: 'stored_value_or_default',
      description: '字段定义夹带 default: 0 被闭集合拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, quantityLoc)
        Object.assign(slot.definition, { default: 0 })
        return copy
      },
    },
    {
      id: 'stored-table-rows',
      category: 'stored_value_or_default',
      description: '表格输入夹带历史 rows: [["x", 0]] 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, tableLoc)
        Object.assign(slot.definition.input, { rows: [['x', 0]] })
        return copy
      },
    },
    {
      id: 'stored-table-column-value',
      category: 'stored_value_or_default',
      description: '表格列定义夹带 value 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, tableLoc)
        if (slot.definition.input.kind === 'table' && slot.definition.input.columns[0]) {
          Object.assign(slot.definition.input.columns[0].input, { value: '合成预填' })
        } else {
          Object.assign(slot.definition.input, { value: '合成预填' })
        }
        return copy
      },
    },
    {
      id: 'stored-root-values',
      category: 'stored_value_or_default',
      description: '模板根对象夹带 values 数组被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), values: [0] }),
    },

    // --- Account / DB / object links (including hidden fields & table columns) ---
    {
      id: 'link-root-user-id',
      category: 'account_or_object_link',
      description: '模板根对象携带 userId 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), userId: decoyId }),
    },
    {
      id: 'link-root-space-id',
      category: 'account_or_object_link',
      description: '模板根对象携带 spaceId 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), spaceId: decoyId }),
    },
    {
      id: 'link-root-record-id',
      category: 'account_or_object_link',
      description: '模板根对象携带 recordId 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), recordId: decoyId }),
    },
    {
      id: 'link-root-sample-ids',
      category: 'account_or_object_link',
      description: '模板根对象携带 sampleIds 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), sampleIds: [decoyId] }),
    },
    {
      id: 'link-section-attachments',
      category: 'account_or_object_link',
      description: '模块节点携带 attachments 附件原件引用被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const section = copy.modules[0]
        if (section) Object.assign(section, { attachments: [{ fileId: decoyId }] })
        return copy
      },
    },
    {
      id: 'link-hidden-field-source-id',
      category: 'account_or_object_link',
      description: '隐藏字段的输入节点夹带 sourceId 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, hiddenLoc)
        slot.hidden = true
        Object.assign(slot.definition.input, { sourceId: decoyId })
        return copy
      },
    },
    {
      id: 'link-table-column-source-id',
      category: 'account_or_object_link',
      description: '表格列节点夹带 sourceId 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, tableLoc)
        if (slot.definition.input.kind === 'table' && slot.definition.input.columns[0]) {
          Object.assign(slot.definition.input.columns[0], { sourceId: decoyId })
        } else {
          Object.assign(slot, { sourceId: decoyId })
        }
        return copy
      },
    },

    // --- Duplicate module / field / column keys ---
    {
      id: 'duplicate-module-key',
      category: 'duplicate_key',
      description: '重复模块 key 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const first = copy.modules[0]
        if (first) {
          copy.modules.push({
            key: first.key,
            label: '合成重复模块',
            hidden: false,
            fields: [makeSyntheticTextField('synthetic_extra_field', '合成额外字段')],
          })
        }
        return copy
      },
    },
    {
      id: 'duplicate-field-key-same-module',
      category: 'duplicate_key',
      description: '同模块内重复字段 key 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const firstMod = copy.modules[0]
        const firstField = firstMod?.fields[0]
        if (firstMod && firstField) {
          firstMod.fields.push(structuredClone(firstField))
        }
        return copy
      },
    },
    {
      id: 'duplicate-field-key-cross-module',
      category: 'duplicate_key',
      description: '跨模块重复字段 key 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const firstField = copy.modules[0]?.fields[0]
        if (firstField) {
          copy.modules.push({
            key: 'synthetic_second_section',
            label: '合成第二分组',
            hidden: false,
            fields: [makeSyntheticTextField(firstField.key, '跨分组重名字段')],
          })
        }
        return copy
      },
    },
    {
      id: 'duplicate-table-column-key',
      category: 'duplicate_key',
      description: '同表格内重复列 key 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, tableLoc)
        slot.definition.input = {
          kind: 'table',
          columns: [
            { key: 'dup_col', label: '列甲', input: { kind: 'text' } },
            { key: 'dup_col', label: '列乙', input: { kind: 'quantity', unit: 's' } },
          ],
        }
        return copy
      },
    },

    // --- Invalid contentKey ---
    {
      id: 'invalid-content-key-uppercase',
      category: 'invalid_content_key',
      description: '大写开头的模板 key 违反 contentKey 约束',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), key: 'InvalidKey' }),
    },
    {
      id: 'invalid-content-key-digit-prefix',
      category: 'invalid_content_key',
      description: '数字开头的模块 key 违反 contentKey 约束',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        if (copy.modules[0]) copy.modules[0].key = '1_invalid_section'
        return copy
      },
    },
    {
      id: 'invalid-content-key-too-long',
      category: 'invalid_content_key',
      description: '超过 64 字符的字段 key 违反 contentKey 约束',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 })
        slot.key = `k_${'a'.repeat(63)}`
        return copy
      },
    },
    {
      id: 'invalid-content-key-slash',
      category: 'invalid_content_key',
      description: '含斜杠的列 key 违反 contentKey 约束',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, tableLoc)
        slot.definition.input = {
          kind: 'table',
          columns: [{ key: 'bad/col', label: '非法列键', input: { kind: 'text' } }],
        }
        return copy
      },
    },

    // --- Cardinality limits (>32 modules, >128 fields/module, >256 total fields, >64 columns/table) ---
    {
      id: 'limit-exceed-32-modules',
      category: 'cardinality_limit',
      description: '超过 32 个模块（33 个）被拒绝',
      buildCandidate: () => ({
        key: 'synthetic_too_many_modules',
        title: '超限模块模板',
        modules: Array.from({ length: 33 }, (_, i) => ({
          key: `mod_${i}`,
          label: `合成模块 ${i + 1}`,
          hidden: false,
          fields: [],
        })),
      }),
    },
    {
      id: 'limit-exceed-128-fields-in-module',
      category: 'cardinality_limit',
      description: '单模块超过 128 个字段（129 个）被拒绝',
      buildCandidate: () => ({
        key: 'synthetic_too_many_module_fields',
        title: '单模块超限字段模板',
        modules: [
          {
            key: 'mod_overflow',
            label: '超限字段分组',
            hidden: false,
            fields: Array.from({ length: 129 }, (_, i) =>
              makeSyntheticTextField(`f_${i}`, `合成字段 ${i + 1}`),
            ),
          },
        ],
      }),
    },
    {
      id: 'limit-exceed-256-total-fields',
      category: 'cardinality_limit',
      description: '总字段数超过 256 个（257 个）被拒绝',
      buildCandidate: () => ({
        key: 'synthetic_too_many_total_fields',
        title: '总字段数超限模板',
        modules: [
          {
            key: 'mod_a',
            label: '分组甲',
            hidden: false,
            fields: Array.from({ length: 100 }, (_, i) =>
              makeSyntheticTextField(`fa_${i}`, `甲字段 ${i + 1}`),
            ),
          },
          {
            key: 'mod_b',
            label: '分组乙',
            hidden: false,
            fields: Array.from({ length: 100 }, (_, i) =>
              makeSyntheticTextField(`fb_${i}`, `乙字段 ${i + 1}`),
            ),
          },
          {
            key: 'mod_c',
            label: '分组丙',
            hidden: false,
            fields: Array.from({ length: 57 }, (_, i) =>
              makeSyntheticTextField(`fc_${i}`, `丙字段 ${i + 1}`),
            ),
          },
        ],
      }),
    },
    {
      id: 'limit-exceed-64-table-columns',
      category: 'cardinality_limit',
      description: '单表格超过 64 列（65 列）被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 })
        slot.definition.input = {
          kind: 'table',
          columns: Array.from({ length: 65 }, (_, i) => ({
            key: `col_${i}`,
            label: `合成列 ${i + 1}`,
            input: { kind: 'text' },
          })),
        }
        return copy
      },
    },

    // --- Incompatible input types across all 7 kinds + invalid rowKind ---
    {
      id: 'incompatible-quantity-missing-unit',
      category: 'incompatible_input',
      description: 'quantity 缺少 unit 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'quantity' },
        })
        return copy
      },
    },
    {
      id: 'incompatible-quantity-blank-unit',
      category: 'incompatible_input',
      description: 'quantity 空白 unit 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'quantity', unit: '   ' },
        })
        return copy
      },
    },
    {
      id: 'incompatible-text-with-unit',
      category: 'incompatible_input',
      description: 'text 附加 unit 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'text', unit: 's' },
        })
        return copy
      },
    },
    {
      id: 'incompatible-datetime-with-options',
      category: 'incompatible_input',
      description: 'datetime 附加 options 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'datetime', options: ['甲'] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-single-empty-options',
      category: 'incompatible_input',
      description: 'single 空 options 数组被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'single', options: [] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-single-whitespace-colliding-options',
      category: 'incompatible_input',
      description: 'single 去除首尾空白后重复选项被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'single', options: ['甲项', ' 甲项 '] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-multiple-empty-options',
      category: 'incompatible_input',
      description: 'multiple 空 options 数组被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'multiple', options: [] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-multiple-nfc-colliding-options',
      category: 'incompatible_input',
      description: 'multiple NFC 归一化冲突选项 ["é", "e\\u0301"] 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'multiple', options: ['\u00E9', 'e\u0301'] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-reference-extra-property',
      category: 'incompatible_input',
      description: 'reference 携带多余目标绑定属性被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'reference', targetId: decoyId },
        })
        return copy
      },
    },
    {
      id: 'incompatible-table-empty-columns',
      category: 'incompatible_input',
      description: 'table 空列定义被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: { kind: 'table', columns: [] },
        })
        return copy
      },
    },
    {
      id: 'incompatible-table-column-nfc-collision',
      category: 'incompatible_input',
      description: 'table 内单选列含 NFC 冲突选项 ["é", "e\\u0301"] 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: {
            kind: 'table',
            columns: [
              { key: 'choice_col', label: '状态列', input: { kind: 'single', options: ['\u00E9', 'e\u0301'] } },
            ],
          },
        })
        return copy
      },
    },
    {
      id: 'incompatible-table-nested-table',
      category: 'incompatible_input',
      description: 'table 嵌套 table 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        Object.assign(getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition, {
          input: {
            kind: 'table',
            columns: [
              {
                key: 'outer_col',
                label: '外层列',
                input: {
                  kind: 'table',
                  columns: [{ key: 'inner_col', label: '内层列', input: { kind: 'text' } }],
                },
              },
            ],
          },
        })
        return copy
      },
    },
    {
      id: 'incompatible-row-kind-auto',
      category: 'incompatible_input',
      description: '非法的 rowKind: "auto" 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), rowKind: 'auto' }),
    },

    // --- Control / BiDi / lone-surrogate / blank text ---
    {
      id: 'forbidden-text-nul-in-title',
      category: 'forbidden_text',
      description: '标题包含 NUL 控制字符被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), title: '合成标题\u0000尾部' }),
    },
    {
      id: 'forbidden-text-c0-in-field-label',
      category: 'forbidden_text',
      description: '字段标签包含 C0 控制字符 \\u0007 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition.label = '合成字段\u0007'
        return copy
      },
    },
    {
      id: 'forbidden-text-bidi-override-in-hint',
      category: 'forbidden_text',
      description: '字段提示包含 BiDi 方向覆盖符 \\u202E 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).hint = '合成提示\u202E方向覆盖'
        return copy
      },
    },
    {
      id: 'forbidden-text-bidi-isolate-in-meaning',
      category: 'forbidden_text',
      description: '字段语义包含 BiDi 隔离符 \\u2066 被拒绝',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 }).definition.meaning = '合成含义\u2066隔离'
        return copy
      },
    },
    {
      id: 'forbidden-text-lone-surrogate-in-title',
      category: 'forbidden_text',
      description: '标题包含孤立代理项 \\uD800 被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), title: '合成孤立代理\uD800' }),
    },
    {
      id: 'forbidden-text-blank-title',
      category: 'forbidden_text',
      description: '纯空白标题被拒绝',
      buildCandidate: () => ({ ...toMutableClone(baseTemplate), title: '   ' }),
    },

    // --- Non-object & hostile throwing getters ---
    {
      id: 'non-object-null',
      category: 'non_object_or_hostile',
      description: 'null 根输入被拒绝',
      buildCandidate: () => null,
    },
    {
      id: 'non-object-array',
      category: 'non_object_or_hostile',
      description: '数组根输入被拒绝',
      buildCandidate: () => [],
    },
    {
      id: 'hostile-throwing-getter-root',
      category: 'non_object_or_hostile',
      description: '根对象恶意 throwing getter 被安全拦截',
      hostileGetter: true,
      buildCandidate: () => {
        const hostile: Record<string, unknown> = { title: '合成恶意对象', modules: [] }
        Object.defineProperty(hostile, 'key', {
          enumerable: true,
          get() {
            throw new Error('SYNTHETIC_HOSTILE_ROOT_GETTER')
          },
        })
        return hostile
      },
    },
    {
      id: 'hostile-throwing-getter-nested',
      category: 'non_object_or_hostile',
      description: '嵌套字段定义恶意 throwing getter 被安全拦截',
      hostileGetter: true,
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const slot = getMutableSlot(copy, { moduleIndex: 0, fieldIndex: 0 })
        Object.defineProperty(slot, 'definition', {
          enumerable: true,
          get() {
            throw new Error('SYNTHETIC_HOSTILE_NESTED_GETTER')
          },
        })
        return copy
      },
    },
  ]

  return cases
}

export interface StarterNegativeMutationOutcome {
  readonly id: string
  readonly category: ContractNegativeCategory
  readonly contractRejected: boolean
  readonly validatorRejected: boolean
  readonly validatorThrew: boolean
}

export interface StarterNegativeMutationReport {
  readonly allCaught: boolean
  readonly results: readonly StarterNegativeMutationOutcome[]
}

export function runStarterContractNegativeMutationSuite(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): StarterNegativeMutationReport {
  const cases = buildStarterContractNegativeMutationCases(baseTemplate)
  const results: StarterNegativeMutationOutcome[] = cases.map((entry) => {
    let contractRejected = false
    try {
      contractRejected = !isStarterTemplate(entry.buildCandidate())
    } catch {
      // TypeBox Check accesses properties directly; a hostile throwing getter must still fail closed.
      contractRejected = entry.hostileGetter === true
    }

    let validatorRejected = false
    let validatorThrew = false
    try {
      validatorRejected = !isStarterValidationAccepted(validateStarterTemplate(entry.buildCandidate()))
    } catch {
      validatorThrew = true
      validatorRejected = false
    }

    return {
      id: entry.id,
      category: entry.category,
      contractRejected,
      validatorRejected,
      validatorThrew,
    }
  })

  return {
    allCaught: results.every((r) => r.contractRejected && r.validatorRejected && !r.validatorThrew),
    results,
  }
}

// ============================================================================
// 4. Negative Mutation Suite: Hygiene Leaks & Obfuscation (Synthetic Decoys)
// ============================================================================

export type HygieneDecoyCategory =
  | 'synthetic_uuid'
  | 'synthetic_email'
  | 'windows_path'
  | 'posix_path'
  | 'unc_path'
  | 'historical_code'
  | 'calendar_date'
  | 'obfuscated_historical_code'

export interface StarterHygieneNegativeCase {
  readonly id: string
  readonly category: HygieneDecoyCategory
  readonly expectedIssueCode: StarterTemplateAuditIssueCode
  readonly description: string
  /** Synthetic decoy probe string (CR-001: never real data). */
  readonly syntheticDecoyVector: string
  readonly buildMutatedTemplate: () => StarterTemplate
}

export function buildStarterHygieneNegativeMutationCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly StarterHygieneNegativeCase[] {
  const mutateTitle = (suffix: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    copy.title = `合成诱饵 ${suffix}`
    return copy
  }

  const mutateFirstHint = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    const firstSlot = copy.modules[0]?.fields[0]
    if (!firstSlot) throw new Error('Base template must contain at least one field')
    firstSlot.hint = text
    return copy
  }

  const mutateFirstMethod = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    const firstSlot = copy.modules[0]?.fields[0]
    if (!firstSlot) throw new Error('Base template must contain at least one field')
    firstSlot.definition.method = text
    return copy
  }

  const mutateTableColumnLabel = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    for (const section of copy.modules) {
      for (const field of section.fields) {
        if (field.definition.input.kind === 'table' && field.definition.input.columns[0]) {
          field.definition.input.columns[0].label = text
          return copy
        }
      }
    }
    return mutateTitle(text)
  }

  const mutateSingleOption = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    for (const section of copy.modules) {
      for (const field of section.fields) {
        if (field.definition.input.kind === 'single') {
          field.definition.input.options.push(text)
          return copy
        }
      }
    }
    return mutateTitle(text)
  }

  return [
    {
      id: 'hygiene-synthetic-uuid-title',
      category: 'synthetic_uuid',
      expectedIssueCode: 'FORBIDDEN_UUID',
      description: '标题混入合成 UUID 诱饵被卫生审计拦截',
      syntheticDecoyVector: SYNTHETIC_TEST_IDS.decoyObjectId,
      buildMutatedTemplate: () => mutateTitle(SYNTHETIC_TEST_IDS.decoyObjectId),
    },
    {
      id: 'hygiene-synthetic-email-hint',
      category: 'synthetic_email',
      expectedIssueCode: 'FORBIDDEN_EMAIL',
      description: '字段提示混入合成邮箱诱饵被卫生审计拦截',
      syntheticDecoyVector: 'synthetic.decoy@example.invalid',
      buildMutatedTemplate: () => mutateFirstHint('合成联系 synthetic.decoy@example.invalid'),
    },
    {
      id: 'hygiene-synthetic-email-option',
      category: 'synthetic_email',
      expectedIssueCode: 'FORBIDDEN_EMAIL',
      description: '单选选项混入合成邮箱诱饵被递归卫生审计拦截',
      syntheticDecoyVector: 'decoy.option@example.invalid',
      buildMutatedTemplate: () => mutateSingleOption('decoy.option@example.invalid'),
    },
    {
      id: 'hygiene-windows-path-hint',
      category: 'windows_path',
      expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
      description: '字段提示混入合成 Windows 私有路径被拦截',
      syntheticDecoyVector: 'C:\\synthetic\\decoy\\notebook.csv',
      buildMutatedTemplate: () => mutateFirstHint('示例目录 C:\\synthetic\\decoy\\notebook.csv'),
    },
    {
      id: 'hygiene-posix-path-method',
      category: 'posix_path',
      expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
      description: '字段方法混入合成 POSIX 私有路径被拦截',
      syntheticDecoyVector: '/Users/synthetic-decoy/raw/run.csv',
      buildMutatedTemplate: () => mutateFirstMethod('读取 /Users/synthetic-decoy/raw/run.csv'),
    },
    {
      id: 'hygiene-unc-path-hint',
      category: 'unc_path',
      expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
      description: '字段提示混入合成 UNC 网络共享路径被拦截',
      syntheticDecoyVector: '\\\\synthetic-host\\decoy-share\\raw',
      buildMutatedTemplate: () => mutateFirstHint('共享路径 \\\\synthetic-host\\decoy-share\\raw'),
    },
    {
      id: 'hygiene-historical-code-e018',
      category: 'historical_code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '表格列标题混入历史实验编号诱饵 E-018 被拦截',
      syntheticDecoyVector: 'E-018',
      buildMutatedTemplate: () => mutateTableColumnLabel('参考 E-018 读数'),
    },
    {
      id: 'hygiene-historical-code-l18',
      category: 'historical_code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '字段提示混入历史样品编号诱饵 L-18 被拦截',
      syntheticDecoyVector: 'L-18',
      buildMutatedTemplate: () => mutateFirstHint('沿用 L-18 设定'),
    },
    {
      id: 'hygiene-calendar-date-2026-04-15',
      category: 'calendar_date',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_DATE',
      description: '模板标题混入具体日历日期诱饵 2026-04-15 被拦截',
      syntheticDecoyVector: '2026-04-15',
      buildMutatedTemplate: () => mutateTitle('2026-04-15 批次'),
    },
    {
      id: 'hygiene-obfuscated-splitter-l18',
      category: 'obfuscated_historical_code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '不可见字符 U+034F 拆分混淆的历史编号 L-\\u034F18 被拦截',
      syntheticDecoyVector: 'L-\u034F18',
      buildMutatedTemplate: () => mutateFirstHint('混淆诱饵 L-\u034F18 编号'),
    },
  ]
}

export interface StarterHygieneNegativeOutcome {
  readonly id: string
  readonly category: HygieneDecoyCategory
  readonly expectedIssueCode: StarterTemplateAuditIssueCode
  readonly passedContractShape: boolean
  readonly hygieneIssueCodes: readonly StarterTemplateAuditIssueCode[]
  readonly validatorIssueCodes: readonly StarterTemplateAuditIssueCode[]
  readonly validatorRejected: boolean
}

export interface StarterHygieneNegativeReport {
  readonly allCaught: boolean
  readonly results: readonly StarterHygieneNegativeOutcome[]
}

export function runStarterHygieneNegativeMutationSuite(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): StarterHygieneNegativeReport {
  const cases = buildStarterHygieneNegativeMutationCases(baseTemplate)
  const results = cases.map((entry) => {
    const mutated = entry.buildMutatedTemplate()
    const passedContractShape = isStarterTemplate(mutated)
    const hygieneIssues = auditStarterTemplateHygiene(mutated)
    const validation = validateStarterTemplate(mutated)
    const validatorIssues = readStarterValidationIssues(validation)
    return {
      id: entry.id,
      category: entry.category,
      expectedIssueCode: entry.expectedIssueCode,
      passedContractShape,
      hygieneIssueCodes: hygieneIssues.map((issue) => issue.code),
      validatorIssueCodes: validatorIssues.map((issue) => issue.code),
      validatorRejected: !validation.ok,
    }
  })

  return {
    allCaught: results.every(
      (r) =>
        r.passedContractShape &&
        r.hygieneIssueCodes.includes(r.expectedIssueCode) &&
        r.validatorIssueCodes.includes(r.expectedIssueCode) &&
        r.validatorRejected,
    ),
    results,
  }
}

// ============================================================================
// 5. B01 Real Registration & FieldValue Scenario Helpers
// ============================================================================

export interface RegisteredStarterTemplateBundle {
  readonly template: StarterTemplate
  readonly slotKeys: readonly string[]
  readonly fieldVersions: readonly FieldVersion[]
  readonly fieldsMap: ReadonlyMap<string, FieldVersion>
  readonly pins: readonly TemplatePin[]
  readonly createCommand: WriteTemplate
  readonly templateVersion: TemplateVersion
}

export function registerStarterTemplateInB01(
  template: StarterTemplate,
): RegisteredStarterTemplateBundle {
  const slots = template.modules.flatMap((section) => section.fields)
  const fieldVersions: FieldVersion[] = []
  const fieldsMap = new Map<string, FieldVersion>()
  const pins: TemplatePin[] = []

  for (const slot of slots) {
    const version = defineField(null, 0, slot.definition)
    fieldVersions.push(version)
    fieldsMap.set(version.fieldVersionId, version)
    pins.push({
      key: slot.key,
      fieldId: version.fieldId,
      fieldVersionId: version.fieldVersionId,
      version: version.version,
    })
  }

  const createCommand = buildCreateTemplateCommand(template, pins)
  if (!isWriteTemplate(createCommand)) {
    throw new Error(`buildCreateTemplateCommand produced invalid WriteTemplate for ${template.key}`)
  }
  const templateVersion = defineTemplate(null, createCommand, fieldsMap)

  return {
    template,
    slotKeys: slots.map((s) => s.key),
    fieldVersions,
    fieldsMap,
    pins,
    createCommand,
    templateVersion,
  }
}

type ScalarValue = Exclude<NonNullable<FieldValue['value']>, { kind: 'table' }>

export function buildValidScalarValueForInput(
  input: Exclude<FieldInput, { kind: 'table' }>,
  quantityRaw = '12.50',
): ScalarValue {
  switch (input.kind) {
    case 'text':
      return { kind: 'text', raw: '合成记录说明 🧪' }
    case 'quantity':
      return { kind: 'quantity', raw: quantityRaw, unit: input.unit }
    case 'datetime':
      return { kind: 'datetime', raw: '2026-12-24T08:15:40+08:00' }
    case 'single': {
      const first = input.options[0]
      if (!first) throw new Error('single input must have at least one option')
      return { kind: 'single', raw: first }
    }
    case 'multiple': {
      const first = input.options[0]
      if (!first) throw new Error('multiple input must have at least one option')
      return { kind: 'multiple', raw: [first] }
    }
    case 'reference':
      return {
        kind: 'reference',
        raw: { kind: 'record', id: SYNTHETIC_TEST_IDS.relatedRecordId, version: 1 },
      }
  }
}

export function buildValidFieldValueForVersion(
  fieldVersion: FieldVersion,
  overrides?: {
    readonly status?: FieldValue['status']
    readonly disputed?: boolean
    readonly detection?: FieldValue['detection']
    readonly value?: FieldValue['value']
    readonly subjectRef?: FieldValue['subjectRef']
    readonly runId?: string
    readonly quantityRaw?: string
  },
): FieldValue {
  const { definition, fieldVersionId } = fieldVersion
  let value: FieldValue['value']
  if (overrides && 'value' in overrides) {
    value = overrides.value ?? null
  } else if (definition.input.kind === 'table') {
    const row = definition.input.columns.map((col) => ({
      key: col.key,
      value: buildValidScalarValueForInput(col.input, overrides?.quantityRaw ?? '12.50'),
    }))
    value = { kind: 'table', rows: [row] }
  } else {
    value = buildValidScalarValueForInput(definition.input, overrides?.quantityRaw ?? '12.50')
  }

  return {
    fieldVersionId,
    role: definition.role,
    status: overrides?.status ?? 'confirmed',
    disputed: overrides?.disputed ?? false,
    value,
    evidence: [],
    ...(definition.timepoint !== undefined ? { timepoint: definition.timepoint } : {}),
    ...(definition.reference !== undefined ? { reference: definition.reference } : {}),
    ...(overrides?.detection !== undefined ? { detection: overrides.detection } : {}),
    ...(overrides?.subjectRef !== undefined ? { subjectRef: overrides.subjectRef } : {}),
    ...(overrides?.runId !== undefined ? { runId: overrides.runId } : {}),
  }
}

// ============================================================================
// 6. Removable Template + Unit Evolution (v1 °C -> v2 K -> v3 Removed) + K7
// ============================================================================

export interface TemplateEvolutionAndRemovalScenario {
  readonly v1Template: TemplateVersion
  readonly v2Template: TemplateVersion
  readonly v3Removed: TemplateVersion
  readonly history: readonly [TemplateVersion, TemplateVersion, TemplateVersion]
  readonly fieldsMap: ReadonlyMap<string, FieldVersion>
  readonly evolvedSlotKey: string
  readonly fieldV1Celsius: FieldVersion
  readonly fieldV2Kelvin: FieldVersion
  readonly historicalZeroCelsiusEntry: FieldValue
}

/**
 * Instantiates a built-in B08 starter template (`general_experiment_run`) with a `°C` quantity slot
 * (v1), evolves its unit `°C -> K` via `defineField` + `defineTemplate('revise')` (v2), and removes
 * the template via `defineTemplate('remove')` (v3 tombstone).
 */
export function buildTemplateEvolutionAndRemovalScenario(): TemplateEvolutionAndRemovalScenario {
  const starter = toMutableClone(createGeneralExperimentStarterTemplate())

  // Locate an existing actual/result quantity slot; ensure its v1 unit is '°C' and role is 'actual' or 'result'
  // so both unit preservation and `confirmedQuantity` are proven on the exact built-in template structure.
  let targetModuleIdx = -1
  let targetFieldIdx = -1
  for (let m = 0; m < starter.modules.length; m += 1) {
    const mod = starter.modules[m]
    if (!mod) continue
    for (let f = 0; f < mod.fields.length; f += 1) {
      const fld = mod.fields[f]
      if (
        fld &&
        fld.definition.input.kind === 'quantity' &&
        (fld.definition.role === 'actual' || fld.definition.role === 'result')
      ) {
        targetModuleIdx = m
        targetFieldIdx = f
        if (fld.definition.input.unit === '°C') break
      }
    }
    if (
      targetModuleIdx >= 0 &&
      targetFieldIdx >= 0 &&
      starter.modules[targetModuleIdx]?.fields[targetFieldIdx]?.definition.input.kind === 'quantity' &&
      (starter.modules[targetModuleIdx]!.fields[targetFieldIdx]!.definition.input as { unit: string }).unit === '°C'
    ) {
      break
    }
  }

  if (targetModuleIdx < 0 || targetFieldIdx < 0) {
    // Fallback: pick first quantity slot on the built-in template and adapt its role to actual + °C
    for (let m = 0; m < starter.modules.length; m += 1) {
      const mod = starter.modules[m]
      if (!mod) continue
      for (let f = 0; f < mod.fields.length; f += 1) {
        const fld = mod.fields[f]
        if (fld && fld.definition.input.kind === 'quantity') {
          targetModuleIdx = m
          targetFieldIdx = f
          break
        }
      }
      if (targetModuleIdx >= 0) break
    }
  }

  if (targetModuleIdx < 0 || targetFieldIdx < 0) {
    throw new Error('general_experiment_run starter must contain a quantity field')
  }

  const targetSlot = starter.modules[targetModuleIdx]!.fields[targetFieldIdx]!
  if (targetSlot.definition.role !== 'actual' && targetSlot.definition.role !== 'result') {
    targetSlot.definition.role = 'actual'
  }
  targetSlot.definition.input = { kind: 'quantity', unit: '°C' }

  const v1Bundle = registerStarterTemplateInB01(starter)
  const slotFlatIndex = v1Bundle.slotKeys.indexOf(targetSlot.key)
  if (slotFlatIndex < 0) throw new Error('Target quantity slot not found in registered pins')

  const fieldV1Celsius = v1Bundle.fieldVersions[slotFlatIndex]!
  const kelvinDef: ContractFieldDefinition = {
    ...fieldV1Celsius.definition,
    input: { kind: 'quantity', unit: 'K' },
  }
  const fieldV2Kelvin = defineField(fieldV1Celsius, 1, kelvinDef)

  const fieldsMap = new Map(v1Bundle.fieldsMap)
  fieldsMap.set(fieldV2Kelvin.fieldVersionId, fieldV2Kelvin)

  const v2Content = toMutableClone(starter)
  v2Content.modules[targetModuleIdx]!.fields[targetFieldIdx]!.definition = structuredClone(kelvinDef)
  const v2Pins: TemplatePin[] = v1Bundle.pins.map((pin, idx) =>
    idx === slotFlatIndex
      ? {
          key: pin.key,
          fieldId: fieldV2Kelvin.fieldId,
          fieldVersionId: fieldV2Kelvin.fieldVersionId,
          version: fieldV2Kelvin.version,
        }
      : { ...pin },
  )

  const v2Template = defineTemplate(
    v1Bundle.templateVersion,
    {
      action: 'revise',
      templateId: v1Bundle.templateVersion.templateId,
      baseVersion: 1,
      content: v2Content,
      pins: v2Pins,
    },
    fieldsMap,
  )

  const v3Removed = defineTemplate(
    v2Template,
    {
      action: 'remove',
      templateId: v1Bundle.templateVersion.templateId,
      baseVersion: 2,
    },
    fieldsMap,
  )

  const historicalZeroCelsiusEntry = buildValidFieldValueForVersion(fieldV1Celsius, {
    status: 'confirmed',
    disputed: false,
    detection: 'quantified',
    quantityRaw: '0.00',
  })

  return {
    v1Template: v1Bundle.templateVersion,
    v2Template,
    v3Removed,
    history: [v1Bundle.templateVersion, v2Template, v3Removed],
    fieldsMap,
    evolvedSlotKey: targetSlot.key,
    fieldV1Celsius,
    fieldV2Kelvin,
    historicalZeroCelsiusEntry,
  }
}

export interface K7TemplateRestoreInventoryScenario {
  readonly inventory: Inventory
  readonly v1Template: TemplateVersion
  readonly v2Removed: TemplateVersion
  readonly alternateFieldVersionId: string
}

/**
 * Builds a self-contained K7 restore `Inventory` using a real B08 built-in template history
 * (`v1` created from `general_experiment_run` + `v2` removed tombstone) plus a second field
 * revision so pin-substitution tampering can be exercised against `reconcileRestoreEvidence`.
 */
export function buildK7TemplateRestoreInventoryScenario(
  starter: StarterTemplate = createGeneralExperimentStarterTemplate(),
): K7TemplateRestoreInventoryScenario {
  const registered = registerStarterTemplateInB01(starter)
  const firstField = registered.fieldVersions[0]
  if (!firstField) {
    throw new Error('K7 restore scenario requires a starter template with at least one field')
  }

  // Create a v2 revision of the first field (display label tweak) so the inventory has an
  // alternate valid fieldVersionId available for the pin-tamper test.
  const firstFieldV2 = defineField(firstField, 1, {
    ...firstField.definition,
    label: `${firstField.definition.label}（修订）`,
  })

  const v2Removed = defineTemplate(
    registered.templateVersion,
    {
      action: 'remove',
      templateId: registered.templateVersion.templateId,
      baseVersion: 1,
    },
    registered.fieldsMap,
  )

  const authorId = randomUUID()
  const allFieldVersions: FieldVersion[] = []
  for (const fv of registered.fieldVersions) {
    allFieldVersions.push(fv)
    if (fv.fieldId === firstField.fieldId) {
      allFieldVersions.push(firstFieldV2)
    }
  }

  const inventory: Inventory = {
    sources: { heads: [], versions: [], files: [] },
    records: { heads: [], revisions: [] },
    folders: [],
    workflows: [],
    fields: allFieldVersions.map((snapshot, idx) => ({
      snapshot,
      authorId,
      operationId: randomUUID(),
      committedAt: `2026-12-24T11:59:29.${String(1000 + idx).padStart(6, '0')}Z`,
    })),
    templates: [
      {
        snapshot: registered.templateVersion,
        authorId,
        operationId: randomUUID(),
        committedAt: SYNTHETIC_TIMESTAMPS.committedV1,
      },
      {
        snapshot: v2Removed,
        authorId,
        operationId: randomUUID(),
        committedAt: SYNTHETIC_TIMESTAMPS.committedV2,
      },
    ],
  }

  return {
    inventory,
    v1Template: registered.templateVersion,
    v2Removed,
    alternateFieldVersionId: firstFieldV2.fieldVersionId,
  }
}

// ============================================================================
// 7. Zero-Sample Template & B01 `preparePlan` Whitelist Copy Scenario (AC13)
// ============================================================================

export type UnsafeProposalKind =
  | 'actual'
  | 'result'
  | 'planned_text'
  | 'planned_datetime'
  | 'planned_reference'
  | 'planned_table'
  | 'disputed_planned'
  | 'subject_ref_planned'

export interface NoSamplePreparePlanScenario {
  readonly starter: StarterTemplate
  readonly sourceRecord: RecordDetail
  readonly historicalFields: readonly HistoricalField[]
  readonly safeProposedIds: {
    readonly plannedZeroQuantityId: string
    readonly plannedSingleId: string
    readonly plannedMultipleId: string
  }
  readonly unsafeProposedIds: Readonly<Record<UnsafeProposalKind, string>>
  readonly expectedProposedZeroRaw: '0.00'
  readonly expectedProposedZeroUnit: string
  readonly expectedProposedSingleValue: string
  readonly expectedProposedMultipleValues: readonly string[]
  readonly forbiddenLeakMarkers: readonly string[]
}

export type ExpectedPreparedProposedValue =
  | { readonly kind: 'quantity'; readonly raw: string; readonly unit: string }
  | { readonly kind: 'single'; readonly raw: string }
  | { readonly kind: 'multiple'; readonly raw: readonly string[] }

export interface ExpectedPreparedPlanSlot {
  readonly fieldVersionId: string
  readonly proposed?: ExpectedPreparedProposedValue | undefined
}

export interface ExpectedPreparedPlan {
  readonly from: {
    readonly recordId: string
    readonly revisionId: string
    readonly version: number
  }
  readonly record: {
    readonly kind: 'plan'
    readonly execution: 'planned'
    readonly relatedIds: readonly [string]
  }
  readonly fields: readonly ExpectedPreparedPlanSlot[]
  readonly forbiddenLeakMarkers: readonly string[]
}

/**
 * Recursively collects every raw unescaped string (both own string keys and string values)
 * across an arbitrary object/array tree with cycle protection.
 */
export function collectAllStringsInTree(value: unknown): readonly string[] {
  const strings: string[] = []
  const seen = new Set<object>()

  const visit = (node: unknown): void => {
    if (typeof node === 'string') {
      strings.push(node)
      return
    }
    if (node === null || typeof node !== 'object') {
      return
    }
    if (seen.has(node)) {
      return
    }
    seen.add(node)

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i])
      }
      for (const ownKey of Reflect.ownKeys(node)) {
        if (typeof ownKey === 'string' && ownKey !== 'length' && !/^(?:0|[1-9]\d*)$/.test(ownKey)) {
          strings.push(ownKey)
          visit((node as unknown as Record<string, unknown>)[ownKey])
        }
      }
      return
    }

    for (const ownKey of Reflect.ownKeys(node)) {
      if (typeof ownKey === 'string') {
        strings.push(ownKey)
        visit((node as Record<string, unknown>)[ownKey])
      }
    }
  }

  visit(value)
  return strings
}

/**
 * Verifies that `output` leaks neither the raw JS string nor the JSON-escaped form of
 * `injectedPayload` (including raw `\u0000` and escaped `\\u0000` whenever the payload
 * contains a NUL character).
 */
export function assertNoInjectedPayload(
  output: unknown,
  injectedPayload: string,
  label: string,
): void {
  if (injectedPayload.length === 0) {
    throw new Error(`[${label}] injectedPayload must be non-empty`)
  }
  const hasNul = injectedPayload.includes('\u0000')
  const rawStrings = collectAllStringsInTree(output)
  for (const str of rawStrings) {
    if (str.includes(injectedPayload)) {
      throw new Error(
        `[${label}] Detected raw leaked payload ${JSON.stringify(injectedPayload)} in ${JSON.stringify(str)}`,
      )
    }
    if (hasNul && str.includes('\u0000')) {
      throw new Error(
        `[${label}] Detected raw NUL character (\\u0000) in ${JSON.stringify(str)}`,
      )
    }
  }

  let serialized: string | undefined
  try {
    serialized = JSON.stringify(output)
  } catch {
    serialized = undefined
  }
  if (typeof serialized === 'string') {
    const escapedPayload = JSON.stringify(injectedPayload).slice(1, -1)
    if (serialized.includes(escapedPayload)) {
      throw new Error(
        `[${label}] Detected JSON-escaped leaked payload ${escapedPayload}`,
      )
    }
    if (hasNul && serialized.includes('\\u0000')) {
      throw new Error(`[${label}] Detected JSON-escaped NUL sequence (\\\\u0000)`)
    }
  }
}

function assertClosedPlainObjectKeys(
  value: unknown,
  expectedSortedKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`[${label}] Expected plain object`)
  }
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`[${label}] Expected plain object prototype (Object.prototype or null)`)
  }
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.some((k) => typeof k !== 'string')) {
    throw new Error(`[${label}] Unexpected symbol own key`)
  }
  const sorted = (ownKeys as string[]).slice().sort()
  if (
    sorted.length !== expectedSortedKeys.length ||
    sorted.some((key, index) => key !== expectedSortedKeys[index])
  ) {
    throw new Error(
      `[${label}] Closed own keys mismatch: expected [${expectedSortedKeys.join(', ')}], got [${sorted.join(', ')}]`,
    )
  }
  for (const key of sorted) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!desc || !desc.enumerable) {
      throw new Error(`[${label}] Own key "${key}" must be enumerable`)
    }
  }
  return value as Record<string, unknown>
}

function assertClosedArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`[${label}] Expected array`)
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`[${label}] Expected plain Array.prototype`)
  }
  for (const ownKey of Reflect.ownKeys(value)) {
    if (typeof ownKey !== 'string') {
      throw new Error(`[${label}] Unexpected symbol key on array`)
    }
    if (ownKey !== 'length' && !/^(?:0|[1-9]\d*)$/.test(ownKey)) {
      throw new Error(`[${label}] Unexpected extra property "${ownKey}" on array`)
    }
    if (ownKey !== 'length') {
      const idx = Number(ownKey)
      if (!Number.isInteger(idx) || idx < 0 || idx >= value.length) {
        throw new Error(`[${label}] Out-of-bounds index property "${ownKey}" on array`)
      }
    }
  }
  for (let i = 0; i < value.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i))
    if (!desc || !desc.enumerable) {
      throw new Error(`[${label}] Sparse or non-enumerable element at index ${i}`)
    }
  }
  return value
}

/**
 * Strictly validates `preparePlan` output against closed object keys, exact `from`/`record`
 * values, exact per-slot `fieldVersionId` identity and order, exact `proposed` structure/values,
 * and zero leakage of any forbidden historical markers (raw + JSON-escaped).
 */
export function assertPreparedPlanStrict(plan: unknown, expected: ExpectedPreparedPlan): void {
  const root = assertClosedPlainObjectKeys(plan, ['fields', 'from', 'record'], 'plan')

  const from = assertClosedPlainObjectKeys(root.from, ['recordId', 'revisionId', 'version'], 'plan.from')
  if (
    from.recordId !== expected.from.recordId ||
    from.revisionId !== expected.from.revisionId ||
    from.version !== expected.from.version
  ) {
    throw new Error(
      `[plan.from] Value mismatch: expected ${JSON.stringify(expected.from)}, got ${JSON.stringify(from)}`,
    )
  }

  const record = assertClosedPlainObjectKeys(
    root.record,
    ['execution', 'kind', 'relatedIds'],
    'plan.record',
  )
  if (record.kind !== expected.record.kind || record.execution !== expected.record.execution) {
    throw new Error(
      `[plan.record] Value mismatch: expected kind=${expected.record.kind}/execution=${expected.record.execution}, got kind=${String(record.kind)}/execution=${String(record.execution)}`,
    )
  }
  const relatedIds = assertClosedArray(record.relatedIds, 'plan.record.relatedIds')
  if (relatedIds.length !== expected.record.relatedIds.length) {
    throw new Error(
      `[plan.record.relatedIds] Length mismatch: expected ${expected.record.relatedIds.length}, got ${relatedIds.length}`,
    )
  }
  for (let i = 0; i < expected.record.relatedIds.length; i += 1) {
    if (relatedIds[i] !== expected.record.relatedIds[i]) {
      throw new Error(
        `[plan.record.relatedIds[${i}]] Value mismatch: expected ${JSON.stringify(expected.record.relatedIds[i])}, got ${JSON.stringify(relatedIds[i])}`,
      )
    }
  }

  const fields = assertClosedArray(root.fields, 'plan.fields')
  if (fields.length !== expected.fields.length) {
    throw new Error(
      `[plan.fields] Length mismatch: expected ${expected.fields.length}, got ${fields.length}`,
    )
  }

  for (let i = 0; i < expected.fields.length; i += 1) {
    const expSlot = expected.fields[i]!
    const slotLabel = `plan.fields[${i}]`
    const expectedSlotKeys =
      expSlot.proposed === undefined ? ['fieldVersionId'] : ['fieldVersionId', 'proposed']
    const slot = assertClosedPlainObjectKeys(fields[i], expectedSlotKeys, slotLabel)

    if (slot.fieldVersionId !== expSlot.fieldVersionId) {
      throw new Error(
        `[${slotLabel}.fieldVersionId] Identity/order mismatch: expected ${expSlot.fieldVersionId}, got ${String(slot.fieldVersionId)}`,
      )
    }

    if (expSlot.proposed !== undefined) {
      const propLabel = `${slotLabel}.proposed`
      if (expSlot.proposed.kind === 'quantity') {
        const proposed = assertClosedPlainObjectKeys(slot.proposed, ['kind', 'raw', 'unit'], propLabel)
        if (
          proposed.kind !== 'quantity' ||
          proposed.raw !== expSlot.proposed.raw ||
          proposed.unit !== expSlot.proposed.unit
        ) {
          throw new Error(
            `[${propLabel}] Quantity mismatch: expected ${JSON.stringify(expSlot.proposed)}, got ${JSON.stringify(proposed)}`,
          )
        }
      } else if (expSlot.proposed.kind === 'single') {
        const proposed = assertClosedPlainObjectKeys(slot.proposed, ['kind', 'raw'], propLabel)
        if (proposed.kind !== 'single' || proposed.raw !== expSlot.proposed.raw) {
          throw new Error(
            `[${propLabel}] Single mismatch: expected ${JSON.stringify(expSlot.proposed)}, got ${JSON.stringify(proposed)}`,
          )
        }
      } else {
        const proposed = assertClosedPlainObjectKeys(slot.proposed, ['kind', 'raw'], propLabel)
        if (proposed.kind !== 'multiple') {
          throw new Error(`[${propLabel}] Expected kind "multiple", got ${String(proposed.kind)}`)
        }
        const rawArr = assertClosedArray(proposed.raw, `${propLabel}.raw`)
        if (rawArr.length !== expSlot.proposed.raw.length) {
          throw new Error(
            `[${propLabel}.raw] Length mismatch: expected ${expSlot.proposed.raw.length}, got ${rawArr.length}`,
          )
        }
        for (let j = 0; j < expSlot.proposed.raw.length; j += 1) {
          if (rawArr[j] !== expSlot.proposed.raw[j]) {
            throw new Error(
              `[${propLabel}.raw[${j}]] Multiple mismatch: expected ${JSON.stringify(expSlot.proposed.raw[j])}, got ${JSON.stringify(rawArr[j])}`,
            )
          }
        }
      }
    }
  }

  for (const marker of expected.forbiddenLeakMarkers) {
    assertNoInjectedPayload(plan, marker, `plan-forbidden-marker:${marker}`)
  }
}

export function buildNoSamplePreparePlanScenario(): NoSamplePreparePlanScenario {
  const starter = createComputationalNoSampleStarterTemplate()
  const registered = registerStarterTemplateInB01(starter)

  const historicalFields: HistoricalField[] = []
  let plannedZeroQuantityId: string | undefined
  let plannedZeroQuantityUnit: string | undefined
  let plannedSingleId: string | undefined
  let plannedSingleValue: string | undefined
  let plannedMultipleId: string | undefined
  let plannedMultipleValues: readonly string[] | undefined

  let hasActualQuantity = false
  let hasResultQuantity = false
  const distinctHistoricalMarkers = new Set<string>([
    'SYNTHETIC_OLD_RUN_BODY_MUST_NOT_COPY',
    'SYNTHETIC_OLD_PLAN_SECTION',
    'SYNTHETIC_OLD_ACTUAL_RESULT_99.9',
    'SYNTHETIC_HISTORICAL_TEXT_ONLY_ON_OLD_RUN',
    SYNTHETIC_TEST_IDS.sourceId,
    SYNTHETIC_TEST_IDS.runId,
    SYNTHETIC_TEST_IDS.relatedRecordId,
    '-128.45',
    '42.80',
    '0.50',
    '300.0',
    '12.50',
  ])

  const unsafeIds: Partial<Record<UnsafeProposalKind, string>> = {}

  const addSyntheticBoundField = (
    definition: ContractFieldDefinition,
    entryOverrides?: Parameters<typeof buildValidFieldValueForVersion>[1],
  ): FieldVersion => {
    const fv = defineField(null, 0, definition)
    const entry = buildValidFieldValueForVersion(fv, entryOverrides)
    historicalFields.push({ version: fv, entry })
    return fv
  }

  // First bind all fields from the real `computational_simulation_nosample` built-in starter
  // with distinctive, genuinely populated raw values on every non-whitelisted slot.
  for (const fv of registered.fieldVersions) {
    const { role, input } = fv.definition
    if (role === 'planned' && input.kind === 'quantity' && !plannedZeroQuantityId) {
      plannedZeroQuantityId = fv.fieldVersionId
      plannedZeroQuantityUnit = input.unit
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          quantityRaw: '0.00',
        }),
      })
      continue
    }
    if (role === 'planned' && input.kind === 'single' && !plannedSingleId) {
      plannedSingleId = fv.fieldVersionId
      plannedSingleValue = input.options[0]!
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, { status: 'confirmed', disputed: false }),
      })
      continue
    }
    if (role === 'planned' && input.kind === 'multiple' && !plannedMultipleId) {
      plannedMultipleId = fv.fieldVersionId
      plannedMultipleValues = [input.options[0]!]
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, { status: 'confirmed', disputed: false }),
      })
      continue
    }

    if (role === 'actual' && input.kind === 'quantity') {
      hasActualQuantity = true
      if (!unsafeIds.actual) {
        unsafeIds.actual = fv.fieldVersionId
      }
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          quantityRaw: '42.80',
        }),
      })
      continue
    }

    if (role === 'actual' && input.kind === 'datetime') {
      const actualDatetimeRaw = '2026-12-20T14:25:36+08:00'
      distinctHistoricalMarkers.add(actualDatetimeRaw)
      if (!unsafeIds.actual) {
        unsafeIds.actual = fv.fieldVersionId
      }
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          value: { kind: 'datetime', raw: actualDatetimeRaw },
        }),
      })
      continue
    }

    if (role === 'result' && input.kind === 'quantity') {
      hasResultQuantity = true
      if (!unsafeIds.result) {
        unsafeIds.result = fv.fieldVersionId
      }
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          quantityRaw: '-128.45',
        }),
      })
      continue
    }

    if (role === 'hypothesis' && input.kind === 'text') {
      const hypothesisRaw = 'SYNTHETIC_HISTORICAL_HYPOTHESIS_TEXT'
      distinctHistoricalMarkers.add(hypothesisRaw)
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          value: { kind: 'text', raw: hypothesisRaw },
        }),
      })
      continue
    }

    if (role === 'result' && input.kind === 'table') {
      const tableTextMarker = 'SYNTHETIC_RESULT_TABLE_CASE_01'
      const tableQtyMarker = '-64.25'
      distinctHistoricalMarkers.add(tableTextMarker)
      distinctHistoricalMarkers.add(tableQtyMarker)
      const row = input.columns.map((col) => {
        if (col.input.kind === 'text') {
          return { key: col.key, value: { kind: 'text' as const, raw: tableTextMarker } }
        }
        if (col.input.kind === 'quantity') {
          return {
            key: col.key,
            value: { kind: 'quantity' as const, raw: tableQtyMarker, unit: col.input.unit },
          }
        }
        return { key: col.key, value: buildValidScalarValueForInput(col.input, tableQtyMarker) }
      })
      if (!unsafeIds.result) {
        unsafeIds.result = fv.fieldVersionId
      }
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          value: { kind: 'table', rows: [row] },
        }),
      })
      continue
    }

    if (role === 'actual' && !unsafeIds.actual) {
      unsafeIds.actual = fv.fieldVersionId
    } else if (role === 'result' && !unsafeIds.result) {
      unsafeIds.result = fv.fieldVersionId
    } else if (role === 'planned' && input.kind === 'text' && !unsafeIds.planned_text) {
      unsafeIds.planned_text = fv.fieldVersionId
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          value: { kind: 'text', raw: 'SYNTHETIC_HISTORICAL_TEXT_ONLY_ON_OLD_RUN' },
        }),
      })
      continue
    } else if (role === 'planned' && input.kind === 'datetime' && !unsafeIds.planned_datetime) {
      const plannedDatetimeRaw = '2026-12-21T09:15:30+08:00'
      distinctHistoricalMarkers.add(plannedDatetimeRaw)
      unsafeIds.planned_datetime = fv.fieldVersionId
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          value: { kind: 'datetime', raw: plannedDatetimeRaw },
        }),
      })
      continue
    } else if (role === 'planned' && input.kind === 'reference' && !unsafeIds.planned_reference) {
      unsafeIds.planned_reference = fv.fieldVersionId
    } else if (role === 'planned' && input.kind === 'table' && !unsafeIds.planned_table) {
      unsafeIds.planned_table = fv.fieldVersionId
      historicalFields.push({
        version: fv,
        entry: buildValidFieldValueForVersion(fv, {
          status: 'confirmed',
          disputed: false,
          quantityRaw: '12.50',
        }),
      })
      continue
    }

    historicalFields.push({
      version: fv,
      entry: buildValidFieldValueForVersion(fv, { status: 'confirmed', disputed: false }),
    })
  }

  // Ensure every single whitelist and unsafe-proposal category is represented on the record,
  // including explicit `actual` quantity ('42.80') and `result` quantity ('-128.45').
  if (!plannedZeroQuantityId || !plannedZeroQuantityUnit) {
    const fv = addSyntheticBoundField(
      {
        label: '拟定收敛容差',
        meaning: '计算收敛阈值',
        subject: '数值求解器',
        method: '参数预设',
        role: 'planned',
        input: { kind: 'quantity', unit: 'eV' },
      },
      { status: 'confirmed', disputed: false, quantityRaw: '0.00' },
    )
    plannedZeroQuantityId = fv.fieldVersionId
    plannedZeroQuantityUnit = 'eV'
  }

  if (!plannedSingleId || !plannedSingleValue) {
    const fv = addSyntheticBoundField(
      {
        label: '拟定积分网格',
        meaning: '离散网格方案',
        subject: '计算域',
        method: '单选预设',
        role: 'planned',
        input: { kind: 'single', options: ['粗网格', '细网格'] },
      },
      { status: 'confirmed', disputed: false },
    )
    plannedSingleId = fv.fieldVersionId
    plannedSingleValue = '粗网格'
  }

  if (!plannedMultipleId || !plannedMultipleValues) {
    const fv = addSyntheticBoundField(
      {
        label: '拟定边界条件',
        meaning: '求解边界组合',
        subject: '计算域',
        method: '多选预设',
        role: 'planned',
        input: { kind: 'multiple', options: ['周期边界', '绝热边界'] },
      },
      { status: 'confirmed', disputed: false },
    )
    plannedMultipleId = fv.fieldVersionId
    plannedMultipleValues = ['周期边界']
  }

  if (!hasActualQuantity) {
    const actualQty = addSyntheticBoundField(
      {
        label: '实测耗时',
        meaning: '实际求解耗时',
        subject: '数值作业',
        method: '作业统计',
        role: 'actual',
        input: { kind: 'quantity', unit: 's' },
      },
      { status: 'confirmed', disputed: false, quantityRaw: '42.80' },
    )
    if (!unsafeIds.actual) {
      unsafeIds.actual = actualQty.fieldVersionId
    }
  }

  if (!hasResultQuantity) {
    const resultQty = addSyntheticBoundField(
      {
        label: '结果能量',
        meaning: '最终总能量',
        subject: '数值体系',
        method: '后处理提取',
        role: 'result',
        input: { kind: 'quantity', unit: 'eV' },
      },
      { status: 'confirmed', disputed: false, quantityRaw: '-128.45' },
    )
    if (!unsafeIds.result) {
      unsafeIds.result = resultQty.fieldVersionId
    }
  }

  if (!unsafeIds.planned_text) {
    unsafeIds.planned_text = addSyntheticBoundField(
      {
        label: '拟定文字备注',
        meaning: '自由备注文本',
        subject: '数值作业',
        method: '手工输入',
        role: 'planned',
        input: { kind: 'text' },
      },
      {
        status: 'confirmed',
        disputed: false,
        value: { kind: 'text', raw: 'SYNTHETIC_HISTORICAL_TEXT_ONLY_ON_OLD_RUN' },
      },
    ).fieldVersionId
  }

  if (!unsafeIds.planned_datetime) {
    const plannedDatetimeRaw = '2026-12-21T09:15:30+08:00'
    distinctHistoricalMarkers.add(plannedDatetimeRaw)
    unsafeIds.planned_datetime = addSyntheticBoundField(
      {
        label: '拟定提交时刻',
        meaning: '历史计划时刻',
        subject: '数值作业',
        method: '时间选择',
        role: 'planned',
        input: { kind: 'datetime' },
      },
      {
        status: 'confirmed',
        disputed: false,
        value: { kind: 'datetime', raw: plannedDatetimeRaw },
      },
    ).fieldVersionId
  }

  if (!unsafeIds.planned_reference) {
    unsafeIds.planned_reference = addSyntheticBoundField(
      {
        label: '拟定关联对象',
        meaning: '引用旧版对象',
        subject: '数值作业',
        method: '对象选择',
        role: 'planned',
        input: { kind: 'reference' },
      },
      { status: 'confirmed', disputed: false },
    ).fieldVersionId
  }

  if (!unsafeIds.planned_table) {
    const plannedTableStage = 'SYNTHETIC_PLANNED_TABLE_STAGE_01'
    distinctHistoricalMarkers.add(plannedTableStage)
    unsafeIds.planned_table = addSyntheticBoundField(
      {
        label: '拟定参数表',
        meaning: '逐阶段设定表',
        subject: '数值作业',
        method: '表格录入',
        role: 'planned',
        input: {
          kind: 'table',
          columns: [
            { key: 'stage', label: '阶段', input: { kind: 'text' } },
            { key: 'step_size', label: '步长', input: { kind: 'quantity', unit: 'fs' } },
          ],
        },
      },
      {
        status: 'confirmed',
        disputed: false,
        value: {
          kind: 'table',
          rows: [
            [
              { key: 'stage', value: { kind: 'text', raw: plannedTableStage } },
              { key: 'step_size', value: { kind: 'quantity', raw: '12.50', unit: 'fs' } },
            ],
          ],
        },
      },
    ).fieldVersionId
  }

  unsafeIds.disputed_planned = addSyntheticBoundField(
    {
      label: '存在争议的拟定步长',
      meaning: '争议时间步长',
      subject: '积分器',
      method: '参数预设',
      role: 'planned',
      input: { kind: 'quantity', unit: 'fs' },
    },
    { status: 'confirmed', disputed: true, quantityRaw: '0.50' },
  ).fieldVersionId

  unsafeIds.subject_ref_planned = addSyntheticBoundField(
    {
      label: '绑定主体的拟定参数',
      meaning: '带主体的预设参数',
      subject: '数值任务',
      method: '参数预设',
      role: 'planned',
      input: { kind: 'quantity', unit: 'K' },
    },
    {
      status: 'confirmed',
      disputed: false,
      quantityRaw: '300.0',
      subjectRef: { kind: 'record', id: SYNTHETIC_TEST_IDS.relatedRecordId, version: 1 },
    },
  ).fieldVersionId

  const sourceRecord: RecordDetail = {
    recordId: SYNTHETIC_TEST_IDS.recordId,
    version: 2,
    revisionId: SYNTHETIC_TEST_IDS.revisionId,
    runId: SYNTHETIC_TEST_IDS.runId,
    kind: 'experiment',
    body: 'SYNTHETIC_OLD_RUN_BODY_MUST_NOT_COPY',
    sourceRefs: [{ sourceId: SYNTHETIC_TEST_IDS.sourceId, version: 1 }],
    occurred: {
      localDate: '2026-12-20',
      localTime: '09:30:00',
      zone: '+08:00',
      precision: 'second',
    },
    execution: 'ended',
    sections: {
      plan: 'SYNTHETIC_OLD_PLAN_SECTION',
      result: 'SYNTHETIC_OLD_ACTUAL_RESULT_99.9',
    },
    relatedIds: [SYNTHETIC_TEST_IDS.relatedRecordId],
    filing: 'archived',
    createdAt: SYNTHETIC_TIMESTAMPS.createdAt,
    modifiedAt: SYNTHETIC_TIMESTAMPS.modifiedAt,
    events: [],
    mergedInto: null,
    mergedIds: [],
  }

  return {
    starter,
    sourceRecord,
    historicalFields,
    safeProposedIds: {
      plannedZeroQuantityId,
      plannedSingleId,
      plannedMultipleId,
    },
    unsafeProposedIds: unsafeIds as Readonly<Record<UnsafeProposalKind, string>>,
    expectedProposedZeroRaw: '0.00',
    expectedProposedZeroUnit: plannedZeroQuantityUnit,
    expectedProposedSingleValue: plannedSingleValue,
    expectedProposedMultipleValues: plannedMultipleValues,
    forbiddenLeakMarkers: Array.from(distinctHistoricalMarkers),
  }
}

// ============================================================================
// 8. Synthetic Record & RecordBindings Helpers (B01 + B03 Wiring)
// ============================================================================

export function buildSyntheticRecordDetailForBindings(): RecordDetail {
  return {
    recordId: SYNTHETIC_TEST_IDS.recordId,
    version: 1,
    revisionId: SYNTHETIC_TEST_IDS.revisionId,
    kind: 'experiment',
    body: '',
    sourceRefs: [],
    occurred: { localDate: null, precision: 'unknown' },
    execution: 'draft',
    sections: {},
    relatedIds: [],
    filing: 'unfiled',
    createdAt: SYNTHETIC_TIMESTAMPS.createdAt,
    modifiedAt: SYNTHETIC_TIMESTAMPS.createdAt,
    events: [],
    mergedInto: null,
    mergedIds: [],
  }
}

export function buildRecordBindingsFromTemplateVersion(
  templateVersion: TemplateVersion,
  extraTemporaryField?: FieldVersion,
): RecordBindings {
  const fields: RecordBindings['fields'] = templateVersion.pins.map((pin) => ({
    fieldVersionId: pin.fieldVersionId,
  }))
  if (extraTemporaryField) {
    fields.push({ fieldVersionId: extraTemporaryField.fieldVersionId })
  }
  return {
    template: {
      templateId: templateVersion.templateId,
      version: templateVersion.version,
    },
    fields,
  }
}

export function listExpectedBuiltInStarterKeys(): readonly StarterTemplateKey[] {
  return BUILT_IN_STARTER_TEMPLATE_KEYS
}

// ============================================================================
// 9. Round-2 Adversarial Hardening Regressions (P2-2, TOCTOU, Hostile, Hygiene)
// ============================================================================

export interface PhysicalSampleScannerCase {
  readonly id: string
  readonly expectedPathFragment: string
  readonly buildTemplate: () => StarterTemplate
}

/**
 * Positive-detection cases proving `scanForPhysicalSampleTerms` inspects single/multiple
 * options, quantity units, and table column keys/units/options with zero blind spots.
 */
export function buildPhysicalSampleScannerCoverageCases(): readonly PhysicalSampleScannerCase[] {
  const baseZeroSample = (): Mutable<StarterTemplate> =>
    toMutableClone(createComputationalNoSampleStarterTemplate())

  return [
    {
      id: 'scanner-single-option-sample-term',
      expectedPathFragment: '.options[',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const single = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'single')
        if (!single || single.definition.input.kind !== 'single') {
          throw new Error('Expected single field on computational_simulation_nosample')
        }
        single.definition.input.options.push('样品前置模式')
        return copy
      },
    },
    {
      id: 'scanner-multiple-option-sample-term',
      expectedPathFragment: '.options[',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const multi = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'multiple')
        if (!multi || multi.definition.input.kind !== 'multiple') {
          throw new Error('Expected multiple field on computational_simulation_nosample')
        }
        multi.definition.input.options.push('分装标记')
        return copy
      },
    },
    {
      id: 'scanner-quantity-unit-sample-term',
      expectedPathFragment: '.unit=',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const qty = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'quantity')
        if (!qty || qty.definition.input.kind !== 'quantity') {
          throw new Error('Expected quantity field on computational_simulation_nosample')
        }
        qty.definition.input.unit = 'mg/sample'
        return copy
      },
    },
    {
      id: 'scanner-table-column-key-sample-term',
      expectedPathFragment: '.columns.sample_id.key=',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const tbl = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'table')
        if (!tbl || tbl.definition.input.kind !== 'table') {
          throw new Error('Expected table field on computational_simulation_nosample')
        }
        tbl.definition.input.columns.push({
          key: 'sample_id',
          label: '标记列',
          input: { kind: 'text' },
        })
        return copy
      },
    },
    {
      id: 'scanner-table-column-unit-sample-term',
      expectedPathFragment: '.columns.mass_per_tube.unit=',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const tbl = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'table')
        if (!tbl || tbl.definition.input.kind !== 'table') {
          throw new Error('Expected table field on computational_simulation_nosample')
        }
        tbl.definition.input.columns.push({
          key: 'mass_per_tube',
          label: '单管净量',
          input: { kind: 'quantity', unit: 'mg/样品' },
        })
        return copy
      },
    },
    {
      id: 'scanner-table-column-option-sample-term',
      expectedPathFragment: '.columns.handling_choice.options[',
      buildTemplate: () => {
        const copy = baseZeroSample()
        const tbl = copy.modules
          .flatMap((m) => m.fields)
          .find((f) => f.definition.input.kind === 'table')
        if (!tbl || tbl.definition.input.kind !== 'table') {
          throw new Error('Expected table field on computational_simulation_nosample')
        }
        tbl.definition.input.columns.push({
          key: 'handling_choice',
          label: '处理列',
          input: { kind: 'single', options: ['常规', '制样留存'] },
        })
        return copy
      },
    },
    {
      id: 'scanner-underscore-field-key-sample-matrix-desc',
      expectedPathFragment: 'fields.sample_matrix_desc.key=sample_matrix_desc',
      buildTemplate: () => {
        const copy = baseZeroSample()
        copy.modules[0]!.fields[0]!.key = 'sample_matrix_desc'
        return copy
      },
    },
    {
      id: 'scanner-underscore-field-key-my-sample-id',
      expectedPathFragment: 'fields.my_sample_id.key=my_sample_id',
      buildTemplate: () => {
        const copy = baseZeroSample()
        copy.modules[0]!.fields[0]!.key = 'my_sample_id'
        return copy
      },
    },
    {
      id: 'scanner-underscore-field-key-aliquot-vol',
      expectedPathFragment: 'fields.aliquot_vol.key=aliquot_vol',
      buildTemplate: () => {
        const copy = baseZeroSample()
        copy.modules[0]!.fields[0]!.key = 'aliquot_vol'
        return copy
      },
    },
    {
      id: 'scanner-underscore-field-key-specimen-code',
      expectedPathFragment: 'fields.specimen_code.key=specimen_code',
      buildTemplate: () => {
        const copy = baseZeroSample()
        copy.modules[0]!.fields[0]!.key = 'specimen_code'
        return copy
      },
    },
  ]
}

export interface PhysicalSampleScannerPositiveControlCase {
  readonly id: string
  readonly buildTemplate: () => StarterTemplate
}

/**
 * Positive controls proving `scanForPhysicalSampleTerms` does NOT false-positive on
 * built-in zero-sample starters or substrings like `nosample`, `nosamples`, `resampling`,
 * and `oversampled`.
 */
export function buildPhysicalSampleScannerPositiveControlCases(): readonly PhysicalSampleScannerPositiveControlCase[] {
  const buildCleanCompound = (token: string): PhysicalSampleScannerPositiveControlCase => ({
    id: `scanner-positive-clean-${token}`,
    buildTemplate: () => ({
      key: `synthetic_${token}_template`,
      title: `纯数值策略（${token}）`,
      rowKind: 'run',
      modules: [
        {
          key: `section_${token}`,
          label: `策略分组 ${token}`,
          hidden: false,
          fields: [
            {
              key: `field_${token}_mode`,
              hint: `使用 ${token} 策略进行统计估计`,
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label: `统计方案 ${token}`,
                meaning: `基于 ${token} 的纯数值处理方法`,
                subject: '数值序列',
                method: `${token} 数值估计`,
                role: 'planned',
                input: { kind: 'single', options: [`${token}_default`, `${token}_alt`] },
              },
            },
          ],
        },
      ],
    }),
  })

  return [
    {
      id: 'scanner-positive-builtin-computational-nosample',
      buildTemplate: () => createComputationalNoSampleStarterTemplate(),
    },
    {
      id: 'scanner-positive-builtin-blank-record',
      buildTemplate: () => createBlankStarterTemplate(),
    },
    {
      id: 'scanner-positive-builtin-field-station-observation',
      buildTemplate: () => createFieldObservationStarterTemplate(),
    },
    buildCleanCompound('nosample'),
    buildCleanCompound('nosamples'),
    buildCleanCompound('resampling'),
    buildCleanCompound('oversampled'),
  ]
}

export type ToctouTargetProperty = 'title' | 'field.hint'
export type ToctouPayloadKind = 'email' | 'uuid' | 'nul'

export const TOCTOU_INJECTION_PAYLOADS: Readonly<Record<ToctouPayloadKind, string>> = {
  email: 'synthetic.toctou@example.invalid',
  uuid: SYNTHETIC_TEST_IDS.decoyObjectId,
  nul: '合成越界\u0000载荷',
}

export const TOCTOU_FLIP_THRESHOLDS = [1, 2, 3, 4] as const

export interface ToctouMutatingTemplateCase {
  readonly id: string
  readonly target: ToctouTargetProperty
  readonly payloadKind: ToctouPayloadKind
  readonly flipAfterReads: number
  readonly injectedPayload: string
  readonly buildCandidate: () => {
    readonly candidate: unknown
    readonly getReadCount: () => number
  }
}

export function buildToctouMutatingTemplateCase(
  target: ToctouTargetProperty,
  payloadKind: ToctouPayloadKind,
  flipAfterReads: number,
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): ToctouMutatingTemplateCase {
  const injectedPayload = TOCTOU_INJECTION_PAYLOADS[payloadKind]
  return {
    id: `toctou-${target.replace('.', '-')}-${payloadKind}-flip-after-${flipAfterReads}`,
    target,
    payloadKind,
    flipAfterReads,
    injectedPayload,
    buildCandidate: () => {
      const copy = toMutableClone(baseTemplate)
      let reads = 0
      if (target === 'title') {
        const cleanTitle = copy.title
        Object.defineProperty(copy, 'title', {
          enumerable: true,
          configurable: true,
          get() {
            reads += 1
            return reads <= flipAfterReads ? cleanTitle : injectedPayload
          },
        })
      } else {
        const firstSlot = copy.modules[0]?.fields[0]
        if (!firstSlot) {
          throw new Error('Base template must contain at least one field for field.hint TOCTOU test')
        }
        const cleanHint = firstSlot.hint ?? '留空表示暂未填写'
        Object.defineProperty(firstSlot, 'hint', {
          enumerable: true,
          configurable: true,
          get() {
            reads += 1
            return reads <= flipAfterReads ? cleanHint : injectedPayload
          },
        })
      }
      return {
        candidate: copy,
        getReadCount: () => reads,
      }
    },
  }
}

export function buildAllToctouMutatingTemplateCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly ToctouMutatingTemplateCase[] {
  const targets: readonly ToctouTargetProperty[] = ['title', 'field.hint']
  const payloadKinds: readonly ToctouPayloadKind[] = ['email', 'uuid', 'nul']
  const cases: ToctouMutatingTemplateCase[] = []
  for (const target of targets) {
    for (const payloadKind of payloadKinds) {
      for (const flipAfterReads of TOCTOU_FLIP_THRESHOLDS) {
        cases.push(buildToctouMutatingTemplateCase(target, payloadKind, flipAfterReads, baseTemplate))
      }
    }
  }
  return cases
}

export interface HostileNonToctouCase {
  readonly id: string
  readonly description: string
  readonly maxElapsedMs?: number | undefined
  readonly buildCandidate: () => unknown
}

export function buildHostileNonToctouCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly HostileNonToctouCase[] {
  return [
    {
      id: 'hostile-revoked-proxy-root',
      description: '已撤销的 Proxy 根对象被安全拒绝而不抛出未控异常',
      buildCandidate: () => {
        const { proxy, revoke } = Proxy.revocable(toMutableClone(baseTemplate), {})
        revoke()
        return proxy
      },
    },
    {
      id: 'hostile-proxy-array-throwing-length',
      description: '访问 length 即抛异常的 Proxy 数组作为 modules 被安全拦截',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const hostileModules = new Proxy([] as unknown[], {
          get(_target, prop) {
            if (prop === 'length') {
              throw new Error('SYNTHETIC_HOSTILE_PROXY_LENGTH')
            }
            return undefined
          },
        })
        return { ...copy, modules: hostileModules }
      },
    },
    {
      id: 'hostile-array-throwing-element-getter',
      description: '索引 0 携带抛出 getter 的 modules 数组被安全拦截',
      buildCandidate: () => {
        const copy = toMutableClone(baseTemplate)
        const hostileModules: unknown[] = new Array(1)
        Object.defineProperty(hostileModules, 0, {
          enumerable: true,
          get() {
            throw new Error('SYNTHETIC_HOSTILE_ARRAY_ELEMENT_GETTER')
          },
        })
        return { ...copy, modules: hostileModules }
      },
    },
    {
      id: 'hostile-sparse-array-5m-modules',
      description: '长度为 5_000_000 的稀疏 modules 数组被快速拒绝且不阻塞',
      maxElapsedMs: 250,
      buildCandidate: () => {
        const sparseModules: unknown[] = []
        sparseModules.length = 5_000_000
        return { ...toMutableClone(createBlankStarterTemplate()), modules: sparseModules }
      },
    },
    {
      id: 'hostile-exotic-date-instance',
      description: 'Object.assign(new Date(), blank) 非纯对象被拒绝',
      buildCandidate: () =>
        Object.assign(new Date('2026-12-24T00:00:00.000Z'), createBlankStarterTemplate()),
    },
    {
      id: 'hostile-inherited-proto-rowkind',
      description: '原型链继承 rowKind: "run" 的非纯对象被拒绝',
      buildCandidate: () =>
        Object.assign(
          Object.create({ rowKind: 'run' }) as Record<string, unknown>,
          createBlankStarterTemplate(),
        ),
    },
    {
      id: 'hostile-inherited-proto-forbidden-keys',
      description: '原型链继承 userId 与 value 的非纯对象被拒绝',
      buildCandidate: () =>
        Object.assign(
          Object.create({ userId: SYNTHETIC_TEST_IDS.decoyObjectId, value: 0 }) as Record<string, unknown>,
          createBlankStarterTemplate(),
        ),
    },
  ]
}

export function buildHostileThrowingPinArray(validPins: readonly TemplatePin[]): readonly TemplatePin[] {
  const hostile: TemplatePin[] = validPins.map((pin) => ({ ...pin }))
  Object.defineProperty(hostile, 0, {
    enumerable: true,
    get() {
      throw new Error('SYNTHETIC_HOSTILE_PIN_ELEMENT_GETTER')
    },
  })
  return hostile
}

export interface HardenedHygieneBypassCase {
  readonly id: string
  readonly expectedIssueCode: StarterTemplateAuditIssueCode
  readonly description: string
  readonly syntheticDecoyVector: string
  readonly buildMutatedTemplate: () => StarterTemplate
}

/**
 * Targeted hygiene bypass vectors (all strictly synthetic CR-001 decoys): Unicode hyphens/minus,
 * Variation Selector Supplement, unpadded calendar dates, `.key`-embedded UUID/code/date,
 * CJK-adjacent `~/`, and `/srv/` POSIX paths.
 */
export function buildHardenedHygieneBypassCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly HardenedHygieneBypassCase[] {
  const mutateTitle = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    copy.title = text
    return copy
  }

  const mutateFirstHint = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    const firstSlot = copy.modules[0]?.fields[0]
    if (!firstSlot) throw new Error('Base template must contain at least one field')
    firstSlot.hint = text
    return copy
  }

  const mutateFirstMethod = (text: string): StarterTemplate => {
    const copy = toMutableClone(baseTemplate)
    const firstSlot = copy.modules[0]?.fields[0]
    if (!firstSlot) throw new Error('Base template must contain at least one field')
    firstSlot.definition.method = text
    return copy
  }

  return [
    {
      id: 'bypass-unicode-minus-historical-code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: 'Unicode 减号 U+2212 伪装的历史编号 E−018 被卫生审计拦截',
      syntheticDecoyVector: 'E\u2212018',
      buildMutatedTemplate: () => mutateFirstHint('合成诱饵参考 E\u2212018 批次'),
    },
    {
      id: 'bypass-nonbreaking-hyphen-historical-code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '不间断连字符 U+2011 伪装的历史编号 L‑18 被卫生审计拦截',
      syntheticDecoyVector: 'L\u201118',
      buildMutatedTemplate: () => mutateFirstHint('合成诱饵沿用 L\u201118 配置'),
    },
    {
      id: 'bypass-unicode-minus-calendar-date',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_DATE',
      description: 'Unicode 减号 U+2212 伪装的日历日期 2026−04−15 被拦截',
      syntheticDecoyVector: '2026\u221204\u221215',
      buildMutatedTemplate: () => mutateTitle('合成诱饵 2026\u221204\u221215 记录'),
    },
    {
      id: 'bypass-unicode-hyphen-uuid',
      expectedIssueCode: 'FORBIDDEN_UUID',
      description: 'Unicode 连字符 U+2010 伪装的合成 UUID 诱饵被拦截',
      syntheticDecoyVector: '550e8400\u2010e29b\u201041d4\u2010a716\u2010446655440000',
      buildMutatedTemplate: () =>
        mutateFirstHint('合成诱饵 550e8400\u2010e29b\u201041d4\u2010a716\u2010446655440000'),
    },
    {
      id: 'bypass-variation-selector-supplement-l18',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '变体选择符补充区 U+E0100 拆分混淆的 L-\\u{E0100}18 被拦截',
      syntheticDecoyVector: 'L-\u{E0100}18',
      buildMutatedTemplate: () => mutateFirstHint('合成诱饵 L-\u{E0100}18 编号'),
    },
    {
      id: 'bypass-unpadded-calendar-date',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_DATE',
      description: '未补零日历日期 2026-4-15 被拦截',
      syntheticDecoyVector: '2026-4-15',
      buildMutatedTemplate: () => mutateTitle('合成诱饵 2026-4-15 方案'),
    },
    {
      id: 'bypass-key-embedded-uuid',
      expectedIssueCode: 'FORBIDDEN_UUID',
      description: '模板根 key 嵌入合规小写合成 UUID（a50e8400-...）被拦截',
      syntheticDecoyVector: 'a50e8400-e29b-41d4-a716-446655440000',
      buildMutatedTemplate: () => {
        const copy = toMutableClone(baseTemplate)
        copy.key = 'a50e8400-e29b-41d4-a716-446655440000'
        return copy
      },
    },
    {
      id: 'bypass-key-embedded-historical-code',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_CODE',
      description: '字段 key 嵌入合规小写历史编号 e-018 被拦截',
      syntheticDecoyVector: 'e-018',
      buildMutatedTemplate: () => {
        const copy = toMutableClone(baseTemplate)
        const firstSlot = copy.modules[0]?.fields[0]
        if (!firstSlot) throw new Error('Base template must contain at least one field')
        firstSlot.key = 'e-018'
        return copy
      },
    },
    {
      id: 'bypass-key-embedded-calendar-date',
      expectedIssueCode: 'FORBIDDEN_HISTORICAL_DATE',
      description: '模块 key 嵌入合规小写日期 run_2026-04-15 被拦截',
      syntheticDecoyVector: 'run_2026-04-15',
      buildMutatedTemplate: () => {
        const copy = toMutableClone(baseTemplate)
        if (!copy.modules[0]) throw new Error('Base template must contain at least one module')
        copy.modules[0].key = 'run_2026-04-15'
        return copy
      },
    },
    {
      id: 'bypass-cjk-adjacent-tilde-home-path',
      expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
      description: '紧邻中文字符的家目录路径 保存路径~/secret.csv 被拦截',
      syntheticDecoyVector: '保存路径~/secret.csv',
      buildMutatedTemplate: () => mutateFirstHint('合成诱饵保存路径~/secret.csv'),
    },
    {
      id: 'bypass-srv-posix-path',
      expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
      description: '/srv/data/run.csv 服务器私有路径被拦截',
      syntheticDecoyVector: '/srv/data/run.csv',
      buildMutatedTemplate: () => mutateFirstMethod('合成诱饵读取 /srv/data/run.csv'),
    },
  ]
}

export interface ScientificPositiveControlCase {
  readonly id: string
  readonly description: string
  readonly buildTemplate: () => StarterTemplate
}

/**
 * Legitimate scientific notation, SI reciprocal units, CJK slash labels, and numeric ratios
 * that MUST NOT trigger false-positive hygiene rejections.
 */
export function buildScientificPositiveControlCases(): readonly ScientificPositiveControlCase[] {
  const buildUnitControl = (key: string, unit: string): ScientificPositiveControlCase => ({
    id: `positive-si-unit-${key}`,
    description: `合法 SI 倒数单位 "${unit}" 不误报历史编号`,
    buildTemplate: () => ({
      key: `synthetic_unit_${key}`,
      title: `速率与浓度参数（${unit}）`,
      rowKind: 'reading',
      modules: [
        {
          key: 'kinetics',
          label: '动力学参数',
          hidden: false,
          fields: [
            {
              key: `metric_${key}`,
              hint: `以 ${unit} 记录数值，留空表示未测定`,
              hidden: false,
              compare: true,
              archivePrompt: true,
              definition: {
                label: `速率指标（${unit}）`,
                meaning: `单位为 ${unit} 的定量读数`,
                subject: '反应体系',
                method: '仪表直读',
                role: 'result',
                input: { kind: 'quantity', unit },
              },
            },
          ],
        },
      ],
    }),
  })

  const buildLabelControl = (
    key: string,
    label: string,
    description: string,
  ): ScientificPositiveControlCase => ({
    id: `positive-text-${key}`,
    description,
    buildTemplate: () => ({
      key: `synthetic_text_${key}`,
      title: label,
      rowKind: 'run',
      modules: [
        {
          key: 'notes',
          label,
          hidden: false,
          fields: [
            {
              key: `note_${key}`,
              hint: label,
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label,
                meaning: label,
                subject: '实验体系',
                method: '文字说明',
                role: 'observation',
                input: { kind: 'text' },
              },
            },
          ],
        },
      ],
    }),
  })

  return [
    buildUnitControl('s_inv', 's-1'),
    buildUnitControl('mol_l_inv', 'mol·L-1'),
    buildUnitControl('mg_l_inv', 'mg·L-1'),
    buildUnitControl('g_l_inv', 'g·L-1'),
    buildUnitControl('mol_l_s_inv', 'mol·L-1·s-1'),
    buildLabelControl(
      'excited_state_elimination',
      'S-1 激发态与 E-2 消除机理',
      '单重激发态 S-1 与 E-2 消除机理不误报历史编号',
    ),
    buildLabelControl('cjk_slash_control', '溶液A：/对照', '中文冒号斜杠“溶液A：/对照”不误报路径'),
    buildLabelControl('cjk_slash_media', '样品/media/缓冲液', '中文分隔“样品/media/缓冲液”不误报 /media/ 路径'),
    buildLabelControl('cjk_slash_var', '均值/var/标准差', '中文分隔“均值/var/标准差”不误报 /var/ 路径'),
    buildLabelControl('cjk_slash_tmp', '温度/tmp/湿度', '中文分隔“温度/tmp/湿度”不误报 /tmp/ 路径'),
    buildLabelControl('cjk_slash_root', '植物/root/叶片', '中文分隔“植物/root/叶片”不误报 /root/ 路径'),
    buildLabelControl('cjk_slash_opt', '方案/opt/基准', '中文分隔“方案/opt/基准”不误报 /opt/ 路径'),
    buildLabelControl('numeric_dilution_ratio', '稀释比 1000/50/10', '非日期比例“稀释比 1000/50/10”不误报日期'),
    buildLabelControl('numeric_code_range', '编号范围 1000-20-30', '非日期区间“编号范围 1000-20-30”不误报日期'),
  ]
}

export const BATCH_HINT_INVALID_TEMPLATE_IDS: readonly string[] = [
  'tpl\u0000bad',
  'tpl\u0007bad',
  'tpl\u202Ebad',
  'tpl\uD800bad',
]

// ============================================================================
// 10. Codex 0c7ecc0 Path/URI & Display-Consistency Regression Builders
// ============================================================================

export interface CodexPathUriRegressionCase {
  readonly id: string
  readonly syntheticVector: string
  readonly expectedIssueCode: StarterTemplateAuditIssueCode
  readonly expectedIndependentRule: 'windowsPath' | 'posixPrivatePath'
  readonly buildZeroFieldTemplate: () => StarterTemplate
}

/**
 * The 4 Codex 0c7ecc0 mobile/Windows/content-URI path regression vectors on a schema-valid
 * zero-field `run` template (so `buildCreateTemplateCommand(t, [])` and `toBatchTemplateHint(t)`
 * both succeed on clean controls and must reject solely due to hygiene).
 */
export function buildCodexPathAndUriRegressionCases(): readonly CodexPathUriRegressionCase[] {
  const makeCase = (
    id: string,
    syntheticVector: string,
    expectedIndependentRule: 'windowsPath' | 'posixPrivatePath',
  ): CodexPathUriRegressionCase => ({
    id,
    syntheticVector,
    expectedIssueCode: 'FORBIDDEN_PRIVATE_PATH',
    expectedIndependentRule,
    buildZeroFieldTemplate: () => ({
      key: `synthetic_${id.replace(/-/g, '_')}`,
      title: `合成路径回归 ${syntheticVector}`,
      rowKind: 'run',
      modules: [],
    }),
  })

  return [
    makeCase(
      'codex-android-storage-path',
      '/storage/emulated/0/DCIM/Camera/synthetic.jpg',
      'posixPrivatePath',
    ),
    makeCase(
      'codex-android-sdcard-path',
      '/sdcard/DCIM/synthetic.jpg',
      'posixPrivatePath',
    ),
    makeCase(
      'codex-windows-forwardslash-root-file',
      'C:/synthetic.xlsx',
      'windowsPath',
    ),
    makeCase(
      'codex-android-content-uri',
      'content://com.android.providers.media.documents/document/image%3A123',
      'posixPrivatePath',
    ),
  ]
}

export interface CodexZeroFieldPositiveControlCase {
  readonly id: string
  readonly description: string
  readonly buildZeroFieldTemplate: () => StarterTemplate
}

/**
 * Clean scientific unit, ratio, and method positive controls in zero-field `run` shape
 * matching `buildCodexPathAndUriRegressionCases()` so all 5 APIs accept them cleanly.
 */
export function buildCodexPathPositiveControlCases(): readonly CodexZeroFieldPositiveControlCase[] {
  const makePositive = (
    id: string,
    title: string,
    description: string,
  ): CodexZeroFieldPositiveControlCase => ({
    id,
    description,
    buildZeroFieldTemplate: () => ({
      key: `synthetic_clean_${id}`,
      title,
      rowKind: 'run',
      modules: [],
    }),
  })

  return [
    makePositive('si_units', '动力学速率（mol·L-1·s-1，mg/mL）', '常规 SI 复合单位与浓度比'),
    makePositive('ratio_dilution', '梯度稀释比例 1:10 / 1000/50/10', '常规稀释比与多级配比'),
    makePositive('analytical_method', 'HPLC/MS-MS 与 UV/Vis 联用分析', '常规联用分析方法斜杠缩写'),
    makePositive('cjk_control_slash', '溶液A：/对照 与 温度/tmp/湿度', '中文冒号斜杠与中文词间分隔'),
  ]
}

export interface SingleReadDisplayConsistencyCase {
  readonly id: string
  readonly target: 'title' | 'field.hint'
  readonly mode: 'clean' | 'poison_email'
  readonly injectedEmail: string
  readonly buildCandidate: () => {
    readonly candidate: StarterTemplate
    readonly getReadCount: () => number
  }
}

export const CODEX_DISPLAY_CONSISTENCY_EMAIL = 'probe@example.invalid'

/**
 * Builds `run` templates with single-read instrumented getters on `title` and `field.hint`
 * for both clean positive controls and `probe@example.invalid` hygiene rejections.
 */
export function buildCodexDisplayConsistencyCases(
  baseTemplate: StarterTemplate = createGeneralExperimentStarterTemplate(),
): readonly SingleReadDisplayConsistencyCase[] {
  const makeCase = (
    target: 'title' | 'field.hint',
    mode: 'clean' | 'poison_email',
  ): SingleReadDisplayConsistencyCase => ({
    id: `codex-display-${target.replace('.', '-')}-${mode}`,
    target,
    mode,
    injectedEmail: CODEX_DISPLAY_CONSISTENCY_EMAIL,
    buildCandidate: () => {
      const copy = toMutableClone(baseTemplate)
      let reads = 0
      if (target === 'title') {
        const value =
          mode === 'clean'
            ? copy.title
            : `通用实验记录 ${CODEX_DISPLAY_CONSISTENCY_EMAIL}`
        Object.defineProperty(copy, 'title', {
          enumerable: true,
          configurable: true,
          get() {
            reads += 1
            return value
          },
        })
      } else {
        const firstSlot = copy.modules[0]?.fields[0]
        if (!firstSlot) {
          throw new Error('Base template must contain at least one field')
        }
        const value =
          mode === 'clean'
            ? (firstSlot.hint ?? '留空表示暂未填写')
            : `参考联系 ${CODEX_DISPLAY_CONSISTENCY_EMAIL}`
        Object.defineProperty(firstSlot, 'hint', {
          enumerable: true,
          configurable: true,
          get() {
            reads += 1
            return value
          },
        })
      }
      return {
        candidate: copy as StarterTemplate,
        getReadCount: () => reads,
      }
    },
  })

  return [
    makeCase('title', 'clean'),
    makeCase('field.hint', 'clean'),
    makeCase('title', 'poison_email'),
    makeCase('field.hint', 'poison_email'),
  ]
}
