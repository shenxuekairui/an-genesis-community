import type { SaveState } from '../../../../contracts/core.ts'
import type { Execution, Occurred } from '../../../../contracts/records.ts'

export type CalendarEntryKind =
  | 'experiment'
  | 'observation'
  | 'measurement'
  | 'discussion'
  | 'plan'
  | 'todo'
  | 'note'
  | 'reservation'
  | 'return_event'
  | 'file_append'

export type CalendarAvailability = 'managed' | 'external' | 'missing'

export type CalendarTabId = 'daily' | 'undated'

export type IsoDateParts = {
  year: number
  month: number
  day: number
}

export type IsoYearMonthParts = {
  year: number
  month: number
}

export type MonthGridCell = {
  isoDate: string
  year: number
  month: number
  day: number
  /** 0 = Sunday, 1 = Monday, ..., 6 = Saturday */
  weekday: number
  inCurrentMonth: boolean
}

export type CalendarDayEntry = {
  entryId: string
  recordId: string
  version?: number | undefined
  runId?: string | undefined
  code?: string | undefined
  title: string
  summary?: string | undefined
  entryKind: CalendarEntryKind
  topicLabel?: string | undefined
  occurred: Occurred
  /** ISO-8601 capture/entry timestamp, strictly distinct from occurred date/time. */
  recordedAt: string
  /** Original occurred YYYY-MM-DD when this item is a cross-day return or file append. */
  originDate?: string | undefined
  originRecordId?: string | undefined
  originRecordCode?: string | undefined
  isCrossDayEvent?: boolean | undefined
  countsAsRun: boolean
  orderIndex: number
  execution?: Execution | undefined
  availability?: CalendarAvailability | undefined
}

export type CalendarDaySummary = {
  date: string
  totalItems: number
  distinctRunCount: number
  todoCount: number
  crossDayReturnCount: number
}

export type UndatedItem = {
  entryId: string
  recordId: string
  version?: number | undefined
  runId?: string | undefined
  code?: string | undefined
  title: string
  summary?: string | undefined
  entryKind: CalendarEntryKind
  topicLabel?: string | undefined
  occurred: Occurred
  /** ISO-8601 capture/entry timestamp so undated items stay findable without inferring occurred date. */
  recordedAt: string
  execution?: Execution | undefined
  availability?: CalendarAvailability | undefined
}

export type CalendarReturnState = {
  activeTab: CalendarTabId
  selectedMonth: string
  selectedDate: string
  topicFilter: string | null
  selectedEntryId: string | null
  scrollTop: number
}

export type CalendarLibrarySwitchContext = {
  selectedDate: string
  topicFilter: string | null
}

export type CalendarDaySummaryMap = Readonly<Record<string, CalendarDaySummary>>

export type CalendarViewProps = {
  calendarKey?: string | number | undefined
  selectedMonth?: string | undefined
  selectedDate?: string | undefined
  /** Explicit YYYY-MM-DD "today" provided by host (never inferred from ambient system timezone). */
  todayDate?: string | undefined
  entriesByDate?: Readonly<Record<string, readonly CalendarDayEntry[]>> | undefined
  undatedItems?: readonly UndatedItem[] | undefined
  daySummaries?: CalendarDaySummaryMap | readonly CalendarDaySummary[] | undefined
  activeTab?: CalendarTabId | undefined
  topicFilter?: string | null | undefined
  availableTopics?: readonly string[] | undefined
  loading?: boolean | undefined
  offline?: boolean | undefined
  error?: unknown
  saveState?: SaveState | undefined
  saveDetail?: string | undefined
  returnState?: CalendarReturnState | null | undefined
  onSelectDate?: ((isoDate: string, nextMonth: string) => void) | undefined
  onChangeMonth?: ((yearMonth: string) => void) | undefined
  onTabChange?: ((tab: CalendarTabId) => void) | undefined
  onTopicFilterChange?: ((topic: string | null) => void) | undefined
  onOpenEntry?: ((entry: CalendarDayEntry | UndatedItem, returnState: CalendarReturnState) => void) | undefined
  onOpenOriginRecord?:
    | ((originRecordId: string, originDate: string | undefined, returnState: CalendarReturnState) => void)
    | undefined
  onAssignDate?: ((item: UndatedItem, isoDate: string) => Promise<void> | void) | undefined
  onCreateForDate?: ((isoDate: string, topicFilter: string | null) => void) | undefined
  onSwitchToLibrary?: ((context: CalendarLibrarySwitchContext) => void) | undefined
  onRetry?: (() => void) | undefined
}
