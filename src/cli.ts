#!/usr/bin/env tsx
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  loadSessionDir,
  loadTypeRegistryFromBytes,
  loadWaosrec,
  ReplayError,
  ReplayRuntime,
} from '@daemonarium/replay'
import { CliUsageError, defaultRegistryPath, parseArgs, usage } from './args.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
} from './report.js'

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

  const runtime = await ReplayRuntime.create(dump)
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

  const input = {
    dump,
    frames: runtime.frames,
    state: runtime.state,
    error,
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
