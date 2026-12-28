import { useLayoutEffect, useRef, useState, type Ref } from 'react'
import { createMobileSearch } from './mobile-catalog.ts'
import { extractDirectRecordIdQuery } from '../features/mobile-history/mobile-history-state.ts'
import { MobileRecordDialog, type Selection } from './MobileRecordDialog.tsx'
import { ConfirmedHistory } from './ConfirmedHistory.tsx'
import type { DeliveryStatus } from './delivery-history.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import styles from './mobile-catalog.module.css'

type Props = {
  generation: string, signal: AbortSignal, offline: boolean, disabled: boolean, onExpired: () => void, paused?: boolean,
  inputRef?: Ref<HTMLInputElement>,
  store?: Awaited<ReturnType<typeof openDeviceDrafts>>, onReceiptClosed?: () => void,
}
type Page = Awaited<ReturnType<ReturnType<typeof createMobileSearch>>>
type Mode = 'literal' | 'smart'
const kinds = {
  experiment: '实验', observation: '观察', measurement: '测量', discussion: '讨论',
  plan: '计划', todo: '待办', note: '笔记', reservation: '预约', source: '来源',
  file: '文件', unfiled_source: '未整理来源', workflow: '工作流',
}

function Results({ page, open, pending }: { page: Page, open: (selection: Selection) => void, pending: boolean }) {
  return <>
    {!!page.parsedChips?.length && <p>自动识别条件：{page.parsedChips.map(chip => chip.label).join('、')}</p>}
    <p role="status">{page.items.length
      ? (page.totalMatched == null ? '' : '共 ' + page.totalMatched + ' 条 · ') + '本页 ' + page.items.length + ' 条'
      : '没有匹配结果，请尝试其他关键词或切换匹配方式。'}</p>
    <ol>{page.items.map(item => {
      const version = 'version' in item && typeof item.version === 'number' && Number.isSafeInteger(item.version)
        && item.version > 0 ? item.version : null
      const { kind } = item
      return <li key={[item.kind, item.id, version].join('/')}>
        <p className={styles.meta}>{kinds[item.kind]}{version && ' · 第 ' + version + ' 版'}{item.code && ' · ' + item.code}</p>
        <strong>{item.label}</strong>
        {item.filename && item.filename !== item.label && <p>{item.filename}</p>}
        {item.snippet && <p className={styles.snippet}>{item.snippet}</p>}
        {item.matchReason && <p className={styles.reason}>{item.matchReason}</p>}
        {version && kind !== 'file' && kind !== 'source' && kind !== 'unfiled_source' && kind !== 'workflow' &&
          <button type="button" disabled={pending} aria-label={'查看历史 · ' + item.label}
            onClick={event => open({ recordId: item.id, kind, version, trigger: event.currentTarget })}>
            查看历史
          </button>}
      </li>
    })}</ol>
  </>
}

// Remount the form and the cursor registry even when the same account reopens.
export function MobileCatalog(props: Props) {
  const { generation, signal, store } = props
  const [binding, bind] = useState({ generation, signal, store, key: 0 })
  if (binding.generation !== generation || binding.signal !== signal || binding.store !== store) {
    bind({ generation, signal, store, key: binding.key + 1 })
    return null
  }
  return <SearchForm key={binding.key} {...props} />
}

function SearchForm({ generation, signal, offline, disabled, onExpired, paused = false, inputRef, store, onReceiptClosed }: Props) {
  const [search] = useState(() => createMobileSearch(generation, signal))
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<Mode>('literal')
  const [page, setPage] = useState<Page>()
  const [selection, setSelection] = useState<Selection>()
  const [edit, setEdit] = useState<{ row: DeliveryStatus, versions: RecordDetail[], trigger: HTMLButtonElement }>()
  const [dirty, setDirty] = useState(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [closed, setClosed] = useState(signal.aborted)
  const form = useRef<HTMLFormElement>(null)
  const request = useRef<AbortController | null>(null)
  const cursors = useRef(new Set<string>())
  const text = query.trim()
  const directId = extractDirectRecordIdQuery(text)
  const tooLong = [...text].length > 512
  const blocked = offline || disabled || paused

  function reset() {
    request.current?.abort()
    request.current = null
    cursors.current.clear()
    setPending(false)
    setPage(undefined)
    setSelection(undefined)
    setFailed(false)
  }

  useLayoutEffect(() => {
    const close = () => {
      reset()
      setQuery('')
      setClosed(true)
    }
    signal.addEventListener('abort', close, { once: true })
    return () => {
      signal.removeEventListener('abort', close)
      request.current?.abort()
    }
  }, [signal])

  useLayoutEffect(() => { if (offline || disabled) reset() }, [offline, disabled])

  async function load(cursor: string | null) {
    if (blocked || closed || signal.aborted || request.current || selection || tooLong || !text) return
    if (!cursor) {
      // On a handset the keyboard otherwise covers both results and feedback.
      form.current?.querySelector<HTMLInputElement>('input[type="search"]')?.blur()
      reset()
    }
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setFailed(false)
    try {
      const result = await search(text, mode, cursor, controller.signal)
      if (controller.signal.aborted || signal.aborted) return
      if (result.nextCursor) {
        if (cursors.current.has(result.nextCursor)) throw new Error('INVALID_RESPONSE')
        cursors.current.add(result.nextCursor)
      }
      setPage(result)
    } catch (error) {
      if (controller.signal.aborted || signal.aborted) return
      if (error instanceof Error && (error.message === 'SESSION_EXPIRED' || error.message === 'STALE_SESSION')) {
        expire()
      } else setFailed(true)
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending(false)
      }
    }
  }

  function expire() {
    reset()
    setQuery('')
    setClosed(true)
    onExpired()
  }

  if (closed || signal.aborted) return null
  return <div className={styles.catalog} role="region" aria-label="全库查找">
    <h2>全库查找</h2>
    <p>{offline ? '目前离线，联网后可查询本账号的记录与原件。' : '只读查询本账号已同步的资料，包括电脑上新建的记录。'}</p>
    <form ref={form} role="search" aria-label="全库查找" autoComplete="off" onSubmit={event => {
      event.preventDefault()
      void load(null)
    }}>
      <label>关键词
        <input ref={inputRef} type="search" enterKeyHint="search" autoComplete="off" spellCheck={false} disabled={blocked}
          placeholder="记录号、正文或文件名" value={query} onChange={event => {
            reset()
            setQuery(event.currentTarget.value)
          }} />
      </label>
      <label>匹配方式
        <select value={mode} disabled={blocked} onChange={event => {
          reset()
          setMode(event.currentTarget.value === 'smart' ? 'smart' : 'literal')
        }}>
          <option value="literal">原文匹配</option>
          <option value="smart">智能匹配</option>
        </select>
      </label>
      {tooLong && <p role="alert">关键词最多 512 个字符。</p>}
      <button type="submit" disabled={blocked || pending || !text || tooLong}>查找全库</button>
      {directId && <button type="button" disabled={blocked || pending}
        onClick={event => setSelection({ recordId: directId, latest: true, trigger: event.currentTarget })}>
        按记录号打开最新版
      </button>}
    </form>
    {pending && <p role="status">正在查找…</p>}
    {failed && <p role="alert">{page ? '下一页暂时无法读取，请重试。' : '暂时无法查找，请重新查询。'}</p>}
    {page && <Results page={page} open={setSelection} pending={pending} />}
    <MobileRecordDialog selection={offline || disabled ? undefined : selection} paused={paused} generation={generation} signal={signal}
      onClose={() => setSelection(undefined)} onExpired={expire}
      receipt={store && selection ? { store, open: (row, versions) => {
        setEdit({ row, versions, trigger: selection.trigger })
        setSelection(undefined)
      } } : undefined} />
    {store && <ConfirmedHistory store={store} signal={signal} row={edit?.row} catalogHistory={edit?.versions}
      trigger={edit?.trigger} fallback={() => form.current?.querySelector('input') ?? null}
      offline={offline} paused={paused || disabled}
      dirty={dirty} onDirty={setDirty} onExpired={expire} onClose={() => {
        setEdit(undefined)
        onReceiptClosed?.()
      }} />}
    {page?.nextCursor && <button type="button" disabled={blocked || pending}
      onClick={() => void load(page.nextCursor)}>下一页</button>}
  </div>
}
