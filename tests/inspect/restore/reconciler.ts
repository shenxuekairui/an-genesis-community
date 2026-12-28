import {
  EXPECTED_EVIDENCE_FORMAT,
  parseEvidenceBytes,
  parseEvidenceJson,
  validateRestoreEvidence,
} from './parser.ts'
import type {
  DiscrepancyCode,
  DiscrepancySide,
  InvalidReconciliationReport,
  ReconciliationDiscrepancy,
  ReconciliationReport,
  SnapshotCounts,
  ValidatedRestoreEntity,
  ValidatedRestoreEvidence,
  ValidatedRestoreSnapshot,
  ValidationIssue,
} from './types.ts'

const MAX_REPORT_LINES = 50

type SnapshotEntity = ValidatedRestoreEntity
type SnapshotFile = ValidatedRestoreSnapshot['files'][number]
type SnapshotSide = 'before' | 'after'

type IndexedObject = {
  category: 'object'
  index: number
  path: string
  ref: string
  alias: string
  entity: SnapshotEntity
  versionsByNumber: Map<number, { sha256: string, index: number }>
}

type IndexedFile = {
  category: 'file'
  index: number
  path: string
  ref: string
  alias: string
  file: SnapshotFile
}

type IndexedEntry = IndexedObject | IndexedFile

type IndexedSnapshot = {
  side: SnapshotSide
  byRef: Map<string, IndexedEntry>
  byAlias: Map<string, IndexedEntry>
  duplicateRefs: Set<string>
  duplicateAliases: Set<string>
  canonicalLinks: Map<string, { count: number, sampleFromRef: string, description: string }>
  canonicalExternal: Map<string, { sourceRef: string, version: number }>
}

function addDiscrepancy(
  list: ReconciliationDiscrepancy[],
  code: DiscrepancyCode,
  side: DiscrepancySide,
  path: string,
  message: string,
  ref?: string,
): void {
  if (ref !== undefined) {
    list.push({ code, side, path, ref, message })
  } else {
    list.push({ code, side, path, message })
  }
}

function copyCounts(counts: ValidatedRestoreSnapshot['counts']): SnapshotCounts {
  return {
    objects: counts.objects,
    versions: counts.versions,
    files: counts.files,
    links: counts.links,
    external: counts.external,
  }
}

export function createInvalidReport(
  issues: readonly ValidationIssue[],
): InvalidReconciliationReport {
  return {
    status: 'invalid',
    ok: false,
    exitCode: 2,
    format: null,
    validationIssues: [...issues],
    summary: null,
    discrepancies: [],
  }
}

function indexAndCheckSide(
  snapshot: ValidatedRestoreSnapshot,
  side: SnapshotSide,
  discrepancies: ReconciliationDiscrepancy[],
): IndexedSnapshot {
  const prefix = `$.${side}`

  // 1. Per-side counts integrity
  let actualVersions = 0
  for (const obj of snapshot.objects) {
    actualVersions += obj.versions.length
  }
  const actualCounts: SnapshotCounts = {
    objects: snapshot.objects.length,
    versions: actualVersions,
    files: snapshot.files.length,
    links: snapshot.links.length,
    external: snapshot.external.length,
  }
  for (const key of ['objects', 'versions', 'files', 'links', 'external'] as const) {
    const declared = snapshot.counts[key]
    const actual = actualCounts[key]
    if (declared !== actual) {
      addDiscrepancy(
        discrepancies,
        'COUNT_MISMATCH',
        side,
        `${prefix}.counts.${key}`,
        `${side} 侧声明的 counts.${key}=${declared} 与实际条目数 ${actual} 不一致。`,
      )
    }
  }

  // 2. Identity uniqueness across objects ∪ files + per-object version history checks
  const byRef = new Map<string, IndexedEntry>()
  const byAlias = new Map<string, IndexedEntry>()
  const duplicateRefs = new Set<string>()
  const duplicateAliases = new Set<string>()

  for (let i = 0; i < snapshot.objects.length; i += 1) {
    const obj = snapshot.objects[i]!
    const objPath = `${prefix}.objects[${i}]`

    const versionsByNumber = new Map<number, { sha256: string, index: number }>()
    let maxVersion = 0
    let versionsUpToCurrent = 0
    for (let j = 0; j < obj.versions.length; j += 1) {
      const ver = obj.versions[j]!
      if (ver.version > maxVersion) maxVersion = ver.version
      if (versionsByNumber.has(ver.version)) {
        addDiscrepancy(
          discrepancies,
          'DUPLICATE_OBJECT_VERSION',
          side,
          `${objPath}.versions[${j}].version`,
          `${side} 侧对象 ${obj.ref} 存在重复版本号 v${ver.version}。`,
          obj.ref,
        )
      } else {
        versionsByNumber.set(ver.version, { sha256: ver.sha256, index: j })
        if (ver.version <= obj.current) {
          versionsUpToCurrent += 1
        }
      }
    }

    if (!versionsByNumber.has(obj.current)) {
      addDiscrepancy(
        discrepancies,
        'OBJECT_CURRENT_NOT_IN_VERSIONS',
        side,
        `${objPath}.current`,
        `${side} 侧对象 ${obj.ref} 的当前版本 v${obj.current} 未出现在 versions 列表中。`,
        obj.ref,
      )
    }

    if (maxVersion > obj.current) {
      addDiscrepancy(
        discrepancies,
        'OBJECT_VERSION_EXCEEDS_CURRENT',
        side,
        `${objPath}.current`,
        `${side} 侧对象 ${obj.ref} 存在高于 current（v${obj.current}）的历史版本 v${maxVersion}。`,
        obj.ref,
      )
    }
    if (versionsByNumber.has(obj.current) && versionsUpToCurrent !== obj.current) {
      // Every counted unique version is in 1..current, so missing any version in 1..current iff versionsUpToCurrent < current.
      addDiscrepancy(
        discrepancies,
        'OBJECT_VERSION_GAP',
        side,
        `${objPath}.versions`,
        `${side} 侧对象 ${obj.ref} 版本历史不连续：current=v${obj.current}，在 1..v${obj.current} 范围内仅包含 ${versionsUpToCurrent} 个唯一版本。`,
        obj.ref,
      )
    }

    const entry: IndexedObject = {
      category: 'object',
      index: i,
      path: objPath,
      ref: obj.ref,
      alias: obj.alias,
      entity: obj,
      versionsByNumber,
    }

    if (byRef.has(obj.ref)) {
      duplicateRefs.add(obj.ref)
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_ENTITY_REF',
        side,
        `${objPath}.ref`,
        `${side} 侧存在重复稳定引用 ${obj.ref}（objects 与 files 并集内必须唯一）。`,
        obj.ref,
      )
    } else {
      byRef.set(obj.ref, entry)
    }

    if (byAlias.has(obj.alias)) {
      duplicateAliases.add(obj.alias)
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_ENTITY_ALIAS',
        side,
        `${objPath}.alias`,
        `${side} 侧存在重复本地别名 ${obj.alias}（objects 与 files 并集内必须唯一）。`,
        obj.ref,
      )
    } else {
      byAlias.set(obj.alias, entry)
    }
  }

  for (let i = 0; i < snapshot.files.length; i += 1) {
    const file = snapshot.files[i]!
    const filePath = `${prefix}.files[${i}]`

    const entry: IndexedFile = {
      category: 'file',
      index: i,
      path: filePath,
      ref: file.ref,
      alias: file.alias,
      file,
    }

    if (byRef.has(file.ref)) {
      duplicateRefs.add(file.ref)
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_ENTITY_REF',
        side,
        `${filePath}.ref`,
        `${side} 侧文件与已有实体重复使用稳定引用 ${file.ref}。`,
        file.ref,
      )
    } else {
      byRef.set(file.ref, entry)
    }

    if (byAlias.has(file.alias)) {
      duplicateAliases.add(file.alias)
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_ENTITY_ALIAS',
        side,
        `${filePath}.alias`,
        `${side} 侧文件与已有实体重复使用本地别名 ${file.alias}。`,
        file.ref,
      )
    } else {
      byAlias.set(file.alias, entry)
    }
  }

  // 3. Links closure + per-relation semantic checks (step / execution / attachment) + canonical multiset
  const canonicalLinks = new Map<
    string,
    { count: number, sampleFromRef: string, description: string }
  >()
  type PositionGroup = {
    fromRef?: string
    count: number
    seenPositions: Set<number>
    maxPos: number
    firstLinkIndex: number
    duplicateIndices: number[]
    entries: Array<{ linkIndex: number, position: number }>
  }
  const stepGroups = new Map<string, PositionGroup>()
  const attachmentGroups = new Map<string, PositionGroup & { seenFileRefs: Set<string> }>()
  const attestedFileIndices = new Set<number>()
  const attachmentsByFileIndex = new Map<
    number,
    Array<{
      sourceIndex: number
      sourceRef: string
      version: number
      position: number
      linkIndex: number
    }>
  >()
  const executionCountByVersion = new Map<string, number>()
  const executionsByRecordRef = new Map<
    string,
    Array<{ version: number, position: number, runRef: string, linkIndex: number }>
  >()

  const resolveEndpoint = (
    endpoint: { alias: string, version: number },
    endpointPath: string,
  ): { target: IndexedEntry, versionValid: boolean } | null => {
    if (duplicateAliases.has(endpoint.alias)) {
      addDiscrepancy(
        discrepancies,
        'LINK_ENDPOINT_AMBIGUOUS',
        side,
        endpointPath,
        `${side} 侧关系端点引用的本地别名 ${endpoint.alias} 在同侧不唯一，无法安全消解。`,
      )
      return null
    }
    const target = byAlias.get(endpoint.alias)
    if (!target) {
      addDiscrepancy(
        discrepancies,
        'LINK_ENDPOINT_DANGLING',
        side,
        endpointPath,
        `${side} 侧关系端点 ${endpoint.alias}@v${endpoint.version} 未指向同侧任何对象或文件。`,
      )
      return null
    }
    let versionValid = true
    if (target.category === 'file') {
      if (endpoint.version !== 1) {
        versionValid = false
        addDiscrepancy(
          discrepancies,
          'LINK_FILE_VERSION_INVALID',
          side,
          `${endpointPath}.version`,
          `${side} 侧指向文件 ${target.ref} 的关系端点版本为 v${endpoint.version}（文件端版本必须恒为 1）。`,
          target.ref,
        )
      }
    } else if (!target.versionsByNumber.has(endpoint.version)) {
      versionValid = false
      addDiscrepancy(
        discrepancies,
        'LINK_ENDPOINT_VERSION_MISSING',
        side,
        `${endpointPath}.version`,
        `${side} 侧关系端点引用了对象 ${target.ref} 不存在的版本 v${endpoint.version}。`,
        target.ref,
      )
    }
    return { target, versionValid }
  }

  for (let i = 0; i < snapshot.links.length; i += 1) {
    const link = snapshot.links[i]!
    const linkPath = `${prefix}.links[${i}]`
    const fromResolved = resolveEndpoint(link.from, `${linkPath}.from`)
    const toResolved = resolveEndpoint(link.to, `${linkPath}.to`)
    const fromTarget = fromResolved?.target ?? null
    const toTarget = toResolved?.target ?? null

    // Reject exact self-loops (same alias & version); allow same-alias cross-version links (e.g. v2 -> v1 restore/undo).
    if (link.from.alias === link.to.alias && link.from.version === link.to.version) {
      addDiscrepancy(
        discrepancies,
        'LINK_SELF_LOOP',
        side,
        linkPath,
        `${side} 侧存在完全自环关系（${fromTarget ? fromTarget.ref : link.from.alias}@v${link.from.version} 不能指向自身同版本）。`,
        fromTarget?.ref,
      )
    }

    if (fromTarget && toTarget) {
      if (link.relation === 'step') {
        const fromOk = fromTarget.category === 'object' && fromTarget.entity.kind === 'workflow'
        const toOk = toTarget.category === 'object' && toTarget.entity.kind === 'record'
        if (!fromOk || !toOk) {
          const fromDesc = fromTarget.category === 'object' ? fromTarget.entity.kind : 'file'
          const toDesc = toTarget.category === 'object' ? toTarget.entity.kind : 'file'
          addDiscrepancy(
            discrepancies,
            'LINK_ENDPOINT_KIND_INVALID',
            side,
            linkPath,
            `${side} 侧 step 关系端点类型非法：期望 workflow -> record，实际为 ${fromDesc} -> ${toDesc}。`,
            fromTarget.ref,
          )
        }
      } else if (link.relation === 'execution') {
        const fromOk = fromTarget.category === 'object' && fromTarget.entity.kind === 'record'
        const toOk = toTarget.category === 'object' && toTarget.entity.kind === 'run'
        if (!fromOk || !toOk) {
          const fromDesc = fromTarget.category === 'object' ? fromTarget.entity.kind : 'file'
          const toDesc = toTarget.category === 'object' ? toTarget.entity.kind : 'file'
          addDiscrepancy(
            discrepancies,
            'LINK_ENDPOINT_KIND_INVALID',
            side,
            linkPath,
            `${side} 侧 execution 关系端点类型非法：期望 record -> run，实际为 ${fromDesc} -> ${toDesc}。`,
            fromTarget.ref,
          )
        }
      } else if (link.relation === 'attachment') {
        const fromOk = fromTarget.category === 'object' && fromTarget.entity.kind === 'source'
        const toOk = toTarget.category === 'file'
        if (!fromOk || !toOk) {
          const fromDesc = fromTarget.category === 'object' ? fromTarget.entity.kind : 'file'
          const toDesc = toTarget.category === 'object' ? toTarget.entity.kind : 'file'
          addDiscrepancy(
            discrepancies,
            'LINK_ENDPOINT_KIND_INVALID',
            side,
            linkPath,
            `${side} 侧 attachment 关系端点类型非法：期望 source -> file，实际为 ${fromDesc} -> ${toDesc}。`,
            fromTarget.ref,
          )
        }
      }
    }

    if (link.relation === 'step') {
      const groupKey = `${link.from.alias}|${link.from.version}`
      let group = stepGroups.get(groupKey)
      if (!group) {
        group = fromTarget
          ? {
              fromRef: fromTarget.ref,
              count: 0,
              seenPositions: new Set<number>(),
              maxPos: -1,
              firstLinkIndex: i,
              duplicateIndices: [],
              entries: [],
            }
          : {
              count: 0,
              seenPositions: new Set<number>(),
              maxPos: -1,
              firstLinkIndex: i,
              duplicateIndices: [],
              entries: [],
            }
        stepGroups.set(groupKey, group)
      }
      group.count += 1
      group.entries.push({ linkIndex: i, position: link.position })
      if (group.seenPositions.has(link.position)) {
        group.duplicateIndices.push(i)
      } else {
        group.seenPositions.add(link.position)
      }
      if (link.position > group.maxPos) {
        group.maxPos = link.position
      }
    } else if (link.relation === 'execution') {
      const fromIsRecord = fromTarget?.category === 'object' && fromTarget.entity.kind === 'record'
      const toIsRun = toTarget?.category === 'object' && toTarget.entity.kind === 'run'
      if (link.position !== 0) {
        addDiscrepancy(
          discrepancies,
          'LINK_EXECUTION_POSITION_INVALID',
          side,
          `${linkPath}.position`,
          `${side} 侧 execution 关系位置序号为 ${link.position}（K3 每版至多关联一个运行，position 必须为 0）。`,
          fromTarget?.ref,
        )
      }
      if (!fromTarget || fromIsRecord) {
        const versionKey = `${link.from.alias}|${link.from.version}`
        const seenCount = (executionCountByVersion.get(versionKey) ?? 0) + 1
        executionCountByVersion.set(versionKey, seenCount)
        if (seenCount > 1) {
          addDiscrepancy(
            discrepancies,
            'LINK_EXECUTION_MULTIPLE',
            side,
            linkPath,
            `${side} 侧记录 ${fromTarget ? fromTarget.ref : link.from.alias}@v${link.from.version} 存在多条 execution 关系（K3 每版至多关联一个运行）。`,
            fromTarget?.ref,
          )
        }
      }
      if (
        fromIsRecord &&
        fromResolved?.versionValid &&
        toIsRun &&
        toResolved?.versionValid &&
        !duplicateRefs.has(fromTarget.ref) &&
        !duplicateRefs.has(toTarget.ref)
      ) {
        let list = executionsByRecordRef.get(fromTarget.ref)
        if (!list) {
          list = []
          executionsByRecordRef.set(fromTarget.ref, list)
        }
        list.push({
          version: link.from.version,
          position: link.position,
          runRef: toTarget.ref,
          linkIndex: i,
        })
      }
    } else if (link.relation === 'attachment') {
      const fromIsSource = fromTarget?.category === 'object' && fromTarget.entity.kind === 'source'
      const toIsFile = toTarget?.category === 'file'
      if (!fromTarget || fromIsSource) {
        const groupKey = `${link.from.alias}|${link.from.version}`
        let group = attachmentGroups.get(groupKey)
        if (!group) {
          group = fromTarget
            ? {
                fromRef: fromTarget.ref,
                count: 0,
                seenPositions: new Set<number>(),
                maxPos: -1,
                firstLinkIndex: i,
                duplicateIndices: [],
                entries: [],
                seenFileRefs: new Set<string>(),
              }
            : {
                count: 0,
                seenPositions: new Set<number>(),
                maxPos: -1,
                firstLinkIndex: i,
                duplicateIndices: [],
                entries: [],
                seenFileRefs: new Set<string>(),
              }
          attachmentGroups.set(groupKey, group)
        }
        group.count += 1
        group.entries.push({ linkIndex: i, position: link.position })
        if (group.seenPositions.has(link.position)) {
          group.duplicateIndices.push(i)
        } else {
          group.seenPositions.add(link.position)
        }
        if (link.position > group.maxPos) {
          group.maxPos = link.position
        }
        if (toIsFile) {
          if (group.seenFileRefs.has(toTarget.ref)) {
            addDiscrepancy(
              discrepancies,
              'LINK_ATTACHMENT_DUPLICATE_FILE',
              side,
              linkPath,
              `${side} 侧来源 ${fromTarget ? fromTarget.ref : link.from.alias}@v${link.from.version} 重复关联同一文件 ${toTarget.ref}。`,
              toTarget.ref,
            )
          } else {
            group.seenFileRefs.add(toTarget.ref)
          }
        }
      }
      if (fromIsSource && toIsFile) {
        let owners = attachmentsByFileIndex.get(toTarget.index)
        if (!owners) {
          owners = []
          attachmentsByFileIndex.set(toTarget.index, owners)
        }
        owners.push({
          sourceIndex: fromTarget.index,
          sourceRef: fromTarget.ref,
          version: link.from.version,
          position: link.position,
          linkIndex: i,
        })
      }
      if (fromIsSource && fromResolved?.versionValid && toIsFile && toResolved?.versionValid) {
        attestedFileIndices.add(toTarget.index)
      }
    }

    if (fromTarget && toTarget) {
      const canonicalKey = `${fromTarget.ref}|${link.from.version}|${link.relation}|${link.position}|${toTarget.ref}|${link.to.version}`
      const existing = canonicalLinks.get(canonicalKey)
      if (existing) {
        existing.count += 1
      } else {
        canonicalLinks.set(canonicalKey, {
          count: 1,
          sampleFromRef: fromTarget.ref,
          description: `(${fromTarget.ref}@v${link.from.version}) -[${link.relation}#${link.position}]-> (${toTarget.ref}@v${link.to.version})`,
        })
      }
    }
  }

  // Verify step position contiguity (0..k-1, no duplicates, no gaps) in O(k) per group
  for (const [, group] of stepGroups) {
    const k = group.count
    if (group.seenPositions.size !== k || group.maxPos !== k - 1) {
      const outOfRangeEntry = group.entries.find((e) => e.position >= k)
      const reportIndex = group.duplicateIndices[0] ?? outOfRangeEntry?.linkIndex ?? group.firstLinkIndex
      addDiscrepancy(
        discrepancies,
        'LINK_STEP_POSITION_INVALID',
        side,
        `${prefix}.links[${reportIndex}].position`,
        `${side} 侧 step 关系位置序号不满足从 0 起连续无重复（共 ${k} 条，唯一位置 ${group.seenPositions.size} 个，最大位置 ${group.maxPos}）。`,
        group.fromRef,
      )
    }
  }

  // Verify K3 execution run lifetime constancy & 1-to-1 run ownership per record
  const runOwnerByRunRef = new Map<string, { recordRef: string, linkIndex: number }>()
  for (const recordRef of Array.from(executionsByRecordRef.keys()).sort()) {
    const entries = executionsByRecordRef.get(recordRef)!
    entries.sort(
      (a, b) =>
        a.version - b.version ||
        a.position - b.position ||
        a.runRef.localeCompare(b.runRef) ||
        a.linkIndex - b.linkIndex,
    )
    const first = entries[0]!
    const canonicalRunRef = first.runRef
    const firstExecutedVersion = first.version

    const existingOwner = runOwnerByRunRef.get(canonicalRunRef)
    if (existingOwner && existingOwner.recordRef !== recordRef) {
      addDiscrepancy(
        discrepancies,
        'LINK_EXECUTION_RUN_SHARED',
        side,
        `${prefix}.links[${first.linkIndex}]`,
        `${side} 侧运行 ${canonicalRunRef} 同时被记录 ${existingOwner.recordRef} 与 ${recordRef} 共享（K3 每个运行仅归属单条记录）。`,
        recordRef,
      )
    } else if (!existingOwner) {
      runOwnerByRunRef.set(canonicalRunRef, { recordRef, linkIndex: first.linkIndex })
    }

    const executedVersions = new Set<number>()
    for (const entry of entries) {
      executedVersions.add(entry.version)
      if (entry.runRef !== canonicalRunRef) {
        addDiscrepancy(
          discrepancies,
          'LINK_EXECUTION_RUN_MISMATCH',
          side,
          `${prefix}.links[${entry.linkIndex}]`,
          `${side} 侧记录 ${recordRef} 在版本 v${entry.version} 指向运行 ${entry.runRef}，与首个执行版本 v${firstExecutedVersion} 的运行 ${canonicalRunRef} 不一致（违反 K3 运行 ID 终身保持）。`,
          recordRef,
        )
      }
    }

    const recordEntry = byRef.get(recordRef)
    if (recordEntry && recordEntry.category === 'object') {
      const sortedVersions = Array.from(recordEntry.versionsByNumber.entries()).sort(
        ([a], [b]) => a - b,
      )
      for (const [verNum, verMeta] of sortedVersions) {
        if (verNum > firstExecutedVersion && !executedVersions.has(verNum)) {
          addDiscrepancy(
            discrepancies,
            'LINK_EXECUTION_RUN_LOST',
            side,
            `${recordEntry.path}.versions[${verMeta.index}]`,
            `${side} 侧记录 ${recordRef} 在 v${firstExecutedVersion} 已关联运行 ${canonicalRunRef}，但后续版本 v${verNum} 缺失 execution 关系（违反 K3 运行 ID 终身保持）。`,
            recordRef,
          )
        }
      }
    }
  }

  // Verify attachment slot contiguity (0..k-1, no duplicates, no gaps) per (source, version)
  for (const [, group] of attachmentGroups) {
    const k = group.count
    if (group.seenPositions.size !== k || group.maxPos !== k - 1) {
      const outOfRangeEntry = group.entries.find((e) => e.position >= k)
      const reportIndex = group.duplicateIndices[0] ?? outOfRangeEntry?.linkIndex ?? group.firstLinkIndex
      addDiscrepancy(
        discrepancies,
        'LINK_ATTACHMENT_POSITION_INVALID',
        side,
        `${prefix}.links[${reportIndex}].position`,
        `${side} 侧 attachment 关系槽位序号不满足从 0 起连续无重复（共 ${k} 条，唯一槽位 ${group.seenPositions.size} 个，最大槽位 ${group.maxPos}）。`,
        group.fromRef,
      )
    }
  }

  // Verify every managed file is attested by at least one valid source@vN -> file@v1 attachment
  // and owned exclusively by a single source entity (db/003.up.sql: (space_id, source_id, file_id)).
  for (let i = 0; i < snapshot.files.length; i += 1) {
    const file = snapshot.files[i]!
    if (!attestedFileIndices.has(i)) {
      addDiscrepancy(
        discrepancies,
        'FILE_UNATTACHED',
        side,
        `${prefix}.files[${i}]`,
        `${side} 侧托管文件 ${file.ref} 缺少任何有效来源版本作证的 attachment 关系（孤立原件）。`,
        file.ref,
      )
    }

    const owners = attachmentsByFileIndex.get(i)
    if (owners && owners.length > 1) {
      owners.sort(
        (a, b) =>
          a.sourceRef.localeCompare(b.sourceRef) ||
          a.sourceIndex - b.sourceIndex ||
          a.version - b.version ||
          a.position - b.position ||
          a.linkIndex - b.linkIndex,
      )
      const canonicalOwner = owners[0]!
      for (const entry of owners) {
        if (entry.sourceIndex !== canonicalOwner.sourceIndex) {
          addDiscrepancy(
            discrepancies,
            'LINK_ATTACHMENT_FILE_SHARED',
            side,
            `${prefix}.links[${entry.linkIndex}]`,
            `${side} 侧托管文件 ${file.ref} 同时被不同来源 ${canonicalOwner.sourceRef} 与 ${entry.sourceRef} 关联（违反 K2 单一来源归属约束）。`,
            file.ref,
          )
        }
      }
    }
  }

  // 4. External references closure, uniqueness, source-version exclusivity, and K7 needsReview check on `after`
  const canonicalExternal = new Map<string, { sourceRef: string, version: number }>()
  const seenExternalAliasVer = new Set<string>()
  const reportedMixedExternalAttachment = new Set<string>()

  for (let i = 0; i < snapshot.external.length; i += 1) {
    const ext = snapshot.external[i]!
    const extPath = `${prefix}.external[${i}]`
    const rawKey = `${ext.source.alias}|${ext.source.version}`
    let resolvedRef: string | undefined

    if (duplicateAliases.has(ext.source.alias)) {
      addDiscrepancy(
        discrepancies,
        'EXTERNAL_SOURCE_AMBIGUOUS',
        side,
        `${extPath}.source`,
        `${side} 侧外链引用的本地别名 ${ext.source.alias} 在同侧不唯一，无法安全消解。`,
      )
    } else {
      const target = byAlias.get(ext.source.alias)
      if (!target) {
        addDiscrepancy(
          discrepancies,
          'EXTERNAL_SOURCE_DANGLING',
          side,
          `${extPath}.source`,
          `${side} 侧外链端点 ${ext.source.alias}@v${ext.source.version} 未指向同侧任何实体。`,
        )
      } else {
        resolvedRef = target.ref
        if (target.category !== 'object' || target.entity.kind !== 'source') {
          addDiscrepancy(
            discrepancies,
            'EXTERNAL_SOURCE_NOT_SOURCE_KIND',
            side,
            `${extPath}.source`,
            `${side} 侧外链端点 ${target.ref} 不是 source 类型对象，无法作为外链来源。`,
            target.ref,
          )
        } else {
          if (!target.versionsByNumber.has(ext.source.version)) {
            addDiscrepancy(
              discrepancies,
              'EXTERNAL_SOURCE_VERSION_MISSING',
              side,
              `${extPath}.source.version`,
              `${side} 侧外链引用了来源对象 ${target.ref} 不存在的版本 v${ext.source.version}。`,
              target.ref,
            )
          }
          const mixedAttachments = attachmentGroups.get(rawKey)
          if (mixedAttachments && !reportedMixedExternalAttachment.has(rawKey)) {
            reportedMixedExternalAttachment.add(rawKey)
            addDiscrepancy(
              discrepancies,
              'SOURCE_VERSION_EXTERNAL_AND_ATTACHMENT',
              side,
              extPath,
              `${side} 侧来源 ${target.ref}@v${ext.source.version} 同时登记了外部位置（external）与 ${mixedAttachments.count} 条托管原件（attachment），同一来源版本不能既仅登记位置又托管原件。`,
              target.ref,
            )
          }
        }
      }
    }

    if (seenExternalAliasVer.has(rawKey)) {
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_EXTERNAL_ENTRY',
        side,
        extPath,
        `${side} 侧存在重复的外链登记项（${ext.source.alias}@v${ext.source.version}）。`,
        resolvedRef,
      )
    } else {
      seenExternalAliasVer.add(rawKey)
    }

    if (side === 'after' && ext.needsReview !== true) {
      addDiscrepancy(
        discrepancies,
        'EXTERNAL_REVIEW_MISSING',
        'after',
        `${extPath}.needsReview`,
        `恢复侧外链项${resolvedRef ? ` ${resolvedRef}` : ''} 未标记 needsReview=true（违反 K7 恢复外链待复核约束）。`,
        resolvedRef,
      )
    }

    if (resolvedRef !== undefined) {
      const canonicalKey = `${resolvedRef}|${ext.source.version}`
      if (!canonicalExternal.has(canonicalKey)) {
        canonicalExternal.set(canonicalKey, {
          sourceRef: resolvedRef,
          version: ext.source.version,
        })
      }
    }
  }

  return {
    side,
    byRef,
    byAlias,
    duplicateRefs,
    duplicateAliases,
    canonicalLinks,
    canonicalExternal,
  }
}

function reconcileValidatedEvidence(evidence: ValidatedRestoreEvidence): ReconciliationReport {
  const discrepancies: ReconciliationDiscrepancy[] = []
  const { before, after, mapping } = evidence

  // 0. Evidence completeness: blank snapshots must never pass as a successful reconciliation
  const beforeEmpty = before.objects.length === 0 && before.files.length === 0
  const afterEmpty = after.objects.length === 0 && after.files.length === 0
  if (beforeEmpty && afterEmpty) {
    addDiscrepancy(
      discrepancies,
      'EMPTY_EVIDENCE',
      'pair',
      '$',
      '恢复前后快照均不含任何对象或文件证据，缺证据不得判为对账通过。',
    )
  } else if (beforeEmpty) {
    addDiscrepancy(
      discrepancies,
      'EMPTY_EVIDENCE',
      'before',
      '$.before',
      '恢复前快照不含任何对象或文件证据，缺证据不得判为对账通过。',
    )
  } else if (afterEmpty) {
    addDiscrepancy(
      discrepancies,
      'EMPTY_EVIDENCE',
      'after',
      '$.after',
      '恢复后快照不含任何对象或文件证据，缺证据不得判为对账通过。',
    )
  }

  // 1. Per-side structural & closure reconciliation
  const beforeIdx = indexAndCheckSide(before, 'before', discrepancies)
  const afterIdx = indexAndCheckSide(after, 'after', discrepancies)

  // 2. Cross-side declared counts parity
  for (const key of ['objects', 'versions', 'files', 'links', 'external'] as const) {
    if (before.counts[key] !== after.counts[key]) {
      addDiscrepancy(
        discrepancies,
        'COUNT_PARITY_MISMATCH',
        'pair',
        `$.counts.${key}`,
        `恢复前后 counts.${key} 不一致：before=${before.counts[key]}，after=${after.counts[key]}。`,
      )
    }
  }

  // 3. Bijective mapping integrity
  const seenMappingRef = new Set<string>()
  const seenMappingBefore = new Set<string>()
  const seenMappingAfter = new Set<string>()

  for (let i = 0; i < mapping.length; i += 1) {
    const row = mapping[i]!
    const rowPath = `$.mapping[${i}]`

    if (seenMappingRef.has(row.ref)) {
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_MAPPING_REF',
        'mapping',
        `${rowPath}.ref`,
        `mapping 中存在重复的稳定引用 ${row.ref}。`,
        row.ref,
      )
    } else {
      seenMappingRef.add(row.ref)
    }

    if (seenMappingBefore.has(row.before)) {
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_MAPPING_BEFORE_ALIAS',
        'mapping',
        `${rowPath}.before`,
        `mapping 中存在重复的 before 本地别名 ${row.before}。`,
        row.ref,
      )
    } else {
      seenMappingBefore.add(row.before)
    }

    if (seenMappingAfter.has(row.after)) {
      addDiscrepancy(
        discrepancies,
        'DUPLICATE_MAPPING_AFTER_ALIAS',
        'mapping',
        `${rowPath}.after`,
        `mapping 中存在重复的 after 本地别名 ${row.after}。`,
        row.ref,
      )
    } else {
      seenMappingAfter.add(row.after)
    }

    const beforeEntry = beforeIdx.byRef.get(row.ref)
    if (!beforeEntry) {
      addDiscrepancy(
        discrepancies,
        'MAPPING_DANGLING_BEFORE',
        'before',
        rowPath,
        `mapping 条目 ${row.ref} 在恢复前快照中不存在对应对象或文件。`,
        row.ref,
      )
    } else if (!beforeIdx.duplicateRefs.has(row.ref) && beforeEntry.alias !== row.before) {
      addDiscrepancy(
        discrepancies,
        'MAPPING_ALIAS_MISMATCH',
        'before',
        `${rowPath}.before`,
        `mapping 中 ${row.ref} 的 before 别名 ${row.before} 与恢复前快照实际别名 ${beforeEntry.alias} 不一致。`,
        row.ref,
      )
    }

    const afterEntry = afterIdx.byRef.get(row.ref)
    if (!afterEntry) {
      addDiscrepancy(
        discrepancies,
        'MAPPING_DANGLING_AFTER',
        'after',
        rowPath,
        `mapping 条目 ${row.ref} 在恢复后快照中不存在对应对象或文件。`,
        row.ref,
      )
    } else if (!afterIdx.duplicateRefs.has(row.ref) && afterEntry.alias !== row.after) {
      addDiscrepancy(
        discrepancies,
        'MAPPING_ALIAS_MISMATCH',
        'after',
        `${rowPath}.after`,
        `mapping 中 ${row.ref} 的 after 别名 ${row.after} 与恢复后快照实际别名 ${afterEntry.alias} 不一致。`,
        row.ref,
      )
    }
  }

  for (const ref of Array.from(beforeIdx.byRef.keys()).sort()) {
    if (!seenMappingRef.has(ref)) {
      const entry = beforeIdx.byRef.get(ref)!
      addDiscrepancy(
        discrepancies,
        'UNMAPPED_ENTITY',
        'before',
        entry.path,
        `恢复前快照中的 ${entry.category === 'object' ? '对象' : '文件'} ${ref} 缺少 mapping 映射项。`,
        ref,
      )
    }
  }

  for (const ref of Array.from(afterIdx.byRef.keys()).sort()) {
    if (!seenMappingRef.has(ref)) {
      const entry = afterIdx.byRef.get(ref)!
      addDiscrepancy(
        discrepancies,
        'UNMAPPED_ENTITY',
        'after',
        entry.path,
        `恢复后快照中的 ${entry.category === 'object' ? '对象' : '文件'} ${ref} 缺少 mapping 映射项。`,
        ref,
      )
    }
  }

  // 4. Cross-side Objects, Versions & Files parity by stable ref (deterministic sorted order)
  const allRefs = Array.from(new Set([...beforeIdx.byRef.keys(), ...afterIdx.byRef.keys()])).sort()
  for (const ref of allRefs) {
    const beforeEntry = beforeIdx.byRef.get(ref)
    const afterEntry = afterIdx.byRef.get(ref)

    if (beforeEntry && !afterEntry) {
      if (beforeEntry.category === 'object') {
        addDiscrepancy(
          discrepancies,
          'OBJECT_MISSING_AFTER',
          'pair',
          '$.after.objects',
          `恢复后缺失对象 ${ref}（kind=${beforeEntry.entity.kind}）。`,
          ref,
        )
      } else {
        addDiscrepancy(
          discrepancies,
          'FILE_MISSING_AFTER',
          'pair',
          '$.after.files',
          `恢复后缺失托管文件 ${ref}（bytes=${beforeEntry.file.bytes}）。`,
          ref,
        )
      }
      continue
    }

    if (!beforeEntry && afterEntry) {
      if (afterEntry.category === 'object') {
        addDiscrepancy(
          discrepancies,
          'OBJECT_UNEXPECTED_AFTER',
          'pair',
          afterEntry.path,
          `恢复后出现恢复前不存在的额外对象 ${ref}（kind=${afterEntry.entity.kind}）。`,
          ref,
        )
      } else {
        addDiscrepancy(
          discrepancies,
          'FILE_UNEXPECTED_AFTER',
          'pair',
          afterEntry.path,
          `恢复后出现恢复前不存在的额外文件 ${ref}（bytes=${afterEntry.file.bytes}）。`,
          ref,
        )
      }
      continue
    }

    if (!beforeEntry || !afterEntry) continue

    if (beforeEntry.category !== afterEntry.category) {
      addDiscrepancy(
        discrepancies,
        'ENTITY_CATEGORY_MISMATCH',
        'pair',
        afterEntry.path,
        `稳定引用 ${ref} 类别发生变化：before=${beforeEntry.category}，after=${afterEntry.category}。`,
        ref,
      )
      continue
    }

    if (beforeEntry.category === 'object' && afterEntry.category === 'object') {
      const bObj = beforeEntry.entity
      const aObj = afterEntry.entity

      if (bObj.kind !== aObj.kind) {
        addDiscrepancy(
          discrepancies,
          'OBJECT_KIND_MISMATCH',
          'pair',
          `${afterEntry.path}.kind`,
          `对象 ${ref} 类型发生变化：before=${bObj.kind}，after=${aObj.kind}。`,
          ref,
        )
      }

      if (bObj.current !== aObj.current) {
        addDiscrepancy(
          discrepancies,
          'OBJECT_CURRENT_MISMATCH',
          'pair',
          `${afterEntry.path}.current`,
          `对象 ${ref} 当前版本号变化：before=v${bObj.current}，after=v${aObj.current}。`,
          ref,
        )
      }

      const allVersions = Array.from(
        new Set([...beforeEntry.versionsByNumber.keys(), ...afterEntry.versionsByNumber.keys()]),
      ).sort((a, b) => a - b)

      for (const verNum of allVersions) {
        const bVer = beforeEntry.versionsByNumber.get(verNum)
        const aVer = afterEntry.versionsByNumber.get(verNum)

        if (bVer && !aVer) {
          addDiscrepancy(
            discrepancies,
            'OBJECT_VERSION_MISSING',
            'pair',
            `${afterEntry.path}.versions`,
            `对象 ${ref} 恢复后缺失版本 v${verNum}。`,
            ref,
          )
        } else if (!bVer && aVer) {
          addDiscrepancy(
            discrepancies,
            'OBJECT_VERSION_UNEXPECTED',
            'pair',
            `${afterEntry.path}.versions[${aVer.index}]`,
            `对象 ${ref} 恢复后出现恢复前不存在的额外版本 v${verNum}。`,
            ref,
          )
        } else if (bVer && aVer && bVer.sha256 !== aVer.sha256) {
          addDiscrepancy(
            discrepancies,
            'OBJECT_VERSION_DIGEST_MISMATCH',
            'pair',
            `${afterEntry.path}.versions[${aVer.index}].sha256`,
            `对象 ${ref} 版本 v${verNum} 的规范载荷 SHA-256 摘要不一致。`,
            ref,
          )
        }
      }
    } else if (beforeEntry.category === 'file' && afterEntry.category === 'file') {
      const bFile = beforeEntry.file
      const aFile = afterEntry.file

      if (bFile.bytes !== aFile.bytes) {
        addDiscrepancy(
          discrepancies,
          'FILE_BYTES_MISMATCH',
          'pair',
          `${afterEntry.path}.bytes`,
          `文件 ${ref} 字节长度不一致：before=${bFile.bytes}，after=${aFile.bytes}。`,
          ref,
        )
      }

      if (bFile.sha256 !== aFile.sha256) {
        addDiscrepancy(
          discrepancies,
          'FILE_DIGEST_MISMATCH',
          'pair',
          `${afterEntry.path}.sha256`,
          `文件 ${ref} 原始内容 SHA-256 摘要不一致。`,
          ref,
        )
      }
    }
  }

  // 5. Cross-side canonical remapped links multiset parity (missing first, then unexpected)
  const allLinkKeys = Array.from(
    new Set([...beforeIdx.canonicalLinks.keys(), ...afterIdx.canonicalLinks.keys()]),
  ).sort()

  for (const key of allLinkKeys) {
    const bLink = beforeIdx.canonicalLinks.get(key)
    const aLink = afterIdx.canonicalLinks.get(key)
    const bCount = bLink?.count ?? 0
    const aCount = aLink?.count ?? 0

    if (bCount > aCount && bLink) {
      addDiscrepancy(
        discrepancies,
        'LINK_MISSING_AFTER',
        'pair',
        '$.after.links',
        `恢复后缺失关系 ${bLink.description}（恢复前 ${bCount} 条，恢复后 ${aCount} 条）。`,
        bLink.sampleFromRef,
      )
    }
  }

  for (const key of allLinkKeys) {
    const bLink = beforeIdx.canonicalLinks.get(key)
    const aLink = afterIdx.canonicalLinks.get(key)
    const bCount = bLink?.count ?? 0
    const aCount = aLink?.count ?? 0

    if (aCount > bCount && aLink) {
      addDiscrepancy(
        discrepancies,
        'LINK_UNEXPECTED_AFTER',
        'pair',
        '$.after.links',
        `恢复后出现多余关系 ${aLink.description}（恢复前 ${bCount} 条，恢复后 ${aCount} 条）。`,
        aLink.sampleFromRef,
      )
    }
  }

  // 6. Cross-side canonical external reference set parity (missing first, then unexpected)
  const allExtKeys = Array.from(
    new Set([...beforeIdx.canonicalExternal.keys(), ...afterIdx.canonicalExternal.keys()]),
  ).sort()

  for (const key of allExtKeys) {
    const bExt = beforeIdx.canonicalExternal.get(key)
    const aExt = afterIdx.canonicalExternal.get(key)

    if (bExt && !aExt) {
      addDiscrepancy(
        discrepancies,
        'EXTERNAL_MISSING_AFTER',
        'pair',
        '$.after.external',
        `恢复后缺失外链来源登记 ${bExt.sourceRef}@v${bExt.version}。`,
        bExt.sourceRef,
      )
    }
  }

  for (const key of allExtKeys) {
    const bExt = beforeIdx.canonicalExternal.get(key)
    const aExt = afterIdx.canonicalExternal.get(key)

    if (!bExt && aExt) {
      addDiscrepancy(
        discrepancies,
        'EXTERNAL_UNEXPECTED_AFTER',
        'pair',
        '$.after.external',
        `恢复后出现恢复前不存在的外链来源登记 ${aExt.sourceRef}@v${aExt.version}。`,
        aExt.sourceRef,
      )
    }
  }

  const ok = discrepancies.length === 0
  return {
    status: ok ? 'reconciled' : 'discrepancy',
    ok,
    exitCode: ok ? 0 : 1,
    format: EXPECTED_EVIDENCE_FORMAT,
    validationIssues: [],
    summary: {
      beforeCounts: copyCounts(before.counts),
      afterCounts: copyCounts(after.counts),
      mappedRefs: seenMappingRef.size,
      discrepancyCount: discrepancies.length,
    },
    discrepancies,
  }
}

export function reconcileRestoreEvidence(raw: unknown): ReconciliationReport {
  const validated = validateRestoreEvidence(raw)
  if (!validated.ok) {
    return createInvalidReport(validated.issues)
  }
  return reconcileValidatedEvidence(validated.evidence)
}

export function reconcileEvidenceJson(rawText: string): ReconciliationReport {
  const parsed = parseEvidenceJson(rawText)
  if (!parsed.ok) {
    return createInvalidReport(parsed.issues)
  }
  return reconcileRestoreEvidence(parsed.value)
}

export function reconcileEvidenceBytes(bytes: Uint8Array): ReconciliationReport {
  const parsed = parseEvidenceBytes(bytes)
  if (!parsed.ok) {
    return createInvalidReport(parsed.issues)
  }
  return reconcileRestoreEvidence(parsed.value)
}

export function formatReconciliationReport(report: ReconciliationReport): string {
  if (report.status === 'invalid') {
    const shown = report.validationIssues.slice(0, MAX_REPORT_LINES)
    const lines = [
      `A13 恢复证据校验失败（共 ${report.validationIssues.length} 项输入错误，退出码 2）`,
      ...shown.map((issue) => `  - ${issue.code} @ ${issue.path}: ${issue.message}`),
    ]
    if (report.validationIssues.length > MAX_REPORT_LINES) {
      lines.push(`  … 另有 ${report.validationIssues.length - MAX_REPORT_LINES} 项校验错误未展开`)
    }
    return lines.join('\n')
  }

  const { summary } = report
  const b = summary.beforeCounts
  const a = summary.afterCounts
  const header =
    `A13 恢复结果只读对账：${report.ok ? '通过（无差异）' : `发现 ${summary.discrepancyCount} 项差异`}\n` +
    `  格式：${report.format} | 映射稳定引用：${summary.mappedRefs}\n` +
    `  对象：${b.objects} -> ${a.objects} | 版本：${b.versions} -> ${a.versions} | 文件：${b.files} -> ${a.files} | 关系：${b.links} -> ${a.links} | 外链：${b.external} -> ${a.external}`

  if (report.ok) {
    return header
  }

  const shown = report.discrepancies.slice(0, MAX_REPORT_LINES)
  const lines = [
    header,
    ...shown.map((item) => {
      const refTag = item.ref ? ` (${item.ref})` : ''
      return `  - [${item.side}] ${item.code} @ ${item.path}${refTag}: ${item.message}`
    }),
  ]
  if (report.discrepancies.length > MAX_REPORT_LINES) {
    lines.push(`  … 另有 ${report.discrepancies.length - MAX_REPORT_LINES} 项差异未展开`)
  }
  return lines.join('\n')
}
