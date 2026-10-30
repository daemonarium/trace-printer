import { expect } from 'chai'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTraceLocMap } from '@daemonarium/replay'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const BINARY = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/build/wasmDeterminism')
const SAMPLE = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/wat-programs/sample_if.wasm')

describe('readTraceLocMap', function () {
  it('reads the custom section written by wasmDeterminism --trace', function () {
    if (!existsSync(BINARY)) {
      this.skip()
      return
    }
    const result = spawnSync(BINARY, [SAMPLE, '-', '--trace'], { maxBuffer: 8 * 1024 * 1024 })
    expect(result.status, result.stderr?.toString()).to.equal(0)
    const map = readTraceLocMap(new Uint8Array(result.stdout))
    expect(map).to.be.ok
    expect(map!.entries.length).to.be.greaterThan(0)
    expect(map!.entries[0]!.locId).to.equal(0)
    expect(map!.entries[0]!.functionName.length).to.be.greaterThan(0)
    const ids = map!.entries.map((entry) => entry.locId)
    expect(new Set(ids).size).to.equal(ids.length)
  })
})
