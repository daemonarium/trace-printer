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
  readTraceLocMap,
  readTraceLocalMap,
  readTraceGlobalMap,
  ReplayError,
  ReplayRuntime,
} from '@daemonarium/replay'
import { CliUsageError, defaultRegistryPath, parseArgs, usage } from './args.js'
import {
  applyExpands,
  memoryPlanFor,
  readDwarf,
  type DwarfInfo,
} from './dwarfReader.js'
import { instrumentTrace } from './instrument.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
} from './report.js'
import './sourceLines.js'
import {
  isDefaultSelection,
  resolveTraceFrames,
  selectionLabel,
  type ResolvedTraceFrames,
} from './traceSelection.js'
import { attachTraceValues, joinTrace } from './traceValues.js'

export { attachTraceValues }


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
