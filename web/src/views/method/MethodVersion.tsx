import { WorkflowIcon } from '../../ui/index.ts'
import type { MethodExtractionSource } from './types.ts'
import styles from './method.module.css'

export function originalVersion(source: MethodExtractionSource) {
  return source.currentMethodVersion ? '旧执行固定 v' + source.currentMethodVersion : '首次提取，原工作流不变'
}

export function MethodVersion({ source, next }: { source: MethodExtractionSource, next: number }) {
  return <>
    <span className={styles.subtitle}>来源工作流 {source.sourceWorkflowCode}（v{source.sourceWorkflowVersion}）</span>
    <span className={`${styles.badge} ${styles.badgePrimary}`}>
      <WorkflowIcon size={16} />新模板版本 v{next}
    </span>
    <span className={`${styles.badge} ${styles.badgeInfo}`}>{originalVersion(source)}</span>
  </>
}
