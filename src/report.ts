import {
  buildMessageStream,
  enrichRpcMessages,
  formatPreviewValue,
  num,
} from '@daemonarium/replay'
import type {
  DecodedFrame,
  EnrichedStreamMessage,
  RecordingDump,
  ReplayState,
} from '@daemonarium/replay'

export type ReplayOutcome = 'clean' | 'replay-error' | 'stopped'

const LIFECYCLE = new Set(['process_error_event', 'process_killed_event'])

export interface ReportInput {
  dump: RecordingDump
  frames: DecodedFrame[]
  state: Pick<ReplayState, 'index' | 'expectMatches' | 'stopped' | 'lastError'>
  error?: { message: string }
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

export function formatReport(input: ReportInput): string {
  const outcome = classifyOutcome(input)
  const lines = [
    ...headerLines(input.dump, input.frames),
    '',
    'timeline:',
    ...input.frames.map((frame, index) => frameLine(index, frame)),
    '',
    'messages:',
    ...reportMessages(input),
    '',
  ]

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
    timeline: input.frames.map((frame, index) => frameLine(index, frame)),
    messages: reportMessages(input),
  }
  return JSON.stringify(body, null, 2) + '\n'
}
