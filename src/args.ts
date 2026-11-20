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

export interface TraceExpand {
  file: string
  line: number
  name: string
  depth: number
}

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
  traceExpands: TraceExpand[]
  traceDepth: number
  traceSelection: TraceSelection
  traceFiles: string[]
  /** Last N trace entries up to the failure, or the end of a clean run. */
  traceWindow?: number
  /** When set, print only the recording with this process id. */
  processId?: number
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

export function usage(): string {
  return [
    'Usage: trace-printer <recording.waosrec | session-dir> [--registry <rpc_description.bin>] [--format text|json] [--process <id>] [--trace]',
    '         [--no-trace] [--trace-lines] [--trace-locals] [--trace-globals] [--trace-stores] [--trace-changed]',
    '         [--trace-expand=file:line:name[:depth]] [--trace-depth=N] [--trace-window=N]',
    '         [--trace-startup] [--trace-frame=N|N:M|N:|:M] [--trace-request=ID]',
    '         [--trace-file=name]',
    '',
    'Replays a recording and prints the event timeline.',
    'A version 1 file and a session directory are one recording. A version 2 file is a list of those recordings.',
    'One recording prints the report alone. Several recordings print the same report for each, with a recording i/n line in front.',
    '--process keeps the recording with that process id. Zero matches or more than one match is an error.',
    '--trace instruments the module and prints the function/block trace.',
    '--no-trace leaves the module uninstrumented. The later of --trace and --no-trace wins.',
    '--trace-lines also traces each is_stmt source line inside a block. It requires --trace.',
    '--trace-locals records raw wasm local bits and prints local N = type value. It requires --trace.',
    '--trace-globals records raw wasm global bits and prints global N = type value. It requires --trace.',
    'A module with no DWARF gets no extra line calls. Local and global capture do not need DWARF.',
    'With DWARF, --trace-locals names memory variables (n = 4) from the frame at each trace point.',
    '--trace-stores records each linear-memory store. It requires --trace.',
    '--trace-changed attributes each store to the line that wrote it (p.x = 5 on that line). It requires --trace and turns on store and local capture.',
    '--trace-expand=file:line:name follows pointers of that variable on that line. It requires --trace and turns on line and local capture.',
    '--trace-depth=N is how far a nested container or an expanded pointer is followed. The default is 8. A suffix on --trace-expand lowers one variable and cannot exceed this.',
    'With no further selector, every monitor frame is included and startup is omitted.',
    '--trace-startup prints calls during _initialize / start.',
    '--trace-frame selects monitor frames. 4 is one frame, 1:4 is a range,',
    '4: runs through the last frame, :2 runs from the first frame through 2.',
    '--trace-request selects the process_data_event that ran that RPC request id.',
    '--trace-file keeps trace lines from that source file. The name is a full path or a file name, and it can be repeated. Events stay. It requires --trace.',
    '--trace-window=N keeps the last N trace entries up to the failure frame, or through the last frame when the run is clean. It requires --trace.',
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
  let traceDepth: number | undefined
  const traceExpands: { file: string; line: number; name: string; depth?: number }[] = []
  const traceFiles: string[] = []
  const traceSelection = emptyTraceSelection()
  let traceWindow: number | undefined
  let processId: number | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      throw new CliUsageError('help')
    }
    if (arg === '--trace') {
      trace = true
      continue
    }
    if (arg === '--no-trace') {
      trace = false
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
    const expandValue = optionValue(argv, i, arg, '--trace-expand')
    if (expandValue) {
      traceExpands.push(parseExpand(expandValue.value))
      i = expandValue.next
      continue
    }
    const depthValue = optionValue(argv, i, arg, '--trace-depth')
    if (depthValue) {
      traceDepth = parseDepth(depthValue.value)
      i = depthValue.next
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
    const fileValue = optionValue(argv, i, arg, '--trace-file')
    if (fileValue) {
      traceFiles.push(fileValue.value)
      i = fileValue.next
      continue
    }
    const windowValue = optionValue(argv, i, arg, '--trace-window')
    if (windowValue) {
      traceWindow = parsePositive(windowValue.value, '--trace-window')
      i = windowValue.next
      continue
    }
    const processValue = optionValue(argv, i, arg, '--process')
    if (processValue) {
      processId = parseProcessId(processValue.value)
      i = processValue.next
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
  const depthCap = traceDepth ?? 8
  const resolvedExpands: TraceExpand[] = traceExpands.map((expand) => {
    if (expand.depth !== undefined && expand.depth > depthCap) {
      throw new CliUsageError(`--trace-expand depth ${expand.depth} is above --trace-depth ${depthCap}`)
    }
    return { file: expand.file, line: expand.line, name: expand.name, depth: expand.depth ?? depthCap }
  })
  if (resolvedExpands.length > 0) {
    traceLines = true
    traceLocals = true
  }
  if (!trace && (traceLines || traceLocals || traceGlobals || traceStores || traceChanged || resolvedExpands.length > 0 || traceDepth !== undefined || traceFiles.length > 0 || traceWindow !== undefined || !isDefaultSelection(traceSelection))) {
    throw new CliUsageError('--trace-lines, --trace-locals, --trace-globals, --trace-stores, --trace-changed, --trace-expand, --trace-depth, --trace-startup, --trace-frame, --trace-request, --trace-file, and --trace-window require --trace')
  }
  return {
    path,
    registry,
    format,
    trace,
    traceLines,
    traceLocals,
    traceGlobals,
    traceStores,
    traceChanged,
    traceExpands: resolvedExpands,
    traceDepth: depthCap,
    traceSelection,
    traceFiles,
    traceWindow,
    processId,
  }
}

function parseProcessId(value: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new CliUsageError('--process needs a process id')
  return Number(value)
}

function parsePositive(value: string, name: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new CliUsageError(`${name} needs a positive integer`)
  return Number(value)
}

function parseDepth(value: string): number {
  return parsePositive(value, '--trace-depth')
}

function parseExpand(value: string): { file: string; line: number; name: string; depth?: number } {
  const parts = value.split(':')
  if (parts.length < 3) throw new CliUsageError('--trace-expand needs file:line:name[:depth]')
  let depth: number | undefined
  if (parts.length >= 4 && /^[1-9]\d*$/.test(parts[parts.length - 1] ?? '')) {
    depth = Number(parts.pop())
  }
  const name = parts.pop() ?? ''
  const lineText = parts.pop() ?? ''
  const file = parts.join(':')
  if (!file || !name || !/^[1-9]\d*$/.test(lineText)) {
    throw new CliUsageError('--trace-expand needs file:line:name[:depth]')
  }
  return { file, line: Number(lineText), name, depth }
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
