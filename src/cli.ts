#!/usr/bin/env tsx
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildMessageStream,
  enrichRpcMessages,
  loadSessionDir,
  loadTypeRegistryFromBytes,
  loadWaosrec,
  readTraceLocMap,
  ReplayError,
  ReplayRuntime,
  type TraceLocMap,
  type TraceLogEntry,
} from '@daemonarium/replay'
import { CliUsageError, defaultRegistryPath, parseArgs, usage } from './args.js'
import { instrumentTrace } from './instrument.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
  type TraceReportEntry,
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
  const dump = isDir
    ? await loadSessionDir(args.path, registry)
    : loadWaosrec(new Uint8Array(readFileSync(args.path)), registry)

  if (args.trace) {
    dump.code = instrumentTrace(dump.code, args.traceLines)
  }
  const locMap = args.trace ? readTraceLocMap(dump.code) : undefined

  const runtime = await ReplayRuntime.create(
    dump,
    args.trace ? { trace: { module: 'waos', name: 'waos_trace' } } : undefined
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
      return 1
    }
  }

  const input = {
    dump,
    frames: runtime.frames,
    state: runtime.state,
    error,
    trace,
    traceFrames,
    traceSelectionLabel: args.trace && !isDefaultSelection(args.traceSelection)
      ? selectionLabel(args.traceSelection)
      : undefined,
  }
  const text = args.format === 'json' ? formatReportJson(input) : formatReport(input)
  process.stdout.write(text)
  return exitCodeFor(classifyOutcome(input))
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
