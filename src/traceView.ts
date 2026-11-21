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

/**
 * Replay a copy up to `atIndex` and return the changed lines of the frame
 * that just ran. The caller's runtime is left untouched.
 */
export async function messageTraceRows(
  runtime: ReplayRuntime,
  atIndex: number,
  sourceFiles: ReadonlyMap<string, string> = new Map()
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
  return traceRowsForFrame({
    dump: copy.dump,
    frames: copy.frames,
    state: copy.state,
    trace: entries,
    dwarf,
    traceChanged: true,
    sources: new SourceIndex(sourceFiles),
  }, frameIndex)
}
