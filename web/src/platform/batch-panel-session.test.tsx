// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { evaluateRawTable } from '../views/batch/batch-state.ts'
import { createSessionClient } from './session-client.ts'
import { BatchPreviewPanel } from './BatchPreviewPanel.tsx'

afterEach(cleanup)

function scenario() {
  const beta = { ...exampleSession, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
  let active = exampleSession
  const sent: string[] = []
  const session = createSessionClient(async (url, options) => {
    if (url === '/api/v1/session') return Response.json(active, { headers: { 'X-CSRF-Token': 'synthetic' } })
    expect(url).toBe('/api/v1/batches/preview')
    const request = JSON.parse(String(options?.body))
    sent.push(request.rows[0].changes.body)
    return Response.json({ batchId: request.batchId, rowKind: 'run', canCommit: true,
      counts: { addedRuns: 1, addedSamples: 0, addedReadings: 0 },
      rows: [{ rowId: request.rows[0].rowId, status: 'ready' }] })
  })
  async function bind(next = exampleSession) {
    active = next
    const who = await session.current()
    const signal = session.expirySignal(who)
    return { client: session.bindBatchPreview(who, signal) }
  }
  function table(account: typeof exampleSession, generation: number, body: string) {
    const { userId, spaceId } = account
    const scope = { userId, spaceId, generation, draftId: crypto.randomUUID() }
    const rawText = '正文\n' + body
    const draft = { scope, rawText, rowKind: 'run' as const, format: 'tsv' as const,
      ...evaluateRawTable(rawText, 'tsv'), selectedRowNumbers: [2], committedRowNumbers: [] }
    return { draft, scope }
  }
  const draw = (binding: Awaited<ReturnType<typeof bind>>, data: ReturnType<typeof table>) =>
    <StrictMode><BatchPreviewPanel {...binding} {...data} /></StrictMode>
  return { bind, sent, draw, alpha: table(exampleSession, 1, '甲私有行'), beta, table }
}

async function tryPreview() {
  const select = screen.queryByRole('combobox')
  if (!select) return
  fireEvent.change(select, { target: { value: '正文' } })
  fireEvent.click(screen.getByRole('button', { name: '复核所选行' }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认预检' })) })
}

test.each(['beta', 'same user reauthenticated'])('a new client cannot adopt a stale draft on first mount, %s', async mode => {
  const { bind, sent, draw, alpha, beta, table } = scenario()
  await bind()
  const account = mode === 'beta' ? beta : exampleSession
  const next = await bind(account)
  const view = render(draw(next, alpha))
  await tryPreview()
  expect(sent).toEqual([])
  expect(document.body.textContent).not.toContain('甲私有行')
  view.rerender(draw(next, table(account, 2, '本次选行')))
  await tryPreview()
  expect(sent).toEqual(['本次选行'])
  expect(document.body.textContent).toContain('送验行预检通过')
})

test('advancing a real session revokes the displayed review without waiting for new props', async () => {
  const { bind, sent, draw, alpha, beta } = scenario()
  render(draw(await bind(), alpha))
  await tryPreview()
  expect(sent).toEqual(['甲私有行'])
  expect(document.body.textContent).toContain('送验行预检通过')
  await act(async () => { await bind(beta) })
  expect(document.body.textContent).not.toContain('甲私有行')
  expect(document.body.textContent).not.toContain('送验行预检通过')
  expect(screen.queryByRole('combobox')).toBeNull()
})
