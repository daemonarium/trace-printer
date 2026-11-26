import {
  readTraceLocalMap,
  readTraceLocMap,
  ReplayRuntime,
  type RecordingDump,
  type ReplayOptions,
} from '@daemonarium/replay/browser'
import { memoryPlanFor, readDwarf } from './dwarfReader.js'
import { SourceIndex } from './sourceIndex.js'
import { traceRowsByFrame, traceRowsForFrame, type TraceRow } from './report.js'
import { attachTraceValues, joinTrace } from './traceValues.js'
import type { TraceFault } from './derivedView.js'
import type { TraceLine } from './traceFormat.js'

export type { TraceRow }
export type { TraceAccess, TraceField, TraceLine, TraceValue, TraceValueKind, TraceVariable } from './traceFormat.js'
export { arrayValue, formatTraceAssignment, formatTraceValue, scalarValue, structValue } from './traceFormat.js'
export type { AnnotatedRead, DerivedRecording, StateField, StateSample, TraceFault } from './derivedView.js'
export {
  rpcValueToTraceValue,
  splitStateSamples,
  stateFieldFromRead,
  stateSamplesFromReads,
  traceRowsForSegment,
} from './derivedView.js'

const TRACE = { module: 'waos', name: 'waos_trace' }
const TRACE_LOCAL = { module: 'waos', name: 'waos_trace_local' }
const TRACE_GLOBAL = { module: 'waos', name: 'waos_trace_global' }
const TRACE_STORE = { module: 'waos', name: 'waos_trace_store' }

function tracedOptions(dump: RecordingDump, recordTrace: boolean): ReplayOptions | undefined {
  if (!readTraceLocMap(dump.code)) return undefined
  return {
    trace: TRACE,
    traceLocal: TRACE_LOCAL,
    traceGlobal: TRACE_GLOBAL,
    traceStore: TRACE_STORE,
    recordTrace,
  }
}

/** Link trace imports and drop the log. Empty when the module has no loc map. */
export function traceLinkOptions(dump: RecordingDump): ReplayOptions {
  return tracedOptions(dump, false) ?? {}
}

export type TraceSourceLoader = (file: string) => Promise<string | undefined>

function baseName(file: string): string {
  const parts = file.split(/[/\\]/)
  return parts[parts.length - 1] ?? file
}

function sourceKnown(files: ReadonlyMap<string, string>, file: string): boolean {
  if (!file) return true
  if (files.has(file)) return true
  const name = baseName(file)
  return name !== file && files.has(name)
}

/** Fill paths from this frame that the bundled map does not already name. */
async function withLoadedSources(
  entries: { file: string }[],
  sourceFiles: ReadonlyMap<string, string>,
  loadSource: TraceSourceLoader | undefined
): Promise<Map<string, string>> {
  const files = new Map(sourceFiles)
  if (!loadSource) return files
  const wanted = new Set<string>()
  for (const entry of entries) {
    if (!sourceKnown(files, entry.file)) wanted.add(entry.file)
  }
  for (const file of wanted) {
    try {
      const text = await loadSource(file)
      if (text !== undefined) files.set(file, text)
    } catch {
      // A missing file leaves the line number without source text.
    }
  }
  return files
}

interface TracedReplay {
  copy: ReplayRuntime
  entries: ReturnType<typeof joinTrace>
  dwarf: ReturnType<typeof readDwarf>
  target: number
}

/**
 * Replay a copy up to `atIndex`. A fault keeps the lines recorded so far.
 * The caller's runtime is left untouched. Empty when the module has no loc map.
 */
async function replayTraced(runtime: ReplayRuntime, atIndex: number): Promise<TracedReplay | null> {
  const code = runtime.dump.code
  const locMap = readTraceLocMap(code)
  if (!locMap) return null
  const dwarf = readDwarf(code)
  const localMap = readTraceLocalMap(code)
  const memoryPlan = dwarf ? memoryPlanFor(dwarf, locMap.entries) : undefined
  const copy = await ReplayRuntime.create(runtime.dump, {
    trace: TRACE,
    traceLocal: TRACE_LOCAL,
    traceGlobal: TRACE_GLOBAL,
    traceStore: TRACE_STORE,
    memoryPlan,
    recordTrace: true,
  })
  const target = Math.max(0, Math.min(Math.floor(atIndex), copy.frames.length))
  await copy.seek(target)
  const entries = joinTrace(copy.host.traceLog, locMap)
  attachTraceValues(
    entries,
    copy.host.traceLog,
    copy.host.localLog,
    localMap?.locals ?? [],
    copy.host.globalLog,
    [],
    copy.host.memoryLog,
    copy.host.storeLog,
    dwarf,
    memoryPlan
  )
  return { copy, entries, dwarf, target }
}

const FAULT_FRAMES = new Set(['process_error_event', 'process_killed_event'])

function lastSourceRow(rows: readonly TraceLine[] | undefined): TraceLine | null {
  if (!rows) return null
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row && row.line > 0) return row
  }
  return null
}

export interface RecordingTrace {
  rowsByFrame: TraceLine[][]
  fault: TraceFault | null
}

/**
 * The recording's stopping point. A wasm trap wins. Otherwise a lifecycle
 * frame with an error string is the fault. A clean run has none.
 */
export function traceFault(
  state: { index: number; lastError?: { message: string } },
  frames: readonly { typeName: string; header: { error?: unknown } }[],
  rowsByFrame: readonly (readonly TraceLine[])[],
): TraceFault | null {
  if (state.lastError) {
    const frameIndex = Math.max(0, state.index - 1)
    return {
      frameIndex,
      message: state.lastError.message,
      row: lastSourceRow(rowsByFrame[frameIndex]),
    }
  }
  const frameIndex = state.index - 1
  const frame = frameIndex >= 0 ? frames[frameIndex] : undefined
  if (!frame || !FAULT_FRAMES.has(frame.typeName)) return null
  const raw = frame.header.error
  const message = typeof raw === 'string' ? raw : raw == null ? '' : String(raw)
  if (!message) return null
  return {
    frameIndex,
    message,
    row: lastSourceRow(rowsByFrame[frameIndex]),
  }
}

function tracedReport(replay: TracedReplay, files: Map<string, string>) {
  return {
    dump: replay.copy.dump,
    frames: replay.copy.frames,
    state: replay.copy.state,
    trace: replay.entries,
    dwarf: replay.dwarf,
    traceChanged: true,
    sources: new SourceIndex(files),
  }
}

/**
 * Replay a copy up to `atIndex` and return the changed lines of the frame
 * that just ran. The caller's runtime is left untouched.
 */
export async function messageTraceRows(
  runtime: ReplayRuntime,
  atIndex: number,
  sourceFiles: ReadonlyMap<string, string> = new Map(),
  loadSource?: TraceSourceLoader
): Promise<TraceRow[]> {
  const replay = await replayTraced(runtime, atIndex)
  if (!replay) return []
  if (replay.copy.state.lastError || replay.copy.state.index !== replay.target) {
    throw new Error(replay.copy.state.lastError?.message ?? `stopped at frame ${replay.copy.state.index}`)
  }
  const frameIndex = replay.target - 1
  if (frameIndex < 0) return []
  const files = await withLoadedSources(replay.entries, sourceFiles, loadSource)
  return traceRowsForFrame(tracedReport(replay, files), frameIndex)
}

/**
 * Replay a copy through the recording and return the changed lines of every frame.
 * A fault keeps the frames that ran, plus the stopping line and its message.
 * The caller's runtime is left untouched.
 */
export async function recordingTraceRows(
  runtime: ReplayRuntime,
  sourceFiles: ReadonlyMap<string, string> = new Map(),
  loadSource?: TraceSourceLoader
): Promise<RecordingTrace> {
  const replay = await replayTraced(runtime, Number.POSITIVE_INFINITY)
  if (!replay) return { rowsByFrame: [], fault: null }
  const files = await withLoadedSources(replay.entries, sourceFiles, loadSource)
  const rowsByFrame = traceRowsByFrame(tracedReport(replay, files))
  return {
    rowsByFrame,
    fault: traceFault(replay.copy.state, replay.copy.frames, rowsByFrame),
  }
}
