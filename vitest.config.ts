import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['{web,server,contracts,modules,tests}/**/*.test.{ts,tsx}'],
    // Both worktrees share a host. Leave room for the CLI subprocess tests.
    maxWorkers: Math.min(4, availableParallelism()),
  },
})
