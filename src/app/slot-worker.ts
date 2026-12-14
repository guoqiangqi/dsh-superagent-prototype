/**
 * Host-installed reference plugin. The caller provides only a public Issue number
 * and pool size. Reviewers, profiles, forge APIs, credentials and policy are absent.
 */
import { readFileSync } from 'node:fs'

const { number, candidateCount } = JSON.parse(readFileSync(0, 'utf8'))
if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(candidateCount) || candidateCount < 1
  || process.permission?.has('fs.write') || process.permission?.has('child') || Object.keys(process.env).some(key => key !== '__CF_USER_TEXT_ENCODING')) {
  process.exitCode = 1
} else {
  process.stdout.write(JSON.stringify({
    slotId: 'issue.triage-assign', pluginId: 'reference-owner-rotation', version: '1.0.0',
    index: (number - 1) % candidateCount,
  }))
}
