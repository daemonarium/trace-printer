import { kernelApi } from '@daemonarium/kernel'
import {
  CodecRegistry,
  ensureRpcCodecs,
  ensureRpcTypesInRegistry,
  FlatSocketMessageChannel,
  LocalSocket,
  SerializationFormat,
  registerDynamicCodecs,
  registerMessageCodecs,
  RPC_ERROR_TYPE,
  RPC_REQUEST_TYPE,
  RPC_RESPONSE_TYPE,
  deserializeValueByType,
  serializeTypeRegistry,
  serializeValueByType,
  TypeDescription,
  TypeKind,
  TypeRegistry,
  type TypeDescription as TypeDescriptionType,
} from '@daemonarium/rpc'
import {
  encodeMonitorFrame,
  parseMonitorFrames,
  registryKey,
  type DecodedFrame,
} from '@daemonarium/replay'
import type { ReportInput } from '../../src/report.js'

const SOCKET_OPTS = { inputBufferSize: 65536, outputBufferSize: 65536 }

function requireType(registry: TypeRegistry, name: string): TypeDescriptionType {
  const type = registry.getTypeByName(name)
  if (!type) throw new Error(`missing type ${name}`)
  return type
}

function registerApi(
  registry: TypeRegistry,
  apiName: string,
  methods: Array<{ name: string; type: TypeDescriptionType }>
): void {
  const api = TypeDescription.create({
    name: apiName,
    kind: TypeKind.Object,
    members: methods.map((method) => ({ name: method.name, type: method.type, annotations: [] })),
  })
  for (const method of methods) registry.registerType(method.type)
  registry.registerType(api)
  registry.assignMethodIds()
  ensureRpcTypesInRegistry(registry)
  registry.dataFormat = SerializationFormat.Flat
}

function helloRegistry(): TypeRegistry {
  const registry = new TypeRegistry()
  const string_ = requireType(registry, 'string')
  const u64 = requireType(registry, 'uint64')
  const hello = TypeDescription.create({
    name: 'DbgHello.hello',
    kind: TypeKind.Function,
    members: [],
    item: string_,
  })
  const fib = TypeDescription.create({
    name: 'DbgHello.fib',
    kind: TypeKind.Function,
    members: [{ name: 'n', type: u64, annotations: [] }],
    item: u64,
  })
  registerApi(registry, 'DbgHello', [
    { name: 'hello', type: hello },
    { name: 'fib', type: fib },
  ])
  return registry
}

function kvRegistry(): TypeRegistry {
  const registry = new TypeRegistry()
  const string_ = requireType(registry, 'string')
  const void_ = requireType(registry, 'void')
  registry.registerType(TypeDescription.create({
    name: 'runtime_error',
    kind: TypeKind.Exception,
    members: [{ name: 'what', type: string_, annotations: [] }],
  }))
  const put = TypeDescription.create({
    name: 'DbgKv.put',
    kind: TypeKind.Function,
    members: [
      { name: 'key', type: string_, annotations: [] },
      { name: 'value', type: string_, annotations: [] },
    ],
    item: void_,
  })
  const get = TypeDescription.create({
    name: 'DbgKv.get',
    kind: TypeKind.Function,
    members: [{ name: 'key', type: string_, annotations: [] }],
    item: string_,
  })
  registerApi(registry, 'DbgKv', [
    { name: 'put', type: put },
    { name: 'get', type: get },
  ])
  return registry
}

function codecsFor(registry: TypeRegistry): CodecRegistry {
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, registry)
  registerMessageCodecs(codecs, registry)
  ensureRpcCodecs(codecs, registry)
  return codecs
}

function framed(
  registry: TypeRegistry,
  typeName: string,
  header: Record<string, unknown>,
  write?: (writer: { writeException: (typeName: string, value: unknown) => void }) => void
): Uint8Array {
  const codecs = codecsFor(registry)
  const socket = new LocalSocket(0, SOCKET_OPTS)
  const channel = new FlatSocketMessageChannel(socket, codecs)
  for (const type of registry.getTypes()) {
    if (type.kind !== TypeKind.Exception) continue
    channel.registerExceptionType(
      type.name,
      (writer, value) => serializeValueByType(writer as never, registry, type, value),
      (reader) => {
        let result: unknown
        deserializeValueByType(reader as never, registry, type, (next) => {
          result = next
        })
        return result
      }
    )
  }
  channel.registerMessageType(typeName)
  const writer = channel.beginSend(typeName, header)
  write?.(writer as { writeException: (typeName: string, value: unknown) => void })
  writer.writeRest()
  channel.commitSend()
  const readable = socket.outputBuffer.readableBytes()
  const bytes = new Uint8Array(readable)
  socket.outputBuffer.read(bytes, readable)
  return bytes
}

function request(
  registry: TypeRegistry,
  name: string,
  requestId: bigint,
  args: unknown[]
): Uint8Array {
  const method = registry.getMethods().find((item) => item.memberName === name)
  if (!method) throw new Error(`missing method ${name}`)
  return framed(registry, RPC_REQUEST_TYPE, {
    request_id: requestId,
    function_id: BigInt(method.methodId),
  }, (writer) => {
    const params = method.methodType.members ?? []
    params.forEach((param, index) => {
      serializeValueByType(writer as never, registry, param.type, args[index])
    })
  })
}

function response(
  registry: TypeRegistry,
  requestId: bigint,
  typeName: string,
  value?: unknown
): Uint8Array {
  return framed(registry, RPC_RESPONSE_TYPE, { request_id: requestId }, (writer) => {
    if (value === undefined) return
    const type = requireType(registry, typeName)
    serializeValueByType(writer as never, registry, type, value)
  })
}

function rpcError(registry: TypeRegistry, requestId: bigint, message: string): Uint8Array {
  return framed(registry, RPC_ERROR_TYPE, { request_id: requestId }, (writer) => {
    writer.writeException('runtime_error', { _type: 'runtime_error', what: message })
  })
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

function copy(socket: number, direction: number, payload: Uint8Array): Uint8Array {
  return encodeMonitorFrame('process_copy_event', {
    _type: 'process_copy_event',
    process: 7,
    socket,
    direction,
    amount: payload.length,
  }, payload)
}

function data(socket: number, direction: number): Uint8Array {
  return encodeMonitorFrame('process_data_event', {
    _type: 'process_data_event',
    process: 7,
    socket,
    direction,
  })
}

/**
 * Host calls DbgHello on socket 0. The module then calls DbgKv on socket 2.
 * fib's request is split across two Copy frames. get's reply is an RPC error.
 */
export function sampleRpcReport(): ReportInput {
  const hello = helloRegistry()
  const kv = kvRegistry()
  const dir = kernelApi.direction
  const helloBytes = request(hello, 'hello', 1n, [])
  const fibBytes = request(hello, 'fib', 2n, [10n])
  const fibSplit = Math.floor(fibBytes.length / 2)
  const putBytes = request(kv, 'put', 3n, ['alpha', 'one'])
  const getBytes = request(kv, 'get', 4n, ['missing'])

  const wire = concat([
    copy(0, dir.IN, helloBytes),
    data(0, dir.IN),
    copy(0, dir.OUT, response(hello, 1n, 'string', 'hello')),
    copy(0, dir.IN, fibBytes.subarray(0, fibSplit)),
    copy(0, dir.IN, fibBytes.subarray(fibSplit)),
    data(0, dir.IN),
    copy(0, dir.OUT, response(hello, 2n, 'uint64', 55n)),
    encodeMonitorFrame('process_bind_event', {
      _type: 'process_bind_event',
      process: 7,
      socket: 2,
      peer_process: 9,
      peer_socket: 0,
      direction: dir.BOTH,
    }),
    copy(2, dir.OUT, putBytes),
    copy(2, dir.IN, response(kv, 3n, 'void')),
    copy(2, dir.OUT, getBytes),
    copy(2, dir.IN, rpcError(kv, 4n, 'missing')),
  ])

  const frames: DecodedFrame[] = parseMonitorFrames(wire)
  return {
    dump: {
      formatVersion: 1,
      session: {
        name: 'sample-hello-kv',
        processId: 7,
        status: 'OPEN',
        error: '',
        labels: {},
      },
      anchor: {
        snapshotUid: 1,
        manaUsed: 0,
        manaLimit: 100000,
        memorySize: 65536,
      },
      code: new Uint8Array(12000),
      memory: new Uint8Array(65536),
      events: wire,
      bindings: {
        processId: 7,
        bindings: [
          { socket: 2, peerProcess: 9, peerSocket: 0, direction: dir.BOTH },
        ],
      },
      registries: new Map([
        [registryKey(7, 0), serializeTypeRegistry(hello)],
        [registryKey(9, 0), serializeTypeRegistry(kv)],
      ]),
    },
    frames,
    state: { index: frames.length, expectMatches: 4, stopped: true },
  }
}
