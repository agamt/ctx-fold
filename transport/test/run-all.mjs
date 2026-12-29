// C1-A Windows Master Runner (--unhandled-rejections=strict)
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const suites = [
  'broker-promise-timing.test.mjs',
  'w1-etw-observer.test.mjs',
  'coordinator-ledger-recovery.test.mjs',
  'c1b-loopback.test.mjs',
]

for (const s of suites) {
  const full = path.join(here, s)
  const out = execFileSync(process.execPath, ['--unhandled-rejections=strict', full], { encoding: 'utf8' })
  process.stdout.write(out)
}
console.log('ALL C1-A WINDOWS SUITES PASSED (--unhandled-rejections=strict)')
