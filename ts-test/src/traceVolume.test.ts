import { expect } from 'chai'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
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
  readTraceLocMap,
  readTraceLocalMap,
  readTraceGlobalMap,
  type DecodedFrame,
  type TraceLocEntry,
  type TraceLogEntry,
} from '@daemonarium/replay'
import { instrumentTrace } from '../../src/instrument.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const CLI = join(STACK_ROOT, 'daemonarium/debug/trace-printer/src/cli.ts')
const TSX = join(STACK_ROOT, 'node_modules/.bin/tsx')
const REGISTRY = join(
  STACK_ROOT,
  'daemonarium/debug/module-debugger/fixtures/waosrec.rpc_description.bin'
)
const MODULES = join(STACK_ROOT, 'daemonarium/rpc/rpc-cpp/build-web/examples/modules')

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

function methodRequest(registry: TypeRegistry, memberName: string, args: unknown[]): Uint8Array {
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
    request_id: 1n,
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

interface RecordedCall {
  request: Uint8Array
  reply?: Uint8Array
}

function monitorEvents(calls: RecordedCall[]): Uint8Array {
  const dir = kernelApi.direction
  const parts: Uint8Array[] = []
  for (const call of calls) {
    parts.push(encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
      amount: call.request.length,
    }, call.request))
    parts.push(encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: 7,
      socket: 0,
      direction: dir.IN,
    }))
    if (call.reply) {
      parts.push(encodeMonitorFrame('process_copy_event', {
        _type: 'process_copy_event',
        process: 7,
        socket: 0,
        direction: dir.OUT,
        amount: call.reply.length,
      }, call.reply))
    }
  }
  return concat(parts)
}

async function captureCall(code: Uint8Array, snapshot: Uint8Array, request: Uint8Array, traps: boolean): Promise<Uint8Array | undefined> {
  const flushed: Uint8Array[] = []
  const host = await ReplayHost.create(code, snapshot, 0, 0, (_socket, bytes) => {
    flushed.push(bytes)
  })
  host.writeInput(0, request)
  if (traps) {
    expect(() => host.callSocketData(0)).to.throw()
    return undefined
  }
  host.callSocketData(0)
  expect(flushed.length, 'module did not flush a reply').to.be.greaterThan(0)
  return flushed[0]
}

async function writeSession(name: string, code: Uint8Array, snapshot: Uint8Array, events: Uint8Array): Promise<string> {
  const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
  const root = await mkdtemp(join(tmpdir(), 'trace-volume-'))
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

function uniqueFunctions(entries: TraceLogEntry[], byId: Map<number, TraceLocEntry>): number {
  const names = new Set<string>()
  for (const entry of entries) {
    names.add(byId.get(entry.locId)?.functionName || '?')
  }
  return names.size
}

function volumeTable(
  label: string,
  frames: DecodedFrame[],
  log: TraceLogEntry[],
  byId: Map<number, TraceLocEntry>,
  stdoutBytes: number
): string {
  const lines = [`${label}`]
  const startup = log.filter((entry) => entry.frameIndex < 0)
  lines.push(`  startup: ${startup.length}  fns=${uniqueFunctions(startup, byId)}`)
  let copy = 0
  frames.forEach((frame, index) => {
    const entries = log.filter((entry) => entry.frameIndex === index)
    const kind = frame.typeName === 'process_data_event' ? 'data' : 'copy'
    if (kind === 'copy') copy += entries.length
    lines.push(`  frame ${index} ${frame.typeName} ${kind}: ${entries.length}  fns=${uniqueFunctions(entries, byId)}`)
  })
  lines.push(`  copy total: ${copy}`)
  lines.push(`  log total: ${log.length}`)
  lines.push(`  cli stdout bytes: ${stdoutBytes}`)
  return lines.join('\n')
}

async function measure(label: string, wasmName: string, calls: { member: string; args: unknown[]; traps?: boolean }[]): Promise<void> {
  const wasmPath = join(MODULES, wasmName)
  expect(existsSync(wasmPath), wasmPath).to.equal(true)
  const code = new Uint8Array(await readFile(wasmPath))
  const booted = await instantiate(code)
  const snapshot = new Uint8Array(booted.memory.buffer).slice()
  const moduleRegistry = deserializeTypeRegistry(readRpcDescription(booted.instance, booted.memory))
  moduleRegistry.assignMethodIds()

  const recorded: RecordedCall[] = []
  for (const call of calls) {
    const request = methodRequest(moduleRegistry, call.member, call.args)
    const reply = await captureCall(code, snapshot, request, call.traps === true)
    recorded.push({ request, reply })
  }

    const root = await writeSession(label, code, snapshot, monitorEvents(recorded))
    try {
      const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
      const dump = await loadSessionDir(root, sessionRegistry)
      const originalCode = dump.code
      dump.code = instrumentTrace(originalCode)
    const locMap = readTraceLocMap(dump.code)
    const byId = new Map((locMap?.entries ?? []).map((entry) => [entry.locId, entry]))
    const runtime = await ReplayRuntime.create(dump, { trace: { module: 'waos', name: 'waos_trace' } })
    let trapped = false
    try {
      runtime.run()
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error
      trapped = true
    }
    const cli = runCli([root, '--trace'])
    const table = volumeTable(label, runtime.frames, runtime.host.traceLog, byId, cli.stdout.length)
    console.log(`\n${table}\n  cli status: ${cli.status} trapped: ${trapped}`)
    expect(runtime.host.traceLog.length, table).to.be.greaterThan(0)
    expect(runtime.host.traceLog.some((entry) => entry.frameIndex < 0), table).to.equal(true)
    const dataFrames = runtime.frames
      .map((frame, index) => ({ frame, index }))
      .filter((item) => item.frame.typeName === 'process_data_event')
    expect(dataFrames.length, table).to.be.greaterThan(0)
    for (const item of dataFrames) {
      const count = runtime.host.traceLog.filter((entry) => entry.frameIndex === item.index).length
      expect(count, `${label} data frame ${item.index}\n${table}`).to.be.greaterThan(0)
    }
    if (calls.some((call) => call.traps)) {
      expect(trapped, table).to.equal(true)
      expect(cli.status, cli.stderr.slice(0, 500)).to.equal(2)
    } else {
      expect(trapped, table).to.equal(false)
      expect(cli.status, cli.stderr.slice(0, 500)).to.equal(0)
    }
    const denseMap = readTraceLocMap(instrumentTrace(originalCode, true))
    expect(denseMap?.entries.length, `${label} --trace-lines added calls without DWARF`).to.equal(locMap?.entries.length)
    const lineCli = runCli([root, '--trace', '--trace-lines'])
    expect(lineCli.status, lineCli.stderr.slice(0, 500)).to.equal(cli.status)
    const printed = (text: string) => text.match(/printed: (\d+)/)?.[1]
    expect(printed(lineCli.stdout), `${label} --trace-lines print`).to.equal(printed(cli.stdout))
    const localWasm = instrumentTrace(originalCode, false, true)
    expect(readTraceLocMap(localWasm)?.entries.length, `${label} locals loc map`).to.equal(locMap?.entries.length)
    expect(readTraceLocalMap(localWasm), `${label} locals section`).to.be.ok
    const localRuntime = await ReplayRuntime.create(
      { ...dump, code: localWasm },
      {
        trace: { module: 'waos', name: 'waos_trace' },
        traceLocal: { module: 'waos', name: 'waos_trace_local' },
      }
    )
    let localTrapped = false
    try {
      localRuntime.run()
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error
      localTrapped = true
    }
    expect(localTrapped, `${label} --trace-locals trap`).to.equal(trapped)
    expect(localRuntime.host.traceLog.length, `${label} --trace-locals trace count`).to.equal(runtime.host.traceLog.length)
    expect(localRuntime.host.localLog.length, `${label} --trace-locals local count`).to.be.greaterThan(runtime.host.traceLog.length)
    const localCli = runCli([root, '--trace', '--trace-locals'])
    expect(localCli.status, localCli.stderr.slice(0, 500)).to.equal(cli.status)
    console.log([
      `  locals wasm bytes: ${localWasm.length} (blocks ${dump.code.length}, original ${originalCode.length})`,
      `  localLog: ${localRuntime.host.localLog.length} traceLog: ${localRuntime.host.traceLog.length}`,
    ].join('\n'))
    const globalWasm = instrumentTrace(originalCode, false, false, true)
    expect(readTraceLocMap(globalWasm)?.entries.length, `${label} globals loc map`).to.equal(locMap?.entries.length)
    expect(readTraceGlobalMap(globalWasm), `${label} globals section`).to.be.ok
    const globalRuntime = await ReplayRuntime.create(
      { ...dump, code: globalWasm },
      {
        trace: { module: 'waos', name: 'waos_trace' },
        traceGlobal: { module: 'waos', name: 'waos_trace_global' },
      }
    )
    let globalTrapped = false
    try {
      globalRuntime.run()
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error
      globalTrapped = true
    }
    expect(globalTrapped, `${label} --trace-globals trap`).to.equal(trapped)
    expect(globalRuntime.host.traceLog.length, `${label} --trace-globals trace count`).to.equal(runtime.host.traceLog.length)
    expect(globalRuntime.host.globalLog.length, `${label} --trace-globals global count`).to.be.greaterThan(0)
    const globalCli = runCli([root, '--trace', '--trace-globals'])
    expect(globalCli.status, globalCli.stderr.slice(0, 500)).to.equal(cli.status)
    console.log([
      `  globals wasm bytes: ${globalWasm.length} (blocks ${dump.code.length}, original ${originalCode.length})`,
      `  globalLog: ${globalRuntime.host.globalLog.length} traceLog: ${globalRuntime.host.traceLog.length}`,
    ].join('\n'))
    const storeWasm = instrumentTrace(originalCode, false, false, false, true)
    expect(readTraceLocMap(storeWasm)?.entries.length, `${label} stores loc map`).to.equal(locMap?.entries.length)
    const storeRuntime = await ReplayRuntime.create(
      { ...dump, code: storeWasm },
      {
        trace: { module: 'waos', name: 'waos_trace' },
        traceStore: { module: 'waos', name: 'waos_trace_store' },
      }
    )
    let storeTrapped = false
    try {
      storeRuntime.run()
    } catch (error) {
      if (!(error instanceof ReplayError)) throw error
      storeTrapped = true
    }
    expect(storeTrapped, `${label} --trace-stores trap`).to.equal(trapped)
    expect(storeRuntime.host.traceLog.length, `${label} --trace-stores trace count`).to.equal(runtime.host.traceLog.length)
    expect(storeRuntime.host.storeLog.length, `${label} --trace-stores store count`).to.be.greaterThan(0)
    const storeCli = runCli([root, '--trace', '--trace-changed'])
    expect(storeCli.status, storeCli.stderr.slice(0, 500)).to.equal(cli.status)
    console.log([
      `  stores wasm bytes: ${storeWasm.length} (blocks ${dump.code.length}, original ${originalCode.length})`,
      `  storeLog: ${storeRuntime.host.storeLog.length} traceLog: ${storeRuntime.host.traceLog.length}`,
    ].join('\n'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('trace volume', function () {
  this.timeout(180_000)

  it('counts dbg_echo block entries by frame', async () => {
    await measure('echo', 'dbg_echo.wasm', [{
      member: 'echo',
      args: [new TextEncoder().encode('hello-fixture')],
    }])
  })

  it('counts dbg_fail block entries by frame', async () => {
    await measure('fail', 'dbg_fail.wasm', [
      { member: 'ok', args: [] },
      { member: 'boom', args: [], traps: true },
    ])
  })
})
