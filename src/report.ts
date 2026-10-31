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
import { SourceIndex, sourceCodeLine, sourceWidth } from './sourceLines.js'
import { isSelectedFrame, type ResolvedTraceFrames } from './traceSelection.js'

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
}

export interface ReportInput {
  dump: RecordingDump
  frames: DecodedFrame[]
  state: Pick<ReplayState, 'index' | 'expectMatches' | 'stopped' | 'lastError'>
  error?: { message: string }
  trace?: TraceReportEntry[]
  /** Resolved print set. Omitted or 'default' keeps every frameIndex >= 0. */
  traceFrames?: ResolvedTraceFrames
  /** Present when an explicit selector replaced the default. */
  traceSelectionLabel?: string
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

function sourceSuffix(entry: TraceReportEntry): string {
  if (!entry.line) return ''
  const file = entry.file ?? ''
  if (!file) return ''
  const base = file.replace(/^.*[/\\]/, '')
  if (!base) return ''
  return ` ${base}:${entry.line}`
}

export function traceLine(entry: TraceReportEntry): string {
  const fn = entry.functionName.length > 0 ? entry.functionName : '?'
  const block = entry.blockName.length > 0 ? entry.blockName : `#${entry.instructionOffset}`
  return `trace: fn=${fn} block=${block}${sourceSuffix(entry)}`
}

function printedTrace(entries: TraceReportEntry[], frames: ResolvedTraceFrames | undefined): TraceReportEntry[] {
  return entries.filter((entry) => isSelectedFrame(frames, entry.frameIndex))
}

interface RenderedTrace {
  timeline: string[]
  textFor: (entry: TraceReportEntry) => string
}

function renderTrace(input: ReportInput): RenderedTrace {
  const printed = printedTrace(input.trace ?? [], input.traceFrames)
  const sources = new SourceIndex()
  const width = sourceWidth(printed.flatMap((entry) => {
    return sources.lookup(entry.file, entry.line) ? [entry.line] : []
  }))
  const texts = new Map<TraceReportEntry, string>()
  const lines: string[] = []
  const run = { absolute: undefined as string | undefined }

  const emit = (entry: TraceReportEntry, indent: string) => {
    const hit = sources.lookup(entry.file, entry.line)
    if (!hit) {
      run.absolute = undefined
      const text = traceLine(entry)
      texts.set(entry, text)
      lines.push(`${indent}${text}`)
      return
    }
    if (run.absolute !== hit.absolute) {
      lines.push(`${indent}source: ${hit.relative}`)
      run.absolute = hit.absolute
    }
    const text = sourceCodeLine(entry.line, hit.text, width)
    texts.set(entry, text)
    lines.push(`${indent}${text}`)
  }

  for (const entry of printed) {
    if (entry.frameIndex < 0) emit(entry, '')
  }
  input.frames.forEach((frame, index) => {
    run.absolute = undefined
    lines.push(frameLine(index, frame))
    for (const entry of printed) {
      if (entry.frameIndex === index) emit(entry, '  ')
    }
  })
  return {
    timeline: lines,
    textFor: (entry) => texts.get(entry) ?? traceLine(entry),
  }
}

function traceSection(input: ReportInput): string[] {
  const entries = input.trace ?? []
  const printed = printedTrace(entries, input.traceFrames).length
  const omitted = entries.length - printed
  const explicit = input.traceFrames && input.traceFrames !== 'default'
  if (!explicit) {
    return ['trace:', `printed: ${printed} block entries, omitted startup: ${omitted}`]
  }
  const name = input.traceSelectionLabel ? ` (${input.traceSelectionLabel})` : ''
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
    trace: input.trace ? printedTrace(input.trace, input.traceFrames).map((entry) => ({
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
    })) : null,
  }
  return JSON.stringify(body, null, 2) + '\n'
}
