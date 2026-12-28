import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'

// Each run owns a new browser profile, one account and one saved synthetic file.
export async function reopen(page: Page, limits: { promptBytes: number, maxFileBytes: number }) {
  const context = page.context()
  const origin = new URL(page.url()).origin
  const writes: string[] = []
  context.on('request', req => {
    if (req.method() !== 'GET' && req.url().startsWith(origin + '/api/v1/')) {
      writes.push(req.method() + ' ' + new URL(req.url()).pathname)
    }
  })

  const text = '合成大文件 · 重新确认'
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const field = () => page.getByLabel('文字说明或粘贴内容')
  const large = () => page.locator('li[data-limit-status="over_prompt_threshold"]')
  const blocked = () => page.locator('li[data-limit-status="over_hard_limit"]')
  const approve = () => large().getByRole('button', { name: '仍托管上传' }).click()
  async function save() {
    await button('保存草稿').click()
    await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  }
  async function openDraft() {
    await button('本机草稿').click()
    await page.getByRole('button', { name: /草稿 .*版本 1/ }).click()
    await page.getByText('reopen.bin', { exact: true }).first().waitFor()
    assert.equal(await field().inputValue(), text)
  }

  async function cold(offline: boolean) {
    await page.close()
    await context.setOffline(offline)
    page = await context.newPage()
    const response = await page.goto(origin)
    if (offline) assert(response?.fromServiceWorker())
    await page.getByText(offline ? '离线 · 请先保存本机' : '已准备离线页面', { exact: true }).waitFor()
    await openDraft()
  }

  // A blank list alone cannot distinguish a valid unpinned draft from a lost one.
  async function checkLocal(count: number) {
    await button('待续传').click()
    await page.getByText('暂无待续传版本。').waitFor()
    const state = await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('an-genesis-web')
      open.onupgradeneeded = () => open.transaction?.abort()
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction(['identity', 'queue', 'originals'], 'readonly')
        const policy = tx.objectStore('identity').get('offline-policy')
        const queue = tx.objectStore('queue').getAll()
        const originals = tx.objectStore('originals').count()
        tx.onabort = () => reject(tx.error)
        tx.oncomplete = () => {
          db.close()
          try {
            resolve({
              prompt: policy.result.promptBytes, max: policy.result.maxFileBytes,
              originals: originals.result,
              intents: queue.result.map(row => {
                const journal = JSON.parse(row.checkpoint.payload)
                return 'note' in journal || 'reference' in journal
              }),
            })
          } catch (error) { reject(error) }
        }
      }
    }))
    assert.deepEqual(state, {
      prompt: limits.promptBytes, max: limits.maxFileBytes, originals: count,
      intents: Array(count).fill(false),
    })
    assert.deepEqual(writes, [])
  }

  async function refuseBoth(reason: RegExp) {
    for (const action of ['新建手记并同步', '关联已有记录']) {
      await button(action).click()
      await page.getByRole('alert').filter({ hasText: reason }).waitFor()
      assert.equal(await page.getByRole('dialog').count(), 0)
      await checkLocal(1)
      await openDraft()
    }
  }

  await context.setOffline(true)
  await field().fill(text)
  await page.getByTestId('capture-files-input').setInputFiles({
    name: 'reopen.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(120, 0x43),
  })
  await large().getByText(/超过 100 B 提示阈值/).first().waitFor()
  await approve()
  await save()
  await checkLocal(1)

  await cold(false)
  await large().getByText(/超过 100 B 提示阈值/).first().waitFor()
  await refuseBoth(/请重新确认大文件上传并保存草稿/)

  // The same login now learns tighter limits. Both must survive a cold offline boot.
  limits.promptBytes = 90
  limits.maxFileBytes = 110
  await cold(false)
  await blocked().getByText(/超过 110 B 硬上限/).first().waitFor()
  await refuseBoth(/原件超过当前大小上限/)
  await cold(true)
  await blocked().getByText(/超过 110 B 硬上限/).first().waitFor()
  assert.equal(await blocked().getByRole('button', { name: '仍托管上传' }).count(), 0)
  assert(await button('保存草稿').isDisabled())
  await checkLocal(1)

  // Only renewed consent and a new local save can unlock the normal confirmation.
  limits.maxFileBytes = 200
  await cold(false)
  await large().getByText(/超过 90 B 提示阈值/).first().waitFor()
  await approve()
  await save()
  await button('新建手记并同步').click()
  await page.getByRole('dialog').getByText(/草稿第 2 版/).waitFor()
  // Another online tab refreshes the policy after the dialog opens.
  limits.maxFileBytes = 110
  const peer = await context.newPage()
  await peer.goto(origin)
  await peer.getByText('已准备离线页面', { exact: true }).waitFor()
  await peer.close()
  await button('确认同步').click()
  await page.getByRole('alert').filter({ hasText: '上传限制已变化' }).waitFor()
  await checkLocal(2)
}
