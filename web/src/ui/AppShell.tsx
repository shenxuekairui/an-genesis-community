import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  BackIcon,
  BrandMarkIcon,
  CalendarIcon,
  FilesIcon,
  InboxIcon,
  LibraryIcon,
  MenuIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  WorkbenchIcon,
  WorkflowIcon,
} from './Icons.tsx'
import styles from './app-shell.module.css'

export type NavId = 'workbench' | 'daily' | 'library' | 'workflow' | 'files' | 'inbox'
export type MobileTabId = 'workbench' | 'library' | 'add' | 'find' | 'more'

export type NavItem = {
  id: NavId
  label: string
  badge?: number | undefined
}

export type PinnedViewItem = {
  id: string
  label: string
}

export const DEFAULT_NAV_ITEMS: readonly NavItem[] = [
  { id: 'workbench', label: '工作台' },
  { id: 'daily', label: '每日记录' },
  { id: 'library', label: '实验库' },
  { id: 'workflow', label: '工作流' },
  { id: 'files', label: '样品与文件' },
  { id: 'inbox', label: '待整理' },
]

export type AppShellProps = {
  activeNav: NavId
  onNavigate: (id: NavId) => void
  onMobileTabAction?: ((tab: MobileTabId, trigger: HTMLButtonElement) => void) | undefined
  navItems?: readonly NavItem[] | undefined
  pinnedViews?: readonly PinnedViewItem[] | undefined
  onSelectPinnedView?: ((viewId: string, trigger: HTMLButtonElement) => void) | undefined
  eyebrow?: string | undefined
  pageTitle: string
  searchQuery: string
  onSearchChange: (value: string) => void
  onSearchSubmit: (value: string) => void
  searchPlaceholder?: string | undefined
  primaryActionLabel?: string | undefined
  onPrimaryAction?: ((trigger: HTMLButtonElement) => void) | undefined
  showBack?: boolean | undefined
  onBack?: (() => void) | undefined
  defaultSidebarCollapsed?: boolean | undefined
  sidebarCollapsed?: boolean | undefined
  onSidebarCollapsedChange?: ((collapsed: boolean) => void) | undefined
  sidebarFooter?: ReactNode | undefined
  children: ReactNode
}

function navIcon(id: NavId) {
  switch (id) {
    case 'workbench':
      return <WorkbenchIcon size={18} />
    case 'daily':
      return <CalendarIcon size={18} />
    case 'library':
      return <LibraryIcon size={18} />
    case 'workflow':
      return <WorkflowIcon size={18} />
    case 'files':
      return <FilesIcon size={18} />
    case 'inbox':
      return <InboxIcon size={18} />
  }
}

function detectInitialCollapsed(): boolean {
  if (typeof window === 'undefined') return false
  return window.innerWidth >= 768 && window.innerWidth < 1100
}

// A feature can render standalone or inside the authenticated application.
const InsideShell = createContext(false)
export function AppShell(props: AppShellProps) {
  return useContext(InsideShell) ? <>{props.children}</> : (
    <InsideShell.Provider value={true}><ShellFrame {...props} /></InsideShell.Provider>
  )
}

function ShellFrame({
  activeNav,
  onNavigate,
  onMobileTabAction,
  navItems = DEFAULT_NAV_ITEMS,
  pinnedViews = [],
  onSelectPinnedView,
  eyebrow = '个人空间',
  pageTitle,
  searchQuery,
  onSearchChange,
  onSearchSubmit,
  searchPlaceholder = '搜索记录、样品、文件及现象',
  primaryActionLabel = '新建记录',
  onPrimaryAction,
  showBack = false,
  onBack,
  defaultSidebarCollapsed,
  sidebarCollapsed: controlledCollapsed,
  onSidebarCollapsedChange,
  sidebarFooter,
  children,
}: AppShellProps) {
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState<boolean>(
    () => defaultSidebarCollapsed ?? detectInitialCollapsed(),
  )
  const sidebarNavId = useId()
  const searchInputId = useId()
  const searchInputRef = useRef<HTMLInputElement>(null)

  const collapsed = controlledCollapsed ?? uncontrolledCollapsed

  useEffect(() => {
    if (controlledCollapsed !== undefined || defaultSidebarCollapsed !== undefined) return
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(min-width: 768px) and (max-width: 1099px)')
    const handleChange = (event: MediaQueryListEvent) => {
      setUncontrolledCollapsed(event.matches)
    }
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [controlledCollapsed, defaultSidebarCollapsed])

  function toggleSidebar() {
    const next = !collapsed
    if (controlledCollapsed === undefined) {
      setUncontrolledCollapsed(next)
    }
    onSidebarCollapsedChange?.(next)
  }

  function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onSearchSubmit(searchQuery)
  }

  function handleMobileTab(tab: MobileTabId, trigger: HTMLButtonElement) {
    if (tab === 'workbench') {
      onNavigate('workbench')
    } else if (tab === 'library') {
      onNavigate('library')
    } else if (tab === 'find') {
      searchInputRef.current?.focus()
    }
    onMobileTabAction?.(tab, trigger)
  }

  return (
    <div className={styles.shell}>
      <a href="#eln-main-content" className={`${styles.skipLink} eln-visually-hidden`}>
        跳至主要内容
      </a>

      <aside
        className={`${styles.sidebar} ${collapsed ? styles.sidebarCollapsed : ''}`}
        aria-label="侧栏导航"
        data-collapsed={collapsed ? 'true' : 'false'}
      >
        <div className={styles.brandRow}>
          <div className={styles.brand}>
            <BrandMarkIcon size={28} />
            {!collapsed && (
              <div className={styles.brandText}>
                <span className={styles.brandTitle}>实验手记</span>
                <span className={styles.brandSub}>溯光·格物</span>
              </div>
            )}
          </div>
          <button
            type="button"
            className={styles.sidebarToggle}
            aria-expanded={!collapsed}
            aria-controls={sidebarNavId}
            aria-label={collapsed ? '展开侧栏导航' : '收起侧栏导航'}
            onClick={toggleSidebar}
          >
            <MenuIcon size={18} />
          </button>
        </div>

        <nav id={sidebarNavId} aria-label="主导航">
          <ul className={styles.navList}>
            {navItems.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className={styles.navBtn}
                  aria-current={activeNav === item.id ? 'page' : undefined}
                  aria-label={collapsed ? item.label : undefined}
                  onClick={() => onNavigate(item.id)}
                >
                  {navIcon(item.id)}
                  {!collapsed && <span>{item.label}</span>}
                  {!collapsed && item.badge !== undefined && item.badge > 0 && (
                    <span className={styles.navBadge}>{item.badge}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        {!collapsed && pinnedViews.length > 0 && (
          <div className={styles.pinnedSection} aria-label="固定视图">
            <p className={styles.pinnedTitle}>固定视图</p>
            <ul className={styles.navList}>
              {pinnedViews.map((view) => (
                <li key={view.id}>
                  <button
                    type="button"
                    className={styles.pinnedBtn}
                    onClick={(event) => onSelectPinnedView?.(view.id, event.currentTarget)}
                  >
                    {view.label}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {!collapsed && sidebarFooter && <div className={styles.sidebarFooter}>{sidebarFooter}</div>}
      </aside>

      <div className={styles.contentColumn}>
        <header className={styles.topbar}>
          <div className={styles.topbarLeft}>
            {showBack && onBack && (
              <button type="button" className={styles.backBtn} onClick={onBack}>
                <BackIcon size={18} />
                <span>返回</span>
              </button>
            )}
            <div className={styles.headingBlock}>
              <p className={styles.eyebrow}>{eyebrow}</p>
              <h1 className={styles.pageTitle}>{pageTitle}</h1>
            </div>
          </div>

          <div className={styles.topbarRight}>
            <form className={styles.searchForm} role="search" onSubmit={handleSearch}>
              <label htmlFor={searchInputId} className="eln-visually-hidden">
                全局查找
              </label>
              <div className={styles.searchFieldWrap}>
                <span className={styles.searchIcon}>
                  <SearchIcon size={18} />
                </span>
                <input
                  ref={searchInputRef}
                  id={searchInputId}
                  type="search"
                  className={styles.searchInput}
                  value={searchQuery}
                  placeholder={searchPlaceholder}
                  onChange={(event) => onSearchChange(event.target.value)}
                />
              </div>
              <button type="submit" className={styles.searchSubmit}>
                查找
              </button>
            </form>

            {onPrimaryAction && (
              <button
                type="button"
                className={`${styles.primaryBtn} ${styles.mobilePrimaryCta}`}
                data-eln-desktop-create="true"
                onClick={(event) => onPrimaryAction(event.currentTarget)}
              >
                <PlusIcon size={18} />
                <span>{primaryActionLabel}</span>
              </button>
            )}
          </div>
        </header>

        <main id="eln-main-content" className={styles.main} tabIndex={-1} lang="zh-CN">
          <div className={styles.mainInner}>{children}</div>
        </main>
      </div>

      <nav className={styles.bottomNav} aria-label="移动端主导航">
        <ul className={styles.bottomList}>
          <li>
            <button
              type="button"
              className={styles.bottomBtn}
              aria-current={activeNav === 'workbench' ? 'page' : undefined}
              onClick={(event) => handleMobileTab('workbench', event.currentTarget)}
            >
              <WorkbenchIcon size={20} />
              <span>工作台</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              className={styles.bottomBtn}
              aria-current={activeNav === 'library' ? 'page' : undefined}
              onClick={(event) => handleMobileTab('library', event.currentTarget)}
            >
              <LibraryIcon size={20} />
              <span>实验库</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              className={`${styles.bottomBtn} ${styles.bottomAdd}`}
              data-eln-mobile-add="true"
              onClick={(event) => handleMobileTab('add', event.currentTarget)}
            >
              <PlusIcon size={20} />
              <span>添加</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              className={styles.bottomBtn}
              onClick={(event) => handleMobileTab('find', event.currentTarget)}
            >
              <SearchIcon size={20} />
              <span>查找</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              className={styles.bottomBtn}
              onClick={(event) => handleMobileTab('more', event.currentTarget)}
            >
              <MoreIcon size={20} />
              <span>更多</span>
            </button>
          </li>
        </ul>
      </nav>
    </div>
  )
}
