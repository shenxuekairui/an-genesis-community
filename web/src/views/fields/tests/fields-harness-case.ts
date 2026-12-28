import { act, fireEvent, waitFor, within } from '@testing-library/react'
import { expect } from 'vitest'
import { mountReady } from '../../../../../tests/core/mount-react.ts'
import { mountFieldsViewHarness } from '../harness.ts'

export async function checkFieldsHarness() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const handle = await mountReady(() => mountFieldsViewHarness(container, { failNextSave: true }))

  try {
    await waitFor(() => expect(within(container).getByTestId('fields-view-root')).toBeTruthy())
    expect(within(container).getByTestId('template-diff-panel')).toBeTruthy()
    expect(within(container).getByTestId('same-label-warning')).toBeTruthy()
    expect(within(container).getByTestId('embedded-detail-section')).toBeTruthy()

    // First save fails safely without leaking secret
    await act(async () => { fireEvent.click(within(container).getByTestId('save-fields-btn')) })
    await waitFor(() => expect(within(container).getByTestId('fields-error-banner')).toBeTruthy())
    expect(handle.getLog().saves).toHaveLength(0)

    // Retry succeeds and logs payload
    await act(async () => { fireEvent.click(within(container).getByTestId('save-fields-btn')) })
    await waitFor(() => expect(handle.getLog().saves).toHaveLength(1))

    // Update harness to hide embedded detail
    act(() => {
      handle.update({ includeDetail: false })
    })
    await waitFor(() =>
      expect(within(container).queryByTestId('embedded-detail-section')).toBeNull(),
    )
  } finally {
    act(() => handle.unmount())
    container.remove()
  }
}
