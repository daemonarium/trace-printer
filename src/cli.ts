#!/usr/bin/env tsx
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildMessageStream,
  enrichRpcMessages,
  loadRecordingBundle,
  loadSessionDir,
  loadTypeRegistryFromBytes,
  type RecordingDump,
  containerSpan,
  frameBaseFromLogs,
  readTraceLocMap,
  readTraceLocalMap,
  readTraceGlobalMap,
  ReplayError,
  ReplayRuntime,
  type MemoryPlanSite,
  type TraceGlobalEvent,
  type TraceLocMap,
  type TraceLocalEvent,
  type TraceLocalSlot,
  type TraceLogEntry,
  type TraceMemoryEvent,
  type TraceStoreEvent,
} from '@daemonarium/replay'
import { CliUsageError, defaultRegistryPath, parseArgs, usage } from './args.js'
import {
  applyExpands,
  containerOf,
  findSubprogram,
  memoryPlanFor,
  pointeeType,
  pointerFollowBytes,
  readDwarf,
  resolveField,
  typeByteSize,
  type DwarfInfo,
} from './dwarfReader.js'
import { instrumentTrace } from './instrument.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
  renderContainer,
  renderStoredBits,
  type TraceGlobalPrint,
  type TraceLocalPrint,
  type TraceMemoryPrint,
  type TraceReportEntry,
  type TraceStorePrint,
} from './report.js'
import {
  isDefaultSelection,
  resolveTraceFrames,
  selectionLabel,
  type ResolvedTraceFrames,
} from './traceSelection.js'

function joinTrace(log: TraceLogEntry[], map: TraceLocMap | undefined): TraceReportEntry[] {
  const byId = new Map((map?.entries ?? []).map((entry) => [entry.locId, entry]))
  return log.map((item) => {
    const loc = byId.get(item.locId)
    return {
      frameIndex: item.frameIndex,
      locId: item.locId,
      functionName: loc?.functionName ?? '',
      blockName: loc?.blockName ?? '',
      instructionOffset: loc?.instructionOffset ?? 0,
      file: loc?.file ?? '',
      line: loc?.line ?? 0,
      column: loc?.column ?? 0,
      manaUsed: item.manaUsed,
    }
  })
}

export function attachTraceValues(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  localLog: TraceLocalEvent[],
  slots: TraceLocalSlot[],
  globalLog: TraceGlobalEvent[] = [],
  globalSlots: { globalIndex: number; wasmType: number }[] = [],
  memoryLog: TraceMemoryEvent[] = [],
  storeLog: TraceStoreEvent[] = [],
  dwarf?: DwarfInfo,
  memoryPlan?: Map<number, MemoryPlanSite>
): void {
  attachLocals(entries, traceLog, localLog, slots)
  attachGlobals(entries, traceLog, globalLog, globalSlots)
  attachMemory(entries, traceLog, memoryLog)
  if (dwarf && memoryPlan && storeLog.length > 0) {
    attachStores(entries, traceLog, storeLog, dwarf, memoryPlan, localLog, globalLog, memoryLog)
  }
}

function attachLocals(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  localLog: TraceLocalEvent[],
  slots: TraceLocalSlot[]
): void {
  const types = new Map(slots.map((slot) => [`${slot.functionName}:${slot.localIndex}`, slot.wasmType]))
  const buckets: TraceLocalPrint[][] = entries.map(() => [])
  let traceAt = 0
  for (const local of localLog) {
    while (traceAt + 1 < traceLog.length && traceLog[traceAt + 1]!.seq <= local.seq) traceAt += 1
    const current = traceLog[traceAt]
    let index = -1
    if (current && current.seq <= local.seq && current.locId === local.locId && current.frameIndex === local.frameIndex) {
      index = traceAt
    } else {
      const nextAt = current && current.seq <= local.seq ? traceAt + 1 : traceAt
      const upcoming = traceLog[nextAt]
      if (upcoming && upcoming.seq > local.seq && upcoming.locId === local.locId && upcoming.frameIndex === local.frameIndex) {
        index = nextAt
      }
    }
    if (index < 0) continue
    const entry = entries[index]
    if (!entry) continue
    buckets[index]!.push({
      localIndex: local.localIndex,
      wasmType: types.get(`${entry.functionName}:${local.localIndex}`),
      bits: local.bits,
    })
  }
  entries.forEach((entry, index) => {
    const locals = buckets[index] ?? []
    if (locals.length > 0) entry.locals = locals
  })
}

function attachGlobals(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  globalLog: TraceGlobalEvent[],
  slots: { globalIndex: number; wasmType: number }[]
): void {
  const types = new Map(slots.map((slot) => [slot.globalIndex, slot.wasmType]))
  const buckets: TraceGlobalPrint[][] = entries.map(() => [])
  let traceAt = 0
  for (const global of globalLog) {
    while (traceAt + 1 < traceLog.length && traceLog[traceAt + 1]!.seq <= global.seq) traceAt += 1
    const current = traceLog[traceAt]
    let index = -1
    if (current && current.seq <= global.seq && current.locId === global.locId && current.frameIndex === global.frameIndex) {
      index = traceAt
    } else {
      const nextAt = current && current.seq <= global.seq ? traceAt + 1 : traceAt
      const upcoming = traceLog[nextAt]
      if (upcoming && upcoming.seq > global.seq && upcoming.locId === global.locId && upcoming.frameIndex === global.frameIndex) {
        index = nextAt
      }
    }
    if (index < 0) continue
    buckets[index]!.push({
      globalIndex: global.globalIndex,
      wasmType: types.get(global.globalIndex),
      bits: global.bits,
    })
  }
  entries.forEach((entry, index) => {
    const globals = buckets[index] ?? []
    if (globals.length > 0) entry.globals = globals
  })
}

function traceIndexFor(
  traceLog: TraceLogEntry[],
  traceAt: number,
  event: { seq: number; locId: number; frameIndex: number }
): { index: number; traceAt: number } {
  let cursor = traceAt
  while (cursor + 1 < traceLog.length && traceLog[cursor + 1]!.seq <= event.seq) cursor += 1
  const current = traceLog[cursor]
  if (current && current.seq <= event.seq && current.locId === event.locId && current.frameIndex === event.frameIndex) {
    return { index: cursor, traceAt: cursor }
  }
  const nextAt = current && current.seq <= event.seq ? cursor + 1 : cursor
  const upcoming = traceLog[nextAt]
  if (upcoming && upcoming.seq > event.seq && upcoming.locId === event.locId && upcoming.frameIndex === event.frameIndex) {
    return { index: nextAt, traceAt: cursor }
  }
  return { index: -1, traceAt: cursor }
}

function slotBytes(
  memoryLog: TraceMemoryEvent[],
  frameIndex: number,
  locIds: Set<number>,
  offset: number,
  seq: number
): Uint8Array | undefined {
  let bytes: Uint8Array | undefined
  for (const event of memoryLog) {
    if (event.seq > seq) break
    if (event.post) continue
    if (event.frameIndex !== frameIndex || event.offset !== offset || !locIds.has(event.locId)) continue
    bytes = event.bytes
  }
  return bytes
}

function pointerAddress(
  memoryLog: TraceMemoryEvent[],
  frameIndex: number,
  locIds: Set<number>,
  offset: number,
  seq: number
): number | undefined {
  const bytes = slotBytes(memoryLog, frameIndex, locIds, offset, seq)
  if (!bytes || bytes.length < 4) return undefined
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
}

function oneByteBasePointer(info: DwarfInfo, typeRef: number): boolean {
  const pointee = pointeeType(info, typeRef)
  if (pointee === undefined || typeByteSize(info, pointee) !== 1) return false
  let ref = pointee
  const seen = new Set<number>()
  while (!seen.has(ref)) {
    seen.add(ref)
    const type = info.types.get(ref)
    if (!type) return false
    if (type.kind === 'typedef') {
      ref = type.type
      continue
    }
    return type.kind === 'base'
  }
  return false
}

function describeStore(
  entry: TraceReportEntry,
  store: TraceStoreEvent,
  dwarf: DwarfInfo,
  memoryPlan: Map<number, MemoryPlanSite>,
  localLog: TraceLocalEvent[],
  globalLog: TraceGlobalEvent[],
  memoryLog: TraceMemoryEvent[]
): TraceStorePrint | undefined {
  const sub = findSubprogram(dwarf, entry.functionName)
  const site = memoryPlan.get(store.locId)
  if (!sub || !site) return undefined
  const base = frameBaseFromLogs(site, store.seq, store.frameIndex, localLog, globalLog)
  if (base === undefined) return undefined
  const locIds = new Set(site.locIds)
  for (const variable of sub.vars) {
    if (variable.loc.kind !== 'fbreg') continue
    const byteSize = typeByteSize(dwarf, variable.type)
    const start = base + variable.loc.offset
    const container = containerOf(dwarf, variable.type)
    if (container && store.image) {
      const inObject = byteSize > 0 && store.addr >= start && store.addr < start + byteSize
      const object = slotBytes(memoryLog, store.frameIndex, locIds, variable.loc.offset, store.seq)
      const span = object ? containerSpan(object, container.layout, container.elementSize) : undefined
      const inBuffer = !!span && store.addr >= span.addr && store.addr < span.addr + span.size
      if (inObject || inBuffer) {
        const value = renderContainer(dwarf, variable.type, store.image, store.truncated, undefined, undefined, store.elements)
        if (value !== undefined) return { name: variable.name, fieldPath: [], value, slot: true, declLine: variable.declLine }
      }
    }
    let fieldOffset: number | undefined
    let typeRef = variable.type
    let slot = true
    if (byteSize > 0 && store.addr >= start && store.addr < start + byteSize) {
      fieldOffset = store.addr - start
    } else if (pointerFollowBytes(dwarf, variable.type) > 0) {
      slot = false
      const pointee = pointerAddress(memoryLog, store.frameIndex, locIds, variable.loc.offset, store.seq)
      const follow = pointerFollowBytes(dwarf, variable.type)
      const pointeeTypeRef = pointeeType(dwarf, variable.type)
      if (pointee !== undefined && pointeeTypeRef !== undefined && store.addr >= pointee && store.addr < pointee + follow) {
        fieldOffset = store.addr - pointee
        typeRef = pointeeTypeRef
      }
    }
    if (fieldOffset === undefined) continue
    const field = resolveField(dwarf, typeRef, fieldOffset)
    if (!field) continue
    const follow = slot && oneByteBasePointer(dwarf, variable.type) ? undefined : store.follow
    return {
      name: variable.name,
      fieldPath: field.path,
      value: renderStoredBits(dwarf, field.typeRef, store.bits, store.size, follow),
      slot,
      declLine: variable.declLine,
    }
  }
  return undefined
}

/** First file a function is traced in. Later line-table smears stay in other files. */
function homeFiles(entries: TraceReportEntry[]): Map<string, string> {
  const home = new Map<string, string>()
  for (const entry of entries) {
    if (!entry.functionName || !entry.file || home.has(entry.functionName)) continue
    home.set(entry.functionName, entry.file)
  }
  return home
}

/**
 * A store whose loc points at a smeared header line belongs on the preceding
 * trace of that call in the function's own file.
 */
function storeEntryIndex(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  index: number,
  storeSeq: number,
  home: Map<string, string>,
  declLine: number | undefined
): number {
  const entry = entries[index]
  if (!entry) return index
  const file = home.get(entry.functionName)
  if (!file || !entry.file || entry.file === file) return index
  let back = -1
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const prev = entries[cursor]
    const trace = traceLog[cursor]
    if (!prev || !trace || trace.seq > storeSeq) continue
    if (prev.frameIndex !== entry.frameIndex) break
    if (prev.functionName !== entry.functionName || prev.file !== file) continue
    back = cursor
    break
  }
  const backLine = back >= 0 ? entries[back]!.line : 0
  const tooEarly = declLine !== undefined && backLine > 0 && backLine < declLine
  if (back >= 0 && !tooEarly) return back
  if (declLine !== undefined) {
    for (let cursor = index + 1; cursor < entries.length; cursor++) {
      const next = entries[cursor]
      if (!next || next.frameIndex !== entry.frameIndex) break
      if (next.functionName !== entry.functionName) break
      if (next.file !== file) continue
      if (next.line === 0 || next.line >= declLine) return cursor
    }
  }
  return back >= 0 ? back : index
}

function attachStores(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  storeLog: TraceStoreEvent[],
  dwarf: DwarfInfo,
  memoryPlan: Map<number, MemoryPlanSite>,
  localLog: TraceLocalEvent[],
  globalLog: TraceGlobalEvent[],
  memoryLog: TraceMemoryEvent[]
): void {
  const buckets: TraceStorePrint[][] = entries.map(() => [])
  const home = homeFiles(entries)
  let traceAt = 0
  for (const store of storeLog) {
    const found = traceIndexFor(traceLog, traceAt, store)
    traceAt = found.traceAt
    if (found.index < 0) continue
    const described = entries[found.index]
    if (!described) continue
    const print = describeStore(described, store, dwarf, memoryPlan, localLog, globalLog, memoryLog)
    if (!print) continue
    const index = print.slot === false
      ? found.index
      : storeEntryIndex(entries, traceLog, found.index, store.seq, home, print.declLine)
    buckets[index]!.push(print)
  }
  entries.forEach((entry, index) => {
    const stores = buckets[index] ?? []
    if (stores.length > 0) entry.stores = stores
  })
}

function attachMemory(
  entries: TraceReportEntry[],
  traceLog: TraceLogEntry[],
  memoryLog: TraceMemoryEvent[]
): void {
  const buckets = new Map<string, TraceMemoryPrint[]>()
  for (const event of memoryLog) {
    const key = `${event.frameIndex}:${event.locId}:${event.seq}`
    const list = buckets.get(key) ?? []
    list.push({
      offset: event.offset,
      bytes: event.bytes,
      follow: event.follow,
      image: event.image,
      truncated: event.truncated,
      elements: event.elements,
      post: event.post,
      followed: event.followed,
      cycles: event.cycles,
      expandDepth: event.expandDepth,
    })
    buckets.set(key, list)
  }
  entries.forEach((entry, index) => {
    const trace = traceLog[index]
    if (!trace) return
    const found = buckets.get(`${entry.frameIndex}:${entry.locId}:${trace.seq}`)
    if (found && found.length > 0) entry.memory = found
  })
}

async function replayDump(
  dump: RecordingDump,
  args: ReturnType<typeof parseArgs>
): Promise<{ code: number; text: string }> {
  const originalCode = dump.code
  const dwarf: DwarfInfo | undefined = args.trace ? readDwarf(originalCode) : undefined
  const captureLocals = args.traceLocals || args.traceChanged || args.traceExpands.length > 0
  const captureStores = args.traceStores || args.traceChanged
  if (args.trace) {
    dump.code = instrumentTrace(originalCode, args.traceLines, captureLocals, args.traceGlobals, captureStores)
  }
  const locMap = args.trace ? readTraceLocMap(dump.code) : undefined
  const localMap = captureLocals ? readTraceLocalMap(dump.code) : undefined
  const globalMap = args.traceGlobals ? readTraceGlobalMap(dump.code) : undefined
  const memoryPlan = dwarf && locMap && (captureLocals || args.traceGlobals || captureStores)
    ? memoryPlanFor(dwarf, locMap.entries, args.traceDepth)
    : undefined
  if (dwarf && locMap && memoryPlan && args.traceExpands.length > 0) {
    const missed = applyExpands(dwarf, memoryPlan, locMap.entries, args.traceExpands)
    for (const expand of missed) {
      process.stderr.write(`trace-expand: no location for ${expand.file}:${expand.line} ${expand.name}\n`)
    }
  }

  const runtime = await ReplayRuntime.create(
    dump,
    args.trace
      ? {
        trace: { module: 'waos', name: 'waos_trace' },
        traceLocal: captureLocals
          ? { module: 'waos', name: 'waos_trace_local' }
          : undefined,
        traceGlobal: args.traceGlobals
          ? { module: 'waos', name: 'waos_trace_global' }
          : undefined,
        traceStore: captureStores
          ? { module: 'waos', name: 'waos_trace_store' }
          : undefined,
        memoryPlan,
      }
      : undefined
  )
  let error: ReplayError | undefined
  try {
    runtime.run()
  } catch (caught) {
    if (caught instanceof ReplayError) {
      error = caught
    } else {
      throw caught
    }
  }

  const trace = args.trace ? joinTrace(runtime.host.traceLog, locMap) : undefined
  if (trace && (captureLocals || args.traceGlobals || captureStores || runtime.host.memoryLog.length > 0)) {
    attachTraceValues(
      trace,
      runtime.host.traceLog,
      runtime.host.localLog,
      localMap?.locals ?? [],
      runtime.host.globalLog,
      globalMap?.globals ?? [],
      runtime.host.memoryLog,
      runtime.host.storeLog,
      dwarf,
      memoryPlan
    )
  }
  let traceFrames: ResolvedTraceFrames | undefined
  if (args.trace) {
    const messages = enrichRpcMessages(
      buildMessageStream(
        runtime.frames,
        dump.session.processId,
        dump.bindings,
        dump.registries
      ),
      dump.registries
    )
    try {
      traceFrames = resolveTraceFrames(args.traceSelection, runtime.frames, messages)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      process.stderr.write(message + '\n')
      return { code: 1, text: '' }
    }
  }

  const input = {
    dump,
    frames: runtime.frames,
    state: runtime.state,
    error,
    trace,
    dwarf,
    traceFrames,
    traceSelectionLabel: args.trace && !isDefaultSelection(args.traceSelection)
      ? selectionLabel(args.traceSelection)
      : undefined,
    traceChanged: args.traceChanged,
    traceFiles: args.traceFiles,
    traceWindow: args.traceWindow,
  }
  const text = args.format === 'json' ? formatReportJson(input) : formatReport(input)
  return { code: exitCodeFor(classifyOutcome(input)), text }
}

export async function main(argv: string[]): Promise<number> {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    if (error instanceof CliUsageError) {
      const out = error.message === 'help' ? process.stdout : process.stderr
      out.write(usage() + '\n')
      return error.message === 'help' ? 0 : 1
    }
    throw error
  }

  const registryPath = args.registry ?? defaultRegistryPath()
  const registry = loadTypeRegistryFromBytes(new Uint8Array(readFileSync(registryPath)))
  const isDir = statSync(args.path).isDirectory()
  const recordings = isDir
    ? [await loadSessionDir(args.path, registry)]
    : loadRecordingBundle(new Uint8Array(readFileSync(args.path)), registry).recordings

  let selected = recordings
  if (args.processId !== undefined) {
    selected = recordings.filter((dump) => dump.session.processId === args.processId)
    if (selected.length === 0) {
      process.stderr.write(`no recording with process ${args.processId}\n`)
      return 1
    }
    if (selected.length > 1) {
      process.stderr.write(`process ${args.processId} matches ${selected.length} recordings\n`)
      return 1
    }
  }

  let code = 0
  const jsonParts: string[] = []
  for (let i = 0; i < selected.length; i++) {
    const dump = selected[i]!
    if (selected.length > 1 && args.format === 'text') {
      process.stdout.write(
        `recording ${i + 1}/${selected.length}: ${dump.session.name} process ${dump.session.processId}\n`
      )
    }
    const result = await replayDump(dump, args)
    if (args.format === 'json' && selected.length > 1) jsonParts.push(result.text)
    else process.stdout.write(result.text)
    code = Math.max(code, result.code)
  }
  if (args.format === 'json' && selected.length > 1) {
    const values = jsonParts.filter((part) => part.length > 0).map((part) => JSON.parse(part))
    process.stdout.write(JSON.stringify(values, null, 2) + '\n')
  }
  return code
}

function invokedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  return import.meta.url === pathToFileURL(resolve(entry)).href
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(message + '\n')
    process.exitCode = 1
  })
}
