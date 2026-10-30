import { expect } from 'chai'
import { access, constants as fsConstants, readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeMonitorFrame } from '@daemonarium/replay'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const MODULE_DEBUGGER = join(STACK_ROOT, 'daemonarium/debug/module-debugger')
const RECORDER = join(STACK_ROOT, 'daemonarium/debug/recorder-cpp')
const CLI = join(STACK_ROOT, 'daemonarium/debug/trace-printer/src/cli.ts')
const TSX = join(STACK_ROOT, 'node_modules/.bin/tsx')

const PREREQS = [
  join(MODULE_DEBUGGER, 'extern/rpc-cpp/build-web/examples/modules/dbg_echo.wasm'),
  join(MODULE_DEBUGGER, 'extern/rpc-cpp/build-web/examples/modules/dbg_fail.wasm'),
  join(RECORDER, 'build/waosrec'),
  join(RECORDER, 'build-web/recorder.wasm'),
  join(RECORDER, 'extern/kernel-shield-cpp/build-web/kernel-shield.wasm'),
  join(RECORDER, 'extern/debug-store-cpp/build-web/debug-store.wasm'),
]

async function missingPrereqs(): Promise<string[]> {
  const missing: string[] = []
  for (const path of PREREQS) {
    try {
      await access(path, fsConstants.R_OK)
    } catch {
      missing.push(path)
    }
  }
  return missing
}

function runCli(recordingPath: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI, recordingPath], { encoding: 'utf8' })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

describe('trace-printer cli', function () {
  this.timeout(300_000)

  before(async function () {
    const missing = await missingPrereqs()
    if (missing.length > 0) {
      console.log('skipping trace-printer e2e, missing:\n' + missing.join('\n'))
      this.skip()
    }
  })

  async function harness() {
    return import('../../../module-debugger/ts-test/src/fixtureHarness.js')
  }

  it('prints a clean timeline for dbg_echo', async () => {
    const { recordSampleFixture, packSession, withTempRoot, SAMPLE_MODULE_SPECS } = await harness()
    const spec = SAMPLE_MODULE_SPECS.find((s) => s.id === 'dbg_echo')
    if (!spec) throw new Error('dbg_echo spec missing')
    await withTempRoot(async (root) => {
      const recorded = await recordSampleFixture(root, spec)
      const packed = join(root, 'echo.waosrec')
      await packSession(recorded.sessionDir, packed)
      const result = runCli(packed)
      expect(result.status, result.stderr).to.equal(0)
      expect(result.stdout).to.include('expect matches:')
      expect(result.stdout).to.include('result: clean')
      expect(result.stdout).to.not.include('FAILED')
    })
  })

  it('exits 2 when an expect payload was corrupted', async () => {
    const {
      recordSampleFixture,
      packSession,
      withTempRoot,
      copySessionDir,
      corruptFirstExpectInSession,
      SAMPLE_MODULE_SPECS,
    } = await harness()
    const spec = SAMPLE_MODULE_SPECS.find((s) => s.id === 'dbg_echo')
    if (!spec) throw new Error('dbg_echo spec missing')
    await withTempRoot(async (root) => {
      const recorded = await recordSampleFixture(root, spec)
      const badDir = join(root, 'bad-session')
      await copySessionDir(recorded.sessionDir, badDir)
      await corruptFirstExpectInSession(badDir)
      const packed = join(root, 'bad.waosrec')
      await packSession(badDir, packed)
      const result = runCli(packed)
      expect(result.status, result.stderr + result.stdout).to.equal(2)
      expect(result.stdout).to.include('Copy OUT mismatch')
      expect(result.stdout).to.include('result: replay error')
    })
  })

  it('exits 2 when dbg_fail traps during replay', async () => {
    const { recordFailFixture, packSession, withTempRoot } = await harness()
    await withTempRoot(async (root) => {
      const recorded = await recordFailFixture(root)
      const packed = join(root, 'fail.waosrec')
      await packSession(recorded.sessionDir, packed)
      const result = runCli(packed)
      // The recorder does not store process_error_event (the kernel swallows
      // the trap in handleData). ReplayHost does not swallow it, so the CLI
      // reports a ReplayError.
      expect(result.status, result.stderr + result.stdout).to.equal(2)
      expect(result.stdout).to.include('result: replay error')
      expect(result.stdout).to.match(/unreachable|trap|RuntimeError/i)
      expect(result.stdout).to.include('expect matches:')
    })
  })

  it('exits 3 when the recording ends on process_error_event', async () => {
    const { recordSampleFixture, packSession, withTempRoot, SAMPLE_MODULE_SPECS } = await harness()
    const spec = SAMPLE_MODULE_SPECS.find((s) => s.id === 'dbg_echo')
    if (!spec) throw new Error('dbg_echo spec missing')
    await withTempRoot(async (root) => {
      const recorded = await recordSampleFixture(root, spec)
      const ioPath = join(recorded.sessionDir, 'io.bin')
      const io = new Uint8Array(await readFile(ioPath))
      const errorFrame = encodeMonitorFrame('process_error_event', {
        _type: 'process_error_event',
        process: 5,
        error: 'synthetic boom',
      })
      const merged = new Uint8Array(io.length + errorFrame.length)
      merged.set(io, 0)
      merged.set(errorFrame, io.length)
      await writeFile(ioPath, merged)
      const packed = join(root, 'stopped.waosrec')
      await packSession(recorded.sessionDir, packed)
      const result = runCli(packed)
      expect(result.status, result.stderr + result.stdout).to.equal(3)
      expect(result.stdout).to.include('process_error_event')
      expect(result.stdout).to.include('result: stopped')
      expect(result.stdout).to.include('synthetic boom')
    })
  })
})
