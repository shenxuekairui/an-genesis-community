import { validDirectory } from '../../../../contracts/directory.ts'

// Only a user-initiated folder picker or a validated, reopened draft marks
// files. Ordinary uploads and drops never infer a directory from a File.
const paths = new WeakMap<File, string>()

export function directoryPath(file: File) {
  return paths.get(file)
}

export function rememberDirectory(files: readonly File[]): boolean {
  const entries = files.map(file => ({ name: file.name, relativePath: file.webkitRelativePath }))
  const folder = entries[0]?.relativePath?.split('/')[0]
  if (!folder || !entries.every(entry => entry.relativePath?.startsWith(folder + '/')) ||
      !validDirectory(entries)) return false
  files.forEach((file, index) => paths.set(file, entries[index]!.relativePath))
  return true
}

export function rememberPath(file: File, relativePath: string) {
  if (!validDirectory([{ name: file.name, relativePath }])) throw new Error('INVALID_DIRECTORY')
  paths.set(file, relativePath)
}
