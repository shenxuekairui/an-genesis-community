import { readdirSync, lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { cluster } from './cluster.ts'
import { migrate } from './database.ts'

export async function resetTest() {
  const local = cluster('test')
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  // A crash artifact, unexpected file or junction requires inspection before either store changes.
  const dirs = readdirSync(local.blobs).filter(name => name !== '.instance').map(name => {
    const dir = join(local.blobs, name)
    if (!uuid.test(name) || !lstatSync(dir).isDirectory()) throw new Error('Unexpected test directory')
    const files = readdirSync(dir).map(file => {
      const path = join(dir, file)
      const stat = lstatSync(path)
      if (!uuid.test(file) || !stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected test file')
      return path
    })
    return { dir, files }
  })
  await migrate(local, 0)
  for (const { dir, files } of dirs) {
    for (const path of files) unlinkSync(path)
    rmdirSync(dir)
  }
  await migrate(local, 1)
  await migrate(local, undefined, true)
}
