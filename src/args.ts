import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type ReportFormat = 'text' | 'json'

export interface CliArgs {
  path: string
  registry?: string
  format: ReportFormat
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

export function usage(): string {
  return [
    'Usage: trace-printer <recording.waosrec | session-dir> [--registry <rpc_description.bin>] [--format text|json]',
    '',
    'Replays a recording and prints the event timeline.',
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

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      throw new CliUsageError('help')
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
  return { path, registry, format }
}
