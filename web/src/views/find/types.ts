import type { SaveState } from '../../../../contracts/core.ts'
import type {
  Execution,
  Occurred,
  RecordKind,
  SourceRef,
} from '../../../../contracts/records.ts'

export type FindItemKind =
  | RecordKind
  | 'source'
  | 'file'
  | 'unfiled_source'
  | 'workflow'

export type FindMatchKind =
  | 'exact_code'
  | 'filename'
  | 'title'
  | 'body'
  | 'source_text'
  | 'unfiled_raw'
  | 'thumbnail_visual'
  | 'tag_or_folder'
  | 'date'
  | 'related'

export type FindAvailability =
  | 'managed'
  | 'external'
  | 'missing'
  | 'untranscribed_image'

export type FindFilingState = 'unfiled' | 'partial' | 'archived'

export type FindMode = 'smart' | 'literal'

export type FindFilterChipKind =
  | 'auto_parsed'
  | 'scope'
  | 'folder'
  | 'date_range'
  | 'kind'
  | 'untranscribed_only'
  | 'unfiled_only'
  | 'execution'
  | 'filing'
  | 'availability'
  | 'tag'
  | 'field_range'
  | 'unit'
  | 'sample'
  | 'series'
  | 'run'
  | 'detection_state'
  | 'measured_only'

export type FindFilterChipRole = 'attribution' | 'result_threshold' | 'scope'

export type FindFilterChip = {
  id: string
  kind: FindFilterChipKind
  label: string
  value: string
  autoParsed?: boolean | undefined
  removable?: boolean | undefined
  explanation?: string | undefined
  role?: FindFilterChipRole | undefined
}

export type FindFieldCondition = {
  id: string
  label: string
  value: string
  explanation?: string | undefined
}

export type FindFilters = {
  scopeId?: string | undefined
  scopeLabel?: string | undefined
  folderId?: string | undefined
  folderLabel?: string | undefined
  dateFrom?: string | undefined
  dateTo?: string | undefined
  kinds?: readonly FindItemKind[] | undefined
  execution?: readonly Execution[] | undefined
  filing?: readonly FindFilingState[] | undefined
  unfiledOnly?: boolean | undefined
  untranscribedImagesOnly?: boolean | undefined
  availability?: readonly FindAvailability[] | undefined
  measuredOnly?: boolean | undefined
  sampleLabel?: string | undefined
  seriesLabel?: string | undefined
  detectionStates?: readonly string[] | undefined
  fieldConditions?: readonly FindFieldCondition[] | undefined
  chips?: readonly FindFilterChip[] | undefined
}

export type FindValueStatus =
  | 'confirmed'
  | 'planned'
  | 'disputed'
  | 'pending'
  | 'raw_text_only'

export type FindResultItem = {
  kind: FindItemKind
  id: string
  code?: string | undefined
  label: string
  matchKind: FindMatchKind
  matchReason?: string | undefined
  snippet?: string | undefined
  availability?: FindAvailability | undefined
  occurred?: Occurred | undefined
  filing?: FindFilingState | undefined
  execution?: Execution | undefined
  thumbnailUrl?: string | undefined
  thumbnailAlt?: string | undefined
  filename?: string | undefined
  unTranscribed?: boolean | undefined
  sourceRefs?: readonly SourceRef[] | undefined
  folderLabels?: readonly string[] | undefined
  updatedAt?: string | undefined
  externalDevice?: string | undefined
  externalLocator?: string | undefined
  statusNotice?: string | undefined
  valueStatus?: FindValueStatus | undefined
  excludedFromMeasuredReason?: string | undefined
}

export type FindViewReturnState = {
  query: string
  mode?: FindMode | undefined
  filters: FindFilters
  activeResultId: string | null
  selectedId?: string | null | undefined
  scrollTop: number
}

export type FindSearchRequest = {
  query: string
  filters: FindFilters
  mode: FindMode
  cursor?: string | null | undefined
  limit?: number | undefined
}

export type FindErrorCode =
  | 'SESSION_EXPIRED'
  | 'FORBIDDEN'
  | 'NETWORK_INTERRUPTED'
  | 'RATE_LIMITED'
  | 'TEMPORARY_FAILURE'
  | 'INVALID_INPUT'
  | 'INVALID_RECEIPT'
  | 'UNKNOWN_FAILURE'

export type FindErrorInput =
  | FindErrorCode
  | { code?: unknown, message?: unknown, error?: unknown }
  | Error
  | null
  | undefined

export type FindResultGroupId =
  | 'exact_and_filename'
  | 'content_and_metadata'
  | 'unfiled_and_visual'
  | 'related'

export type FindResultGroup = {
  id: FindResultGroupId
  title: string
  items: readonly FindResultItem[]
}

export type FindSmartViewAttributionItem = {
  id: string
  kind: string
  label: string
  value: string
}

export type FindSmartViewSaveCommand = {
  label: string
  query: string
  mode: FindMode
  filters: FindFilters
  pinToHome: boolean
}

export type FindSmartViewReceipt = {
  id: string
  label: string
  version: number
  pinned?: boolean | undefined
}

export type FindViewProps = {
  showFindConditions?: boolean
  findKey?: string | number | undefined
  query: string
  mode?: FindMode | undefined
  filters?: FindFilters | undefined
  items: readonly FindResultItem[]
  distinctRunCount?: number | null | undefined
  asOf?: string | null | undefined
  scope?: string | null | undefined
  scopeLabel?: string | null | undefined
  nextCursor?: string | null | undefined
  loading?: boolean | undefined
  loadingMore?: boolean | undefined
  offline?: boolean | undefined
  error?: FindErrorInput | undefined
  selectedId?: string | null | undefined
  returnState?: FindViewReturnState | null | undefined
  saveState?: SaveState | undefined
  saveDetail?: string | undefined
  readOnly?: boolean | undefined
  heading?: string | undefined
  showMeasuredOnlyFilter?: boolean | undefined
  showSmartViewActions?: boolean | undefined
  existingSmartViewIds?: readonly string[] | undefined
  onSearch?: ((request: FindSearchRequest) => Promise<void> | void) | undefined
  onLoadMore?:
    | ((cursor: string, request: FindSearchRequest) => Promise<void> | void)
    | undefined
  onOpenItem?:
    | ((item: FindResultItem, state: FindViewReturnState) => void)
    | undefined
  onInspectSource?:
    | ((item: FindResultItem, state: FindViewReturnState) => void)
    | undefined
  onFilterChange?:
    | ((nextFilters: FindFilters, nextMode?: FindMode) => Promise<void> | void)
    | undefined
  onSaveReturnState?: ((state: FindViewReturnState) => void) | undefined
  onSaveSmartView?:
    | ((
        cmd: FindSmartViewSaveCommand,
      ) => Promise<FindSmartViewReceipt | void> | FindSmartViewReceipt | void)
    | undefined
  onOpenNewRecord?: (() => void) | undefined
  onSelectItem?: ((id: string | null) => void) | undefined
  onRetrySync?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
}
