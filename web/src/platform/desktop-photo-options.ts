import { Check } from '@sinclair/typebox/value'
import { isPreviewRequest, modelPreview, selectionKey } from '../../../contracts/model-preview.ts'
import { isModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import type { Receipt } from './ModelReceipts.tsx'
import { createDesktopPhotoWriter } from './desktop-photo-writer.ts'
import { organizePhotoReport } from './photo-ai-report.ts'
import { photoGroupOptions } from './photo-group-options.ts'

export function desktopPhotoOptions({ job, preview, request, result }: Receipt, library: CatalogWorkspacePort) {
  if (job.status !== 'succeeded' || !result || !isPreviewRequest(request) ||
      !Check(modelPreview, preview) || !isModelSuggestions(result, request) ||
      job.modelId !== request.modelId || preview.modelId !== request.modelId ||
      request.targetVersions.length || request.context || preview.renderedInputs.context ||
      request.sourceRefs.length > 4 || request.sourceRefs.some(r => r.locator.kind !== 'page') ||
      preview.renderedInputs.items.length !== request.sourceRefs.length ||
      preview.renderedInputs.items.some(item => item.kind !== 'image')) return []

  // Two different sources can both be "page 1". Only the display uses
  // selection order. Persist the exact version and page of each source.
  const keys = request.sourceRefs.map(selectionKey)
  const display = structuredClone(result)
  for (const row of display.suggestions) for (const ref of row.sourceRefs) {
    ref.locator = { kind: 'page', page: keys.indexOf(selectionKey(ref)) + 1 }
  }
  const report = organizePhotoReport(display, keys.length)
  const groups = keys.length === 1 ? photoGroupOptions(report) : []
  const options = [{ label: groups.length ? '合并稿' : '实验草稿', report }, ...groups]
  return options.map(option => ({ ...option, save: createDesktopPhotoWriter(library, request) }))
}
