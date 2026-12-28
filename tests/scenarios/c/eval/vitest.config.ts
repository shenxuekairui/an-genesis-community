import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['tests/scenarios/c/eval/c04.eval.ts'], reporters: ['verbose'] },
})
