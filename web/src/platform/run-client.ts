import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { isSampleState } from '../../../contracts/samples.ts'
import {
  sampleUse, sampleUseCommand, sampleUsePage, type SampleUse, type SampleUseCommand, type SampleUsePage,
} from '../../../contracts/run-samples.ts'
import {
  isMeasurement, isMeasurementCommand, measurementPage, type Measurement, type MeasurementCommand, type MeasurementPage,
} from '../../../contracts/measurements.ts'
import {
  analysisHistory, analysisPage, isAnalysisCommand, isAnalysisEvent,
  type AnalysisCommand, type AnalysisEvent, type AnalysisHistory, type AnalysisPage,
} from '../../../contracts/analyses.ts'

type Write = { method: 'POST', operationId: string, body: SampleUseCommand | MeasurementCommand | AnalysisCommand }
type Transport = (path: string, options: { signal: AbortSignal } & ({ method: 'GET' } | Write),
  status: 200 | 201) => Promise<unknown>
type Summary = AnalysisPage['items'][number]
type Progress = {
  latestVersion: number, selectedVersion: number | null,
  inputs: Extract<AnalysisEvent, { action: 'revise' }>['inputs'] | undefined,
}

export function runClient(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
) {
  // Cursors are valid only for the issuing session, resource and endpoint.
  const cursors = new Set<string>()
  const histories = new Map<string, Progress>()
  const versions = new Map<string, { latestVersion: number, selectedVersion: number | null | undefined }>()
  function active(signal: AbortSignal) {
    guard()
    lifetime.throwIfAborted()
    signal.throwIfAborted()
  }
  async function request(path: string, signal: AbortSignal, write?: Write) {
    active(signal)
    if (write && !Check(id, write.operationId)) throw error('INVALID_INPUT')
    const combined = AbortSignal.any([lifetime, signal])
    try {
      return await transport(path, write ? { ...write, body: structuredClone(write.body), signal: combined }
        : { method: 'GET', signal: combined }, write ? 201 : 200)
    } finally { active(signal) }
  }
  function pagePath(recordId: string, resource: string, after: string | null) {
    const path = '/records/' + recordId + '/' + resource
    if (!Check(id, recordId) || after !== null && (!Check(id, after) || !cursors.has(path + '/' + after))) {
      throw error('INVALID_INPUT')
    }
    return path
  }
  function checkPage(path: string, after: string | null, keys: string[], next: string | null) {
    let last = after ?? ''
    for (const key of keys) {
      if (key <= last) throw error('INVALID_RESPONSE')
      last = key
    }
    if (next !== null) {
      if (next !== keys.at(-1)) throw error('INVALID_RESPONSE')
      cursors.add(path + '/' + next)
    }
  }
  function checkSummary({ analysisId, sequence, latestVersion, selectedVersion }: Summary) {
    const known = versions.get(analysisId + '/' + sequence)
    if (latestVersion > sequence || (selectedVersion === null) !== (sequence === latestVersion) ||
        selectedVersion !== null && selectedVersion > latestVersion || known && known.latestVersion !== latestVersion ||
        known?.selectedVersion !== undefined && known.selectedVersion !== selectedVersion) {
      throw error('INVALID_RESPONSE')
    }
  }
  function remember({ analysisId, sequence, latestVersion, selectedVersion }: Summary) {
    versions.set(analysisId + '/' + sequence, { latestVersion, selectedVersion })
  }
  const query = (after: string | number | null) => after === null ? '' : '?after=' + after

  return Object.freeze({
    signal: lifetime,
    async uses(recordId: string, after: string | null, signal: AbortSignal): Promise<SampleUsePage> {
      active(signal)
      const path = pagePath(recordId, 'samples', after)
      const page = await request(path + query(after), signal)
      active(signal)
      if (!Check(sampleUsePage, page)) throw error('INVALID_RESPONSE')
      for (const { use, state } of page.items) {
        if (use.run.recordId !== recordId || !isSampleState(state) || state.consumed ||
            state.sampleId !== use.sample.sampleId || state.version !== use.sample.version) throw error('INVALID_RESPONSE')
      }
      checkPage(path, after, page.items.map(row => row.use.eventId), page.next)
      return page
    },
    async measurements(recordId: string, after: string | null, signal: AbortSignal): Promise<MeasurementPage> {
      active(signal)
      const path = pagePath(recordId, 'measurements', after)
      const page = await request(path + query(after), signal)
      active(signal)
      if (!Check(measurementPage, page) || page.items.some(row => !isMeasurement(row) || row.record.recordId !== recordId)) {
        throw error('INVALID_RESPONSE')
      }
      checkPage(path, after, page.items.map(row => row.measurementId), page.next)
      return page
    },
    async analyses(recordId: string, after: string | null, signal: AbortSignal): Promise<AnalysisPage> {
      active(signal)
      const path = pagePath(recordId, 'analyses', after)
      const page = await request(path + query(after), signal)
      active(signal)
      if (!Check(analysisPage, page)) throw error('INVALID_RESPONSE')
      page.items.forEach(checkSummary)
      checkPage(path, after, page.items.map(row => row.analysisId), page.next)
      page.items.forEach(remember)
      return page
    },
    async history(analysisId: string, after: number | null, signal: AbortSignal): Promise<AnalysisHistory> {
      active(signal)
      const previous = after === null ? undefined : histories.get(analysisId + '/' + after)
      if (!Check(id, analysisId) || after !== null && (!Number.isInteger(after) || !previous)) throw error('INVALID_INPUT')
      const page = await request('/analyses/' + analysisId + query(after), signal)
      active(signal)
      if (!Check(analysisHistory, page) || page.analysisId !== analysisId || !page.items.length) throw error('INVALID_RESPONSE')
      checkSummary(page)
      const progress: Progress = previous ? { ...previous } : { latestVersion: 0, selectedVersion: null, inputs: undefined }
      let sequence = after ?? 0
      // Both actions advance sequence. Only revisions advance content version.
      for (const item of page.items) {
        if (!isAnalysisEvent(item) || item.analysisId !== analysisId || item.baseSequence !== sequence) {
          throw error('INVALID_RESPONSE')
        }
        if (item.action === 'revise') {
          if (item.version !== progress.latestVersion + 1 || progress.inputs && !Equal(progress.inputs, item.inputs)) {
            throw error('INVALID_RESPONSE')
          }
          progress.inputs ??= structuredClone(item.inputs)
          progress.latestVersion = item.version
        } else {
          if (item.version > progress.latestVersion) throw error('INVALID_RESPONSE')
          progress.selectedVersion = item.version
        }
        sequence = item.sequence
        checkSummary({ analysisId, sequence, latestVersion: progress.latestVersion, selectedVersion: progress.selectedVersion })
      }
      const remaining = page.sequence - sequence
      const revisions = page.latestVersion - progress.latestVersion
      if (revisions < 0 || revisions > remaining || page.next !== (remaining ? sequence : null) ||
          (remaining === revisions && page.selectedVersion !== progress.selectedVersion)) throw error('INVALID_RESPONSE')
      if (page.next !== null) histories.set(analysisId + '/' + page.next, progress)
      remember(page)
      return page
    },
    async use(command: SampleUseCommand, operationId: string, signal: AbortSignal): Promise<SampleUse> {
      active(signal)
      if (!Check(sampleUseCommand, command)) throw error('INVALID_INPUT')
      const body = structuredClone(command)
      const row = await request('/run-samples', signal, { method: 'POST', operationId, body })
      active(signal)
      if (!Check(sampleUse, row) || !Equal(row, { ...body, eventId: row.eventId })) throw error('INVALID_RESPONSE')
      return row
    },
    async measure(command: MeasurementCommand, operationId: string, signal: AbortSignal): Promise<Measurement> {
      active(signal)
      if (!isMeasurementCommand(command)) throw error('INVALID_INPUT')
      const body = structuredClone(command)
      const row = await request('/measurements', signal, { method: 'POST', operationId, body })
      active(signal)
      if (!isMeasurement(row) || !Equal(row, { ...body, measurementId: row.measurementId })) throw error('INVALID_RESPONSE')
      return row
    },
    async analyse(command: AnalysisCommand, operationId: string, signal: AbortSignal): Promise<AnalysisEvent> {
      active(signal)
      if (!isAnalysisCommand(command) || command.action === 'select' && command.version > command.baseSequence) {
        throw error('INVALID_INPUT')
      }
      const body = structuredClone(command)
      const event = await request('/analysis-events', signal, { method: 'POST', operationId, body })
      active(signal)
      if (!isAnalysisEvent(event) || !Equal(event, {
        analysisId: event.analysisId, version: event.version, ...body, sequence: body.baseSequence + 1,
      })) throw error('INVALID_RESPONSE')
      const { analysisId, sequence, version, baseSequence } = event
      const previous = versions.get(analysisId + '/' + baseSequence)
      const prior = baseSequence <= 1 ? baseSequence : previous?.latestVersion
      const known = versions.get(analysisId + '/' + sequence)
      const latestVersion = event.action === 'revise' ? version : prior ?? known?.latestVersion
      const selectedVersion = event.action === 'select' ? version : version === sequence ? null : previous?.selectedVersion
      if (event.action === 'revise' && (prior === undefined ? version < 2 : version !== prior + 1) ||
          event.action === 'select' && latestVersion !== undefined && version > latestVersion ||
          known && latestVersion !== known.latestVersion || known?.selectedVersion !== undefined &&
          selectedVersion !== undefined && selectedVersion !== known.selectedVersion) throw error('INVALID_RESPONSE')
      if (latestVersion !== undefined) {
        versions.set(analysisId + '/' + sequence, { latestVersion,
          selectedVersion: selectedVersion === undefined ? known?.selectedVersion : selectedVersion })
      }
      return event
    },
  })
}

export type RunClient = ReturnType<typeof runClient>
