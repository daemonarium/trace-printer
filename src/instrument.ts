import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const STACK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

export function wasmDeterminismBin(): string {
  return join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/build/wasmDeterminism')
}

/**
 * Run wasmDeterminism on the module bytes. The loc map comes back inside the
 * waos_trace_loc custom section; nothing is written to disk.
 */
export function instrumentTrace(
  code: Uint8Array,
  lineDense = false,
  captureLocals = false,
  captureGlobals = false,
  captureStores = false
): Uint8Array {
  const binary = wasmDeterminismBin()
  if (!existsSync(binary)) {
    throw new Error(`wasmDeterminism is not built: ${binary}`)
  }
  const args = [
    '-',
    '-',
    '--trace',
    '--use-gas',
    '--gas-module=waos',
    '--gas-import=waos_use_mana',
    '--trace-module=waos',
    '--trace-import=waos_trace',
  ]
  if (lineDense) args.push('--trace-lines')
  if (captureLocals) args.push('--trace-locals', '--trace-local-import=waos_trace_local')
  if (captureGlobals) args.push('--trace-globals', '--trace-global-import=waos_trace_global')
  if (captureStores) args.push('--trace-stores', '--trace-store-import=waos_trace_store')
  const result = spawnSync(binary, args, {
    input: Buffer.from(code),
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) {
    const err = result.stderr ? result.stderr.toString() : (result.error?.message ?? 'wasmDeterminism failed')
    throw new Error(err.trim() || 'wasmDeterminism --trace failed')
  }
  if (!result.stdout || result.stdout.length === 0) {
    throw new Error('wasmDeterminism --trace wrote no wasm')
  }
  return new Uint8Array(result.stdout)
}
