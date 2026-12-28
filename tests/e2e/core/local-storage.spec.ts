import { test, expect } from '@playwright/test'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

test('the dev server refuses private storage even through the Vite filesystem route', async ({ request }) => {
  await mkdir('.local', { recursive: true })
  const path = resolve('.local', randomUUID() + '.txt')
  const canary = 'synthetic-private-' + randomUUID()
  await writeFile(path, canary, { flag: 'wx' })
  try {
    const response = await request.get('/@fs/' + path.replaceAll('\\', '/'))
    expect([403, 404]).toContain(response.status())
    expect(await response.text()).not.toContain(canary)
  } finally {
    await unlink(path)
  }
})
