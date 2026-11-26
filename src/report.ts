import {
  buildMessageStream,
  enrichRpcMessages,
  formatPreviewValue,
  num,
} from '@daemonarium/replay/browser'
import type {
  ContainerNode,
  DecodedFrame,
  EnrichedStreamMessage,
  RecordingDump,
  ReplayState,
} from '@daemonarium/replay/browser'
import {
  containerOf,
  elementNests,
  findSubprogram,
  libcxxValueKind,
  sourceFileMatches,
  typeByteSize,
  unescapeWasmName,
  sharedPtrSlot,
  uniquePtrSlot,
  type DwarfInfo,
  type DwarfStructType,
  type DwarfSubprogram,
  type DwarfType,
  type DwarfVar,
} from './dwarfReader.js'
import { SourceIndex, sourceCodeLine, sourceWidth } from './sourceIndex.js'
import { isSelectedFrame, type ResolvedTraceFrames } from './traceSelection.js'
import {
  arrayValue,
  formatTraceAssignment,
  formatTraceValue,
  scalarValue,
  structValue,
  type TraceLine,
  type TraceValue,
  type TraceVariable,
} from './traceFormat.js'

export type ReplayOutcome = 'clean' | 'replay-error' | 'stopped'

const LIFECYCLE = new Set(['process_error_event', 'process_killed_event'])

export interface TraceReportEntry {
  frameIndex: number
  locId: number
  functionName: string
  blockName: string
  instructionOffset: number
  file: string
  line: number
  column: number
  manaUsed: number
  /** Raw local stores that belong to this trace point, in execution order. */
  locals?: TraceLocalPrint[]
  /** Raw global stores that belong to this trace point, in execution order. */
  globals?: TraceGlobalPrint[]
  /** Memory variables read at this trace point. */
  memory?: TraceMemoryPrint[]
  /** Stores executed at this trace point, after the line's snapshot. */
  stores?: TraceStorePrint[]
}

export interface TraceLocalPrint {
  localIndex: number
  /** 0 i32, 1 i64, 2 f32, 3 f64. Absent when the static table has no row. */
  wasmType?: number
  bits: bigint
}

export interface TraceGlobalPrint {
  globalIndex: number
  /** 0 i32, 1 i64, 2 f32, 3 f64. Absent when the static table has no row. */
  wasmType?: number
  bits: bigint
}

export interface TraceMemoryPrint {
  offset: number
  /** Addend used when the slot is a pointer to the value. */
  indirect?: number
  /** Wasm local used as this read's base. Absent when the site frame base was used. */
  baseLocal?: number
  bytes: Uint8Array
  follow?: Uint8Array
  image?: Uint8Array
  truncated?: boolean
  /** Nested containers inside each element of image, in plan order. */
  elements?: ContainerNode[][]
  /** State after this line, sampled at the next trace of the same activation. */
  post?: boolean
  followed?: { addr: number; bytes: Uint8Array }[]
  cycles?: number[]
  expandDepth?: number
}

/** One store attributed to the trace line that executed it. */
export interface TraceStorePrint {
  name: string
  fieldPath: string[]
  value: string
  /** True when the store wrote the variable itself, not the bytes it points at. Omitted from JSON. */
  slot?: boolean
  /** DW_AT_decl_line of that variable. Omitted from JSON. */
  declLine?: number
}

export interface VariablePrint {
  name: string
  type: string
  value: string
  /** Structured form used to diff struct fields. Omitted from JSON. */
  node?: ValueNode
  /** DW_AT_decl_line. Omitted from JSON. */
  declLine?: number
}

export interface ReportInput {
  dump: RecordingDump
  frames: DecodedFrame[]
  state: Pick<ReplayState, 'index' | 'expectMatches' | 'stopped' | 'lastError'>
  error?: { message: string }
  trace?: TraceReportEntry[]
  /** Present when the original module had DWARF. Names memory and local variables. */
  dwarf?: DwarfInfo
  /** Resolved print set. Omitted or 'default' keeps every frameIndex >= 0. */
  traceFrames?: ResolvedTraceFrames
  /** Present when an explicit selector replaced the default. */
  traceSelectionLabel?: string
  /** Stores print on the line that wrote them. A value that is only read prints once. */
  traceChanged?: boolean
  /** When set, a trace line whose file matches none of these is left out. */
  traceFiles?: string[]
  /** Last N trace entries up to the failure frame, or the last frame of a clean run. */
  traceWindow?: number
  /** Source text for loc-map files. The CLI installs a disk loader when this is omitted. */
  sources?: SourceIndex
}

export function classifyOutcome(input: ReportInput): ReplayOutcome {
  if (input.error || input.state.lastError) return 'replay-error'
  const last = input.state.index > 0 ? input.frames[input.state.index - 1] : undefined
  if (last && LIFECYCLE.has(last.typeName)) return 'stopped'
  return 'clean'
}

export function exitCodeFor(outcome: ReplayOutcome): number {
  if (outcome === 'clean') return 0
  if (outcome === 'replay-error') return 2
  return 3
}

function bufferActionName(action: number): string {
  switch (action) {
    case 0: return 'create'
    case 1: return 'destroy'
    case 2: return 'borrow'
    case 3: return 'unborrow'
    default: return `action=${action}`
  }
}

function directionName(dir: unknown): string | undefined {
  if (dir === undefined || dir === null) return undefined
  switch (num(dir)) {
    case 0: return 'NONE'
    case 1: return 'IN'
    case 2: return 'OUT'
    case 3: return 'BOTH'
    default: return undefined
  }
}

export function frameLine(index: number, frame: DecodedFrame): string {
  const sock = frame.header.socket
  const sockPart = sock === undefined || sock === null ? '' : ` sock=${num(sock)}`
  let size = ''
  if (frame.payload.length > 0) {
    const labeled = frame.class === 'expect'
      ? 'out'
      : frame.class === 'ignore' && directionName(frame.header.direction) === 'OUT'
        ? 'out'
        : 'in'
    size = ` ${labeled}=${frame.payload.length}b`
  }
  let extra = ''
  if (frame.class === 'topology') {
    const peer = frame.header.peer_process
    const peerSock = frame.header.peer_socket
    if (peer !== undefined && peer !== null) {
      extra += ` peer=${num(peer)}:${peerSock === undefined || peerSock === null ? '?' : num(peerSock)}`
    }
    const dir = directionName(frame.header.direction)
    if (dir) extra += ` dir=${dir}`
  }
  if (frame.typeName === 'process_error_event' && frame.header.error) {
    extra += ` error=${JSON.stringify(String(frame.header.error))}`
  }
  if (frame.typeName === 'process_buffer_event') {
    const action = num(frame.header.action)
    const actionName = bufferActionName(action)
    extra += ` buf=${num(frame.header.buffer_id)} ${actionName} len=${num(frame.header.len)}`
  }
  return `[${index}] ${frame.class} ${frame.typeName}${sockPart}${size}${extra}`
}

function methodLabel(rpc: NonNullable<EnrichedStreamMessage['rpc']>): string {
  if (rpc.ownerTypeName && rpc.methodName) return `${rpc.ownerTypeName}.${rpc.methodName}`
  if (rpc.methodName) return rpc.methodName
  if (rpc.functionId !== undefined) return `fn#${rpc.functionId}`
  return 'rpc'
}

export function messageLine(message: EnrichedStreamMessage): string {
  const frames = message.frameIndices.length > 0 ? message.frameIndices.join(',') : '-'
  const head = `[${message.direction} sock=${message.socket} frames=${frames}]`
  if (message.incomplete) return `${head} incomplete (${message.bytes.length}b)`
  const rpc = message.rpc
  if (!rpc) {
    return `${head} ${message.decodeError ?? message.typeName ?? 'undecoded'}`
  }
  const id = rpc.requestId !== undefined ? `#${rpc.requestId} ` : ''
  const name = methodLabel(rpc)
  if (rpc.kind === 'request') {
    const args = (rpc.args ?? [])
      .map((arg) => `${arg.name}=${formatPreviewValue(arg.value)}`)
      .join(', ')
    const problem = rpc.enrichError ? ` ! ${rpc.enrichError}` : ''
    return `${head} ${id}${name}(${args})${problem}`
  }
  if (rpc.kind === 'response') {
    const value = rpc.returnTypeName === 'void' || rpc.returnValue === undefined
      ? 'void'
      : formatPreviewValue(rpc.returnValue)
    const problem = rpc.enrichError ? ` ! ${rpc.enrichError}` : ''
    return `${head} ${id}${name} -> ${value}${problem}`
  }
  if (rpc.kind === 'error') {
    const value = rpc.exception?.value
    const what = value && typeof value === 'object' && value !== null && 'what' in value
      ? formatPreviewValue((value as { what: unknown }).what)
      : (value === undefined ? (rpc.enrichError ?? 'error') : formatPreviewValue(value))
    const typeName = rpc.exception?.typeName ?? 'error'
    return `${head} ${id}${name} error ${typeName} ${what}`
  }
  return `${head} ${id}${message.typeName ?? 'other'}`
}

export function reportMessages(input: ReportInput): string[] {
  const messages = enrichRpcMessages(
    buildMessageStream(
      input.frames,
      input.dump.session.processId,
      input.dump.bindings,
      input.dump.registries
    ),
    input.dump.registries
  )
  if (messages.length === 0) return ['(none)']
  return messages.map(messageLine)
}

function headerLines(dump: RecordingDump, frames: DecodedFrame[]): string[] {
  const { session, anchor } = dump
  return [
    `session: ${session.name}`,
    `process: ${session.processId}`,
    `status: ${session.status}`,
    `snapshot: ${anchor.snapshotUid}`,
    `mana: ${anchor.manaUsed} / ${anchor.manaLimit}`,
    `memory: ${dump.memory.length} bytes`,
    `code: ${dump.code.length} bytes`,
    `frames: ${frames.length}`,
    `bindings: ${dump.bindings.bindings.length}`,
  ]
}

function sourceSuffix(entry: TraceReportEntry): string {
  if (!entry.line) return ''
  const file = entry.file ?? ''
  if (!file) return ''
  const base = file.replace(/^.*[/\\]/, '')
  if (!base) return ''
  return ` ${base}:${entry.line}`
}

const WASM_I32 = 0
const WASM_I64 = 1
const WASM_F32 = 2
const WASM_F64 = 3

function signed32(bits: bigint): string {
  const value = Number(bits & 0xffffffffn)
  return String(value > 0x7fffffff ? value - 0x100000000 : value)
}

function signed64(bits: bigint): string {
  const value = bits & ((1n << 64n) - 1n)
  const signed = value >= (1n << 63n) ? value - (1n << 64n) : value
  return signed.toString()
}

function float32(bits: bigint): string {
  const view = new DataView(new ArrayBuffer(4))
  view.setUint32(0, Number(bits & 0xffffffffn), true)
  return String(view.getFloat32(0, true))
}

function float64(bits: bigint): string {
  const view = new DataView(new ArrayBuffer(8))
  view.setBigUint64(0, bits & ((1n << 64n) - 1n), true)
  return String(view.getFloat64(0, true))
}

export function formatLocalValue(local: TraceLocalPrint): string {
  const index = `local ${local.localIndex} = `
  if (local.wasmType === WASM_I32) return `${index}i32 ${signed32(local.bits)}`
  if (local.wasmType === WASM_I64) return `${index}i64 ${signed64(local.bits)}`
  if (local.wasmType === WASM_F32) return `${index}f32 ${float32(local.bits)}`
  if (local.wasmType === WASM_F64) return `${index}f64 ${float64(local.bits)}`
  return `${index}i64 ${signed64(local.bits)}`
}

export function traceLine(entry: TraceReportEntry): string {
  const raw = entry.functionName.length > 0 ? entry.functionName : '?'
  const fn = raw === '?' ? raw : unescapeWasmName(raw)
  const block = entry.blockName.length > 0 ? entry.blockName : `#${entry.instructionOffset}`
  return `trace: fn=${fn} block=${block}${sourceSuffix(entry)}`
}

const DW_ATE_BOOLEAN = 0x02
const DW_ATE_FLOAT = 0x04
const DW_ATE_SIGNED = 0x05
const DW_ATE_SIGNED_CHAR = 0x06
const DW_ATE_UNSIGNED = 0x07
const DW_ATE_UNSIGNED_CHAR = 0x08
const VALUE_DEPTH = 3

function readU32Bytes(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return view.getUint32(0, true)
}

function readSignedBytes(bytes: Uint8Array, size: number): bigint {
  const width = Math.max(1, Math.min(size, 8, bytes.length))
  let value = 0n
  for (let i = 0; i < width; i++) value |= BigInt(bytes[i] ?? 0) << BigInt(i * 8)
  const bits = BigInt(width * 8)
  const sign = 1n << (bits - 1n)
  if ((value & sign) !== 0n) value -= 1n << bits
  return value
}

function readUnsignedBytes(bytes: Uint8Array, size: number): bigint {
  const width = Math.max(1, Math.min(size, 8, bytes.length))
  let value = 0n
  for (let i = 0; i < width; i++) value |= BigInt(bytes[i] ?? 0) << BigInt(i * 8)
  return value
}

function readFloatBytes(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 8) return String(view.getFloat64(0, true))
  if (bytes.length >= 4) return String(view.getFloat32(0, true))
  return '0'
}

function bitsToBytes(bits: bigint, size: number): Uint8Array {
  const width = Math.max(1, Math.min(size || 4, 8))
  const bytes = new Uint8Array(width)
  let value = bits & ((1n << 64n) - 1n)
  for (let i = 0; i < width; i++) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return bytes
}

function unwrapType(info: DwarfInfo, typeRef: number, seen = new Set<number>()): DwarfType | undefined {
  if (seen.has(typeRef)) return undefined
  seen.add(typeRef)
  const type = info.types.get(typeRef)
  if (!type) return undefined
  if (type.kind === 'typedef') return unwrapType(info, type.type, seen)
  return type
}

export function typeLabel(info: DwarfInfo, typeRef: number, seen = new Set<number>()): string {
  const type = unwrapType(info, typeRef, seen)
  if (!type) return '?'
  if (type.kind === 'base') return type.name || 'int'
  if (type.kind === 'pointer') return `${typeLabel(info, type.type, seen)}*`
  if (type.kind === 'struct') return type.name || 'struct'
  if (type.kind === 'array') return `${typeLabel(info, type.element, seen)}[${type.count}]`
  return '?'
}

export type ValueNode =
  | { kind: 'scalar'; text: string }
  | { kind: 'struct'; fields: { name: string; node: ValueNode }[] }
  | { kind: 'array'; items: ValueNode[] }

function formatNode(node: ValueNode): string {
  if (node.kind === 'scalar') return node.text
  if (node.kind === 'struct') {
    const parts = node.fields.map((field) => `${field.name}: ${formatNode(field.node)}`)
    return `{ ${parts.join(', ')} }`
  }
  return `[${node.items.map(formatNode).join(', ')}]`
}

/** Short libc++ string from the 12-byte object. A long one is an address and a length. */
function stringObjectText(bytes: Uint8Array): string {
  const long = (bytes[11]! & 0x80) !== 0
  if (!long) {
    const size = Math.min(bytes[11]! & 0x7f, 11)
    return quoteString(bytes.subarray(0, size))
  }
  const addr = readU32Bytes(bytes.subarray(0, 4))
  const len = readU32Bytes(bytes.subarray(4, 8))
  return `0x${addr.toString(16)}/${len}`
}

function quoteString(bytes: Uint8Array): string {
  let text = '"'
  for (const byte of bytes) {
    if (byte === 0x5c) text += '\\\\'
    else if (byte === 0x22) text += '\\"'
    else if (byte === 0x0a) text += '\\n'
    else if (byte >= 0x20 && byte < 0x7f) text += String.fromCharCode(byte)
    else text += `\\x${byte.toString(16).padStart(2, '0')}`
  }
  return `${text}"`
}

interface ExpandView {
  followed: Map<number, Uint8Array>
  cycles: Set<number>
  seen: Set<number>
  depth: number
}

function expandViewOf(read: TraceMemoryPrint): ExpandView | undefined {
  if (!read.followed && !read.cycles) return undefined
  return {
    followed: new Map((read.followed ?? []).map((item) => [item.addr, item.bytes])),
    cycles: new Set(read.cycles ?? []),
    seen: new Set(),
    depth: read.expandDepth ?? 0,
  }
}

function childExpand(expand: ExpandView | undefined, depth: number): ExpandView | undefined {
  if (!expand) return undefined
  return { followed: expand.followed, cycles: expand.cycles, seen: expand.seen, depth }
}

/** libc++ container text. Undefined when the type is not one of those. */
export function renderContainer(
  info: DwarfInfo,
  typeRef: number,
  image: Uint8Array | undefined,
  truncated?: boolean,
  expand?: ExpandView,
  objectBytes?: Uint8Array,
  elements?: ContainerNode[][]
): string | undefined {
  const container = containerOf(info, typeRef)
  if (!container) return undefined
  if (container.layout === 'libcxx-string') {
    if (image && image.length > 0) return `${quoteString(image)}${truncated ? '...' : ''}`
    if (objectBytes && objectBytes.length >= 12) return stringObjectText(objectBytes)
    if (image) return quoteString(image)
    return undefined
  }
  if (!image) return undefined
  const element = unwrapType(info, typeRef)
  const param = element?.kind === 'struct' ? element.params?.[0] : undefined
  const elementSize = container.elementSize ?? 0
  if (param === undefined || elementSize <= 0) return undefined
  const depth = expand ? expand.depth : VALUE_DEPTH - 1
  const count = Math.floor(image.length / elementSize)
  const keySize = container.keySize
  const valueOffset = container.valueOffset
  const keyed = keySize !== undefined && valueOffset !== undefined
  const valueRef = keyed && element?.kind === 'struct' ? element.params?.[1] : undefined
  const plans = elementNests(info, typeRef, 1)
  if (keySize !== undefined && valueOffset !== undefined && valueRef !== undefined) {
    const parts: string[] = []
    for (let index = 0; index < count; index++) {
      const slice = image.subarray(index * elementSize, (index + 1) * elementSize)
      const row = elements?.[index]
      let cursor = 0
      const keyNest = plans[cursor]?.offset === 0 ? row?.[cursor++] : undefined
      const valueNest = cursor < plans.length ? row?.[cursor] : undefined
      const key = renderNode(
        info,
        param,
        slice.subarray(0, keySize),
        undefined,
        depth,
        keyNest?.image,
        keyNest?.truncated,
        expand,
        keyNest?.elements
      )
      const value = renderNode(
        info,
        valueRef,
        slice.subarray(valueOffset, valueOffset + (elementSize - valueOffset)),
        undefined,
        depth,
        valueNest?.image,
        valueNest?.truncated,
        expand,
        valueNest?.elements
      )
      parts.push(`${formatNode(key)}: ${formatNode(value)}`)
    }
    if (truncated) parts.push('...')
    return `{${parts.join(', ')}}`
  }
  const items: ValueNode[] = []
  for (let index = 0; index < count; index++) {
    const slice = image.subarray(index * elementSize, (index + 1) * elementSize)
    const nest = plans.length > 0 ? elements?.[index]?.[0] : undefined
    items.push(renderNode(
      info,
      param,
      slice,
      undefined,
      depth,
      nest?.image,
      nest?.truncated,
      expand,
      nest?.elements
    ))
  }
  if (truncated) items.push({ kind: 'scalar', text: '...' })
  return formatNode({ kind: 'array', items })
}

function memberSlice(info: DwarfInfo, typeRef: number, bytes: Uint8Array, offset: number): Uint8Array {
  const size = typeByteSize(info, typeRef)
  return bytes.subarray(offset, offset + Math.max(size, 0))
}

function collectTupleValues(
  info: DwarfInfo,
  type: DwarfStructType,
  bytes: Uint8Array,
  depth: number,
  expand: ExpandView | undefined,
  out: string[]
) {
  for (const member of type.members) {
    const child = unwrapType(info, member.type)
    if (member.name === '__value_') {
      const slice = memberSlice(info, member.type, bytes, member.offset)
      const next = Math.max(depth - 1, 0)
      out.push(formatNode(renderNode(info, member.type, slice, undefined, next, undefined, undefined, childExpand(expand, next))))
      continue
    }
    if (child?.kind === 'struct') {
      collectTupleValues(info, child, bytes.subarray(member.offset), depth, expand, out)
    }
  }
}

function findNamedMember(
  info: DwarfInfo,
  type: DwarfStructType,
  name: string,
  base: number,
  seen: Set<number>
): { type: number; offset: number } | undefined {
  for (const member of type.members) {
    if (member.name === name) return { type: member.type, offset: base + member.offset }
  }
  for (const member of type.members) {
    const child = unwrapType(info, member.type)
    if (child?.kind !== 'struct' || seen.has(member.type)) continue
    seen.add(member.type)
    const found = findNamedMember(info, child, name, base + member.offset, seen)
    if (found) return found
  }
  return undefined
}

function libcxxValue(
  info: DwarfInfo,
  typeRef: number,
  type: DwarfStructType,
  bytes: Uint8Array,
  depth: number,
  expand: ExpandView | undefined
): string | undefined {
  const kind = libcxxValueKind(type.name)
  if (kind === 'tuple') {
    const values: string[] = []
    collectTupleValues(info, type, bytes, depth, expand, values)
    if (values.length === 0) return undefined
    return `{ ${values.join(', ')} }`
  }
  if (kind === 'optional') {
    const engaged = findNamedMember(info, type, '__engaged_', 0, new Set())
    if (!engaged) return undefined
    if ((bytes[engaged.offset] ?? 0) === 0) return 'nullopt'
    const value = findNamedMember(info, type, '__val_', 0, new Set())
    if (!value) return undefined
    const slice = memberSlice(info, value.type, bytes, value.offset)
    const next = Math.max(depth - 1, 0)
    return formatNode(renderNode(info, value.type, slice, undefined, next, undefined, undefined, childExpand(expand, next)))
  }
  if (kind === 'unique-ptr' || kind === 'shared-ptr') {
    const slot = kind === 'unique-ptr' ? uniquePtrSlot(info, typeRef) : sharedPtrSlot(info, typeRef)
    if (!slot || bytes.length < slot.offset + 4) return undefined
    const addr = readU32Bytes(bytes.subarray(slot.offset, slot.offset + 4))
    if (addr <= 0) return '0x0'
    if (expand?.seen.has(addr)) return `0x${addr.toString(16)} cycle`
    const followed = expand?.followed.get(addr)
    if (!followed || followed.length === 0) {
      if (expand?.cycles.has(addr)) return `0x${addr.toString(16)} cycle`
      return `0x${addr.toString(16)}`
    }
    // The pointee is the value. A pointer inside it follows the same chain.
    expand?.seen.add(addr)
    const next = Math.max(depth - 1, 1)
    return formatNode(renderNode(
      info,
      slot.pointee,
      followed,
      undefined,
      next,
      undefined,
      undefined,
      childExpand(expand, next)
    ))
  }
  return undefined
}

function renderNode(
  info: DwarfInfo,
  typeRef: number,
  bytes: Uint8Array,
  follow: Uint8Array | undefined,
  depth: number,
  image?: Uint8Array,
  truncated?: boolean,
  expand?: ExpandView,
  elements?: ContainerNode[][]
): ValueNode {
  const containerText = renderContainer(info, typeRef, image, truncated, expand, bytes, elements)
  if (containerText !== undefined) return { kind: 'scalar', text: containerText }
  const type = unwrapType(info, typeRef)
  if (!type) return { kind: 'scalar', text: readSignedBytes(bytes, bytes.length).toString() }
  if (type.kind === 'base') {
    if (type.encoding === DW_ATE_FLOAT) return { kind: 'scalar', text: readFloatBytes(bytes) }
    if (type.encoding === DW_ATE_BOOLEAN) return { kind: 'scalar', text: (bytes[0] ?? 0) === 0 ? '0' : '1' }
    const unsigned = type.encoding === DW_ATE_UNSIGNED || type.encoding === DW_ATE_UNSIGNED_CHAR
    const signed = type.encoding === DW_ATE_SIGNED || type.encoding === DW_ATE_SIGNED_CHAR || !unsigned
    const size = type.byteSize || bytes.length
    const text = (signed ? readSignedBytes(bytes, size) : readUnsignedBytes(bytes, size)).toString()
    return { kind: 'scalar', text }
  }
  if (type.kind === 'pointer') {
    const addr = bytes.length >= 4 ? readU32Bytes(bytes) : 0
    if (expand) {
      if (addr <= 0) return { kind: 'scalar', text: '0x0' }
      // seen is this render. cycles is an address the walk already passed,
      // such as the struct that owns the chain, and it has no followed bytes.
      if (expand.seen.has(addr)) {
        return { kind: 'scalar', text: `0x${addr.toString(16)} cycle` }
      }
      const followed = expand.followed.get(addr)
      if (followed && depth > 0) {
        expand.seen.add(addr)
        return renderNode(
          info,
          type.type,
          followed,
          undefined,
          depth - 1,
          undefined,
          undefined,
          childExpand(expand, depth - 1)
        )
      }
      if (expand.cycles.has(addr)) {
        return { kind: 'scalar', text: `0x${addr.toString(16)} cycle` }
      }
      return { kind: 'scalar', text: `0x${addr.toString(16)}` }
    }
    if (depth <= 0 || !follow || follow.length === 0) return { kind: 'scalar', text: `0x${addr.toString(16)}` }
    return renderNode(info, type.type, follow, undefined, depth - 1)
  }
  if (type.kind === 'struct') {
    const special = libcxxValue(info, typeRef, type, bytes, depth, expand)
    if (special !== undefined) return { kind: 'scalar', text: special }
    if (depth < 0 || (!expand && depth <= 0)) return { kind: 'scalar', text: '{...}' }
    const fields = type.members.map((member) => {
      const size = typeByteSize(info, member.type)
      const slice = bytes.subarray(member.offset, member.offset + Math.max(size, 0))
      const child = unwrapType(info, member.type)
      const nested = child?.kind === 'struct' || child?.kind === 'array'
      const nextDepth = expand && !nested ? depth : depth - 1
      return {
        name: member.name,
        node: renderNode(info, member.type, slice, undefined, nextDepth, undefined, undefined, childExpand(expand, nextDepth)),
      }
    })
    return { kind: 'struct', fields }
  }
  if (type.kind === 'array') {
    if (depth <= 0) return { kind: 'scalar', text: '[...]' }
    const elementSize = typeByteSize(info, type.element)
    const shown = Math.min(type.count, 16)
    const items: ValueNode[] = []
    for (let index = 0; index < shown; index++) {
      const slice = bytes.subarray(index * elementSize, (index + 1) * elementSize)
      items.push(renderNode(info, type.element, slice, undefined, depth - 1, undefined, undefined, childExpand(expand, depth - 1)))
    }
    if (type.count > shown) items.push({ kind: 'scalar', text: '...' })
    return { kind: 'array', items }
  }
  return { kind: 'scalar', text: readSignedBytes(bytes, bytes.length).toString() }
}

export function renderStoredBits(
  info: DwarfInfo,
  typeRef: number,
  bits: bigint,
  size: number,
  follow?: Uint8Array
): string {
  const width = Math.max(1, Math.min(size || 4, 8))
  const bytes = new Uint8Array(width)
  let value = bits & ((1n << 64n) - 1n)
  for (let i = 0; i < width; i++) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return renderValue(info, typeRef, bytes, follow, VALUE_DEPTH)
}

export function renderValue(
  info: DwarfInfo,
  typeRef: number,
  bytes: Uint8Array,
  follow: Uint8Array | undefined,
  depth: number
): string {
  return formatNode(renderNode(info, typeRef, bytes, follow, depth))
}

function pointedFollow(info: DwarfInfo, variable: DwarfVar, follow: Uint8Array | undefined): Uint8Array | undefined {
  if (!follow || follow.length === 0) return undefined
  const type = unwrapType(info, variable.type)
  if (type?.kind !== 'pointer') return follow
  const pointeeRef = type.type
  const pointee = unwrapType(info, pointeeRef)
  // A char behind the pointer is string content, not a new value of the pointer.
  if (pointee?.kind === 'base' && typeByteSize(info, pointeeRef) === 1) return undefined
  return follow
}

function parameterLocal(entry: TraceReportEntry, variable: DwarfVar): TraceLocalPrint | undefined {
  if (variable.paramIndex === undefined) return undefined
  let found: TraceLocalPrint | undefined
  for (const local of entry.locals ?? []) {
    if (local.localIndex === variable.paramIndex) found = local
  }
  return found
}

function sameSlot(read: TraceMemoryPrint, loc: DwarfVar['loc']): boolean {
  if (loc.kind === 'fbreg') {
    return read.baseLocal === undefined
      && read.offset === loc.offset
      && (read.indirect ?? 0) === (loc.indirect ?? 0)
  }
  if (loc.kind === 'local' && loc.indirect !== undefined) {
    return read.baseLocal === loc.index && read.offset === loc.indirect && read.indirect === undefined
  }
  return false
}

function namedVariables(info: DwarfInfo, entry: TraceReportEntry, firstTrace: boolean): VariablePrint[] {
  const sub = findSubprogram(info, entry.functionName)
  if (!sub || sub.vars.length === 0) return []
  const prints: VariablePrint[] = []
  const push = (
    variable: DwarfVar,
    bytes: Uint8Array,
    follow?: Uint8Array,
    image?: Uint8Array,
    truncated?: boolean,
    expand?: ExpandView,
    elements?: ContainerNode[][]
  ) => {
    const depth = expand ? expand.depth : VALUE_DEPTH
    const node = renderNode(info, variable.type, bytes, follow, depth, image, truncated, expand, elements)
    prints.push({
      name: variable.name,
      type: typeLabel(info, variable.type),
      value: formatNode(node),
      node,
      declLine: variable.declLine,
    })
  }
  for (const variable of sub.vars) {
    if (variable.name === '__coro_frame' || variable.name === '__promise') continue
    if (variable.loc.kind === 'fbreg' || (variable.loc.kind === 'local' && variable.loc.indirect !== undefined)) {
      // The entry local is the argument. A later line reads the frame slot.
      const param = firstTrace && variable.loc.kind === 'fbreg' ? parameterLocal(entry, variable) : undefined
      if (param) {
        const size = typeByteSize(info, variable.type) || 4
        push(variable, bitsToBytes(param.bits, size))
        continue
      }
      for (const read of entry.memory ?? []) {
        if (read.post) continue
        if (sameSlot(read, variable.loc)) {
          push(variable, read.bytes, pointedFollow(info, variable, read.follow), read.image, read.truncated, expandViewOf(read), read.elements)
        }
      }
    } else if (variable.loc.kind === 'local') {
      const size = typeByteSize(info, variable.type) || 4
      for (const local of entry.locals ?? []) {
        if (local.localIndex === variable.loc.index) push(variable, bitsToBytes(local.bits, size))
      }
    } else if (variable.loc.kind === 'global') {
      const size = typeByteSize(info, variable.type) || 8
      const globalIndex = variable.loc.index
      const matches = (entry.globals ?? []).filter((global) => global.globalIndex === globalIndex)
      const last = matches[matches.length - 1]
      if (last) push(variable, bitsToBytes(last.bits, size))
    }
  }
  return prints
}

function localVariable(local: TraceLocalPrint): VariablePrint {
  const text = formatLocalValue(local)
  const value = text.slice(text.lastIndexOf(' ') + 1)
  const type = text.includes(' i32 ') ? 'i32' : text.includes(' i64 ') ? 'i64' : text.includes(' f32 ') ? 'f32' : text.includes(' f64 ') ? 'f64' : 'i64'
  return { name: `local ${local.localIndex}`, type, value }
}

function fallbackVariables(entry: TraceReportEntry): VariablePrint[] {
  const prints: VariablePrint[] = []
  for (const local of entry.locals ?? []) prints.push(localVariable(local))
  for (const global of entry.globals ?? []) {
    const text = formatGlobalValue(global)
    const value = text.slice(text.lastIndexOf(' ') + 1)
    const type = text.includes(' i32 ') ? 'i32' : text.includes(' i64 ') ? 'i64' : text.includes(' f32 ') ? 'f32' : text.includes(' f64 ') ? 'f64' : 'i64'
    prints.push({ name: `global ${global.globalIndex}`, type, value })
  }
  return prints
}

function unclaimedFormals(entry: TraceReportEntry, sub: DwarfSubprogram): VariablePrint[] {
  const count = sub.formals?.length ?? 0
  if (count === 0) return []
  const claimed = new Set<number>()
  for (const variable of sub.vars) {
    if (variable.paramIndex !== undefined) claimed.add(variable.paramIndex)
  }
  const latest = new Map<number, TraceLocalPrint>()
  for (const local of entry.locals ?? []) {
    if (local.localIndex >= count || claimed.has(local.localIndex)) continue
    latest.set(local.localIndex, local)
  }
  const prints: VariablePrint[] = []
  for (const index of [...latest.keys()].sort((left, right) => left - right)) {
    const local = latest.get(index)
    if (local) prints.push(localVariable(local))
  }
  return prints
}

export function variablePrints(
  entry: TraceReportEntry,
  dwarf: DwarfInfo | undefined,
  firstTrace = false
): VariablePrint[] {
  const sub = dwarf ? findSubprogram(dwarf, entry.functionName) : undefined
  if (sub) return [...namedVariables(dwarf!, entry, firstTrace), ...unclaimedFormals(entry, sub)]
  return fallbackVariables(entry)
}

function storePath(store: TraceStorePrint): string {
  let name = store.name
  for (const part of store.fieldPath) name += part.startsWith('[') ? part : `.${part}`
  return name
}

function storePrints(entry: TraceReportEntry): VariablePrint[] {
  const latest = new Map<string, TraceStorePrint>()
  for (const store of entry.stores ?? []) {
    latest.set(`${store.name}\0${store.fieldPath.join('\0')}`, store)
  }
  return [...latest.values()].map((store) => ({
    name: storePath(store),
    type: '',
    value: store.value,
  }))
}

interface CallFrame {
  functionName: string
  entryLocId: number
  opened: boolean
  /** Last full value printed. `true` means a store already named this variable. */
  seen: Map<string, string | true>
  /** Previous trace piece of this call. Still mutable until the frame is flushed. */
  previous?: TracePiece
  previousLine?: number
}

interface CallStack {
  frameIndex: number
  frames: CallFrame[]
}

function activeCall(stack: CallStack, entry: TraceReportEntry): CallFrame {
  if (stack.frameIndex !== entry.frameIndex) {
    stack.frameIndex = entry.frameIndex
    stack.frames = []
  }
  const frames = stack.frames
  while (frames.length > 1 && frames[frames.length - 1]!.functionName !== entry.functionName) {
    const ancestor = frames.slice(0, -1).some((frame) => frame.functionName === entry.functionName)
    if (!ancestor) break
    frames.pop()
  }
  const top = frames[frames.length - 1]
  const reentry = top !== undefined
    && top.functionName === entry.functionName
    && top.opened
    && entry.locId === top.entryLocId
  if (!top || top.functionName !== entry.functionName || reentry) {
    const frame: CallFrame = {
      functionName: entry.functionName,
      entryLocId: entry.locId,
      opened: false,
      seen: new Map(),
    }
    frames.push(frame)
    return frame
  }
  return top
}

function sameImage(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (!left && !right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameElements(left: ContainerNode[][] | undefined, right: ContainerNode[][] | undefined): boolean {
  if (!left && !right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (a.length !== b.length) return false
    for (let nest = 0; nest < a.length; nest++) {
      const one = a[nest]!
      const other = b[nest]!
      if (!sameImage(one.image, other.image) || !!one.truncated !== !!other.truncated) return false
      if (!sameElements(one.elements, other.elements)) return false
    }
  }
  return true
}

/** End-of-line container image, when it differs from the snapshot at the start of the line. */
function promoteContainerPosts(entry: TraceReportEntry, info: DwarfInfo | undefined): void {
  if (!info) return
  const sub = findSubprogram(info, entry.functionName)
  if (!sub) return
  const posts: TraceStorePrint[] = []
  for (const variable of sub.vars) {
    if (variable.loc.kind !== 'fbreg' || !containerOf(info, variable.type)) continue
    const offset = variable.loc.offset
    const indirect = variable.loc.indirect ?? 0
    const reads = (entry.memory ?? []).filter((read) =>
      read.baseLocal === undefined && read.offset === offset && (read.indirect ?? 0) === indirect
    )
    const after = reads.filter((read) => read.post).at(-1)
    if (!after) continue
    const before = reads.filter((read) => !read.post).at(-1)
    if (
      before
      && sameImage(before.image, after.image)
      && sameElements(before.elements, after.elements)
      && !!before.truncated === !!after.truncated
    ) continue
    const value = renderContainer(info, variable.type, after.image, after.truncated, expandViewOf(after), undefined, after.elements)
    if (value === undefined) continue
    posts.push({ name: variable.name, fieldPath: [], value })
  }
  if (posts.length === 0) return
  const names = new Set(posts.map((post) => post.name))
  const kept = (entry.stores ?? []).filter((store) => !names.has(store.name))
  entry.stores = [...kept, ...posts]
}

function isBlankContainer(variable: VariablePrint): boolean {
  const type = variable.type
  if (variable.value === '""' && (type.includes('basic_string<char,') || type.includes('basic_string<char>'))) return true
  if (variable.value === '[]' && type.includes('vector<') && !type.includes('vector<bool')) return true
  if (variable.value === '{}' && type.includes('map<')) return true
  if (variable.value === '[]' && type.includes('set<')) return true
  return false
}

function beforeDeclaration(variable: VariablePrint, line: number): boolean {
  return variable.declLine !== undefined && line > 0 && line < variable.declLine
}

/** A source line names this variable. `n` does not match `num`. */
function mentionsIdentifier(source: string, name: string): boolean {
  const ident = name.split('.')[0] ?? name
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) return false
  return new RegExp(`(^|[^A-Za-z0-9_])${ident}([^A-Za-z0-9_]|$)`).test(source)
}

function changedFromStores(
  entry: TraceReportEntry,
  vars: VariablePrint[],
  stack: CallStack,
  sourceText?: string
): VariablePrint[] {
  const frame = activeCall(stack, entry)
  const writes = storePrints(entry)
  const written = new Set((entry.stores ?? []).map((store) => store.name))
  for (const name of written) frame.seen.set(name, true)
  const shown = [...writes]
  // A callee can change the bytes without a store in this function.
  for (const variable of vars) {
    const previous = frame.seen.get(variable.name)
    if (previous === true || previous === variable.value) continue
    if (previous === undefined && isBlankContainer(variable)) continue
    frame.seen.set(variable.name, variable.value)
    // The slot is not live yet. Remember the bytes so a later change can move.
    if (beforeDeclaration(variable, entry.line)) continue
    if (previous === undefined) {
      // The first sample is not a read of this line unless the line names it.
      if (sourceText !== undefined && !mentionsIdentifier(sourceText, variable.name)) continue
      shown.push(variable)
      continue
    }
    const target = frame.previous
    const targetEarly = target ? beforeDeclaration(variable, frame.previousLine ?? 0) : true
    if (target && !targetEarly) {
      const carried = traceVariableFromPrint(variable, 'read')
      target.vars.push(carried)
      const existing = target.variables.findIndex((item) => item.name === carried.name)
      if (existing < 0) target.variables.push(carried)
      else if (target.variables[existing]!.access !== 'write') target.variables[existing] = carried
      continue
    }
    shown.push(variable)
  }
  frame.opened = true
  return shown
}

function slotText(variable: VariablePrint): string {
  // Raw wasm slots keep the type. A DWARF name already says what the value is.
  if (variable.name.startsWith('local ') || variable.name.startsWith('global ')) {
    return `${variable.type} ${variable.value}`
  }
  return variable.value
}

function traceValueFromNode(node: ValueNode): TraceValue {
  if (node.kind === 'scalar') return scalarValue(node.text)
  if (node.kind === 'struct') {
    return structValue(node.fields.map((field) => ({
      name: field.name,
      value: traceValueFromNode(field.node),
    })))
  }
  return arrayValue(node.items.map(traceValueFromNode))
}

function traceVariableFromPrint(variable: VariablePrint, access: TraceVariable['access']): TraceVariable {
  return {
    name: variable.name,
    access,
    value: variable.node ? traceValueFromNode(variable.node) : scalarValue(slotText(variable)),
  }
}

/** Writes are stores, including a container image promoted to the end of the line. */
function lineVariables(
  shown: VariablePrint[],
  all: VariablePrint[],
  stores: TraceStorePrint[]
): { printed: TraceVariable[]; variables: TraceVariable[] } {
  const writeNames = new Set(stores.map(storePath))
  const printed = shown.map((variable) => (
    traceVariableFromPrint(variable, writeNames.has(variable.name) ? 'write' : 'read')
  ))
  const seen = new Set(printed.map((variable) => variable.name))
  const variables = printed.map((variable) => ({ ...variable }))
  for (const variable of all) {
    const structured = variable.node ? traceValueFromNode(variable.node) : undefined
    if (seen.has(variable.name)) {
      if (!structured) continue
      const row = variables.find((item) => item.name === variable.name)
      if (!row || formatTraceValue(structured) !== formatTraceValue(row.value)) continue
      row.value = structured
      continue
    }
    variables.push(traceVariableFromPrint(variable, 'read'))
    seen.add(variable.name)
  }
  return { printed, variables }
}

// A short list sits to the right of the code. A long one keeps its own lines.
const INLINE_LIMIT = 8
const INLINE_CHARS = 120

function inlineText(vars: TraceVariable[]): string | undefined {
  if (vars.length === 0 || vars.length > INLINE_LIMIT) return undefined
  const text = vars.map(formatTraceAssignment).join(', ')
  if (text.length > INLINE_CHARS) return undefined
  return text
}

interface TracePiece {
  kind: 'note' | 'trace'
  text: string
  sourceText?: string
  /** Variables of the existing text column. */
  vars: TraceVariable[]
  /** Writes plus reads. The text column uses `vars`. */
  variables: TraceVariable[]
  /** Names the source line reads without a value change. The text column skips them. */
  sourceReads?: string[]
  functionName?: string
  file?: string
  line?: number
  column?: number
}

export type TraceRow = TraceLine

function writePieces(lines: string[], pieces: TracePiece[]) {
  let column = 0
  for (const piece of pieces) {
    if (piece.kind === 'trace' && inlineText(piece.vars) !== undefined) {
      column = Math.max(column, piece.text.length)
    }
  }
  for (const piece of pieces) {
    if (piece.kind === 'note') {
      lines.push(piece.text)
      continue
    }
    const suffix = inlineText(piece.vars)
    if (suffix === undefined) {
      lines.push(piece.text)
      const indent = piece.text.match(/^ */)?.[0] ?? ''
      for (const variable of piece.vars) lines.push(`${indent}  ${formatTraceAssignment(variable)}`)
      continue
    }
    const gap = column - piece.text.length + 2
    lines.push(`${piece.text}${' '.repeat(gap)}${suffix}`)
  }
}

export function formatGlobalValue(global: TraceGlobalPrint): string {
  const index = `global ${global.globalIndex} = `
  if (global.wasmType === WASM_I32) return `${index}i32 ${signed32(global.bits)}`
  if (global.wasmType === WASM_I64) return `${index}i64 ${signed64(global.bits)}`
  if (global.wasmType === WASM_F32) return `${index}f32 ${float32(global.bits)}`
  if (global.wasmType === WASM_F64) return `${index}f64 ${float64(global.bits)}`
  return `${index}i64 ${signed64(global.bits)}`
}

function windowAnchor(input: ReportInput): number {
  const outcome = classifyOutcome(input)
  if (outcome === 'clean') return Math.max(0, input.frames.length - 1)
  return Math.max(0, input.state.index - 1)
}

function printedTrace(input: ReportInput): TraceReportEntry[] {
  const entries = (input.trace ?? []).filter((entry) => {
    if (!isSelectedFrame(input.traceFrames, entry.frameIndex)) return false
    if (!input.traceFiles || input.traceFiles.length === 0) return true
    return input.traceFiles.some((file) => sourceFileMatches(entry.file, file))
  })
  const limit = input.traceWindow
  if (limit === undefined) return entries
  const anchor = windowAnchor(input)
  const upTo = entries.filter((entry) => entry.frameIndex <= anchor)
  if (upTo.length <= limit) return upTo
  return upTo.slice(upTo.length - limit)
}

interface RenderedTrace {
  timeline: string[]
  rows: Map<number, TraceRow[]>
  textFor: (entry: TraceReportEntry) => string
  variablesFor: (entry: TraceReportEntry) => VariablePrint[]
}

export function traceRowsForFrame(input: ReportInput, frameIndex: number): TraceRow[] {
  const rendered = renderTrace({
    ...input,
    traceFrames: new Set([frameIndex]),
    traceWindow: undefined,
  })
  return rendered.rows.get(frameIndex) ?? []
}

/** One row list per frame, from a single pass over the trace. */
export function traceRowsByFrame(input: ReportInput): TraceRow[][] {
  const rendered = renderTrace({
    ...input,
    traceFrames: undefined,
    traceWindow: undefined,
  })
  const rows: TraceRow[][] = input.frames.map(() => [])
  for (const [frame, list] of rendered.rows) {
    if (frame >= 0 && frame < rows.length) rows[frame] = list
  }
  return rows
}

function renderTrace(input: ReportInput): RenderedTrace {
  const printed = printedTrace(input)
  const sources = input.sources ?? new SourceIndex()
  const width = sourceWidth(printed.flatMap((entry) => {
    return sources.lookup(entry.file, entry.line) ? [entry.line] : []
  }))
  const texts = new Map<TraceReportEntry, string>()
  const variables = new Map<TraceReportEntry, VariablePrint[]>()
  const lines: string[] = []
  const rows = new Map<number, TraceRow[]>()
  const run = { absolute: undefined as string | undefined }
  const calls: CallStack = { frameIndex: Number.NaN, frames: [] }
  let pieces: TracePiece[] = []

  const flush = (frameIndex?: number) => {
    if (frameIndex !== undefined) {
      const list: TraceRow[] = []
      for (const piece of pieces) {
        if (piece.kind !== 'trace') continue
        // `variables` also keeps the untouched live set so a value can be
        // upgraded to a struct. The row shows the line's reads and writes.
        const shown = new Set(piece.vars.map((variable) => variable.name))
        for (const name of piece.sourceReads ?? []) shown.add(name)
        list.push({
          file: piece.file ?? '',
          line: piece.line ?? 0,
          column: piece.column ?? 0,
          functionName: piece.functionName ?? '',
          text: piece.sourceText ?? '',
          variables: piece.variables.filter((variable) => shown.has(variable.name)),
        })
      }
      rows.set(frameIndex, list)
    }
    writePieces(lines, pieces)
    pieces = []
    for (const frame of calls.frames) frame.previous = undefined
  }

  const emit = (entry: TraceReportEntry, indent: string) => {
    if (input.traceChanged) promoteContainerPosts(entry, input.dwarf)
    const frame = activeCall(calls, entry)
    const vars = variablePrints(entry, input.dwarf, !frame.opened)
    variables.set(entry, vars)
    const hit = sources.lookup(entry.file, entry.line)
    const shown = input.traceChanged ? changedFromStores(entry, vars, calls, hit?.text) : vars
    if (!input.traceChanged) frame.opened = true
    const columns = lineVariables(shown, vars, entry.stores ?? [])
    const sourceReads: string[] = []
    if (input.traceChanged && hit?.text) {
      const printedNames = new Set(shown.map((item) => item.name))
      const storedNames = new Set((entry.stores ?? []).map((store) => store.name))
      for (const variable of vars) {
        if (printedNames.has(variable.name) || storedNames.has(variable.name)) continue
        if (beforeDeclaration(variable, entry.line)) continue
        if (!mentionsIdentifier(hit.text, variable.name)) continue
        sourceReads.push(variable.name)
      }
    }
    let piece: TracePiece
    const identity = {
      functionName: entry.functionName,
      file: entry.file,
      line: entry.line,
      column: entry.column,
      vars: columns.printed,
      variables: columns.variables,
      sourceReads,
    }
    if (!hit) {
      run.absolute = undefined
      const text = traceLine(entry)
      texts.set(entry, text)
      piece = { kind: 'trace', text: `${indent}${text}`, sourceText: '', ...identity }
    } else {
      if (run.absolute !== hit.absolute) {
        pieces.push({ kind: 'note', text: `${indent}source: ${hit.relative}`, vars: [], variables: [] })
        run.absolute = hit.absolute
      }
      const text = sourceCodeLine(entry.line, hit.text, width)
      texts.set(entry, text)
      // One space past `source:`, so the file note is the leftmost line.
      piece = { kind: 'trace', text: `${indent} ${text}`, sourceText: hit.text, ...identity }
    }
    // A later copy of this line adds nothing. Keep the earlier piece so a
    // following carry-back still lands on it.
    const previous = frame.previous
    const sameLine = input.traceChanged
      && entry.line > 0
      && previous !== undefined
      && pieces[pieces.length - 1] === previous
      && previous.functionName === entry.functionName
      && previous.file === entry.file
      && previous.line === entry.line
    if (sameLine && shown.length === 0) return
    if (sameLine && previous !== undefined && previous.vars.length === 0) pieces.pop()
    pieces.push(piece)
    frame.previous = piece
    frame.previousLine = entry.line
  }

  for (const entry of printed) {
    if (entry.frameIndex < 0) emit(entry, '')
  }
  flush()
  const windowed = input.traceWindow !== undefined
  const keptFrames = new Set(printed.map((entry) => entry.frameIndex))
  if (windowed) keptFrames.add(windowAnchor(input))
  input.frames.forEach((frame, index) => {
    if (windowed && !keptFrames.has(index)) return
    run.absolute = undefined
    lines.push(frameLine(index, frame))
    for (const entry of printed) {
      if (entry.frameIndex === index) emit(entry, '  ')
    }
    flush(index)
  })
  return {
    timeline: lines,
    rows,
    textFor: (entry) => texts.get(entry) ?? traceLine(entry),
    variablesFor: (entry) => variables.get(entry) ?? variablePrints(entry, input.dwarf),
  }
}

function traceSection(input: ReportInput): string[] {
  const entries = input.trace ?? []
  const printed = printedTrace(input).length
  const omitted = entries.length - printed
  const explicit = input.traceFrames && input.traceFrames !== 'default'
  const fileFilter = (input.traceFiles?.length ?? 0) > 0
  const windowed = input.traceWindow !== undefined
  if (!explicit && !fileFilter && !windowed) {
    return ['trace:', `printed: ${printed} block entries, omitted startup: ${omitted}`]
  }
  const parts = [input.traceSelectionLabel, windowed ? 'window' : undefined].filter((part) => part)
  const name = parts.length > 0 ? ` (${parts.join(', ')})` : ''
  return ['trace:', `printed: ${printed} block entries${name}, omitted: ${omitted}`]
}

export function formatReport(input: ReportInput): string {
  const outcome = classifyOutcome(input)
  const rendered = renderTrace(input)
  const lines = [
    ...headerLines(input.dump, input.frames),
    '',
    'timeline:',
    ...rendered.timeline,
    '',
    'messages:',
    ...reportMessages(input),
    '',
  ]
  if (input.trace) {
    lines.push(...traceSection(input))
    lines.push('')
  }

  if (outcome === 'clean') {
    lines.push('result: clean')
  } else if (outcome === 'replay-error') {
    const message = input.error?.message ?? input.state.lastError?.message ?? 'replay error'
    const at = Math.max(0, input.state.index - 1)
    lines.push('result: replay error')
    lines.push(`failed at frame: ${at}`)
    lines.push(`error: ${message}`)
  } else {
    const at = Math.max(0, input.state.index - 1)
    const frame = input.frames[at]
    lines.push('result: stopped')
    lines.push(`stopped at frame: ${at} ${frame?.typeName ?? ''}`)
    if (frame?.header.error) {
      lines.push(`error: ${String(frame.header.error)}`)
    }
  }

  lines.push(`expect matches: ${input.state.expectMatches}`)
  return lines.join('\n') + '\n'
}

export function formatReportJson(input: ReportInput): string {
  const outcome = classifyOutcome(input)
  const rendered = renderTrace(input)
  const at = input.state.index > 0 ? input.state.index - 1 : null
  const body = {
    outcome,
    exitCode: exitCodeFor(outcome),
    session: input.dump.session,
    snapshot: input.dump.anchor,
    codeBytes: input.dump.code.length,
    memoryBytes: input.dump.memory.length,
    frameCount: input.frames.length,
    bindingCount: input.dump.bindings.bindings.length,
    expectMatches: input.state.expectMatches,
    failedFrame: outcome === 'clean' ? null : at,
    error: input.error?.message
      ?? input.state.lastError?.message
      ?? (outcome === 'stopped' && at !== null
        ? String(input.frames[at]?.header.error ?? '')
        : null),
    timeline: rendered.timeline,
    messages: reportMessages(input),
    trace: input.trace ? printedTrace(input).map((entry) => ({
      frameIndex: entry.frameIndex,
      locId: entry.locId,
      functionName: entry.functionName,
      blockName: entry.blockName,
      instructionOffset: entry.instructionOffset,
      file: entry.file ?? '',
      line: entry.line ?? 0,
      column: entry.column ?? 0,
      manaUsed: entry.manaUsed,
      text: rendered.textFor(entry),
      locals: (entry.locals ?? []).map((local) => ({
        index: local.localIndex,
        type: local.wasmType ?? null,
        bits: (local.bits & ((1n << 64n) - 1n)).toString(),
        text: formatLocalValue(local),
      })),
      globals: (entry.globals ?? []).map((global) => ({
        index: global.globalIndex,
        type: global.wasmType ?? null,
        bits: (global.bits & ((1n << 64n) - 1n)).toString(),
        text: formatGlobalValue(global),
      })),
      variables: rendered.variablesFor(entry).map((variable) => ({
        name: variable.name,
        type: variable.type,
        value: variable.value,
      })),
      stores: (entry.stores ?? []).map((store) => ({
        name: store.name,
        fieldPath: store.fieldPath,
        value: store.value,
      })),
    })) : null,
  }
  return JSON.stringify(body, null, 2) + '\n'
}
