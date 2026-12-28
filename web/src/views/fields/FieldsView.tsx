import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { Dialog, PlusIcon, SaveStatus } from '../../ui/index.ts'
import { RecordDetailView } from '../detail/index.ts'
import {
  DATETIME_PRECISION_OPTIONS,
  FIELD_INPUT_KINDS,
  FIELD_KIND_LABELS,
  MANDATORY_CLEARED_ITEMS,
  MISSING_HISTORICAL_DEFINITION_VERSION_ID,
  REFERENCE_TYPE_LABELS,
  SCALAR_FIELD_INPUT_KINDS,
  buildCopyAsPlanPayload,
  buildFieldsContextIdentity,
  buildFieldsSavePayload,
  cloneSourceRef,
  computeArchiveCompleteness,
  computeTemplateDiff,
  createClientOperationId,
  createEmptyFieldValue,
  createEmptyScalarValue,
  createEmptyTableRow,
  createInitialFieldsDraft,
  createNullRecord,
  deleteNullRecordKey,
  detectSameLabelConflicts,
  findForbiddenUnicode,
  formatOccurredDisplay,
  generateUniqueTableRowId,
  getFieldDefinitionMismatchIssues,
  getOwnRecordValue,
  isFieldValueBlank,
  isScalarFieldKind,
  isZeroQuantityString,
  mapFieldsError,
  moveFieldKey,
  normalizeLabelForComparison,
  setNullRecordValue,
  validateFieldDefinition,
  validateFieldsDraft,
} from './fields-state.ts'
import type {
  DraftFieldEntry,
  FieldChoiceOption,
  FieldDefinition,
  FieldInputKind,
  FieldValue,
  FieldsDraftState,
  FieldsValidationIssue,
  Occurred,
  ReferenceItem,
  ReferenceTargetType,
  ScalarFieldInputKind,
  ScalarFieldValue,
  SourceRef,
  TableColumnDefinition,
  TemplateFieldDiffKind,
  FieldsViewProps,
} from './types.ts'
import styles from './fields.module.css'

type TempColumnDraft = {
  id: string
  label: string
  kind: ScalarFieldInputKind
  unit: string
}

type CustomReferenceDraft = {
  refId: string
  label: string
  refType: ReferenceTargetType
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function formatDiffChangeKind(kind: TemplateFieldDiffKind): string {
  switch (kind) {
    case 'unit_changed':
      return '单位变更'
    case 'label_changed':
      return '显示名变更'
    case 'kind_changed':
      return '输入类型变更'
    case 'version_changed':
      return '字段版本升级'
    case 'added_in_latest':
      return '新版新增字段'
    case 'removed_in_latest':
      return '新版移除字段'
  }
}

function parseOptionLines(raw: string): FieldChoiceOption[] {
  const tokens = raw
    .split(/[\n,，]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const seen = new Set<string>()
  const result: FieldChoiceOption[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const label = tokens[i]
    if (!label || seen.has(label)) continue
    seen.add(label)
    result.push({ value: `opt_${i + 1}`, label })
  }
  return result
}

function formatSourceRefShort(ref: SourceRef, index: number): string {
  const shortId = ref.sourceId.slice(0, 8)
  if (!ref.locator) return `证据 #${index + 1} (${shortId} · v${ref.version})`
  switch (ref.locator.kind) {
    case 'page':
      return `证据 #${index + 1} (第 ${ref.locator.page} 页)`
    case 'region':
      return `证据 #${index + 1} (第 ${ref.locator.page} 页选区)`
    case 'text':
      return `证据 #${index + 1} (文本 ${ref.locator.start}-${ref.locator.end})`
    case 'cell':
      return `证据 #${index + 1} (${ref.locator.sheet} R${ref.locator.row}C${ref.locator.column})`
  }
}

function parseRowIdSuffix(fieldKey: string, rowId: string): number | null {
  const escaped = fieldKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^row-${escaped}-(\\d+)$`).exec(rowId.trim())
  if (!match || match[1] === undefined) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed < Number.MAX_SAFE_INTEGER
    ? parsed
    : null
}

function shiftIndexedRecord<T>(
  prev: Readonly<Record<string, T>>,
  fieldKey: string,
  removedRowIndex: number,
): Record<string, T> {
  const prefix = `${fieldKey}::`
  const next = createNullRecord<T>()
  for (const [key, val] of Object.entries(prev)) {
    if (!key.startsWith(prefix)) {
      next[key] = val
      continue
    }
    const rest = key.slice(prefix.length)
    const sepIdx = rest.indexOf('::')
    if (sepIdx === -1) {
      next[key] = val
      continue
    }
    const idxNum = Number.parseInt(rest.slice(0, sepIdx), 10)
    const colPart = rest.slice(sepIdx + 2)
    if (!Number.isSafeInteger(idxNum)) {
      next[key] = val
      continue
    }
    if (idxNum === removedRowIndex) continue
    const targetIdx = idxNum > removedRowIndex ? idxNum - 1 : idxNum
    next[`${fieldKey}::${targetIdx}::${colPart}`] = val
  }
  return next
}

function clearFieldPrefixRecord<T>(
  prev: Readonly<Record<string, T>>,
  fieldKey: string,
): Record<string, T> {
  const prefix = `${fieldKey}::`
  const next = createNullRecord<T>()
  for (const [key, val] of Object.entries(prev)) {
    if (key.startsWith(prefix)) continue
    next[key] = val
  }
  return next
}

function shiftIndexedCellCache(
  map: Map<string, Map<string, ReferenceItem>>,
  fieldKey: string,
  removedRowIndex: number,
): void {
  const prefix = `cell::${fieldKey}::`
  const updates: Array<[string, Map<string, ReferenceItem>]> = []
  const toDelete: string[] = []
  for (const [key, val] of map.entries()) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    const sepIdx = rest.indexOf('::')
    if (sepIdx === -1) continue
    const idxNum = Number.parseInt(rest.slice(0, sepIdx), 10)
    const colPart = rest.slice(sepIdx + 2)
    if (!Number.isSafeInteger(idxNum)) continue
    toDelete.push(key)
    if (idxNum === removedRowIndex) continue
    const targetIdx = idxNum > removedRowIndex ? idxNum - 1 : idxNum
    updates.push([`cell::${fieldKey}::${targetIdx}::${colPart}`, val])
  }
  for (const key of toDelete) {
    map.delete(key)
  }
  for (const [key, val] of updates) {
    map.set(key, val)
  }
}

function formatPreservedFieldValue(value: FieldValue): string {
  switch (value.kind) {
    case 'text':
      return value.value !== null && value.value.length > 0 ? value.value : '（空白）'
    case 'quantity':
      if (value.raw !== null && value.raw.length > 0) {
        return value.unit !== undefined && value.unit.length > 0
          ? `${value.raw} ${value.unit}`
          : value.raw
      }
      return value.unit !== undefined && value.unit.length > 0
        ? `（空白，单位 ${value.unit}）`
        : '（空白）'
    case 'datetime':
      return formatOccurredDisplay(value.value)
    case 'single':
      return value.value !== null && value.value.length > 0 ? value.value : '（空白）'
    case 'multiple':
      return value.values.length > 0 ? value.values.join('、') : '（空白）'
    case 'reference':
      return value.refs.length > 0
        ? value.refs
            .map((ref) => `${REFERENCE_TYPE_LABELS[ref.refType]}：${ref.label} (${ref.refId})`)
            .join('；')
        : '（空白）'
    case 'table':
      return value.rows.length > 0
        ? `共 ${value.rows.length} 行数据（${value.rows.map((r, i) => `#${i + 1}[${r.rowId}]`).join(', ')}）`
        : '（空表，0 行）'
  }
}

export function FieldsView({
  recordId,
  contextKey,
  displayCode,
  title,
  pinnedTemplate,
  latestTemplate = null,
  entries,
  temporaryFields = [],
  historicalDefinitions = [],
  copyPlanSource,
  detailProps,
  saveState,
  offline = false,
  readOnly = false,
  onSaveFields,
  onCopyAsPlan,
  onInspectEvidence,
  onArchiveCheck,
  onRetrySync,
}: FieldsViewProps) {
  const baseId = useId()
  const fieldsHeadingId = `${baseId}-fields-heading`
  const fieldsListHeadingId = `${baseId}-fields-list-heading`
  const detailHeadingId = `${baseId}-detail-heading`

  const contextIdentity = buildFieldsContextIdentity(
    contextKey,
    recordId,
    pinnedTemplate.templateId,
    pinnedTemplate.version,
  )

  const [trackedIdentity, setTrackedIdentity] = useState(contextIdentity)
  const [contextEpoch, setContextEpoch] = useState(1)
  const [draft, setDraft] = useState<FieldsDraftState>(() =>
    createInitialFieldsDraft(pinnedTemplate, entries, temporaryFields, historicalDefinitions),
  )
  const [validationIssues, setValidationIssues] = useState<readonly FieldsValidationIssue[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [liveStatus, setLiveStatus] = useState('')
  const [detailExpanded, setDetailExpanded] = useState(true)

  // Custom reference inline drafts keyed by fieldKey (null-prototype to guard prototype keys)
  const [customRefDrafts, setCustomRefDrafts] = useState<
    Readonly<Record<string, CustomReferenceDraft>>
  >(() => createNullRecord<CustomReferenceDraft>())

  // Per-cell table reference editing drafts keyed by `${fieldKey}::${rowIndex}::${columnKey}`
  const [tableRefTextDrafts, setTableRefTextDrafts] = useState<Readonly<Record<string, string>>>(
    () => createNullRecord<string>(),
  )
  const [tableRefNewTypes, setTableRefNewTypes] = useState<
    Readonly<Record<string, ReferenceTargetType>>
  >(() => createNullRecord<ReferenceTargetType>())

  // Temporary ad-hoc field dialog state
  const [tempDialogOpen, setTempDialogOpen] = useState(false)
  const [tempLabel, setTempLabel] = useState('')
  const [tempKind, setTempKind] = useState<FieldInputKind>('text')
  const [tempUnit, setTempUnit] = useState('')
  const [tempSubject, setTempSubject] = useState('')
  const [tempMeaning, setTempMeaning] = useState('')
  const [tempOptionsText, setTempOptionsText] = useState('选项 A\n选项 B')
  const [tempColumns, setTempColumns] = useState<readonly TempColumnDraft[]>([
    { id: 'col-1', label: '测点编号', kind: 'text', unit: '' },
    { id: 'col-2', label: '读数', kind: 'quantity', unit: '' },
  ])
  const [tempDialogError, setTempDialogError] = useState<string | null>(null)

  // Copy as new plan dialog state
  const [copyDialogOpen, setCopyDialogOpen] = useState(false)
  const [copyTitle, setCopyTitle] = useState('')
  const [copySelectedFieldKeys, setCopySelectedFieldKeys] = useState<readonly string[]>([])
  const [copySelectedStepIds, setCopySelectedStepIds] = useState<readonly string[]>([])
  const [copySelectedConditionIds, setCopySelectedConditionIds] = useState<readonly string[]>([])
  const [copyError, setCopyError] = useState<string | null>(null)
  const [copyNotice, setCopyNotice] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)

  // Concurrency, lifecycle & safety refs
  const readOnlyRef = useRef(readOnly)
  readOnlyRef.current = readOnly
  const offlineRef = useRef(offline)
  offlineRef.current = offline
  const activeEpochRef = useRef(contextEpoch)
  activeEpochRef.current = contextEpoch

  const requestSeqRef = useRef(0)
  const saveOpIdRef = useRef<string>(createClientOperationId())
  const copyOpIdRef = useRef<string>(createClientOperationId())
  const savingInFlightRef = useRef<{ active: boolean; epoch: number }>({ active: false, epoch: 1 })
  const copyingInFlightRef = useRef<{ active: boolean; epoch: number }>({ active: false, epoch: 1 })
  const tempSeqRef = useRef(1)
  const tableRowSeqMapRef = useRef<Map<string, number>>(new Map())
  const runtimeTableKnownRefsRef = useRef<Map<string, Map<string, ReferenceItem>>>(new Map())
  const isMountedRef = useRef(true)

  const addTempBtnRef = useRef<HTMLButtonElement>(null)
  const copyPlanBtnRef = useRef<HTMLButtonElement>(null)
  const tempLabelInputRef = useRef<HTMLInputElement>(null)
  const copyTitleInputRef = useRef<HTMLInputElement>(null)
  const validationSummaryRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  // Reset full draft state cleanly whenever contextKey / recordId / pinnedTemplate changes.
  if (trackedIdentity !== contextIdentity) {
    setTrackedIdentity(contextIdentity)
    setContextEpoch((prev) => prev + 1)
    setDraft(
      createInitialFieldsDraft(pinnedTemplate, entries, temporaryFields, historicalDefinitions),
    )
    setValidationIssues([])
    setSaveError(null)
    setSaveNotice(null)
    setSaving(false)
    setLiveStatus('')
    setCustomRefDrafts(createNullRecord<CustomReferenceDraft>())
    setTableRefTextDrafts(createNullRecord<string>())
    setTableRefNewTypes(createNullRecord<ReferenceTargetType>())
    setTempDialogOpen(false)
    setTempDialogError(null)
    setCopyDialogOpen(false)
    setCopyError(null)
    setCopyNotice(null)
    setCopying(false)
  }

  useEffect(() => {
    requestSeqRef.current += 1
    savingInFlightRef.current = { active: false, epoch: contextEpoch }
    copyingInFlightRef.current = { active: false, epoch: contextEpoch }
    saveOpIdRef.current = createClientOperationId()
    copyOpIdRef.current = createClientOperationId()
    tableRowSeqMapRef.current = new Map()
    runtimeTableKnownRefsRef.current = new Map()
  }, [contextEpoch])

  const isMutationLocked = readOnly || offline || saving || copying
  const isTextInputDisabled = offline || saving || copying

  const isInFlightMutation = () =>
    (savingInFlightRef.current.active &&
      savingInFlightRef.current.epoch === activeEpochRef.current) ||
    (copyingInFlightRef.current.active &&
      copyingInFlightRef.current.epoch === activeEpochRef.current)

  const isMutationBlockedNow = () =>
    readOnlyRef.current || offlineRef.current || isInFlightMutation()

  const defByKey = useMemo(() => {
    const map = new Map<string, FieldDefinition>()
    for (const def of draft.definitions) {
      map.set(def.fieldKey, def)
    }
    return map
  }, [draft.definitions])

  const templateDiff = useMemo(
    () => computeTemplateDiff(pinnedTemplate, latestTemplate),
    [pinnedTemplate, latestTemplate],
  )

  const sameLabelGroups = useMemo(
    () => detectSameLabelConflicts(draft.definitions),
    [draft.definitions],
  )

  const sameLabelKeySet = useMemo(() => {
    const set = new Set<string>()
    for (const group of sameLabelGroups) {
      for (const def of group.fields) {
        set.add(def.fieldKey)
      }
    }
    return set
  }, [sameLabelGroups])

  const archiveCompleteness = useMemo(
    () => computeArchiveCompleteness(draft.definitions, draft.entriesByKey),
    [draft.definitions, draft.entriesByKey],
  )

  const visibleOrderedKeys = useMemo(
    () => draft.order.filter((key) => getOwnRecordValue(draft.entriesByKey, key)?.visible !== false),
    [draft.order, draft.entriesByKey],
  )

  const hiddenOrderedKeys = useMemo(
    () => draft.order.filter((key) => getOwnRecordValue(draft.entriesByKey, key)?.visible === false),
    [draft.order, draft.entriesByKey],
  )

  const comparisonCount = useMemo(
    () =>
      draft.order.filter((key) => getOwnRecordValue(draft.entriesByKey, key)?.compareColumn === true)
        .length,
    [draft.order, draft.entriesByKey],
  )

  const issuesByField = useMemo(() => {
    const map = new Map<string, FieldsValidationIssue[]>()
    for (const issue of validationIssues) {
      const existing = map.get(issue.fieldKey)
      if (existing) {
        existing.push(issue)
      } else {
        map.set(issue.fieldKey, [issue])
      }
    }
    return map
  }, [validationIssues])

  const duplicateDefKeySet = useMemo(
    () => new Set(draft.duplicateDefinitionKeys ?? []),
    [draft.duplicateDefinitionKeys],
  )

  const hasPinnedTemplateDuplicateKeys = useMemo(() => {
    const seen = new Set<string>()
    for (const def of pinnedTemplate.fields) {
      if (seen.has(def.fieldKey)) return true
      seen.add(def.fieldKey)
    }
    return false
  }, [pinnedTemplate.fields])

  const isFieldLockedInDraft = (
    state: FieldsDraftState,
    fieldDef: FieldDefinition,
    fieldEntry: DraftFieldEntry,
  ): boolean =>
    getFieldDefinitionMismatchIssues(fieldDef, fieldEntry).length > 0 ||
    Boolean(state.duplicateDefinitionKeys?.includes(fieldDef.fieldKey))

  const mismatchIssuesByField = useMemo(() => {
    const map = new Map<string, readonly FieldsValidationIssue[]>()
    for (const def of draft.definitions) {
      const entry = getOwnRecordValue(draft.entriesByKey, def.fieldKey)
      if (!entry) continue
      const issues: FieldsValidationIssue[] = [...getFieldDefinitionMismatchIssues(def, entry)]
      if (duplicateDefKeySet.has(def.fieldKey)) {
        issues.push({
          fieldKey: def.fieldKey,
          code: 'DUPLICATE_FIELD_DEFINITION_KEY',
          message: `模板或临时字段定义中存在重复字段键「${def.label}」（${def.fieldKey}），已锁定只读并阻止提交，禁止静默覆盖字段定义。`,
        })
      }
      if (issues.length > 0) {
        map.set(def.fieldKey, issues)
      }
    }
    return map
  }, [draft.definitions, draft.entriesByKey, duplicateDefKeySet])

  const initialTableKnownRefs = useMemo(() => {
    const byCol = new Map<string, Map<string, ReferenceItem>>()
    const upsert = (colCacheKey: string, item: ReferenceItem) => {
      let map = byCol.get(colCacheKey)
      if (!map) {
        map = new Map<string, ReferenceItem>()
        byCol.set(colCacheKey, map)
      }
      if (!map.has(item.refId)) {
        map.set(item.refId, {
          refId: item.refId,
          label: item.label,
          refType: item.refType,
        })
      }
    }
    for (const entry of entries) {
      if (entry.value.kind !== 'table') continue
      for (const row of entry.value.rows) {
        for (const [colKey, cell] of Object.entries(row.cells)) {
          if (cell.kind !== 'reference') continue
          const colCacheKey = `${entry.fieldKey}::${colKey}`
          for (const ref of cell.refs) {
            upsert(colCacheKey, ref)
          }
        }
      }
    }
    for (const def of draft.definitions) {
      if (def.kind !== 'table' || !def.columns) continue
      for (const col of def.columns) {
        if (col.kind !== 'reference' || !col.referenceTargets) continue
        const colCacheKey = `${def.fieldKey}::${col.columnKey}`
        for (const target of col.referenceTargets) {
          upsert(colCacheKey, {
            refId: target.refId,
            label: target.label,
            refType: target.refType,
          })
        }
      }
    }
    return byCol
  }, [entries, draft.definitions])

  const recordKnownTableRefs = (
    cellCacheKey: string,
    colCacheKey: string,
    refs: readonly ReferenceItem[],
  ) => {
    for (const cacheKey of [cellCacheKey, colCacheKey]) {
      let map = runtimeTableKnownRefsRef.current.get(cacheKey)
      if (!map) {
        map = new Map<string, ReferenceItem>()
        runtimeTableKnownRefsRef.current.set(cacheKey, map)
      }
      for (const ref of refs) {
        map.set(ref.refId, {
          refId: ref.refId,
          label: ref.label,
          refType: ref.refType,
        })
      }
    }
  }

  const rotateSaveOpId = () => {
    saveOpIdRef.current = createClientOperationId()
  }

  const rotateCopyOpId = () => {
    copyOpIdRef.current = createClientOperationId()
  }

  const updateFieldEntry = (
    fieldKey: string,
    updater: (
      prev: DraftFieldEntry,
      def: FieldDefinition,
      state: FieldsDraftState,
    ) => DraftFieldEntry,
  ) => {
    if (isMutationBlockedNow()) return
    rotateSaveOpId()
    setSaveError(null)
    setSaveNotice(null)
    setValidationIssues((prev) => prev.filter((issue) => issue.fieldKey !== fieldKey))
    setDraft((prev) => {
      const def = prev.definitions.find((item) => item.fieldKey === fieldKey)
      const current = getOwnRecordValue(prev.entriesByKey, fieldKey)
      if (!def || !current) return prev
      const nextEntry = updater(current, def, prev)
      if (nextEntry === current) return prev
      return {
        ...prev,
        entriesByKey: setNullRecordValue(prev.entriesByKey, fieldKey, nextEntry),
      }
    })
  }

  const setFieldValue = (fieldKey: string, nextValue: FieldValue) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      const blank = isFieldValueBlank(nextValue)
      return {
        ...prev,
        value: nextValue,
        blankDisposition: blank ? 'kept_blank' : 'filled',
      }
    })
  }

  const handleExplicitClear = (fieldKey: string) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    if (def.kind === 'table') {
      setTableRefTextDrafts((prev) => clearFieldPrefixRecord(prev, fieldKey))
      setTableRefNewTypes((prev) => clearFieldPrefixRecord(prev, fieldKey))
    }
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      return {
        ...prev,
        value: createEmptyFieldValue(fieldDef),
        blankDisposition: 'explicitly_cleared',
      }
    })
    setLiveStatus(`已显式清空字段「${def.label}」（将标记为显式清空，而非忽略空白）。`)
  }

  const handleMarkKeptBlank = (fieldKey: string) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    if (def.kind === 'table') {
      setTableRefTextDrafts((prev) => clearFieldPrefixRecord(prev, fieldKey))
      setTableRefNewTypes((prev) => clearFieldPrefixRecord(prev, fieldKey))
    }
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      return {
        ...prev,
        value: createEmptyFieldValue(fieldDef),
        blankDisposition: 'kept_blank',
      }
    })
    setLiveStatus(`字段「${def.label}」已切换为保留空白。`)
  }

  const handleMoveField = (fieldKey: string, direction: 'up' | 'down') => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    rotateSaveOpId()
    setSaveError(null)
    setSaveNotice(null)
    setDraft((prev) => {
      const visibleSet = new Set(
        prev.order.filter((key) => getOwnRecordValue(prev.entriesByKey, key)?.visible !== false),
      )
      const nextOrder = moveFieldKey(prev.order, fieldKey, direction, visibleSet)
      if (nextOrder === prev.order) return prev
      return { ...prev, order: nextOrder }
    })
    if (def) {
      setLiveStatus(`已将字段「${def.label}」${direction === 'up' ? '上移' : '下移'}。`)
    }
  }

  const handleToggleVisible = (fieldKey: string, visible: boolean) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      return { ...prev, visible }
    })
    setLiveStatus(
      visible
        ? `已重新显示字段「${def.label}」（原有数值保持完整）。`
        : `已隐藏字段「${def.label}」（已填内容保留，可随时恢复显示）。`,
    )
  }

  const handleToggleCompare = (fieldKey: string) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    const wasCompared = currentEntry.compareColumn === true
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      return { ...prev, compareColumn: !prev.compareColumn }
    })
    setLiveStatus(
      wasCompared
        ? `已将字段「${def.label}」移出对比列。`
        : `已将字段「${def.label}」加入对比列。`,
    )
  }

  const handleAddTableRow = (fieldKey: string) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (
      !def ||
      def.kind !== 'table' ||
      !def.columns ||
      !currentEntry ||
      currentEntry.value.kind !== 'table' ||
      isFieldLockedInDraft(draft, def, currentEntry)
    ) {
      return
    }
    const prevIssued = tableRowSeqMapRef.current.get(fieldKey) ?? 0
    const seedSeq = prevIssued + 1
    const tentativeRowId = generateUniqueTableRowId(fieldKey, currentEntry.value.rows, seedSeq)
    const parsedSuffix = parseRowIdSuffix(fieldKey, tentativeRowId)
    tableRowSeqMapRef.current.set(fieldKey, Math.max(seedSeq, parsedSuffix ?? seedSeq))

    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table' || !fieldDef.columns) return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      const rowId = generateUniqueTableRowId(fieldKey, prev.value.rows, seedSeq)
      const newRow = createEmptyTableRow(fieldDef.columns, rowId)
      return {
        ...prev,
        value: { kind: 'table', rows: [...prev.value.rows, newRow] },
        blankDisposition: prev.blankDisposition,
      }
    })
    setLiveStatus(`已在「${def.label}」中新增 1 行。`)
  }

  const handleRemoveTableRow = (fieldKey: string, rowIndex: number) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    setTableRefTextDrafts((prev) => shiftIndexedRecord(prev, fieldKey, rowIndex))
    setTableRefNewTypes((prev) => shiftIndexedRecord(prev, fieldKey, rowIndex))
    shiftIndexedCellCache(runtimeTableKnownRefsRef.current, fieldKey, rowIndex)
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table') return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (rowIndex < 0 || rowIndex >= prev.value.rows.length) return prev
      const nextRows = prev.value.rows.filter((_, idx) => idx !== rowIndex)
      const nextVal: FieldValue = { kind: 'table', rows: nextRows }
      return {
        ...prev,
        value: nextVal,
        blankDisposition: isFieldValueBlank(nextVal) ? 'kept_blank' : 'filled',
      }
    })
    setLiveStatus(`已从「${def.label}」删除第 ${rowIndex + 1} 行。`)
  }

  const handleUpdateTableCell = (
    fieldKey: string,
    rowIndex: number,
    columnKey: string,
    nextCellValue: ScalarFieldValue,
  ) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table') return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (rowIndex < 0 || rowIndex >= prev.value.rows.length) return prev
      const nextRows = prev.value.rows.map((row, idx) => {
        if (idx !== rowIndex) return row
        return {
          ...row,
          cells: setNullRecordValue(row.cells, columnKey, nextCellValue),
        }
      })
      const nextVal: FieldValue = { kind: 'table', rows: nextRows }
      return {
        ...prev,
        value: nextVal,
        blankDisposition: isFieldValueBlank(nextVal) ? 'kept_blank' : 'filled',
      }
    })
  }

  const handleTableRefTextChange = (
    fieldKey: string,
    rowIndex: number,
    col: TableColumnDefinition,
    currentRefs: readonly ReferenceItem[],
    rawText: string,
  ) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    const cellStateKey = `${fieldKey}::${rowIndex}::${col.columnKey}`
    const cellCacheKey = `cell::${cellStateKey}`
    const colCacheKey = `${fieldKey}::${col.columnKey}`

    recordKnownTableRefs(cellCacheKey, colCacheKey, currentRefs)
    setTableRefTextDrafts((prev) => setNullRecordValue(prev, cellStateKey, rawText))

    const parts = rawText
      .split(/[,，]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)

    const selectedNewType: ReferenceTargetType =
      getOwnRecordValue(tableRefNewTypes, cellStateKey) ?? 'other'

    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table') return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (rowIndex < 0 || rowIndex >= prev.value.rows.length) return prev
      const targetRow = prev.value.rows[rowIndex]
      if (!targetRow) return prev
      const prevCell = getOwnRecordValue(targetRow.cells, col.columnKey)
      const prevRefs = prevCell && prevCell.kind === 'reference' ? prevCell.refs : currentRefs
      const existingById = new Map(prevRefs.map((ref) => [ref.refId, ref]))
      const seenIds = new Set<string>()
      const nextRefs: ReferenceItem[] = []

      for (const refId of parts) {
        if (seenIds.has(refId)) continue
        seenIds.add(refId)

        const existing = existingById.get(refId)
        if (existing) {
          nextRefs.push({
            refId: existing.refId,
            label: existing.label,
            refType: existing.refType,
          })
          continue
        }

        const cachedCell = runtimeTableKnownRefsRef.current.get(cellCacheKey)?.get(refId)
        if (cachedCell) {
          nextRefs.push({
            refId: cachedCell.refId,
            label: cachedCell.label,
            refType: cachedCell.refType,
          })
          continue
        }

        const cachedCol = runtimeTableKnownRefsRef.current.get(colCacheKey)?.get(refId)
        if (cachedCol) {
          nextRefs.push({
            refId: cachedCol.refId,
            label: cachedCol.label,
            refType: cachedCol.refType,
          })
          continue
        }

        const initialKnown = initialTableKnownRefs.get(colCacheKey)?.get(refId)
        if (initialKnown) {
          nextRefs.push({
            refId: initialKnown.refId,
            label: initialKnown.label,
            refType: initialKnown.refType,
          })
          continue
        }

        const targetMatch = col.referenceTargets?.find((target) => target.refId === refId)
        if (targetMatch) {
          nextRefs.push({
            refId: targetMatch.refId,
            label: targetMatch.label,
            refType: targetMatch.refType,
          })
          continue
        }

        nextRefs.push({
          refId,
          label: refId,
          refType: selectedNewType,
        })
      }

      const nextRows = prev.value.rows.map((row, idx) =>
        idx === rowIndex
          ? {
              ...row,
              cells: setNullRecordValue(row.cells, col.columnKey, {
                kind: 'reference' as const,
                refs: nextRefs,
              }),
            }
          : row,
      )
      const nextVal: FieldValue = { kind: 'table', rows: nextRows }
      return {
        ...prev,
        value: nextVal,
        blankDisposition: isFieldValueBlank(nextVal) ? 'kept_blank' : 'filled',
      }
    })
  }

  const handleTableRefItemTypeChange = (
    fieldKey: string,
    rowIndex: number,
    columnKey: string,
    currentRefs: readonly ReferenceItem[],
    refId: string,
    nextRefType: ReferenceTargetType,
  ) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    const cellStateKey = `${fieldKey}::${rowIndex}::${columnKey}`
    const cellCacheKey = `cell::${cellStateKey}`
    const colCacheKey = `${fieldKey}::${columnKey}`
    const targetRef =
      runtimeTableKnownRefsRef.current.get(cellCacheKey)?.get(refId) ??
      currentRefs.find((ref) => ref.refId === refId)
    if (targetRef) {
      recordKnownTableRefs(cellCacheKey, colCacheKey, [
        { refId: targetRef.refId, label: targetRef.label, refType: nextRefType },
      ])
    }
    setTableRefTextDrafts((prev) => deleteNullRecordKey(prev, cellStateKey))
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table') return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (rowIndex < 0 || rowIndex >= prev.value.rows.length) return prev
      const targetRow = prev.value.rows[rowIndex]
      if (!targetRow) return prev
      const prevCell = getOwnRecordValue(targetRow.cells, columnKey)
      if (!prevCell || prevCell.kind !== 'reference') return prev
      const nextRefs: ReferenceItem[] = prevCell.refs.map((ref) =>
        ref.refId === refId
          ? { refId: ref.refId, label: ref.label, refType: nextRefType }
          : { refId: ref.refId, label: ref.label, refType: ref.refType },
      )
      const nextRows = prev.value.rows.map((row, idx) =>
        idx === rowIndex
          ? {
              ...row,
              cells: setNullRecordValue(row.cells, columnKey, {
                kind: 'reference' as const,
                refs: nextRefs,
              }),
            }
          : row,
      )
      const nextVal: FieldValue = { kind: 'table', rows: nextRows }
      return {
        ...prev,
        value: nextVal,
        blankDisposition: isFieldValueBlank(nextVal) ? 'kept_blank' : 'filled',
      }
    })
  }

  const handleTableRefItemRemove = (
    fieldKey: string,
    rowIndex: number,
    columnKey: string,
    currentRefs: readonly ReferenceItem[],
    refId: string,
  ) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    const cellStateKey = `${fieldKey}::${rowIndex}::${columnKey}`
    const cellCacheKey = `cell::${cellStateKey}`
    const colCacheKey = `${fieldKey}::${columnKey}`
    recordKnownTableRefs(cellCacheKey, colCacheKey, currentRefs)
    setTableRefTextDrafts((prev) => deleteNullRecordKey(prev, cellStateKey))
    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (prev.value.kind !== 'table') return prev
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (rowIndex < 0 || rowIndex >= prev.value.rows.length) return prev
      const targetRow = prev.value.rows[rowIndex]
      if (!targetRow) return prev
      const prevCell = getOwnRecordValue(targetRow.cells, columnKey)
      if (!prevCell || prevCell.kind !== 'reference') return prev
      const nextRefs: ReferenceItem[] = prevCell.refs
        .filter((ref) => ref.refId !== refId)
        .map((ref) => ({ refId: ref.refId, label: ref.label, refType: ref.refType }))
      const nextRows = prev.value.rows.map((row, idx) =>
        idx === rowIndex
          ? {
              ...row,
              cells: setNullRecordValue(row.cells, columnKey, {
                kind: 'reference' as const,
                refs: nextRefs,
              }),
            }
          : row,
      )
      const nextVal: FieldValue = { kind: 'table', rows: nextRows }
      return {
        ...prev,
        value: nextVal,
        blankDisposition: isFieldValueBlank(nextVal) ? 'kept_blank' : 'filled',
      }
    })
  }

  const handleAddCustomReference = (fieldKey: string) => {
    if (isMutationBlockedNow()) return
    const def = defByKey.get(fieldKey)
    const currentEntry = getOwnRecordValue(draft.entriesByKey, fieldKey)
    if (!def || !currentEntry || isFieldLockedInDraft(draft, def, currentEntry)) {
      return
    }
    const currentDraft = getOwnRecordValue(customRefDrafts, fieldKey) ?? {
      refId: '',
      label: '',
      refType: 'sample' as ReferenceTargetType,
    }
    const trimmedId = currentDraft.refId.trim()
    const trimmedLabel = currentDraft.label.trim() || trimmedId
    if (trimmedId.length === 0) return

    updateFieldEntry(fieldKey, (prev, fieldDef, state) => {
      if (isFieldLockedInDraft(state, fieldDef, prev)) return prev
      if (prev.value.kind !== 'reference') return prev
      if (prev.value.refs.some((item) => item.refId === trimmedId)) return prev
      const nextRefs: ReferenceItem[] = [
        ...prev.value.refs,
        { refId: trimmedId, label: trimmedLabel, refType: currentDraft.refType },
      ]
      return {
        ...prev,
        value: { kind: 'reference', refs: nextRefs },
        blankDisposition: 'filled',
      }
    })
    setCustomRefDrafts((prev) =>
      setNullRecordValue(prev, fieldKey, {
        refId: '',
        label: '',
        refType: currentDraft.refType,
      }),
    )
  }

  const handleInspectEvidence = (ref: SourceRef) => {
    onInspectEvidence?.(cloneSourceRef(ref))
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void handleSaveFields()
  }

  const handleSaveFields = async () => {
    if (isMutationBlockedNow()) return

    const issues = validateFieldsDraft(draft)
    if (issues.length > 0) {
      setValidationIssues(issues)
      setSaveError(null)
      setSaveNotice(null)
      setLiveStatus(`发现 ${issues.length} 项字段校验问题，请修正后再保存。`)
      validationSummaryRef.current?.focus()
      return
    }

    setValidationIssues([])
    setSaveError(null)
    setSaveNotice(null)

    const payload = buildFieldsSavePayload({
      clientOperationId: saveOpIdRef.current,
      recordId,
      pinnedTemplate,
      draft,
    })

    if (!onSaveFields) {
      setSaveError('当前未连接结构化字段保存服务，草稿暂无法落盘保存。')
      setLiveStatus('当前未连接保存服务，未执行保存。')
      return
    }

    const capturedEpoch = activeEpochRef.current
    const capturedSeq = requestSeqRef.current + 1
    requestSeqRef.current = capturedSeq
    savingInFlightRef.current = { active: true, epoch: capturedEpoch }
    setSaving(true)

    try {
      const result = onSaveFields(payload)
      if (isPromiseLike(result)) {
        await result
      }
      if (
        !isMountedRef.current ||
        activeEpochRef.current !== capturedEpoch ||
        requestSeqRef.current !== capturedSeq
      ) {
        return
      }
      rotateSaveOpId()
      setSaveNotice(
        archiveCompleteness.isComplete
          ? '结构化字段已保存（满足归档建议完整度）。'
          : `结构化字段已保存（含 ${archiveCompleteness.missingFields.length} 项待补归档建议字段，未阻塞早期保存）。`,
      )
      setLiveStatus('结构化字段保存成功。')
    } catch (err) {
      if (
        !isMountedRef.current ||
        activeEpochRef.current !== capturedEpoch ||
        requestSeqRef.current !== capturedSeq
      ) {
        return
      }
      // Keep saveOpIdRef unchanged on failure so an identical retry reuses clientOperationId!
      const safeMessage = mapFieldsError(err, 'save')
      setSaveError(safeMessage)
      setLiveStatus(safeMessage)
    } finally {
      if (
        isMountedRef.current &&
        activeEpochRef.current === capturedEpoch &&
        requestSeqRef.current === capturedSeq
      ) {
        savingInFlightRef.current = { active: false, epoch: capturedEpoch }
        setSaving(false)
      }
    }
  }

  // Temporary ad-hoc field dialog handlers
  const handleOpenTempDialog = () => {
    if (isMutationBlockedNow()) return
    setTempLabel('')
    setTempKind('text')
    setTempUnit('')
    setTempSubject('')
    setTempMeaning('')
    setTempOptionsText('选项 A\n选项 B')
    setTempColumns([
      { id: 'col-1', label: '测点编号', kind: 'text', unit: '' },
      { id: 'col-2', label: '读数', kind: 'quantity', unit: '' },
    ])
    setTempDialogError(null)
    setTempDialogOpen(true)
  }

  const handleConfirmAddTempField = () => {
    if (isMutationBlockedNow()) return

    const seq = tempSeqRef.current
    const existingKeys = new Set(draft.definitions.map((d) => d.fieldKey))
    let candidateKey = `temp_field_${seq}`
    let bump = seq
    while (existingKeys.has(candidateKey)) {
      bump += 1
      candidateKey = `temp_field_${bump}`
    }

    const parsedOptions =
      tempKind === 'single' || tempKind === 'multiple' ? parseOptionLines(tempOptionsText) : undefined

    const builtColumns: TableColumnDefinition[] | undefined =
      tempKind === 'table'
        ? tempColumns.map((col, idx) => ({
            columnKey: `col_${idx + 1}`,
            columnVersionId: `cv-${candidateKey}-${idx + 1}-v1`,
            version: 1,
            label: col.label.trim(),
            kind: col.kind,
            ...(col.unit.trim().length > 0 ? { unit: col.unit.trim() } : {}),
            ...(col.kind === 'single' || col.kind === 'multiple'
              ? {
                  options: [
                    { value: 'opt_1', label: '正常' },
                    { value: 'opt_2', label: '异常' },
                  ],
                }
              : {}),
          }))
        : undefined

    const newDef: FieldDefinition = {
      fieldKey: candidateKey,
      fieldVersionId: `fv-${candidateKey}-v1`,
      version: 1,
      label: tempLabel.trim(),
      kind: tempKind,
      ...(tempKind === 'quantity' && tempUnit.trim().length > 0
        ? { unit: tempUnit.trim() }
        : {}),
      ...(tempSubject.trim().length > 0 ? { subject: tempSubject.trim() } : {}),
      ...(tempMeaning.trim().length > 0 ? { meaning: tempMeaning.trim() } : {}),
      ...(parsedOptions !== undefined ? { options: parsedOptions } : {}),
      ...(builtColumns !== undefined ? { columns: builtColumns } : {}),
      isTemporary: true,
      showInComparison: false,
      hidden: false,
    }

    const issues = validateFieldDefinition(newDef)
    if (issues.length > 0) {
      setTempDialogError(issues[0]?.message ?? '临时字段定义未通过校验。')
      return
    }

    tempSeqRef.current = bump + 1
    rotateSaveOpId()
    setSaveError(null)
    setSaveNotice(null)
    setDraft((prev) => ({
      ...prev,
      definitions: [...prev.definitions, newDef],
      order: [...prev.order, newDef.fieldKey],
      entriesByKey: setNullRecordValue(prev.entriesByKey, newDef.fieldKey, {
        fieldKey: newDef.fieldKey,
        fieldVersionId: newDef.fieldVersionId,
        version: newDef.version,
        value: createEmptyFieldValue(newDef),
        blankDisposition: 'kept_blank',
        status: 'normal',
        evidenceRefs: [],
        visible: true,
        compareColumn: false,
      }),
    }))
    setTempDialogOpen(false)
    setTempDialogError(null)
    setLiveStatus(`已新增临时字段「${newDef.label}」（独立键 ${newDef.fieldKey}）。`)
  }

  // Copy as new plan dialog handlers
  const availableSteps = copyPlanSource?.steps ?? []
  const availableConditions = copyPlanSource?.proposedConditions ?? []
  const copySourceRecordId = copyPlanSource?.sourceRecordId ?? recordId
  const copySourceDisplayCode = copyPlanSource?.sourceDisplayCode ?? displayCode
  const copySourceTitle = copyPlanSource?.sourceTitle ?? title ?? displayCode ?? '当前记录'

  const handleOpenCopyDialog = () => {
    if (isMutationBlockedNow() || hasPinnedTemplateDuplicateKeys) return
    rotateCopyOpId()
    setCopyTitle(`${copySourceTitle}（新计划）`)
    setCopySelectedFieldKeys(pinnedTemplate.fields.map((def) => def.fieldKey))
    setCopySelectedStepIds(availableSteps.map((step) => step.stepId))
    setCopySelectedConditionIds(availableConditions.map((cond) => cond.id))
    setCopyError(null)
    setCopyDialogOpen(true)
  }

  const handleConfirmCopyAsPlan = async () => {
    if (isMutationBlockedNow()) return

    const built = buildCopyAsPlanPayload({
      clientOperationId: copyOpIdRef.current,
      sourceRecordId: copySourceRecordId,
      sourceDisplayCode: copySourceDisplayCode,
      title: copyTitle,
      pinnedTemplate,
      selectedFieldKeys: copySelectedFieldKeys,
      selectedStepIds: copySelectedStepIds,
      availableSteps,
      selectedConditionIds: copySelectedConditionIds,
      availableConditions,
    })

    if (!built.ok) {
      setCopyError(built.message)
      return
    }

    setCopyError(null)

    if (!onCopyAsPlan) {
      setCopyError('当前未连接复制新计划服务，未生成新计划。')
      setLiveStatus('当前未连接复制新计划服务。')
      return
    }

    const capturedEpoch = activeEpochRef.current
    const capturedSeq = requestSeqRef.current + 1
    requestSeqRef.current = capturedSeq
    copyingInFlightRef.current = { active: true, epoch: capturedEpoch }
    setCopying(true)

    try {
      const result = onCopyAsPlan(built.payload)
      if (isPromiseLike(result)) {
        await result
      }
      if (
        !isMountedRef.current ||
        activeEpochRef.current !== capturedEpoch ||
        requestSeqRef.current !== capturedSeq
      ) {
        return
      }
      rotateCopyOpId()
      setCopyDialogOpen(false)
      setCopyNotice(
        `已生成新实验计划「${built.payload.title}」（状态：planned，计入运行：0，所有实测值、日期、样品与附件均已清空）。`,
      )
      setLiveStatus('已复制为新实验计划。')
    } catch (err) {
      if (
        !isMountedRef.current ||
        activeEpochRef.current !== capturedEpoch ||
        requestSeqRef.current !== capturedSeq
      ) {
        return
      }
      // Keep copyOpIdRef intact on failure so retry sends the same clientOperationId!
      const safeMessage = mapFieldsError(err, 'copy_as_plan')
      setCopyError(safeMessage)
      setLiveStatus(safeMessage)
    } finally {
      if (
        isMountedRef.current &&
        activeEpochRef.current === capturedEpoch &&
        requestSeqRef.current === capturedSeq
      ) {
        copyingInFlightRef.current = { active: false, epoch: capturedEpoch }
        setCopying(false)
      }
    }
  }

  const handleTriggerArchiveCheck = () => {
    onArchiveCheck?.(archiveCompleteness)
    setLiveStatus(
      archiveCompleteness.isComplete
        ? '归档完整度检查通过：所有归档建议字段已填写。'
        : `归档完整度提示：尚有 ${archiveCompleteness.missingFields.length} 项归档建议字段未填写（不阻塞保存）。`,
    )
  }

  const renderMismatchedKindValue = (
    def: FieldDefinition,
    entry: DraftFieldEntry,
    inputId: string,
  ) => (
    <div className={styles.fieldControlStack}>
      <label htmlFor={inputId} className={styles.fieldLabel}>
        {def.label}（历史原值：{FIELD_KIND_LABELS[entry.value.kind]} · 已锁定只读）
      </label>
      <input
        id={inputId}
        name={def.fieldKey}
        type="text"
        data-testid={`field-input-${def.fieldKey}`}
        className={styles.textInput}
        value={formatPreservedFieldValue(entry.value)}
        readOnly
        disabled
      />
    </div>
  )

  const renderScalarInput = (
    def: FieldDefinition,
    entry: DraftFieldEntry,
    inputId: string,
    hasError: boolean,
    isMismatched: boolean,
  ) => {
    const val = entry.value
    const errId = hasError ? `${baseId}-err-${def.fieldKey}` : undefined
    const fieldReadOnly = readOnly || isMismatched
    const fieldTextDisabled = isTextInputDisabled || isMismatched
    const fieldControlDisabled = isMutationLocked || isMismatched

    switch (val.kind) {
      case 'text': {
        return (
          <div className={styles.fieldControlStack}>
            <label htmlFor={inputId} className={styles.fieldLabel}>
              {def.label}
            </label>
            <input
              id={inputId}
              name={def.fieldKey}
              type="text"
              data-testid={`field-input-${def.fieldKey}`}
              className={styles.textInput}
              value={val.value ?? ''}
              readOnly={fieldReadOnly}
              disabled={fieldTextDisabled}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={errId}
              placeholder="留空即保留空白"
              onChange={(e) =>
                setFieldValue(def.fieldKey, {
                  kind: 'text',
                  value: e.target.value.length === 0 ? null : e.target.value,
                })
              }
            />
          </div>
        )
      }

      case 'quantity': {
        const zeroConfirmed = isZeroQuantityString(val.raw)
        const versionMatches =
          !isMismatched &&
          def.fieldVersionId !== MISSING_HISTORICAL_DEFINITION_VERSION_ID &&
          entry.fieldVersionId === def.fieldVersionId &&
          entry.version === def.version
        const displayUnit =
          val.unit !== undefined ? val.unit : versionMatches ? def.unit : undefined
        return (
          <div className={styles.fieldControlStack}>
            <label htmlFor={inputId} className={styles.fieldLabel}>
              {def.label}
              {displayUnit ? `（锁定单位：${displayUnit}）` : ''}
            </label>
            <div className={styles.inputWithUnit}>
              <input
                id={inputId}
                name={def.fieldKey}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                data-testid={`field-input-${def.fieldKey}`}
                className={styles.textInput}
                value={val.raw ?? ''}
                readOnly={fieldReadOnly}
                disabled={fieldTextDisabled}
                aria-invalid={hasError ? 'true' : undefined}
                aria-describedby={errId}
                placeholder="输入精确数值字符串（如 0、0.00、-1.40）"
                onChange={(e) =>
                  setFieldValue(def.fieldKey, {
                    kind: 'quantity',
                    raw: e.target.value.length === 0 ? null : e.target.value,
                    ...(def.unit !== undefined ? { unit: def.unit } : {}),
                  })
                }
              />
              {displayUnit ? <span className={styles.unitTag}>{displayUnit}</span> : null}
            </div>
            {zeroConfirmed ? (
              <p className={styles.sectionHint} data-testid={`field-zero-confirmed-${def.fieldKey}`}>
                已记录有效零值「{val.raw}」（非空白，将原样保留十进制精度）。
              </p>
            ) : null}
          </div>
        )
      }

      case 'datetime': {
        const occ = val.value
        const precId = `${inputId}-precision`
        const dateId = `${inputId}-date`
        const timeId = `${inputId}-time`
        const zoneId = `${inputId}-zone`

        const updateOccurred = (nextOcc: Occurred) => {
          setFieldValue(def.fieldKey, { kind: 'datetime', value: nextOcc })
        }

        return (
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>{def.label}</legend>
            <div className={styles.datetimeGrid}>
              <div className={styles.subField}>
                <label htmlFor={precId} className={styles.subLabel}>
                  时间精度
                </label>
                <select
                  id={precId}
                  name={`${def.fieldKey}_precision`}
                  data-testid={`field-datetime-precision-${def.fieldKey}`}
                  className={styles.selectInput}
                  value={occ.precision}
                  disabled={fieldControlDisabled}
                  aria-invalid={hasError ? 'true' : undefined}
                  aria-describedby={errId}
                  onChange={(e) => {
                    const nextPrecision = e.target.value as Occurred['precision']
                    if (nextPrecision === 'unknown') {
                      updateOccurred({ localDate: null, precision: 'unknown' })
                    } else if (nextPrecision === 'day') {
                      // Day precision NEVER fabricates localTime!
                      updateOccurred({
                        localDate: occ.localDate ?? '',
                        precision: 'day',
                        ...(occ.zone !== undefined ? { zone: occ.zone } : {}),
                      })
                    } else {
                      updateOccurred({
                        localDate: occ.localDate ?? '',
                        localTime: occ.localTime ?? '',
                        precision: nextPrecision,
                        ...(occ.zone !== undefined ? { zone: occ.zone } : {}),
                      })
                    }
                  }}
                >
                  {DATETIME_PRECISION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {occ.precision !== 'unknown' ? (
                <div className={styles.subField}>
                  <label htmlFor={dateId} className={styles.subLabel}>
                    日期（YYYY-MM-DD）
                  </label>
                  <input
                    id={dateId}
                    name={`${def.fieldKey}_date`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    data-testid={`field-datetime-date-${def.fieldKey}`}
                    className={styles.textInput}
                    value={occ.localDate ?? ''}
                    readOnly={fieldReadOnly}
                    disabled={fieldTextDisabled}
                    aria-invalid={hasError ? 'true' : undefined}
                    placeholder="2026-04-12"
                    onChange={(e) =>
                      updateOccurred({
                        ...occ,
                        localDate: e.target.value,
                      })
                    }
                  />
                </div>
              ) : null}

              {occ.precision === 'minute' || occ.precision === 'second' ? (
                <div className={styles.subField}>
                  <label htmlFor={timeId} className={styles.subLabel}>
                    时间（{occ.precision === 'minute' ? 'HH:MM' : 'HH:MM:SS'}）
                  </label>
                  <input
                    id={timeId}
                    name={`${def.fieldKey}_time`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    data-testid={`field-datetime-time-${def.fieldKey}`}
                    className={styles.textInput}
                    value={occ.localTime ?? ''}
                    readOnly={fieldReadOnly}
                    disabled={fieldTextDisabled}
                    aria-invalid={hasError ? 'true' : undefined}
                    placeholder={occ.precision === 'minute' ? '22:15' : '22:15:30'}
                    onChange={(e) =>
                      updateOccurred({
                        ...occ,
                        localTime: e.target.value,
                      })
                    }
                  />
                </div>
              ) : null}

              {occ.precision !== 'unknown' ? (
                <div className={styles.subField}>
                  <label htmlFor={zoneId} className={styles.subLabel}>
                    时区（可选 IANA）
                  </label>
                  <input
                    id={zoneId}
                    name={`${def.fieldKey}_zone`}
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-testid={`field-datetime-zone-${def.fieldKey}`}
                    className={styles.textInput}
                    value={occ.zone ?? ''}
                    readOnly={fieldReadOnly}
                    disabled={fieldTextDisabled}
                    placeholder="Asia/Shanghai"
                    onChange={(e) => {
                      const nextZone = e.target.value
                      if (nextZone.length === 0) {
                        const rest: Occurred = {
                          localDate: occ.localDate,
                          precision: occ.precision,
                          ...(occ.localTime !== undefined ? { localTime: occ.localTime } : {}),
                        }
                        updateOccurred(rest)
                      } else {
                        updateOccurred({ ...occ, zone: nextZone })
                      }
                    }}
                  />
                </div>
              ) : null}
            </div>
            {occ.precision === 'unknown' ? (
              <p className={styles.emptyInline}>日期未记录（unknown，localDate 保持 null，不推断日期）。</p>
            ) : occ.precision === 'day' ? (
              <p className={styles.sectionHint}>精确到日模式：仅保留本地日期，不会自动补写时间。</p>
            ) : null}
          </fieldset>
        )
      }

      case 'single': {
        const options = def.options ?? []
        const useRadio = options.length >= 2 && options.length <= 5
        if (useRadio) {
          const radioName = `${baseId}-radio-${def.fieldKey}`
          return (
            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>{def.label}</legend>
              <div className={styles.choiceGroup}>
                {options.map((opt) => {
                  const optId = `${inputId}-opt-${opt.value}`
                  const isChecked = val.value === opt.value
                  return (
                    <div
                      key={opt.value}
                      className={`${styles.choiceItem} ${isChecked ? styles.choiceItemActive : ''}`}
                    >
                      <input
                        id={optId}
                        type="radio"
                        name={radioName}
                        value={opt.value}
                        checked={isChecked}
                        disabled={fieldControlDisabled}
                        className={styles.nativeChoice}
                        onChange={() =>
                          setFieldValue(def.fieldKey, { kind: 'single', value: opt.value })
                        }
                      />
                      <label htmlFor={optId} className={styles.choiceLabel}>
                        {opt.label}
                      </label>
                    </div>
                  )
                })}
              </div>
            </fieldset>
          )
        }

        return (
          <div className={styles.fieldControlStack}>
            <label htmlFor={inputId} className={styles.fieldLabel}>
              {def.label}
            </label>
            <select
              id={inputId}
              name={def.fieldKey}
              data-testid={`field-input-${def.fieldKey}`}
              className={styles.selectInput}
              value={val.value ?? ''}
              disabled={fieldControlDisabled}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={errId}
              onChange={(e) =>
                setFieldValue(def.fieldKey, {
                  kind: 'single',
                  value: e.target.value.length === 0 ? null : e.target.value,
                })
              }
            >
              <option value="">未选择（保留空白）</option>
              {options.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        )
      }

      case 'multiple': {
        const options = def.options ?? []
        const selectedSet = new Set(val.values)
        return (
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>{def.label}</legend>
            <div className={styles.choiceGroup}>
              {options.map((opt) => {
                const optId = `${inputId}-chk-${opt.value}`
                const isChecked = selectedSet.has(opt.value)
                return (
                  <div
                    key={opt.value}
                    className={`${styles.choiceItem} ${isChecked ? styles.choiceItemActive : ''}`}
                  >
                    <input
                      id={optId}
                      type="checkbox"
                      name={`${def.fieldKey}[]`}
                      value={opt.value}
                      checked={isChecked}
                      disabled={fieldControlDisabled}
                      className={styles.nativeChoice}
                      onChange={(e) => {
                        const nextValues = e.target.checked
                          ? [...val.values, opt.value]
                          : val.values.filter((item) => item !== opt.value)
                        setFieldValue(def.fieldKey, { kind: 'multiple', values: nextValues })
                      }}
                    />
                    <label htmlFor={optId} className={styles.choiceLabel}>
                      {opt.label}
                    </label>
                  </div>
                )
              })}
            </div>
          </fieldset>
        )
      }

      case 'reference': {
        const targets = def.referenceTargets ?? []
        const selectedById = new Map(val.refs.map((ref) => [ref.refId, ref]))
        const refDraft = getOwnRecordValue(customRefDrafts, def.fieldKey) ?? {
          refId: '',
          label: '',
          refType: 'sample' as ReferenceTargetType,
        }
        const customIdInput = `${inputId}-custom-ref-id`
        const customLabelInput = `${inputId}-custom-ref-label`
        const customTypeInput = `${inputId}-custom-ref-type`

        return (
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>
              {def.label}（可选，支持无样品记录）
            </legend>
            {targets.length > 0 ? (
              <div className={styles.choiceGroup}>
                {targets.map((target) => {
                  const targetInputId = `${inputId}-ref-${target.refId}`
                  const isChecked = selectedById.has(target.refId)
                  return (
                    <div
                      key={target.refId}
                      className={`${styles.choiceItem} ${isChecked ? styles.choiceItemActive : ''}`}
                    >
                      <input
                        id={targetInputId}
                        type="checkbox"
                        name={`${def.fieldKey}_refs[]`}
                        value={target.refId}
                        checked={isChecked}
                        disabled={fieldControlDisabled}
                        className={styles.nativeChoice}
                        onChange={(e) => {
                          const nextRefs = e.target.checked
                            ? [
                                ...val.refs,
                                {
                                  refId: target.refId,
                                  label: target.label,
                                  refType: target.refType,
                                },
                              ]
                            : val.refs.filter((item) => item.refId !== target.refId)
                          setFieldValue(def.fieldKey, { kind: 'reference', refs: nextRefs })
                        }}
                      />
                      <label htmlFor={targetInputId} className={styles.choiceLabel}>
                        {target.label}（{REFERENCE_TYPE_LABELS[target.refType]}）
                      </label>
                    </div>
                  )
                })}
              </div>
            ) : null}

            {val.refs.length === 0 ? (
              <p className={styles.emptyInline}>
                当前未关联任何样品或对象（允许零样品直接保存或复制为新计划）。
              </p>
            ) : (
              <div className={styles.chipBar}>
                {val.refs.map((ref) => (
                  <span key={ref.refId} className={`${styles.badge} ${styles.badgeInfo}`}>
                    {REFERENCE_TYPE_LABELS[ref.refType]}：{ref.label}
                  </span>
                ))}
              </div>
            )}

            <div className={styles.referenceAddRow}>
              <div className={styles.subField}>
                <label htmlFor={customIdInput} className={styles.subLabel}>
                  新增关联编号
                </label>
                <input
                  id={customIdInput}
                  type="text"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className={styles.textInput}
                  value={refDraft.refId}
                  readOnly={fieldReadOnly}
                  disabled={fieldTextDisabled}
                  placeholder="例如 SMP-B-03"
                  onChange={(e) =>
                    setCustomRefDrafts((prev) =>
                      setNullRecordValue(prev, def.fieldKey, {
                        ...refDraft,
                        refId: e.target.value,
                      }),
                    )
                  }
                />
              </div>
              <div className={styles.subField}>
                <label htmlFor={customLabelInput} className={styles.subLabel}>
                  对象名称（可选）
                </label>
                <input
                  id={customLabelInput}
                  type="text"
                  className={styles.textInput}
                  value={refDraft.label}
                  readOnly={fieldReadOnly}
                  disabled={fieldTextDisabled}
                  placeholder="例如 对比空白电极片"
                  onChange={(e) =>
                    setCustomRefDrafts((prev) =>
                      setNullRecordValue(prev, def.fieldKey, {
                        ...refDraft,
                        label: e.target.value,
                      }),
                    )
                  }
                />
              </div>
              <div className={styles.subField}>
                <label htmlFor={customTypeInput} className={styles.subLabel}>
                  对象类型
                </label>
                <select
                  id={customTypeInput}
                  className={styles.selectInput}
                  value={refDraft.refType}
                  disabled={fieldControlDisabled}
                  onChange={(e) =>
                    setCustomRefDrafts((prev) =>
                      setNullRecordValue(prev, def.fieldKey, {
                        ...refDraft,
                        refType: e.target.value as ReferenceTargetType,
                      }),
                    )
                  }
                >
                  {(Object.keys(REFERENCE_TYPE_LABELS) as ReferenceTargetType[]).map((refType) => (
                    <option key={refType} value={refType}>
                      {REFERENCE_TYPE_LABELS[refType]}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={fieldControlDisabled || refDraft.refId.trim().length === 0}
                onClick={() => handleAddCustomReference(def.fieldKey)}
              >
                添加引用
              </button>
            </div>
          </fieldset>
        )
      }

      case 'table':
        return null
    }
  }

  const renderTableField = (
    def: FieldDefinition,
    entry: DraftFieldEntry,
    isMismatched: boolean,
  ) => {
    const tableVal = entry.value
    if (tableVal.kind !== 'table') return null
    const rawColumns = def.columns ?? []
    const hasNestedTable = rawColumns.some(
      (col) => (col as { kind: string }).kind === 'table' || !isScalarFieldKind(col.kind),
    )
    const captionId = `${baseId}-table-caption-${def.fieldKey}`

    if (hasNestedTable) {
      return (
        <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
          <p className={styles.bannerTitle}>表格列定义非法：禁止嵌套表格</p>
          <p className={styles.bannerText}>
            重复表字段「{def.label}」严格限 1 层标量子列（text / quantity / datetime / single / multiple / reference），不可包含嵌套表格。
          </p>
        </div>
      )
    }

    const rowIdCounts = new Map<string, number>()
    let hasEmptyRowId = false
    let hasBadRowIdUnicode = false
    let hasDuplicateRowId = false

    for (const row of tableVal.rows) {
      const rawId = typeof row.rowId === 'string' ? row.rowId : ''
      const normalized = rawId.trim()
      if (normalized.length === 0) {
        hasEmptyRowId = true
        continue
      }
      if (findForbiddenUnicode(rawId) !== null) {
        hasBadRowIdUnicode = true
      }
      const nextCount = (rowIdCounts.get(normalized) ?? 0) + 1
      rowIdCounts.set(normalized, nextCount)
      if (nextCount > 1) {
        hasDuplicateRowId = true
      }
    }

    const occurrenceByRawRowId = new Map<string, number>()
    const cellReadOnly = readOnly || isMismatched
    const cellTextDisabled = isTextInputDisabled || isMismatched
    const cellControlDisabled = isMutationLocked || isMismatched

    return (
      <div className={styles.fieldControlStack}>
        {hasDuplicateRowId || hasEmptyRowId || hasBadRowIdUnicode ? (
          <div
            role="alert"
            data-testid={`field-table-rowid-warning-${def.fieldKey}`}
            className={`${styles.banner} ${styles.bannerDanger}`}
          >
            <p className={styles.bannerTitle}>检测到重复或异常表行标识（rowId）</p>
            <p className={styles.bannerText}>
              当前表中存在
              {[
                hasDuplicateRowId ? '重复 rowId' : null,
                hasEmptyRowId ? '空白 rowId' : null,
                hasBadRowIdUnicode ? '含禁用控制字符的 rowId' : null,
              ]
                .filter(Boolean)
                .join('、')}
              ，保存提交将被阻止；各行仍按行位独立编辑与删除，不会串行影响其他行。
            </p>
          </div>
        ) : null}

        <div
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className={styles.tableWrapper}
        >
          <table
            data-testid={`field-table-${def.fieldKey}`}
            className={styles.dataTable}
          >
            <caption id={captionId} className={styles.tableCaption}>
              {def.label}（单层重复表 · 共 {tableVal.rows.length} 行）
            </caption>
            <thead>
              <tr>
                <th scope="col">行号</th>
                {rawColumns.map((col) => (
                  <th key={col.columnKey} scope="col">
                    {col.label}
                    {col.unit ? ` (${col.unit})` : ''}
                  </th>
                ))}
                <th scope="col">行操作</th>
              </tr>
            </thead>
            <tbody>
              {tableVal.rows.length === 0 ? (
                <tr>
                  <th scope="row">—</th>
                  <td colSpan={rawColumns.length + 1} data-label="状态">
                    <span className={styles.sectionHint}>
                      当前无数据行（保留空白），可点击下方「新增一行」录入。
                    </span>
                  </td>
                </tr>
              ) : (
                tableVal.rows.map((row, rowIndex) => {
                  const rawRowId = typeof row.rowId === 'string' ? row.rowId : ''
                  const normalizedRowId = rawRowId.trim()
                  const occurrence = (occurrenceByRawRowId.get(rawRowId) ?? 0) + 1
                  occurrenceByRawRowId.set(rawRowId, occurrence)
                  const isRowIdEmpty = normalizedRowId.length === 0
                  const isRowIdForbidden = !isRowIdEmpty && findForbiddenUnicode(rawRowId) !== null
                  const isRowIdDuplicate =
                    !isRowIdEmpty && (rowIdCounts.get(normalizedRowId) ?? 0) > 1

                  return (
                    <tr key={`${rawRowId}::${occurrence}`}>
                      <th scope="row">
                        <div className={styles.tableRowHeaderCell}>
                          <span>#{rowIndex + 1}</span>
                          {isRowIdEmpty ? (
                            <span className={`${styles.badge} ${styles.badgeDanger}`}>空白行键</span>
                          ) : isRowIdForbidden ? (
                            <span className={`${styles.badge} ${styles.badgeDanger}`}>非法行键</span>
                          ) : isRowIdDuplicate ? (
                            <span className={`${styles.badge} ${styles.badgeDanger}`}>重复行键</span>
                          ) : null}
                        </div>
                      </th>
                      {rawColumns.map((col) => {
                        const cellVal =
                          getOwnRecordValue(row.cells, col.columnKey) ??
                          createEmptyScalarValue(col.kind, col.unit)
                        const cellLabelText = `${col.label}${col.unit ? ` (${col.unit})` : ''}`
                        const cellInputId = `${baseId}-cell-${def.fieldKey}-${rowIndex}-${occurrence}-${col.columnKey}`
                        const cellStateKey = `${def.fieldKey}::${rowIndex}::${col.columnKey}`
                        const tableVersionMatches =
                          !isMismatched &&
                          def.fieldVersionId !== MISSING_HISTORICAL_DEFINITION_VERSION_ID &&
                          entry.fieldVersionId === def.fieldVersionId &&
                          entry.version === def.version

                        return (
                          <td key={col.columnKey} data-label={cellLabelText}>
                            <label htmlFor={cellInputId} className="eln-visually-hidden">
                              {def.label} 第 {rowIndex + 1} 行 {cellLabelText}
                            </label>
                            {cellVal.kind !== col.kind ? (
                              <input
                                id={cellInputId}
                                type="text"
                                className={styles.cellInput}
                                value={formatPreservedFieldValue(cellVal)}
                                readOnly
                                disabled
                              />
                            ) : cellVal.kind === 'quantity' ? (
                              <input
                                id={cellInputId}
                                type="text"
                                inputMode="decimal"
                                autoComplete="off"
                                autoCorrect="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                className={styles.cellInput}
                                value={cellVal.raw ?? ''}
                                readOnly={cellReadOnly}
                                disabled={cellTextDisabled}
                                placeholder={
                                  (
                                    cellVal.unit !== undefined
                                      ? cellVal.unit
                                      : tableVersionMatches
                                        ? col.unit
                                        : undefined
                                  )
                                    ? `数值 (${cellVal.unit ?? col.unit})`
                                    : '精确数值'
                                }
                                onChange={(e) =>
                                  handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                    kind: 'quantity',
                                    raw: e.target.value.length === 0 ? null : e.target.value,
                                    ...(col.unit !== undefined ? { unit: col.unit } : {}),
                                  })
                                }
                              />
                            ) : cellVal.kind === 'single' ? (
                              <select
                                id={cellInputId}
                                className={styles.cellInput}
                                value={cellVal.value ?? ''}
                                disabled={cellControlDisabled}
                                onChange={(e) =>
                                  handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                    kind: 'single',
                                    value: e.target.value.length === 0 ? null : e.target.value,
                                  })
                                }
                              >
                                <option value="">空白</option>
                                {(col.options ?? []).map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            ) : cellVal.kind === 'datetime' ? (
                              <div className={styles.cellDatetimeStack}>
                                <input
                                  id={cellInputId}
                                  type="text"
                                  inputMode="numeric"
                                  autoComplete="off"
                                  className={styles.cellInput}
                                  value={cellVal.value.localDate ?? ''}
                                  readOnly={cellReadOnly}
                                  disabled={cellTextDisabled}
                                  placeholder={
                                    cellVal.value.precision === 'unknown'
                                      ? 'YYYY-MM-DD（留空为未知）'
                                      : 'YYYY-MM-DD'
                                  }
                                  onChange={(e) => {
                                    const v = e.target.value
                                    if (cellVal.value.precision === 'unknown') {
                                      handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                        kind: 'datetime',
                                        value:
                                          v.trim().length === 0
                                            ? { localDate: null, precision: 'unknown' }
                                            : {
                                                localDate: v,
                                                precision: 'day',
                                                ...(cellVal.value.zone
                                                  ? { zone: cellVal.value.zone }
                                                  : {}),
                                              },
                                      })
                                    } else {
                                      handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                        kind: 'datetime',
                                        value: {
                                          ...cellVal.value,
                                          localDate: v,
                                        },
                                      })
                                    }
                                  }}
                                />
                                <div className={styles.cellSubField}>
                                  <label
                                    htmlFor={`${cellInputId}-precision`}
                                    className={styles.cellSubLabel}
                                  >
                                    <span className="eln-visually-hidden">
                                      {def.label} 第 {rowIndex + 1} 行 {col.label}{' '}
                                    </span>
                                    时间精度
                                  </label>
                                  <select
                                    id={`${cellInputId}-precision`}
                                    data-testid={`field-table-datetime-precision-${def.fieldKey}-${rowIndex}-${col.columnKey}`}
                                    className={styles.cellInput}
                                    value={cellVal.value.precision}
                                    disabled={cellControlDisabled}
                                    onChange={(e) => {
                                      const nextPrecision = e.target.value as Occurred['precision']
                                      if (nextPrecision === 'unknown') {
                                        handleUpdateTableCell(
                                          def.fieldKey,
                                          rowIndex,
                                          col.columnKey,
                                          {
                                            kind: 'datetime',
                                            value: { localDate: null, precision: 'unknown' },
                                          },
                                        )
                                      } else if (nextPrecision === 'day') {
                                        handleUpdateTableCell(
                                          def.fieldKey,
                                          rowIndex,
                                          col.columnKey,
                                          {
                                            kind: 'datetime',
                                            value: {
                                              localDate: cellVal.value.localDate ?? '',
                                              precision: 'day',
                                              ...(cellVal.value.zone !== undefined
                                                ? { zone: cellVal.value.zone }
                                                : {}),
                                            },
                                          },
                                        )
                                      } else {
                                        handleUpdateTableCell(
                                          def.fieldKey,
                                          rowIndex,
                                          col.columnKey,
                                          {
                                            kind: 'datetime',
                                            value: {
                                              localDate: cellVal.value.localDate ?? '',
                                              localTime: cellVal.value.localTime ?? '',
                                              precision: nextPrecision,
                                              ...(cellVal.value.zone !== undefined
                                                ? { zone: cellVal.value.zone }
                                                : {}),
                                            },
                                          },
                                        )
                                      }
                                    }}
                                  >
                                    {DATETIME_PRECISION_OPTIONS.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                {cellVal.value.precision === 'minute' ||
                                cellVal.value.precision === 'second' ? (
                                  <div className={styles.cellSubField}>
                                    <label
                                      htmlFor={`${cellInputId}-time`}
                                      className={styles.cellSubLabel}
                                    >
                                      <span className="eln-visually-hidden">
                                        {def.label} 第 {rowIndex + 1} 行 {col.label}{' '}
                                      </span>
                                      时间（{cellVal.value.precision === 'minute' ? 'HH:MM' : 'HH:MM:SS'}）
                                    </label>
                                    <input
                                      id={`${cellInputId}-time`}
                                      type="text"
                                      inputMode="numeric"
                                      autoComplete="off"
                                      data-testid={`field-table-datetime-time-${def.fieldKey}-${rowIndex}-${col.columnKey}`}
                                      className={styles.cellInput}
                                      value={cellVal.value.localTime ?? ''}
                                      readOnly={cellReadOnly}
                                      disabled={cellTextDisabled}
                                      placeholder={
                                        cellVal.value.precision === 'minute' ? '22:15' : '22:15:30'
                                      }
                                      onChange={(e) =>
                                        handleUpdateTableCell(
                                          def.fieldKey,
                                          rowIndex,
                                          col.columnKey,
                                          {
                                            kind: 'datetime',
                                            value: {
                                              ...cellVal.value,
                                              localTime: e.target.value,
                                            },
                                          },
                                        )
                                      }
                                    />
                                  </div>
                                ) : null}
                                {cellVal.value.precision !== 'unknown' ? (
                                  <div className={styles.cellSubField}>
                                    <label
                                      htmlFor={`${cellInputId}-zone`}
                                      className={styles.cellSubLabel}
                                    >
                                      <span className="eln-visually-hidden">
                                        {def.label} 第 {rowIndex + 1} 行 {col.label}{' '}
                                      </span>
                                      时区
                                    </label>
                                    <input
                                      id={`${cellInputId}-zone`}
                                      type="text"
                                      autoComplete="off"
                                      autoCorrect="off"
                                      autoCapitalize="none"
                                      spellCheck={false}
                                      data-testid={`field-table-datetime-zone-${def.fieldKey}-${rowIndex}-${col.columnKey}`}
                                      className={styles.cellInput}
                                      value={cellVal.value.zone ?? ''}
                                      readOnly={cellReadOnly}
                                      disabled={cellTextDisabled}
                                      placeholder="Asia/Shanghai"
                                      onChange={(e) => {
                                        const nextZone = e.target.value
                                        const nextOccurred: Occurred =
                                          nextZone.length === 0
                                            ? {
                                                localDate: cellVal.value.localDate,
                                                precision: cellVal.value.precision,
                                                ...(cellVal.value.localTime !== undefined
                                                  ? { localTime: cellVal.value.localTime }
                                                  : {}),
                                              }
                                            : { ...cellVal.value, zone: nextZone }
                                        handleUpdateTableCell(
                                          def.fieldKey,
                                          rowIndex,
                                          col.columnKey,
                                          {
                                            kind: 'datetime',
                                            value: nextOccurred,
                                          },
                                        )
                                      }}
                                    />
                                  </div>
                                ) : null}
                              </div>
                            ) : cellVal.kind === 'multiple' ? (
                              <select
                                id={cellInputId}
                                multiple
                                className={styles.cellInput}
                                value={[...cellVal.values]}
                                disabled={cellControlDisabled}
                                onChange={(e) => {
                                  const selected = Array.from(e.target.selectedOptions).map(
                                    (opt) => opt.value,
                                  )
                                  handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                    kind: 'multiple',
                                    values: selected,
                                  })
                                }}
                              >
                                {(col.options ?? []).map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            ) : cellVal.kind === 'reference' ? (
                              <div className={styles.cellReferenceStack}>
                                <input
                                  id={cellInputId}
                                  type="text"
                                  autoComplete="off"
                                  autoCorrect="off"
                                  autoCapitalize="none"
                                  spellCheck={false}
                                  className={styles.cellInput}
                                  value={
                                    getOwnRecordValue(tableRefTextDrafts, cellStateKey) ??
                                    cellVal.refs.map((r) => r.refId).join(', ')
                                  }
                                  readOnly={cellReadOnly}
                                  disabled={cellTextDisabled}
                                  placeholder="关联编号，逗号分隔（保留已有类型与标签）"
                                  onChange={(e) =>
                                    handleTableRefTextChange(
                                      def.fieldKey,
                                      rowIndex,
                                      col,
                                      cellVal.refs,
                                      e.target.value,
                                    )
                                  }
                                  onBlur={() =>
                                    setTableRefTextDrafts((prev) =>
                                      getOwnRecordValue(prev, cellStateKey) === undefined
                                        ? prev
                                        : deleteNullRecordKey(prev, cellStateKey),
                                    )
                                  }
                                />
                                <div className={styles.cellSubField}>
                                  <label
                                    htmlFor={`${cellInputId}-new-type`}
                                    className={styles.cellSubLabel}
                                  >
                                    <span className="eln-visually-hidden">
                                      {def.label} 第 {rowIndex + 1} 行 {col.label}{' '}
                                    </span>
                                    新增未知编号类型
                                  </label>
                                  <select
                                    id={`${cellInputId}-new-type`}
                                    data-testid={`field-table-ref-new-type-${def.fieldKey}-${rowIndex}-${col.columnKey}`}
                                    className={styles.cellRefTypeSelect}
                                    value={
                                      getOwnRecordValue(tableRefNewTypes, cellStateKey) ?? 'other'
                                    }
                                    disabled={cellControlDisabled}
                                    onChange={(e) =>
                                      setTableRefNewTypes((prev) =>
                                        setNullRecordValue(
                                          prev,
                                          cellStateKey,
                                          e.target.value as ReferenceTargetType,
                                        ),
                                      )
                                    }
                                  >
                                    {(
                                      Object.keys(REFERENCE_TYPE_LABELS) as ReferenceTargetType[]
                                    ).map((refType) => (
                                      <option key={refType} value={refType}>
                                        {REFERENCE_TYPE_LABELS[refType]}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                {cellVal.refs.length > 0 ? (
                                  <div className={styles.cellRefChipList}>
                                    {cellVal.refs.map((ref) => (
                                      <div key={ref.refId} className={styles.cellRefChip}>
                                        <span className={styles.cellRefChipLabel}>
                                          {REFERENCE_TYPE_LABELS[ref.refType]}：{ref.label}
                                        </span>
                                        <select
                                          aria-label={`${def.label} 第 ${rowIndex + 1} 行 ${col.label} 修改引用 ${ref.refId} 类型`}
                                          data-testid={`field-table-ref-type-${def.fieldKey}-${rowIndex}-${col.columnKey}-${ref.refId}`}
                                          className={styles.cellRefTypeSelect}
                                          value={ref.refType}
                                          disabled={cellControlDisabled}
                                          onChange={(e) =>
                                            handleTableRefItemTypeChange(
                                              def.fieldKey,
                                              rowIndex,
                                              col.columnKey,
                                              cellVal.refs,
                                              ref.refId,
                                              e.target.value as ReferenceTargetType,
                                            )
                                          }
                                        >
                                          {(
                                            Object.keys(
                                              REFERENCE_TYPE_LABELS,
                                            ) as ReferenceTargetType[]
                                          ).map((refType) => (
                                            <option key={refType} value={refType}>
                                              {REFERENCE_TYPE_LABELS[refType]}
                                            </option>
                                          ))}
                                        </select>
                                        <button
                                          type="button"
                                          aria-label={`${def.label} 第 ${rowIndex + 1} 行 ${col.label} 移除引用 ${ref.label}`}
                                          data-testid={`field-table-ref-remove-${def.fieldKey}-${rowIndex}-${col.columnKey}-${ref.refId}`}
                                          className={styles.cellRefRemoveBtn}
                                          disabled={cellControlDisabled}
                                          onClick={() =>
                                            handleTableRefItemRemove(
                                              def.fieldKey,
                                              rowIndex,
                                              col.columnKey,
                                              cellVal.refs,
                                              ref.refId,
                                            )
                                          }
                                        >
                                          ×
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              <input
                                id={cellInputId}
                                type="text"
                                className={styles.cellInput}
                                value={cellVal.value ?? ''}
                                readOnly={cellReadOnly}
                                disabled={cellTextDisabled}
                                placeholder="文本内容"
                                onChange={(e) =>
                                  handleUpdateTableCell(def.fieldKey, rowIndex, col.columnKey, {
                                    kind: 'text',
                                    value: e.target.value.length === 0 ? null : e.target.value,
                                  })
                                }
                              />
                            )}
                          </td>
                        )
                      })}
                      <td data-label="行操作">
                        <button
                          type="button"
                          className={styles.dangerBtn}
                          disabled={cellControlDisabled}
                          onClick={() => handleRemoveTableRow(def.fieldKey, rowIndex)}
                        >
                          删除行
                        </button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        <div className={styles.fieldToolbar}>
          <button
            type="button"
            data-testid={`field-table-add-row-${def.fieldKey}`}
            className={styles.secondaryBtn}
            disabled={cellControlDisabled}
            onClick={() => handleAddTableRow(def.fieldKey)}
          >
            <PlusIcon size={16} />
            新增一行
          </button>
        </div>
      </div>
    )
  }

  const selectedRetainedFields = useMemo(() => {
    const selectedSet = new Set(copySelectedFieldKeys)
    return pinnedTemplate.fields.filter((def) => selectedSet.has(def.fieldKey))
  }, [pinnedTemplate.fields, copySelectedFieldKeys])

  const selectedRetainedSteps = useMemo(() => {
    const selectedSet = new Set(copySelectedStepIds)
    return availableSteps.filter((step) => selectedSet.has(step.stepId))
  }, [availableSteps, copySelectedStepIds])

  const selectedRetainedConditions = useMemo(() => {
    const selectedSet = new Set(copySelectedConditionIds)
    return availableConditions.filter(
      (cond) => cond.role === 'planned' && selectedSet.has(cond.id),
    )
  }, [availableConditions, copySelectedConditionIds])

  const sourceSampleCount = useMemo(() => {
    if (copyPlanSource?.sampleCount !== undefined) return copyPlanSource.sampleCount
    let count = 0
    for (const entry of Object.values(draft.entriesByKey)) {
      if (entry.value.kind === 'reference') {
        count += entry.value.refs.filter((r) => r.refType === 'sample').length
      }
    }
    return count
  }, [copyPlanSource?.sampleCount, draft.entriesByKey])

  return (
    <div data-testid="fields-view-root" className={styles.root}>
      <div className="eln-visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>

      {/* Header */}
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={styles.titleGroup}>
            <div className={styles.titleRow}>
              {displayCode ? (
                <span className={`${styles.badge} ${styles.badgeCode}`}>{displayCode}</span>
              ) : null}
              <h1 id={fieldsHeadingId} className={styles.title}>
                {title ?? '结构化字段与模板管理'}
              </h1>
            </div>
            <div className={styles.badgeGroup}>
              <span className={`${styles.badge} ${styles.badgePrimary}`}>
                锁定模板：{pinnedTemplate.title} v{pinnedTemplate.version}
              </span>
              <span className={`${styles.badge} ${styles.badgeInfo}`}>
                对比列：{comparisonCount} 项
              </span>
              <span className={`${styles.badge} ${styles.badgeMuted}`}>
                7 类固定字段 · 严格单层表
              </span>
              {saveState ? <SaveStatus value={saveState} onRetry={onRetrySync} /> : null}
            </div>
          </div>

          <div className={styles.headerActions}>
            <button
              ref={addTempBtnRef}
              type="button"
              data-testid="add-temp-field-btn"
              className={styles.secondaryBtn}
              disabled={isMutationLocked || saving || copying}
              onClick={handleOpenTempDialog}
            >
              <PlusIcon size={16} />
              临时新增字段
            </button>
            <button
              ref={copyPlanBtnRef}
              type="button"
              data-testid="copy-as-plan-btn"
              className={styles.secondaryBtn}
              disabled={
                isMutationLocked ||
                saving ||
                copying ||
                !onCopyAsPlan ||
                hasPinnedTemplateDuplicateKeys
              }
              onClick={handleOpenCopyDialog}
            >
              复制为新计划
            </button>
          </div>
        </div>

        {readOnly ? (
          <div
            role="status"
            data-testid="fields-read-only-banner"
            className={`${styles.banner} ${styles.bannerInfo}`}
          >
            <p className={styles.bannerTitle}>当前为只读查看模式</p>
            <p className={styles.bannerText}>
              字段编辑、保存、临时新增字段与复制为新计划均已禁用；您仍可核对模板差异、同名异义上下文并点击查看原件证据。
            </p>
          </div>
        ) : null}

        {offline ? (
          <div
            role="status"
            data-testid="fields-offline-banner"
            className={`${styles.banner} ${styles.bannerWarning}`}
          >
            <p className={styles.bannerTitle}>当前处于离线状态</p>
            <p className={styles.bannerText}>
              为避免提交冲突或静默覆盖，保存、新增临时字段与复制为新计划已暂停；恢复联网后即可继续操作。
            </p>
          </div>
        ) : null}
      </header>

      {/* Template Version Diff Panel */}
      {templateDiff.hasDiff ? (
        <section
          data-testid="template-diff-panel"
          aria-label="模板版本差异提醒"
          className={`${styles.banner} ${styles.bannerInfo}`}
        >
          <div className={styles.bannerHeader}>
            <h2 className={styles.bannerTitle}>
              模板版本差异：当前记录锁定 v{templateDiff.pinnedVersion}，最新模板为 v
              {templateDiff.latestVersion}
            </h2>
            <span className={`${styles.badge} ${styles.badgeInfo}`}>
              历史记录锁定 v{templateDiff.pinnedVersion} · 禁止静默迁移
            </span>
          </div>
          <p className={styles.bannerText}>
            为保证实验数据与单位语义可追溯，本历史记录继续严格锁定模板「{templateDiff.pinnedTemplateTitle}{' '}
            v{templateDiff.pinnedVersion}」的字段定义与单位，系统不会静默迁移或自动换算已录数值。
          </p>
          {templateDiff.items.length > 0 ? (
            <ul className={styles.diffList}>
              {templateDiff.items.map((item) => (
                <li key={item.fieldKey} className={styles.diffItem}>
                  <div className={styles.badgeGroup}>
                    <strong>
                      {item.pinned?.label ?? item.latest?.label ?? item.fieldKey}
                    </strong>
                    <span className={`${styles.badge} ${styles.badgeMuted} ${styles.mono}`}>
                      {item.fieldKey}
                    </span>
                    {item.changes.map((chg) => (
                      <span key={chg} className={`${styles.badge} ${styles.badgeWarning}`}>
                        {formatDiffChangeKind(chg)}
                      </span>
                    ))}
                  </div>
                  <div>
                    {item.pinned && item.latest ? (
                      <span>
                        锁定 v{templateDiff.pinnedVersion}：{item.pinned.label}
                        {item.pinned.unit ? `（单位 ${item.pinned.unit}）` : ''} [
                        <span className={styles.mono}>{item.pinned.fieldVersionId}</span>] → 最新 v
                        {templateDiff.latestVersion}：{item.latest.label}
                        {item.latest.unit ? `（单位 ${item.latest.unit}）` : ''} [
                        <span className={styles.mono}>{item.latest.fieldVersionId}</span>]
                      </span>
                    ) : item.latest ? (
                      <span>
                        最新模板 v{templateDiff.latestVersion} 新增：{item.latest.label}
                        {item.latest.unit ? `（单位 ${item.latest.unit}）` : ''}（不影响当前历史记录）
                      </span>
                    ) : item.pinned ? (
                      <span>
                        最新模板 v{templateDiff.latestVersion} 已移除，但当前历史记录完整保留 v
                        {templateDiff.pinnedVersion} 中的「{item.pinned.label}」
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {/* Same-Label Different-Meaning Warning */}
      {sameLabelGroups.length > 0 ? (
        <section
          data-testid="same-label-warning"
          aria-label="同名异义字段提醒"
          className={`${styles.banner} ${styles.bannerWarning}`}
        >
          <div className={styles.bannerHeader}>
            <h2 className={styles.bannerTitle}>同名异义提醒：相同显示名已保持独立字段键</h2>
            <span className={`${styles.badge} ${styles.badgeWarning}`}>绝不自动合并</span>
          </div>
          <p className={styles.bannerText}>
            以下字段虽然显示名称相同，但绑定不同稳定字段键（fieldKey）与测量语境，系统不会自动合并或混淆其数值；填报与跨记录对比时请核对对象与方法标签。
          </p>
          {sameLabelGroups.map((group) => (
            <div key={group.normalizedLabel} className={styles.sameLabelCard}>
              <strong>重名显示标签：「{group.displayLabel}」</strong>
              <ul className={styles.bulletList}>
                {group.fields.map((f) => (
                  <li key={f.fieldKey}>
                    <span className={styles.mono}>{f.fieldKey}</span>（版本{' '}
                    <span className={styles.mono}>{f.fieldVersionId}</span>）
                    {f.subject ? ` · 对象：${f.subject}` : ''}
                    {f.method ? ` · 方法：${f.method}` : ''}
                    {f.meaning ? ` · 含义：${f.meaning}` : ''}
                    {f.unit ? ` · 单位：${f.unit}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ) : null}

      {/* Archive Completeness Hints (R07 — non-blocking!) */}
      <section
        data-testid="archive-completeness-banner"
        aria-label="归档完整度提示"
        className={`${styles.banner} ${
          archiveCompleteness.isComplete ? styles.bannerSuccess : styles.bannerWarning
        }`}
      >
        <div className={styles.bannerHeader}>
          <h2 className={styles.bannerTitle}>
            {archiveCompleteness.isComplete
              ? `归档完整度建议已满足（${archiveCompleteness.filledRecommended}/${archiveCompleteness.totalRecommended}）`
              : `归档完整度提示：尚缺 ${archiveCompleteness.missingFields.length} 项归档建议字段（${archiveCompleteness.filledRecommended}/${archiveCompleteness.totalRecommended}）`}
          </h2>
          {onArchiveCheck ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={isMutationLocked}
              onClick={handleTriggerArchiveCheck}
            >
              核对归档建议
            </button>
          ) : null}
        </div>
        {archiveCompleteness.isComplete ? (
          <p className={styles.bannerText}>
            所有归档建议字段均已填写（含有效零值「0」），可随时保存或发起归档。
          </p>
        ) : (
          <>
            <p className={styles.bannerText}>
              以下字段建议在正式归档前补充完整；此提示<strong>不会阻塞</strong>早期草稿或阶段性保存，您仍可直接点击「保存结构化字段」。
            </p>
            <ul className={styles.bulletList}>
              {archiveCompleteness.missingFields.map((def) => (
                <li key={def.fieldKey}>
                  {def.label}（<span className={styles.mono}>{def.fieldKey}</span>）
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* Validation summary, Save / Copy Feedback */}
      {validationIssues.length > 0 ? (
        <div
          ref={validationSummaryRef}
          tabIndex={-1}
          role="alert"
          data-testid="fields-validation-summary"
          className={`${styles.banner} ${styles.bannerDanger}`}
        >
          <p className={styles.bannerTitle}>保存前请修正以下 {validationIssues.length} 项校验问题</p>
          <ul className={styles.bulletList}>
            {validationIssues.map((issue, idx) => (
              <li key={`${issue.fieldKey}-${issue.code}-${idx}`}>{issue.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {saveError ? (
        <div
          role="alert"
          data-testid="fields-error-banner"
          className={`${styles.banner} ${styles.bannerDanger}`}
        >
          <p className={styles.bannerTitle}>保存未完成</p>
          <p className={styles.bannerText}>{saveError}</p>
        </div>
      ) : null}

      {saveNotice ? (
        <div
          role="status"
          data-testid="fields-status-banner"
          className={`${styles.banner} ${styles.bannerSuccess}`}
        >
          <p className={styles.bannerText}>{saveNotice}</p>
        </div>
      ) : null}

      {copyNotice ? (
        <div
          role="status"
          data-testid="copy-plan-status-banner"
          className={`${styles.banner} ${styles.bannerSuccess}`}
        >
          <p className={styles.bannerText}>{copyNotice}</p>
        </div>
      ) : null}

      {/* Main Structured Fields Form */}
      <section className={styles.card} aria-labelledby={fieldsListHeadingId}>
        <div className={styles.cardHeader}>
          <h2 id={fieldsListHeadingId} className={styles.cardTitle}>
            结构化字段清单（显示 {visibleOrderedKeys.length} 项 / 共 {draft.order.length} 项）
          </h2>
          <p className={styles.sectionHint}>
            支持自定义排序、隐藏/恢复、对比列切换、显式清空与留空区分；有效零值「0」始终视为已填数值。
          </p>
        </div>

        {/* Hidden fields bar */}
        {hiddenOrderedKeys.length > 0 ? (
          <div className={styles.banner} data-testid="hidden-fields-bar">
            <p className={styles.bannerTitle}>已隐藏字段（{hiddenOrderedKeys.length} 项，已填内容保持不丢失）</p>
            <div className={styles.chipBar}>
              {hiddenOrderedKeys.map((fieldKey) => {
                const def = defByKey.get(fieldKey)
                if (!def) return null
                return (
                  <button
                    key={fieldKey}
                    type="button"
                    data-testid={`field-show-btn-${fieldKey}`}
                    className={styles.chipBtn}
                    disabled={isMutationLocked}
                    onClick={() => handleToggleVisible(fieldKey, true)}
                  >
                    恢复显示：{def.label}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        <form
          aria-labelledby={fieldsListHeadingId}
          className={styles.fieldsForm}
          noValidate
          onSubmit={handleFormSubmit}
        >
          <div className={styles.fieldList}>
            {visibleOrderedKeys.map((fieldKey, visibleIndex) => {
              const def = defByKey.get(fieldKey)
              const entry = getOwnRecordValue(draft.entriesByKey, fieldKey)
              if (!def || !entry) return null

              const rowIssues = issuesByField.get(fieldKey) ?? []
              const mismatchIssues = mismatchIssuesByField.get(fieldKey) ?? []
              const preservedDuplicates =
                entry.duplicateEntries ?? getOwnRecordValue(draft.duplicateEntriesByKey, fieldKey)
              const hasDuplicateEntries = Boolean(
                preservedDuplicates && preservedDuplicates.length > 1,
              )
              const hasDuplicateDefKey = duplicateDefKeySet.has(fieldKey)
              const isMismatched = mismatchIssues.length > 0
              const hasError = rowIssues.length > 0 || isMismatched
              const isSameLabel = sameLabelKeySet.has(fieldKey)
              const isBlank = isFieldValueBlank(entry.value)
              const inputId = `${baseId}-input-${fieldKey}`
              const isFirst = visibleIndex === 0
              const isLast = visibleIndex === visibleOrderedKeys.length - 1

              const rowClasses = [
                styles.fieldRow,
                entry.status === 'disputed' ? styles.fieldRowDisputed : '',
                isSameLabel ? styles.fieldRowSameLabel : '',
                isMismatched ? styles.fieldRowMismatched : '',
              ]
                .filter(Boolean)
                .join(' ')

              return (
                <article
                  key={fieldKey}
                  data-testid={`field-row-${fieldKey}`}
                  className={rowClasses}
                >
                  <div className={styles.fieldRowHeader}>
                    <div className={styles.fieldMetaCol}>
                      <div className={styles.fieldLabelHeading}>
                        <span>{def.label}</span>
                        <span className={`${styles.badge} ${styles.badgeMuted}`}>
                          {FIELD_KIND_LABELS[def.kind]}
                        </span>
                        <span className={`${styles.badge} ${styles.badgeMuted} ${styles.mono}`}>
                          {def.fieldKey} · v{entry.version}
                        </span>
                        {def.isTemporary ? (
                          <span className={`${styles.badge} ${styles.badgeInfo}`}>临时字段</span>
                        ) : null}
                        {def.archiveRecommended ? (
                          <span className={`${styles.badge} ${styles.badgePrimary}`}>归档建议</span>
                        ) : null}
                        {isSameLabel ? (
                          <span className={`${styles.badge} ${styles.badgeWarning}`}>
                            同名异义{def.subject ? ` · ${def.subject}` : ''}
                          </span>
                        ) : null}
                        {isMismatched ? (
                          <span className={`${styles.badge} ${styles.badgeDanger}`}>
                            {hasDuplicateEntries
                              ? '存量重复键冲突 · 已锁定'
                              : hasDuplicateDefKey &&
                                  mismatchIssues.every(
                                    (issue) => issue.code === 'DUPLICATE_FIELD_DEFINITION_KEY',
                                  )
                                ? '重复字段定义键 · 已锁定'
                                : '历史定义不匹配 · 已锁定'}
                          </span>
                        ) : null}
                        {entry.status === 'disputed' ? (
                          <span className={`${styles.badge} ${styles.badgeDanger}`}>
                            存在口径争议
                          </span>
                        ) : null}
                      </div>

                      {def.subject || def.method || def.meaning || def.description ? (
                        <p className={styles.fieldContextText}>
                          {[
                            def.subject ? `对象：${def.subject}` : null,
                            def.method ? `方法：${def.method}` : null,
                            def.meaning ? `含义：${def.meaning}` : null,
                            def.description ?? null,
                          ]
                            .filter(Boolean)
                            .join(' ｜ ')}
                          {' ｜ '}
                          版本标识：<span className={styles.mono}>{entry.fieldVersionId}</span>
                        </p>
                      ) : (
                        <p className={styles.fieldContextText}>
                          不可变版本标识：<span className={styles.mono}>{entry.fieldVersionId}</span>
                        </p>
                      )}
                    </div>

                    <div className={styles.fieldToolbar}>
                      <button
                        type="button"
                        data-testid={`field-compare-toggle-${fieldKey}`}
                        aria-pressed={entry.compareColumn}
                        className={`${styles.ctrlBtn} ${
                          entry.compareColumn ? styles.ctrlBtnActive : ''
                        }`}
                        disabled={isMutationLocked || isMismatched}
                        onClick={() => handleToggleCompare(fieldKey)}
                      >
                        {entry.compareColumn ? '已在对比列' : '加入对比列'}
                      </button>
                      <button
                        type="button"
                        data-testid={`field-move-up-${fieldKey}`}
                        className={styles.ctrlBtn}
                        disabled={isMutationLocked || isFirst}
                        aria-label={`上移字段 ${def.label}`}
                        onClick={() => handleMoveField(fieldKey, 'up')}
                      >
                        上移
                      </button>
                      <button
                        type="button"
                        data-testid={`field-move-down-${fieldKey}`}
                        className={styles.ctrlBtn}
                        disabled={isMutationLocked || isLast}
                        aria-label={`下移字段 ${def.label}`}
                        onClick={() => handleMoveField(fieldKey, 'down')}
                      >
                        下移
                      </button>
                      <button
                        type="button"
                        data-testid={`field-hide-btn-${fieldKey}`}
                        className={styles.ctrlBtn}
                        disabled={isMutationLocked || isMismatched}
                        onClick={() => handleToggleVisible(fieldKey, false)}
                      >
                        隐藏
                      </button>
                    </div>
                  </div>

                  {isMismatched ? (
                    <div
                      role="alert"
                      data-testid={`field-version-mismatch-${def.fieldKey}`}
                      className={`${styles.banner} ${styles.bannerDanger}`}
                    >
                      <p className={styles.bannerTitle}>
                        {hasDuplicateEntries
                          ? '存量记录存在重复字段键：已完整保留全部原始条目并阻止编辑与提交'
                          : hasDuplicateDefKey &&
                              mismatchIssues.every(
                                (issue) => issue.code === 'DUPLICATE_FIELD_DEFINITION_KEY',
                              )
                            ? '模板或临时字段定义存在重复字段键：已锁定只读并阻止提交'
                            : '历史字段定义不匹配：已保留原始数据并阻止编辑与提交'}
                      </p>
                      <p className={styles.bannerText}>
                        历史条目锁定：
                        <span className={styles.mono}>{entry.fieldVersionId}</span> · v
                        {entry.version} · {FIELD_KIND_LABELS[entry.value.kind]}（
                        {entry.value.kind}）
                        {entry.value.kind === 'quantity' && entry.value.unit !== undefined
                          ? ` · 单位 ${entry.value.unit}`
                          : ''}
                        ；保留原值：<strong>{formatPreservedFieldValue(entry.value)}</strong>。
                      </p>
                      <p className={styles.bannerText}>
                        {def.fieldVersionId === MISSING_HISTORICAL_DEFINITION_VERSION_ID ? (
                          <>
                            当前锁定模板与历史定义：未找到对应字段定义（孤立历史条目）。为防止静默丢弃或误改历史数据，该字段已锁定只读且禁止保存提交。
                          </>
                        ) : (
                          <>
                            当前锁定模板定义：
                            <span className={styles.mono}>{def.fieldVersionId}</span> · v
                            {def.version} · {FIELD_KIND_LABELS[def.kind]}（{def.kind}）
                            {def.unit !== undefined ? ` · 单位 ${def.unit}` : ''}
                            。为防止静默切换单位/类型或清空历史实测值，该字段已锁定只读且禁止保存提交。
                          </>
                        )}
                      </p>
                      {hasDuplicateEntries && preservedDuplicates ? (
                        <div
                          data-testid={`field-duplicate-entries-${def.fieldKey}`}
                          className={styles.duplicateEntriesBox}
                        >
                          <p className={styles.duplicateEntriesTitle}>
                            完整保留的 {preservedDuplicates.length}{' '}
                            条存量重复键条目（按原始顺序，零静默丢弃）：
                          </p>
                          <ol className={styles.duplicateEntriesList}>
                            {preservedDuplicates.map((dupEntry, dupIdx) => (
                              <li
                                key={`${dupEntry.fieldVersionId}-${dupEntry.version}-${dupIdx}`}
                                className={styles.duplicateEntryItem}
                              >
                                <span className={styles.mono}>#{dupIdx + 1}</span>
                                <span className={styles.mono}>{dupEntry.fieldVersionId}</span>
                                <span>· v{dupEntry.version}</span>
                                <span>
                                  · {FIELD_KIND_LABELS[dupEntry.value.kind]}（{dupEntry.value.kind}
                                  ）
                                </span>
                                <span>
                                  · 原值：
                                  <strong>{formatPreservedFieldValue(dupEntry.value)}</strong>
                                </span>
                              </li>
                            ))}
                          </ol>
                        </div>
                      ) : null}
                      <ul className={styles.bulletList}>
                        {mismatchIssues.map((issue, idx) => (
                          <li key={`${issue.code}-${issue.rowId ?? ''}-${issue.columnKey ?? ''}-${idx}`}>
                            {issue.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {entry.status === 'disputed' && entry.disputeNote ? (
                    <div className={`${styles.banner} ${styles.bannerWarning}`}>
                      <p className={styles.bannerText}>争议说明：{entry.disputeNote}</p>
                    </div>
                  ) : null}

                  {entry.value.kind !== def.kind
                    ? renderMismatchedKindValue(def, entry, inputId)
                    : def.kind === 'table'
                      ? renderTableField(def, entry, isMismatched)
                      : renderScalarInput(def, entry, inputId, hasError, isMismatched)}

                  {rowIssues.length > 0 ? (
                    <div id={`${baseId}-err-${fieldKey}`} role="alert">
                      {rowIssues.map((issue, idx) => (
                        <p key={`${issue.code}-${idx}`} className={styles.fieldError}>
                          {issue.message}
                        </p>
                      ))}
                    </div>
                  ) : null}

                  <div className={styles.dispositionRow}>
                    <div className={styles.evidenceBar}>
                      {isBlank ? (
                        entry.blankDisposition === 'explicitly_cleared' ? (
                          <span
                            data-testid={`field-disposition-${fieldKey}`}
                            className={`${styles.badge} ${styles.badgeDanger}`}
                          >
                            已显式清空（保存后清除原值）
                          </span>
                        ) : (
                          <span
                            data-testid={`field-disposition-${fieldKey}`}
                            className={`${styles.badge} ${styles.badgeMuted}`}
                          >
                            保留空白（未填项不误作零值）
                          </span>
                        )
                      ) : (
                        <span
                          data-testid={`field-disposition-${fieldKey}`}
                          className={`${styles.badge} ${styles.badgeSuccess}`}
                        >
                          已填有效值
                        </span>
                      )}

                      {entry.evidenceRefs.map((ref, idx) => (
                        <button
                          key={`${ref.sourceId}-${ref.version}-${idx}`}
                          type="button"
                          data-testid={`field-evidence-btn-${fieldKey}-${idx}`}
                          className={styles.chipBtn}
                          onClick={() => handleInspectEvidence(ref)}
                        >
                          {formatSourceRefShort(ref, idx)}
                        </button>
                      ))}
                    </div>

                    <div className={styles.fieldToolbar}>
                      {isBlank && entry.blankDisposition === 'explicitly_cleared' ? (
                        <button
                          type="button"
                          data-testid={`field-keep-blank-btn-${fieldKey}`}
                          className={styles.ctrlBtn}
                          disabled={isMutationLocked || isMismatched}
                          onClick={() => handleMarkKeptBlank(fieldKey)}
                        >
                          改为保留空白
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`field-clear-btn-${fieldKey}`}
                        className={styles.dangerBtn}
                        disabled={isMutationLocked || isMismatched}
                        onClick={() => handleExplicitClear(fieldKey)}
                      >
                        显式清空
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>

          <div className={styles.footerBar}>
            <p className={styles.sectionHint}>
              {archiveCompleteness.isComplete
                ? '归档建议字段均已齐备，可随时保存。'
                : `尚有 ${archiveCompleteness.missingFields.length} 项归档建议字段未填写（不阻塞保存）。`}
            </p>
            <div className={styles.footerActions}>
              <button
                type="submit"
                data-testid="save-fields-btn"
                className={styles.primaryBtn}
                disabled={isMutationLocked || saving || !onSaveFields}
              >
                {saving ? '正在保存字段…' : '保存结构化字段'}
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* Embedded RecordDetailView Reuse */}
      {detailProps ? (
        <section
          data-testid="embedded-detail-section"
          aria-labelledby={detailHeadingId}
          className={styles.embeddedDetailSection}
        >
          <div className={styles.cardHeader}>
            <h2 id={detailHeadingId} className={styles.cardTitle}>
              关联实验记录详情（复用记录详情视图）
            </h2>
            <button
              type="button"
              data-testid="embedded-detail-toggle"
              aria-expanded={detailExpanded}
              className={styles.secondaryBtn}
              onClick={() => setDetailExpanded((prev) => !prev)}
            >
              {detailExpanded ? '收起记录详情' : '展开记录详情'}
            </button>
          </div>
          {detailExpanded ? (
            <div className={styles.embeddedDetailBody}>
              <RecordDetailView
                {...detailProps}
                readOnly={detailProps.readOnly ?? readOnly}
                offline={detailProps.offline ?? offline}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Add Temporary Ad-hoc Field Dialog */}
      <Dialog
        open={tempDialogOpen}
        title="临时新增字段（仅作用于当前记录）"
        description="从 7 种固定输入类型中选择，不会修改模板定义；重复表严格限 1 层标量子列。"
        onClose={() => setTempDialogOpen(false)}
        dismissible={true}
        initialFocusRef={tempLabelInputRef}
        returnFocusTo={addTempBtnRef.current}
        footer={
          tempDialogOpen ? (
            <div className={styles.dialogFooterActions}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => setTempDialogOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="temp-field-confirm-btn"
                className={styles.primaryBtn}
                disabled={isMutationLocked}
                onClick={handleConfirmAddTempField}
              >
                确认添加字段
              </button>
            </div>
          ) : undefined
        }
      >
        {tempDialogOpen ? (
          <div className={styles.dialogBodyStack}>
            {tempDialogError ? (
              <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
                <p className={styles.bannerText}>{tempDialogError}</p>
              </div>
            ) : null}

            <div className={styles.subField}>
              <label htmlFor={`${baseId}-temp-label`} className={styles.fieldLabel}>
                字段显示名称（必填）
              </label>
              <input
                ref={tempLabelInputRef}
                id={`${baseId}-temp-label`}
                type="text"
                className={styles.textInput}
                value={tempLabel}
                disabled={isMutationLocked}
                placeholder="例如 搅拌转速 或 温度"
                onChange={(e) => {
                  setTempLabel(e.target.value)
                  setTempDialogError(null)
                }}
              />
              {tempLabel.trim().length > 0 &&
              draft.definitions.some(
                (def) =>
                  normalizeLabelForComparison(def.label) ===
                  normalizeLabelForComparison(tempLabel),
              ) ? (
                <p className={styles.sectionHint}>
                  提示：该名称与已有字段同名，系统将分配独立 fieldKey 并触发「同名异义」提醒，绝不自动合并。
                </p>
              ) : null}
            </div>

            <div className={styles.subField}>
              <label htmlFor={`${baseId}-temp-kind`} className={styles.fieldLabel}>
                字段输入类型（7 类固定）
              </label>
              <select
                id={`${baseId}-temp-kind`}
                className={styles.selectInput}
                value={tempKind}
                disabled={isMutationLocked}
                onChange={(e) => {
                  setTempKind(e.target.value as FieldInputKind)
                  setTempDialogError(null)
                }}
              >
                {FIELD_INPUT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {FIELD_KIND_LABELS[kind]}（{kind}）
                  </option>
                ))}
              </select>
            </div>

            {tempKind === 'quantity' ? (
              <div className={styles.subField}>
                <label htmlFor={`${baseId}-temp-unit`} className={styles.fieldLabel}>
                  单位（可选）
                </label>
                <input
                  id={`${baseId}-temp-unit`}
                  type="text"
                  className={styles.textInput}
                  value={tempUnit}
                  disabled={isMutationLocked}
                  placeholder="例如 rpm、°C、mV"
                  onChange={(e) => setTempUnit(e.target.value)}
                />
              </div>
            ) : null}

            <div className={styles.subField}>
              <label htmlFor={`${baseId}-temp-subject`} className={styles.fieldLabel}>
                测量对象 / 语境（可选，用于区分同名异义）
              </label>
              <input
                id={`${baseId}-temp-subject`}
                type="text"
                className={styles.textInput}
                value={tempSubject}
                disabled={isMutationLocked}
                placeholder="例如 水浴槽、参比电极"
                onChange={(e) => setTempSubject(e.target.value)}
              />
            </div>

            <div className={styles.subField}>
              <label htmlFor={`${baseId}-temp-meaning`} className={styles.fieldLabel}>
                语义说明（可选）
              </label>
              <input
                id={`${baseId}-temp-meaning`}
                type="text"
                className={styles.textInput}
                value={tempMeaning}
                disabled={isMutationLocked}
                placeholder="简要说明该字段含义与测量口径"
                onChange={(e) => setTempMeaning(e.target.value)}
              />
            </div>

            {tempKind === 'single' || tempKind === 'multiple' ? (
              <div className={styles.subField}>
                <label htmlFor={`${baseId}-temp-options`} className={styles.fieldLabel}>
                  候选选项（每行一个或用逗号分隔）
                </label>
                <textarea
                  id={`${baseId}-temp-options`}
                  className={styles.textareaInput}
                  value={tempOptionsText}
                  disabled={isMutationLocked}
                  onChange={(e) => setTempOptionsText(e.target.value)}
                />
              </div>
            ) : null}

            {tempKind === 'table' ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>
                  单层重复表子列定义（仅允许 6 种标量类型，禁止嵌套表格）
                </legend>
                {tempColumns.map((col, idx) => (
                  <div key={col.id} className={styles.tempColRow}>
                    <div className={styles.subField}>
                      <label htmlFor={`${baseId}-tcol-lbl-${col.id}`} className={styles.subLabel}>
                        第 {idx + 1} 列名称
                      </label>
                      <input
                        id={`${baseId}-tcol-lbl-${col.id}`}
                        type="text"
                        className={styles.textInput}
                        value={col.label}
                        disabled={isMutationLocked}
                        onChange={(e) =>
                          setTempColumns((prev) =>
                            prev.map((item) =>
                              item.id === col.id ? { ...item, label: e.target.value } : item,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className={styles.subField}>
                      <label htmlFor={`${baseId}-tcol-kind-${col.id}`} className={styles.subLabel}>
                        标量类型
                      </label>
                      <select
                        id={`${baseId}-tcol-kind-${col.id}`}
                        className={styles.selectInput}
                        value={col.kind}
                        disabled={isMutationLocked}
                        onChange={(e) =>
                          setTempColumns((prev) =>
                            prev.map((item) =>
                              item.id === col.id
                                ? { ...item, kind: e.target.value as ScalarFieldInputKind }
                                : item,
                            ),
                          )
                        }
                      >
                        {SCALAR_FIELD_INPUT_KINDS.map((sk) => (
                          <option key={sk} value={sk}>
                            {FIELD_KIND_LABELS[sk]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className={styles.subField}>
                      <label htmlFor={`${baseId}-tcol-unit-${col.id}`} className={styles.subLabel}>
                        单位
                      </label>
                      <input
                        id={`${baseId}-tcol-unit-${col.id}`}
                        type="text"
                        className={styles.textInput}
                        value={col.unit}
                        disabled={isMutationLocked || col.kind !== 'quantity'}
                        onChange={(e) =>
                          setTempColumns((prev) =>
                            prev.map((item) =>
                              item.id === col.id ? { ...item, unit: e.target.value } : item,
                            ),
                          )
                        }
                      />
                    </div>
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      disabled={isMutationLocked || tempColumns.length <= 1}
                      onClick={() =>
                        setTempColumns((prev) => prev.filter((item) => item.id !== col.id))
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                <div>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={isMutationLocked}
                    onClick={() =>
                      setTempColumns((prev) => [
                        ...prev,
                        {
                          id: `col-${Date.now()}-${prev.length + 1}`,
                          label: `列 ${prev.length + 1}`,
                          kind: 'text',
                          unit: '',
                        },
                      ])
                    }
                  >
                    新增子列
                  </button>
                </div>
              </fieldset>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      {/* Copy As New Plan Dialog (AC13 / R06 — Whitelist & Mandatory Clear Checklist) */}
      <Dialog
        open={copyDialogOpen}
        title="复制为新实验计划（保留项与强制清空项核对）"
        description="仅按白名单带入模板定义、所选步骤与拟用计划条件；所有历史实测值、实际日期、样品身份、附件与执行历史均强制清空。"
        onClose={() => {
          if (!copying) setCopyDialogOpen(false)
        }}
        dismissible={!copying}
        initialFocusRef={copyTitleInputRef}
        returnFocusTo={copyPlanBtnRef.current}
        footer={
          copyDialogOpen ? (
            <div className={styles.dialogFooterActions}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={copying}
                onClick={() => setCopyDialogOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="copy-plan-confirm-btn"
                className={styles.primaryBtn}
                disabled={
                  isMutationLocked || copying || !onCopyAsPlan || hasPinnedTemplateDuplicateKeys
                }
                onClick={() => void handleConfirmCopyAsPlan()}
              >
                {copying ? '正在生成新计划…' : '确认复制为新计划'}
              </button>
            </div>
          ) : undefined
        }
      >
        {copyDialogOpen ? (
          <div className={styles.dialogBodyStack}>
            {copyError ? (
              <div role="alert" className={`${styles.banner} ${styles.bannerDanger}`}>
                <p className={styles.bannerText}>{copyError}</p>
              </div>
            ) : null}

            <div className={styles.subField}>
              <label htmlFor={`${baseId}-copy-title`} className={styles.fieldLabel}>
                新实验计划标题
              </label>
              <input
                ref={copyTitleInputRef}
                id={`${baseId}-copy-title`}
                type="text"
                className={styles.textInput}
                value={copyTitle}
                disabled={isMutationLocked || copying}
                onChange={(e) => {
                  rotateCopyOpId()
                  setCopyTitle(e.target.value)
                  setCopyError(null)
                }}
              />
            </div>

            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>
                选择要带入新计划的模板字段定义（仅带入定义，绝不带入实测值）
              </legend>
              <div className={styles.choiceGroup}>
                {pinnedTemplate.fields.map((def, idx) => {
                  const chkId = `${baseId}-copy-fld-${def.fieldKey}-${idx}`
                  const checked = copySelectedFieldKeys.includes(def.fieldKey)
                  return (
                    <div
                      key={`${def.fieldKey}-${def.fieldVersionId}-${def.version}-${idx}`}
                      className={`${styles.choiceItem} ${checked ? styles.choiceItemActive : ''}`}
                    >
                      <input
                        id={chkId}
                        type="checkbox"
                        className={styles.nativeChoice}
                        checked={checked}
                        disabled={isMutationLocked || copying}
                        onChange={(e) => {
                          rotateCopyOpId()
                          setCopySelectedFieldKeys((prev) =>
                            e.target.checked
                              ? [...prev, def.fieldKey]
                              : prev.filter((key) => key !== def.fieldKey),
                          )
                        }}
                      />
                      <label htmlFor={chkId} className={styles.choiceLabel}>
                        {def.label}
                        {def.subject ? `（${def.subject}）` : ''}
                      </label>
                    </div>
                  )
                })}
              </div>
            </fieldset>

            {availableSteps.length > 0 ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>选择要带入新计划的实验步骤</legend>
                <div className={styles.choiceGroup}>
                  {availableSteps.map((step) => {
                    const stepChkId = `${baseId}-copy-step-${step.stepId}`
                    const checked = copySelectedStepIds.includes(step.stepId)
                    return (
                      <div
                        key={step.stepId}
                        className={`${styles.choiceItem} ${checked ? styles.choiceItemActive : ''}`}
                      >
                        <input
                          id={stepChkId}
                          type="checkbox"
                          className={styles.nativeChoice}
                          checked={checked}
                          disabled={isMutationLocked || copying}
                          onChange={(e) => {
                            rotateCopyOpId()
                            setCopySelectedStepIds((prev) =>
                              e.target.checked
                                ? [...prev, step.stepId]
                                : prev.filter((id) => id !== step.stepId),
                            )
                          }}
                        />
                        <label htmlFor={stepChkId} className={styles.choiceLabel}>
                          {step.title}
                        </label>
                      </div>
                    )
                  })}
                </div>
              </fieldset>
            ) : null}

            {availableConditions.length > 0 ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>
                  选择要带入的拟用计划条件（仅限 planned 条件，绝非实测值）
                </legend>
                <div className={styles.choiceGroup}>
                  {availableConditions.map((cond) => {
                    const condChkId = `${baseId}-copy-cond-${cond.id}`
                    const checked = copySelectedConditionIds.includes(cond.id)
                    return (
                      <div
                        key={cond.id}
                        className={`${styles.choiceItem} ${checked ? styles.choiceItemActive : ''}`}
                      >
                        <input
                          id={condChkId}
                          type="checkbox"
                          className={styles.nativeChoice}
                          checked={checked}
                          disabled={isMutationLocked || copying}
                          onChange={(e) => {
                            rotateCopyOpId()
                            setCopySelectedConditionIds((prev) =>
                              e.target.checked
                                ? [...prev, cond.id]
                                : prev.filter((id) => id !== cond.id),
                            )
                          }}
                        />
                        <label htmlFor={condChkId} className={styles.choiceLabel}>
                          {cond.label}：{cond.value}
                          {cond.unit ? ` ${cond.unit}` : ''}
                        </label>
                      </div>
                    )
                  })}
                </div>
              </fieldset>
            ) : null}

            {/* Auditable Retained & Mandatory Cleared Checklists */}
            <div className={styles.checklistGrid}>
              <div className={`${styles.checklistBox} ${styles.checklistRetained}`}>
                <h3 className={styles.checklistTitle}>将保留的白名单内容（可核对）</h3>
                <ul data-testid="copy-plan-retained-list" className={styles.checklistUl}>
                  <li>
                    锁定模板版本：{pinnedTemplate.title} v{pinnedTemplate.version}
                  </li>
                  <li>
                    字段定义（{selectedRetainedFields.length} 项）：
                    {selectedRetainedFields.length > 0
                      ? selectedRetainedFields.map((f) => f.label).join('、')
                      : '未选择'}
                  </li>
                  <li>
                    实验步骤（{selectedRetainedSteps.length} 项）：
                    {selectedRetainedSteps.length > 0
                      ? selectedRetainedSteps.map((s) => s.title).join('、')
                      : '无'}
                  </li>
                  <li>
                    拟用计划条件（{selectedRetainedConditions.length} 项）：
                    {selectedRetainedConditions.length > 0
                      ? selectedRetainedConditions
                          .map((c) => `${c.label}=${c.value}${c.unit ?? ''}`)
                          .join('、')
                      : '无'}
                  </li>
                  <li>
                    来源记录追溯链接：{copySourceDisplayCode ?? copySourceRecordId}（仅保留来源引用）
                  </li>
                </ul>
              </div>

              <div className={`${styles.checklistBox} ${styles.checklistCleared}`}>
                <h3 className={styles.checklistTitle}>强制清空项（不可继承，0 实测/样品/附件）</h3>
                <ul data-testid="copy-plan-cleared-list" className={styles.checklistUl}>
                  {MANDATORY_CLEARED_ITEMS.map((item) => (
                    <li key={item.category}>
                      <strong>{item.label}</strong>：{item.detail}
                    </li>
                  ))}
                  <li>
                    <strong>无样品兼容确认</strong>：
                    {sourceSampleCount === 0
                      ? '源记录当前无绑定样品（0 个样品），新计划同样无需样品即可直接创建。'
                      : `源记录含 ${sourceSampleCount} 个样品引用，已强制清空为 0 个样品。`}
                  </li>
                </ul>
              </div>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}
