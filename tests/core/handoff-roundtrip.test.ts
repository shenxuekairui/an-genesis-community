import { expect, test } from 'vitest'
import { renderHandoffDocuments } from '../../modules/render/handoff/documents.ts'
import { renderHandoff } from '../../modules/render/handoff/index.ts'
import { renderCsv } from '../../modules/render/csv/index.ts'
import { buildHandoffArchive } from '../../server/src/exports/handoff/index.ts'
import { inspectCsv, inspectHandoff, inspectHandoffDraft, inspectHandoffZip } from '../inspect/handoff/index.ts'
import { sample } from '../scenarios/d/inspect/example.ts'

test.each([true, false])('independent checks accept actual handoff and CSV output (links only = %s)', links => {
  const { expected } = sample(links)
  const { input, forbidden, csv } = expected
  const plan = renderHandoff(input)
  expect(inspectHandoffDraft(plan, input, forbidden)).toMatchObject({ ok: true, issues: [] })
  expect(inspectCsv(renderCsv(csv!), csv!, forbidden)).toEqual({ ok: true, issues: [] })
  const changed = { ...plan, workflowJson: plan.workflowJson.replace('合成电解', '另一个实验') }
  expect(inspectHandoffDraft(changed, input, forbidden).ok).toBe(false)
  expect(inspectCsv(renderCsv(csv!).replace('R-1', 'R-2'), csv!, forbidden).ok).toBe(false)
})

test.each([true, false])('D03 ZIP passes independent document and attachment verification (links only = %s)', async links => {
  const { expected, files } = sample(links)
  const pages = expected.documents!
  const archive = await buildHandoffArchive({
    snapshotId: expected.snapshotId, generatedAt: expected.generatedAt!, input: expected.input,
    documents: {
      'README.md': pages['README.md']!, 'run.md': pages['run.md']!, 'sources.md': pages['sources.md']!,
      'template.md': pages['template.md']!, 'runs.csv': pages['runs.csv']!,
    },
    readAttachment: ({ path }) => files.get(path)!,
  })
  const entries = inspectHandoff(archive.entries, expected)
  expect(entries).toMatchObject({ ok: true, fullyVerified: true, issues: [], unpinned: [] })
  expect(inspectHandoffZip(archive.zip, expected)).toEqual(entries)
  const changed = Buffer.from(archive.zip)
  const index = changed.indexOf('合成电解')
  expect(index).toBeGreaterThan(0)
  changed[index] = 0
  expect(inspectHandoffZip(changed, expected).fullyVerified).toBe(false)
})

test.each([true, false])('the five produced documents can be packaged and independently inspected (links only = %s)', async links => {
  const { expected, files } = sample(links)
  const { input, snapshotId, generatedAt, forbidden, templateForbidden } = expected
  const documents = renderHandoffDocuments(input)
  const { zip } = await buildHandoffArchive({
    input, documents, snapshotId, generatedAt: generatedAt!, readAttachment: ({ path }) => files.get(path)!,
  })
  // Never use the producer's own strings as independently approved reader text.
  const inspected = inspectHandoffZip(zip, {
    input, snapshotId, generatedAt: generatedAt!, forbidden, templateForbidden: templateForbidden!,
  })
  expect(inspected).toMatchObject({
    ok: true, fullyVerified: false, issues: [],
    unpinned: ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'],
  })
  expect(documents['run.md']).toContain('E-018')
  expect(documents['sources.md']).toContain('S-1')
  expect(documents['runs.csv']).toContain('R-1')
})
