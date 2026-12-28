// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  ALLOWED_CALENDAR_ERROR_CODES,
  CalendarView,
  DAY_ONLY_OCCURRED_LABEL,
  DEFAULT_CALENDAR_ERROR_MESSAGE,
  UNDATED_OCCURRED_LABEL,
  addDays,
  buildCalendarIdentity,
  buildMonthGrid,
  computeDaySummary,
  computeDistinctRunCount,
  daysInMonth,
  formatCalendarOccurred,
  formatIsoDate,
  formatRecordedAtLabel,
  isAssignableUndatedItem,
  isLeapYear,
  isValidOptionalCalendarVersion,
  mapCalendarError,
  parseIsoDate,
  shiftDateByMonths,
  shiftMonth,
  sortDayEntries,
  sortUndatedEntries,
  validateLiveUndatedAssignTarget,
  weekdayOf,
  type CalendarDayEntry,
  type CalendarDaySummary,
  type CalendarReturnState,
  type CalendarTabId,
  type UndatedItem,
} from './index.ts'
import {
  DEFAULT_HARNESS_ENTRIES_BY_DATE,
  DEFAULT_HARNESS_UNDATED_ITEMS,
  mountCalendarViewHarness,
} from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Pure Gregorian date math (location-agnostic, zero Date drift)', () => {
  test('leap year rules for 2024, 2000, 1900, and 2026', () => {
    expect(isLeapYear(2024)).toBe(true)
    expect(isLeapYear(2000)).toBe(true)
    expect(isLeapYear(1900)).toBe(false)
    expect(isLeapYear(2100)).toBe(false)
    expect(isLeapYear(2026)).toBe(false)

    expect(daysInMonth(2024, 2)).toBe(29)
    expect(daysInMonth(2000, 2)).toBe(29)
    expect(daysInMonth(1900, 2)).toBe(28)
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2026, 4)).toBe(30)
    expect(daysInMonth(2026, 12)).toBe(31)
    expect(daysInMonth(2026, 13)).toBe(0)
  })

  test('parseIsoDate & formatIsoDate reject invalid Gregorian dates and non-ISO strings', () => {
    expect(parseIsoDate('2026-12-23')).toEqual({ year: 2026, month: 12, day: 23 })
    expect(parseIsoDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 })
    expect(parseIsoDate('2000-02-29')).toEqual({ year: 2000, month: 2, day: 29 })
    expect(parseIsoDate('1900-02-29')).toBeNull()
    expect(parseIsoDate('2026-02-29')).toBeNull()
    expect(parseIsoDate('2026-04-31')).toBeNull()
    expect(parseIsoDate('2026-12-23T00:00:00Z')).toBeNull()
    expect(parseIsoDate('not-a-date')).toBeNull()

    expect(formatIsoDate(2026, 12, 23)).toBe('2026-12-23')
    expect(formatIsoDate(2024, 2, 29)).toBe('2024-02-29')
    expect(() => formatIsoDate(1900, 2, 29)).toThrow(RangeError)
  })

  test('weekdayOf computes exact weekdays across centuries without Date', () => {
    expect(weekdayOf(2026, 12, 22)).toBe(2) // Tuesday
    expect(weekdayOf(2026, 12, 23)).toBe(3) // Wednesday (matches P7 design screen)
    expect(weekdayOf(2024, 2, 29)).toBe(4) // Thursday
    expect(weekdayOf(2000, 1, 1)).toBe(6) // Saturday
    expect(weekdayOf(1970, 1, 1)).toBe(4) // Thursday
    expect(weekdayOf(1900, 2, 28)).toBe(3) // Wednesday
    expect(weekdayOf(1900, 3, 1)).toBe(4) // Thursday (no Feb 29 in 1900)
  })

  test('shiftMonth, shiftDateByMonths, and addDays cross month/year/leap boundaries cleanly', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
    expect(shiftMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftMonth('2024-02', -14)).toBe('2022-12')

    expect(shiftDateByMonths('2024-01-31', 1)).toBe('2024-02-29')
    expect(shiftDateByMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(shiftDateByMonths('2026-12-31', 1)).toBe('2027-01-31')

    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addDays('2024-02-29', 1)).toBe('2024-03-01')
    expect(addDays('1900-02-28', 1)).toBe('1900-03-01')
    expect(addDays('2000-02-28', 1)).toBe('2000-02-29')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
    expect(addDays('2026-12-23', -1)).toBe('2026-12-22')
  })

  test('buildMonthGrid builds Monday-first grid with exact YYYY-MM-DD keys and zero Date calls', () => {
    const dateSpy = vi.spyOn(globalThis, 'Date').mockImplementation(() => {
      throw new Error('Date constructor must never be called by calendar math')
    })
    try {
      const dec2026 = buildMonthGrid(2026, 12)
      expect(dec2026).toHaveLength(35)
      expect(dec2026[0]).toMatchObject({
        isoDate: '2026-11-30',
        weekday: 1, // Monday
        inCurrentMonth: false,
      })
      expect(dec2026[1]).toMatchObject({
        isoDate: '2026-12-01',
        weekday: 2, // Tuesday
        inCurrentMonth: true,
      })
      expect(dec2026[31]).toMatchObject({
        isoDate: '2026-12-31',
        weekday: 4, // Thursday
        inCurrentMonth: true,
      })
      expect(dec2026[34]).toMatchObject({
        isoDate: '2027-01-03',
        weekday: 0, // Sunday
        inCurrentMonth: false,
      })

      // Leap month Feb 2024
      const feb2024 = buildMonthGrid(2024, 2)
      expect(feb2024.some((cell) => cell.isoDate === '2024-02-29' && cell.inCurrentMonth)).toBe(true)
      // Non-leap century Feb 1900 has no Feb 29
      const feb1900 = buildMonthGrid(1900, 2)
      expect(feb1900.some((cell) => cell.isoDate === '1900-02-29')).toBe(false)
      expect(dateSpy).not.toHaveBeenCalled()
    } finally {
      dateSpy.mockRestore()
    }
  })
})

describe('AC07 cross-midnight experiment, next-day NMR return, & distinct run deduplication', () => {
  test('computeDistinctRunCount deduplicates strictly by runId and never counts returns/appends/discussions/reservations/plans', () => {
    const day22 = DEFAULT_HARNESS_ENTRIES_BY_DATE['2026-12-22']!
    const day23 = DEFAULT_HARNESS_ENTRIES_BY_DATE['2026-12-23']!
    const day24 = DEFAULT_HARNESS_ENTRIES_BY_DATE['2026-12-24']!

    expect(computeDistinctRunCount(day22)).toBe(3) // E-017, E-018, E-019 (reservation excluded)
    expect(computeDistinctRunCount(day23)).toBe(1) // E-020 only (NMR return, discussion, todo excluded)
    expect(computeDistinctRunCount(day24)).toBe(0) // file_append & chore only

    // Merging all three days + duplicate run reference + mislabeled countsAsRun on non-run kinds
    const syntheticEdgeEntries: CalendarDayEntry[] = [
      ...day22,
      ...day23,
      ...day24,
      {
        ...day22[1]!, // duplicate reference to run-e018
        entryId: 'ent-e018-dup-ref',
      },
      {
        entryId: 'ent-bad-flag-return',
        recordId: 'rec-bad-return',
        runId: 'run-e999',
        title: '误标 countsAsRun 的回传事件',
        entryKind: 'return_event',
        occurred: { localDate: '2026-12-23', precision: 'day' },
        recordedAt: '2026-12-23T12:00:00+08:00',
        isCrossDayEvent: true,
        countsAsRun: true,
        orderIndex: 10,
      },
      {
        entryId: 'ent-cancelled-plan',
        recordId: 'rec-cancelled-plan',
        runId: 'run-cancelled',
        title: '未执行的取消计划',
        entryKind: 'plan',
        execution: 'cancelled',
        occurred: { localDate: '2026-12-23', precision: 'day' },
        recordedAt: '2026-12-23T12:30:00+08:00',
        countsAsRun: true,
        orderIndex: 11,
      },
      {
        entryId: 'ent-bad-flag-reservation',
        recordId: 'rec-bad-res',
        runId: 'run-res',
        title: '误标 countsAsRun 的预约',
        entryKind: 'reservation',
        occurred: { localDate: '2026-12-23', precision: 'day' },
        recordedAt: '2026-12-23T13:00:00+08:00',
        countsAsRun: true,
        orderIndex: 12,
      },
    ]

    expect(computeDistinctRunCount(syntheticEdgeEntries)).toBe(4)
    expect(computeDaySummary('2026-12-23', day23)).toEqual({
      date: '2026-12-23',
      totalItems: 4,
      distinctRunCount: 1,
      todoCount: 1,
      crossDayReturnCount: 1,
    })
  })

  test('E-018 is reachable from both 12-22 and 12-23, and "打开原实验" passes exact originRecordId, originDate & returnState', async () => {
    const user = userEvent.setup()
    const onOpenEntry = vi.fn()
    const onOpenOriginRecord = vi.fn()

    function ControlledWrapper() {
      const [selectedDate, setSelectedDate] = useState('2026-12-23')
      const [selectedMonth, setSelectedMonth] = useState('2026-12')
      return (
        <CalendarView
          selectedDate={selectedDate}
          selectedMonth={selectedMonth}
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          onSelectDate={(date, month) => {
            setSelectedDate(date)
            setSelectedMonth(month)
          }}
          onChangeMonth={setSelectedMonth}
          onOpenEntry={onOpenEntry}
          onOpenOriginRecord={(originRecordId, originDate, returnState) => {
            onOpenOriginRecord(originRecordId, originDate, returnState)
            if (originDate) setSelectedDate(originDate)
          }}
        />
      )
    }

    render(
      <StrictMode>
        <ControlledWrapper />
      </StrictMode>,
    )

    // 12-23 shows 4 items / 1 distinct run / 1 todo / 1 cross-day return
    expect(screen.getByTestId('selected-day-heading').textContent).toContain('12 月 23 日 · 星期三')
    expect(screen.getByTestId('selected-day-summary').textContent).toContain(
      '4 条事项 / 1 次新实验 / 1 项待办 / 1 条跨日回传',
    )
    expect(screen.getByTestId('distinct-run-banner').textContent).toContain(
      '独立运行计数（按运行 ID 去重）：当日 1 次',
    )

    const returnCard = screen.getByTestId('calendar-entry-ent-nmr-return-e018')
    expect(returnCard.getAttribute('data-cross-day')).toBe('true')
    expect(within(returnCard).getByText(/收到昨日 B 组的核磁数据/)).toBeTruthy()
    expect(
      within(returnCard).getByTestId('cross-day-note-ent-nmr-return-e018').textContent,
    ).toContain('关联 E-018，原实验日期仍为 2026-12-22（不增加运行次数）')

    // Click "打开原实验" -> jumps to 12-22 and calls onOpenOriginRecord with exact arguments
    await user.click(within(returnCard).getByRole('button', { name: /打开原实验/ }))
    expect(onOpenOriginRecord).toHaveBeenCalledTimes(1)
    expect(onOpenOriginRecord).toHaveBeenCalledWith(
      'rec-e018',
      '2026-12-22',
      expect.objectContaining({
        activeTab: 'daily',
        selectedMonth: '2026-12',
        selectedDate: '2026-12-23',
        topicFilter: null,
        selectedEntryId: 'ent-nmr-return-e018',
      }),
    )

    // Now on 12-22: E-018 is directly reachable and distinct run count is 3
    expect(screen.getByTestId('selected-day-heading').textContent).toContain('12 月 22 日 · 星期二')
    expect(screen.getByTestId('distinct-run-banner').textContent).toContain(
      '独立运行计数（按运行 ID 去重）：当日 3 次',
    )
    const originCard = screen.getByTestId('calendar-entry-ent-e018')
    await user.click(within(originCard).getByRole('button', { name: /查看记录/ }))
    expect(onOpenEntry).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: 'rec-e018', code: 'E-018' }),
      expect.objectContaining({
        selectedDate: '2026-12-22',
        selectedEntryId: 'ent-e018',
      }),
    )
  })
})

describe('AC07 "日期待补" tab (unknown occurred date never inferred)', () => {
  test('sortUndatedEntries orders by recordedAt descending with stable entryId tie-break', () => {
    const items: UndatedItem[] = [
      {
        entryId: 'b-item',
        recordId: 'r-b',
        title: '同秒条目 B',
        entryKind: 'note',
        occurred: { localDate: null, precision: 'unknown' },
        recordedAt: '2026-12-20T08:00:00Z',
      },
      {
        entryId: 'a-item',
        recordId: 'r-a',
        title: '同秒条目 A',
        entryKind: 'note',
        occurred: { localDate: null, precision: 'unknown' },
        recordedAt: '2026-12-20T16:00:00+08:00', // exact same instant as 08:00:00Z
      },
      {
        entryId: 'newest-item',
        recordId: 'r-new',
        title: '最新录入条目',
        entryKind: 'note',
        occurred: { localDate: null, precision: 'unknown' },
        recordedAt: '2026-12-21T01:00:00Z',
      },
    ]

    const sorted = sortUndatedEntries(items)
    expect(sorted.map((item) => item.entryId)).toEqual(['newest-item', 'a-item', 'b-item'])
    expect(formatCalendarOccurred({ localDate: null, precision: 'unknown' })).toBe(
      UNDATED_OCCURRED_LABEL,
    )
    expect(formatRecordedAtLabel('2026-12-21T16:40:00+08:00')).toBe('2026-12-21 16:40:00 (+08:00)')
    expect(formatRecordedAtLabel('2026-12-21T16:40Z')).toBe('2026-12-21 16:40 (UTC)')
  })

  test('renders undated items with separate 录入时间, never guesses occurred date, and validates explicit date assignment via Dialog', async () => {
    const user = userEvent.setup()
    const onOpenEntry = vi.fn()
    const onAssignDate = vi.fn().mockResolvedValue(undefined)

    render(
      <StrictMode>
        <CalendarView
          selectedDate="2026-12-23"
          selectedMonth="2026-12"
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          onOpenEntry={onOpenEntry}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('undated-count-badge').textContent).toBe('2')

    const undatedTab = screen.getByRole('tab', { name: /日期待补/ })
    await user.click(undatedTab)
    expect(undatedTab.getAttribute('aria-selected')).toBe('true')

    const panel = screen.getByTestId('undated-panel')
    expect(panel.textContent).toContain('发生日期未知（系统未根据录入或上传时间推断发生日）')

    const listItems = within(screen.getByTestId('undated-entry-list')).getAllByRole('listitem')
    expect(listItems).toHaveLength(2)
    // Newest recordedAt first: 2026-12-21 before 2026-12-19
    expect(listItems[0]!.textContent).toContain('历史白板照片：pH 梯度筛选思路草图')
    expect(listItems[0]!.textContent).toContain(UNDATED_OCCURRED_LABEL)
    expect(listItems[0]!.textContent).toContain('录入时间：2026-12-21 16:40:00 (+08:00)')
    expect(listItems[1]!.textContent).toContain('旧实验本扫描件：早期电极预处理手记')
    expect(listItems[1]!.textContent).toContain('录入时间：2026-12-19 10:15:00 (+08:00)')

    // Open undated record passes activeTab: 'undated' in returnState
    await user.click(within(listItems[0]!).getByRole('button', { name: /打开记录/ }))
    expect(onOpenEntry).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: 'undated-hist-01' }),
      expect.objectContaining({
        activeTab: 'undated',
        selectedEntryId: 'undated-hist-01',
      }),
    )

    // Open assign date dialog -> initial focus on safe "取消", input is completely empty (no auto-guess!)
    const assignTrigger = within(listItems[0]!).getByRole('button', { name: /补充发生日期/ })
    await user.click(assignTrigger)

    const cancelBtn = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)

    const dateInput = screen.getByLabelText(/实际发生日期/) as HTMLInputElement
    expect(dateInput.value).toBe('')

    // Submitting blank input fails validation and does not call onAssignDate
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))
    expect(onAssignDate).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('请输入有效的公历日期')

    // Escape dismisses when not submitting
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '确认补录日期' })).toBeNull()
    })
    expect(document.activeElement).toBe(assignTrigger)

    // Reopen, enter explicit valid Gregorian date and confirm
    await user.click(assignTrigger)
    fireEvent.change(screen.getByLabelText(/实际发生日期/), { target: { value: '2026-12-20' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))

    await waitFor(() => {
      expect(onAssignDate).toHaveBeenCalledWith(
        expect.objectContaining({ entryId: 'undated-hist-01', recordId: 'rec-hist-01' }),
        '2026-12-20',
      )
    })
    // Focus returns without stranding on document.body
    expect(document.activeElement).not.toBe(document.body)
  })

  test('assign-date failure displays allowlisted error message without leaking raw details and keeps dialog open', async () => {
    const user = userEvent.setup()
    const onAssignDate = vi
      .fn()
      .mockRejectedValue(
        new Error('Bearer secret_token_xyz https://db.internal/assign-date C:\\secret\\path'),
      )

    render(
      <StrictMode>
        <CalendarView
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={{}}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    fireEvent.change(screen.getByLabelText(/实际发生日期/), { target: { value: '2026-12-20' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(DEFAULT_CALENDAR_ERROR_MESSAGE)
    })
    expect(screen.getByRole('alert').textContent).not.toContain('secret_token_xyz')
    expect(screen.getByRole('alert').textContent).not.toContain('db.internal')
    expect(screen.getByRole('button', { name: '确认补录日期' })).toBeTruthy()
  })
})

describe('Untimed (precision: day) ordering, timed items, chores-only / empty days, & honest read-only mode', () => {
  test('sortDayEntries orders timed entries chronologically and untimed entries by orderIndex without 00:00 fabrication', () => {
    const entries: CalendarDayEntry[] = [
      {
        entryId: 'untimed-2',
        recordId: 'r-u2',
        title: '无时刻事项二',
        entryKind: 'note',
        occurred: { localDate: '2026-12-23', precision: 'day' },
        recordedAt: '2026-12-23T11:00:00+08:00',
        countsAsRun: false,
        orderIndex: 2,
      },
      {
        entryId: 'timed-late',
        recordId: 'r-t2',
        title: '晚间实验',
        entryKind: 'experiment',
        runId: 'run-late',
        occurred: {
          localDate: '2026-12-23',
          localTime: '22:40',
          zone: 'Asia/Shanghai',
          precision: 'minute',
        },
        recordedAt: '2026-12-23T22:45:00+08:00',
        countsAsRun: true,
        orderIndex: 5,
      },
      {
        entryId: 'untimed-0',
        recordId: 'r-u0',
        title: '无时刻事项一',
        entryKind: 'todo',
        occurred: { localDate: '2026-12-23', precision: 'day' },
        recordedAt: '2026-12-23T15:00:00+08:00',
        countsAsRun: false,
        orderIndex: 0,
      },
      {
        entryId: 'timed-early',
        recordId: 'r-t1',
        title: '上午实验',
        entryKind: 'experiment',
        runId: 'run-early',
        occurred: {
          localDate: '2026-12-23',
          localTime: '08:15:30',
          zone: 'Asia/Shanghai',
          precision: 'second',
        },
        recordedAt: '2026-12-23T08:20:00+08:00',
        countsAsRun: true,
        orderIndex: 9,
      },
    ]

    const sorted = sortDayEntries(entries)
    expect(sorted.map((item) => item.entryId)).toEqual([
      'timed-early',
      'timed-late',
      'untimed-0',
      'untimed-2',
    ])

    expect(formatCalendarOccurred(entries[0]!.occurred)).toBe(DAY_ONLY_OCCURRED_LABEL)
    expect(formatCalendarOccurred(entries[0]!.occurred)).not.toContain('00:00')
    expect(formatCalendarOccurred(entries[1]!.occurred)).toBe('22:40 · Asia/Shanghai')
    expect(formatCalendarOccurred(entries[3]!.occurred)).toBe('08:15:30 · Asia/Shanghai')
  })

  test('renders precision:day entries in exact orderIndex without 00:00, chores-only day honestly, and empty day honestly', async () => {
    const user = userEvent.setup()

    render(
      <StrictMode>
        <CalendarView
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={[]}
          onCreateForDate={vi.fn()}
        />
      </StrictMode>,
    )

    const grid = screen.getByRole('grid')
    const items23 = within(screen.getByTestId('daily-entry-list')).getAllByRole('listitem')
    expect(items23.map((el) => el.getAttribute('data-testid'))).toEqual([
      'calendar-entry-ent-e020',
      'calendar-entry-ent-nmr-return-e018',
      'calendar-entry-ent-disc-1223',
      'calendar-entry-ent-todo-1223',
    ])
    expect(screen.getByTestId('daily-entry-list').textContent).toContain(DAY_ONLY_OCCURRED_LABEL)
    expect(screen.getByTestId('daily-entry-list').textContent).not.toContain('00:00')

    // Click chores-only day 2026-12-24 (0 runs, 2 items)
    const day24Btn = within(grid).getByRole('button', { name: /2026 年 12 月 24 日/ })
    await user.click(day24Btn)
    expect(screen.getByTestId('selected-day-summary').textContent).toContain(
      '2 条事项 / 0 次新实验 / 1 项待办',
    )
    expect(screen.getByTestId('chores-only-banner').textContent).toContain('当日无新增实验运行')

    // Click empty day 2026-12-25 (0 items)
    const day25Btn = within(grid).getByRole('button', { name: /2026 年 12 月 25 日/ })
    await user.click(day25Btn)
    expect(screen.getByTestId('daily-empty-state').textContent).toContain('12 月 25 日 暂无记录')
  })

  test('renders SaveStatus, daySummaries indicators for unloaded dates, and disables mutations honestly when callbacks omitted', () => {
    const externalSummaries: CalendarDaySummary[] = [
      {
        date: '2026-12-10',
        totalItems: 5,
        distinctRunCount: 2,
        todoCount: 1,
        crossDayReturnCount: 1,
      },
    ]

    render(
      <StrictMode>
        <CalendarView
          selectedDate="2026-12-23"
          selectedMonth="2026-12"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          daySummaries={externalSummaries}
          saveState={{ state: 'local' }}
          offline
        />
      </StrictMode>,
    )

    // SaveStatus rendered honestly
    expect(screen.getByText('仅本机')).toBeTruthy()
    // Unloaded summary date shows accurate accessible label on grid cell
    const day10Btn = screen.getByRole('button', { name: /2026 年 12 月 10 日/ })
    expect(day10Btn.getAttribute('aria-label')).toContain('5 条事项')
    expect(day10Btn.getAttribute('aria-label')).toContain('2 次独立运行')
    expect(day10Btn.getAttribute('aria-label')).toContain('1 条跨日回传')

    // Missing mutation ports & missing todayDate are disabled honestly
    expect((screen.getByRole('button', { name: /补记一条/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /按课题浏览/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /未指定今天日期/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Month navigation, keyboard arrow navigation, topic filtering, & return-state preservation', () => {
  test('month navigation, today button, calendar grid keyboard arrows, and tablist arrows work accurately', async () => {
    const user = userEvent.setup()

    render(
      <StrictMode>
        <CalendarView
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
        />
      </StrictMode>,
    )

    // Next month crosses year boundary: 2026-12 -> 2027-01
    await user.click(screen.getByRole('button', { name: '下个月' }))
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2027 年 1 月')

    // Jump back to explicit todayDate (2026-12-23)
    await user.click(screen.getByRole('button', { name: /回到今天/ }))
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2026 年 12 月')
    expect(screen.getByTestId('selected-day-heading').textContent).toContain('12 月 23 日 · 星期三')

    // Keyboard arrow navigation inside month grid
    const grid = screen.getByRole('grid')
    const btn23 = within(grid).getByRole('button', { name: /2026 年 12 月 23 日/ })
    btn23.focus()
    expect(document.activeElement).toBe(btn23)

    // ArrowLeft -> 2026-12-22
    fireEvent.keyDown(btn23, { key: 'ArrowLeft' })
    const btn22 = within(grid).getByRole('button', { name: /2026 年 12 月 22 日/ })
    expect(document.activeElement).toBe(btn22)

    // ArrowRight -> 2026-12-23
    fireEvent.keyDown(btn22, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(btn23)

    // Home -> Monday of that week (2026-12-21)
    fireEvent.keyDown(btn23, { key: 'Home' })
    const btn21 = within(grid).getByRole('button', { name: /2026 年 12 月 21 日/ })
    expect(document.activeElement).toBe(btn21)

    // End -> Sunday of that week (2026-12-27)
    fireEvent.keyDown(btn21, { key: 'End' })
    const btn27 = within(grid).getByRole('button', { name: /2026 年 12 月 27 日/ })
    expect(document.activeElement).toBe(btn27)

    // ArrowDown -> +7 days (2027-01-03, in trailing week row)
    fireEvent.keyDown(btn27, { key: 'ArrowDown' })
    const btnJan3 = within(grid).getByRole('button', { name: /2027 年 1 月 3 日/ })
    expect(document.activeElement).toBe(btnJan3)

    // ArrowRight from last cell of Dec grid (2027-01-03) -> advances month to 2027-01 and focuses 2027-01-04
    fireEvent.keyDown(btnJan3, { key: 'ArrowRight' })
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2027 年 1 月')
    const btnJan4 = within(screen.getByRole('grid')).getByRole('button', {
      name: /2027 年 1 月 4 日/,
    })
    expect(document.activeElement).toBe(btnJan4)

    // Tablist keyboard navigation: ArrowRight / Home / End
    const dailyTab = screen.getByRole('tab', { name: /按日浏览/ })
    const undatedTab = screen.getByRole('tab', { name: /日期待补/ })
    dailyTab.focus()
    fireEvent.keyDown(dailyTab, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(undatedTab)
    expect(undatedTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(undatedTab, { key: 'Home' })
    expect(document.activeElement).toBe(dailyTab)
    expect(dailyTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(dailyTab, { key: 'End' })
    expect(document.activeElement).toBe(undatedTab)
    expect(undatedTab.getAttribute('aria-selected')).toBe('true')
  })

  test('topic filtering and returnState preservation restore exact tab, date, filter, selected entry, and focus', async () => {
    const user = userEvent.setup()
    let capturedReturnState: CalendarReturnState | null = null

    const { unmount } = render(
      <StrictMode>
        <CalendarView
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          onOpenEntry={(_entry, ret) => {
            capturedReturnState = ret
          }}
        />
      </StrictMode>,
    )

    // Filter by topic "苹果酸筛选" -> shows only the 2 matching entries on 12-23
    const select = screen.getByLabelText('课题筛选')
    await user.selectOptions(select, '苹果酸筛选')
    const filteredItems = within(screen.getByTestId('daily-entry-list')).getAllByRole('listitem')
    expect(filteredItems).toHaveLength(2)

    // Simulate scroll & open entry
    const panel = screen.getByTestId('daily-timeline-panel')
    panel.scrollTop = 148
    await user.click(within(filteredItems[1]!).getByRole('button', { name: /查看依据/ }))

    expect(capturedReturnState).toEqual({
      activeTab: 'daily',
      selectedMonth: '2026-12',
      selectedDate: '2026-12-23',
      topicFilter: '苹果酸筛选',
      selectedEntryId: 'ent-disc-1223',
      scrollTop: 148,
    })

    unmount()

    // Remount with captured returnState -> restores topic filter, selected entry highlight, scrollTop & focus
    render(
      <StrictMode>
        <CalendarView
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          returnState={capturedReturnState}
          onOpenEntry={vi.fn()}
        />
      </StrictMode>,
    )

    expect((screen.getByLabelText('课题筛选') as HTMLSelectElement).value).toBe('苹果酸筛选')
    const restoredCard = screen.getByTestId('calendar-entry-ent-disc-1223')
    expect(restoredCard.getAttribute('data-selected')).toBe('true')
    expect(screen.getByTestId('daily-timeline-panel').scrollTop).toBe(148)
    expect(document.activeElement).toBe(
      within(restoredCard).getByRole('button', { name: /查看依据/ }),
    )
  })
})

describe('Synchronous calendarKey isolation, safe error mapping, & harness smoke test', () => {
  test('buildCalendarIdentity isolates 0 vs -0, NaN vs "NaN", and string vs number keys', () => {
    expect(buildCalendarIdentity(0)).not.toBe(buildCalendarIdentity(-0))
    expect(buildCalendarIdentity(Number.NaN)).toBe(buildCalendarIdentity(Number.NaN))
    expect(buildCalendarIdentity(Number.NaN)).not.toBe(buildCalendarIdentity('NaN'))
    expect(buildCalendarIdentity(1)).not.toBe(buildCalendarIdentity('1'))
    expect(buildCalendarIdentity(undefined)).not.toBe(buildCalendarIdentity('undefined'))
  })

  test('switching calendarKey synchronously resets UI state and rejects late async onAssignDate callbacks', async () => {
    const user = userEvent.setup()
    let resolveAssign: (() => void) | null = null
    const onAssignDate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAssign = resolve
        }),
    )

    function KeySwitchHost() {
      const [calKey, setCalKey] = useState<string | number>(0)
      return (
        <div>
          <button type="button" onClick={() => setCalKey(-0)}>
            switch-neg-zero
          </button>
          <button type="button" onClick={() => setCalKey(Number.NaN)}>
            switch-nan
          </button>
          <button type="button" onClick={() => setCalKey('NaN')}>
            switch-str-nan
          </button>
          <CalendarView
            calendarKey={calKey}
            todayDate="2026-12-23"
            entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
            undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
            onAssignDate={onAssignDate}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <KeySwitchHost />
      </StrictMode>,
    )

    // Switch to undated tab, set topic filter, open assign dialog, start pending submission
    await user.selectOptions(screen.getByLabelText('课题筛选'), '苹果酸筛选')
    await user.click(screen.getByRole('tab', { name: /日期待补/ }))
    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    fireEvent.change(screen.getByLabelText(/实际发生日期/), { target: { value: '2026-12-20' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))
    expect(onAssignDate).toHaveBeenCalledTimes(1)

    // Escape cannot dismiss while submitting
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('button', { name: '提交中…' })).toBeTruthy()

    // Switch calendarKey from 0 to -0 synchronously resets tab, filter, and closes dialog
    await user.click(screen.getByRole('button', { name: 'switch-neg-zero' }))
    expect(screen.getByRole('tab', { name: /按日浏览/ }).getAttribute('aria-selected')).toBe('true')
    expect((screen.getByLabelText('课题筛选') as HTMLSelectElement).value).toBe('')
    expect(screen.queryByRole('button', { name: '确认补录日期' })).toBeNull()

    // Resolving late promise from previous scope must NOT display stale success banner
    await act(async () => {
      resolveAssign?.()
      await Promise.resolve()
    })
    expect(screen.queryByText(/已提交将/)).toBeNull()

    // Switch from NaN to 'NaN' also resets cleanly without render loop
    await user.click(screen.getByRole('button', { name: 'switch-nan' }))
    await user.click(screen.getByRole('tab', { name: /日期待补/ }))
    expect(screen.getByRole('tab', { name: /日期待补/ }).getAttribute('aria-selected')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'switch-str-nan' }))
    expect(screen.getByRole('tab', { name: /按日浏览/ }).getAttribute('aria-selected')).toBe('true')
  })

  test('maps allowlisted error codes safely and never echoes raw errors, URLs, paths, or tokens', () => {
    for (const code of ALLOWED_CALENDAR_ERROR_CODES) {
      const mapped = mapCalendarError({ code })
      expect(mapped).not.toBe(DEFAULT_CALENDAR_ERROR_MESSAGE)
      expect(mapped.length).toBeGreaterThan(4)
    }

    const secretError = new Error(
      'Bearer tok_super_secret_987 https://internal.db.local/api C:\\Users\\admin\\.env',
    )
    expect(mapCalendarError(secretError)).toBe(DEFAULT_CALENDAR_ERROR_MESSAGE)
    expect(mapCalendarError({ code: 'UNLISTED_SQL_ERR_42' })).toBe(DEFAULT_CALENDAR_ERROR_MESSAGE)

    render(
      <StrictMode>
        <CalendarView
          selectedDate="2026-12-23"
          entriesByDate={{}}
          error={secretError}
          onRetry={vi.fn()}
        />
      </StrictMode>,
    )

    const banner = screen.getByTestId('calendar-error-banner')
    expect(banner.textContent).toContain(DEFAULT_CALENDAR_ERROR_MESSAGE)
    expect(banner.textContent).not.toContain('tok_super_secret_987')
    expect(banner.textContent).not.toContain('internal.db.local')
    expect(banner.textContent).not.toContain('.env')
  })

  test('mountCalendarViewHarness StrictMode smoke test runs full AC07 flow with zero network calls', async () => {
    const user = userEvent.setup()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Harness must never perform network calls')
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const harness = mountCalendarViewHarness(container)

    try {
      await waitFor(() => {
        expect(within(container).getByTestId('calendar-view')).toBeTruthy()
      })

      // Open original experiment from 12-23 NMR cross-day return -> jumps to 12-22
      const returnCard = within(container).getByTestId('calendar-entry-ent-nmr-return-e018')
      await user.click(within(returnCard).getByRole('button', { name: /打开原实验/ }))
      expect(harness.log.openedOrigins).toHaveLength(1)
      expect(harness.getState().selectedDate).toBe('2026-12-22')

      // Switch to undated tab and assign explicit date to first undated historical note
      await user.click(within(container).getByRole('tab', { name: /日期待补/ }))
      expect(harness.getState().activeTab).toBe('undated' as CalendarTabId)
      await user.click(within(container).getAllByRole('button', { name: /补充发生日期/ })[0]!)
      fireEvent.change(within(container).getByLabelText(/实际发生日期/), {
        target: { value: '2026-12-18' },
      })
      await user.click(within(container).getByRole('button', { name: '确认补录日期' }))

      await waitFor(() => {
        expect(harness.log.assignedDates).toHaveLength(1)
      })
      expect(harness.getState().undatedItems).toHaveLength(1)
      // Fallback focus restored without stranding on document.body even after item left undated list
      expect(document.activeElement).not.toBe(document.body)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      harness.unmount()
      container.remove()
      fetchSpy.mockRestore()
    }
  })
})

describe('Adversarial audit regression guards (boundaries, controlled sync, returnState, & ARIA)', () => {
  test('controlled selectedMonth without onChangeMonth disables prev/next buttons and suppresses dishonest navigation', async () => {
    const user = userEvent.setup()

    render(
      <StrictMode>
        <CalendarView
          selectedMonth="2026-12"
          selectedDate="2026-12-23"
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
        />
      </StrictMode>,
    )

    const prevBtn = screen.getByRole('button', { name: '上个月' }) as HTMLButtonElement
    const nextBtn = screen.getByRole('button', { name: '下个月' }) as HTMLButtonElement
    expect(prevBtn.disabled).toBe(true)
    expect(nextBtn.disabled).toBe(true)

    await user.click(nextBtn)
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2026 年 12 月')

    // Pressing PageDown / ArrowRight across month edge must NOT emit a dishonest month-change announcement
    const grid = screen.getByRole('grid')
    const lastCell = within(grid).getByRole('button', { name: /2027 年 1 月 3 日/ })
    lastCell.focus()
    fireEvent.keyDown(lastCell, { key: 'ArrowRight' })
    fireEvent.keyDown(lastCell, { key: 'PageDown' })

    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2026 年 12 月')
    expect(document.activeElement).toBe(lastCell)
    const liveRegions = document.querySelectorAll('[aria-live="polite"]')
    for (const region of liveRegions) {
      expect(region.textContent ?? '').not.toContain('已切换至')
    }
  })

  test('controlled selectedDate crossing months syncs uncontrolled internalMonth without overriding manual browsing', async () => {
    const user = userEvent.setup()

    function ControlledDateOnlyHost() {
      const [date, setDate] = useState('2026-12-23')
      return (
        <div>
          <button type="button" onClick={() => setDate('2027-02-14')}>
            jump-feb-2027
          </button>
          <button type="button" onClick={() => setDate('2026-11-08')}>
            jump-nov-2026
          </button>
          <CalendarView
            selectedDate={date}
            todayDate="2026-12-23"
            entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
            onSelectDate={(nextDate) => setDate(nextDate)}
          />
        </div>
      )
    }

    render(
      <StrictMode>
        <ControlledDateOnlyHost />
      </StrictMode>,
    )

    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2026 年 12 月')

    // Manual month browsing still works freely while selectedDate stays unchanged
    await user.click(screen.getByRole('button', { name: '下个月' }))
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2027 年 1 月')

    // Controlled selectedDate crossing to 2027-02 syncs uncontrolled internalMonth synchronously
    await user.click(screen.getByRole('button', { name: 'jump-feb-2027' }))
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2027 年 2 月')
    expect(screen.getByTestId('selected-day-heading').textContent).toContain('2 月 14 日')

    // Crossing backwards to 2026-11 also syncs internalMonth cleanly
    await user.click(screen.getByRole('button', { name: 'jump-nov-2026' }))
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('2026 年 11 月')
    expect(screen.getByTestId('selected-day-heading').textContent).toContain('11 月 8 日')
  })

  test('year 0001-01 and 9999-12 boundaries never throw RangeError in math helpers or CalendarView rendering', () => {
    // Pure math helpers clamp cleanly without throwing
    expect(shiftMonth('0001-01', -1)).toBe('0001-01')
    expect(shiftMonth('0001-02', -12)).toBe('0001-01')
    expect(shiftMonth('9999-12', 1)).toBe('9999-12')
    expect(shiftMonth('9999-06', 12)).toBe('9999-12')

    expect(shiftDateByMonths('0001-01-15', -1)).toBe('0001-01-15')
    expect(shiftDateByMonths('9999-12-31', 1)).toBe('9999-12-31')

    expect(addDays('0001-01-01', -1)).toBe('0001-01-01')
    expect(addDays('0001-01-03', -7)).toBe('0001-01-01')
    expect(addDays('9999-12-31', 1)).toBe('9999-12-31')
    expect(addDays('9999-12-28', 7)).toBe('9999-12-31')

    const jan0001 = buildMonthGrid(1, 1)
    expect(jan0001[0]).toMatchObject({ isoDate: '0001-01-01', weekday: 1, inCurrentMonth: true })
    expect(jan0001.every((cell) => cell.year >= 1 && cell.year <= 9999)).toBe(true)

    const dec9999 = buildMonthGrid(9999, 12)
    // Dec 9999 starts Wed (2 leading days) + 31 days = 33 cells; trailing 10000-01-01/02 omitted cleanly
    expect(dec9999).toHaveLength(33)
    expect(dec9999[0]).toMatchObject({ isoDate: '9999-11-29', weekday: 1, inCurrentMonth: false })
    expect(dec9999[dec9999.length - 1]).toMatchObject({
      isoDate: '9999-12-31',
      weekday: 5,
      inCurrentMonth: true,
    })

    // Rendering CalendarView at 0001-01 disables prev month and handles keyboard boundaries safely
    const { rerender } = render(
      <StrictMode>
        <CalendarView selectedDate="0001-01-01" entriesByDate={{}} />
      </StrictMode>,
    )
    expect((screen.getByRole('button', { name: '上个月' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '下个月' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    const firstDayBtn = within(screen.getByRole('grid')).getByRole('button', {
      name: /1 年 1 月 1 日/,
    })
    firstDayBtn.focus()
    fireEvent.keyDown(firstDayBtn, { key: 'ArrowLeft' })
    fireEvent.keyDown(firstDayBtn, { key: 'ArrowUp' })
    fireEvent.keyDown(firstDayBtn, { key: 'PageUp' })
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('1 年 1 月')

    // Rendering CalendarView at 9999-12 disables next month and handles keyboard boundaries safely
    rerender(
      <StrictMode>
        <CalendarView selectedDate="9999-12-31" entriesByDate={{}} />
      </StrictMode>,
    )
    expect((screen.getByRole('button', { name: '上个月' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    expect((screen.getByRole('button', { name: '下个月' }) as HTMLButtonElement).disabled).toBe(true)
    const lastDayBtn = within(screen.getByRole('grid')).getByRole('button', {
      name: /9999 年 12 月 31 日/,
    })
    lastDayBtn.focus()
    fireEvent.keyDown(lastDayBtn, { key: 'ArrowRight' })
    fireEvent.keyDown(lastDayBtn, { key: 'ArrowDown' })
    fireEvent.keyDown(lastDayBtn, { key: 'PageDown' })
    expect(screen.getByTestId('calendar-month-heading').textContent).toBe('9999 年 12 月')
  })

  test('returnState restores scrollTop, selection, and focus after loading true -> false transition and resyncs on same calendarKey', async () => {
    const user = userEvent.setup()

    const dailyReturn: CalendarReturnState = {
      activeTab: 'daily',
      selectedMonth: '2026-12',
      selectedDate: '2026-12-23',
      topicFilter: '苹果酸筛选',
      selectedEntryId: 'ent-disc-1223',
      scrollTop: 132,
    }

    const undatedReturn: CalendarReturnState = {
      activeTab: 'undated',
      selectedMonth: '2026-12',
      selectedDate: '2026-12-22',
      topicFilter: null,
      selectedEntryId: 'undated-hist-02',
      scrollTop: 84,
    }

    const { rerender } = render(
      <StrictMode>
        <CalendarView
          calendarKey="same-scope"
          todayDate="2026-12-23"
          loading
          entriesByDate={{}}
          undatedItems={[]}
          returnState={dailyReturn}
          onOpenEntry={vi.fn()}
        />
      </StrictMode>,
    )

    // While loading, list is not mounted yet
    expect(screen.queryByTestId('daily-entry-list')).toBeNull()

    // Loading completes -> scrollTop, topicFilter, selection, and entry focus restore cleanly
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="same-scope"
          todayDate="2026-12-23"
          loading={false}
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          returnState={dailyReturn}
          onOpenEntry={vi.fn()}
        />
      </StrictMode>,
    )

    expect((screen.getByLabelText('课题筛选') as HTMLSelectElement).value).toBe('苹果酸筛选')
    expect(screen.getByTestId('daily-timeline-panel').scrollTop).toBe(132)
    const restoredDailyCard = screen.getByTestId('calendar-entry-ent-disc-1223')
    expect(restoredDailyCard.getAttribute('data-selected')).toBe('true')
    expect(document.activeElement).toBe(
      within(restoredDailyCard).getByRole('button', { name: /查看依据/ }),
    )

    // Updating returnState on the SAME calendarKey re-syncs uncontrolled tab/date/filter and restores undated scroll & focus after loading
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="same-scope"
          todayDate="2026-12-23"
          loading
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={[]}
          returnState={undatedReturn}
          onOpenEntry={vi.fn()}
        />
      </StrictMode>,
    )

    expect(screen.getByRole('tab', { name: /日期待补/ }).getAttribute('aria-selected')).toBe('true')
    expect((screen.getByLabelText('课题筛选') as HTMLSelectElement).value).toBe('')

    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="same-scope"
          todayDate="2026-12-23"
          loading={false}
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          returnState={undatedReturn}
          onOpenEntry={vi.fn()}
        />
      </StrictMode>,
    )

    const undatedPanel = screen.getByTestId('undated-panel')
    expect(undatedPanel.scrollTop).toBe(84)
    const restoredUndatedCard = screen.getByTestId('undated-entry-undated-hist-02')
    expect(restoredUndatedCard.getAttribute('data-selected')).toBe('true')
    expect(document.activeElement).toBe(
      within(restoredUndatedCard).getByRole('button', { name: /打开记录/ }),
    )

    // Verify undated scrollTop capture when opening an entry from undated tab
    const onOpenEntry = vi.fn()
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="same-scope"
          todayDate="2026-12-23"
          loading={false}
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          returnState={undatedReturn}
          onOpenEntry={onOpenEntry}
        />
      </StrictMode>,
    )
    screen.getByTestId('undated-panel').scrollTop = 164
    await user.click(
      within(screen.getByTestId('undated-entry-undated-hist-01')).getByRole('button', {
        name: /打开记录/,
      }),
    )
    expect(onOpenEntry).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: 'undated-hist-01' }),
      expect.objectContaining({
        activeTab: 'undated',
        selectedEntryId: 'undated-hist-01',
        scrollTop: 164,
      }),
    )
  })

  test('tab buttons expose valid aria-controls linking to their respective tabpanel IDs', () => {
    render(
      <StrictMode>
        <CalendarView
          todayDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
        />
      </StrictMode>,
    )

    const dailyTab = screen.getByRole('tab', { name: /按日浏览/ })
    const undatedTab = screen.getByRole('tab', { name: /日期待补/ })
    const dailyControlsId = dailyTab.getAttribute('aria-controls')
    const undatedControlsId = undatedTab.getAttribute('aria-controls')

    expect(dailyControlsId).toBeTruthy()
    expect(undatedControlsId).toBeTruthy()
    expect(dailyControlsId).not.toBe(undatedControlsId)

    const dailyPanel = document.getElementById(dailyControlsId!)
    const undatedPanel = document.getElementById(undatedControlsId!)
    expect(dailyPanel?.getAttribute('role')).toBe('tabpanel')
    expect(dailyPanel?.getAttribute('aria-labelledby')).toBe(dailyTab.id)
    expect(undatedPanel?.getAttribute('role')).toBe('tabpanel')
    expect(undatedPanel?.getAttribute('aria-labelledby')).toBe(undatedTab.id)
  })
})

describe('CalendarView REQ-G06-01 live undated-item and version verification before assign-date', () => {
  test('validateLiveUndatedAssignTarget checks presence, uniqueness, undated precision, valid version, and baseline equality', () => {
    const baseItem: UndatedItem = { ...DEFAULT_HARNESS_UNDATED_ITEMS[0]!, version: 1 }

    // Positive controls: exact structuredClone (with version and without version)
    expect(isValidOptionalCalendarVersion(undefined)).toBe(true)
    expect(isValidOptionalCalendarVersion(1)).toBe(true)
    expect(isValidOptionalCalendarVersion(0)).toBe(false)
    expect(isValidOptionalCalendarVersion(-1)).toBe(false)
    expect(isValidOptionalCalendarVersion(1.5)).toBe(false)
    expect(isValidOptionalCalendarVersion(Number.NaN)).toBe(false)

    expect(isAssignableUndatedItem(baseItem)).toBe(true)
    expect(isAssignableUndatedItem({ ...baseItem, version: 0 })).toBe(false)
    expect(
      isAssignableUndatedItem({
        ...baseItem,
        occurred: { localDate: '2026-12-20', precision: 'day' },
      }),
    ).toBe(false)

    expect(
      validateLiveUndatedAssignTarget(baseItem, [structuredClone(baseItem)]).ok,
    ).toBe(true)

    const versionlessBase: UndatedItem = {
      entryId: 'u-noversion',
      recordId: 'r-noversion',
      title: '无版本字段的待补项',
      entryKind: 'note',
      occurred: { localDate: null, precision: 'unknown' },
      recordedAt: '2026-12-20T10:00:00+08:00',
    }
    expect(
      validateLiveUndatedAssignTarget(versionlessBase, [structuredClone(versionlessBase)]).ok,
    ).toBe(true)

    // Negative controls: empty IDs, empty list, duplicate entryId, recordId change, version bump, invalid version, already dated, title change
    expect(
      validateLiveUndatedAssignTarget(
        { ...baseItem, entryId: '   ' },
        [{ ...baseItem, entryId: '   ' }],
      ),
    ).toMatchObject({ ok: false, reason: 'missing' })
    expect(
      validateLiveUndatedAssignTarget(
        { ...baseItem, recordId: '' },
        [{ ...baseItem, recordId: '' }],
      ),
    ).toMatchObject({ ok: false, reason: 'missing' })
    expect(validateLiveUndatedAssignTarget(baseItem, [])).toMatchObject({
      ok: false,
      reason: 'missing',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [baseItem, structuredClone(baseItem)]),
    ).toMatchObject({
      ok: false,
      reason: 'ambiguous',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [{ ...baseItem, recordId: 'rec-other' }]),
    ).toMatchObject({
      ok: false,
      reason: 'baseline_changed',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [{ ...baseItem, version: 2 }]),
    ).toMatchObject({
      ok: false,
      reason: 'baseline_changed',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [{ ...baseItem, version: 0 }]),
    ).toMatchObject({
      ok: false,
      reason: 'invalid_version',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [
        { ...baseItem, occurred: { localDate: '2026-12-19', precision: 'day' } },
      ]),
    ).toMatchObject({
      ok: false,
      reason: 'not_undated',
    })
    expect(
      validateLiveUndatedAssignTarget(baseItem, [{ ...baseItem, title: '已改标题' }]),
    ).toMatchObject({
      ok: false,
      reason: 'baseline_changed',
    })
  })

  test('REQ-G06-01 #3: refreshing undatedItems=[] after filling assign-date preserves input, blocks onAssignDate via button & form submit, and restores fallback focus on Escape', async () => {
    const user = userEvent.setup()
    const onAssignDate = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-empty"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={DEFAULT_HARNESS_UNDATED_ITEMS}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    const dateInput = screen.getByLabelText(/实际发生日期/) as HTMLInputElement
    fireEvent.change(dateInput, { target: { value: '2026-12-20' } })
    expect(dateInput.value).toBe('2026-12-20')

    // Host refreshes undatedItems to [] while dialog is open
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-empty"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={[]}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    // Dialog stays open, input is preserved, alert is shown, confirm button & form submit are blocked
    expect((screen.getByLabelText(/实际发生日期/) as HTMLInputElement).value).toBe('2026-12-20')
    expect(screen.getByRole('alert').textContent).toMatch(/已不在当前待补列表中/)
    const confirmBtn = screen.getByRole('button', { name: '确认补录日期' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    await user.click(confirmBtn)
    fireEvent.click(confirmBtn)
    const form = dateInput.closest('form')!
    fireEvent.submit(form)
    expect(onAssignDate).not.toHaveBeenCalled()

    // Closing via Escape restores focus to fallback target (never document.body)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '确认补录日期' })).toBeNull()
    })
    expect(document.activeElement).not.toBe(document.body)
  })

  test('REQ-G06-01 #3: version bump, invalid version, or already-dated refresh blocks assign-date, while identical structuredClone and valid item succeed', async () => {
    const user = userEvent.setup()
    const onAssignDate = vi.fn().mockResolvedValue(undefined)
    const initialUndated = DEFAULT_HARNESS_UNDATED_ITEMS.map((item) => structuredClone(item))

    const { rerender } = render(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-version"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={initialUndated}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    // 1) Open dialog & fill date
    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    const dateInput = screen.getByLabelText(/实际发生日期/) as HTMLInputElement
    fireEvent.change(dateInput, { target: { value: '2026-12-20' } })

    // 2) Identical structuredClone MUST NOT block
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-version"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={structuredClone(initialUndated)}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('button', { name: '确认补录日期' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // 3) Bump version 1 -> 2 -> MUST block & preserve input
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-version"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={initialUndated.map((item, idx) =>
            idx === 0 ? { ...item, version: 2 } : item,
          )}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    expect(dateInput.value).toBe('2026-12-20')
    expect(screen.getByRole('alert').textContent).toMatch(/版本已发生变化/)
    expect((screen.getByRole('button', { name: '确认补录日期' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.submit(dateInput.closest('form')!)
    expect(onAssignDate).not.toHaveBeenCalled()

    // 4) Close, reopen on v2, fill date, and confirm -> succeeds with v2 item!
    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    fireEvent.change(screen.getByLabelText(/实际发生日期/), { target: { value: '2026-12-20' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))

    await waitFor(() => {
      expect(onAssignDate).toHaveBeenCalledTimes(1)
    })
    expect(onAssignDate).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: 'undated-hist-01', recordId: 'rec-hist-01', version: 2 }),
      '2026-12-20',
    )

    // 5) Malformed undated item (invalid version: 0 or non-unknown occurred) disables assign button honestly
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-malformed"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={[
            { ...initialUndated[0]!, version: 0 },
            {
              ...initialUndated[1]!,
              occurred: { localDate: '2026-12-18', precision: 'day' },
            },
          ]}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    const buttons = screen.getAllByRole('button', { name: /补充发生日期/ }) as HTMLButtonElement[]
    expect(buttons[0]!.disabled).toBe(true)
    expect(buttons[1]!.disabled).toBe(true)
  })

  test('P1-1 regression: stale undatedItems refresh supersedes prior empty-date validation error and prior settled retryable error', async () => {
    const user = userEvent.setup()
    const onAssignDate = vi.fn().mockRejectedValueOnce({ code: 'NETWORK_INTERRUPTED' })
    const initialUndated = DEFAULT_HARNESS_UNDATED_ITEMS.map((item) => structuredClone(item))

    const { rerender } = render(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-p1"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={initialUndated}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )

    // 1) Trigger local empty-input validation error, then clear undatedItems -> stale alert MUST supersede validation error
    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))
    expect(screen.getByRole('alert').textContent).toContain('请输入有效的公历日期')

    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-p1"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={[]}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('alert').textContent).toMatch(/已不在当前待补列表中/)
    expect((screen.getByRole('button', { name: '确认补录日期' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(screen.getByRole('button', { name: '取消' }))

    // 2) Restore items, trigger settled NETWORK_INTERRUPTED, then bump version -> stale alert MUST supersede retryable error
    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-p1"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={initialUndated}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    await user.click(screen.getAllByRole('button', { name: /补充发生日期/ })[0]!)
    fireEvent.change(screen.getByLabelText(/实际发生日期/), { target: { value: '2026-12-20' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('网络连接中断')
    })

    rerender(
      <StrictMode>
        <CalendarView
          calendarKey="req-g06-cal-p1"
          activeTab="undated"
          selectedDate="2026-12-23"
          entriesByDate={DEFAULT_HARNESS_ENTRIES_BY_DATE}
          undatedItems={initialUndated.map((item, idx) =>
            idx === 0 ? { ...item, version: 2 } : item,
          )}
          onAssignDate={onAssignDate}
        />
      </StrictMode>,
    )
    expect(screen.getByRole('alert').textContent).toMatch(/版本已发生变化/)
    expect((screen.getByRole('button', { name: '确认补录日期' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })
})
