import type { MobileTabId } from '../ui/AppShell.tsx'
import { LibraryIcon, MoreIcon, PlusIcon, SearchIcon, WorkbenchIcon } from '../ui/Icons.tsx'
import styles from './device-notebook.module.css'

export type NotebookArea = Exclude<MobileTabId, 'add'>
export const titles = {
  workbench: '工作台', library: '实验库', add: '添加', find: '查找', more: '更多',
} satisfies Record<MobileTabId, string>

const tabs = [
  ['workbench', WorkbenchIcon], ['library', LibraryIcon], ['add', PlusIcon],
  ['find', SearchIcon], ['more', MoreIcon],
] as const

export function DeviceTabs({ area, disabled, ready, navigate, add }: {
  area: NotebookArea, disabled: boolean, ready: boolean, navigate: (area: NotebookArea) => void, add: () => void,
}) {
  return <nav className={styles.tabs} aria-label="移动端主导航">
    {tabs.map(([tab, Icon]) => <button key={tab} type="button"
      disabled={disabled || (tab === 'add' && !ready)}
      className={tab === 'add' ? styles.add : undefined}
      data-notebook-tab={tab}
      aria-current={tab === area ? 'page' : undefined}
      onClick={() => tab === 'add' ? add() : navigate(tab)}>
      <span className={styles.tabIcon}><Icon size={tab === 'add' ? 24 : 21} /></span>
      <span>{titles[tab]}</span>
    </button>)}
  </nav>
}
