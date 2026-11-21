import { num } from '@daemonarium/replay/browser'
import type { DecodedFrame } from '@daemonarium/replay'

export interface FrameSpec {
  raw: string
  from: number
  /** Inclusive end. Null means through the last monitor frame. */
  to: number | null
}

export interface TraceSelection {
  startup: boolean
  frames: FrameSpec[]
  requests: number[]
}

export type ResolvedTraceFrames = 'default' | Set<number>

export interface RequestLocator {
  direction: 'in' | 'out'
  socket: number
  frameIndices: number[]
  rpc?: { kind?: string; requestId?: string }
}

export function emptyTraceSelection(): TraceSelection {
  return { startup: false, frames: [], requests: [] }
}

export function isDefaultSelection(selection: TraceSelection): boolean {
  return !selection.startup && selection.frames.length === 0 && selection.requests.length === 0
}

function parseIndex(text: string): number {
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`frame ${text} is not a frame index`)
  }
  return Number(text)
}

export function parseFrameSpec(value: string): FrameSpec {
  const raw = value.trim()
  if (raw.length === 0 || raw === ':') {
    throw new Error('frame spec is empty')
  }
  const colon = raw.indexOf(':')
  if (colon === -1) {
    const index = parseIndex(raw)
    return { raw, from: index, to: index }
  }
  const left = raw.slice(0, colon)
  const right = raw.slice(colon + 1)
  const from = left.length === 0 ? 0 : parseIndex(left)
  const to = right.length === 0 ? null : parseIndex(right)
  if (to !== null && from > to) {
    throw new Error(`frame range ${raw} is backwards`)
  }
  return { raw, from, to }
}

export function parseRequestId(value: string): number {
  const text = value.startsWith('#') ? value.slice(1) : value
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`request ${value} is not a request id`)
  }
  return Number(text)
}

export function selectionLabel(selection: TraceSelection): string {
  const parts: string[] = []
  if (selection.startup) parts.push('startup')
  for (const frame of selection.frames) parts.push(`frame ${frame.raw}`)
  for (const request of selection.requests) parts.push(`request ${request}`)
  return parts.join(', ')
}

function expandFrameSpec(spec: FrameSpec, frameCount: number): number[] {
  const last = frameCount - 1
  const to = spec.to === null ? last : spec.to
  if (frameCount === 0 || spec.from > last || to > last) {
    throw new Error(`frame ${spec.raw} is past the end (${frameCount} frames)`)
  }
  const indexes: number[] = []
  for (let index = spec.from; index <= to; index += 1) indexes.push(index)
  return indexes
}

function dataFrameForRequest(
  frames: DecodedFrame[],
  messages: readonly RequestLocator[],
  requestId: number
): number {
  const id = String(requestId)
  const inbound = messages.find((message) =>
    message.direction === 'in'
    && message.rpc?.kind === 'request'
    && message.rpc.requestId === id
  )
  if (!inbound || inbound.frameIndices.length === 0) {
    throw new Error(`unknown request ${requestId}`)
  }
  const copyAt = Math.min(...inbound.frameIndices)
  for (let index = copyAt + 1; index < frames.length; index += 1) {
    const frame = frames[index]
    if (!frame || frame.typeName !== 'process_data_event') continue
    if (num(frame.header.socket) !== inbound.socket) continue
    return index
  }
  throw new Error(`request ${requestId} has no process_data_event`)
}

export function resolveTraceFrames(
  selection: TraceSelection,
  frames: DecodedFrame[],
  messages: readonly RequestLocator[]
): ResolvedTraceFrames {
  if (isDefaultSelection(selection)) return 'default'
  const chosen = new Set<number>()
  if (selection.startup) chosen.add(-1)
  for (const spec of selection.frames) {
    for (const index of expandFrameSpec(spec, frames.length)) chosen.add(index)
  }
  for (const requestId of selection.requests) {
    chosen.add(dataFrameForRequest(frames, messages, requestId))
  }
  return chosen
}

export function isSelectedFrame(resolved: ResolvedTraceFrames | undefined, frameIndex: number): boolean {
  if (!resolved || resolved === 'default') return frameIndex >= 0
  return resolved.has(frameIndex)
}
