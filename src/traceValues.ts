import {
  containerSpan,
  frameBaseFromLogs,
  type MemoryPlanSite,
  type TraceGlobalEvent,
  type TraceLocMap,
  type TraceLocalEvent,
  type TraceLocalSlot,
  type TraceLogEntry,
  type TraceMemoryEvent,
  type TraceStoreEvent,
} from '@daemonarium/replay/browser'
import {
  containerOf,
  findSubprogram,
  pointeeType,
  pointerFollowBytes,
  resolveField,
  typeByteSize,
  type DwarfInfo,
  type DwarfVar,
} from './dwarfReader.js'
import {
  renderContainer,
  renderStoredBits,
  type TraceGlobalPrint,
  type TraceLocalPrint,
  type TraceMemoryPrint,
  type TraceReportEntry,
  type TraceStorePrint,
} from './report.js'

export function joinTrace(log: TraceLogEntry[], map: TraceLocMap | undefined): TraceReportEntry[] {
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
  seq: number,
  indirect = 0
): Uint8Array | undefined {
  let bytes: Uint8Array | undefined
  for (const event of memoryLog) {
    if (event.seq > seq) break
    if (event.post) continue
    if (event.baseLocal !== undefined) continue
    if (event.frameIndex !== frameIndex || event.offset !== offset || (event.indirect ?? 0) !== indirect || !locIds.has(event.locId)) continue
    bytes = event.bytes
  }
  return bytes
}

function pointerAddress(
  memoryLog: TraceMemoryEvent[],
  frameIndex: number,
  locIds: Set<number>,
  offset: number,
  seq: number,
  indirect = 0
): number | undefined {
  const bytes = slotBytes(memoryLog, frameIndex, locIds, offset, seq, indirect)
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

function loggedValueAddress(
  memoryLog: TraceMemoryEvent[],
  frameIndex: number,
  locIds: Set<number>,
  offset: number,
  seq: number,
  indirect = 0,
  baseLocal?: number
): number | undefined {
  let addr: number | undefined
  for (const event of memoryLog) {
    if (event.seq > seq) break
    if (event.post || event.addr === undefined) continue
    if (event.frameIndex !== frameIndex || event.offset !== offset || (event.indirect ?? 0) !== indirect) continue
    if ((event.baseLocal ?? -1) !== (baseLocal ?? -1) || !locIds.has(event.locId)) continue
    addr = event.addr
  }
  return addr
}

/** Byte address of a variable's value. A plain frame slot uses the frame base. */
function objectOrigin(
  variable: DwarfVar,
  base: number | undefined,
  memoryLog: TraceMemoryEvent[],
  frameIndex: number,
  locIds: Set<number>,
  seq: number
): number | undefined {
  const loc = variable.loc
  if (loc.kind === 'fbreg' && loc.indirect === undefined) {
    if (base === undefined) return undefined
    return base + loc.offset
  }
  if (loc.kind === 'fbreg') {
    return loggedValueAddress(memoryLog, frameIndex, locIds, loc.offset, seq, loc.indirect ?? 0)
  }
  if (loc.kind === 'local' && loc.indirect !== undefined) {
    return loggedValueAddress(memoryLog, frameIndex, locIds, loc.indirect, seq, 0, loc.index)
  }
  return undefined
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
  const locIds = new Set(site.locIds)
  for (const variable of sub.vars) {
    if (variable.name === '__coro_frame' || variable.name === '__promise') continue
    const start = objectOrigin(variable, base, memoryLog, store.frameIndex, locIds, store.seq)
    if (start === undefined) continue
    const byteSize = typeByteSize(dwarf, variable.type)
    const container = containerOf(dwarf, variable.type)
    if (container && store.image && variable.loc.kind === 'fbreg') {
      const inObject = byteSize > 0 && store.addr >= start && store.addr < start + byteSize
      const object = slotBytes(memoryLog, store.frameIndex, locIds, variable.loc.offset, store.seq, variable.loc.indirect ?? 0)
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
    } else if (variable.loc.kind === 'fbreg' && pointerFollowBytes(dwarf, variable.type) > 0) {
      slot = false
      const pointee = pointerAddress(memoryLog, store.frameIndex, locIds, variable.loc.offset, store.seq, variable.loc.indirect ?? 0)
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
      ...(event.indirect !== undefined ? { indirect: event.indirect } : {}),
      ...(event.baseLocal !== undefined ? { baseLocal: event.baseLocal } : {}),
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
