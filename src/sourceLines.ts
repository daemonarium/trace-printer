import { readFileSync } from 'node:fs'
import path from 'node:path'

export interface SourceLine {
  absolute: string
  relative: string
  text: string
}

// Reads source files named by the loc map. One report shares one index.
export class SourceIndex {
  private files = new Map<string, string[] | null>()

  lookup(file: string, line: number): SourceLine | undefined {
    if (!file || line <= 0) return undefined
    const absolute = path.resolve(file)
    let rows = this.files.get(absolute)
    if (rows === undefined) {
      rows = readRows(absolute)
      this.files.set(absolute, rows)
    }
    if (!rows || line > rows.length) return undefined
    const text = rows[line - 1]
    if (text === undefined) return undefined
    return { absolute, relative: relativePath(absolute), text }
  }
}

export function sourceWidth(lines: readonly number[]): number {
  const max = lines.reduce((widest, line) => Math.max(widest, line), 0)
  return Math.max(1, String(max).length)
}

export function sourceCodeLine(line: number, text: string, width: number): string {
  return `${String(line).padStart(width)}  ${text}`
}

function readRows(absolute: string): string[] | null {
  try {
    const raw = readFileSync(absolute, 'utf8')
    const rows = raw.split(/\r?\n/)
    if (raw.endsWith('\n') || raw.endsWith('\r')) rows.pop()
    return rows
  } catch {
    return null
  }
}

function relativePath(absolute: string): string {
  const relative = path.relative(process.cwd(), absolute)
  if (!relative) return path.basename(absolute)
  return relative.split(path.sep).join('/')
}
