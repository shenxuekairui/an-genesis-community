export { EvidenceLocatorPanel } from './EvidenceLocatorPanel.tsx'
export type { EvidenceLocatorPanelProps } from './EvidenceLocatorPanel.tsx'
export { RevisionDiffPanel } from './RevisionDiffPanel.tsx'
export type { RevisionDiffPanelProps } from './RevisionDiffPanel.tsx'
export { RevisionEvidenceWorkspace } from './RevisionEvidenceWorkspace.tsx'
export {
  buildActiveConflictSignature,
  buildRevisionScopeIdentity,
  extractConflictFromError,
  getExifCssTransform,
  isAbortLikeError,
  isRecordDetailReceipt,
  isSafeRasterPreviewUrl,
  normalizeRevisionError,
  resolveEvidenceCards,
  validateCreateMutationReceipt,
  validatePatchMutationReceipt,
} from './revision-controller.ts'
export type {
  CreateReceiptValidationOptions,
  PatchReceiptValidationOptions,
} from './revision-controller.ts'
export type {
  ActiveRevisionConflict,
  NormalizedRevisionError,
  ResolvedEvidenceCard,
  RevisionErrorContext,
  RevisionEvidencePort,
  RevisionEvidenceWorkspaceHandle,
  RevisionEvidenceWorkspaceProps,
  RevisionEvidenceWorkspaceStateSnapshot,
  RevisionResolutionOutcome,
  SourcePagePreviewAsset,
} from './types.ts'
