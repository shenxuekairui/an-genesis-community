import { StrictMode } from 'react'
import { Ajv } from 'ajv'
import { render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { vi } from 'vitest'
import {
  DEFAULT_HARNESS_REVISIONS,
  DEFAULT_HARNESS_SOURCE,
  DEFAULT_HARNESS_TARGETS,
  DEFAULT_HARNESS_UNDO_IMPACTS,
} from '../harness.ts'
import { OrganizeView, type OrganizeViewProps } from '../index.ts'

// Always use ajv.validate(schema, data) — never ajv.compile(schema).
export const ajv = new Ajv()

// Keep accessible-name checks local to the action row and the exact segment.
export function splitControls() {
  const row = screen.getByText('添加拆分条目', { selector: 'button' }).parentElement
  if (!row) throw new Error('Expected split actions')
  return within(row)
}

export function segmentControls(label: RegExp) {
  const row = screen.getByText(label, { selector: 'li[data-segment-id] span' }).closest('li')
  if (!row) throw new Error('Expected source segment')
  return within(row)
}

// These synchronous forms do not use hover or key-repeat handlers. Advance
// on actual React events rather than scheduling a timer between pointer steps.
export const formUser = () => userEvent.setup({ delay: null, skipHover: true })

export function splitField(row: HTMLElement, name: string) {
  const label = within(row).getByText(name, { selector: 'label' }) as HTMLLabelElement
  if (!label.control || !row.contains(label.control)) throw new Error('Missing control for ' + name)
  return label.control
}

export function renderOrganize(overrides: Partial<OrganizeViewProps> = {}, user = userEvent.setup()) {
  const onExecuteCommand = vi.fn<NonNullable<OrganizeViewProps['onExecuteCommand']>>()
  const onRequestUndoImpact = vi.fn<NonNullable<OrganizeViewProps['onRequestUndoImpact']>>(
    (revisionId) => DEFAULT_HARNESS_UNDO_IMPACTS[revisionId],
  )
  const onConfirmUndo = vi.fn<NonNullable<OrganizeViewProps['onConfirmUndo']>>()
  const onDeferSegment = vi.fn<NonNullable<OrganizeViewProps['onDeferSegment']>>()
  const onInspectLocator = vi.fn<NonNullable<OrganizeViewProps['onInspectLocator']>>()

  const props: OrganizeViewProps = {
    organizeKey: 'org-1',
    source: DEFAULT_HARNESS_SOURCE,
    targetRecords: DEFAULT_HARNESS_TARGETS,
    revisions: DEFAULT_HARNESS_REVISIONS,
    onExecuteCommand,
    onRequestUndoImpact,
    onConfirmUndo,
    onDeferSegment,
    onInspectLocator,
    ...overrides,
  }

  const utils = render(
    <StrictMode>
      <OrganizeView {...props} />
    </StrictMode>,
  )

  return {
    ...utils,
    user,
    props,
    onExecuteCommand,
    onRequestUndoImpact,
    onConfirmUndo,
    onDeferSegment,
    onInspectLocator,
  }
}
