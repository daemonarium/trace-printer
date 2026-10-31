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

async function compileCalc(): Promise<Uint8Array> {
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
    return new Uint8Array(await readFile(wasm))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function sourceLinesOf(entries: { file: string, line: number }[]): Set<number> {
  return new Set(
    entries.filter((entry) => entry.file.endsWith('calc.c') && entry.line > 0).map((entry) => entry.line)
  )
}

function runCalc(wasm: Uint8Array, n: number): { result: number, traces: number } {
  let traces = 0
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    waos: {
      waos_use_mana() {},
      waos_trace() { traces += 1 },
    },
  })
  const calc = instance.exports.calc as (arg: number) => number
  return { result: calc(n), traces }
}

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
    const traced = instrumentTrace(await compileCalc())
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
  })

  it('records every is_stmt line when --trace-lines is on', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileCalc()
    const blocks = instrumentTrace(original)
    const lines = instrumentTrace(original, true)
    const blockMap = readTraceLocMap(blocks)
    const lineMap = readTraceLocMap(lines)
    expect(blockMap).to.be.ok
    expect(lineMap).to.be.ok
    const blockLines = sourceLinesOf(blockMap!.entries)
    const denseLines = sourceLinesOf(lineMap!.entries)
    expect(blockLines.has(5), `block lines ${[...blockLines].join(',')}`).to.equal(false)
    expect(blockLines.has(8), `block lines ${[...blockLines].join(',')}`).to.equal(false)
    for (const line of [1, 2, 3, 4, 5, 8]) {
      expect(denseLines.has(line), `line-dense lines ${[...denseLines].join(',')}`).to.equal(true)
    }
    const blockRun = runCalc(blocks, 4)
    const lineRun = runCalc(lines, 4)
    expect(lineRun.result).to.equal(blockRun.result)
    expect(lineRun.result).to.equal(2)
    console.log([
      'calc.c trace density',
      `  wasm bytes: original ${original.length}, blocks ${blocks.length}, lines ${lines.length}`,
      `  loc entries: blocks ${blockMap!.entries.length}, lines ${lineMap!.entries.length}`,
      `  calc(4) trace calls: blocks ${blockRun.traces}, lines ${lineRun.traces}`,
    ].join('\n'))
  })
})
