import { expect } from 'chai'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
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
  ReplayHost,
  encodeMonitorFrame,
  loadTypeRegistryFromBytes,
} from '@daemonarium/replay'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const CLI = join(STACK_ROOT, 'daemonarium/debug/trace-printer/src/cli.ts')
const TSX = join(STACK_ROOT, 'node_modules/.bin/tsx')
const REGISTRY = join(
  STACK_ROOT,
  'daemonarium/debug/module-debugger/fixtures/waosrec.rpc_description.bin'
)
const ECHO_CANDIDATES = [
  join(STACK_ROOT, 'daemonarium/debug/module-debugger/extern/rpc-cpp/build-web/examples/modules/dbg_echo.wasm'),
  join(STACK_ROOT, 'daemonarium/rpc/rpc-cpp/build-web/examples/modules/dbg_echo.wasm'),
]

function echoWasmPath(): string {
  const found = ECHO_CANDIDATES.find((path) => existsSync(path))
  if (!found) throw new Error(`dbg_echo.wasm not built (tried ${ECHO_CANDIDATES.join(', ')})`)
  return found
}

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
  const initial = 10
  const maximum = 2048
  const memory = new WebAssembly.Memory({ initial, maximum })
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

function echoRequest(registry: TypeRegistry, payload: Uint8Array): Uint8Array {
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, registry)
  registerMessageCodecs(codecs, registry)
  ensureRpcCodecs(codecs, registry)
  const socket = new LocalSocket(0, { inputBufferSize: 65536, outputBufferSize: 65536 })
  const channel = new FlatSocketMessageChannel(socket, codecs)
  channel.registerMessageType(RPC_REQUEST_TYPE)
  const method = registry.getMethods().find((item) => item.memberName === 'echo' || item.memberName.endsWith('.echo'))
  if (!method) {
    throw new Error(`echo missing; have ${registry.getMethods().map((item) => item.memberName).join(', ')}`)
  }
  const writer = channel.beginSend(RPC_REQUEST_TYPE, {
    request_id: 1n,
    function_id: BigInt(method.methodId),
  })
  const params = method.methodType.members ?? []
  params.forEach((param, index) => {
    const value = index === 0 ? payload : undefined
    serializeValueByType(writer as never, registry, param.type, value as never)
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

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string; signal: NodeJS.Signals | null } {
  const result = spawnSync(TSX, [CLI, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  }
}

function cliFailure(label: string, result: ReturnType<typeof runCli>): string {
  const tail = result.stdout.slice(-1500)
  return `${label} status=${result.status} signal=${result.signal}\n${result.stderr.slice(0, 2000)}\n--- stdout tail ---\n${tail}`
}

describe('trace-printer --trace on dbg_echo', function () {
  this.timeout(180_000)

  it('replays with the same OUT bytes and prints the block trace', async () => {
    const code = new Uint8Array(await readFile(echoWasmPath()))
    const booted = await instantiate(code)
    const snapshot = new Uint8Array(booted.memory.buffer).slice()
    const moduleRegistry = deserializeTypeRegistry(readRpcDescription(booted.instance, booted.memory))
    moduleRegistry.assignMethodIds()
    const payload = new TextEncoder().encode('hello-fixture')
    const request = echoRequest(moduleRegistry, payload)

    const flushed: Uint8Array[] = []
    const host = await ReplayHost.create(code, snapshot, 0, 0, (_socket, bytes) => {
      flushed.push(bytes)
    })
    host.writeInput(0, request)
    host.callSocketData(0)
    expect(flushed.length, 'module did not flush a reply').to.be.greaterThan(0)
    const reply = flushed[0]!

    const dir = kernelApi.direction
    const events = concat([
      encodeMonitorFrame('process_copy_event', {
        _type: 'process_copy_event',
        process: 7,
        socket: 0,
        direction: dir.IN,
        amount: request.length,
      }, request),
      encodeMonitorFrame('process_data_event', {
        _type: 'process_data_event',
        process: 7,
        socket: 0,
        direction: dir.IN,
      }),
      encodeMonitorFrame('process_copy_event', {
        _type: 'process_copy_event',
        process: 7,
        socket: 0,
        direction: dir.OUT,
        amount: reply.length,
      }, reply),
    ])

    const sessionRegistry = loadTypeRegistryFromBytes(new Uint8Array(await readFile(REGISTRY)))
    const root = await mkdtemp(join(tmpdir(), 'trace-echo-'))
    try {
      await writeFile(join(root, 'meta.bin'), typedBytes(sessionRegistry, 'session_meta', {
        name: 'dbg-echo-trace',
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

      const plain = runCli([root])
      expect(plain.status, cliFailure('plain', plain)).to.equal(0)
      const traced = runCli([root, '--trace'])
      expect(traced.status, cliFailure('traced', traced)).to.equal(0)
      expect(traced.stdout).to.include('result: clean')
      const plainMatches = plain.stdout.match(/expect matches: (\d+)/)?.[1]
      const tracedMatches = traced.stdout.match(/expect matches: (\d+)/)?.[1]
      expect(tracedMatches).to.equal(plainMatches)
      expect(Number(tracedMatches)).to.be.greaterThan(0)

      const timeline = traced.stdout.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
      const lines = timeline.split('\n').filter((line) => line.length > 0)
      expect(lines[0]).to.match(/^\[0\] /)
      const dataAt = lines.findIndex((line) => line.includes('process_data_event'))
      const expectAt = lines.findIndex((line, index) => index > dataAt && line.includes('] expect '))
      expect(dataAt).to.be.at.least(0)
      expect(expectAt).to.be.greaterThan(dataAt)
      const between = lines.slice(dataAt + 1, expectAt)
      expect(between.some((line) => line.includes('trace: fn='))).to.equal(true)
      expect(lines.slice(0, dataAt).some((line) => line.includes('trace: fn='))).to.equal(false)
      expect(traced.stdout).to.match(/printed: \d+ block entries, omitted startup: \d+/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
