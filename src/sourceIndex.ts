export interface SourceLine {
  absolute: string
  relative: string
  text: string
}

export interface SourceText {
  absolute: string
  relative: string
  text: string
}

export type SourceLoader = (file: string) => SourceText | undefined

let sourceLoader: SourceLoader | undefined

// The CLI installs a disk loader. The browser leaves this unset and passes a map.
export function installSourceLoader(loader: SourceLoader) {
  sourceLoader = loader
}

// Looks up source text from an in-memory map, then from the installed loader.
export class SourceIndex {
  private cache = new Map<string, string[] | null>()
  private identity = new Map<string, { absolute: string; relative: string }>()

  constructor(private readonly files: ReadonlyMap<string, string> = new Map()) {}

  lookup(file: string, line: number): SourceLine | undefined {
    if (!file || line <= 0) return undefined
    let rows = this.cache.get(file)
    if (rows === undefined) {
      const loaded = this.load(file)
      if (!loaded) {
        this.cache.set(file, null)
        return undefined
      }
      rows = splitLines(loaded.text)
      this.cache.set(file, rows)
      this.identity.set(file, { absolute: loaded.absolute, relative: loaded.relative })
    }
    if (!rows || line > rows.length) return undefined
    const text = rows[line - 1]
    if (text === undefined) return undefined
    const who = this.identity.get(file) ?? { absolute: file, relative: baseName(file) }
    return { absolute: who.absolute, relative: who.relative, text }
  }

  private load(file: string): SourceText | undefined {
    const direct = this.files.get(file)
    if (direct !== undefined) {
      return { absolute: file, relative: baseName(file), text: direct }
    }
    const base = baseName(file)
    if (base !== file) {
      const named = this.files.get(base)
      if (named !== undefined) {
        return { absolute: file, relative: base, text: named }
      }
    }
    return sourceLoader?.(file)
  }
}

export function sourceWidth(lines: readonly number[]): number {
  const max = lines.reduce((widest, line) => Math.max(widest, line), 0)
  return Math.max(1, String(max).length)
}

export function sourceCodeLine(line: number, text: string, width: number): string {
  return `${String(line).padStart(width)}  ${text}`
}

function splitLines(raw: string): string[] {
  const rows = raw.split(/\r?\n/)
  if (raw.endsWith('\n') || raw.endsWith('\r')) rows.pop()
  return rows
}

function baseName(file: string): string {
  const parts = file.split(/[/\\]/)
  return parts[parts.length - 1] ?? file
}
