import { expect, test } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { exampleSession } from '../../../contracts/examples.ts'
import type { MarkdownResult } from '../../../contracts/markdown-export.ts'

const modulePath = '/src/platform/session-client.ts'
const markdown = '# 合成工作流 🧪\n\n步骤 1：对照 20 μL\n\n- 待办：复核差异\n'

function receipt(): MarkdownResult {
  return {
    jobId: randomUUID(), resultId: randomUUID(), kind: 'markdown', state: 'succeeded', stage: 'ready',
    bytes: Buffer.byteLength(markdown), sha256: createHash('sha256').update(markdown).digest('hex'),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }
}

test('only a live Web session can save the verified Markdown bytes as a local file', async ({ page }) => {
  await page.goto('/')
  const downloads: string[] = []
  page.on('download', file => downloads.push(file.suggestedFilename()))
  const host = await page.evaluateHandle(async ({ modulePath, exampleSession, markdown }) => {
    const { createSessionClient } = await import(modulePath) as typeof import('../../../web/src/platform/session-client.ts')
    return async (result: MarkdownResult, lockBeforeReply: boolean) => {
      const calls: string[] = []
      const client = createSessionClient(async (url, init) => {
        calls.push(String(url))
        if (url === '/api/v1/session') {
          return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
        }
        if (url !== '/api/v1/exports/' + result.resultId + '/download' || init?.method !== 'GET') {
          throw new Error('Unexpected download request')
        }
        const reply = new Response(markdown, { headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="an-genesis-' + result.resultId + '.md"',
          'Content-Length': String(result.bytes),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        } })
        // At this point the old session has already sent the request.
        if (lockBeforeReply) client.lock()
        return reply
      })
      const port = client.bindMarkdown(await client.current())
      try {
        await port.save(result)
        return { calls, error: null }
      } catch (error) {
        return { calls, error: error instanceof Error ? error.message : 'unknown' }
      }
    }
  }, { modulePath, exampleSession, markdown })

  const stale = receipt()
  expect(await host.evaluate((save, result) => save(result, true), stale)).toEqual({
    calls: ['/api/v1/session', '/api/v1/exports/' + stale.resultId + '/download'], error: 'STALE_SESSION',
  })

  // Use the next completed browser download as the observation boundary for the late response.
  const current = receipt()
  const name = 'an-genesis-' + current.resultId + '.md'
  const [file, status] = await Promise.all([
    page.waitForEvent('download'),
    host.evaluate((save, result) => save(result, false), current),
  ])
  try {
    expect(status).toEqual({
      calls: ['/api/v1/session', '/api/v1/exports/' + current.resultId + '/download'], error: null,
    })
    expect(file.suggestedFilename()).toBe(name)
    const bytes = await readFile(await file.path())
    expect(bytes).toEqual(Buffer.from(markdown))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(current.sha256)
    expect(downloads).toEqual([name])
  } finally {
    await file.delete()
    await host.dispose()
  }
})
