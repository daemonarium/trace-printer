import { expect } from 'chai'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kernelApi } from '@daemonarium/kernel'
import {
  CodecRegistry,
  FlatSocketMessageChannel,
  LocalSocket,
  RPC_REQUEST_TYPE,
  TypeRegistry,
  Writer,
  deserializeTypeRegistry,
  ensureRpcCodecs,
  registerDynamicCodecs,
  registerMessageCodecs,
  serializeTypedJson,
  serializeValueByType,
} from '@daemonarium/rpc'
import {
  ReplayError,
  ReplayHost,
  ReplayRuntime,
  encodeMonitorFrame,
  loadSessionDir,
  loadTypeRegistryFromBytes,
  type ReplayOptions,
  type StateRead,
} from '@daemonarium/replay'
import { readDwarf } from '../../src/dwarfReader.js'
import { instrumentTrace, wasmDeterminismBin } from '../../src/instrument.js'
import { formatTraceValue, messageTraceRows, traceLinkOptions } from '../../src/traceView.js'
import type { TraceVariable } from '../../src/traceView.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const CLI = join(STACK_ROOT, 'daemonarium/debug/trace-printer/src/cli.ts')
const TSX = join(STACK_ROOT, 'node_modules/.bin/tsx')
const REGISTRY = join(
  STACK_ROOT,
  'daemonarium/debug/module-debugger/fixtures/waosrec.rpc_description.bin'
)
const MODULES = join(STACK_ROOT, 'daemonarium/rpc/rpc-cpp/build-web/examples/modules')
const CALC_WASM = join(MODULES, 'dbg_calc.wasm')
const SENDER_WASM = join(MODULES, 'dbg_calc_sender.wasm')

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

async function instantiate(code: Uint8Array): Promise<{
  instance: WebAssembly.Instance
  memory: WebAssembly.Memory
}> {
  const wasmModule = await WebAssembly.compile(code)
  const memory = new WebAssembly.Memory({ initial: 10, maximum: 2048 })
  const instance = await WebAssembly.instantiate(wasmModule, {
    env: {
      memory,
      emscripten_notify_memory_growth: () => {},
    },
    waos: {
      waos_socket_flush: () => {},
      waos_socket_input_drain: () => {},
      waos_use_mana: () => {},
    },
  })
  const init = instance.exports._initialize as (() => void) | undefined
  if (init) init()
  const start = instance.exports.start as (() => void) | undefined
  if (start) start()
  return { instance, memory }
}

function readRpcDescription(instance: WebAssembly.Instance, memory: WebAssembly.Memory): Uint8Array {
  const malloc = instance.exports.malloc as (size: number) => number
  const describe = instance.exports.rpc_description as (socket: number, outPtr: number) => number
  const slot = malloc(4)
  const size = describe(0, slot)
  if (size <= 0) throw new Error('rpc_description returned no bytes')
  const ptr = new DataView(memory.buffer).getUint32(slot, true)
  return new Uint8Array(memory.buffer.slice(ptr, ptr + size))
}

function methodRequest(
  registry: TypeRegistry,
  memberName: string,
  args: unknown[],
  requestId = 1n
): Uint8Array {
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, registry)
  registerMessageCodecs(codecs, registry)
  ensureRpcCodecs(codecs, registry)
  const socket = new LocalSocket(0, { inputBufferSize: 65536, outputBufferSize: 65536 })
  const channel = new FlatSocketMessageChannel(socket, codecs)
  channel.registerMessageType(RPC_REQUEST_TYPE)
  const method = registry.getMethods().find((item) => item.memberName === memberName || item.memberName.endsWith(`.${memberName}`))
  if (!method) {
    throw new Error(`${memberName} missing; have ${registry.getMethods().map((item) => item.memberName).join(', ')}`)
  }
  const writer = channel.beginSend(RPC_REQUEST_TYPE, {
    request_id: requestId,
    function_id: BigInt(method.methodId),
  })
  const params = method.methodType.members ?? []
  params.forEach((param, index) => {
    serializeValueByType(writer as never, registry, param.type, args[index] as never)
  })
  writer.writeRest()
  channel.commitSend()
  const readable = socket.outputBuffer.readableBytes()
  const bytes = new Uint8Array(readable)
  socket.outputBuffer.read(bytes, readable)
  return bytes
}

function typedBytes(registry: TypeRegistry, typeName: string, value: Record<string, unknown>): Uint8Array {
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, registry)
  const writer = new Writer(codecs)
  serializeTypedJson(writer, registry, { _type: typeName, ...value })
  writer.writeRest()
  return new Uint8Array(writer.toArrayBuffer())
}

const TRACE_IMPORTS = {
  trace: { module: 'waos', name: 'waos_trace' },
  local: { module: 'waos', name: 'waos_trace_local' },
  global: { module: 'waos', name: 'waos_trace_global' },
  store: { module: 'waos', name: 'waos_trace_store' },
} as const

async function bootTraced(code: Uint8Array): Promise<{
  snapshot: Uint8Array
  registry: TypeRegistry
  registryBytes: Uint8Array
}> {
  const wasmModule = await WebAssembly.compile(code)
  const memory = new WebAssembly.Memory({ initial: 10, maximum: 2048 })
  const instance = await WebAssembly.instantiate(wasmModule, {
    env: {
      memory,
      emscripten_notify_memory_growth: () => {},
    },
    waos: {
      waos_socket_flush: () => {},
      waos_socket_input_drain: () => {},
      waos_use_mana: () => {},
      waos_trace: () => {},
      waos_trace_local: () => {},
      waos_trace_global: () => {},
      waos_trace_store: () => {},
    },
  })
  const init = instance.exports._initialize as (() => void) | undefined
  if (init) init()
  const start = instance.exports.start as (() => void) | undefined
  if (start) start()
  const registryBytes = readRpcDescription(instance, memory)
  const registry = deserializeTypeRegistry(registryBytes)
  registry.assignMethodIds()
  return {
    snapshot: new Uint8Array(memory.buffer).slice(),
    registry,
    registryBytes,
  }
}

async function tapeWithExpects(
  code: Uint8Array,
  snapshot: Uint8Array,
  requests: Uint8Array[],
  traced = false
): Promise<Uint8Array> {
  const flushed: Uint8Array[] = []
  const onFlush = (_socket: number, bytes: Uint8Array) => {
    flushed.push(bytes)
  }
  const host = traced
    ? await ReplayHost.create(
      code,
      snapshot,
      0,
      0,
      onFlush,
      TRACE_IMPORTS.trace,
      TRACE_IMPORTS.local,
      TRACE_IMPORTS.global,
      undefined,
      TRACE_IMPORTS.store,
      false
    )
    : await ReplayHost.create(code, snapshot, 0, 0, onFlush)
  const dir = kernelApi.direction
  const parts: Uint8Array[] = []
  for (const request of requests) {
    flushed.length = 0
    parts.push(encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
      amount: request.length,
    }, request))
    parts.push(encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
    }))
    try {
      host.writeInput(0, request)
      host.callSocketData(0)
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError || error instanceof ReplayError) break
      throw error
    }
    for (const bytes of flushed) {
      if (bytes.length === 0) continue
      parts.push(encodeMonitorFrame('process_copy_event', {
        _type: 'process_copy_event',
        process: 7,
        socket: 0,
        direction: dir.OUT,
        amount: bytes.length,
      }, bytes))
    }
  }
  return concat(parts)
}

function monitorInputEvents(requests: Uint8Array[]): Uint8Array {
  const dir = kernelApi.direction
  const parts: Uint8Array[] = []
  for (const request of requests) {
    parts.push(encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
      amount: request.length,
    }, request))
    parts.push(encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
    }))
  }
  return concat(parts)
}

async function writeSession(name: string, code: Uint8Array, snapshot: Uint8Array, events: Uint8Array): Promise<string> {
  const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
  const root = await mkdtemp(join(tmpdir(), 'dbg-calc-'))
  await writeFile(join(root, 'meta.bin'), typedBytes(sessionRegistry, 'session_meta', {
    name,
    process_id: 7n,
    status: 'OPEN',
    error: '',
    labels: {},
  }))
  await writeFile(join(root, 'snap.1.meta.bin'), typedBytes(sessionRegistry, 'snapshot_meta', {
    snapshot_uid: 1n,
    mana_used: 0n,
    mana_limit: 0n,
    memory_size: BigInt(snapshot.length),
  }))
  await writeFile(join(root, 'snap.1.bin'), snapshot)
  await writeFile(join(root, 'code.wasm'), code)
  await writeFile(join(root, 'io.bin'), events)
  return root
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function containsI32(bytes: Uint8Array, value: number): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = 0; offset + 4 <= bytes.length; offset += 1) {
    if (view.getInt32(offset, true) === value) return true
  }
  return false
}

const DEMO = [
  { member: 'enter', args: [100] },
  { member: 'minus', args: [] },
  { member: 'enter', args: [100] },
  { member: 'result', args: [] },
  { member: 'store', args: [] },
  { member: 'enter', args: [1] },
  { member: 'divide', args: [] },
  { member: 'recall', args: [] },
  { member: 'result', args: [] },
]

const SAFE = [
  { member: 'enter', args: [100] },
  { member: 'minus', args: [] },
  { member: 'enter', args: [50] },
  { member: 'result', args: [] },
  { member: 'store', args: [] },
  { member: 'enter', args: [100] },
  { member: 'divide', args: [] },
  { member: 'recall', args: [] },
  { member: 'result', args: [] },
]

describe('dbg_calc', function () {
  this.timeout(180000)

  before(function () {
    if (!existsSync(CALC_WASM)) {
      this.skip()
    }
  })

  async function loadCalc(): Promise<{
    code: Uint8Array
    snapshot: Uint8Array
    registry: TypeRegistry
  }> {
    const code = new Uint8Array(await readFile(CALC_WASM))
    const booted = await instantiate(code)
    const snapshot = new Uint8Array(booted.memory.buffer).slice()
    const registry = deserializeTypeRegistry(readRpcDescription(booted.instance, booted.memory))
    registry.assignMethodIds()
    return { code, snapshot, registry }
  }

  function requestsOf(
    registry: TypeRegistry,
    calls: { member: string; args: unknown[] }[]
  ): Uint8Array[] {
    return calls.map((call, index) => methodRequest(registry, call.member, call.args, BigInt(index + 1)))
  }

  async function runSequential(
    code: Uint8Array,
    snapshot: Uint8Array,
    requests: Uint8Array[]
  ): Promise<{ trapped: boolean; lastFlush?: Uint8Array }> {
    const flushed: Uint8Array[] = []
    const host = await ReplayHost.create(code, snapshot, 0, 0, (_socket, bytes) => {
      flushed.push(bytes)
    })
    try {
      for (const request of requests) {
        flushed.length = 0
        host.writeInput(0, request)
        host.callSocketData(0)
      }
      return { trapped: false, lastFlush: flushed[0] }
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError || error instanceof ReplayError) {
        return { trapped: true }
      }
      throw error
    }
  }

  it('traps when result divides by memory zero', async () => {
    const { code, snapshot, registry } = await loadCalc()
    const requests = requestsOf(registry, DEMO)
    const ran = await runSequential(code, snapshot, requests)
    expect(ran.trapped).to.equal(true)

    const root = await writeSession('calc-zero', code, snapshot, monitorInputEvents(requests))
    try {
      const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
      const dump = await loadSessionDir(root, sessionRegistry)
      const runtime = await ReplayRuntime.create(dump)
      expect(() => runtime.run()).to.throw(ReplayError)
      if (!existsSync(wasmDeterminismBin())) return
      const cli = runCli([root, '--trace', '--trace-changed', '--trace-file=dbg_calc.hpp'])
      expect(cli.status, cli.stderr.slice(0, 800)).to.equal(2)
      expect(cli.stdout).to.match(/mem|entered/)
      expect(cli.stdout).to.match(/\b0\b/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('divides 100 by recalled 50 and returns 2', async () => {
    const { code, snapshot, registry } = await loadCalc()
    const requests = requestsOf(registry, SAFE)
    const ran = await runSequential(code, snapshot, requests)
    expect(ran.trapped).to.equal(false)
    expect(ran.lastFlush, 'result flushed no reply').to.be.ok
    expect(containsI32(ran.lastFlush!, 2)).to.equal(true)

    const root = await writeSession('calc-fifty', code, snapshot, monitorInputEvents(requests))
    try {
      const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
      const dump = await loadSessionDir(root, sessionRegistry)
      const runtime = await ReplayRuntime.create(dump)
      runtime.run()
      if (!existsSync(wasmDeterminismBin())) return
      const cli = runCli([root, '--trace'])
      expect(cli.status, cli.stderr.slice(0, 800)).to.equal(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('divide and recall payloads carry no zero argument', async () => {
    const { registry } = await loadCalc()
    for (const name of ['divide', 'recall']) {
      const method = registry.getMethods().find((item) => item.memberName.endsWith(`.${name}`) || item.memberName === name)
      expect(method, name).to.be.ok
      expect(method!.methodType.members ?? [], name).to.have.length(0)
    }
  })

  it('sender wasm has play locals left, right, and num', async () => {
    if (!existsSync(SENDER_WASM)) {
      this.skip()
      return
    }
    const code = new Uint8Array(await readFile(SENDER_WASM))
    const dwarf = readDwarf(code)
    expect(dwarf, 'dbg_calc_sender.wasm has no DWARF').to.be.ok
    const plays = dwarf!.byName?.get('play') ?? []
    expect(plays.length, 'play missing').to.be.greaterThan(0)
    const names = new Set<string>()
    for (const sub of plays) {
      for (const variable of sub.vars) names.add(variable.name)
    }
    for (const type of dwarf!.types.values()) {
      if (type.kind !== 'struct') continue
      if (!type.name.includes('play')) continue
      for (const member of type.members) names.add(member.name)
    }
    expect(names.has('left'), [...names].join(',')).to.equal(true)
    expect(names.has('right'), [...names].join(',')).to.equal(true)
    expect(names.has('num'), [...names].join(',')).to.equal(true)
  })

  it('reads display and memory on a copy and leaves the tape unchanged', async () => {
    const { code, snapshot, registry } = await loadCalc()
    const booted = await instantiate(code)
    const registryBytes = readRpcDescription(booted.instance, booted.memory)
    const requests = requestsOf(registry, DEMO)
    const events = await tapeWithExpects(code, snapshot, requests)
    const root = await writeSession('calc-read', code, snapshot, events)
    try {
      await writeFile(join(root, 'registry.7.0.bin'), registryBytes)
      const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
      const dump = await loadSessionDir(root, sessionRegistry)
      const dataFrames = dumpFrames(await ReplayRuntime.create(dump))
      const enterAt = dataFrames[0]! + 1
      const divideAt = dataFrames[DEMO.findIndex((call) => call.member === 'divide')]! + 1

      const early = await ReplayRuntime.create(dump)
      const afterEnter = await early.readAnnotatedState(0, enterAt)
      expect(afterEnter.map((row) => row.name)).to.not.include('enter')
      expect(afterEnter.map((row) => row.name)).to.not.include('store')
      expect(readValue(afterEnter, 'display')).to.equal(100)
      expect(readValue(afterEnter, 'memory')).to.equal(0)

      const atDivide = await early.readAnnotatedState(0, divideAt)
      expect(readValue(atDivide, 'memory')).to.equal(0)

      const live = await ReplayRuntime.create(dump)
      await live.seek(divideAt)
      const index = live.state.index
      const memory = new Uint8Array(live.host.liveMemory().buffer.slice(0))
      const pending = live.pendingOutput()
      const matches = live.state.expectMatches
      await live.readAnnotatedState(0, enterAt)
      expect(live.state.index).to.equal(index)
      expect(live.state.expectMatches).to.equal(matches)
      expect(new Uint8Array(live.host.liveMemory().buffer.slice(0))).to.deep.equal(memory)
      expect(queueText(live.pendingOutput())).to.equal(queueText(pending))

      const clean = await runToEnd(dump)
      const afterProbe = await ReplayRuntime.create(dump)
      await afterProbe.readAnnotatedState(0, divideAt)
      let probedError = ''
      try {
        afterProbe.run()
      } catch (error) {
        probedError = error instanceof Error ? error.message : String(error)
      }
      expect(afterProbe.state.expectMatches).to.equal(clean.matches)
      expect(probedError).to.equal(clean.error)
      expect(probedError).to.match(/divide by zero|RuntimeError|integer divide/i)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('shows the line that wrote zero and the line that read it', async function () {
    this.timeout(300000)
    if (!existsSync(wasmDeterminismBin())) {
      this.skip()
      return
    }
    const original = new Uint8Array(await readFile(CALC_WASM))
    const code = instrumentTrace(original, true, true, false, true)
    const booted = await bootTraced(code)
    const requests = requestsOf(booted.registry, DEMO)
    const events = await tapeWithExpects(code, booted.snapshot, requests, true)
    const root = await writeSession('calc-trace', code, booted.snapshot, events)
    try {
      await writeFile(join(root, 'registry.7.0.bin'), booted.registryBytes)
      const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
      const dump = await loadSessionDir(root, sessionRegistry)
      const options = traceLinkOptions(dump)
      const header = await readFile(join(STACK_ROOT, 'daemonarium/rpc/rpc-cpp/src/examples/structures/dbg_calc.hpp'), 'utf8')
      const sources = new Map([['dbg_calc.hpp', header]])
      const runtime = await ReplayRuntime.create(dump, options)
      const dataFrames = dumpFrames(runtime)
      const resultAt = dataFrames[DEMO.findIndex((call) => call.member === 'result')]! + 1
      const recallAt = dataFrames[DEMO.findIndex((call) => call.member === 'recall')]! + 1

      const subtract = await messageTraceRows(runtime, resultAt, sources)
      expect(runtime.host.traceLog, 'live log').to.have.length(0)
      expect(runtime.state.lastError).to.equal(undefined)
      const index = runtime.state.index
      const reads = await runtime.readAnnotatedState(0, resultAt)
      expect(readValue(reads, 'display')).to.equal(0)
      expect(runtime.host.traceLog, 'live log after read').to.have.length(0)
      expect(runtime.state.index).to.equal(index)
      const wrote = calcLine(subtract, 96)
      const shown = describeRows(subtract)
      expect(wrote, shown).to.be.ok
      expect(wrote!.text, shown).to.include('acc = acc - entered')
      expect(rowValues(wrote!), shown).to.match(/\b0\b/)

      const recalled = await messageTraceRows(runtime, recallAt, sources)
      const read = calcLine(recalled, 74)
      const recallShown = describeRows(recalled)
      expect(read, recallShown).to.be.ok
      expect(read!.text, recallShown).to.include('entered = mem')
      expect(`${read!.text} ${rowValues(read!)}`, recallShown).to.match(/\b0\b/)
      expect(read!.variables.some((variable) => variable.access === 'read'), recallShown).to.equal(true)

      await runtime.seek(recallAt)
      const parked = runtime.state.index
      const pending = queueText(runtime.pendingOutput())
      const matches = runtime.state.expectMatches
      await messageTraceRows(runtime, resultAt, sources)
      expect(runtime.host.traceLog).to.have.length(0)
      expect(runtime.state.index).to.equal(parked)
      expect(runtime.state.expectMatches).to.equal(matches)
      expect(queueText(runtime.pendingOutput())).to.equal(pending)

      const clean = await runToEnd(dump, options)
      const after = await ReplayRuntime.create(dump, options)
      await messageTraceRows(after, recallAt, sources)
      let probedError = ''
      try {
        after.run()
      } catch (error) {
        probedError = error instanceof Error ? error.message : String(error)
      }
      expect(after.state.expectMatches).to.equal(clean.matches)
      expect(probedError).to.equal(clean.error)
      expect(probedError).to.match(/divide by zero|RuntimeError|integer divide/i)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function calcLine(rows: { file: string; line: number }[], line: number) {
  return rows.find((row) => row.line === line && row.file.endsWith('dbg_calc.hpp'))
}

function rowValues(row: { variables: TraceVariable[] }): string {
  return row.variables.map((variable) => `${variable.name} = ${formatTraceValue(variable.value)}`).join(', ')
}

function describeRows(rows: { file: string; line: number; text: string; variables: TraceVariable[] }[]): string {
  return rows
    .filter((row) => row.file.endsWith('dbg_calc.hpp'))
    .map((row) => `${row.line} ${row.text} ${rowValues(row)}`)
    .join('\n')
}

function dumpFrames(runtime: ReplayRuntime): number[] {
  const indexes: number[] = []
  runtime.frames.forEach((frame, index) => {
    if (frame.typeName === 'process_data_event') indexes.push(index)
  })
  return indexes
}

function readValue(reads: StateRead[], name: string): number {
  const found = reads.find((row) => row.name === name)
  expect(found, reads.map((row) => `${row.name}:${row.error ?? row.value}`).join(', ')).to.be.ok
  expect(found!.error, found!.error).to.equal(undefined)
  return Number(found!.value)
}

function queueText(queues: Map<number, Uint8Array[]>): string {
  return [...queues.entries()]
    .map(([socket, chunks]) => `${socket}:${chunks.map((chunk) => chunk.length).join(',')}`)
    .join('|')
}

async function runToEnd(
  dump: Awaited<ReturnType<typeof loadSessionDir>>,
  options: ReplayOptions = {}
): Promise<{ matches: number; error: string }> {
  const runtime = await ReplayRuntime.create(dump, options)
  let error = ''
  try {
    runtime.run()
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  return { matches: runtime.state.expectMatches, error }
}
