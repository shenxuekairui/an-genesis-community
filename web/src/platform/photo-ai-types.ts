import type { CreateRecord, RecordReceipt } from '../../../contracts/records.ts'
import type { ModelPreview, PreviewRequest } from '../../../contracts/model-preview.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'

export type PhotoChoice = { id: string, url: string, file: File }
export type PhotoReceipt = DraftInput['files'][number]
export type AiPreparation = { preview: ModelPreview, request: PreviewRequest }
export type AiReport = {
  transcript: string
  body: string
  sections: NonNullable<CreateRecord['sections']>
  warnings: string[]
}

export type PhotoAiRequest = {
  generation: string
  action: 'models' | 'preferences' | 'configure' | 'source' | 'upload' | 'receipt' | 'preview'
    | 'start' | 'job' | 'cancel' | 'suggestions' | 'record' | 'history'
  key?: string
  id?: string
  body?: string
  sourceId?: string
  file?: Pick<PhotoReceipt, 'localFileId' | 'bytes' | 'sha256'>
}

export type PhotoAiPort = {
  settings(signal: AbortSignal): Promise<{ enabled: boolean, clearTextModel?: boolean }>
  configure(enabled: boolean, signal: AbortSignal, clearTextModel?: boolean): Promise<void>
  prepare(photos: readonly PhotoChoice[], signal: AbortSignal): Promise<AiPreparation>
  analyze(p: AiPreparation, signal: AbortSignal): Promise<AiReport>
  save(p: AiPreparation, report: AiReport, signal: AbortSignal): Promise<RecordReceipt>
}

export type PhotoAiProps = {
  photos: readonly PhotoChoice[]
  port: PhotoAiPort
  offline: boolean
  paused?: boolean
  signal: AbortSignal
  onClose: () => void
}
