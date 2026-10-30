import { expect } from 'chai'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTraceLocMap } from '@daemonarium/replay'
import { instrumentTrace, wasmDeterminismBin } from '../../src/instrument.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const TOOL = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/usr/local/bin')
const CLANG = join(TOOL, 'clang')
const WASM_LD = join(TOOL, 'wasm-ld')
const CALC = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/calc.c')

describe('dwarf source lines', function () {
  it('records a calc.c line from a clang -g module', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const source = await readFile(CALC, 'utf8')
    const sourceLines = new Set(
      source.split('\n').flatMap((text, index) => text.trim() ? [index + 1] : [])
    )
    const dir = await mkdtemp(join(tmpdir(), 'calc-dwarf-'))
    try {
      const object = join(dir, 'calc.o')
      const wasm = join(dir, 'calc.wasm')
      const compiled = spawnSync(CLANG, [
        '--target=wasm32',
        '-g',
        '-O0',
        '-c',
        '-ffreestanding',
        '-fno-builtin',
        '-nostdlib',
        '-o',
        object,
        CALC,
      ])
      expect(compiled.status, compiled.stderr?.toString()).to.equal(0)
      const linked = spawnSync(WASM_LD, [
        '--no-entry',
        '--export=calc',
        '--allow-undefined',
        '-o',
        wasm,
        object,
      ])
      expect(linked.status, linked.stderr?.toString()).to.equal(0)
      const traced = instrumentTrace(new Uint8Array(await readFile(wasm)))
      const map = readTraceLocMap(traced)
      expect(map).to.be.ok
      const hit = map!.entries.find((entry) =>
        entry.file.endsWith('calc.c') && sourceLines.has(entry.line)
      )
      expect(hit, JSON.stringify(map!.entries.map((entry) => ({
        fn: entry.functionName,
        file: entry.file,
        line: entry.line,
      })))).to.be.ok
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
