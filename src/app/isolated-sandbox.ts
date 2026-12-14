import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, openSync, closeSync, fstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { PolicyEngineBridge } from './policy-engine-bridge.ts'

type Runner = {
  policy: Pick<PolicyEngineBridge, 'confineSandboxCommand' | 'classifySandboxFailure'>
  workspaceRoot: string
  argv: readonly string[]
  mode: 'read-only' | 'workspace-write'
  timeoutMs: number
  signal?: AbortSignal
  issueNumber?: number
  stdin?: string
}
export type IsolatedResult = {
  status: 'completed' | 'denied' | 'error' | 'skipped'
  exitCode?: number
  stdout: string
  stderr: string
  isolation?: string
}
const stopped = (status: Exclude<IsolatedResult['status'], 'completed'>): IsolatedResult => ({ status, stdout: '', stderr: '' })

// Only a caller-owned disposable directory, never a checkout, home or a system temp root.
function validateTree(root: string, copyTo?: string) {
  let count = 0
  let bytes = 0
  const digest = createHash('sha256')
  function walk(path: string, rel: string, depth: number) {
    if (depth > 32 || ++count > 10_000) throw new Error('workspace limit')
    const s = lstatSync(path)
    if (s.isDirectory()) {
      if (copyTo && rel) mkdirSync(join(copyTo, rel), { mode: 0o700 })
      for (const name of readdirSync(path).sort()) {
        if (/^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.config|\.gnupg|\.kube|id_rsa|id_ed25519|credentials|.*\.(?:pem|p12|key))$/i.test(name)) throw new Error('private input')
        walk(join(path, name), join(rel, name), depth + 1)
      }
      return
    }
    if (!s.isFile() || s.nlink !== 1 || (bytes += s.size) > 64 * 1024 * 1024) throw new Error('unsafe entry')
    if (copyTo) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const current = fstatSync(fd)
        if (current.ino !== s.ino || current.dev !== s.dev || current.size !== s.size || current.nlink !== 1) throw new Error('input changed')
        const data = readFileSync(fd)
        if (data.length !== s.size) throw new Error('input changed')
        digest.update(JSON.stringify([rel, data.length, s.mode & 0o111])).update(data)
        writeFileSync(join(copyTo, rel), data, { mode: s.mode & 0o111 ? 0o700 : 0o600, flag: 'wx' })
      } finally { closeSync(fd) }
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error('missing directory')
  walk(root, '', 0)
  return { sha256: digest.digest('hex'), bytes }
}

/** Inputs are staged by the operator, never downloaded or selected by issue text. */
export function issueSandboxCopy(source: string, repo: string, number: number) {
  const base = process.env.COMMUNITY_SANDBOX_INPUT_ROOT
  if (!base || !isAbsolute(base) || !Number.isSafeInteger(number) || number < 1
    || !/^[\w-]+$/.test(source) || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) return
  const input = join(realpathSync(base), source, repo, String(number))
  if (realpathSync(input) !== input) throw new Error('indirect input')
  const root = mkdtempSync(join(tmpdir(), 'sa-issue-'))
  const dispose = () => rmSync(root, { recursive: true, force: true })
  try {
    const { bytes, sha256 } = validateTree(input, root)
    if (!bytes) throw new Error('empty input')
    return { root, sha256, dispose }
  } catch (e) { dispose(); throw e }
}

// DSH's full label applies to writes. Rebuild its platform profile with a restrictive
// read set and no network. Never concatenate untrusted text into a Seatbelt program.
function restrictedCommand(wrapped: readonly string[], root: string, input: Runner) {
  const { argv, mode } = input
  const split = wrapped.indexOf('--')
  if (split < 1 || wrapped.length !== split + 1 + argv.length || !argv.every((a, i) => wrapped[split + i + 1] === a)) return
  if (process.platform === 'darwin' && ['sandbox-exec', '/usr/bin/sandbox-exec'].includes(wrapped[0]!)
    && split === 3 && wrapped[1] === '-p' && wrapped[2]?.includes('(deny file-write*)')) {
    const profile = [
      '(version 1)', '(deny default)', '(import "dyld-support.sb")', '(deny network*)',
      '(allow process-fork process-exec sysctl-read)',
      '(allow file-read* file-map-executable (subpath (param "ROOT")) (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/private/var/select/sh") (literal "/dev/random") (literal "/dev/urandom"))',
      '(allow file-write* (literal "/dev/null"))',
      mode === 'workspace-write' ? '(allow file-write* (subpath (param "ROOT")))' : '',
    ].join('\n')
    return { isolation: 'dsh-seatbelt-v1', file: '/usr/bin/sandbox-exec', args: ['-D', 'ROOT=' + root, '-p', profile, '--', ...argv], home: root }
  }
  if (process.platform === 'linux' && process.env.COMMUNITY_SANDBOX_LINUX_BWRAP === '/usr/bin/bwrap'
    && ['bwrap', '/usr/bin/bwrap'].includes(wrapped[0]!) && wrapped[1] === '--ro-bind') {
    const stat = lstatSync('/usr/bin/bwrap')
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) return
    return {
      isolation: 'dsh-bwrap-v1', file: '/usr/bin/bwrap', home: '/workspace',
      args: ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
        '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
        '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
        '--proc', '/proc', '--dev', '/dev', mode === 'workspace-write' ? '--bind' : '--ro-bind', root, '/workspace',
        '--chdir', '/workspace', '--', ...argv],
    }
  }
}

export async function runIsolatedSandbox(input: Runner): Promise<IsolatedResult> {
  const { policy, workspaceRoot, argv, mode, timeoutMs, signal, issueNumber, stdin } = input
  try {
    const root = realpathSync(workspaceRoot)
    const tmp = realpathSync(tmpdir())
    if (!root.startsWith(tmp + sep) || !lstatSync(resolve(workspaceRoot)).isDirectory() || root === realpathSync(process.cwd())
      || !['read-only', 'workspace-write'].includes(mode) || argv[0] !== '/bin/sh' || argv[1] !== '-c' || argv.length !== 3 || !argv[2]?.trim()
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000 || signal?.aborted
      || (stdin && Buffer.byteLength(stdin) > 1024 * 1024)) return stopped('denied')
    validateTree(root)
    const confinement = await policy.confineSandboxCommand(argv, { workspaceRoot: root, mode, signal })
    if (confinement.blockedReason || signal?.aborted) return stopped('denied')
    if (confinement.enforcement !== 'full') return stopped('skipped')
    const exec = restrictedCommand(confinement.argv, root, input)
    if (!exec) return stopped('denied')
    return await new Promise<IsolatedResult>((done) => {
      const env: Record<string, string> = { PATH: '/usr/bin:/bin', HOME: exec.home, TMPDIR: exec.home, LANG: 'C', LC_ALL: 'C' }
      if (issueNumber !== undefined) env.ISSUE_NUMBER = String(issueNumber)
      const child = spawn(exec.file, exec.args, { cwd: root, env, detached: true, stdio: 'pipe' })
      let stdout = '', stderr = '', bytes = 0, failed = false
      const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ } }
      const cancel = () => { failed = true; kill() }
      const timer = setTimeout(cancel, timeoutMs)
      signal?.addEventListener('abort', cancel, { once: true })
      child.on('error', cancel)
      child.once('exit', kill)
      child.stdin.on('error', cancel)
      child.stdin.end(stdin ?? '')
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (s: string) => {
        if ((bytes += Buffer.byteLength(s)) > 256 * 1024) return cancel()
        if (stream === child.stdout) stdout += s
        else stderr += s
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (failed || code === null) return done(stopped('error'))
        try {
          const reason = policy.classifySandboxFailure(code, stderr, confinement)
          if (reason === 'runner_failed' || /sandbox-exec:|^bwrap:/im.test(stderr)) return done(stopped('error'))
          if (reason === 'sandbox_denied' || /operation not permitted|permission denied|read-only file system/i.test(stderr)) return done(stopped('denied'))
          if (code !== 0 && code !== 1) return done(stopped('error'))
          done({ status: 'completed', exitCode: code, stdout, stderr, isolation: exec.isolation })
        } catch { done(stopped('error')) }
      })
    })
  } catch { return stopped('error') }
}
