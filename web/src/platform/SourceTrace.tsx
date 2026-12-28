import { useMemo } from 'react'
import type { SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import type { TracePort, TraceRef } from '../../../contracts/trace.ts'
import { createTracePortWorkspaceAdapter, type TraceTargetOption } from '../features/trace/index.ts'
import { SampleTraceContext } from './SampleTraceContext.tsx'

type Props = {
  detail: NonNullable<Awaited<ReturnType<SourceCatalogPort['read']>>>
  scopeId: string
  port: TracePort
  fileId?: string | undefined
}

export function SourceTrace({ detail, scopeId, port, fileId }: Props) {
  const workspace = useMemo(() => createTracePortWorkspaceAdapter(port), [port])
  const root: TraceRef = { kind: 'source', id: detail.sourceId, version: detail.version }
  const manifest = detail.source.kind === 'managed' ? detail.source.files : []
  // File identity is immutable even when a later source version reorders its files.
  const targets: TraceTargetOption[] = detail.files.length ? [
    { ref: root, title: '来源版本 ' + detail.version },
    ...detail.files.map((file, index): TraceTargetOption => {
      const item = manifest[index]
      const captured = item?.mediaType.startsWith('image/') && item.capturedAt
      const subtitle = [item?.relativePath, captured && '采集时间 ' + captured].filter(Boolean).join(' · ')
      return {
        ref: { kind: 'file', id: file.fileId, version: 1 }, title: '文件 ' + (index + 1),
        ...(subtitle && { subtitle }),
      }
    }),
  ] : []
  const initial = targets.find(t => t.ref.kind === 'file' && t.ref.id === fileId)?.ref ?? root
  return <SampleTraceContext scopeId={scopeId} port={workspace} initialRoot={initial} availableTargets={targets} />
}
