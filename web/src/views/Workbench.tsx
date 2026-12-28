import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { SaveState, Session } from '../../../contracts/core.ts'
import {
  AppShell,
  CAPTURE_ACTION_LIST,
  DEFAULT_NAV_ITEMS,
  Dialog,
  SaveStatus,
  type CaptureActionId,
  type MobileTabId,
  type NavId,
  type NavItem,
  type PinnedViewItem,
} from '../ui/index.ts'
import {
  HomeContent,
  type PendingItem,
  type RecentItem,
} from './home/HomeContent.tsx'
import type { DevPreviewBundle } from './home/dev-preview.ts'
import styles from './home/workbench-host.module.css'

export type WorkbenchActionEvent =
  | { kind: 'capture', action: CaptureActionId }
  | { kind: 'create-new' }
  | { kind: 'search', query: string }
  | { kind: 'recent', id: string }
  | { kind: 'pending', id: string }
  | { kind: 'pinned', id: string }
  | { kind: 'retry-sync' }
  | { kind: 'inspect-conflict' }
  | { kind: 'mobile-more' }

export type WorkbenchViewProps = {
  session?: Session | null | undefined
  saveState: SaveState
  saveDetail?: string | undefined
  activeNav: NavId
  navItems?: readonly NavItem[] | undefined
  pinnedViews?: readonly PinnedViewItem[] | undefined
  recentItems: readonly RecentItem[]
  pendingItems: readonly PendingItem[]
  searchQuery: string
  previewBanner?: string | undefined
  statusNote?: string | undefined
  showBack?: boolean | undefined
  defaultSidebarCollapsed?: boolean | undefined
  sidebarCollapsed?: boolean | undefined
  onSidebarCollapsedChange?: ((collapsed: boolean) => void) | undefined
  sidebarFooter?: React.ReactNode | undefined
  searchBanner?: React.ReactNode | undefined
  extraHomeSlot?: React.ReactNode | undefined
  onNavigate: (id: NavId) => void
  onMobileTabAction?: ((tab: MobileTabId, trigger: HTMLButtonElement) => void) | undefined
  onSelectPinnedView?: ((viewId: string, trigger: HTMLButtonElement) => void) | undefined
  onSearchChange: (value: string) => void
  onSearchSubmit: (value: string) => void
  onPrimaryAction?: ((trigger: HTMLButtonElement) => void) | undefined
  onCaptureSelect: (action: CaptureActionId, trigger: HTMLButtonElement) => void
  onOpenRecent?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onOpenPending?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onRetrySync?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  onBack?: (() => void) | undefined
  onReturnWorkbench?: (() => void) | undefined
}

const NAV_TITLES: Record<NavId, string> = {
  workbench: '工作台',
  daily: '每日记录',
  library: '实验库',
  workflow: '工作流',
  files: '样品与文件',
  inbox: '待整理',
}

export function WorkbenchView({
  session = null,
  saveState,
  saveDetail,
  activeNav,
  navItems = DEFAULT_NAV_ITEMS,
  pinnedViews = [],
  recentItems,
  pendingItems,
  searchQuery,
  previewBanner,
  statusNote,
  showBack = false,
  defaultSidebarCollapsed,
  sidebarCollapsed,
  onSidebarCollapsedChange,
  sidebarFooter,
  searchBanner,
  extraHomeSlot,
  onNavigate,
  onMobileTabAction,
  onSelectPinnedView,
  onSearchChange,
  onSearchSubmit,
  onPrimaryAction,
  onCaptureSelect,
  onOpenRecent,
  onOpenPending,
  onRetrySync,
  onInspectConflict,
  onBack,
  onReturnWorkbench,
}: WorkbenchViewProps) {
  return (
    <AppShell
      activeNav={activeNav}
      onNavigate={onNavigate}
      onMobileTabAction={onMobileTabAction}
      navItems={navItems}
      pinnedViews={pinnedViews}
      onSelectPinnedView={onSelectPinnedView}
      eyebrow={session ? '个人空间 · 已载入会话视图' : '个人空间 · 未连接存储'}
      pageTitle={NAV_TITLES[activeNav]}
      searchQuery={searchQuery}
      onSearchChange={onSearchChange}
      onSearchSubmit={onSearchSubmit}
      primaryActionLabel="新建记录"
      onPrimaryAction={onPrimaryAction}
      showBack={showBack}
      onBack={onBack}
      defaultSidebarCollapsed={defaultSidebarCollapsed}
      sidebarCollapsed={sidebarCollapsed}
      onSidebarCollapsedChange={onSidebarCollapsedChange}
      sidebarFooter={sidebarFooter}
    >
      {searchBanner}
      {activeNav === 'workbench' ? (
        <HomeContent
          session={session}
          saveState={saveState}
          saveDetail={saveDetail}
          recentItems={recentItems}
          pendingItems={pendingItems}
          previewBanner={previewBanner}
          statusNote={statusNote}
          onCaptureSelect={onCaptureSelect}
          onOpenRecent={onOpenRecent}
          onOpenPending={onOpenPending}
          onRetrySync={onRetrySync}
          onInspectConflict={onInspectConflict}
          extraSlot={extraHomeSlot}
        />
      ) : (
        <section className={styles.sectionPlaceholder} aria-label={NAV_TITLES[activeNav]}>
          <h2>{NAV_TITLES[activeNav]}</h2>
          <p>该功能模块尚未接入真实数据服务。可返回上一页或直接回到工作台继续验证录入入口与交互状态。</p>
          <div className={styles.placeholderActions}>
            {showBack && onBack && (
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={onBack}
              >
                返回上一页
              </button>
            )}
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => (onReturnWorkbench ? onReturnWorkbench() : onNavigate('workbench'))}
            >
              返回工作台
            </button>
          </div>
        </section>
      )}
    </AppShell>
  )
}

type ActivePanel =
  | { kind: 'capture', action: CaptureActionId }
  | { kind: 'create-new' }
  | { kind: 'more' }
  | { kind: 'notice', title: string, message: string }

const CAPTURE_DESCRIPTIONS: Record<CaptureActionId, { title: string, body: string }> = {
  camera: {
    title: '拍照或选图（暂未接入采集端口）',
    body: '相机连续拍摄与相册选图将在后续任务接通真实原件写入。此处仅验证入口打开、取消与焦点恢复，不会生成文件或报告已保存。',
  },
  paste: {
    title: '粘贴资料（暂未接入草稿存储）',
    body: '粘贴文字、聊天总结与表格将在后续任务接入本机草稿事务。此处仅验证操作入口与返回，不会持久化或触发上传。',
  },
  manual: {
    title: '手动记录（暂未接入记录服务）',
    body: '空白记录、模板与条件复用将随记录服务上线。此处不会创建正式实验或伪造保存成功。',
  },
  file: {
    title: '导入文件（暂未接入文件清单）',
    body: '文件校验、SHA-256 摘要与超限位置登记将由后续文件模块提供。当前不读取磁盘文件也不上传字节。',
  },
}

const DEFAULT_SAVE_STATE: SaveState = { state: 'unsaved' }
const DEFAULT_STATUS_NOTE =
  '当前仅验证工作台布局、入口与状态组件。尚未接入账号登录、本机草稿或同步服务，所有操作均不会写入持久化存储。'

function shouldStartDevPreview(): boolean {
  if (!import.meta.env.DEV || typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('preview') === 'sample'
}

// Default zero-arg entry used by web/src/main.tsx.
// Production builds contain zero synthetic research records or fake persistence actions.
export function Workbench() {
  const [navStack, setNavStack] = useState<NavId[]>(['workbench'])
  const activeNav: NavId = navStack[navStack.length - 1] ?? 'workbench'
  const [searchQuery, setSearchQuery] = useState('')
  const [searchFeedback, setSearchFeedback] = useState<string | null>(null)
  const [activePanel, setActivePanel] = useState<ActivePanel | null>(null)
  const [returnFocusEl, setReturnFocusEl] = useState<HTMLElement | null>(null)
  const [devPreviewEnabled, setDevPreviewEnabled] = useState<boolean>(shouldStartDevPreview)
  const [devBundle, setDevBundle] = useState<DevPreviewBundle | null>(null)
  const [previewStateIndex, setPreviewStateIndex] = useState(0)
  const [eventLog, setEventLog] = useState<string | null>(null)

  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const galleryHeadingId = useId()

  useEffect(() => {
    if (!activePanel) return
    const frame = window.requestAnimationFrame(() => {
      cancelBtnRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activePanel])

  useEffect(() => {
    if (!import.meta.env.DEV || !devPreviewEnabled) {
      setDevBundle(null)
      return
    }
    let active = true
    import('./home/dev-preview.ts').then((mod) => {
      if (active) setDevBundle(mod.DEV_PREVIEW_DATA)
    })
    return () => {
      active = false
    }
  }, [devPreviewEnabled])

  const openPanel = useCallback((panel: ActivePanel, trigger: HTMLElement | null) => {
    setReturnFocusEl(trigger)
    setActivePanel(panel)
  }, [])

  const closePanel = useCallback(() => {
    setActivePanel(null)
  }, [])

  const getFallbackFocusTarget = useCallback((): HTMLElement | null => {
    if (typeof document === 'undefined') return null
    const selectors = [
      '[data-eln-desktop-create="true"]',
      '[data-eln-mobile-add="true"]',
      '[data-capture-action="camera"]',
      'input[type="search"]',
      '#eln-main-content',
    ]
    for (const selector of selectors) {
      const candidate = document.querySelector(selector)
      if (!(candidate instanceof HTMLElement) || !candidate.isConnected) continue
      if (candidate.hasAttribute('disabled')) continue
      let hidden = false
      let cur: HTMLElement | null = candidate
      while (cur) {
        if (cur.hasAttribute('hidden')) {
          hidden = true
          break
        }
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') {
          hidden = true
          break
        }
        cur = cur.parentElement
      }
      if (!hidden) return candidate
    }
    return null
  }, [])

  const handleNavigate = useCallback((next: NavId) => {
    setNavStack((stack) => {
      const current = stack[stack.length - 1] ?? 'workbench'
      if (current === next) return stack
      return [...stack, next]
    })
  }, [])

  const handleBack = useCallback(() => {
    setNavStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : ['workbench']))
  }, [])

  const handleReturnWorkbench = useCallback(() => {
    setNavStack(['workbench'])
  }, [])

  const handleMobileTab = useCallback(
    (tab: MobileTabId, trigger: HTMLButtonElement) => {
      if (tab === 'add') {
        openPanel({ kind: 'create-new' }, trigger)
      } else if (tab === 'more') {
        openPanel({ kind: 'more' }, trigger)
      }
    },
    [openPanel],
  )

  const handleSearchSubmit = useCallback((value: string) => {
    const trimmed = value.trim()
    setSearchFeedback(
      trimmed
        ? `已收到查找关键词「${trimmed}」，当前尚未接入查询服务，已保留输入内容。`
        : '请输入关键词后再查找，当前尚未接入查询服务。',
    )
  }, [])

  const activeSaveState: SaveState =
    devBundle?.saveStates[previewStateIndex] ?? DEFAULT_SAVE_STATE

  const devSidebarFooter = import.meta.env.DEV ? (
    <div className={styles.devFooter}>
      <button
        type="button"
        className={styles.devToggleBtn}
        onClick={() => setDevPreviewEnabled((v) => !v)}
      >
        {devPreviewEnabled ? '退出开发样例（切回空态）' : '预览开发合成样例'}
      </button>
    </div>
  ) : (
    <span>私有空间 · 仅工程交互壳</span>
  )

  const devExtraSlot =
    import.meta.env.DEV && devBundle ? (
      <section className={styles.devGallery} aria-labelledby={galleryHeadingId}>
        <div className={styles.devGalleryHeader}>
          <h2 id={galleryHeadingId}>保存状态七态预览（仅开发样例）</h2>
          <p>点击下方按钮切换顶部状态条，或直接在列表中触发「重试 / 查看差异」事件。</p>
        </div>
        <div className={styles.devStateSwitchRow} role="group" aria-label="切换主状态预览">
          {devBundle.saveStates.map((item, index) => (
            <button
              key={`${item.state}-${index}`}
              type="button"
              className={styles.devStateBtn}
              aria-pressed={previewStateIndex === index}
              onClick={() => setPreviewStateIndex(index)}
            >
              {item.state}
            </button>
          ))}
        </div>
        <div className={styles.devStateStack}>
          {devBundle.saveStates.map((item, index) => (
            <SaveStatus
              key={`gallery-${item.state}-${index}`}
              value={item}
              onRetry={
                item.state === 'failed'
                  ? () => setEventLog(`已派发重试事件（${item.code}），实际重传待队列接入。`)
                  : undefined
              }
              onInspectConflict={
                item.state === 'conflict'
                  ? () =>
                      setEventLog(
                        `已派发查看差异事件（v${item.baseVersion} → v${item.currentVersion}），双方内容均已保留。`,
                      )
                  : undefined
              }
            />
          ))}
        </div>
        {eventLog && (
          <p className={styles.eventBanner} role="status">
            {eventLog}
          </p>
        )}
      </section>
    ) : null

  const dialogTitle =
    activePanel?.kind === 'capture'
      ? CAPTURE_DESCRIPTIONS[activePanel.action].title
      : activePanel?.kind === 'create-new'
        ? '选择录入方式'
        : activePanel?.kind === 'more'
          ? '更多入口'
          : activePanel?.kind === 'notice'
            ? activePanel.title
            : ''

  return (
    <>
      <WorkbenchView
        session={devBundle?.session ?? null}
        saveState={activeSaveState}
        saveDetail={
          devBundle
            ? undefined
            : '尚未接入本机草稿与服务器存储，不会将当前页面标记为已存或已同步。'
        }
        activeNav={activeNav}
        pinnedViews={devBundle?.pinnedViews ?? []}
        recentItems={devBundle?.recentItems ?? []}
        pendingItems={devBundle?.pendingItems ?? []}
        searchQuery={searchQuery}
        previewBanner={devBundle?.banner}
        statusNote={devBundle ? undefined : DEFAULT_STATUS_NOTE}
        showBack={navStack.length > 1}
        sidebarFooter={devSidebarFooter}
        searchBanner={
          searchFeedback ? (
            <p className={styles.searchNotice} role="status">
              {searchFeedback}
            </p>
          ) : null
        }
        extraHomeSlot={devExtraSlot}
        onNavigate={handleNavigate}
        onMobileTabAction={handleMobileTab}
        onSelectPinnedView={(viewId, trigger) =>
          openPanel(
            {
              kind: 'notice',
              title: '固定视图（未接入查询服务）',
              message: `已触发视图 ${viewId}，真实条件筛选将在结构查询阶段接入。`,
            },
            trigger,
          )
        }
        onSearchChange={setSearchQuery}
        onSearchSubmit={handleSearchSubmit}
        onPrimaryAction={(trigger) => openPanel({ kind: 'create-new' }, trigger)}
        onCaptureSelect={(action, trigger) => openPanel({ kind: 'capture', action }, trigger)}
        onOpenRecent={(id, trigger) =>
          openPanel(
            {
              kind: 'notice',
              title: '打开记录（未接入详情服务）',
              message: `已选择条目 ${id}，此样例仅用于验证工作台回调与焦点恢复。`,
            },
            trigger,
          )
        }
        onOpenPending={(id, trigger) =>
          openPanel(
            {
              kind: 'notice',
              title: '处理待办项（未接入整理服务）',
              message: `已选择待处理项 ${id}，真实冲突裁决与检测状态将在后续阶段接入。`,
            },
            trigger,
          )
        }
        onRetrySync={
          activeSaveState.state === 'failed'
            ? () => setEventLog(`已派发顶部状态栏重试事件（${activeSaveState.code}）。`)
            : undefined
        }
        onInspectConflict={
          activeSaveState.state === 'conflict'
            ? () =>
                setEventLog(
                  `已派发顶部状态栏查看差异事件（v${activeSaveState.baseVersion} vs v${activeSaveState.currentVersion}）。`,
                )
            : undefined
        }
        onBack={handleBack}
        onReturnWorkbench={handleReturnWorkbench}
      />

      <Dialog
        open={activePanel !== null}
        title={dialogTitle}
        description={
          activePanel?.kind === 'capture'
            ? '交互面板已打开，可随时按 Esc 或点击取消返回原按钮。'
            : undefined
        }
        onClose={closePanel}
        initialFocusRef={cancelBtnRef}
        returnFocusTo={returnFocusEl}
        getFallbackFocusTarget={getFallbackFocusTarget}
        footer={
          <button
            ref={cancelBtnRef}
            type="button"
            className={styles.secondaryBtn}
            onClick={closePanel}
          >
            取消并返回
          </button>
        }
      >
        {activePanel?.kind === 'capture' && (
          <p className={styles.dialogBodyText}>{CAPTURE_DESCRIPTIONS[activePanel.action].body}</p>
        )}

        {activePanel?.kind === 'create-new' && (
          <div className={styles.sheetList}>
            <p className={styles.dialogBodyText}>
              请选择一种录入方式（当前仅验证入口面板与取消，不执行落盘或上传）：
            </p>
            <ul className={styles.actionChoiceList}>
              {CAPTURE_ACTION_LIST.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={styles.choiceBtn}
                    onClick={() => setActivePanel({ kind: 'capture', action: item.id })}
                  >
                    <strong>{item.label}</strong>
                    <span>{item.hint}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {activePanel?.kind === 'more' && (
          <div className={styles.sheetList}>
            <ul className={styles.actionChoiceList}>
              {DEFAULT_NAV_ITEMS.filter((item) => item.id !== 'workbench' && item.id !== 'library').map(
                (item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={styles.choiceBtn}
                      onClick={() => {
                        handleNavigate(item.id)
                        closePanel()
                      }}
                    >
                      <strong>{item.label}</strong>
                      <span>切换至对应视图</span>
                    </button>
                  </li>
                ),
              )}
            </ul>
            {import.meta.env.DEV && (
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  setDevPreviewEnabled((v) => !v)
                  closePanel()
                }}
              >
                {devPreviewEnabled ? '退出开发样例（切回空态）' : '预览开发合成样例'}
              </button>
            )}
          </div>
        )}

        {activePanel?.kind === 'notice' && (
          <p className={styles.dialogBodyText}>{activePanel.message}</p>
        )}
      </Dialog>
    </>
  )
}
