import { emptySeconds, pairedReport, type Week } from './week.ts'

function arm(minutes: number): Week['original'] {
  return {
    backlog: 0,
    tasks: [{
      task: 1, completed: true, failure: 'none', corrections: 1, parallelUpload: 300,
      seconds: { ...emptySeconds(), capture: 60, organize: minutes * 60 - 240, verify: 90, correct: 60, wait: 30 },
    }],
  }
}
export function example(): Week {
  return {
    id: 'P001', category: 'paper', order: 'old-first', physical: false, daily: false,
    original: arm(60), off: arm(42),
  }
}

if (import.meta.main) {
  const report = pairedReport([example()])
  console.log(JSON.stringify({ source: '合成算例，真实试用待验证', percent: report.medianSaving! * 100, report }, null, 2))
}
