import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { validateExternalInput } from '../views/capture/index.ts'
import { openWebDraftWriter } from './web-draft-writer.ts'
import type { WebAccess } from './web-access.ts'

export type PathDrafts = Pick<WebAccess, 'owner' | 'account' | 'signal'> & {
  db: Parameters<typeof openWebDraftWriter>[0]
  open: (id: string) => void
}

type Location = DraftInput['external'][number]

// Save exactly one location per draft. Confirmation links the entire draft
// through the existing record picker, never other rows from the same paste.
export async function stageLocation(context: PathDrafts, location: Location, draftId: string, cancel: AbortSignal) {
  const { db, owner, account } = context
  const signal = AbortSignal.any([cancel, context.signal])
  signal.throwIfAborted()
  const checked = validateExternalInput(location)
  if (!checked.ok) throw new Error('INVALID_LOCATION')
  const input: DraftInput = {
    draftId, expectedVersion: 0, text: '', files: [],
    external: [{ kind: 'external', locator: checked.locator, ...(checked.device ? { device: checked.device } : {}) }],
  }
  const writer = await openWebDraftWriter(db, owner, account, draftId, signal)
  if (!writer.initial) {
    const saved = await writer.save(input, signal)
    if (saved.state.state !== 'local') throw new Error('DRAFT_CHANGED')
  }
  // Same ID on an uncertain retry. Never append to a draft modified by another tab.
  const result = await db.load(owner, draftId, undefined, signal)
  signal.throwIfAborted()
  if (result?.version !== 1 || result.state.state !== 'local' || !Equal(input, result.input)) {
    throw new Error('DRAFT_CHANGED')
  }
}

export function SourceShelfDraft({ drafts, location, onError }: {
  drafts: PathDrafts, location: Location, onError: (error: unknown) => void
}) {
  const [status, setStatus] = useState<'ready' | 'saving' | 'failed' | 'saved'>('ready')
  const id = useRef('')
  const running = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => running.current?.abort(), [])
  async function save() {
    if (running.current || drafts.signal.aborted || status === 'saved') return
    const controller = new AbortController()
    running.current = controller
    if (!id.current) id.current = crypto.randomUUID()
    setStatus('saving')
    try {
      await stageLocation(drafts, location, id.current, controller.signal)
      if (!controller.signal.aborted && !drafts.signal.aborted) setStatus('saved')
    } catch (error) {
      if (!controller.signal.aborted && !drafts.signal.aborted) {
        setStatus('failed')
        onError(error)
      }
    } finally { running.current = null }
  }
  return <div>
    <p>仅登记此行的位置 <bdi dir="ltr">{location.locator}</bdi>{location.device && <> · 设备 <bdi>{location.device}</bdi></>}。</p>
    {status === 'saved' ? <>
      <p role="status">已保存独立本机草稿 <code>{id.current}</code>，未上传或关联。</p>
      <p>打开草稿后，可用“关联已有记录”逐条核对目标和版本。</p>
      <button type="button" onClick={() => drafts.open(id.current)}>打开这份草稿</button>
    </> : <>
      {status === 'failed' && <p role="alert">尚未核实本机保存结果，请重试或到本机草稿核对 {id.current}。</p>}
      <button type="button" disabled={status === 'saving'} onClick={() => void save()}>
        {status === 'saving' ? '正在保存…' : status === 'failed' ? '核实本机草稿' : '暂存为未关联的本机草稿'}
      </button>
    </>}
  </div>
}
