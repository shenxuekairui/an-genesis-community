import type { Folder } from '../../../../contracts/catalog.ts'
import { createContext, useContext, type ReactNode } from 'react'
import type { FindMode } from './types.ts'

export type SearchLocation = { tab: 'find', query: string, mode: FindMode } | { tab: 'library' }

export const StructuredFolders = createContext<readonly Folder[]>([])
export const StructuredSlot = createContext<(location: SearchLocation, folders: readonly Folder[]) => ReactNode>(() => null)

export function StructuredEntry(location: SearchLocation) {
  return useContext(StructuredSlot)(location, useContext(StructuredFolders))
}
