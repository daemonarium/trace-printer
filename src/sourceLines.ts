import { readFileSync } from 'node:fs'
import path from 'node:path'
import { installSourceLoader, type SourceText } from './sourceIndex.js'

export { SourceIndex, sourceCodeLine, sourceWidth } from './sourceIndex.js'
export type { SourceLine } from './sourceIndex.js'

// Disk lookup for the CLI and its tests. The browser bundle does not import this file.
installSourceLoader((file: string): SourceText | undefined => {
  const absolute = path.resolve(file)
  try {
    const raw = readFileSync(absolute, 'utf8')
    return { absolute, relative: relativePath(absolute), text: raw }
  } catch {
    return undefined
  }
})

function relativePath(absolute: string): string {
  const relative = path.relative(process.cwd(), absolute)
  if (!relative) return path.basename(absolute)
  return relative.split(path.sep).join('/')
}
