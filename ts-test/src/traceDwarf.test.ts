import { expect } from 'chai'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { frameBaseFromLogs, readPlanBytes, readTraceLocMap, readTraceLocalMap } from '@daemonarium/replay'
import type { TraceLocalEvent, TraceLogEntry, TraceMemoryEvent, TraceStoreEvent } from '@daemonarium/replay'
import { attachTraceValues } from '../../src/cli.js'
import { memoryPlanFor, readDwarf } from '../../src/dwarfReader.js'
import { instrumentTrace, wasmDeterminismBin } from '../../src/instrument.js'
import { formatReport } from '../../src/report.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const TOOL = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/usr/local/bin')
const CLANG = join(TOOL, 'clang')
const WASM_LD = join(TOOL, 'wasm-ld')
const CALC = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/calc.c')
const STRUCT = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/struct.c')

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

function runCalcLocals(wasm: Uint8Array, n: number): { result: number, locals: { index: number, bits: bigint }[] } {
  const locals: { index: number, bits: bigint }[] = []
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    waos: {
      waos_use_mana() {},
      waos_trace() {},
      waos_trace_local(_locId: number, index: number, bits: bigint) {
        locals.push({ index, bits })
      },
    },
  })
  const calc = instance.exports.calc as (arg: number) => number
  return { result: calc(n), locals }
}

function namedTimeline(
  original: Uint8Array,
  traced: Uint8Array,
  call: (exports: WebAssembly.Exports) => number,
  changed = false
): { result: number, text: string } {
  const dwarf = readDwarf(original)
  const locMap = readTraceLocMap(traced)
  expect(dwarf, 'module has no DWARF').to.be.ok
  expect(locMap, 'module has no loc map').to.be.ok
  const plan = memoryPlanFor(dwarf!, locMap!.entries)
  const slots = readTraceLocalMap(traced)
  const traceLog: TraceLogEntry[] = []
  const localLog: TraceLocalEvent[] = []
  const memoryLog: TraceMemoryEvent[] = []
  const storeLog: TraceStoreEvent[] = []
  let seq = 0
  const mask = (1n << 64n) - 1n
  let instance: WebAssembly.Instance | undefined
  const tracedModule = new WebAssembly.Instance(new WebAssembly.Module(traced), {
    waos: {
      waos_use_mana() {},
      waos_trace(locId: number) {
        const traceSeq = seq
        traceLog.push({ seq: traceSeq, locId, manaUsed: 0, frameIndex: 0 })
        seq += 1
        const site = plan.get(locId)
        const memory = instance?.exports.memory
        if (!site || !(memory instanceof WebAssembly.Memory)) return
        const base = frameBaseFromLogs(site, traceSeq, 0, localLog, [])
        if (base === undefined) return
        for (const read of readPlanBytes(memory, base, site.vars)) {
          memoryLog.push({
            seq: traceSeq,
            frameIndex: 0,
            locId,
            offset: read.offset,
            bytes: read.bytes,
            follow: read.follow,
          })
        }
      },
      waos_trace_local(locId: number, localIndex: number, bits: bigint) {
        localLog.push({ seq, frameIndex: 0, locId, localIndex, bits: bits & mask })
        seq += 1
      },
      waos_trace_global() {},
      waos_trace_store(locId: number, addr: number, bits: bigint, size: number) {
        const storeSeq = seq
        seq += 1
        const packed = bits & mask
        let follow: Uint8Array | undefined
        const site = plan.get(locId)
        const memory = instance?.exports.memory
        if (site && memory instanceof WebAssembly.Memory && size >= 4) {
          const base = frameBaseFromLogs(site, storeSeq, 0, localLog, [])
          if (base !== undefined) {
            const view = new Uint8Array(memory.buffer)
            for (const variable of site.vars) {
              if (!variable.followBytes) continue
              const start = base + variable.offset
              if (addr < start || addr >= start + variable.byteSize) continue
              const pointee = Number(packed & 0xffffffffn)
              if (pointee > 0 && pointee + variable.followBytes <= view.length) {
                follow = view.slice(pointee, pointee + variable.followBytes)
              }
            }
          }
        }
        storeLog.push({ seq: storeSeq, frameIndex: 0, locId, addr, size, bits: packed, follow })
      },
    },
  })
  instance = tracedModule
  const result = call(tracedModule.exports)
  const entries = traceLog.map((item) => {
    const loc = locMap!.entries.find((entry) => entry.locId === item.locId)
    return {
      frameIndex: 0,
      locId: item.locId,
      functionName: loc?.functionName ?? '',
      blockName: loc?.blockName ?? '',
      instructionOffset: loc?.instructionOffset ?? 0,
      file: loc?.file ?? '',
      line: loc?.line ?? 0,
      column: loc?.column ?? 0,
      manaUsed: 0,
    }
  })
  attachTraceValues(entries, traceLog, localLog, slots?.locals ?? [], [], [], memoryLog, storeLog, dwarf, plan)
  const text = formatReport({
    dump: {
      formatVersion: 1,
      session: { name: 'calc', processId: 1, status: 'OPEN', error: '', labels: {} },
      anchor: { snapshotUid: 1, manaUsed: 0, manaLimit: 100, memorySize: 0 },
      code: traced,
      memory: new Uint8Array(0),
      events: new Uint8Array(0),
      bindings: { processId: 1, bindings: [] },
      registries: new Map(),
    },
    frames: [{
      typeName: 'process_data_event',
      header: { socket: 1 },
      payload: new Uint8Array(0),
      offset: 0,
      class: 'stimulus',
    }],
    state: { index: 1, expectMatches: 0, stopped: true },
    trace: entries,
    dwarf,
    traceChanged: changed,
  })
  return { result, text }
}

async function compileExports(source: string, exports: string[]): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'dwarf-named-'))
  try {
    const object = join(dir, 'unit.o')
    const wasm = join(dir, 'unit.wasm')
    const compiled = spawnSync(CLANG, [
      '--target=wasm32', '-g', '-O0', '-c', '-ffreestanding', '-fno-builtin', '-nostdlib',
      '-o', object, source,
    ])
    expect(compiled.status, compiled.stderr?.toString()).to.equal(0)
    const linked = spawnSync(WASM_LD, [
      '--no-entry', '--allow-undefined',
      ...exports.map((name) => `--export=${name}`),
      '-o', wasm, object,
    ])
    expect(linked.status, linked.stderr?.toString()).to.equal(0)
    return new Uint8Array(await readFile(wasm))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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
    const withLocals = instrumentTrace(original, false, true)
    const slots = readTraceLocalMap(withLocals)
    const param = slots?.locals.find((slot) => slot.functionName === 'calc' && slot.localIndex === 0)
    expect(param?.wasmType, JSON.stringify(slots?.locals)).to.equal(0)
    const localRun = runCalcLocals(withLocals, 4)
    expect(localRun.result).to.equal(2)
    expect(localRun.locals.some((event) => event.index === 0 && event.bits === 4n)).to.equal(true)
    console.log([
      'calc.c trace density',
      `  wasm bytes: original ${original.length}, blocks ${blocks.length}, lines ${lines.length}`,
      `  loc entries: blocks ${blockMap!.entries.length}, lines ${lineMap!.entries.length}`,
      `  calc(4) trace calls: blocks ${blockRun.traces}, lines ${lineRun.traces}`,
    ].join('\n'))
  })

  it('prints n, acc, and i from the calc frame', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileCalc()
    const traced = instrumentTrace(original, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.calc as (n: number) => number)(4))
    expect(run.result, run.text).to.equal(2)
    expect(run.text, run.text).to.include('n = 4')
    expect(run.text, run.text).to.match(/acc = 0/)
    expect(run.text, run.text).to.match(/acc = 2/)
    for (const value of [0, 1, 2, 3]) {
      expect(run.text, run.text).to.match(new RegExp(`i = ${value}\\b`))
    }
  })

  it('prints a dereferenced Point from read()', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileExports(STRUCT, ['read', 'demo'])
    const traced = instrumentTrace(original, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.demo as () => number)())
    expect(run.result, run.text).to.equal(5)
    expect(run.text, run.text).to.include('x: 5')
    expect(run.text, run.text).to.include('y: 7')
  })

  it('attributes struct writes to the storing line', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileExports(STRUCT, ['read', 'demo'])
    const traced = instrumentTrace(original, true, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.demo as () => number)(), true)
    expect(run.result, run.text).to.equal(5)
    const timeline = run.text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    const lines = timeline.split('\n')
    const row = (snippet: string) => lines.find((line) => line.includes(snippet))
    expect(row('p.x = 5;'), run.text).to.match(/p\.x = 5;\s+p\.x = 5\s*$/)
    expect(row('p.y = 7;'), run.text).to.match(/p\.y = 7;\s+p\.y = 7\s*$/)
    expect(row('return read(&p);'), run.text).to.not.match(/p[.=]/)
    expect(row('int read(struct Point* p)'), run.text).to.match(/p = \{ x: 5, y: 7 \}/)
    expect(row('return p->x;'), run.text).to.not.match(/\{ x:/)
  })
})
