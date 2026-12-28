import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/core/**/*.pg.ts'],
    fileParallelism: false,
    testTimeout: 15000,
  },
})
