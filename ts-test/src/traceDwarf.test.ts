import { expect } from 'chai'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  containerActivationKey,
  containerPostRead,
  expandWalk,
  frameBaseFromLogs,
  readPlanBytes,
  readTraceLocMap,
  readTraceLocalMap,
  storePlanExtra,
  type ExpandField,
} from '@daemonarium/replay'
import type { TraceLocalEvent, TraceLogEntry, TraceMemoryEvent, TraceStoreEvent } from '@daemonarium/replay'
import { attachTraceValues } from '../../src/cli.js'
import { applyExpands, memoryPlanFor, readDwarf, type TraceExpandRequest } from '../../src/dwarfReader.js'
import { instrumentTrace, wasmDeterminismBin } from '../../src/instrument.js'
import { formatReport } from '../../src/report.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const TOOL = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/usr/local/bin')
const CLANG = join(TOOL, 'clang')
const WASM_LD = join(TOOL, 'wasm-ld')
const CALC = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/calc.c')
const STRUCT = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/struct.c')
const CONTAINERS = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/containers.cpp')
const ASSOC = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/assoc.cpp')
const EXPAND = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/expand.c')
const NAMES = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/names.cpp')
const SHARED = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures/shared.cpp')
const SYSROOT = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/emscripten/cache/sysroot')
const LIBCXX = join(SYSROOT, 'lib/wasm32-emscripten/libc++-debug-noexcept.a')
const LIBCXXABI = join(SYSROOT, 'lib/wasm32-emscripten/libc++abi-debug-noexcept.a')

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
  changed = false,
  expands: TraceExpandRequest[] = []
): { result: number, text: string } {
  const dwarf = readDwarf(original)
  const locMap = readTraceLocMap(traced)
  expect(dwarf, 'module has no DWARF').to.be.ok
  expect(locMap, 'module has no loc map').to.be.ok
  const plan = memoryPlanFor(dwarf!, locMap!.entries)
  if (expands.length > 0) applyExpands(dwarf!, plan, locMap!.entries, expands)
  const slots = readTraceLocalMap(traced)
  const traceLog: TraceLogEntry[] = []
  const localLog: TraceLocalEvent[] = []
  const memoryLog: TraceMemoryEvent[] = []
  const storeLog: TraceStoreEvent[] = []
  let seq = 0
  const mask = (1n << 64n) - 1n
  let instance: WebAssembly.Instance | undefined
  const openContainers = new Map<string, { locId: number; seq: number; base: number }>()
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
        const key = containerActivationKey(0, site, base)
        const previous = openContainers.get(key)
        openContainers.set(key, { locId, seq: traceSeq, base })
        if (previous) {
          for (const read of containerPostRead(memory, site, base)) {
            memoryLog.push({
              seq: previous.seq,
              frameIndex: 0,
              locId: previous.locId,
              offset: read.offset,
              bytes: read.bytes,
              follow: read.follow,
              image: read.image,
              truncated: read.truncated,
              elements: read.elements,
              followed: read.followed,
              cycles: read.cycles,
              expandDepth: read.expandDepth,
              post: true,
            })
          }
        }
        for (const read of readPlanBytes(memory, base, site.vars)) {
          memoryLog.push({
            seq: traceSeq,
            frameIndex: 0,
            locId,
            offset: read.offset,
            bytes: read.bytes,
            follow: read.follow,
            image: read.image,
            truncated: read.truncated,
            elements: read.elements,
            followed: read.followed,
            cycles: read.cycles,
            expandDepth: read.expandDepth,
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
        const site = plan.get(locId)
        const memory = instance?.exports.memory
        let follow: Uint8Array | undefined
        let image: Uint8Array | undefined
        let truncated: boolean | undefined
        let elements: TraceStoreEvent['elements']
        if (site && memory instanceof WebAssembly.Memory) {
          const base = frameBaseFromLogs(site, storeSeq, 0, localLog, [])
          if (base !== undefined) {
            const extra = storePlanExtra(memory, base, site.vars, addr, packed, size)
            follow = extra.follow
            image = extra.image
            truncated = extra.truncated
            elements = extra.elements
          }
        }
        storeLog.push({ seq: storeSeq, frameIndex: 0, locId, addr, size, bits: packed, follow, image, truncated, elements })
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

  it('prints a short string, a long string, and a vector on the writing line', async function () {
    this.timeout(60_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileContainers()
    const traced = instrumentTrace(original, true, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), true)
    expect(run.result, run.text).to.equal(2 + 14 + 3 + 2 + 1)
    const timeline = run.text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    const lines = timeline.split('\n')
    const row = (snippet: string) => lines.find((line) => line.includes(snippet))
    // The string call sites are covered by inlined libc++ locations, so their
    // values sit on the play trace that follows the write. The vector call keeps
    // this file's line, and the value is on that line.
    expect(timeline, run.text).to.match(/s = "hi"\s*$/m)
    expect(timeline, run.text).to.match(/longText = "hello-world-!!"\s*$/m)
    expect(row('fill(v);'), run.text).to.match(/fill\(v\);\s+v = \[1, 2, 4\]\s*$/)
    expect(timeline, run.text).to.match(/nested = \[\[1, 2\], \[3\]\]/)
    expect(timeline, run.text).to.match(/texts = \["hello-world-!!"\]/)
  })

  it('prints a map, a set, and an unordered_map', async function () {
    this.timeout(90_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileAssoc()
    const traced = instrumentTrace(original, true, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), true)
    expect(run.result, run.text).to.equal(2 + 3 + 2 + 1)
    const timeline = run.text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline, run.text).to.match(/m = \{1: 2, 3: 4\}/)
    expect(timeline, run.text).to.match(/s = \[1, 2, 4\]/)
    expect(timeline, run.text).to.match(/u = \{[^}\n]*1: 2/)
    expect(timeline, run.text).to.match(/u = \{[^}\n]*3: 4/)
    expect(timeline, run.text).to.match(/mv = \{1: \[2, 4\]\}/)
  })

  it('prints a derived field, a string vector, a tuple, an optional, and a pointer', async function () {
    this.timeout(120_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileContainersFrom(NAMES)
    const traced = instrumentTrace(original, true, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), true)
    expect(run.result, run.text).to.equal(3 + 9 + 2 + 1 + 7 + 8 + 11 + 9 + 1)
    const timeline = run.text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline, run.text).to.match(/child\.base = 3|base: 3/)
    expect(timeline, run.text).to.match(/child\.extra = 9|extra: 9/)
    expect(timeline, run.text).to.match(/s = "hi"/)
    expect(timeline, run.text).to.match(/words = \[[^\]]*hi/)
    expect(timeline, run.text).to.match(/tup = \{ 7, 8 \}/)
    expect(timeline, run.text).to.match(/opt = 11\b/)
    expect(timeline, run.text).to.match(/ptr = 9\b/)
  })

  it('keeps aligned_alloc on its own lines when a header row covers the address', async function () {
    this.timeout(120_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const traced = instrumentTrace(await compileContainersFrom(NAMES), true)
    const map = readTraceLocMap(traced)
    const rows = (map?.entries ?? []).filter((entry) => entry.functionName === 'aligned_alloc')
    const lines = new Set(rows.filter((entry) => entry.file.endsWith('names.cpp')).map((entry) => entry.line))
    expect([...lines].sort((left, right) => left - right)).to.include.members([21, 22, 23])
    const header = rows.filter((entry) => entry.file.includes('/string') || entry.file.includes('find_end.h'))
    expect(header.map((entry) => `${entry.file}:${entry.line}`)).to.deep.equal([])
  })

  it('follows one variable on one line and stops on a repeated pointer', async function () {
    this.timeout(60_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const source = await readFile(EXPAND, 'utf8')
    const line = source.split('\n').findIndex((text) => text.includes('return head.value')) + 1
    const original = await compileExports(EXPAND, ['play'])
    const traced = instrumentTrace(original, true, true)
    const plain = namedTimeline(original, traced, (exports) => (exports.play as () => number)())
    expect(plain.result, plain.text).to.equal(3)
    const plainRow = timelineBlock(plain.text, 'return head.value')
    expect(plainRow, plain.text).to.match(/head = \{ value: 1, next: \{ value: 2, next: 0x[0-9a-f]+ cycle \} \}/)
    const deep = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), false, [
      { file: 'expand.c', line, name: 'head', depth: 4 },
    ])
    const deepRow = timelineBlock(deep.text, 'return head.value')
    expect(deepRow, deep.text).to.match(/head = \{ value: 1, next: \{ value: 2, next: 0x[0-9a-f]+ cycle \} \}/)
    const shallow = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), false, [
      { file: 'expand.c', line, name: 'head', depth: 1 },
    ])
    const shallowRow = timelineBlock(shallow.text, 'return head.value')
    expect(shallowRow, shallow.text).to.match(/head = \{ value: 1, next: \{ value: 2, next: 0x[0-9a-f]+ \} \}/)
    expect(shallowRow, shallow.text).to.not.match(/head = \{ value: 1, next: \{ value: 2, next: 0x[0-9a-f]+ cycle \}/)
  })

  it('prints a shared_ptr pointee and stops when a raw pointer cycles back', async function () {
    this.timeout(120_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = await compileContainersFrom(SHARED)
    const traced = instrumentTrace(original, true, true, true, true)
    const run = namedTimeline(original, traced, (exports) => (exports.play as () => number)(), true)
    expect(run.result, run.text).to.equal(2)
    const timeline = run.text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline, run.text).to.match(/sp = \{ value: 1, next: 0x[0-9a-f]+ cycle \}/)
    expect(timeline, run.text).to.match(/link: \{ value: 1, next: 0x[0-9a-f]+ cycle \}/)
  })
})

function timelineRow(text: string, snippet: string): string | undefined {
  const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
  return timeline.split('\n').find((line) => line.includes(snippet))
}

function timelineBlock(text: string, snippet: string): string {
  const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
  const lines = timeline.split('\n')
  const index = lines.findIndex((line) => line.includes(snippet))
  if (index < 0) return ''
  const block = [lines[index]!]
  for (let cursor = index + 1; cursor < lines.length; cursor++) {
    const line = lines[cursor]!
    if (!line.includes(' = ')) break
    block.push(line)
  }
  return block.join('\n')
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value, true)
}

describe('expandWalk', () => {
  it('records a repeated address as a cycle and honors depth', () => {
    const memory = new Uint8Array(32)
    writeU32(memory, 8, 1)
    writeU32(memory, 12, 16)
    writeU32(memory, 16, 2)
    writeU32(memory, 20, 8)
    const schema: ExpandField = {
      offset: 0,
      size: 8,
      kind: 'struct',
      fields: [
        { offset: 0, size: 4, kind: 'scalar' },
        {
          offset: 4,
          size: 4,
          kind: 'pointer',
          fields: [{
            offset: 0,
            size: 8,
            kind: 'struct',
            fields: [
              { offset: 0, size: 4, kind: 'scalar' },
              {
                offset: 4,
                size: 4,
                kind: 'pointer',
                fields: [{ offset: 0, size: 8, kind: 'struct' }],
              },
            ],
          }],
        },
      ],
    }
    const deep = expandWalk(memory, 8, memory.subarray(8, 16), schema, 4)
    expect(deep.followed.map((item) => item.addr)).to.deep.equal([16])
    expect(deep.cycles).to.deep.equal([8])
    const shallow = expandWalk(memory, 8, memory.subarray(8, 16), schema, 1)
    expect(shallow.followed.map((item) => item.addr)).to.deep.equal([16])
    expect(shallow.cycles).to.deep.equal([])
  })

  it('reads an int through a frame slot pointer and an addend', () => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const data = new DataView(memory.buffer)
    const base = 100
    const ptr = 200
    data.setUint32(base + 92, ptr, true)
    data.setInt32(ptr + 0xa0, 100, true)
    data.setInt32(ptr + 0xa4, 50, true)
    data.setInt32(base + 8, 7, true)
    const reads = readPlanBytes(memory, base, [
      { offset: 92, byteSize: 4, indirect: 0xa0 },
      { offset: 92, byteSize: 4, indirect: 0xa4 },
    ])
    const direct = readPlanBytes(memory, base, [{ offset: 8, byteSize: 4 }])
    const value = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true)
    expect(reads.map((read) => ({ offset: read.offset, indirect: read.indirect, value: value(read.bytes) }))).to.deep.equal([
      { offset: 92, indirect: 0xa0, value: 100 },
      { offset: 92, indirect: 0xa4, value: 50 },
    ])
    expect(value(direct[0]!.bytes)).to.equal(7)
    expect(direct[0]!.indirect).to.equal(undefined)
  })
})

async function compileAssoc(): Promise<Uint8Array> {
  return compileContainersFrom(ASSOC)
}

async function compileContainers(): Promise<Uint8Array> {
  return compileContainersFrom(CONTAINERS)
}

async function compileContainersFrom(source: string): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'cxx-containers-'))
  try {
    const object = join(dir, 'unit.o')
    const wasm = join(dir, 'unit.wasm')
    const compiled = spawnSync(CLANG, [
      '--target=wasm32', '-g', '-O0', '-std=c++20', '-fno-exceptions', '-fno-rtti',
      '-nostdlib', '-nostdinc++',
      '-isystem', join(SYSROOT, 'include/c++/v1'),
      '-isystem', join(SYSROOT, 'include'),
      '-c', '-o', object, source,
    ])
    expect(compiled.status, compiled.stderr?.toString()).to.equal(0)
    const linked = spawnSync(WASM_LD, [
      '--no-entry', '--allow-undefined', '--export=play', '--export=memory',
      '-o', wasm, object, LIBCXX, LIBCXXABI,
    ])
    expect(linked.status, linked.stderr?.toString()).to.equal(0)
    return new Uint8Array(await readFile(wasm))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
