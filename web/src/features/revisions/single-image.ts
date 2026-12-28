import { isPinnedSource, type SourceKey } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'

export const maxCatalogImageBytes = 12 * 1024 * 1024

// A verified match identifies the original even when the catalog cannot preview its format.
export function singleImageFile(detail: SourceDetail | undefined, { sourceId, version }: SourceKey) {
  if (!isPinnedSource(detail, { sourceId, version }) || detail.source.kind !== 'managed' ||
      detail.files.length !== 1 || detail.files[0]?.state !== 'verified') return
  const file = detail.source.files[0]
  if (file?.mediaType.startsWith('image/')) return file
}

export function catalogImageFormat(mediaType: string) {
  return mediaType === 'image/png' || mediaType === 'image/jpeg'
}
