import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  emptyTraceSelection,
  isDefaultSelection,
  parseFrameSpec,
  parseRequestId,
  type TraceSelection,
} from './traceSelection.js'

export type ReportFormat = 'text' | 'json'

export interface CliArgs {
  path: string
  registry?: string
  format: ReportFormat
  trace: boolean
  traceLines: boolean
  traceLocals: boolean
  traceGlobals: boolean
  traceStores: boolean
  traceChanged: boolean
  traceSelection: TraceSelection
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

export function usage(): string {
  return [
    'Usage: trace-printer <recording.waosrec | session-dir> [--registry <rpc_description.bin>] [--format text|json] [--trace]',
    '         [--trace-lines] [--trace-locals] [--trace-globals] [--trace-stores] [--trace-changed]',
    '         [--trace-startup] [--trace-frame=N|N:M|N:|:M] [--trace-request=ID]',
    '',
    'Replays a recording and prints the event timeline.',
    '--trace instruments the module and prints the function/block trace.',
    '--trace-lines also traces each is_stmt source line inside a block. It requires --trace.',
    '--trace-locals records raw wasm local bits and prints local N = type value. It requires --trace.',
    '--trace-globals records raw wasm global bits and prints global N = type value. It requires --trace.',
    'A module with no DWARF gets no extra line calls. Local and global capture do not need DWARF.',
    'With DWARF, --trace-locals names memory variables (n = 4) from the frame at each trace point.',
    '--trace-stores records each linear-memory store. It requires --trace.',
    '--trace-changed attributes each store to the line that wrote it (p.x = 5 on that line). It requires --trace and turns on store and local capture.',
    'With no further selector, every monitor frame is included and startup is omitted.',
    '--trace-startup prints calls during _initialize / start.',
    '--trace-frame selects monitor frames. 4 is one frame, 1:4 is a range,',
    '4: runs through the last frame, :2 runs from the first frame through 2.',
    '--trace-request selects the process_data_event that ran that RPC request id.',
    'Selectors replace the default and union with each other. They require --trace.',
    'Exit 0: replay finished cleanly.',
    'Exit 2: replay raised ReplayError (mismatch or trap).',
    'Exit 3: replay stopped on process_error_event or process_killed_event.',
  ].join('\n')
}

/** Default meta registry shipped with module-debugger. */
export function defaultRegistryPath(): string {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    '../../module-debugger/fixtures/waosrec.rpc_description.bin'
  )
}

export function parseArgs(argv: string[]): CliArgs {
  let path: string | undefined
  let registry: string | undefined
  let format: ReportFormat = 'text'
  let trace = false
  let traceLines = false
  let traceLocals = false
  let traceGlobals = false
  let traceStores = false
  let traceChanged = false
  const traceSelection = emptyTraceSelection()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      throw new CliUsageError('help')
    }
    if (arg === '--trace') {
      trace = true
      continue
    }
    if (arg === '--trace-lines') {
      traceLines = true
      continue
    }
    if (arg === '--trace-locals') {
      traceLocals = true
      continue
    }
    if (arg === '--trace-globals') {
      traceGlobals = true
      continue
    }
    if (arg === '--trace-stores') {
      traceStores = true
      continue
    }
    if (arg === '--trace-changed') {
      traceChanged = true
      continue
    }
    if (arg === '--trace-startup') {
      traceSelection.startup = true
      continue
    }
    const frameValue = optionValue(argv, i, arg, '--trace-frame')
    if (frameValue) {
      traceSelection.frames.push(parseFrameValue(frameValue.value))
      i = frameValue.next
      continue
    }
    const requestValue = optionValue(argv, i, arg, '--trace-request')
    if (requestValue) {
      traceSelection.requests.push(parseRequestValue(requestValue.value))
      i = requestValue.next
      continue
    }
    if (arg === '--registry') {
      const value = argv[++i]
      if (!value) throw new CliUsageError('--registry needs a path')
      registry = value
      continue
    }
    if (arg === '--format') {
      const value = argv[++i]
      if (value !== 'text' && value !== 'json') {
        throw new CliUsageError('--format must be text or json')
      }
      format = value
      continue
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(`unknown option ${arg}`)
    }
    if (path) throw new CliUsageError(`unexpected argument ${arg}`)
    path = arg
  }

  if (!path) throw new CliUsageError('missing recording path')
  if (!trace && (traceLines || traceLocals || traceGlobals || traceStores || traceChanged || !isDefaultSelection(traceSelection))) {
    throw new CliUsageError('--trace-lines, --trace-locals, --trace-globals, --trace-stores, --trace-changed, --trace-startup, --trace-frame, and --trace-request require --trace')
  }
  return { path, registry, format, trace, traceLines, traceLocals, traceGlobals, traceStores, traceChanged, traceSelection }
}

function optionValue(
  argv: string[],
  index: number,
  arg: string,
  name: string
): { value: string; next: number } | undefined {
  if (arg === name) {
    const value = argv[index + 1]
    if (!value) throw new CliUsageError(`${name} needs a value`)
    return { value, next: index + 1 }
  }
  const prefix = `${name}=`
  if (!arg.startsWith(prefix)) return undefined
  const value = arg.slice(prefix.length)
  if (!value) throw new CliUsageError(`${name} needs a value`)
  return { value, next: index }
}

function parseFrameValue(value: string): TraceSelection['frames'][number] {
  try {
    return parseFrameSpec(value)
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error))
  }
}

function parseRequestValue(value: string): number {
  try {
    return parseRequestId(value)
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error))
  }
}
