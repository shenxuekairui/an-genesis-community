import type { PreviewRequest } from './model-preview.ts'
import type { ModelSuggestions } from './model-suggestions.ts'

// Synthetic K6 test input only. Do not import this from an application entry.
export function modelExample(): { request: PreviewRequest, result: ModelSuggestions } {
  const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const lines = ['第 10 分钟读数', '本次共 25 分钟', '下次计划 30 分钟']
  const transcript = lines.join('\n')
  let offset = 0
  const request: PreviewRequest = {
    modelId: 'synthetic-text', targetVersions: [{ recordId: id(1), version: 3 }], context: '',
    sourceRefs: lines.map(line => {
      const start = offset, end = start + Array.from(line).length
      offset = end + 1
      return { sourceId: id(2), version: 2, locator: { kind: 'text', start, end } }
    }),
  }
  const roles = ['timepoint', 'duration', 'plan'] as const
  const reasons = ['限定读数发生时点', '描述本次总时长', '指向下次计划']
  return { request, result: {
    transcript, suggestions: roles.map((role, i) => ({
      id: id(3 + i), sourceRefs: [structuredClone(request.sourceRefs[i]!)],
      targetRef: { ...request.targetVersions[0]! }, value: lines[i]!, role, reason: reasons[i]!, uncertain: false,
    })),
  } }
}
