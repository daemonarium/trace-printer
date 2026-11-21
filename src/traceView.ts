import {
  readTraceLocalMap,
  readTraceLocMap,
  ReplayRuntime,
  type RecordingDump,
  type ReplayOptions,
} from '@daemonarium/replay/browser'
import { memoryPlanFor, readDwarf } from './dwarfReader.js'
import { SourceIndex } from './sourceIndex.js'
import { traceRowsForFrame, type TraceRow } from './report.js'
import { attachTraceValues, joinTrace } from './traceValues.js'

export type { TraceRow }
export type { TraceAccess, TraceField, TraceLine, TraceValue, TraceValueKind, TraceVariable } from './traceFormat.js'
export { formatTraceAssignment, formatTraceValue } from './traceFormat.js'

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
  const code = runtime.dump.code
  const locMap = readTraceLocMap(code)
  if (!locMap) return []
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
  if (copy.state.lastError || copy.state.index !== target) {
    throw new Error(copy.state.lastError?.message ?? `stopped at frame ${copy.state.index}`)
  }
  const frameIndex = target - 1
  if (frameIndex < 0) return []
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
  const files = await withLoadedSources(entries, sourceFiles, loadSource)
  return traceRowsForFrame({
    dump: copy.dump,
    frames: copy.frames,
    state: copy.state,
    trace: entries,
    dwarf,
    traceChanged: true,
    sources: new SourceIndex(files),
  }, frameIndex)
}
