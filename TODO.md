# trace-printer — TODO

Checklist for the trace-printer track. Spec: [`PRD.md`](./PRD.md).

Mark items `[x]` only when the **done** criterion is met.

---

## 0. Bootstrap

- [x] `PRD.md` exists in `daemonarium/debug/trace-printer/`
- [x] `TODO.md` exists with phased checkboxes
- [x] `README.md` exists with a checkable step list and links

**Done when:** all three docs are in `trace-printer/` and cross-linked.

---

## 0.5 Shared replay package

- [x] `src/replay/` moved to `@daemonarium/replay` (`daemonarium/debug/replay/`)
- [x] module-debugger keeps shims (`index.ts`, `browser.ts`, `sessionFiles.ts`)
- [x] `loadWaosrecTypeRegistry` and `recordingHash` stay in module-debugger
- [x] module-debugger unit tests import `@daemonarium/replay` and pass

**Done when:** `npm test` in `module-debugger/ts-test` passes against the package.

---

## 1. Experiment 1 — CLI baseline (Phase 0)

- [x] Node script that loads a `.waosrec` via `loadWaosrec` and a session dir
  via `loadSessionDir`
- [x] Runs `ReplayRuntime.create` + `run()` headless (no `breakBeforeSocketData`)
- [x] On `ReplayError`, prints: dump header (pid, status, snap, mana, sizes),
  ordered frame timeline (index, class, `typeName`, socket, payload length),
  and the failure message
- [x] On success, prints the full timeline + expect match count
- [x] `ts-test` covers clean (exit 0), Copy OUT mismatch (exit 2), and a
  `process_error_event` stop (exit 3). Live e2e (`npm run test:stack`) also
  drives `dbg_echo`, a corrupted expect, and `dbg_fail`. It skips until the
  wasm stack under `module-debugger/extern` and `recorder-cpp/build` exists.
  `dbg_fail` exits 2: the kernel swallows the trap in `handleData`, so the
  dump has no `process_error_event`, and replay is what raises it.

**Done when:** running the CLI on a failing fixture prints a readable
timeline + failure that an AI can use as context.

---

## 2. Configurable gas import name in wasm-determinism

- [x] `wasm-determinism` accepts the gas import module and field as CLI flags
  / a `GasImport` argument (default stays `env` / `wad__useGas`)
- [x] When processing for the waos kernel, the import is `waos.waos_use_mana`
- [x] `ctest` (`wasmDeterminismTests`) passes, including the default-name
  cases and `sample_if.wasm`
- [x] Trace injector takes a `TraceImport` pair (same shape as `GasImport`):
  `--trace-module` / `--trace-import`, default `env` / `wad__trace`

**Done when:** `wasmDeterminism --use-gas --gas-module=waos --gas-import=waos_use_mana`
produces a module that links against the production kernel host, and
`ctest` reports `wasmDeterminismTests` passed.

---

## 3. Experiment 2 — DWARF survival

- [x] Pick a `-g`-built fixture wasm
- [x] `llvm-dwarfdump` the original, save line table
- [x] Run `wasmDeterminism --use-gas` on it
- [x] `llvm-dwarfdump` the output, compare line table
- [x] Document whether DWARF survives. The line table survives; objdump
  smears the inserted calls

**Done when:** a written decision in `PRD.md` §6 says the line table
survives and Phase 2 copies the original expression's location.

---

## 4. Experiment 3 — Void-import tracer is deterministic

- [x] Minimal `TraceInjector` in `wasm-determinism` modeled on
  `UseGasInjector`, inserts `call $wad__trace(i32 locId)` at block starts
- [x] Emits a location map `locId → (function, block, instruction offset)`
  in the `waos_trace_loc` custom section of the instrumented module
- [x] CLI replay host extends `ReplayHost` with the `waos_trace` import that
  appends `(locId, manaUsed)` to an in-memory log
- [x] Replay a fixture with the instrumented module, assert OUT bytes match
  the recording's expects (`dbg_echo`, `trace.e2e.test.ts`)
- [x] Print the trace interleaved with the event timeline

**Done when:** a fixture replays with identical OUT bytes and the printed
trace shows function / block entries in the right order.

---

## 5. Experiment 4 — Local value capture

- [x] Packed `call $wad__traceLocal(locId, index, bits)` after `local.set` /
  `local.tee`, and one snapshot per parameter at function entry. A catch
  `pop` stays the first instruction
- [x] Static `waos_trace_locals` section: function, wasm index, type
  (i32 / i64 / f32 / f64). The runtime log is separate from `traceLog`
- [x] `--trace-locals` prints `local N = type value` under the trace point.
  `dbg_echo` exits 0 and `dbg_fail` exits 2. `traceLog` length is unchanged
- [x] Volume is in `PRD.md` §4.4. `calc(4)` records local 0 as i32 4

**Done when:** local values are printed at trace points and determinism still
holds; volume numbers are recorded.

---

## 6. Experiment 5 — Trace volume

- [x] Counted block entries on `dbg_echo` (one call) and `dbg_fail`
  (`ok` then `boom`). Startup is ~37k entries; one data frame is 566–2225
- [x] Default stays per-block. Per-instruction is rejected. Per-source-line
  is a Phase 2 label, not a smaller stream
- [x] The print omits startup and the duplicate `trace:` dump. Data frames
  stay, including `ok()` before the trap. No function allowlist: `echo`
  alone is 2225 lines. Phase 2 labels those lines with `file:line`

**Done when:** a sampling / windowing strategy is chosen and noted in
`PRD.md` §4.4.

---

## 6.1 Experiment 6 — Source-line trace density

- [x] `TraceInjector::run` takes `lineDense`. An `is_stmt` whose line
  differs from the previous inserted line gets its own void trace call.
  Gas stays per block. A module with no DWARF gets no extra calls
- [x] `--trace-lines` is wired through `wasmDeterminism`, `instrument.ts`,
  and the trace-printer CLI, and it requires `--trace`
- [x] `testLineDenseMode`: a new line is recorded, the same line is not,
  and a module with no locations stays at one entry. `ctest` passes
- [x] `traceDwarf.test.ts` on `calc.c`: `--trace-lines` records lines
  1, 2, 3, 4, 5, and 8. Block-only still misses 5 and 8
- [x] `dbg_echo` and `dbg_fail` with `--trace-lines` keep the loc-map
  length, the printed count, and exits 0 and 2. `calc.c` sizes and call
  counts are in `PRD.md` §4.4

**Done when:** a `-g` module records `is_stmt` lines inside a block, and a
release module matches `--trace`.

---

## 7. Phase 1 — Function / position trace

- [x] `TraceInjector` produces a stable `locId` per function / basic block
- [x] CLI host collects the trace log
- [x] Printer interleaves the trace with the Layer A event timeline
- [x] Determinism: `dbg_echo` OUT bytes match, `dbg_fail` exits 2
- [x] Documented in `README.md` with a usage example

**Done when:** `trace-printer <recording>` prints a combined
event + function-trace report for a failing recording.

---

## 8. Phase 2 — DWARF line mapping

- [x] Resolve `locId` to `file:line` from the original expression's location
- [x] Printer shows `file:line` beside `fn` / `block`
- [x] Falls back to `fn` / `block` when DWARF is absent (release builds)

**Done when:** a debug-built fixture prints source-line-annotated trace, and
a release-built fixture falls back to function / block ids.

---

## 9. Phase 3 — Variable values

- [x] Decide the display path (`PRD.md` Phase 3). Capture is raw scalar
  injection. Display is a type-driven memory walker (B). A mature DWARF
  reader (D: LLVM, libdw, or gimli) can replace the hand-rolled DIE walk
  later. A C/C++ expression interpreter stays out of this phase
- [x] Raw wasm-local capture and `local N = type value` (`--trace-locals`,
  experiment 4). A DWARF source name is part of the walker below
- [x] Same for globals via `global.get` (`--trace-globals`,
  `waos_trace_globals`). `dbg_echo` exits 0 and `dbg_fail` exits 2.
  `traceLog` length is unchanged. Numbers are in `PRD.md` §4.4
- [x] Walker (B): `.debug_info` names and types, struct and array fields
  from linear memory at the trace point, one pointer deref, depth limit 3.
  `calc(4)` prints `n = 4`, `acc` (0, then 2), and `i`. `struct.c` prints
  `p = { x: 5, y: 7 }`
- [x] `--trace-changed` attributes each linear-memory store to the line that
  wrote it (`$wad__traceStore`). `struct.c` prints `p.x = 5` on `p.x = 5`
  and `p.y = 7` on `p.y = 7`. `dbg_echo` exits 0 and `dbg_fail` exits 2.
  `traceLog` length is unchanged. Numbers are in `PRD.md` §4.4.
  Consecutive repeats of one source line in the same call are printed
  once when a repeat adds no value
- [x] libc++ `string` / `vector` as a special case. Emscripten ABI 2,
  12-byte `std::string` and `std::vector<int>`. `containers.cpp` prints
  `s = "hi"`, `longText = "hello-world-!!"`, `v = [1, 2, 4]`,
  `nested = [[1, 2], [3]]`, and `texts = ["hello-world-!!"]`.
  `play()` returns 22
- [x] libc++ `map` / `set` / `unordered_map`. `assoc.cpp` prints
  `m = {1: 2, 3: 4}`, `s = [1, 2, 4]`, both hash entries, and
  `mv = {1: [2, 4]}`. `play()` returns 8
- [x] `--trace-expand=file:line:name` and `--trace-depth=N`. A repeated
  pointer prints `cycle` and that branch stops even when depth remains.
  The default read follows a pointer chain to `--trace-depth`. `expand.c`
  shows the cycle without `--trace-expand`, one hop at depth 1, and the
  cycle at depth 4. The same depth limits nested containers, and
  `--trace-depth` works with `--trace` alone
- [x] Loc-map `\xx` names join DWARF (`run\28\29` → `run`). An overload
  whose formal types do not match gets no plan. `fn=` prints the
  unescaped name. Signatures are normalized (const, void, a default
  argument, a template, and a typedef). Declarations are skipped, a
  `void*` parameter matches, and the wasm local is used only on the first
  trace of the call. A variable is not printed before its declaration, and
  a snapshot change without a store is printed on the previous line.
  A pointer to a 1-byte base type stays the address; a wider base type
  dereferences one level. A store located in another file is printed on
  the function's own line. An inlined header row does not replace the
  compile unit's line. `tuple` prints `{ 7, 8 }`, `optional` prints the
  value or `nullopt`, and `unique_ptr` and `shared_ptr` print the pointee.
  A pointer inside that pointee follows the same chain. A subprogram
  with only unnamed formals does not print the frame-pointer local
- [x] `containerOf` matches the outer template. `vector<string>` is a
  vector of 12-byte elements. A short string element prints from those
  bytes. A nested container is read down to `--trace-depth`
- [x] Unions, nested types, and non-virtual bases. `names.cpp` shows
  `base` and `extra`, `7` and `8` in the tuple, and `11` in the optional.
  `unique_ptr` shows an address
- [x] `--trace-file` keeps trace lines from that file. The event timeline
  stays
- [ ] (later) Try D: feed the walker from LLVM, libdw, or gimli

**Done when:** a `-g` fixture prints source-named locals at trace points,
and a struct field is readable from the memory snapshot. That part is met.
A mature reader (D) stays open.

---

## 10. Polish

- [x] `README.md` usage section with examples for both layers
- [x] Exit codes: 0 on clean replay, non-zero on replay error
- [x] `--trace` flag to turn on Layer B
- [x] `--no-trace` flag to turn Layer B off
- [x] `--trace-window N` flag for failure-windowed trace
- [x] Tests under `trace-printer/ts-test/` covering baseline + Phase 1

**Done when:** the CLI is usable from the repo root with documented flags and
has passing tests.
