import { lazy, Suspense, useMemo, useState } from 'react'
import type { SampleState } from '../../../contracts/samples.ts'
import type { TraceWorkspacePort } from '../features/trace/index.ts'
import { Dialog } from '../ui/Dialog.tsx'

const TraceWorkspace = lazy<typeof import('./SampleTraceContext.tsx').SampleTraceContext>(async () => {
  try {
    return { default: (await import('./SampleTraceContext.tsx')).SampleTraceContext }
  } catch {
    return { default: () => <p role="alert">未能加载样品追溯，请检查连接。</p> }
  }
})

export function SampleTrace({ sample, port, scopeId }: {
  sample: SampleState, port: TraceWorkspacePort, scopeId: string,
}) {
  const [open, setOpen] = useState(false)
  const root = useMemo(() => ({ kind: 'sample' as const, id: sample.sampleId, version: sample.version }),
    [sample.sampleId, sample.version])
  return <>
    <button type="button" onClick={() => setOpen(true)}>查看样品追溯</button>
    <Dialog title="样品追溯" open={open} onClose={() => setOpen(false)}
      description={sample.label + ' · 第 ' + sample.version + ' 版'}>
      {open && <Suspense fallback={<p role="status">正在加载样品追溯…</p>}>
        <TraceWorkspace port={port} scopeId={scopeId} initialRoot={root} />
      </Suspense>}
    </Dialog>
  </>
}
