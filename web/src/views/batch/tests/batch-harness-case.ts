import { mountReady } from '../../../../../tests/core/mount-react.ts'
import { act, fireEvent, waitFor, within } from '@testing-library/react'
import { expect } from 'vitest'
import { mountBatchViewHarness } from '../harness.ts'

export async function checkBatchHarness() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const handle = await mountReady(() => mountBatchViewHarness(container, { preset: 'ac11-six-groups' }))

  try {
    await waitFor(() => {
      expect(within(container).getByTestId('batch-view-root')).toBeTruthy()
    })
    expect(within(container).getByTestId('batch-common-input-温度')).toBeTruthy()
    expect(within(container).getByTestId('batch-row-5')).toBeTruthy()

    // Switch to ac12-three-rows via update()
    await act(async () => {
      handle.update({ preset: 'ac12-three-rows', initialRowKind: 'sample' })
    })
    await waitFor(() => {
      expect(within(container).getByTestId('batch-intent-summary').textContent).toContain(
        '3 个样品（0 次新增运行）',
      )
    })

    // Commit via harness
    fireEvent.click(within(container).getByTestId('batch-commit-btn'))
    await waitFor(() => {
      expect(handle.getLog().commits).toHaveLength(1)
      expect(handle.getLog().lastReceipt?.committedRowNumbers).toEqual([2, 3, 4])
    })

    // Switch to empty
    await act(async () => {
      handle.update({ preset: 'empty' })
    })
    await waitFor(() => {
      expect(
        (within(container).getByTestId('batch-commit-btn') as HTMLButtonElement).disabled,
      ).toBe(true)
    })
  } finally {
    await act(async () => {
      handle.unmount()
    })
    container.remove()
  }
}
