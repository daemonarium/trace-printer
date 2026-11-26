import { TypeKind, type TypeDescription, type TypeMember } from '@daemonarium/rpc'
import {
  arrayValue,
  scalarValue,
  structValue,
  type TraceField,
  type TraceLine,
  type TraceValue,
} from './traceFormat.js'

/**
 * One recording's replay results. Fields are flat members: uint32, string,
 * a string enum, arrays, and the existing trace_line / trace_value objects.
 * No codec is built here.
 */
/** Why a recording stopped, and the last source line of that frame. */
export interface TraceFault {
  frameIndex: number
  message: string
  row: TraceLine | null
}

export interface DerivedRecording {
  tracesByFrame: TraceLine[][]
  fault: TraceFault | null
  samples: StateSample[]
}

export interface StateSample {
  kind: 'initial' | 'message'
  socket: number
  messageId: number
  fields: StateField[]
}

export interface StateField {
  name: string
  typeName: string
  error: string
  value: TraceValue
}

/** Lines recorded from firstFrame through lastFrame, in frame order. */
export function traceRowsForSegment(
  tracesByFrame: readonly (readonly TraceLine[])[],
  firstFrame: number,
  lastFrame: number
): TraceLine[] {
  const rows: TraceLine[] = []
  const start = Math.max(0, Math.floor(firstFrame))
  const end = Math.min(tracesByFrame.length - 1, Math.floor(lastFrame))
  for (let frame = start; frame <= end; frame++) {
    const part = tracesByFrame[frame]
    if (part) rows.push(...part)
  }
  return rows
}

export interface AnnotatedRead {
  name: string
  value?: unknown
  error?: string
}

function membersOf(type: TypeDescription): TypeMember[] {
  const members: TypeMember[] = []
  for (const base of type.bases ?? []) members.push(...membersOf(base))
  members.push(...(type.members ?? []))
  return members
}

function hexBytes(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0')
  return text
}

function scalarText(value: unknown, type: TypeDescription | null): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'bigint') {
    if (type?.kind === TypeKind.Enum) {
      const member = type.enumMembers.find((item) => item.value === Number(value))
      if (member) return member.name
    }
    return String(value)
  }
  if (value instanceof Uint8Array) return hexBytes(value)
  return String(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof Map)
}

function mapEntries(value: unknown): { key: unknown; item: unknown }[] {
  if (value instanceof Map) {
    const entries: { key: unknown; item: unknown }[] = []
    for (const [key, item] of value) entries.push({ key, item })
    return entries
  }
  if (!isRecord(value)) return []
  return Object.keys(value)
    .filter((key) => key !== '_type')
    .map((key) => ({ key, item: value[key] }))
}

/** A decoded RPC value as the same tree a trace variable already uses. */
export function rpcValueToTraceValue(value: unknown, type: TypeDescription | null | undefined): TraceValue {
  const described = type ?? null
  if (value instanceof Uint8Array || described?.kind === TypeKind.Binary) {
    return scalarValue(value instanceof Uint8Array ? hexBytes(value) : '')
  }
  if (described?.kind === TypeKind.Void) return scalarValue('')
  if (described?.kind === TypeKind.Array || (described === null && Array.isArray(value))) {
    const items = Array.isArray(value) ? value : []
    return arrayValue(items.map((item) => rpcValueToTraceValue(item, described?.item ?? null)))
  }
  if (described?.kind === TypeKind.Map || value instanceof Map) {
    return arrayValue(mapEntries(value).map((entry) => structValue([
      { name: 'key', value: rpcValueToTraceValue(entry.key, described?.key ?? null) },
      { name: 'value', value: rpcValueToTraceValue(entry.item, described?.item ?? null) },
    ])))
  }
  if (described?.kind === TypeKind.Pointer) {
    if (value === null || value === undefined) return scalarValue('')
    return rpcValueToTraceValue(value, described.item ?? null)
  }
  if (
    described &&
    (described.kind === TypeKind.Object ||
      described.kind === TypeKind.Message ||
      described.kind === TypeKind.Exception ||
      described.kind === TypeKind.DynamicObject)
  ) {
    const record = isRecord(value) ? value : {}
    const fields: TraceField[] = membersOf(described).map((member) => ({
      name: member.name,
      value: rpcValueToTraceValue(record[member.name], member.type),
    }))
    return structValue(fields)
  }
  if (described === null && isRecord(value)) {
    const fields: TraceField[] = Object.keys(value)
      .filter((name) => name !== '_type')
      .map((name) => ({
        name,
        value: rpcValueToTraceValue(value[name], null),
      }))
    return structValue(fields)
  }
  return scalarValue(scalarText(value, described))
}

export function stateFieldFromRead(
  read: AnnotatedRead,
  returnType: TypeDescription | null | undefined
): StateField {
  const failed = read.error !== undefined && read.error !== ''
  const type = !failed && returnType && returnType.kind !== TypeKind.Void ? returnType : null
  return {
    name: read.name,
    typeName: type?.name ?? '',
    error: read.error ?? '',
    value: failed ? scalarValue('') : rpcValueToTraceValue(read.value, type),
  }
}

export function stateSamplesFromReads(
  initial: ReadonlyMap<number, readonly AnnotatedRead[]>,
  messages: readonly { id: number; socket: number }[],
  byMessage: ReadonlyMap<number, readonly AnnotatedRead[]>,
  returnTypeAt: (socket: number, name: string) => TypeDescription | null | undefined
): StateSample[] {
  const samples: StateSample[] = []
  for (const socket of [...initial.keys()].sort((a, b) => a - b)) {
    const reads = initial.get(socket) ?? []
    samples.push({
      kind: 'initial',
      socket,
      messageId: 0,
      fields: reads.map((read) => stateFieldFromRead(read, returnTypeAt(socket, read.name))),
    })
  }
  for (const message of messages) {
    const reads = byMessage.get(message.id)
    if (!reads) continue
    samples.push({
      kind: 'message',
      socket: message.socket,
      messageId: message.id,
      fields: reads.map((read) => stateFieldFromRead(read, returnTypeAt(message.socket, read.name))),
    })
  }
  return samples
}

export function splitStateSamples(samples: readonly StateSample[]): {
  initial: Record<number, StateField[]>
  byMessage: Record<number, StateField[]>
} {
  const initial: Record<number, StateField[]> = {}
  const byMessage: Record<number, StateField[]> = {}
  for (const sample of samples) {
    if (sample.kind === 'initial') initial[sample.socket] = sample.fields
    else byMessage[sample.messageId] = sample.fields
  }
  return { initial, byMessage }
}
