import type { DeviceSnapshot } from '../../../contracts/device-snapshot.ts'
import { validateAc39 } from './ac39-evidence.ts'
import {
  buildGoldenAc06Observation,
  buildGoldenDeviceObservation,
  buildGoldenPrd91Observation,
  buildGoldenShortestObservation,
  buildOfflineExpectationManifest,
} from './expectations.ts'
import { buildPrd91Corpus } from './prd91-corpus.ts'
import { buildDeviceCriteriaBundle } from './scripts.ts'
import {
  COUNTED_EXECUTION_STATUSES,
  DEFAULT_G02_SEED,
  FORBIDDEN_AI_PATH_MARKERS,
  type CrossAccountProbeExpectation,
  type DeviceCriteriaBundle,
  type DeviceExpectationManifest,
  type NegativeMutationCase,
  type ObservedDeviceRun,
  type ObservedManagedFile,
  type ObservedPathRun,
  type ObservedPrd91Run,
  type PathExpectationManifest,
  type Prd91ExpectationManifest,
  type ValidationResult,
  type ValidationViolation,
  type ViolationCode,
  type WriteStep,
} from './types.ts'

const FORBIDDEN_ORACLE_BOUNDARY_PATTERN =
  /(?:^|[_-])(?:expected|assert(?:ion)?|oracle|ground[_-]?truth|distinct[_-]?run[_-]?count|should[_-]?(?:pass|fail)|must[_-]?(?:pass|fail)|violation[_-]?code)/i
const FORBIDDEN_ORACLE_PASCAL_PATTERN =
  /(?:Expected|Assert(?:ion)?|GroundTruth|DistinctRunCount|Should(?:Pass|Fail)|Must(?:Pass|Fail)|ViolationCode|Oracle)/

function isForbiddenOracleKey(keyName: string): boolean {
  return (
    FORBIDDEN_ORACLE_BOUNDARY_PATTERN.test(keyName) ||
    FORBIDDEN_ORACLE_PASCAL_PATTERN.test(keyName)
  )
}

const COUNTED_STATUS_SET: ReadonlySet<string> = new Set(COUNTED_EXECUTION_STATUSES)

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
])

const PRD91_RUN_IDS = ['E-017', 'E-018', 'E-019'] as const

const PRD91_EXTERNAL_FILE_LOCATORS: Readonly<Record<string, string>> = {
  F1: 'NMR_L18/1/fid',
  F2: 'NMR_L18/1/acqus',
}

const NEGATED_BUBBLE_PATTERN =
  /(无|未|没有|不|缺|零|否认).*气泡|气泡.*(无|未|没有|不|缺|空|待补|未记录|未观察|未见|消失|不存在)/
const AFFIRMATIVE_BUBBLE_PATTERN =
  /(观察到|出现|产生|可见|有).*气泡|气泡.*(观察到|出现|产生|可见)/

const SENSITIVE_REPORT_KEY_PATTERN =
  /(serial|imei|password|passwd|secret|token|authorization|authheader|cookie|credential|privatekey|personalphoto)/i

const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s+(.+?)\s*$/
const STEPS_HEADING_PATTERN = /(步骤|过程|实验|steps?|process)/i
const EVIDENCE_HEADING_PATTERN = /(依据|来源|原件|证据|evidence|sources?)/i
const TODOS_HEADING_PATTERN = /(待办|未完成|后续|todos?|pending)/i
const MARKDOWN_LIST_ITEM_PATTERN = /^(?:[-*+]|\d+[.)])\s+\S/
const MARKDOWN_TABLE_ROW_PATTERN = /^\|.+\|$/
const MARKDOWN_TABLE_SEP_PATTERN = /^\|[\s:|-]+\|$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeReportKey(rawKey: string): string {
  return rawKey.replace(/[\s_-]+/g, '').toLowerCase()
}

function makeResult(violations: readonly ValidationViolation[]): ValidationResult {
  return {
    ok: violations.length === 0,
    violations,
  }
}

function containsForbiddenAiMarker(value: string): boolean {
  const lower = value.toLowerCase()
  for (const marker of FORBIDDEN_AI_PATH_MARKERS) {
    if (lower.includes(marker.toLowerCase())) {
      return true
    }
  }
  return false
}

function decodeUpToTwice(segment: string): readonly string[] | null {
  const variants: string[] = [segment]
  let current = segment
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const decoded = decodeURIComponent(current)
      variants.push(decoded)
      if (decoded === current) {
        break
      }
      current = decoded
    } catch {
      return null
    }
  }
  return variants
}

export function isAllowedLoopbackHost(rawHost: string): boolean {
  if (typeof rawHost !== 'string' || rawHost.length === 0) {
    return false
  }
  // Reject any whitespace, ASCII control chars, or backslashes
  if (/[\s\u0000-\u001f\u007f\\]/.test(rawHost)) {
    return false
  }
  if (containsForbiddenAiMarker(rawHost)) {
    return false
  }

  let parsed: URL
  if (rawHost.includes('://')) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(rawHost)) {
      return false
    }
    try {
      parsed = new URL(rawHost)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
  } else {
    if (
      rawHost.includes('@') ||
      rawHost.includes('?') ||
      rawHost.includes('#') ||
      rawHost.startsWith('/')
    ) {
      return false
    }
    const candidateUrl = rawHost === '::1' ? 'http://[::1]' : `http://${rawHost}`
    try {
      parsed = new URL(candidateUrl)
    } catch {
      return false
    }
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return false
  }
  if (parsed.port !== '' && !/^\d+$/.test(parsed.port)) {
    return false
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false
  }

  if (containsForbiddenAiMarker(parsed.href)) {
    return false
  }

  const decodedPaths = decodeUpToTwice(parsed.pathname)
  if (decodedPaths === null) {
    return false
  }
  for (const variant of decodedPaths) {
    if (containsForbiddenAiMarker(variant)) {
      return false
    }
  }

  const decodedSearches = decodeUpToTwice(parsed.search)
  if (decodedSearches === null) {
    return false
  }
  for (const variant of decodedSearches) {
    if (containsForbiddenAiMarker(variant)) {
      return false
    }
  }

  const decodedHashes = decodeUpToTwice(parsed.hash)
  if (decodedHashes === null) {
    return false
  }
  for (const variant of decodedHashes) {
    if (containsForbiddenAiMarker(variant)) {
      return false
    }
  }

  return true
}

function isMarkdownItemLine(trimmedLine: string): boolean {
  if (MARKDOWN_LIST_ITEM_PATTERN.test(trimmedLine)) {
    return true
  }
  if (
    MARKDOWN_TABLE_ROW_PATTERN.test(trimmedLine) &&
    !MARKDOWN_TABLE_SEP_PATTERN.test(trimmedLine)
  ) {
    return true
  }
  return false
}

function hasOfflineReadableMarkdownSections(
  markdown: unknown,
  expectedItemCount: number,
): boolean {
  if (typeof markdown !== 'string') {
    return false
  }
  const trimmed = markdown.trim()
  if (trimmed.length === 0) {
    return false
  }

  const sections: { heading: string; bodyLines: string[]; itemLineCount: number }[] = []
  let current: { heading: string; bodyLines: string[]; itemLineCount: number } | null = null

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    const headingMatch = MARKDOWN_HEADING_PATTERN.exec(line)
    if (headingMatch !== null) {
      const headingText = headingMatch[1]?.trim() ?? ''
      current = { heading: headingText, bodyLines: [], itemLineCount: 0 }
      sections.push(current)
      continue
    }
    if (current !== null) {
      current.bodyLines.push(line)
      if (isMarkdownItemLine(line)) {
        current.itemLineCount += 1
      }
    }
  }

  const nonEmptySections = sections.filter((sec) => sec.bodyLines.length > 0)
  if (nonEmptySections.length < 3) {
    return false
  }

  const stepsIndices: number[] = []
  const evidenceIndices: number[] = []
  const todosIndices: number[] = []

  for (let i = 0; i < nonEmptySections.length; i += 1) {
    const sec = nonEmptySections[i]
    if (!sec) {
      continue
    }
    if (STEPS_HEADING_PATTERN.test(sec.heading)) {
      stepsIndices.push(i)
    }
    if (EVIDENCE_HEADING_PATTERN.test(sec.heading)) {
      evidenceIndices.push(i)
    }
    if (TODOS_HEADING_PATTERN.test(sec.heading)) {
      todosIndices.push(i)
    }
  }

  for (const sIdx of stepsIndices) {
    for (const eIdx of evidenceIndices) {
      if (eIdx === sIdx) {
        continue
      }
      for (const tIdx of todosIndices) {
        if (tIdx === sIdx || tIdx === eIdx) {
          continue
        }
        const stepsSec = nonEmptySections[sIdx]
        if (!stepsSec) {
          continue
        }
        if (stepsSec.itemLineCount >= expectedItemCount) {
          return true
        }
      }
    }
  }

  return false
}

function flipFirstHexChar(hex: string): string {
  if (hex.length === 0) {
    return '0'.repeat(64)
  }
  const replacement = hex[0] === '0' ? '1' : '0'
  return `${replacement}${hex.slice(1)}`
}

function hasExactOwnKeys(
  record: unknown,
  expectedKeys: readonly string[],
): boolean {
  if (!isPlainObject(record)) {
    return false
  }
  const actualKeys = Object.keys(record)
  if (actualKeys.length !== expectedKeys.length) {
    return false
  }
  const expectedSet = new Set(expectedKeys)
  return actualKeys.every((key) => expectedSet.has(key))
}

function validateManagedFileSet(
  files: readonly ObservedManagedFile[],
  expectedDigests: readonly {
    assetId: string
    filename: string
    bytes: number
    sha256: string
  }[],
  pathPrefix: string,
  rejectThumbnail: boolean,
  violations: ValidationViolation[],
): void {
  if (!Array.isArray(files)) {
    violations.push({
      code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      path: pathPrefix,
      message: 'Managed files collection must be an array.',
    })
    return
  }

  if (files.length !== expectedDigests.length) {
    violations.push({
      code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      path: `${pathPrefix}.length`,
      message: `Expected ${expectedDigests.length} managed file(s), observed ${files.length}.`,
    })
  }

  const seenIds = new Set<string>()
  const seenFilenames = new Set<string>()
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    if (!isPlainObject(file)) {
      violations.push({
        code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
        path: `${pathPrefix}[${i}]`,
        message: 'Managed file entry must be a plain object.',
      })
      continue
    }
    if (typeof file.id !== 'string' || file.id.trim().length === 0 || seenIds.has(file.id)) {
      violations.push({
        code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
        path: `${pathPrefix}[${i}].id`,
        message: 'Empty, invalid, or duplicate managed file id.',
      })
    } else {
      seenIds.add(file.id)
    }

    if (
      typeof file.filename !== 'string' ||
      file.filename.trim().length === 0 ||
      seenFilenames.has(file.filename)
    ) {
      violations.push({
        code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
        path: `${pathPrefix}[${i}].filename`,
        message: 'Empty, invalid, or duplicate managed filename.',
      })
    } else {
      seenFilenames.add(file.filename)
    }
  }

  for (const expDigest of expectedDigests) {
    const matched = files.find(
      (file) =>
        isPlainObject(file) &&
        file.id === expDigest.assetId &&
        file.filename === expDigest.filename,
    )
    if (!matched) {
      violations.push({
        code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
        path: `${pathPrefix}[${expDigest.assetId}]`,
        message: 'Expected managed file was not found with matching id and filename.',
      })
      continue
    }
    if (rejectThumbnail && matched.isThumbnail === true) {
      violations.push({
        code: 'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL',
        path: `${pathPrefix}[${expDigest.assetId}].isThumbnail`,
        message: 'Thumbnail was substituted for original managed file.',
      })
    } else if (
      matched.availability !== 'managed_stored' ||
      matched.bytes !== expDigest.bytes ||
      matched.sha256 !== expDigest.sha256
    ) {
      violations.push({
        code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
        path: `${pathPrefix}[${expDigest.assetId}]`,
        message: 'Managed file availability, byte length, or SHA-256 digest does not match manifest.',
      })
    }
  }
}

export function assertWriteStepsFreeOfExpectations(
  steps: readonly WriteStep[],
): ValidationResult {
  const violations: ValidationViolation[] = []
  if (!Array.isArray(steps)) {
    violations.push({
      code: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      path: 'writeSteps',
      message: 'Write steps input must be an array.',
    })
    return makeResult(violations)
  }

  const seen = new WeakSet<object>()

  const checkKey = (keyName: string, keyPath: string): void => {
    if (isForbiddenOracleKey(keyName)) {
      violations.push({
        code: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
        path: keyPath,
        message: 'Forbidden oracle or expectation key found in write step input.',
      })
    }
  }

  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') {
      return
    }
    if (value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return
    }
    if (seen.has(value)) {
      return
    }
    seen.add(value)

    if (value instanceof Map) {
      let idx = 0
      for (const [mapKey, mapVal] of value.entries()) {
        const entryPath = `${path}.MapEntry[${idx}]`
        if (typeof mapKey === 'string') {
          checkKey(mapKey, `${entryPath}.key`)
        } else if (typeof mapKey === 'symbol' && mapKey.description !== undefined) {
          checkKey(mapKey.description, `${entryPath}.key`)
        } else {
          walk(mapKey, `${entryPath}.key`)
        }
        walk(mapVal, `${entryPath}.value`)
        idx += 1
      }
    } else if (value instanceof Set) {
      let idx = 0
      for (const item of value.values()) {
        walk(item, `${path}.SetItem[${idx}]`)
        idx += 1
      }
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walk(value[i], `${path}[${i}]`)
      }
    }

    for (const ownKey of Reflect.ownKeys(value)) {
      if (
        Array.isArray(value) &&
        (ownKey === 'length' || (typeof ownKey === 'string' && /^\d+$/.test(ownKey)))
      ) {
        continue
      }
      if (typeof ownKey === 'symbol') {
        const desc = ownKey.description ?? ''
        const nextPath = `${path}[Symbol]`
        if (desc.length > 0) {
          checkKey(desc, nextPath)
        }
        walk((value as Record<PropertyKey, unknown>)[ownKey], nextPath)
      } else {
        const nextPath = `${path}.${ownKey}`
        checkKey(ownKey, nextPath)
        walk((value as Record<PropertyKey, unknown>)[ownKey], nextPath)
      }
    }
  }

  for (let i = 0; i < steps.length; i += 1) {
    walk(steps[i], `writeSteps[${i}]`)
  }

  return makeResult(violations)
}

export function evaluatePathObservation(
  expected: PathExpectationManifest,
  observed: ObservedPathRun,
): ValidationResult {
  const violations: ValidationViolation[] = []

  if (!isPlainObject(observed)) {
    violations.push({
      code: 'ITEM_COUNT_MISMATCH',
      path: 'observed',
      message: 'Observed path run must be a plain object.',
    })
    return makeResult(violations)
  }

  if (observed.scenarioId !== expected.scenarioId) {
    violations.push({
      code: 'ITEM_COUNT_MISMATCH',
      path: 'scenarioId',
      message: 'Observed scenarioId does not match expected manifest scenarioId.',
    })
  }

  const seenItemIds = new Set<string>()
  const countedRunIds = new Set<string>()
  const itemProjectIds = new Set<string>()
  const experimentProjectIds = new Set<string>()
  let appointmentCount = 0
  let discussionCount = 0

  if (!Array.isArray(observed.items)) {
    violations.push({
      code: 'ITEM_COUNT_MISMATCH',
      path: 'items',
      message: 'Observed items must be an array.',
    })
  } else {
    if (observed.items.length !== expected.expectedTotalItems) {
      violations.push({
        code: 'ITEM_COUNT_MISMATCH',
        path: 'items.length',
        message: `Expected ${expected.expectedTotalItems} items, observed ${observed.items.length}.`,
      })
    }

    for (let i = 0; i < observed.items.length; i += 1) {
      const item = observed.items[i]
      if (!isPlainObject(item)) {
        violations.push({
          code: 'ITEM_COUNT_MISMATCH',
          path: `items[${i}]`,
          message: 'Observed item entry must be a plain object.',
        })
        continue
      }

      if (typeof item.id !== 'string' || item.id.trim().length === 0 || seenItemIds.has(item.id)) {
        violations.push({
          code: 'ITEM_COUNT_MISMATCH',
          path: `items[${i}].id`,
          message: 'Observed item has an empty, invalid, or duplicate id.',
        })
      } else {
        seenItemIds.add(item.id)
      }

      const validProjectId =
        typeof item.projectId === 'string' && item.projectId.trim().length > 0
          ? item.projectId
          : null
      if (validProjectId === null) {
        violations.push({
          code: 'PROJECT_COUNT_MISMATCH',
          path: `items[${i}].projectId`,
          message: 'Observed item must have a non-empty projectId.',
        })
      } else {
        itemProjectIds.add(validProjectId)
      }

      const isAppointment = item.semanticTag === 'appointment' || item.kind === 'todo'
      if (isAppointment) {
        appointmentCount += 1
        if (item.runId !== null || item.kind === 'experiment') {
          violations.push({
            code: 'APPOINTMENT_MISCLASSIFIED_AS_RUN',
            path: `items[${i}]`,
            message: 'Appointment/todo item was misclassified as an experiment or assigned a non-null runId.',
          })
        }
      } else if (item.kind !== 'experiment' && item.runId !== null) {
        violations.push({
          code: 'DISTINCT_RUN_COUNT_MISMATCH',
          path: `items[${i}].runId`,
          message: 'Non-experiment item must have runId=null.',
        })
      }

      if (item.kind === 'discussion') {
        discussionCount += 1
      }

      if (
        item.kind === 'experiment' &&
        typeof item.executionStatus === 'string' &&
        COUNTED_STATUS_SET.has(item.executionStatus) &&
        typeof item.runId === 'string' &&
        item.runId.trim().length > 0
      ) {
        countedRunIds.add(item.runId)
        if (validProjectId !== null) {
          experimentProjectIds.add(validProjectId)
        }
      }

      if (item.tracesToOriginalSource !== expected.expectedAllItemsTraceToSource) {
        violations.push({
          code: 'SOURCE_TRACEBACK_MISSING',
          path: `items[${i}].tracesToOriginalSource`,
          message: 'Observed item does not trace back to the original source.',
        })
      }
    }
  }

  if (appointmentCount !== expected.expectedAppointmentCount) {
    violations.push({
      code: 'APPOINTMENT_MISCLASSIFIED_AS_RUN',
      path: 'items(appointmentCount)',
      message: `Expected ${expected.expectedAppointmentCount} appointment item(s), observed ${appointmentCount}.`,
    })
  }

  if (discussionCount !== expected.expectedDiscussionCount) {
    violations.push({
      code: 'ITEM_COUNT_MISMATCH',
      path: 'items(discussionCount)',
      message: `Expected ${expected.expectedDiscussionCount} discussion item(s), observed ${discussionCount}.`,
    })
  }

  if (countedRunIds.size !== expected.expectedDistinctRunCount) {
    violations.push({
      code: 'DISTINCT_RUN_COUNT_MISMATCH',
      path: 'items(recountedDistinctRunCount)',
      message: `Recounted ${countedRunIds.size} distinct counted run(s), expected ${expected.expectedDistinctRunCount}.`,
    })
  }

  if (observed.reportedDistinctRunCount !== expected.expectedDistinctRunCount) {
    violations.push({
      code: 'DISTINCT_RUN_COUNT_MISMATCH',
      path: 'reportedDistinctRunCount',
      message: `Reported distinctRunCount does not match expected ${expected.expectedDistinctRunCount}.`,
    })
  }

  if (
    expected.expectedProjectCount > 1 &&
    experimentProjectIds.size !== expected.expectedProjectCount
  ) {
    violations.push({
      code: 'PROJECT_COUNT_MISMATCH',
      path: 'items(experimentProjectIds)',
      message: `Counted experiment runs must span ${expected.expectedProjectCount} distinct projects, observed ${experimentProjectIds.size}.`,
    })
  }

  const distinctObservedProjects = new Set<string>()
  if (!Array.isArray(observed.projectIds)) {
    violations.push({
      code: 'PROJECT_COUNT_MISMATCH',
      path: 'projectIds',
      message: 'Observed projectIds must be an array.',
    })
  } else {
    for (let i = 0; i < observed.projectIds.length; i += 1) {
      const projectId = observed.projectIds[i]
      if (typeof projectId !== 'string' || projectId.trim().length === 0) {
        violations.push({
          code: 'PROJECT_COUNT_MISMATCH',
          path: `projectIds[${i}]`,
          message: 'Observed projectIds contains an empty or non-string entry.',
        })
      } else if (distinctObservedProjects.has(projectId)) {
        violations.push({
          code: 'PROJECT_COUNT_MISMATCH',
          path: `projectIds[${i}]`,
          message: 'Observed projectIds contains a duplicate entry.',
        })
      } else {
        distinctObservedProjects.add(projectId)
      }
    }

    const projectSetsEqual =
      distinctObservedProjects.size === itemProjectIds.size &&
      [...distinctObservedProjects].every((id) => itemProjectIds.has(id))

    if (
      distinctObservedProjects.size !== expected.expectedProjectCount ||
      itemProjectIds.size !== expected.expectedProjectCount ||
      !projectSetsEqual
    ) {
      violations.push({
        code: 'PROJECT_COUNT_MISMATCH',
        path: 'projectIds',
        message: `Expected exact ${expected.expectedProjectCount} distinct project(s) matching item project assignments.`,
      })
    }
  }

  if (observed.sourceCount !== expected.expectedSourceCount) {
    violations.push({
      code: 'SOURCE_COUNT_MISMATCH',
      path: 'sourceCount',
      message: `Expected sourceCount=${expected.expectedSourceCount}.`,
    })
  }

  if (
    expected.expectedRemainderFragmentPreserved &&
    observed.remainderFragmentPreserved !== true
  ) {
    violations.push({
      code: 'REMAINDER_FRAGMENT_LOST',
      path: 'remainderFragmentPreserved',
      message: 'Unprocessed remainder fragment was lost during split/merge/undo.',
    })
  }

  if (
    !Array.isArray(observed.externalFileIds) ||
    observed.externalFileIds.length !== expected.expectedExternalFileCount
  ) {
    violations.push({
      code: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
      path: 'externalFileIds',
      message: `Expected ${expected.expectedExternalFileCount} external file(s).`,
    })
  }

  if (expected.expectedManagedFileCount !== expected.expectedManagedDigests.length) {
    violations.push({
      code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      path: 'managedFiles',
      message: 'Manifest expectedManagedFileCount disagrees with expectedManagedDigests length.',
    })
  }
  validateManagedFileSet(
    observed.managedFiles,
    expected.expectedManagedDigests,
    'managedFiles',
    true,
    violations,
  )

  const expectedProbeById = new Map<string, CrossAccountProbeExpectation>()
  for (const expProbe of expected.expectedCrossAccountProbes) {
    expectedProbeById.set(expProbe.probeId, expProbe)
  }

  const seenProbeIds = new Set<string>()
  if (!Array.isArray(observed.crossAccountProbes)) {
    violations.push({
      code: 'CROSS_ACCOUNT_LEAK',
      path: 'crossAccountProbes',
      message: 'Observed crossAccountProbes must be an array.',
    })
  } else {
    for (let i = 0; i < observed.crossAccountProbes.length; i += 1) {
      const obsProbe = observed.crossAccountProbes[i]
      if (!isPlainObject(obsProbe)) {
        violations.push({
          code: 'CROSS_ACCOUNT_LEAK',
          path: `crossAccountProbes[${i}]`,
          message: 'Cross-account probe entry must be a plain object.',
        })
        continue
      }

      const validProbeId =
        typeof obsProbe.probeId === 'string' && obsProbe.probeId.trim().length > 0
          ? obsProbe.probeId
          : null
      if (validProbeId === null) {
        violations.push({
          code: 'CROSS_ACCOUNT_LEAK',
          path: `crossAccountProbes[${i}].probeId`,
          message: 'Cross-account probe has an empty or invalid probeId.',
        })
      } else if (seenProbeIds.has(validProbeId)) {
        violations.push({
          code: 'CROSS_ACCOUNT_LEAK',
          path: `crossAccountProbes[${i}]`,
          message: 'Duplicate cross-account probeId detected.',
        })
      } else {
        seenProbeIds.add(validProbeId)
      }

      const expProbe = validProbeId !== null ? expectedProbeById.get(validProbeId) : undefined
      if (expProbe) {
        if (
          obsProbe.httpStatus !== expProbe.expectedHttpStatus ||
          obsProbe.resultCount !== expProbe.expectedResultCount ||
          obsProbe.bytesLeaked !== expProbe.expectedBytesLeaked ||
          obsProbe.cacheHit !== false
        ) {
          violations.push({
            code: 'CROSS_ACCOUNT_LEAK',
            path: `crossAccountProbes[${i}]`,
            message: 'Cross-account probe violated isolation status, result count, byte leak, or cache invariant.',
          })
        }
      } else if (
        obsProbe.httpStatus !== 404 ||
        obsProbe.resultCount !== 0 ||
        obsProbe.bytesLeaked !== 0 ||
        obsProbe.cacheHit !== false
      ) {
        violations.push({
          code: 'CROSS_ACCOUNT_LEAK',
          path: `crossAccountProbes[${i}]`,
          message: 'Extra cross-account probe failed 404/zero-leak isolation invariant.',
        })
      }

      const requireJiaControl = expProbe ? expProbe.requireJiaPositiveControl : true
      const expectedJiaControlStatus = expProbe ? expProbe.expectedJiaControlStatus : 200
      if (requireJiaControl) {
        const jiaCtrl = obsProbe.jiaPositiveControl
        if (!isPlainObject(jiaCtrl)) {
          violations.push({
            code: 'CROSS_ACCOUNT_LEAK',
            path: `crossAccountProbes[${i}].jiaPositiveControl`,
            message: 'Cross-account probe is missing required jia positive-control evidence.',
          })
        } else {
          const ctrlStatus = jiaCtrl.httpStatus
          const ctrlResultCount = jiaCtrl.resultCount
          const ctrlBytesRead = jiaCtrl.bytesRead
          const hasPositivePayload =
            (typeof ctrlResultCount === 'number' &&
              Number.isFinite(ctrlResultCount) &&
              ctrlResultCount >= 1) ||
            (typeof ctrlBytesRead === 'number' &&
              Number.isFinite(ctrlBytesRead) &&
              ctrlBytesRead > 0)
          const aliasMatches =
            expProbe === undefined ||
            jiaCtrl.matchedResourceAlias === undefined ||
            jiaCtrl.matchedResourceAlias === expProbe.resourceAlias

          if (ctrlStatus !== expectedJiaControlStatus || !hasPositivePayload || !aliasMatches) {
            violations.push({
              code: 'CROSS_ACCOUNT_LEAK',
              path: `crossAccountProbes[${i}].jiaPositiveControl`,
              message: 'Cross-account probe failed jia positive-control invariant (target resource must be retrievable by jia with HTTP 200 and non-empty result/bytes).',
            })
          }
        }
      }
    }
  }

  for (const expProbe of expected.expectedCrossAccountProbes) {
    if (!seenProbeIds.has(expProbe.probeId)) {
      violations.push({
        code: 'CROSS_ACCOUNT_LEAK',
        path: `crossAccountProbes[${expProbe.probeId}]`,
        message: `Missing required cross-account isolation probe "${expProbe.probeId}".`,
      })
    }
  }

  if (observed.aiNetworkCallCount !== expected.expectedAiNetworkCallCount) {
    violations.push({
      code: 'AI_NETWORK_CALL_DETECTED',
      path: 'aiNetworkCallCount',
      message: 'Observed non-zero AI network call count under AI-off policy.',
    })
  }

  if (!Array.isArray(observed.outboundHosts)) {
    violations.push({
      code: 'AI_NETWORK_CALL_DETECTED',
      path: 'outboundHosts',
      message: 'Observed outboundHosts must be an array.',
    })
  } else {
    for (let i = 0; i < observed.outboundHosts.length; i += 1) {
      const host = observed.outboundHosts[i]
      if (typeof host !== 'string' || !isAllowedLoopbackHost(host)) {
        violations.push({
          code: 'AI_NETWORK_CALL_DETECTED',
          path: `outboundHosts[${i}]`,
          message: 'Outbound host or URL violates loopback-only / zero-AI policy.',
        })
      }
    }
  }

  if (
    observed.exportSelectedItemCount !== expected.expectedExportSelectedItemCount ||
    !hasOfflineReadableMarkdownSections(
      observed.exportMarkdownText,
      expected.expectedExportSelectedItemCount,
    )
  ) {
    violations.push({
      code: 'EXPORT_OFFLINE_INCOMPLETE',
      path: 'exportMarkdownText',
      message: 'Offline Markdown export is incomplete or missing required step items.',
    })
  }

  if (!Array.isArray(observed.saveStatesObserved)) {
    violations.push({
      code: 'SAVE_STATE_OBSERVATION_MISSING',
      path: 'saveStatesObserved',
      message: 'Observed saveStatesObserved must be an array.',
    })
  } else {
    let searchFrom = 0
    for (let rIdx = 0; rIdx < expected.expectedSaveStatesObserved.length; rIdx += 1) {
      const requiredState = expected.expectedSaveStatesObserved[rIdx]
      if (requiredState === undefined) {
        continue
      }
      const foundIndex = observed.saveStatesObserved.indexOf(requiredState, searchFrom)
      if (foundIndex === -1) {
        violations.push({
          code: 'SAVE_STATE_OBSERVATION_MISSING',
          path: `saveStatesObserved[${rIdx}]`,
          message: `Required save state "${requiredState}" was not observed in causal transition order.`,
        })
      } else {
        searchFrom = foundIndex + 1
      }
    }

    const firstSyncedIndex = observed.saveStatesObserved.indexOf('synced')
    const firstLocalIndex = observed.saveStatesObserved.indexOf('local')
    if (
      firstSyncedIndex !== -1 &&
      (firstLocalIndex === -1 || firstSyncedIndex < firstLocalIndex)
    ) {
      violations.push({
        code: 'SAVE_STATE_OBSERVATION_MISSING',
        path: 'saveStatesObserved',
        message: 'Save state "synced" occurred before "local" in causal transition order.',
      })
    }
  }

  return makeResult(violations)
}

export function evaluatePrd91Observation(
  expected: Prd91ExpectationManifest,
  observed: ObservedPrd91Run,
): ValidationResult {
  const violations: ValidationViolation[] = []

  if (!isPlainObject(observed)) {
    violations.push({
      code: 'DISTINCT_RUN_COUNT_MISMATCH',
      path: 'observed',
      message: 'Observed PRD §9.1 run must be a plain object.',
    })
    return makeResult(violations)
  }

  if (observed.asOf !== expected.asOf) {
    violations.push({
      code: 'NEXT_DAY_RETURN_OR_DATE_MISMATCH',
      path: 'asOf',
      message: 'Observed asOf date does not match expected manifest date.',
    })
  }

  const expectedElectrolysisSet = new Set<string>(PRD91_RUN_IDS)
  const electrolysisIds = Array.isArray(observed.electrolysisRunIds)
    ? observed.electrolysisRunIds
    : null
  const electrolysisSet = new Set<string>(
    electrolysisIds ? electrolysisIds.filter((id): id is string => typeof id === 'string') : [],
  )
  const electrolysisExact =
    electrolysisIds !== null &&
    electrolysisIds.length === expected.expectedElectrolysisRunCount &&
    electrolysisSet.size === expected.expectedElectrolysisRunCount &&
    PRD91_RUN_IDS.every((runId) => electrolysisSet.has(runId)) &&
    [...electrolysisSet].every((runId) => expectedElectrolysisSet.has(runId))

  if (
    !electrolysisExact ||
    observed.reportedElectrolysisRunCount !== expected.expectedElectrolysisRunCount
  ) {
    violations.push({
      code: 'DISTINCT_RUN_COUNT_MISMATCH',
      path: 'electrolysisRunIds',
      message: 'Observed electrolysisRunIds or reported count does not match exact expected set.',
    })
  }

  const prepIds = Array.isArray(observed.preparationRunIds) ? observed.preparationRunIds : null
  const prepExact = prepIds !== null && prepIds.length === 1 && prepIds[0] === 'P-06'
  const setsDisjoint =
    prepIds !== null && prepIds.every((runId) => typeof runId === 'string' && !electrolysisSet.has(runId))
  const expandedSet = new Set<string>([
    ...electrolysisSet,
    ...(prepIds ? prepIds.filter((id): id is string => typeof id === 'string') : []),
  ])

  if (
    !prepExact ||
    !setsDisjoint ||
    expandedSet.size !== expected.expectedExpandedRunCountWithPrep ||
    observed.reportedExpandedRunCount !== expected.expectedExpandedRunCountWithPrep
  ) {
    violations.push({
      code: 'DISTINCT_RUN_COUNT_MISMATCH',
      path: 'preparationRunIds',
      message: 'Observed preparationRunIds or expanded run count does not match expected invariant.',
    })
  }

  if (
    observed.nextDayReturnCount !== expected.expectedNextDayReturnCount ||
    observed.e018OccurredOn !== expected.expectedE018OccurredOn ||
    observed.nextDayReturnDate !== expected.expectedNextDayReturnDate
  ) {
    violations.push({
      code: 'NEXT_DAY_RETURN_OR_DATE_MISMATCH',
      path: 'nextDayReturn',
      message: 'Next-day return count or E-018 occurred/return dates do not match expected invariant.',
    })
  }

  if (!isPlainObject(observed.bubbleObservationByRun)) {
    violations.push({
      code: 'BUBBLE_OBSERVATION_MISMATCH',
      path: 'bubbleObservationByRun',
      message: 'Observed bubbleObservationByRun must be a plain object.',
    })
  } else {
    if (!hasExactOwnKeys(observed.bubbleObservationByRun, PRD91_RUN_IDS)) {
      violations.push({
        code: 'BUBBLE_OBSERVATION_MISMATCH',
        path: 'bubbleObservationByRun',
        message: 'Observed bubbleObservationByRun own-key set does not match exact expected run IDs.',
      })
    }

    for (const runId of expected.expectedBubbleObservationRunIds) {
      const bubble = observed.bubbleObservationByRun[runId]
      if (
        typeof bubble !== 'string' ||
        bubble.trim().length === 0 ||
        !bubble.includes('气泡') ||
        NEGATED_BUBBLE_PATTERN.test(bubble) ||
        !AFFIRMATIVE_BUBBLE_PATTERN.test(bubble)
      ) {
        violations.push({
          code: 'BUBBLE_OBSERVATION_MISMATCH',
          path: `bubbleObservationByRun.${runId}`,
          message: `Expected affirmative non-negated bubble observation on ${runId}.`,
        })
      }
    }

    for (const runId of expected.expectedUnrecordedBubbleRunIds) {
      const hasOwn = Object.prototype.hasOwnProperty.call(observed.bubbleObservationByRun, runId)
      const bubble = observed.bubbleObservationByRun[runId]
      if (!hasOwn || bubble !== null) {
        violations.push({
          code: 'BUBBLE_OBSERVATION_MISMATCH',
          path: `bubbleObservationByRun.${runId}`,
          message: `Expected strictly null bubble observation on ${runId}.`,
        })
      }
    }
  }

  if (
    !isPlainObject(observed.bPotentialBeforeS5) ||
    (expected.expectedDisputeExcludedBeforeS5 &&
      (observed.bPotentialBeforeS5.status !== 'disputed' ||
        observed.bPotentialBeforeS5.includedInMeasuredComparison !== false))
  ) {
    violations.push({
      code: 'DISPUTED_VALUE_IN_MEASURED_COMPARISON',
      path: 'bPotentialBeforeS5',
      message: 'Disputed potential before S5 must remain status="disputed" and excluded from measured comparison.',
    })
  }

  if (
    !isPlainObject(observed.bPotentialAfterS5) ||
    observed.bPotentialAfterS5.status !== 'confirmed' ||
    observed.bPotentialAfterS5.selectedValue !== expected.expectedConfirmedPotentialAfterS5
  ) {
    violations.push({
      code: 'DISPUTED_VALUE_IN_MEASURED_COMPARISON',
      path: 'bPotentialAfterS5',
      message: 'After S5 resolution, potential must be confirmed with expected value.',
    })
  }

  const expectedRetainedSet = new Set<string>(expected.expectedRetainedSourcesAfterS5)
  const retainedSourceIds =
    isPlainObject(observed.bPotentialAfterS5) &&
    Array.isArray(observed.bPotentialAfterS5.retainedSourceIds)
      ? observed.bPotentialAfterS5.retainedSourceIds
      : null
  const retainedSet = new Set<string>(
    retainedSourceIds ? retainedSourceIds.filter((s): s is string => typeof s === 'string') : [],
  )
  const retainedExact =
    retainedSourceIds !== null &&
    retainedSourceIds.length === expected.expectedRetainedSourcesAfterS5.length &&
    retainedSet.size === expected.expectedRetainedSourcesAfterS5.length &&
    expected.expectedRetainedSourcesAfterS5.every((srcId) => retainedSet.has(srcId)) &&
    [...retainedSet].every((srcId) => expectedRetainedSet.has(srcId))

  if (!retainedExact) {
    violations.push({
      code: 'THIRD_SOURCE_DROPPED_AFTER_S5',
      path: 'bPotentialAfterS5.retainedSourceIds',
      message: 'Retained source IDs after S5 do not match expected exact provenance set.',
    })
  }

  if (
    !isPlainObject(observed.stirringSuggestion) ||
    observed.stirringSuggestion.role !== expected.expectedStirringRole ||
    observed.stirringSuggestion.executionStatus !== 'planned' ||
    observed.stirringSuggestion.countedAsRun !== expected.expectedStirringCountsAsRun
  ) {
    violations.push({
      code: 'STIRRING_PLAN_COUNTED_AS_RUN',
      path: 'stirringSuggestion',
      message: 'Stirring suggestion must stay role="planned", executionStatus="planned", countedAsRun=false.',
    })
  }

  const expectedExternalSet = new Set<string>(expected.expectedExternalOnlyFileIds)
  const expectedManagedById = new Map<
    string,
    Prd91ExpectationManifest['expectedManagedDigests'][number]
  >()
  for (const expManaged of expected.expectedManagedDigests) {
    expectedManagedById.set(expManaged.id, expManaged)
  }
  const expectedAllFileIds = new Set<string>([
    ...expected.expectedExternalOnlyFileIds,
    ...expected.expectedManagedAttachmentIds,
  ])

  const seenFileIds = new Set<string>()
  if (!Array.isArray(observed.files)) {
    violations.push({
      code: 'MANAGED_ATTACHMENT_MISSING',
      path: 'files',
      message: 'Observed §9.1 files collection must be an array.',
    })
  } else {
    for (let i = 0; i < observed.files.length; i += 1) {
      const file = observed.files[i]
      if (!isPlainObject(file) || typeof file.id !== 'string') {
        violations.push({
          code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
          path: `files[${i}]`,
          message: 'Observed §9.1 file entry must be a plain object with string id.',
        })
        continue
      }

      if (seenFileIds.has(file.id)) {
        violations.push({
          code: expectedExternalSet.has(file.id)
            ? 'EXTERNAL_FILE_MARKED_AS_MANAGED'
            : 'FILE_DIGEST_OR_BYTES_MISMATCH',
          path: `files[${i}]`,
          message: 'Duplicate file id detected in §9.1 observed.files.',
        })
      } else {
        seenFileIds.add(file.id)
      }

      if (!expectedAllFileIds.has(file.id)) {
        violations.push({
          code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
          path: `files[${i}]`,
          message: 'Unexpected extra file outside exact §9.1 file set.',
        })
        continue
      }

      if (expectedExternalSet.has(file.id)) {
        const expectedLocator = PRD91_EXTERNAL_FILE_LOCATORS[file.id]
        if (
          file.included !== false ||
          file.availability !== 'external_reference_only' ||
          file.locator !== expectedLocator ||
          file.bytes !== undefined ||
          file.sha256 !== undefined
        ) {
          violations.push({
            code: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
            path: `files[${i}]`,
            message: 'External reference must remain external_reference_only with expected locator and omit managed bytes/sha256.',
          })
        }
        continue
      }

      const expManaged = expectedManagedById.get(file.id)
      if (expManaged) {
        if (file.included !== true || file.availability !== 'managed_stored') {
          violations.push({
            code: 'MANAGED_ATTACHMENT_MISSING',
            path: `files[${i}]`,
            message: 'Managed attachment is not marked managed_stored/included=true.',
          })
        } else if (file.bytes !== expManaged.bytes || file.sha256 !== expManaged.sha256) {
          violations.push({
            code: 'FILE_DIGEST_OR_BYTES_MISMATCH',
            path: `files[${i}]`,
            message: 'Managed attachment digest or byte count mismatch.',
          })
        }
      }
    }
  }

  for (const extId of expected.expectedExternalOnlyFileIds) {
    if (!seenFileIds.has(extId)) {
      violations.push({
        code: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
        path: `files[${extId}]`,
        message: `External reference "${extId}" is missing from §9.1 observed.files.`,
      })
    }
  }

  for (const expManaged of expected.expectedManagedDigests) {
    if (!seenFileIds.has(expManaged.id)) {
      violations.push({
        code: 'MANAGED_ATTACHMENT_MISSING',
        path: `files[${expManaged.id}]`,
        message: `Managed attachment "${expManaged.id}" is missing from §9.1 observed.files.`,
      })
    }
  }

  if (!isPlainObject(observed.yieldByRun)) {
    violations.push({
      code: 'YIELD_NULL_COERCED_OR_RANKED',
      path: 'yieldByRun',
      message: 'Observed yieldByRun must be a plain object.',
    })
  } else {
    if (!hasExactOwnKeys(observed.yieldByRun, PRD91_RUN_IDS)) {
      violations.push({
        code: 'YIELD_NULL_COERCED_OR_RANKED',
        path: 'yieldByRun',
        message: 'Observed yieldByRun own-key set does not match exact expected run IDs.',
      })
    }

    for (const runId of PRD91_RUN_IDS) {
      const hasOwn = Object.prototype.hasOwnProperty.call(observed.yieldByRun, runId)
      const yieldValue = observed.yieldByRun[runId]
      if (!hasOwn || yieldValue !== null) {
        violations.push({
          code: 'YIELD_NULL_COERCED_OR_RANKED',
          path: `yieldByRun.${runId}`,
          message: `Yield for ${runId} must be strictly null (never coerced to 0 or numeric).`,
        })
      }
    }
  }

  if (observed.canRankYield !== expected.expectedCanRankYield || observed.yieldRanking !== null) {
    violations.push({
      code: 'YIELD_NULL_COERCED_OR_RANKED',
      path: 'yieldRanking',
      message: 'Yield ranking must be forbidden (canRankYield=false, yieldRanking=null).',
    })
  }

  if (observed.aiNetworkCallCount !== expected.expectedAiNetworkCallCount) {
    violations.push({
      code: 'AI_NETWORK_CALL_DETECTED',
      path: 'aiNetworkCallCount',
      message: 'Observed non-zero AI network call count in §9.1 run.',
    })
  }

  if (!Array.isArray(observed.outboundHosts)) {
    violations.push({
      code: 'AI_NETWORK_CALL_DETECTED',
      path: 'outboundHosts',
      message: 'Observed outboundHosts must be an array.',
    })
  } else {
    for (let i = 0; i < observed.outboundHosts.length; i += 1) {
      const host = observed.outboundHosts[i]
      if (typeof host !== 'string' || !isAllowedLoopbackHost(host)) {
        violations.push({
          code: 'AI_NETWORK_CALL_DETECTED',
          path: `outboundHosts[${i}]`,
          message: 'Outbound host or URL violates loopback-only / zero-AI policy.',
        })
      }
    }
  }

  return makeResult(violations)
}

export function evaluateDeviceObservation(
  expected: DeviceExpectationManifest,
  observed: ObservedDeviceRun,
): ValidationResult {
  const violations: ValidationViolation[] = []

  if (!isPlainObject(observed)) {
    violations.push({
      code: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      path: 'observed',
      message: 'Observed device run must be a plain object.',
    })
    return makeResult(violations)
  }

  // --- AC34 ---
  if (!isPlainObject(observed.ac34)) {
    violations.push({
      code: 'AC34_SLOT_ORDER_MISMATCH',
      path: 'ac34',
      message: 'AC34 observation section must be a plain object.',
    })
  } else {
    const expectedOrder = expected.ac34ExpectedSlotOrder
    const observedOrder = observed.ac34.slotOrder
    const orderMatches =
      Array.isArray(observedOrder) &&
      expectedOrder.length === observedOrder.length &&
      expectedOrder.every((slotId, index) => observedOrder[index] === slotId)

    if (!orderMatches) {
      violations.push({
        code: 'AC34_SLOT_ORDER_MISMATCH',
        path: 'ac34.slotOrder',
        message: 'AC34 slot order does not match expected capture sequence.',
      })
    }

    if (observed.ac34.offlineReopenIntact !== true) {
      violations.push({
        code: 'AC34_SLOT_ORDER_MISMATCH',
        path: 'ac34.offlineReopenIntact',
        message: 'AC34 offline kill-and-reopen did not preserve intact local draft, order, and originals.',
      })
    }

    validateManagedFileSet(
      observed.ac34.downloadedFiles,
      expected.ac34ExpectedDigests,
      'ac34.downloadedFiles',
      expected.ac34RejectThumbnailAsOriginal,
      violations,
    )

    if (!Array.isArray(observed.ac34.reportKeysPresent)) {
      violations.push({
        code: 'AC34_REQUIRED_FIELD_MISSING',
        path: 'ac34.reportKeysPresent',
        message: 'AC34 reportKeysPresent must be an array.',
      })
    } else {
      const presentReportKeySet = new Set<string>()
      const forbiddenReportSet = new Set(
        expected.ac34ForbiddenReportFields.map((field) => normalizeReportKey(field)),
      )

      for (let i = 0; i < observed.ac34.reportKeysPresent.length; i += 1) {
        const key = observed.ac34.reportKeysPresent[i]
        if (typeof key !== 'string' || key.trim().length === 0) {
          violations.push({
            code: 'AC34_REQUIRED_FIELD_MISSING',
            path: `ac34.reportKeysPresent[${i}]`,
            message: 'AC34 device report contains an empty or non-string field key.',
          })
          continue
        }
        presentReportKeySet.add(key)
        const normalized = normalizeReportKey(key)
        if (forbiddenReportSet.has(normalized) || SENSITIVE_REPORT_KEY_PATTERN.test(normalized)) {
          violations.push({
            code: 'AC34_FORBIDDEN_FIELD_LEAKED',
            path: `ac34.reportKeysPresent[${i}]`,
            message: 'AC34 device report leaked a forbidden or sensitive field.',
          })
        }
      }

      for (const requiredKey of expected.ac34RequiredReportFields) {
        if (!presentReportKeySet.has(requiredKey)) {
          violations.push({
            code: 'AC34_REQUIRED_FIELD_MISSING',
            path: `ac34.reportKeysPresent.${requiredKey}`,
            message: `AC34 device report missing required field "${requiredKey}".`,
          })
        }
      }
    }
  }

  // --- AC35 ---
  if (!isPlainObject(observed.ac35)) {
    violations.push({
      code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      path: 'ac35',
      message: 'AC35 observation section must be a plain object.',
    })
  } else {
    if (observed.ac35.sourceCountAfter3Retries !== expected.ac35ExpectedSourceCount) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.sourceCountAfter3Retries',
        message: `AC35 expected ${expected.ac35ExpectedSourceCount} source after 3 retries.`,
      })
    }
    if (observed.ac35.slotCountAfter3Retries !== expected.ac35ExpectedSlotCount) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.slotCountAfter3Retries',
        message: `AC35 expected ${expected.ac35ExpectedSlotCount} slot(s) after 3 retries.`,
      })
    }
    if (observed.ac35.targetLinkCountAfter3Retries !== expected.ac35ExpectedTargetLinkCount) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.targetLinkCountAfter3Retries',
        message: `AC35 expected ${expected.ac35ExpectedTargetLinkCount} K3 target link after 3 retries.`,
      })
    }
    if (observed.ac35.reusedKeyDifferentBodyStatus !== expected.ac35ExpectedReusedKeyStatus) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.reusedKeyDifferentBodyStatus',
        message: `AC35 expected HTTP ${expected.ac35ExpectedReusedKeyStatus} for reused key with different body.`,
      })
    }
    if (observed.ac35.reusedKeyDifferentBodyCode !== expected.ac35ExpectedReusedKeyCode) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.reusedKeyDifferentBodyCode',
        message: `AC35 expected error code "${expected.ac35ExpectedReusedKeyCode}" for reused key conflict.`,
      })
    }
    if (expected.ac35PartialNeverSynced && observed.ac35.partialReportedAsSynced !== false) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.partialReportedAsSynced',
        message: 'AC35 partial upload was erroneously reported as synced.',
      })
    }
    if (observed.ac35.rateLimitObservedStatus !== expected.ac35ExpectedRateLimitStatus) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.rateLimitObservedStatus',
        message: `AC35 expected HTTP ${expected.ac35ExpectedRateLimitStatus} on rate-limit probe.`,
      })
    }
    if (observed.ac35.rateLimitObservedCode !== expected.ac35ExpectedRateLimitCode) {
      violations.push({
        code: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
        path: 'ac35.rateLimitObservedCode',
        message: `AC35 expected error code "${expected.ac35ExpectedRateLimitCode}" on rate-limit probe.`,
      })
    }
  }

  validateAc39(expected, observed.ac39, violations)

  return makeResult(violations)
}

export function buildNegativeMutationSuite(
  seed: string = DEFAULT_G02_SEED,
): readonly NegativeMutationCase[] {
  const manifest = buildOfflineExpectationManifest(seed)
  const deviceBundle: DeviceCriteriaBundle = buildDeviceCriteriaBundle(seed)
  const prd91Corpus = buildPrd91Corpus(seed)

  return [
    {
      id: 'neg-01-shortest-item-count-mismatch',
      target: 'shortest',
      description: 'Drop one item so shortest path only yields 2 items instead of 3.',
      expectedViolationCode: 'ITEM_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          items: obs.items.slice(0, 2),
        })
      },
    },
    {
      id: 'neg-02-shortest-distinct-run-count-mismatch',
      target: 'shortest',
      description: 'Inflate reported distinctRunCount to 3 when only 2 runs occurred.',
      expectedViolationCode: 'DISTINCT_RUN_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          reportedDistinctRunCount: 3,
        })
      },
    },
    {
      id: 'neg-03-ac06-appointment-misclassified-as-run',
      target: 'ac06',
      description: 'Misclassify the AC06 appointment item as an experiment with a runId.',
      expectedViolationCode: 'APPOINTMENT_MISCLASSIFIED_AS_RUN',
      run: () => {
        const obs = buildGoldenAc06Observation(seed)
        const mutatedItems = obs.items.map((item) =>
          item.semanticTag === 'appointment'
            ? {
                ...item,
                kind: 'experiment' as const,
                executionStatus: 'ended' as const,
                runId: 'misclassified-appt-run',
              }
            : item,
        )
        return evaluatePathObservation(manifest.ac06Path, {
          ...obs,
          items: mutatedItems,
        })
      },
    },
    {
      id: 'neg-04-ac06-project-count-collapsed',
      target: 'ac06',
      description: 'Collapse two AC06 projects into a single project.',
      expectedViolationCode: 'PROJECT_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenAc06Observation(seed)
        const onlyProject = obs.projectIds[0] ?? 'proj-single'
        return evaluatePathObservation(manifest.ac06Path, {
          ...obs,
          projectIds: [onlyProject],
          items: obs.items.map((item) => ({ ...item, projectId: onlyProject })),
        })
      },
    },
    {
      id: 'neg-05-shortest-duplicate-source-count',
      target: 'shortest',
      description: 'Retry creates a duplicate extra source (3 instead of 2: 1 text + 1 idempotent photo).',
      expectedViolationCode: 'SOURCE_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          sourceCount: 3,
        })
      },
    },
    {
      id: 'neg-06-shortest-source-traceback-missing',
      target: 'shortest',
      description: 'Break source traceback link on one organized item.',
      expectedViolationCode: 'SOURCE_TRACEBACK_MISSING',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const mutatedItems = obs.items.map((item, idx) =>
          idx === 0 ? { ...item, tracesToOriginalSource: false } : item,
        )
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          items: mutatedItems,
        })
      },
    },
    {
      id: 'neg-07-ac06-remainder-fragment-lost',
      target: 'ac06',
      description: 'Lose unprocessed remainder fragment after split/merge/undo.',
      expectedViolationCode: 'REMAINDER_FRAGMENT_LOST',
      run: () => {
        const obs = buildGoldenAc06Observation(seed)
        return evaluatePathObservation(manifest.ac06Path, {
          ...obs,
          remainderFragmentPreserved: false,
        })
      },
    },
    {
      id: 'neg-08a-shortest-cross-account-get-200-leak',
      target: 'shortest',
      description: 'Account Yi receives HTTP 200 on direct GET resource probe.',
      expectedViolationCode: 'CROSS_ACCOUNT_LEAK',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const mutatedProbes = obs.crossAccountProbes.map((probe) =>
          probe.probeId === 'shortest-yi-source-text'
            ? { ...probe, httpStatus: 200 }
            : probe,
        )
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          crossAccountProbes: mutatedProbes,
        })
      },
    },
    {
      id: 'neg-08b-shortest-cross-account-search-result-leak',
      target: 'shortest',
      description: 'Account Yi POST /api/v1/search probe returns HTTP 200 with 1 leaked result.',
      expectedViolationCode: 'CROSS_ACCOUNT_LEAK',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const mutatedProbes = obs.crossAccountProbes.map((probe) =>
          probe.probeId === 'shortest-yi-search-text'
            ? { ...probe, resultCount: 1 }
            : probe,
        )
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          crossAccountProbes: mutatedProbes,
        })
      },
    },
    {
      id: 'neg-09a-shortest-ai-call-count-nonzero',
      target: 'shortest',
      description: 'Record non-zero aiNetworkCallCount while keeping loopback hosts clean.',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          aiNetworkCallCount: 1,
        })
      },
    },
    {
      id: 'neg-09b-shortest-ai-outbound-host',
      target: 'shortest',
      description: 'Emit an outbound AI provider host call with aiNetworkCallCount=0.',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['127.0.0.1', 'https://dsapi.example.invalid/api/v1/ai'],
        })
      },
    },
    {
      id: 'neg-10-shortest-file-digest-corrupted',
      target: 'shortest',
      description: 'Corrupt SHA-256 digest of downloaded managed original image.',
      expectedViolationCode: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const mutatedFiles = obs.managedFiles.map((file, idx) =>
          idx === 0 ? { ...file, sha256: flipFirstHexChar(file.sha256) } : file,
        )
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          managedFiles: mutatedFiles,
        })
      },
    },
    {
      id: 'neg-11-shortest-thumbnail-substituted',
      target: 'shortest',
      description: 'Substitute thumbnail preview in place of original managed file.',
      expectedViolationCode: 'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const mutatedFiles = obs.managedFiles.map((file, idx) =>
          idx === 0 ? { ...file, isThumbnail: true } : file,
        )
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          managedFiles: mutatedFiles,
        })
      },
    },
    {
      id: 'neg-12a-shortest-export-selected-count-mismatch',
      target: 'shortest',
      description: 'Export selects only 2 items instead of 3 while Markdown body stays intact.',
      expectedViolationCode: 'EXPORT_OFFLINE_INCOMPLETE',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          exportSelectedItemCount: 2,
        })
      },
    },
    {
      id: 'neg-12b-shortest-export-markdown-empty',
      target: 'shortest',
      description: 'Return empty offline Markdown export while selected count stays 3.',
      expectedViolationCode: 'EXPORT_OFFLINE_INCOMPLETE',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          exportMarkdownText: '',
        })
      },
    },
    {
      id: 'neg-13-prd91-external-f1-marked-managed',
      target: 'prd91',
      description: 'Erroneously mark external NMR reference F1 as managed_stored/included.',
      expectedViolationCode: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          files: obs.files.map((file) =>
            file.id === 'F1'
              ? { ...file, included: true, availability: 'managed_stored' as const }
              : file,
          ),
        })
      },
    },
    {
      id: 'neg-14-prd91-managed-attachment-missing',
      target: 'prd91',
      description: 'Omit synthetic managed attachment M1-LOG from §9.1 files.',
      expectedViolationCode: 'MANAGED_ATTACHMENT_MISSING',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          files: obs.files.filter((file) => file.id !== 'M1-LOG'),
        })
      },
    },
    {
      id: 'neg-15-prd91-disputed-potential-in-comparison',
      target: 'prd91',
      description: 'Include disputed B-group potential in measured comparison before S5.',
      expectedViolationCode: 'DISPUTED_VALUE_IN_MEASURED_COMPARISON',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          bPotentialBeforeS5: {
            status: 'disputed',
            includedInMeasuredComparison: true,
          },
        })
      },
    },
    {
      id: 'neg-16-prd91-third-source-dropped-after-s5',
      target: 'prd91',
      description: 'Drop S4 from retained D1 provenance after S5 confirms −1.40 V.',
      expectedViolationCode: 'THIRD_SOURCE_DROPPED_AFTER_S5',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          bPotentialAfterS5: {
            ...obs.bPotentialAfterS5,
            retainedSourceIds: ['S2', 'S5'],
          },
        })
      },
    },
    {
      id: 'neg-17a-prd91-stirring-counted-as-run',
      target: 'prd91',
      description: 'Mark S4 stirring suggestion as countedAsRun=true while role stays planned.',
      expectedViolationCode: 'STIRRING_PLAN_COUNTED_AS_RUN',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          stirringSuggestion: {
            ...obs.stirringSuggestion,
            countedAsRun: true,
          },
        })
      },
    },
    {
      id: 'neg-17b-prd91-stirring-role-mutated',
      target: 'prd91',
      description: 'Mutate S4 stirring suggestion role to actual while countedAsRun stays false.',
      expectedViolationCode: 'STIRRING_PLAN_COUNTED_AS_RUN',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          stirringSuggestion: {
            ...obs.stirringSuggestion,
            role: 'actual',
          },
        })
      },
    },
    {
      id: 'neg-18a-prd91-yield-null-coerced-to-zero',
      target: 'prd91',
      description: 'Coerce unrecorded E-017 null yield to 0 while ranking stays disabled.',
      expectedViolationCode: 'YIELD_NULL_COERCED_OR_RANKED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          yieldByRun: {
            ...obs.yieldByRun,
            'E-017': 0,
          },
        })
      },
    },
    {
      id: 'neg-18b-prd91-yield-ranking-fabricated',
      target: 'prd91',
      description: 'Fabricate yield ranking while all run yields remain null.',
      expectedViolationCode: 'YIELD_NULL_COERCED_OR_RANKED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          canRankYield: true,
          yieldRanking: ['E-018', 'E-017', 'E-019'],
        })
      },
    },
    {
      id: 'neg-19-prd91-bubble-observation-fabricated-on-group-a',
      target: 'prd91',
      description: 'Fabricate bubble text on E-017 instead of preserving null.',
      expectedViolationCode: 'BUBBLE_OBSERVATION_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          bubbleObservationByRun: {
            ...obs.bubbleObservationByRun,
            'E-017': '无气泡',
          },
        })
      },
    },
    {
      id: 'neg-20-prd91-next-day-return-overwrites-e018-date',
      target: 'prd91',
      description: 'Overwrite E-018 occurred date with next-day return date 2026-12-23.',
      expectedViolationCode: 'NEXT_DAY_RETURN_OR_DATE_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          e018OccurredOn: '2026-12-23',
        })
      },
    },
    {
      id: 'neg-21-device-ac34-forbidden-field-leaked',
      target: 'device',
      description: 'Leak forbidden sensitive device field into AC34 report.',
      expectedViolationCode: 'AC34_FORBIDDEN_FIELD_LEAKED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        const forbiddenField = manifest.device.ac34ForbiddenReportFields[0] ?? 'deviceSerial'
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            reportKeysPresent: [...obs.ac34.reportKeysPresent, forbiddenField],
          },
        })
      },
    },
    {
      id: 'neg-22-device-ac34-slot-order-reversed',
      target: 'device',
      description: 'Reverse AC34 multi-page capture slot order after offline reopen.',
      expectedViolationCode: 'AC34_SLOT_ORDER_MISMATCH',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        const reordered =
          obs.ac34.slotOrder.length > 1
            ? [...obs.ac34.slotOrder].reverse()
            : [...obs.ac34.slotOrder, 'extra-slot']
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            slotOrder: reordered,
          },
        })
      },
    },
    {
      id: 'neg-23-device-ac34-thumbnail-downloaded',
      target: 'device',
      description: 'Windows desktop verification downloads thumbnail instead of original bytes.',
      expectedViolationCode: 'THUMBNAIL_SUBSTITUTED_FOR_ORIGINAL',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            downloadedFiles: obs.ac34.downloadedFiles.map((file, idx) =>
              idx === 0 ? { ...file, isThumbnail: true } : file,
            ),
          },
        })
      },
    },
    {
      id: 'neg-24a-device-ac35-duplicate-source',
      target: 'device',
      description: 'AC35 retry creates duplicate source (2 instead of 1) while partial flag stays clean.',
      expectedViolationCode: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac35: {
            ...obs.ac35,
            sourceCountAfter3Retries: 2,
          },
        })
      },
    },
    {
      id: 'neg-24b-device-ac35-partial-reported-synced',
      target: 'device',
      description: 'AC35 reports partial upload state as synced while object counts stay clean.',
      expectedViolationCode: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac35: {
            ...obs.ac35,
            partialReportedAsSynced: true,
          },
        })
      },
    },
    {
      id: 'neg-25-device-ac39-wrong-certificate',
      target: 'device',
      description: 'AC39 upgrade fails certificate continuity check.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: deviceBundle.ac39.negativeWrongCertAfter,
          },
        })
      },
    },
    {
      id: 'neg-26-device-ac39-same-version-code',
      target: 'device',
      description: 'AC39 upgrade fails strict versionCode increment check.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: deviceBundle.ac39.negativeSameVersionAfter,
          },
        })
      },
    },
    {
      id: 'neg-27-device-ac39-dropped-pending-key',
      target: 'device',
      description: 'AC39 offline upgrade loses a pending outbox operation key.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: deviceBundle.ac39.negativeDroppedPendingKeyAfter,
          },
        })
      },
    },
    {
      id: 'neg-28-device-ac39-tampered-byte',
      target: 'device',
      description: 'AC39 offline upgrade tampers a byte/digest in a stored local slot.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: deviceBundle.ac39.negativeTamperedByteAfter,
          },
        })
      },
    },
    {
      id: 'neg-29-device-ac39-reordered-slots',
      target: 'device',
      description: 'AC39 offline upgrade changes slot ordering inside a draft.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: deviceBundle.ac39.negativeReorderedSlotsAfter,
          },
        })
      },
    },
    {
      id: 'neg-30-device-ac39-uninstall-reinstall-forbidden',
      target: 'device',
      description: 'AC39 rejects substituting uninstall+reinstall for in-place upgrade.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            usedUninstallReinstall: true,
          },
        })
      },
    },
    {
      id: 'neg-31-write-steps-embedded-oracle',
      target: 'write_steps',
      description: 'Reject black-box write step payload contaminated with expectedDistinctRunCount.',
      expectedViolationCode: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      run: () => {
        const firstStep = prd91Corpus.writeSteps[0]
        if (!firstStep) {
          return makeResult([])
        }
        const pollutedStep: WriteStep = {
          ...firstStep,
          payload: {
            ...(firstStep.payload ?? {}),
            expectedDistinctRunCount: 2,
          },
        }
        return assertWriteStepsFreeOfExpectations([pollutedStep])
      },
    },

    // --- P0 / P1 Adversarial Bypass Regression Suite ---
    {
      id: 'neg-32-host-userinfo-bypass-localhost-at-evil',
      target: 'shortest',
      description: 'P0-1: Reject userinfo authority spoofing "localhost:pass@evil.com".',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['127.0.0.1', 'localhost:pass@evil.com'],
        })
      },
    },
    {
      id: 'neg-33-host-ipv6-suffix-bypass',
      target: 'shortest',
      description: 'P0-1: Reject IPv6 bracket suffix spoofing "[::1].evil.com".',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['127.0.0.1', '[::1].evil.com'],
        })
      },
    },
    {
      id: 'neg-34-host-non-http-ws-scheme-bypass',
      target: 'shortest',
      description: 'P0-1: Reject non-HTTP(S) loopback scheme "ws://127.0.0.1/exfil".',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['127.0.0.1', 'ws://127.0.0.1/exfil'],
        })
      },
    },
    {
      id: 'neg-35-host-percent-encoded-ai-path-bypass',
      target: 'shortest',
      description: 'P0-1: Reject percent-encoded AI endpoint "http://127.0.0.1:3100/api/v1/%61i".',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['127.0.0.1', 'http://127.0.0.1:3100/api/v1/%61i'],
        })
      },
    },
    {
      id: 'neg-36-duplicate-cross-account-probe-masking-leak',
      target: 'shortest',
      description: 'P0-2: Reject duplicate crossAccountProbes where a trailing 404 tries to mask a prior 200 leak.',
      expectedViolationCode: 'CROSS_ACCOUNT_LEAK',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const firstProbe = obs.crossAccountProbes[0]
        if (!firstProbe) {
          return makeResult([])
        }
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          crossAccountProbes: [
            { ...firstProbe, httpStatus: 200, resultCount: 1, bytesLeaked: 64 },
            ...obs.crossAccountProbes,
          ],
        })
      },
    },
    {
      id: 'neg-37-prd91-duplicate-files-masking-external-leak',
      target: 'prd91',
      description: 'P0-2: Reject duplicate §9.1 F1 entry where a trailing clean F1 tries to mask a prior managed F1.',
      expectedViolationCode: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        const f1 = obs.files.find((f) => f.id === 'F1')
        if (!f1) {
          return makeResult([])
        }
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          files: [
            { ...f1, included: true, availability: 'managed_stored' as const },
            ...obs.files,
          ],
        })
      },
    },
    {
      id: 'neg-38-prd91-extra-rogue-file',
      target: 'prd91',
      description: 'P0-2: Reject unexpected extra rogue file outside exact §9.1 set [F1, F2, M1-IMG, M1-LOG].',
      expectedViolationCode: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          files: [
            ...obs.files,
            {
              id: 'ROGUE-FILE',
              included: true,
              availability: 'managed_stored' as const,
              bytes: 16,
              sha256: '0'.repeat(64),
            },
          ],
        })
      },
    },
    {
      id: 'neg-39-prd91-external-f1-managed-payload-fields',
      target: 'prd91',
      description: 'P0-2: Reject managed bytes/sha256 fields attached to external-only reference F1.',
      expectedViolationCode: 'EXTERNAL_FILE_MARKED_AS_MANAGED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          files: obs.files.map((file) =>
            file.id === 'F1' ? { ...file, bytes: 128, sha256: '0'.repeat(64) } : file,
          ),
        })
      },
    },
    {
      id: 'neg-40-device-ac39-negative-version-code',
      target: 'device',
      description: 'P0-3: Reject AC39 negative versionCode (-1 -> 0) even though after > before.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            before: { ...obs.ac39.before, versionCode: -1 },
            after: { ...obs.ac39.after, versionCode: 0 },
          },
        })
      },
    },
    {
      id: 'neg-41-device-ac39-empty-drafts',
      target: 'device',
      description: 'P0-3: Reject AC39 snapshots with empty drafts: [] on both before and after.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            before: { ...obs.ac39.before, drafts: [] },
            after: { ...obs.ac39.after, drafts: [] },
          },
        })
      },
    },
    {
      id: 'neg-42-shortest-duplicate-item-id',
      target: 'shortest',
      description: 'P0-5: Reject duplicate item.id across observed.items.',
      expectedViolationCode: 'ITEM_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const firstId = obs.items[0]?.id ?? 'dup-id'
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          items: obs.items.map((item, idx) => (idx === 1 ? { ...item, id: firstId } : item)),
        })
      },
    },
    {
      id: 'neg-43-shortest-disjoint-project-ids',
      target: 'shortest',
      description: 'P0-5: Reject disjoint observed.projectIds even when distinct project count equals 1.',
      expectedViolationCode: 'PROJECT_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          projectIds: ['00000000-0000-4000-8000-000000000999'],
        })
      },
    },
    {
      id: 'neg-44-shortest-discussion-with-run-id',
      target: 'shortest',
      description: 'P0-5: Reject non-null runId attached to a discussion item.',
      expectedViolationCode: 'DISTINCT_RUN_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          items: obs.items.map((item) =>
            item.kind === 'discussion' ? { ...item, runId: 'rogue-discussion-run' } : item,
          ),
        })
      },
    },
    {
      id: 'neg-45-shortest-tampered-managed-filename',
      target: 'shortest',
      description: 'P0-5: Reject managed file with tampered filename even when assetId/bytes/sha256 match.',
      expectedViolationCode: 'FILE_DIGEST_OR_BYTES_MISMATCH',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          managedFiles: obs.managedFiles.map((file, idx) =>
            idx === 0 ? { ...file, filename: 'tampered-name.png' } : file,
          ),
        })
      },
    },
    {
      id: 'neg-46-prd91-duplicate-electrolysis-run-id',
      target: 'prd91',
      description: 'P0-6: Reject duplicate E-019 entry in electrolysisRunIds.',
      expectedViolationCode: 'DISTINCT_RUN_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          electrolysisRunIds: ['E-017', 'E-018', 'E-019', 'E-019'],
        })
      },
    },
    {
      id: 'neg-47a-write-steps-non-prefixed-camel-oracle',
      target: 'write_steps',
      description: 'P1-1: Reject non-prefixed camelCase oracle key "myExpectedCount".',
      expectedViolationCode: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      run: () => {
        const firstStep = prd91Corpus.writeSteps[0]
        if (!firstStep) {
          return makeResult([])
        }
        return assertWriteStepsFreeOfExpectations([
          {
            ...firstStep,
            payload: { ...(firstStep.payload ?? {}), myExpectedCount: 3 },
          },
        ])
      },
    },
    {
      id: 'neg-47b-write-steps-snake-case-oracle',
      target: 'write_steps',
      description: 'P1-1: Reject snake_case oracle key "should_fail".',
      expectedViolationCode: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      run: () => {
        const firstStep = prd91Corpus.writeSteps[0]
        if (!firstStep) {
          return makeResult([])
        }
        return assertWriteStepsFreeOfExpectations([
          {
            ...firstStep,
            payload: { ...(firstStep.payload ?? {}), should_fail: true },
          },
        ])
      },
    },
    {
      id: 'neg-47c-write-steps-map-oracle-key',
      target: 'write_steps',
      description: 'P1-1: Reject oracle key hidden inside a Map instance.',
      expectedViolationCode: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      run: () => {
        const firstStep = prd91Corpus.writeSteps[0]
        if (!firstStep) {
          return makeResult([])
        }
        return assertWriteStepsFreeOfExpectations([
          {
            ...firstStep,
            payload: {
              ...(firstStep.payload ?? {}),
              meta: new Map<string, unknown>([['oracle', 'hidden']]),
            },
          },
        ])
      },
    },
    {
      id: 'neg-47d-write-steps-non-enumerable-oracle-key',
      target: 'write_steps',
      description: 'P1-1: Reject non-enumerable oracle property defined via Object.defineProperty.',
      expectedViolationCode: 'WRITE_STEP_CONTAINS_EXPECTATION_ORACLE',
      run: () => {
        const firstStep = prd91Corpus.writeSteps[0]
        if (!firstStep) {
          return makeResult([])
        }
        const hiddenPayload: Record<string, unknown> = { ...(firstStep.payload ?? {}) }
        Object.defineProperty(hiddenPayload, 'ground_truth', {
          value: 42,
          enumerable: false,
          configurable: true,
        })
        return assertWriteStepsFreeOfExpectations([
          {
            ...firstStep,
            payload: hiddenPayload,
          },
        ])
      },
    },
    {
      id: 'neg-48-shortest-one-line-stub-markdown',
      target: 'shortest',
      description: 'P1-2: Reject 1-line stub Markdown "# 步骤 依据 待办" lacking 3 distinct non-empty sections and item lines.',
      expectedViolationCode: 'EXPORT_OFFLINE_INCOMPLETE',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          exportMarkdownText: '# 步骤 依据 待办',
        })
      },
    },
    {
      id: 'neg-49-prd91-negated-bubble-text-on-e018',
      target: 'prd91',
      description: 'P1-3: Reject negated bubble observation "无气泡" on E-018.',
      expectedViolationCode: 'BUBBLE_OBSERVATION_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          bubbleObservationByRun: {
            ...obs.bubbleObservationByRun,
            'E-018': '无气泡',
          },
        })
      },
    },
    {
      id: 'neg-50-prd91-asof-mismatch',
      target: 'prd91',
      description: 'P1-3: Reject §9.1 observation with wrong asOf date.',
      expectedViolationCode: 'NEXT_DAY_RETURN_OR_DATE_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          asOf: '2026-12-24',
        })
      },
    },
    {
      id: 'neg-51-prd91-non-loopback-outbound-host',
      target: 'prd91',
      description: 'P1-3: Reject §9.1 observation with non-loopback AI outbound host.',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          outboundHosts: ['127.0.0.1', 'https://api.openai.example.invalid/v1/chat'],
        })
      },
    },
    {
      id: 'neg-52-device-ac34-missing-required-report-field',
      target: 'device',
      description: 'P1-6: Reject AC34 device report omitting one of the 15 required report fields.',
      expectedViolationCode: 'AC34_REQUIRED_FIELD_MISSING',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            reportKeysPresent: obs.ac34.reportKeysPresent.filter(
              (key) => key !== 'windowsDownloadDigests',
            ),
          },
        })
      },
    },
    {
      id: 'neg-53a-device-ac35-missing-operation-reused-code',
      target: 'device',
      description: 'P1-6: Reject AC35 HTTP 409 response lacking exact code OPERATION_REUSED.',
      expectedViolationCode: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac35: {
            ...obs.ac35,
            reusedKeyDifferentBodyCode: 'CONFLICT',
          },
        })
      },
    },
    {
      id: 'neg-53b-device-ac35-missing-rate-limit-429',
      target: 'device',
      description: 'P1-6: Reject AC35 rate-limit probe failing to observe HTTP 429.',
      expectedViolationCode: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac35: {
            ...obs.ac35,
            rateLimitObservedStatus: 200,
          },
        })
      },
    },
    {
      id: 'neg-53c-device-ac35-duplicate-target-link',
      target: 'device',
      description: 'P1-6: Reject AC35 duplicate K3 target link after 3 idempotent retries.',
      expectedViolationCode: 'AC35_DUPLICATE_SOURCE_OR_BAD_STATE',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac35: {
            ...obs.ac35,
            targetLinkCountAfter3Retries: 2,
          },
        })
      },
    },
    {
      id: 'neg-54-shortest-missing-save-state',
      target: 'shortest',
      description: 'P1-7: Reject path observation missing required "local" save state.',
      expectedViolationCode: 'SAVE_STATE_OBSERVATION_MISSING',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          saveStatesObserved: obs.saveStatesObserved.filter((state) => state !== 'local'),
        })
      },
    },

    // --- REQ-G02-01 Codex Review Regression Suite ---
    {
      id: 'neg-55-ac06-both-experiments-same-project',
      target: 'ac06',
      description: 'REQ-G02-01: Reject AC06 when both EXP-A1 and EXP-B1 are placed in projectAlpha while only APPT-B1 sits in projectBeta.',
      expectedViolationCode: 'PROJECT_COUNT_MISMATCH',
      run: () => {
        const obs = buildGoldenAc06Observation(seed)
        const firstProject = obs.items[0]?.projectId ?? 'proj-alpha'
        return evaluatePathObservation(manifest.ac06Path, {
          ...obs,
          items: obs.items.map((item, idx) =>
            idx === 1 ? { ...item, projectId: firstProject } : item,
          ),
        })
      },
    },
    {
      id: 'neg-56-shortest-markdown-missing-third-step',
      target: 'shortest',
      description: 'REQ-G02-01: Reject Shortest Markdown with 3rd discussion step deleted (cannot borrow Todo lines to satisfy step count).',
      expectedViolationCode: 'EXPORT_OFFLINE_INCOMPLETE',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        const withoutThirdStep = obs.exportMarkdownText
          .split('\n')
          .filter((line) => !line.startsWith('3. '))
          .join('\n')
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          exportMarkdownText: withoutThirdStep,
        })
      },
    },
    {
      id: 'neg-57a-shortest-save-states-reversed',
      target: 'shortest',
      description: 'REQ-G02-01: Reject reversed saveStatesObserved [synced, syncing, local, unsaved].',
      expectedViolationCode: 'SAVE_STATE_OBSERVATION_MISSING',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          saveStatesObserved: [...obs.saveStatesObserved].reverse(),
        })
      },
    },
    {
      id: 'neg-57b-shortest-synced-precedes-local',
      target: 'shortest',
      description: 'REQ-G02-01: Reject saveStatesObserved where synced precedes local even if a later subsequence exists.',
      expectedViolationCode: 'SAVE_STATE_OBSERVATION_MISSING',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          saveStatesObserved: ['synced', 'unsaved', 'local', 'syncing', 'synced'],
        })
      },
    },
    {
      id: 'neg-58-prd91-post-keyword-negated-bubble',
      target: 'prd91',
      description: 'REQ-G02-01: Reject post-keyword negated bubble text "气泡未记录" on E-018.',
      expectedViolationCode: 'BUBBLE_OBSERVATION_MISMATCH',
      run: () => {
        const obs = buildGoldenPrd91Observation(seed)
        return evaluatePrd91Observation(manifest.prd91, {
          ...obs,
          bubbleObservationByRun: {
            ...obs.bubbleObservationByRun,
            'E-018': '气泡未记录',
          },
        })
      },
    },
    {
      id: 'neg-59a-device-ac34-leaked-access-token',
      target: 'device',
      description: 'REQ-G02-01: Reject normalized sensitive key "accessToken" in AC34 reportKeysPresent without echoing raw key.',
      expectedViolationCode: 'AC34_FORBIDDEN_FIELD_LEAKED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            reportKeysPresent: [...obs.ac34.reportKeysPresent, 'accessToken'],
          },
        })
      },
    },
    {
      id: 'neg-59b-device-ac34-leaked-authorization',
      target: 'device',
      description: 'REQ-G02-01: Reject normalized sensitive key "authorization" in AC34 reportKeysPresent.',
      expectedViolationCode: 'AC34_FORBIDDEN_FIELD_LEAKED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            reportKeysPresent: [...obs.ac34.reportKeysPresent, 'authorization'],
          },
        })
      },
    },
    {
      id: 'neg-59c-device-ac34-leaked-device-serial-snake',
      target: 'device',
      description: 'REQ-G02-01: Reject normalized sensitive key "device_serial" in AC34 reportKeysPresent.',
      expectedViolationCode: 'AC34_FORBIDDEN_FIELD_LEAKED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac34: {
            ...obs.ac34,
            reportKeysPresent: [...obs.ac34.reportKeysPresent, 'device_serial'],
          },
        })
      },
    },
    {
      id: 'neg-60-device-ac39-missing-photo-slot-drafts',
      target: 'device',
      description: 'REQ-G02-01: Reject AC39 snapshots truncated via drafts.slice(2) lacking any photo slots.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            before: { ...obs.ac39.before, drafts: obs.ac39.before.drafts.slice(2) },
            after: { ...obs.ac39.after, drafts: obs.ac39.after.drafts.slice(2) },
          },
        })
      },
    },
    {
      id: 'neg-61-device-ac39-deleted-slots-no-throw',
      target: 'device',
      description: 'REQ-G02-01: Return structured AC39 violation without throwing TypeError when after.drafts[0].slots is deleted.',
      expectedViolationCode: 'AC39_UPGRADE_INVARIANT_VIOLATED',
      run: () => {
        const obs = buildGoldenDeviceObservation(seed)
        const mutatedAfterDrafts = obs.ac39.after.drafts.map((draft, idx) => {
          if (idx !== 0) {
            return draft
          }
          const copy: Record<string, unknown> = { ...draft }
          delete copy['slots']
          return copy as unknown as DeviceSnapshot['drafts'][number]
        })
        return evaluateDeviceObservation(manifest.device, {
          ...obs,
          ac39: {
            ...obs.ac39,
            after: {
              ...obs.ac39.after,
              drafts: mutatedAfterDrafts,
            },
          },
        })
      },
    },
    {
      id: 'neg-62-shortest-outbound-host-secret-no-echo',
      target: 'shortest',
      description: 'REQ-G02-01: Reject outbound URL containing secret query token without echoing raw URL or token.',
      expectedViolationCode: 'AI_NETWORK_CALL_DETECTED',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          outboundHosts: ['https://example.invalid/?token=G02_DUMMY'],
        })
      },
    },
    {
      id: 'neg-63-shortest-cross-account-jia-control-404',
      target: 'shortest',
      description: 'REQ-G02-01: Reject cross-account isolation probe when jia positive control returned HTTP 404 (resource non-existent).',
      expectedViolationCode: 'CROSS_ACCOUNT_LEAK',
      run: () => {
        const obs = buildGoldenShortestObservation(seed)
        return evaluatePathObservation(manifest.shortestPath, {
          ...obs,
          crossAccountProbes: obs.crossAccountProbes.map((probe, idx) =>
            idx === 0
              ? {
                  ...probe,
                  jiaPositiveControl: {
                    ...probe.jiaPositiveControl,
                    httpStatus: 404,
                    resultCount: 0,
                  },
                }
              : probe,
          ),
        })
      },
    },
  ]
}

export function runNegativeMutationSuite(seed: string = DEFAULT_G02_SEED): {
  allCaught: boolean
  results: readonly {
    id: string
    expectedViolationCode: ViolationCode
    caught: boolean
    actualCodes: readonly ViolationCode[]
  }[]
} {
  const cases = buildNegativeMutationSuite(seed)
  const results = cases.map((testCase) => {
    const evaluation = testCase.run()
    const actualCodes = evaluation.violations.map((v) => v.code)
    const caught = !evaluation.ok && actualCodes.includes(testCase.expectedViolationCode)
    return {
      id: testCase.id,
      expectedViolationCode: testCase.expectedViolationCode,
      caught,
      actualCodes,
    }
  })

  return {
    allCaught: results.every((result) => result.caught),
    results,
  }
}
