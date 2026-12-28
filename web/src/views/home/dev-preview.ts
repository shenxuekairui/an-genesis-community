import type { SaveState, Session } from '../../../../contracts/core.ts'
import { exampleSession, saveExamples } from '../../../../contracts/examples.ts'
import type { PinnedViewItem } from '../../ui/index.ts'
import type { PendingItem, RecentItem } from './HomeContent.tsx'

export type DevPreviewBundle = {
  readonly banner: string
  readonly session: Session
  readonly pinnedViews: readonly PinnedViewItem[]
  readonly recentItems: readonly RecentItem[]
  readonly pendingItems: readonly PendingItem[]
  readonly saveStates: readonly SaveState[]
}

export const DEV_PREVIEW_DATA: DevPreviewBundle = {
  banner: '开发预览（仅限合成样例）· 用于验证布局与七种保存状态，不含真实科研数据，不会写入存储。',
  session: exampleSession,
  pinnedViews: [
    { id: 'preview-view-malic', label: '合成视图 · 苹果酸筛选' },
    { id: 'preview-view-awaiting', label: '合成视图 · 等检测结果' },
    { id: 'preview-view-weekly', label: '合成视图 · 本周汇总' },
  ],
  recentItems: [
    {
      id: 'preview-recent-malic',
      title: '合成样例 · 苹果酸筛选进展',
      meta: '合成数据 · 对比视图 · 3 组条件',
      actionLabel: '继续查看',
    },
    {
      id: 'preview-recent-l18',
      title: '合成样例 · B 组电解液 L-18',
      meta: '合成数据 · 实验记录 · 待补测试图谱',
      actionLabel: '继续编辑',
    },
    {
      id: 'preview-recent-titiox',
      title: '合成样例 · 电极制备 Ti/TiOx',
      meta: '合成数据 · 样品制备 · 关联 2 份占位原件',
      actionLabel: '打开记录',
    },
  ],
  pendingItems: [
    {
      id: 'preview-pending-conflict',
      title: '合成样例 · B 组电位存在两条记录',
      detail: '合成提示：本机草稿与另一设备修订并存，双方版本均已保留，需人工核对。',
      actionLabel: '查看差异',
      severity: 'warning',
    },
    {
      id: 'preview-pending-assay',
      title: '合成样例 · 两组仍待检测',
      detail: '合成提示：L-18 与对照组尚缺检测回传，收到原件后可继续关联。',
      actionLabel: '去补充',
      severity: 'info',
    },
  ],
  saveStates: saveExamples,
}
