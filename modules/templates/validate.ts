import {
  isFieldDefinition,
  type FieldDefinition,
  type FieldInput,
} from '../../contracts/field-definition.ts'
import {
  isStarterTemplate,
  type StarterTemplate,
} from '../../contracts/record-template.ts'
import type { RowKind } from '../../contracts/table.ts'
import {
  isWriteTemplate,
  type TemplatePin,
  type WriteTemplate,
} from '../../contracts/template-version.ts'
import type {
  StarterBatchTemplateHint,
  StarterFieldDescriptor,
  StarterG11FieldBlueprint,
  StarterG11FieldChoiceOption,
  StarterG11TableColumnBlueprint,
  StarterTemplateAuditIssue,
  StarterTemplateAuditIssueCode,
  StarterTemplateValidationResult,
} from './types.ts'

const MAX_MODULES = 32
const MAX_FIELDS_PER_MODULE = 128
const MAX_TOTAL_FIELDS = 256
const MAX_COLUMNS_PER_TABLE = 64

const MAX_SNAPSHOT_NODES = 65536
const MAX_SNAPSHOT_DEPTH = 16
const MAX_ARRAY_READ = 300
const MAX_TEMPLATE_ID_LENGTH = 256

const VALID_ROW_KINDS: ReadonlySet<string> = new Set<RowKind>(['run', 'sample', 'reading'])

const ALLOWED_PIN_KEYS: ReadonlySet<string> = new Set([
  'key',
  'fieldId',
  'fieldVersionId',
  'version',
])

const FORBIDDEN_PAYLOAD_OR_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'recordId',
  'fieldId',
  'fieldVersionId',
  'templateId',
  'sampleId',
  'sampleIds',
  'sourceId',
  'fileId',
  'runId',
  'measurementId',
  'userId',
  'spaceId',
  'authorId',
  'value',
  'values',
  'default',
  'files',
  'attachments',
  'rows',
  'samples',
])

const SAFE_TEMPLATE_ID_CHARS_RE =
  /^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\u0000-\u001F\u007F-\u009F\u2028-\u202E\u2066-\u2069\uD800-\uDFFF])*$/

const INVISIBLE_CHARS_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Variation_Selector}]/gu
const UNICODE_DASH_RE = /[\u2010-\u2015\u2212]/g

const UUID_RE =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/i

const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/i

const WINDOWS_BACKSLASH_PATH_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:\\/u
const WINDOWS_DRIVE_FORWARDSLASH_G_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:\//gu
const WINDOWS_KNOWN_ROOT_RE =
  /^(?:Users|Windows|Program|Temp|Data|Lab|Work|Home|var|tmp|srv|opt|etc)(?=[/\s"'<>|]|$)/i
const WINDOWS_DIR_HINT_RE =
  /(?:^|[\s/])(?:My Documents|My Pictures|My Music|My Videos|Program Files|Application Data|Local Settings|AppData|OneDrive|iCloud Drive|Google Drive|Dropbox|Desktop|Downloads|Documents|Shared Folder|Research Data)(?=$|[\s/])|(?:工作\s+资料|合成\s+数据|我的文档|下载目录|文件夹)/i
const DOTTED_UNIT_ONLY_RE =
  /^(?:a\.u\.|p\.a\.|r\.p\.m\.)(?:\/[A-Za-z0-9·^−+-]+)?(?=$|[\s,，;；。：、)）\]】”"'<>|])/i
const WIN_PRE_NFKC_CLAUSE_BREAK_RE = /[；？]|(?<=\p{Script=Han}[ABab])：(?=\/)|：(?!\/|／|\\|＼)/gu
const POSIX_PRE_NFKC_CLAUSE_BREAK_RE = /[，；？！。]|：(?!\/|／|\\|＼)/g
const POSIX_EXPLICIT_PATH_CUE_PREFIX_RE =
  /(?:路径|目录|文件|附件|原件|原图|照片|图片|扫描件|导出[到至]?|导入自?|保存[到至]?|存放[在于]?|存于|位于|来自|打开|读取|加载|写入[到至]?|本机|本地|手机|设备|相册|下载)$/u
const DECIMAL_RATIO_PREFIX_RE = /^[-+−]?\d+\.\d+(?:e[-+−]?\d+)?(?=$|[\s,，;；。：？！)）\]】])/i
const PURE_NUMBER_TOKEN_RE = /^[-+−]?\d+(?:\.\d+)?$/
const PROSE_CONJUNCTION_RE = /\s(?:与|和|及|或)\s/
const SCIENTIFIC_EXP_EXT_RE = /^e\d+$/i
const LATIN_SPECIES_EPITHET_RE = /^[a-z]{3,10}(?:[aei]|us|is|es|as|ns|um)$/
const SINGLE_CHAR_FILE_EXTENSIONS = new Set<string>(['c', 'h', 'r', 'm'])
const DIGIT_LEADING_FILE_EXTENSIONS = new Set<string>(['7z', '3gp', '3ds', '3mf'])
const PUBLIC_WEB_TLDS = new Set<string>(['com', 'org', 'net', 'gov', 'edu', 'io'])
const DOTTED_PROSE_ABBREVS = new Set<string>([
  'cat.no', 'mol.wt', 'sp.gr', 'std.dev', 'rel.hum', 'at.wt', 'et.al', 'conc.aq', 'sat.aq', 'approx.val', 'eq.wt',
])
const CITATION_PREFIXES = new Set<string>([
  'fig', 'tab', 'table', 'eq', 'sec', 'app', 'ref', 'vol', 'no', 'ch', 'pt', 'supp', 'ext',
  'part', 'phase', 'method', 'grade', 'step',
])
const SCIENTIFIC_UNIT_TOKENS = new Set<string>([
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
const UNC_PATH_RE =
  /(?:(?<!\\)\\\\[A-Za-z0-9._-]+\\[^\s\\/:*?"<>|]+|(?<![:/\\A-Za-z0-9._-])\/\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[^\s\\/:*?"<>|]+\/[^\s\\/:*?"<>|]+|(?:(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z][A-Za-z0-9-]{0,62}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,63})\/[^\s\\/:*?"<>|]+))/u
const POSIX_HOME_PATH_RE = /(?<![A-Za-z0-9._-])\/(?:Users|home|sdcard)\/[^\s"'<>|]+/iu
const POSIX_SYS_PATH_NON_HAN_RE =
  /(?<![\p{Script=Han}A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\/[^\s"'<>|]+/iu
const POSIX_SYS_PATH_ASCII_SEG_RE =
  /(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\/[A-Za-z0-9._-]+/iu
const POSIX_SYS_ROOT_G_RE =
  /(?<![A-Za-z0-9._-])\/(?:var|tmp|opt|root|mnt|media|etc|srv|storage|Volumes|private|Applications|Library)\//giu
const ANDROID_APP_DATA_PATH_RE =
  /(?<![A-Za-z0-9._-])\/data\/(?:user|user_de|data|local|media)\/[^\s"'<>|]+/iu
const TILDE_HOME_PATH_RE = /(?<![A-Za-z0-9._-])~\/[^\s"'<>|]+/u
const LOCAL_OR_ANDROID_URI_RE =
  /(?<![A-Za-z0-9+.-])(?:file|content|android\.resource):\/\/[^\s"'<>|]+/iu

const HISTORICAL_CODE_MULTI_RE =
  /(?<![A-Za-z0-9.])(?:WF|RUN|LOT|BATCH|EXP|REC|SMP)-\d+(?![A-Za-z0-9])/i
const HISTORICAL_CODE_SINGLE_RE = /(?<![A-Za-z0-9.])(?:E|L|S)-\d{2,}(?![A-Za-z0-9])/
const KEY_HISTORICAL_CODE_RE =
  /(?:^|[_-])(?:(?:e|l|s)-\d{2,}|(?:wf|run|lot|batch|exp|rec|smp)-\d+)(?:$|[_-])/i

const HISTORICAL_DATE_RE =
  /(?<!\d)(?:19\d{2}|20\d{2})(?:[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])|年\s*(?:0?[1-9]|1[0-2])\s*月\s*(?:0?[1-9]|[12]\d|3[01])\s*日?)(?!\d)/u

type CreateTemplateCommand = Extract<WriteTemplate, { action: 'create' }>
type MutableStarterTemplate = CreateTemplateCommand['content']
type ReadonlyFieldDefinition = StarterTemplate['modules'][number]['fields'][number]['definition']
type ReadonlyFieldInput = ReadonlyFieldDefinition['input']
type ReadonlyScalarInput = Exclude<ReadonlyFieldInput, { readonly kind: 'table' }>
type MutableScalarInput = Exclude<FieldInput, { kind: 'table' }>

interface SnapshotResult {
  readonly value: unknown
  readonly issues: StarterTemplateAuditIssue[]
  readonly hasFatalError: boolean
  readonly oversizedArrayLengths: Map<unknown[], number>
}

function stripInvisibleAndFoldDashes(text: string): string {
  return text.replace(INVISIBLE_CHARS_RE, '').replace(UNICODE_DASH_RE, '-')
}

function normalizeNfkcAndFoldDashes(text: string): string {
  return text
    .replace(INVISIBLE_CHARS_RE, '')
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(UNICODE_DASH_RE, '-')
}

function isPlainSnapshotRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCanonicalArrayIndex(key: string, length: number): boolean {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return false
  }
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && index < length
}

/**
 * Single-pass defensive snapshotter for untrusted inputs:
 * - Wraps every untrusted object inspection / read in try/catch (safe against revoked Proxies & throwing traps/getters)
 * - Enforces strict plain objects (Object.prototype | null) and plain Array instances (Array.prototype)
 * - Reads each own enumerable property at most once (zero TOCTOU)
 * - Rejects symbol keys, non-enumerable own keys, extra array keys, sparse array holes, cycles, excessive depth/nodes
 * - Records oversized array lengths in O(1) without iterating huge sparse arrays (zero DoS)
 */
function snapshotUntrustedTree(root: unknown): SnapshotResult {
  const issues: StarterTemplateAuditIssue[] = []
  const oversizedArrayLengths = new Map<unknown[], number>()
  const active = new Set<object>()
  const memo = new Map<object, unknown>()
  let hasFatalError = false
  let nodeCount = 0
  let reportedNodeLimit = false

  function cloneSafePlain(plain: unknown, path: string, depth: number): unknown {
    if (plain === null || typeof plain !== 'object') {
      return plain
    }
    nodeCount += 1
    if (nodeCount > MAX_SNAPSHOT_NODES) {
      hasFatalError = true
      if (!reportedNodeLimit) {
        reportedNodeLimit = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: `Starter template exceeds maximum allowed node count of ${MAX_SNAPSHOT_NODES}.`,
        })
      }
      return undefined
    }
    if (depth > MAX_SNAPSHOT_DEPTH) {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: `Starter template exceeds maximum nesting depth of ${MAX_SNAPSHOT_DEPTH}.`,
      })
      return undefined
    }
    if (Array.isArray(plain)) {
      const oversized = oversizedArrayLengths.get(plain)
      if (oversized !== undefined) {
        const empty: unknown[] = []
        oversizedArrayLengths.set(empty, oversized)
        return empty
      }
      const copy: unknown[] = []
      for (let i = 0; i < plain.length; i += 1) {
        copy.push(cloneSafePlain(plain[i], `${path}[${i}]`, depth + 1))
      }
      return copy
    }
    const copy: Record<string, unknown> = {}
    const record = plain as Record<string, unknown>
    for (const key of Object.keys(record)) {
      const childPath = path === '$' ? key : `${path}.${key}`
      Object.defineProperty(copy, key, {
        value: cloneSafePlain(record[key], childPath, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return copy
  }

  function visit(node: unknown, path: string, depth: number): unknown {
    if (node === null || (typeof node !== 'object' && typeof node !== 'function')) {
      return node
    }
    if (typeof node === 'function') {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: 'Starter template must not contain functions.',
      })
      return undefined
    }

    if (active.has(node)) {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: 'Starter template contains a cyclic reference.',
      })
      return undefined
    }

    if (memo.has(node)) {
      return cloneSafePlain(memo.get(node), path, depth)
    }

    nodeCount += 1
    if (nodeCount > MAX_SNAPSHOT_NODES) {
      hasFatalError = true
      if (!reportedNodeLimit) {
        reportedNodeLimit = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: `Starter template exceeds maximum allowed node count of ${MAX_SNAPSHOT_NODES}.`,
        })
      }
      return undefined
    }
    if (depth > MAX_SNAPSHOT_DEPTH) {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: `Starter template exceeds maximum nesting depth of ${MAX_SNAPSHOT_DEPTH}.`,
      })
      return undefined
    }

    let isArr: boolean
    let proto: unknown
    try {
      isArr = Array.isArray(node)
      proto = Object.getPrototypeOf(node)
    } catch {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: 'Failed to inspect object prototype or array tag.',
      })
      return undefined
    }

    if (isArr) {
      if (proto !== Array.prototype) {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: 'Starter template arrays must be plain Array instances.',
        })
        return undefined
      }

      let rawLen: unknown
      try {
        rawLen = (node as unknown[]).length
      } catch {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: 'Failed to read array length.',
        })
        return undefined
      }

      if (typeof rawLen !== 'number' || !Number.isInteger(rawLen) || rawLen < 0) {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: 'Array has an invalid length property.',
        })
        return undefined
      }

      if (rawLen > MAX_ARRAY_READ) {
        hasFatalError = true
        const empty: unknown[] = []
        oversizedArrayLengths.set(empty, rawLen)
        memo.set(node, empty)
        return empty
      }

      active.add(node)

      let arrOwnKeys: (string | symbol)[]
      try {
        arrOwnKeys = Reflect.ownKeys(node)
      } catch {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: 'Failed to enumerate array properties.',
        })
        active.delete(node)
        return undefined
      }

      for (const ownKey of arrOwnKeys) {
        if (typeof ownKey === 'symbol') {
          hasFatalError = true
          issues.push({
            code: 'INVALID_CONTRACT_SHAPE',
            path,
            message: 'Starter template arrays must not contain symbol properties.',
          })
          continue
        }
        if (ownKey === 'length' || isCanonicalArrayIndex(ownKey, rawLen)) {
          continue
        }
        const extraPath = `${path}.${ownKey}`
        if (FORBIDDEN_PAYLOAD_OR_IDENTITY_KEYS.has(ownKey)) {
          issues.push({
            code: 'FORBIDDEN_KEY_OR_PAYLOAD',
            path: extraPath,
            message: `Starter template must not include forbidden identity or payload key "${ownKey}".`,
          })
        }
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path: extraPath,
          message: `Starter template arrays must not contain extra own property "${ownKey}".`,
        })
      }

      const out: unknown[] = []
      for (let i = 0; i < rawLen; i += 1) {
        const indexKey = String(i)
        const elemPath = `${path}[${i}]`
        let desc: PropertyDescriptor | undefined
        try {
          desc = Object.getOwnPropertyDescriptor(node, indexKey)
        } catch {
          hasFatalError = true
          issues.push({
            code: 'INVALID_CONTRACT_SHAPE',
            path: elemPath,
            message: 'Failed to inspect array element descriptor.',
          })
          out.push(undefined)
          continue
        }
        if (desc === undefined) {
          hasFatalError = true
          issues.push({
            code: 'INVALID_CONTRACT_SHAPE',
            path: elemPath,
            message: 'Starter template arrays must not contain sparse holes.',
          })
          out.push(undefined)
          continue
        }
        if (!desc.enumerable) {
          hasFatalError = true
          issues.push({
            code: 'INVALID_CONTRACT_SHAPE',
            path: elemPath,
            message: 'Starter template array elements must be enumerable.',
          })
        }
        let elemVal: unknown
        try {
          elemVal = (node as Record<string, unknown>)[indexKey]
        } catch {
          hasFatalError = true
          issues.push({
            code: 'INVALID_CONTRACT_SHAPE',
            path: elemPath,
            message: 'Property getter threw while reading array element.',
          })
          out.push(undefined)
          continue
        }
        out.push(visit(elemVal, elemPath, depth + 1))
      }

      active.delete(node)
      memo.set(node, out)
      return out
    }

    if (proto !== Object.prototype && proto !== null) {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: 'Starter template nodes must be plain objects.',
      })
      return undefined
    }

    active.add(node)

    let ownKeys: (string | symbol)[]
    try {
      ownKeys = Reflect.ownKeys(node)
    } catch {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: 'Failed to enumerate own properties on starter template object.',
      })
      active.delete(node)
      return undefined
    }

    const out: Record<string, unknown> = {}
    if (ownKeys.length > MAX_ARRAY_READ) {
      hasFatalError = true
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path,
        message: `Object exceeds maximum own property count of ${MAX_ARRAY_READ}.`,
      })
      for (let i = 0; i < MAX_ARRAY_READ; i += 1) {
        const ownKey = ownKeys[i]
        if (typeof ownKey === 'string' && FORBIDDEN_PAYLOAD_OR_IDENTITY_KEYS.has(ownKey)) {
          const childPath = path === '$' ? ownKey : `${path}.${ownKey}`
          issues.push({
            code: 'FORBIDDEN_KEY_OR_PAYLOAD',
            path: childPath,
            message: `Starter template must not include forbidden identity or payload key "${ownKey}".`,
          })
        }
      }
      active.delete(node)
      memo.set(node, out)
      return out
    }

    for (const ownKey of ownKeys) {
      if (typeof ownKey === 'symbol') {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path,
          message: 'Starter template objects must not contain symbol properties.',
        })
        continue
      }
      const childPath = path === '$' ? ownKey : `${path}.${ownKey}`
      if (FORBIDDEN_PAYLOAD_OR_IDENTITY_KEYS.has(ownKey)) {
        issues.push({
          code: 'FORBIDDEN_KEY_OR_PAYLOAD',
          path: childPath,
          message: `Starter template must not include forbidden identity or payload key "${ownKey}".`,
        })
      }

      let desc: PropertyDescriptor | undefined
      try {
        desc = Object.getOwnPropertyDescriptor(node, ownKey)
      } catch {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path: childPath,
          message: 'Failed to inspect property descriptor on starter template object.',
        })
        continue
      }

      if (desc === undefined) {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path: childPath,
          message: 'Property descriptor missing for enumerated key.',
        })
        continue
      }

      if (!desc.enumerable) {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path: childPath,
          message: `Starter template must not contain non-enumerable own property "${ownKey}".`,
        })
      }

      let propVal: unknown
      try {
        propVal = (node as Record<string, unknown>)[ownKey]
      } catch {
        hasFatalError = true
        issues.push({
          code: 'INVALID_CONTRACT_SHAPE',
          path: childPath,
          message: 'Property getter threw while inspecting starter template.',
        })
        continue
      }

      const childSnap = visit(propVal, childPath, depth + 1)
      if (desc.enumerable) {
        Object.defineProperty(out, ownKey, {
          value: childSnap,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }

    active.delete(node)
    memo.set(node, out)
    return out
  }

  const value = visit(root, '$', 0)
  return { value, issues, hasFatalError, oversizedArrayLengths }
}

function getSnapshotArrayLength(arr: unknown[], snap: SnapshotResult): number {
  return snap.oversizedArrayLengths.get(arr) ?? arr.length
}

function normalizeForWindowsPathScan(strippedText: string): string {
  return strippedText
    .replace(WIN_PRE_NFKC_CLAUSE_BREAK_RE, '\n')
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(UNICODE_DASH_RE, '-')
}

function normalizeForPosixPathScan(strippedText: string): string {
  return strippedText
    .replace(POSIX_PRE_NFKC_CLAUSE_BREAK_RE, '\n')
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(UNICODE_DASH_RE, '-')
}

function isAsciiLetterCode(cc: number): boolean {
  return (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122)
}

function isAsciiDigitCode(cc: number): boolean {
  return cc >= 48 && cc <= 57
}

function isAsciiAlnumCode(cc: number): boolean {
  return isAsciiLetterCode(cc) || isAsciiDigitCode(cc)
}

function isWhitespaceCode(cc: number): boolean {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 160 || cc === 0x3000
}

function isWindowsClauseBreakCode(cc: number): boolean {
  return (
    cc === 10 || // \n
    cc === 13 || // \r
    cc === 59 || // ;
    cc === 63 || // ?
    cc === 58 || // :
    cc === 34 || // "
    cc === 60 || // <
    cc === 62 || // >
    cc === 124 || // |
    cc === 0xFF1B || // ；
    cc === 0xFF1A || // ：
    cc === 0xFF1F // ？
  )
}

function isPosixClauseBreakCode(cc: number): boolean {
  return (
    isWindowsClauseBreakCode(cc) ||
    cc === 0xFF0C || // ，
    cc === 0xFF01 || // ！
    cc === 0x3002 // 。
  )
}

function isOpeningBracketCode(cc: number): boolean {
  return cc === 40 || cc === 91 || cc === 0xFF08 || cc === 0x3010 || cc === 0x300A || cc === 0x201C
}

function isCapitalizedAsciiIdentifier(text: string, start: number, end: number): boolean {
  const len = end - start
  if (len < 2 || len > 16) {
    return false
  }
  const first = text.charCodeAt(start)
  if (first < 65 || first > 90) {
    return false
  }
  for (let i = start + 1; i < end; i += 1) {
    if (!isAsciiAlnumCode(text.charCodeAt(i))) {
      return false
    }
  }
  return true
}

function isValidExtTrailingChar(ch: string | undefined): boolean {
  if (ch === undefined) {
    return true
  }
  const cc = ch.charCodeAt(0)
  return (
    cc > 127 ||
    isWhitespaceCode(cc) ||
    cc === 46 || // .
    cc === 44 || // ,
    cc === 59 || // ;
    cc === 39 || // '
    cc === 34 || // "
    cc === 60 || // <
    cc === 62 || // >
    cc === 124 || // |
    cc === 41 || // )
    cc === 93 // ]
  )
}

function findWindowsClauseEnd(text: string, start: number): number {
  let i = start
  const len = text.length
  while (i < len && !isWindowsClauseBreakCode(text.charCodeAt(i))) {
    i += 1
  }
  return i
}

function findPosixClauseEnd(text: string, start: number): number {
  let i = start
  const len = text.length
  while (i < len) {
    const cc = text.charCodeAt(i)
    if (isPosixClauseBreakCode(cc)) {
      break
    }
    if (
      cc === 44 &&
      i + 1 < len &&
      (isWhitespaceCode(text.charCodeAt(i + 1)) || text.charCodeAt(i + 1) > 127)
    ) {
      break
    }
    i += 1
  }
  return i
}

function isAtPathClauseStart(text: string, index: number): boolean {
  let i = index - 1
  while (i >= 0) {
    const cc = text.charCodeAt(i)
    if (isWhitespaceCode(cc) || isOpeningBracketCode(cc) || cc === 39) {
      i -= 1
      continue
    }
    return isPosixClauseBreakCode(cc) || cc === 0x3002
  }
  return true
}

/**
 * Strictly O(end - start) single-pass structural file-extension detector:
 * - Zero extension-list enumeration (matches structural [A-Za-z][A-Za-z0-9]{1,9}, 1-char {c,h,r,m}, and {7z,3gp,3ds,3mf})
 * - Zero prefix slicing, zero lastIndexOf, zero backward numeric rescanning
 */
function scanRangeForFileExtension(
  text: string,
  start: number,
  end: number,
  skipProseNumericSingleLetterExt: boolean,
  allowProseAbbrevGuards: boolean,
): boolean {
  let segStart = start
  let wordStart = start
  let asciiStart = start
  let prevDotIdx = -1
  let wordHasDigit = false
  let wordOnlySignAndDigits = true
  let hasSlashInRange = false
  let parenDepth = 0

  for (let i = start; i < end; i += 1) {
    const cc = text.charCodeAt(i)
    if (cc === 47) {
      if (i > start && i < end - 1) {
        hasSlashInRange = true
      }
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
      if (parenDepth > 0) {
        parenDepth -= 1
      }
      asciiStart = i + 1
      wordOnlySignAndDigits = false
      continue
    }
    if (isWhitespaceCode(cc) || isOpeningBracketCode(cc)) {
      wordStart = i + 1
      asciiStart = i + 1
      prevDotIdx = -1
      wordHasDigit = false
      wordOnlySignAndDigits = true
      continue
    }
    if (cc !== 46) {
      if (!isAsciiLetterCode(cc)) {
        asciiStart = i + 1
      }
      if (isAsciiDigitCode(cc)) {
        wordHasDigit = true
      } else if (!(i === wordStart && (cc === 43 || cc === 45 || cc === 0x2212))) {
        wordOnlySignAndDigits = false
      }
      continue
    }

    // Found '.' at index i
    const isPureNumericStem = wordHasDigit && wordOnlySignAndDigits
    wordOnlySignAndDigits = false

    if (i <= start) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }
    const prevCc = text.charCodeAt(i - 1)
    if (
      isWhitespaceCode(prevCc) ||
      prevCc === 47 ||
      prevCc === 92 ||
      prevCc === 46 ||
      prevCc === 34 ||
      prevCc === 60 ||
      prevCc === 62 ||
      prevCc === 124
    ) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    let extEnd = i + 1
    const maxExtEnd = Math.min(end, i + 12)
    while (extEnd < maxExtEnd && isAsciiAlnumCode(text.charCodeAt(extEnd))) {
      extEnd += 1
    }
    const extLen = extEnd - (i + 1)
    if (extLen < 1 || extLen > 10 || (extEnd < end && isAsciiAlnumCode(text.charCodeAt(extEnd)))) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    const afterChar = extEnd < end ? text[extEnd] : undefined
    if (!isValidExtTrailingChar(afterChar)) {
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    const rawExt = text.slice(i + 1, extEnd)
    const extLower = rawExt.toLowerCase()
    const directlyAfterSlash = wordStart === segStart
    const asciiStemLen = i - asciiStart
    const asciiBoundaryClean = asciiStart === wordStart || text.charCodeAt(asciiStart - 1) > 127
    const isDottedChain = prevDotIdx === i - 2 && isAsciiLetterCode(prevCc)
    const isSingleLetterStem =
      asciiStemLen === 1 && isAsciiLetterCode(prevCc) && asciiBoundaryClean
    const isCitationPrefix =
      !directlyAfterSlash &&
      asciiBoundaryClean &&
      asciiStemLen >= 2 &&
      asciiStemLen <= 6 &&
      CITATION_PREFIXES.has(text.slice(asciiStart, i).toLowerCase())

    if (extLen === 1) {
      if (
        SINGLE_CHAR_FILE_EXTENSIONS.has(extLower) &&
        !isDottedChain &&
        !(isSingleLetterStem && (!directlyAfterSlash || afterChar === '.')) &&
        !(skipProseNumericSingleLetterExt && isPureNumericStem && !directlyAfterSlash && !hasSlashInRange) &&
        !isCitationPrefix
      ) {
        return true
      }
      prevDotIdx = i
      asciiStart = i + 1
      continue
    }

    if (isAsciiLetterCode(rawExt.charCodeAt(0))) {
      if (isPureNumericStem && SCIENTIFIC_EXP_EXT_RE.test(rawExt)) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      if (isCitationPrefix) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      // Space-preceded prose-only scientific guards (ONLY enabled for Han-prefixed POSIX and A:/B: prose,
      // NEVER for real C:-Z: Windows drives so `C:/实验 A.xlsx`, `C:/Scan A.xrdml`, `C:/my data.csv.` are never suppressed):
      if (allowProseAbbrevGuards && !directlyAfterSlash && !hasSlashInRange) {
        // 1) Binomial species abbreviations (`E.coli`, `A.thaliana`, `C.elegans`, `S.aureus`, `B.subtilis`)
        if (
          asciiStart === wordStart &&
          isSingleLetterStem &&
          prevCc >= 65 &&
          prevCc <= 90 &&
          LATIN_SPECIES_EPITHET_RE.test(rawExt)
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        // 2) Known dotted scientific/catalog abbreviations (`Cat.No.`, `mol.wt.`, `sp.gr.`, `std.dev.`, `rel.hum.`)
        if (
          afterChar === '.' &&
          asciiStart === wordStart &&
          asciiStemLen >= 2 &&
          asciiStemLen <= 6 &&
          extLen <= 3 &&
          DOTTED_PROSE_ABBREVS.has(`${text.slice(asciiStart, i).toLowerCase()}.${extLower}`)
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        // 3) Parenthesized chemical/statistical annotations (`(wt.pct)`, `(conc.HCl)`, `(sat.NaCl)`, `(approx.val.)`)
        const nextAfterDot = afterChar === '.' && extEnd + 1 < end ? text[extEnd + 1] : undefined
        if (
          parenDepth > 0 &&
          (afterChar === ')' ||
            afterChar === '）' ||
            nextAfterDot === ')' ||
            nextAfterDot === '）')
        ) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
        // 4) Public web domains in prose (`doi.org`, `nature.com`, `pubmed.gov`, `github.io`, `ASP.NET`)
        if (PUBLIC_WEB_TLDS.has(extLower) && asciiStart === wordStart && asciiStemLen >= 2) {
          prevDotIdx = i
          asciiStart = i + 1
          continue
        }
      }
      // 5) TitleCase/PascalCase JS framework names in prose (`Node.js`, `Alpine.js`, `Vue.js`)
      if (
        extLower === 'js' &&
        !directlyAfterSlash &&
        !hasSlashInRange &&
        isCapitalizedAsciiIdentifier(text, wordStart, i)
      ) {
        prevDotIdx = i
        asciiStart = i + 1
        continue
      }
      return true
    }

    if (DIGIT_LEADING_FILE_EXTENSIONS.has(extLower)) {
      return true
    }

    prevDotIdx = i
    asciiStart = i + 1
  }

  return false
}

function isNonDirectorySlash(text: string, clauseStart: number, slashIdx: number, clauseEnd: number): boolean {
  let leftStart = slashIdx - 1
  while (leftStart >= clauseStart) {
    const cc = text.charCodeAt(leftStart)
    if (isWhitespaceCode(cc) || isOpeningBracketCode(cc) || cc === 47) {
      break
    }
    leftStart -= 1
  }
  const leftTok = text.slice(leftStart + 1, slashIdx)
  if (leftTok.length === 0) {
    return true
  }

  let rightEnd = slashIdx + 1
  while (rightEnd < clauseEnd) {
    const cc = text.charCodeAt(rightEnd)
    if (
      isWhitespaceCode(cc) ||
      cc === 47 ||
      cc === 41 ||
      cc === 93 ||
      cc === 0xFF09 ||
      cc === 0x3011 ||
      cc === 44
    ) {
      break
    }
    rightEnd += 1
  }
  const rightTok = text.slice(slashIdx + 1, rightEnd)
  if (rightTok.length === 0) {
    return true
  }

  // Scientific unit pairs (`mg/mL`, `CFU/mL`, `mg/dL`, `°/min`, `kJ/mol`, `v/v`, ...)
  if (SCIENTIFIC_UNIT_TOKENS.has(leftTok) && SCIENTIFIC_UNIT_TOKENS.has(rightTok)) {
    return true
  }

  // Pure numeric ratios (`1/2`, `1000/50/10`, `1/2/3`)
  if (PURE_NUMBER_TOKEN_RE.test(leftTok) && PURE_NUMBER_TOKEN_RE.test(rightTok)) {
    return true
  }

  // Quantity + unit/unit (`10 CFU/mL`, `5 °/min`, `100 copies/μL`)
  if (SCIENTIFIC_UNIT_TOKENS.has(rightTok) && leftStart >= clauseStart && isWhitespaceCode(text.charCodeAt(leftStart))) {
    let prevEnd = leftStart
    while (prevEnd > clauseStart && isWhitespaceCode(text.charCodeAt(prevEnd - 1))) {
      prevEnd -= 1
    }
    let prevStart = prevEnd - 1
    while (prevStart >= clauseStart) {
      const cc = text.charCodeAt(prevStart)
      if (isWhitespaceCode(cc) || isOpeningBracketCode(cc) || cc === 47) {
        break
      }
      prevStart -= 1
    }
    const prevTok = text.slice(prevStart + 1, prevEnd)
    if (PURE_NUMBER_TOKEN_RE.test(prevTok)) {
      return true
    }
  }

  return false
}

/**
 * Strictly O(clauseEnd - clauseStart) check for extensionless space-containing Windows directory paths
 * (e.g., `C:/My Documents/Experiment Data`, `D:/工作 资料/合成 数据`) while avoiding scientific units/ratios/prose.
 */
function hasExtensionlessWindowsDirectoryPath(
  text: string,
  driveMatchIndex: number,
  clauseStart: number,
  clauseEnd: number,
  firstToken: string,
): boolean {
  // Extensionless heuristic only applies to real C:-Z: drives (never A:/B: scientific labels like `溶液A：/对照`)
  const driveUpper = text.charCodeAt(driveMatchIndex) & ~32
  if (driveUpper < 67 || driveUpper > 90) {
    return false
  }
  if (DECIMAL_RATIO_PREFIX_RE.test(firstToken)) {
    return false
  }

  let parenDepth = 0
  let firstValidSlash = -1

  for (let i = clauseStart; i < clauseEnd; i += 1) {
    const cc = text.charCodeAt(i)
    if (cc === 40 || cc === 0xFF08) {
      parenDepth += 1
      continue
    }
    if (cc === 41 || cc === 0xFF09) {
      if (parenDepth > 0) {
        parenDepth -= 1
      }
      continue
    }
    if (cc === 47 && parenDepth === 0 && i > clauseStart && i < clauseEnd - 1) {
      if (!isNonDirectorySlash(text, clauseStart, i, clauseEnd)) {
        if (firstValidSlash === -1) {
          firstValidSlash = i
        }
      }
    }
  }

  if (firstValidSlash === -1) {
    return false
  }

  const beforeFirstSlash = text.slice(clauseStart, firstValidSlash)
  if (PROSE_CONJUNCTION_RE.test(beforeFirstSlash)) {
    return false
  }
  if (WINDOWS_DIR_HINT_RE.test(beforeFirstSlash)) {
    return true
  }

  // Without an explicit OS folder hint, require clause-start drive AND a multi-word (or multi-slash) tail
  if (isAtPathClauseStart(text, driveMatchIndex)) {
    for (let i = firstValidSlash + 1; i < clauseEnd; i += 1) {
      const cc = text.charCodeAt(i)
      if (isWhitespaceCode(cc) || cc === 47) {
        return true
      }
    }
  }
  return false
}

function hasSlashInRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 47) {
      return true
    }
  }
  return false
}

function hasWindowsForwardSlashPath(text: string): boolean {
  WINDOWS_DRIVE_FORWARDSLASH_G_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WINDOWS_DRIVE_FORWARDSLASH_G_RE.exec(text)) !== null) {
    const driveIdx = match.index
    const startAfterSlash = driveIdx + match[0].length
    if (startAfterSlash >= text.length) {
      continue
    }

    // 1) Inspect space-free first token in O(firstToken.length) — stops at NTFS-illegal `:`/`?`
    //    and `；`/`？` (keeps `。`/`，`/`！` inside legal Windows paths like `C:/例子。记录.csv`,
    //    `C:/Raw。Data/trace.csv`, `C:/数据，汇总/记录.xlsx`, `C:/重要！数据/results.xlsx`).
    let firstTokEnd = startAfterSlash
    while (firstTokEnd < text.length) {
      const cc = text.charCodeAt(firstTokEnd)
      if (
        isWhitespaceCode(cc) ||
        cc === 58 ||
        cc === 63 ||
        cc === 34 ||
        cc === 60 ||
        cc === 62 ||
        cc === 124 ||
        cc === 0xFF1B ||
        cc === 0xFF1F
      ) {
        break
      }
      firstTokEnd += 1
    }
    const firstToken = text.slice(startAfterSlash, firstTokEnd)
    if (firstToken.length === 0 || DOTTED_UNIT_ONLY_RE.test(firstToken)) {
      continue
    }
    const atClauseStart = isAtPathClauseStart(text, driveIdx)
    if (!atClauseStart && DECIMAL_RATIO_PREFIX_RE.test(firstToken)) {
      continue
    }
    if (WINDOWS_KNOWN_ROOT_RE.test(firstToken)) {
      return true
    }

    const firstSlash = firstToken.indexOf('/')
    if (firstSlash > 0 && firstSlash < firstToken.length - 1) {
      return true
    }
    if (scanRangeForFileExtension(text, startAfterSlash, firstTokEnd, false, false)) {
      return true
    }

    // 2) Space-containing clause scan strictly bounded by Windows clause breaks (including `:`, so pairwise disjoint -> O(N) total).
    const clauseEnd = findWindowsClauseEnd(text, startAfterSlash)
    if (clauseEnd <= firstTokEnd) {
      continue
    }

    const clauseHasSlash = hasSlashInRange(text, startAfterSlash, clauseEnd)
    const driveUpper = text.charCodeAt(driveIdx) & ~32
    const isNonWindowsDriveLabel = driveUpper < 67 || driveUpper > 90
    const skipProseNumericSingleExt = !atClauseStart && isNonWindowsDriveLabel
    if (
      scanRangeForFileExtension(
        text,
        startAfterSlash,
        clauseEnd,
        skipProseNumericSingleExt,
        isNonWindowsDriveLabel,
      )
    ) {
      return true
    }

    if (
      clauseHasSlash &&
      hasExtensionlessWindowsDirectoryPath(text, driveIdx, startAfterSlash, clauseEnd, firstToken)
    ) {
      return true
    }
  }
  return false
}

function findPosixSubdirTailEnd(text: string, start: number): number {
  const clauseEnd = findPosixClauseEnd(text, start)
  // Stop before any later whitespace-delimited token that contains `/` so a non-cue
  // subdirectory scan never skips a subsequent path token while staying strictly O(N).
  let wordStart = start
  for (let i = start; i < clauseEnd; i += 1) {
    const cc = text.charCodeAt(i)
    if (isWhitespaceCode(cc)) {
      wordStart = i + 1
      continue
    }
    if (cc === 47 && wordStart > start) {
      return wordStart
    }
  }
  return clauseEnd
}

function hasExplicitCuePosixFilePath(text: string): boolean {
  POSIX_SYS_ROOT_G_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = POSIX_SYS_ROOT_G_RE.exec(text)) !== null) {
    const startAfterSlash = match.index + match[0].length
    if (startAfterSlash >= text.length) {
      continue
    }
    const prefixSlice = text.slice(Math.max(0, match.index - 12), match.index)
    if (!POSIX_EXPLICIT_PATH_CUE_PREFIX_RE.test(prefixSlice)) {
      continue
    }
    const winClauseEnd = findWindowsClauseEnd(text, startAfterSlash)
    if (winClauseEnd > startAfterSlash) {
      if (scanRangeForFileExtension(text, startAfterSlash, winClauseEnd, false, false)) {
        return true
      }
      POSIX_SYS_ROOT_G_RE.lastIndex = winClauseEnd
    }
  }
  return false
}

function hasSubdirPosixFilePath(text: string): boolean {
  POSIX_SYS_ROOT_G_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = POSIX_SYS_ROOT_G_RE.exec(text)) !== null) {
    const startAfterSlash = match.index + match[0].length
    if (startAfterSlash >= text.length) {
      continue
    }
    const prefixSlice = text.slice(Math.max(0, match.index - 12), match.index)
    if (POSIX_EXPLICIT_PATH_CUE_PREFIX_RE.test(prefixSlice)) {
      continue
    }
    // Subdirectory signal without explicit cue: allow `。`/`，` inside a space-free subdir segment
    // immediately preceding `/<filename.ext>` (e.g. `某项/storage/实验。复测/原图.jpg`) while
    // keeping post-`/` clause breaks so `温度/tmp/湿度/压力。见图.png` remains accepted and
    // never skipping a later `/<root>/` match.
    const winClauseEnd = findWindowsClauseEnd(text, startAfterSlash)
    let tokIdx = startAfterSlash
    let subdirSlashIdx = -1
    while (tokIdx < winClauseEnd && !isWhitespaceCode(text.charCodeAt(tokIdx))) {
      if (text.charCodeAt(tokIdx) === 47 && tokIdx > startAfterSlash && tokIdx < winClauseEnd - 1) {
        subdirSlashIdx = tokIdx
        break
      }
      tokIdx += 1
    }
    if (subdirSlashIdx !== -1) {
      const tailStart = subdirSlashIdx + 1
      const tailClauseEnd = findPosixSubdirTailEnd(text, tailStart)
      if (tailClauseEnd > tailStart) {
        if (scanRangeForFileExtension(text, tailStart, tailClauseEnd, false, true)) {
          return true
        }
        POSIX_SYS_ROOT_G_RE.lastIndex = tailClauseEnd
      }
    }
  }
  return false
}

function hasOrdinaryPosixFilePath(text: string): boolean {
  POSIX_SYS_ROOT_G_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = POSIX_SYS_ROOT_G_RE.exec(text)) !== null) {
    const startAfterSlash = match.index + match[0].length
    if (startAfterSlash >= text.length) {
      continue
    }
    const prefixSlice = text.slice(Math.max(0, match.index - 12), match.index)
    const hasExplicitCue = POSIX_EXPLICIT_PATH_CUE_PREFIX_RE.test(prefixSlice)
    const clauseEnd = findPosixClauseEnd(text, startAfterSlash)
    if (clauseEnd > startAfterSlash) {
      if (scanRangeForFileExtension(text, startAfterSlash, clauseEnd, false, !hasExplicitCue)) {
        return true
      }
      POSIX_SYS_ROOT_G_RE.lastIndex = clauseEnd
    }
  }
  return false
}

function isPrivatePath(raw: string, stripped: string): boolean {
  const winNfkc = normalizeForWindowsPathScan(stripped)
  const posixNfkc = normalizeForPosixPathScan(stripped)

  const winVariants: string[] = [raw]
  if (stripped !== raw) {
    winVariants.push(stripped)
  }
  if (winNfkc !== raw && winNfkc !== stripped) {
    winVariants.push(winNfkc)
  }

  for (const text of winVariants) {
    if (
      WINDOWS_BACKSLASH_PATH_RE.test(text) ||
      hasWindowsForwardSlashPath(text) ||
      UNC_PATH_RE.test(text) ||
      POSIX_HOME_PATH_RE.test(text) ||
      POSIX_SYS_PATH_NON_HAN_RE.test(text) ||
      POSIX_SYS_PATH_ASCII_SEG_RE.test(text) ||
      hasExplicitCuePosixFilePath(text) ||
      hasSubdirPosixFilePath(text) ||
      ANDROID_APP_DATA_PATH_RE.test(text) ||
      TILDE_HOME_PATH_RE.test(text) ||
      LOCAL_OR_ANDROID_URI_RE.test(text)
    ) {
      return true
    }
  }

  const posixVariants: string[] = [raw]
  if (stripped !== raw) {
    posixVariants.push(stripped)
  }
  if (posixNfkc !== raw && posixNfkc !== stripped) {
    posixVariants.push(posixNfkc)
  }
  for (const text of posixVariants) {
    if (hasOrdinaryPosixFilePath(text)) {
      return true
    }
  }

  return false
}

function matchesHistoricalCode(text: string): boolean {
  return HISTORICAL_CODE_MULTI_RE.test(text) || HISTORICAL_CODE_SINGLE_RE.test(text)
}

function scanTextForHygieneIssues(
  text: string,
  path: string,
  issues: StarterTemplateAuditIssue[],
): void {
  const stripped = stripInvisibleAndFoldDashes(text)
  const nfkc = normalizeNfkcAndFoldDashes(text)

  const checkAny = (
    code: StarterTemplateAuditIssueCode,
    predicate: (value: string) => boolean,
    message: string,
  ): void => {
    if (predicate(text) || predicate(stripped) || predicate(nfkc)) {
      issues.push({ code, path, message })
    }
  }

  checkAny(
    'FORBIDDEN_UUID',
    (value) => UUID_RE.test(value),
    'Starter template text must not contain UUID identifiers.',
  )
  checkAny(
    'FORBIDDEN_EMAIL',
    (value) => EMAIL_RE.test(value),
    'Starter template text must not contain email addresses.',
  )
  if (isPrivatePath(text, stripped)) {
    issues.push({
      code: 'FORBIDDEN_PRIVATE_PATH',
      path,
      message: 'Starter template text must not contain local or network file paths.',
    })
  }
  checkAny(
    'FORBIDDEN_HISTORICAL_CODE',
    matchesHistoricalCode,
    'Starter template text must not contain historical record, sample, or batch codes.',
  )
  checkAny(
    'FORBIDDEN_HISTORICAL_DATE',
    (value) => HISTORICAL_DATE_RE.test(value),
    'Starter template text must not contain hardcoded calendar dates.',
  )
}

function scanKeyForHygieneIssues(
  keyText: string,
  path: string,
  issues: StarterTemplateAuditIssue[],
): void {
  const stripped = stripInvisibleAndFoldDashes(keyText)
  const nfkc = normalizeNfkcAndFoldDashes(keyText)

  if (UUID_RE.test(keyText) || UUID_RE.test(stripped) || UUID_RE.test(nfkc)) {
    issues.push({
      code: 'FORBIDDEN_UUID',
      path,
      message: 'Starter template key must not contain UUID identifiers.',
    })
  }
  if (
    KEY_HISTORICAL_CODE_RE.test(keyText) ||
    KEY_HISTORICAL_CODE_RE.test(stripped) ||
    KEY_HISTORICAL_CODE_RE.test(nfkc)
  ) {
    issues.push({
      code: 'FORBIDDEN_HISTORICAL_CODE',
      path,
      message: 'Starter template key must not contain historical record, sample, or batch codes.',
    })
  }
  if (
    HISTORICAL_DATE_RE.test(keyText) ||
    HISTORICAL_DATE_RE.test(stripped) ||
    HISTORICAL_DATE_RE.test(nfkc)
  ) {
    issues.push({
      code: 'FORBIDDEN_HISTORICAL_DATE',
      path,
      message: 'Starter template key must not contain hardcoded calendar dates.',
    })
  }
}

function auditSnapshotTextsAndKeys(
  snapshot: unknown,
  issues: StarterTemplateAuditIssue[],
): void {
  if (!isPlainSnapshotRecord(snapshot)) {
    return
  }

  if (typeof snapshot.key === 'string') {
    scanKeyForHygieneIssues(snapshot.key, 'key', issues)
  }
  if (typeof snapshot.title === 'string') {
    scanTextForHygieneIssues(snapshot.title, 'title', issues)
  }

  if (!Array.isArray(snapshot.modules)) {
    return
  }

  for (let moduleIndex = 0; moduleIndex < snapshot.modules.length; moduleIndex += 1) {
    const section = snapshot.modules[moduleIndex]
    if (!isPlainSnapshotRecord(section)) {
      continue
    }
    const sectionPath = `modules[${moduleIndex}]`
    if (typeof section.key === 'string') {
      scanKeyForHygieneIssues(section.key, `${sectionPath}.key`, issues)
    }
    if (typeof section.label === 'string') {
      scanTextForHygieneIssues(section.label, `${sectionPath}.label`, issues)
    }

    if (!Array.isArray(section.fields)) {
      continue
    }

    for (let fieldIndex = 0; fieldIndex < section.fields.length; fieldIndex += 1) {
      const field = section.fields[fieldIndex]
      if (!isPlainSnapshotRecord(field)) {
        continue
      }
      const fieldPath = `${sectionPath}.fields[${fieldIndex}]`

      if (typeof field.key === 'string') {
        scanKeyForHygieneIssues(field.key, `${fieldPath}.key`, issues)
      }
      if (typeof field.hint === 'string') {
        scanTextForHygieneIssues(field.hint, `${fieldPath}.hint`, issues)
      }

      const def = field.definition
      if (!isPlainSnapshotRecord(def)) {
        continue
      }
      const defPath = `${fieldPath}.definition`

      const textKeys = ['label', 'meaning', 'subject', 'method', 'timepoint', 'reference'] as const
      for (const textKey of textKeys) {
        const textVal = def[textKey]
        if (typeof textVal === 'string') {
          scanTextForHygieneIssues(textVal, `${defPath}.${textKey}`, issues)
        }
      }

      const input = def.input
      if (!isPlainSnapshotRecord(input)) {
        continue
      }
      const inputPath = `${defPath}.input`

      if (typeof input.unit === 'string') {
        scanTextForHygieneIssues(input.unit, `${inputPath}.unit`, issues)
      }

      if (Array.isArray(input.options)) {
        for (let optIndex = 0; optIndex < input.options.length; optIndex += 1) {
          const option = input.options[optIndex]
          if (typeof option === 'string') {
            scanTextForHygieneIssues(option, `${inputPath}.options[${optIndex}]`, issues)
          }
        }
      }

      if (Array.isArray(input.columns)) {
        for (let colIndex = 0; colIndex < input.columns.length; colIndex += 1) {
          const column = input.columns[colIndex]
          if (!isPlainSnapshotRecord(column)) {
            continue
          }
          const colPath = `${inputPath}.columns[${colIndex}]`
          if (typeof column.key === 'string') {
            scanKeyForHygieneIssues(column.key, `${colPath}.key`, issues)
          }
          if (typeof column.label === 'string') {
            scanTextForHygieneIssues(column.label, `${colPath}.label`, issues)
          }

          const colInput = column.input
          if (!isPlainSnapshotRecord(colInput)) {
            continue
          }
          const colInputPath = `${colPath}.input`

          if (typeof colInput.unit === 'string') {
            scanTextForHygieneIssues(colInput.unit, `${colInputPath}.unit`, issues)
          }

          if (Array.isArray(colInput.options)) {
            for (let optIndex = 0; optIndex < colInput.options.length; optIndex += 1) {
              const option = colInput.options[optIndex]
              if (typeof option === 'string') {
                scanTextForHygieneIssues(option, `${colInputPath}.options[${optIndex}]`, issues)
              }
            }
          }
        }
      }
    }
  }
}

function cloneScalarInput(input: ReadonlyScalarInput): MutableScalarInput {
  switch (input.kind) {
    case 'text':
      return { kind: 'text' }
    case 'datetime':
      return { kind: 'datetime' }
    case 'reference':
      return { kind: 'reference' }
    case 'quantity':
      return { kind: 'quantity', unit: input.unit }
    case 'single':
      return { kind: 'single', options: [...input.options] }
    case 'multiple':
      return { kind: 'multiple', options: [...input.options] }
  }
}

function cloneFieldInput(input: ReadonlyFieldInput): FieldInput {
  if (input.kind === 'table') {
    return {
      kind: 'table',
      columns: input.columns.map((column) => ({
        key: column.key,
        label: column.label,
        input: cloneScalarInput(column.input),
      })),
    }
  }
  return cloneScalarInput(input)
}

function cloneFieldDefinition(definition: ReadonlyFieldDefinition): FieldDefinition {
  return {
    label: definition.label,
    meaning: definition.meaning,
    subject: definition.subject,
    method: definition.method,
    role: definition.role,
    ...(definition.timepoint !== undefined ? { timepoint: definition.timepoint } : {}),
    ...(definition.reference !== undefined ? { reference: definition.reference } : {}),
    input: cloneFieldInput(definition.input),
  }
}

function cloneValidatedTemplateMutable(template: StarterTemplate): MutableStarterTemplate {
  return {
    key: template.key,
    title: template.title,
    ...(template.rowKind !== undefined ? { rowKind: template.rowKind } : {}),
    modules: template.modules.map((section) => ({
      key: section.key,
      label: section.label,
      hidden: section.hidden,
      fields: section.fields.map((field) => ({
        key: field.key,
        definition: cloneFieldDefinition(field.definition),
        ...(field.hint !== undefined ? { hint: field.hint } : {}),
        hidden: field.hidden,
        compare: field.compare,
        archivePrompt: field.archivePrompt,
      })),
    })),
  }
}

function assertAndCloneStarterTemplate(candidate: unknown): StarterTemplate {
  const validated = validateStarterTemplate(candidate)
  if (!validated.ok) {
    throw new Error('INVALID_STARTER_TEMPLATE')
  }
  return validated.template
}

export function cloneStarterTemplate(template: StarterTemplate): StarterTemplate {
  return assertAndCloneStarterTemplate(template)
}

export function auditStarterTemplateHygiene(
  template: StarterTemplate,
): readonly StarterTemplateAuditIssue[] {
  const snap = snapshotUntrustedTree(template)
  const issues: StarterTemplateAuditIssue[] = [...snap.issues]
  if (snap.hasFatalError && issues.length === 0) {
    issues.push({
      code: 'INVALID_CONTRACT_SHAPE',
      path: '$',
      message: 'Starter template contains an invalid or oversized structure.',
    })
  }
  auditSnapshotTextsAndKeys(snap.value, issues)
  return issues
}

export function validateStarterTemplate(candidate: unknown): StarterTemplateValidationResult {
  const snap = snapshotUntrustedTree(candidate)
  const issues: StarterTemplateAuditIssue[] = [...snap.issues]

  if (!isPlainSnapshotRecord(snap.value)) {
    if (issues.length === 0) {
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path: '$',
        message: 'Starter template must be a plain object.',
      })
    }
    return { ok: false, issues }
  }

  const root = snap.value
  if (Array.isArray(root.modules)) {
    const modules = root.modules
    const modulesLen = getSnapshotArrayLength(modules, snap)
    if (modulesLen > MAX_MODULES) {
      issues.push({
        code: 'EXCESSIVE_MODULES',
        path: 'modules',
        message: `Starter template exceeds maximum module count of ${MAX_MODULES}.`,
      })
    }

    const seenModuleKeys = new Set<string>()
    const seenFieldKeys = new Set<string>()
    let totalFields = 0
    let reportedTotalFieldOverflow = false

    for (let moduleIndex = 0; moduleIndex < modules.length; moduleIndex += 1) {
      const section = modules[moduleIndex]
      if (!isPlainSnapshotRecord(section)) {
        continue
      }
      const sectionPath = `modules[${moduleIndex}]`
      if (typeof section.key === 'string') {
        if (seenModuleKeys.has(section.key)) {
          issues.push({
            code: 'DUPLICATE_MODULE_KEY',
            path: `${sectionPath}.key`,
            message: `Duplicate module key "${section.key}".`,
          })
        } else {
          seenModuleKeys.add(section.key)
        }
      }

      if (!Array.isArray(section.fields)) {
        continue
      }
      const fields = section.fields
      const fieldsLen = getSnapshotArrayLength(fields, snap)
      if (fieldsLen > MAX_FIELDS_PER_MODULE) {
        issues.push({
          code: 'EXCESSIVE_FIELDS',
          path: `${sectionPath}.fields`,
          message: `Module exceeds maximum field count of ${MAX_FIELDS_PER_MODULE}.`,
        })
      }

      if (snap.oversizedArrayLengths.has(fields)) {
        totalFields += fieldsLen
        if (totalFields > MAX_TOTAL_FIELDS && !reportedTotalFieldOverflow) {
          reportedTotalFieldOverflow = true
        }
        continue
      }

      for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
        totalFields += 1
        const fieldPath = `${sectionPath}.fields[${fieldIndex}]`
        if (totalFields > MAX_TOTAL_FIELDS && !reportedTotalFieldOverflow) {
          reportedTotalFieldOverflow = true
          issues.push({
            code: 'EXCESSIVE_FIELDS',
            path: fieldPath,
            message: `Starter template exceeds maximum total field count of ${MAX_TOTAL_FIELDS}.`,
          })
        }

        const field = fields[fieldIndex]
        if (!isPlainSnapshotRecord(field)) {
          continue
        }

        if (typeof field.key === 'string') {
          if (seenFieldKeys.has(field.key)) {
            issues.push({
              code: 'DUPLICATE_FIELD_KEY',
              path: `${fieldPath}.key`,
              message: `Duplicate field key "${field.key}".`,
            })
          } else {
            seenFieldKeys.add(field.key)
          }
        }

        const def = field.definition
        const defPath = `${fieldPath}.definition`
        if (isPlainSnapshotRecord(def)) {
          const input = def.input
          if (isPlainSnapshotRecord(input) && input.kind === 'table' && Array.isArray(input.columns)) {
            const columns = input.columns
            const columnsLen = getSnapshotArrayLength(columns, snap)
            if (columnsLen > MAX_COLUMNS_PER_TABLE) {
              issues.push({
                code: 'EXCESSIVE_COLUMNS',
                path: `${defPath}.input.columns`,
                message: `Table field exceeds maximum column count of ${MAX_COLUMNS_PER_TABLE}.`,
              })
            }
            const seenColumnKeys = new Set<string>()
            for (let colIndex = 0; colIndex < columns.length; colIndex += 1) {
              const column = columns[colIndex]
              if (!isPlainSnapshotRecord(column)) {
                continue
              }
              if (typeof column.key === 'string') {
                if (seenColumnKeys.has(column.key)) {
                  issues.push({
                    code: 'DUPLICATE_COLUMN_KEY',
                    path: `${defPath}.input.columns[${colIndex}].key`,
                    message: `Duplicate table column key "${column.key}".`,
                  })
                } else {
                  seenColumnKeys.add(column.key)
                }
              }
            }
          }
        }

        let fieldDefValid = false
        try {
          fieldDefValid = isFieldDefinition(def)
        } catch {
          fieldDefValid = false
        }
        if (!fieldDefValid) {
          issues.push({
            code: 'INVALID_FIELD_DEFINITION',
            path: defPath,
            message: 'Field definition does not satisfy contract requirements.',
          })
        }
      }
    }
  }

  let contractValid = false
  if (!snap.hasFatalError) {
    try {
      contractValid = isStarterTemplate(root)
    } catch {
      contractValid = false
    }
  }

  if (!contractValid) {
    if (issues.length === 0) {
      issues.push({
        code: 'INVALID_CONTRACT_SHAPE',
        path: '$',
        message: 'Candidate does not satisfy the starter template contract.',
      })
    }
    return { ok: false, issues }
  }

  auditSnapshotTextsAndKeys(root, issues)
  if (issues.length > 0) {
    return { ok: false, issues }
  }

  return {
    ok: true,
    template: cloneValidatedTemplateMutable(root as StarterTemplate),
  }
}

function extractDescriptorsFromValidatedTemplate(
  safeTemplate: StarterTemplate,
): readonly StarterFieldDescriptor[] {
  const descriptors: StarterFieldDescriptor[] = []
  let globalOrder = 0

  for (let moduleIndex = 0; moduleIndex < safeTemplate.modules.length; moduleIndex += 1) {
    const section = safeTemplate.modules[moduleIndex]
    if (section === undefined) {
      continue
    }
    for (let fieldIndex = 0; fieldIndex < section.fields.length; fieldIndex += 1) {
      const field = section.fields[fieldIndex]
      if (field === undefined) {
        continue
      }
      descriptors.push({
        moduleIndex,
        moduleKey: section.key,
        moduleLabel: section.label,
        moduleHidden: section.hidden,
        fieldIndex,
        globalOrder,
        key: field.key,
        hidden: field.hidden,
        compare: field.compare,
        archivePrompt: field.archivePrompt,
        ...(field.hint !== undefined ? { hint: field.hint } : {}),
        definition: cloneFieldDefinition(field.definition),
      })
      globalOrder += 1
    }
  }

  return descriptors
}

export function extractStarterFieldDescriptors(
  template: StarterTemplate,
): readonly StarterFieldDescriptor[] {
  const safeTemplate = assertAndCloneStarterTemplate(template)
  return extractDescriptorsFromValidatedTemplate(safeTemplate)
}

function snapshotUntrustedPins(pins: unknown): TemplatePin[] {
  let isArr: boolean
  let proto: unknown
  try {
    isArr = Array.isArray(pins)
    if (!isArr) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    proto = Object.getPrototypeOf(pins)
  } catch {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  if (proto !== Array.prototype) {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }

  let len: unknown
  try {
    len = (pins as unknown[]).length
  } catch {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_TOTAL_FIELDS) {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }

  let arrayOwnKeys: (string | symbol)[]
  try {
    arrayOwnKeys = Reflect.ownKeys(pins as object)
  } catch {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  for (const ownKey of arrayOwnKeys) {
    if (typeof ownKey === 'symbol') {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    if (ownKey !== 'length' && !isCanonicalArrayIndex(ownKey, len)) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
  }

  const cloned: TemplatePin[] = []
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i)
    let elemDesc: PropertyDescriptor | undefined
    let rawPin: unknown
    try {
      elemDesc = Object.getOwnPropertyDescriptor(pins as object, indexKey)
      if (elemDesc === undefined || !elemDesc.enumerable) {
        throw new Error('INVALID_WRITE_TEMPLATE')
      }
      rawPin = (pins as Record<string, unknown>)[indexKey]
    } catch {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }

    if (typeof rawPin !== 'object' || rawPin === null) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }

    let pinIsArr: boolean
    let pinProto: unknown
    let ownKeys: (string | symbol)[]
    try {
      pinIsArr = Array.isArray(rawPin)
      pinProto = Object.getPrototypeOf(rawPin)
      ownKeys = Reflect.ownKeys(rawPin)
    } catch {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    if (pinIsArr || (pinProto !== Object.prototype && pinProto !== null)) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    if (ownKeys.length !== ALLOWED_PIN_KEYS.size) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }

    const pinValues = new Map<string, unknown>()
    for (const ownKey of ownKeys) {
      if (typeof ownKey === 'symbol' || !ALLOWED_PIN_KEYS.has(ownKey)) {
        throw new Error('INVALID_WRITE_TEMPLATE')
      }
      let desc: PropertyDescriptor | undefined
      let val: unknown
      try {
        desc = Object.getOwnPropertyDescriptor(rawPin, ownKey)
        if (desc === undefined || !desc.enumerable) {
          throw new Error('INVALID_WRITE_TEMPLATE')
        }
        val = (rawPin as Record<string, unknown>)[ownKey]
      } catch {
        throw new Error('INVALID_WRITE_TEMPLATE')
      }
      pinValues.set(ownKey, val)
    }

    const key = pinValues.get('key')
    const fieldId = pinValues.get('fieldId')
    const fieldVersionId = pinValues.get('fieldVersionId')
    const version = pinValues.get('version')
    if (
      typeof key !== 'string' ||
      typeof fieldId !== 'string' ||
      typeof fieldVersionId !== 'string' ||
      typeof version !== 'number'
    ) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    cloned.push({ key, fieldId, fieldVersionId, version })
  }

  return cloned
}

export function buildCreateTemplateCommand(
  template: StarterTemplate,
  pins: readonly TemplatePin[],
): WriteTemplate {
  const validated = validateStarterTemplate(template)
  if (!validated.ok) {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  const clonedPins = snapshotUntrustedPins(pins)
  const command: CreateTemplateCommand = {
    action: 'create',
    content: cloneValidatedTemplateMutable(validated.template),
    pins: clonedPins,
  }
  if (!isWriteTemplate(command)) {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  return command
}

function readBatchHintOptions(
  options: unknown,
): {
  readonly templateId?: string | undefined
  readonly fallbackRowKind?: RowKind | undefined
} {
  if (options === undefined) {
    return {}
  }

  let isPlain = false
  try {
    if (typeof options === 'object' && options !== null && !Array.isArray(options)) {
      const proto: unknown = Object.getPrototypeOf(options)
      isPlain = proto === Object.prototype || proto === null
      if (isPlain) {
        Reflect.ownKeys(options)
      }
    }
  } catch {
    throw new Error('INVALID_TEMPLATE_ID')
  }
  if (!isPlain) {
    throw new Error('INVALID_TEMPLATE_ID')
  }

  const optsObj = options as Record<string, unknown>

  let rawFallbackRowKind: unknown = undefined
  try {
    const desc = Object.getOwnPropertyDescriptor(optsObj, 'fallbackRowKind')
    if (desc !== undefined && desc.enumerable) {
      rawFallbackRowKind = optsObj['fallbackRowKind']
    }
  } catch {
    throw new Error('INVALID_ROW_KIND')
  }

  let fallbackRowKind: RowKind | undefined
  if (rawFallbackRowKind !== undefined) {
    if (typeof rawFallbackRowKind !== 'string' || !VALID_ROW_KINDS.has(rawFallbackRowKind)) {
      throw new Error('INVALID_ROW_KIND')
    }
    fallbackRowKind = rawFallbackRowKind as RowKind
  }

  let rawTemplateId: unknown = undefined
  try {
    const desc = Object.getOwnPropertyDescriptor(optsObj, 'templateId')
    if (desc !== undefined && desc.enumerable) {
      rawTemplateId = optsObj['templateId']
    }
  } catch {
    throw new Error('INVALID_TEMPLATE_ID')
  }

  let templateId: string | undefined
  if (rawTemplateId !== undefined) {
    if (typeof rawTemplateId !== 'string' || !SAFE_TEMPLATE_ID_CHARS_RE.test(rawTemplateId)) {
      throw new Error('INVALID_TEMPLATE_ID')
    }
    const trimmed = rawTemplateId.trim()
    if (trimmed.length > MAX_TEMPLATE_ID_LENGTH) {
      throw new Error('INVALID_TEMPLATE_ID')
    }
    if (trimmed.length > 0) {
      templateId = trimmed
    }
  }

  return {
    ...(templateId !== undefined ? { templateId } : {}),
    ...(fallbackRowKind !== undefined ? { fallbackRowKind } : {}),
  }
}

export function toBatchTemplateHint(
  template: StarterTemplate,
  options?: {
    readonly templateId?: string | undefined
    readonly fallbackRowKind?: RowKind | undefined
  },
): StarterBatchTemplateHint | null {
  const safeTemplate = assertAndCloneStarterTemplate(template)
  const parsedOptions = readBatchHintOptions(options)

  const resolvedRowKind = safeTemplate.rowKind ?? parsedOptions.fallbackRowKind
  if (resolvedRowKind === undefined) {
    return null
  }
  if (!VALID_ROW_KINDS.has(resolvedRowKind)) {
    throw new Error('INVALID_ROW_KIND')
  }

  const seenLabels = new Set<string>()
  const suggestedCommonHeaders: string[] = []
  for (const section of safeTemplate.modules) {
    if (section.hidden) {
      continue
    }
    for (const field of section.fields) {
      if (field.hidden || !field.compare || field.definition.input.kind === 'table') {
        continue
      }
      if (!seenLabels.has(field.definition.label)) {
        seenLabels.add(field.definition.label)
        suggestedCommonHeaders.push(field.definition.label)
      }
    }
  }

  return {
    ...(parsedOptions.templateId !== undefined ? { templateId: parsedOptions.templateId } : {}),
    templateName: safeTemplate.title,
    defaultRowKind: resolvedRowKind,
    suggestedCommonHeaders,
  }
}

function toChoiceOptions(options: readonly string[]): readonly StarterG11FieldChoiceOption[] {
  return options.map((option) => ({ value: option, label: option }))
}

export function buildG11FieldDraftBlueprints(
  template: StarterTemplate,
  pins: readonly TemplatePin[],
): readonly StarterG11FieldBlueprint[] {
  const command = buildCreateTemplateCommand(template, pins)
  if (command.action !== 'create') {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }
  const descriptors = extractDescriptorsFromValidatedTemplate(command.content)
  if (descriptors.length !== command.pins.length) {
    throw new Error('INVALID_WRITE_TEMPLATE')
  }

  const blueprints: StarterG11FieldBlueprint[] = []
  for (let i = 0; i < descriptors.length; i += 1) {
    const descriptor = descriptors[i]
    const pin = command.pins[i]
    if (descriptor === undefined || pin === undefined || descriptor.key !== pin.key) {
      throw new Error('INVALID_WRITE_TEMPLATE')
    }
    const { definition } = descriptor
    const { input } = definition

    let columns: readonly StarterG11TableColumnBlueprint[] | undefined
    if (input.kind === 'table') {
      columns = input.columns.map((column): StarterG11TableColumnBlueprint => ({
        columnKey: column.key,
        columnVersionId: `${pin.fieldVersionId}:${column.key}`,
        version: pin.version,
        label: column.label,
        kind: column.input.kind,
        ...(column.input.kind === 'quantity' ? { unit: column.input.unit } : {}),
        ...(column.input.kind === 'single' || column.input.kind === 'multiple'
          ? { options: toChoiceOptions(column.input.options) }
          : {}),
      }))
    }

    blueprints.push({
      fieldKey: descriptor.key,
      fieldVersionId: pin.fieldVersionId,
      version: pin.version,
      label: definition.label,
      kind: input.kind,
      ...(input.kind === 'quantity' ? { unit: input.unit } : {}),
      meaning: definition.meaning,
      subject: definition.subject,
      method: definition.method,
      ...(descriptor.hint !== undefined ? { description: descriptor.hint } : {}),
      archiveRecommended: descriptor.archivePrompt,
      showInComparison: descriptor.compare,
      hidden: descriptor.moduleHidden || descriptor.hidden,
      ...(input.kind === 'single' || input.kind === 'multiple'
        ? { options: toChoiceOptions(input.options) }
        : {}),
      ...(columns !== undefined ? { columns } : {}),
    })
  }

  return blueprints
}
