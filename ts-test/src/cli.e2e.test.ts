import { expect } from 'chai'
import { access, constants as fsConstants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodecRegistry, Writer, serializeTypedJson } from '@daemonarium/rpc'
import { encodeMonitorFrame, loadRecordingBundle, loadTypeRegistryFromBytes } from '@daemonarium/replay'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const MODULE_DEBUGGER = join(STACK_ROOT, 'daemonarium/debug/module-debugger')
const RECORDER = join(STACK_ROOT, 'daemonarium/debug/recorder-cpp')
const CLI = join(STACK_ROOT, 'daemonarium/debug/trace-printer/src/cli.ts')
const TSX = join(STACK_ROOT, 'node_modules/.bin/tsx')

const WAOSREC_CANDIDATES = [
  join(RECORDER, 'build/waosrec'),
  join(RECORDER, 'build-matrix-standalone-native/waosrec'),
  join(MODULE_DEBUGGER, 'extern/recorder-cpp/build/waosrec'),
]

const PREREQS = [
  join(MODULE_DEBUGGER, 'extern/rpc-cpp/build-web/examples/modules/dbg_echo.wasm'),
  join(MODULE_DEBUGGER, 'extern/rpc-cpp/build-web/examples/modules/dbg_fail.wasm'),
  join(RECORDER, 'build-web/recorder.wasm'),
  join(RECORDER, 'extern/kernel-shield-cpp/build-web/kernel-shield.wasm'),
  join(RECORDER, 'extern/debug-store-cpp/build-web/debug-store.wasm'),
]

async function resolveWaosrecBin(): Promise<string> {
  for (const path of WAOSREC_CANDIDATES) {
    try {
      await access(path, fsConstants.X_OK)
      return path
    } catch {
      // try the next build
    }
  }
  throw new Error(`waosrec not found (tried ${WAOSREC_CANDIDATES.join(', ')})`)
}

async function missingPrereqs(): Promise<string[]> {
  const missing: string[] = []
  for (const path of PREREQS) {
    try {
      await access(path, fsConstants.R_OK)
    } catch {
      missing.push(path)
    }
  }
  try {
    await resolveWaosrecBin()
  } catch {
    missing.push(WAOSREC_CANDIDATES[0]!)
  }
  return missing
}

function runCli(recordingPath: string, extra: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI, recordingPath, ...extra], { encoding: 'utf8' })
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
      expect(result.stdout).to.not.match(/^recording /m)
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

const FIXTURE_REGISTRY = join(MODULE_DEBUGGER, 'fixtures/waosrec.rpc_description.bin')
const RECORDINGS_DIR = join(MODULE_DEBUGGER, 'fixtures/recordings')

// Empty module whose sockets table lives in zeroed memory. Replay of an empty tape stays clean.
const TINY_WASM = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x1f, 0x02,
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
  0x12, 0x77, 0x61, 0x6f, 0x73, 0x5f, 0x73, 0x6f, 0x63, 0x6b, 0x65, 0x74, 0x73, 0x5f, 0x74, 0x61, 0x62, 0x6c, 0x65, 0x00, 0x00,
  0x0a, 0x07, 0x01, 0x05, 0x00, 0x41, 0x80, 0x08, 0x0b,
])

type Registry = ReturnType<typeof loadTypeRegistryFromBytes>

function encode(registry: Registry, value: { _type: string }): Uint8Array {
  const writer = new Writer(new CodecRegistry())
  serializeTypedJson(writer, registry, value)
  writer.writeRest()
  return new Uint8Array(writer.toArrayBuffer())
}

async function writeTinySession(registry: Registry, dir: string, name: string, processId: number): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'meta.bin'), encode(registry, {
    _type: 'session_meta',
    name,
    process_id: processId,
    status: 'open',
    error: '',
    labels: {},
  }))
  await writeFile(join(dir, 'snap.1.meta.bin'), encode(registry, {
    _type: 'snapshot_meta',
    snapshot_uid: 1,
    mana_used: 0,
    mana_limit: 10,
    memory_size: 1,
  }))
  await writeFile(join(dir, 'snap.1.bin'), Uint8Array.of(1))
  await writeFile(join(dir, 'code.wasm'), TINY_WASM)
}

describe('trace-printer packages', function () {
  this.timeout(60_000)

  async function packedPair(names: [string, string], pids: [number, number]): Promise<{
    root: string
    v1: string
    pkg: string
  }> {
    const waosrec = await resolveWaosrecBin()
    const registry = loadTypeRegistryFromBytes(await readFile(FIXTURE_REGISTRY))
    const root = await mkdtemp(join(tmpdir(), 'trace-pkg-'))
    const left = join(root, 'left')
    const right = join(root, 'right')
    await writeTinySession(registry, left, names[0], pids[0])
    await writeTinySession(registry, right, names[1], pids[1])
    const v1 = join(root, 'one.waosrec')
    const pkg = join(root, 'both.waosrec')
    const packed = spawnSync(waosrec, ['pack', left, '-o', v1], { encoding: 'utf8' })
    if (packed.status !== 0) throw new Error(packed.stderr)
    const bundled = spawnSync(waosrec, ['pack-package', left, right, '-o', pkg], { encoding: 'utf8' })
    if (bundled.status !== 0) throw new Error(bundled.stderr)
    return { root, v1, pkg }
  }

  it('prints one version 1 recording without a recording line', async function () {
    let paths: { root: string; v1: string }
    try {
      paths = await packedPair(['dbg_echo', 'dbg_fail'], [6, 7])
    } catch (error) {
      console.log(String(error))
      this.skip()
    }
    try {
      const result = runCli(paths.v1)
      expect(result.status, result.stderr).to.equal(0)
      expect(result.stdout).to.include('expect matches:')
      expect(result.stdout).to.include('result: clean')
      expect(result.stdout).to.include('session: dbg_echo')
      expect(result.stdout).to.not.match(/^recording /m)
      const fromDir = runCli(join(paths.root, 'left'))
      expect(fromDir.status, fromDir.stderr).to.equal(0)
      expect(fromDir.stdout).to.include('session: dbg_echo')
      expect(fromDir.stdout).to.not.match(/^recording /m)
    } finally {
      await rm(paths.root, { recursive: true, force: true })
    }
  })

  it('prints both recordings and --process keeps one', async function () {
    let paths: { root: string; pkg: string }
    try {
      paths = await packedPair(['dbg_echo', 'dbg_fail'], [6, 7])
    } catch (error) {
      console.log(String(error))
      this.skip()
    }
    try {
      const both = runCli(paths.pkg)
      expect(both.status, both.stderr).to.equal(0)
      expect(both.stdout).to.include('recording 1/2: dbg_echo process 6')
      expect(both.stdout).to.include('recording 2/2: dbg_fail process 7')
      expect(both.stdout).to.include('session: dbg_echo')
      expect(both.stdout).to.include('session: dbg_fail')

      const one = runCli(paths.pkg, ['--process', '6'])
      expect(one.status, one.stderr).to.equal(0)
      expect(one.stdout).to.include('session: dbg_echo')
      expect(one.stdout).to.not.include('dbg_fail')
      expect(one.stdout).to.not.match(/^recording /m)

      const missing = runCli(paths.pkg, ['--process', '99'])
      expect(missing.status).to.equal(1)
      expect(missing.stderr).to.include('no recording with process 99')
    } finally {
      await rm(paths.root, { recursive: true, force: true })
    }
  })

  it('rejects --process when two recordings share a process id and prints both without it', async function () {
    let paths: { root: string; pkg: string }
    try {
      paths = await packedPair(['alpha', 'beta'], [4, 4])
    } catch (error) {
      console.log(String(error))
      this.skip()
    }
    try {
      const both = runCli(paths.pkg)
      expect(both.status, both.stderr).to.equal(0)
      expect(both.stdout).to.include('recording 1/2: alpha process 4')
      expect(both.stdout).to.include('recording 2/2: beta process 4')

      const clash = runCli(paths.pkg, ['--process', '4'])
      expect(clash.status).to.equal(1)
      expect(clash.stderr).to.include('matches 2 recordings')
    } finally {
      await rm(paths.root, { recursive: true, force: true })
    }
  })

  it('packs the dbg_echo and dbg_fail fixtures when they are present', async function () {
    const echo = join(RECORDINGS_DIR, 'dbg_echo.waosrec')
    const fail = join(RECORDINGS_DIR, 'dbg_fail.waosrec')
    let waosrec: string
    try {
      await access(echo, fsConstants.R_OK)
      await access(fail, fsConstants.R_OK)
      waosrec = await resolveWaosrecBin()
    } catch (error) {
      console.log(String(error))
      this.skip()
    }
    const root = await mkdtemp(join(tmpdir(), 'trace-real-'))
    try {
      const pkg = join(root, 'samples.waosrec')
      const bundled = spawnSync(waosrec, ['pack-package', echo, fail, '-o', pkg], { encoding: 'utf8' })
      expect(bundled.status, bundled.stderr).to.equal(0)
      const registry = loadTypeRegistryFromBytes(await readFile(FIXTURE_REGISTRY))
      const bundle = loadRecordingBundle(new Uint8Array(await readFile(pkg)), registry)
      expect(bundle.recordings).to.have.length(2)
      const echoPid = bundle.recordings[0]!.session.processId
      const failName = bundle.recordings[1]!.session.name
      const both = runCli(pkg)
      expect(both.stdout).to.include(`recording 1/2:`)
      expect(both.stdout).to.include(`recording 2/2:`)
      expect(both.stdout).to.include(failName)
      const one = runCli(pkg, ['--process', String(echoPid)])
      expect(one.status, one.stderr).to.equal(0)
      expect(one.stdout).to.not.include(failName)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
