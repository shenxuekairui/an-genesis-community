import type { Locator } from '@playwright/test'

// Playwright's default timeout diagnostics may include the value passed to fill.
export async function fillPrivate(field: Locator, value: string) {
  try { await field.fill(value) }
  catch { throw new Error('Cannot fill private account field') }
}
