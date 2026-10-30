# trace-printer — PRD

Command-line tool that replays a `.waosrec` recording and prints what happened
before a failure, so the output can be fed straight to an AI assistant during
development.

Related:

- Replay runtime: [module-debugger `src/replay/`](../module-debugger/src/replay/)
- Recording format and semantics: [module-debugger `RECORDING_DEBUGGER.md`](../module-debugger/RECORDING_DEBUGGER.md)
- Recorder design: [recorder-cpp `DESIGN.md`](../recorder-cpp/DESIGN.md)
- Binaryen injection pattern: [wasm-determinism `src/use-gas-injector.cpp`](../../kernel/wasm-determinism/src/use-gas-injector.cpp)

---

## 1. Goal

Given a `.waosrec` (or a debug-store session directory), produce a single text
report that an AI can read to understand a failure:

- The ordered timeline of monitor events (stimulus / expect / topology) up to
  and including the failure.
- The execution trace of the target WASM: which function / source line ran and
  in what order, interleaved with the events above so the reader can see "after
  this message, this code ran, then it failed."
- Eventually: the values of source-level variables at key points.

The tool is **read-only and offline**. It does not talk to the kernel, the
recorder, or debug-store. It consumes a recording artifact and prints text.

### Non-goals

- A live debugger UI. The browser module-debugger already owns that.
- Replacing the browser replay. `ReplayRuntime` is reused as-is.
- A new recording format. The `.waosrec` layout is unchanged; instrumentation
  happens at replay time, not at record time.

---

## 2. Two layers, one tool

The tool combines two replay layers that do not conflict — together they give
the full picture of "what message arrived, then what code ran, then what
failed."

### Layer A — Event timeline (no instrumentation)

Runs the existing headless `ReplayRuntime` from
[`module-debugger/src/replay/`](../module-debugger/src/replay/) in Node:

- `loadWaosrec` / `loadSessionDir` → `ReplayRuntime.create` → `run()`.
- On `ReplayError`, print the dump header, the ordered frame timeline
  (index, class, `typeName`, socket, payload length), and the failure.
- This layer needs no Binaryen injection and no changes to the recording. It
  is the first thing to ship and already gives AI the I/O / RPC / topology
  context before a failure.

### Layer B — Execution trace (Binaryen instrumentation)

Re-instruments `dump.code` at replay time with a trace injector modeled on
`UseGasInjector`, instantiates the instrumented module in the CLI host,
replays the same events, and collects a trace:

- Injects `call $wad__trace(locId)` at chosen points (block starts, then
  source-line boundaries).
- The CLI host provides the trace import and appends `(locId, manaUsed)` to
  an in-memory log.
- A location map `locId → (function, block, instruction offset)` is emitted
  alongside the module so the printer can resolve ids to readable positions.
- Gas injection (`--use-gas`) is kept on at the same time so
  `mana limit exceeded` failures reproduce.

Layer B is layered on top of Layer A: the printed report interleaves the
event timeline from A with the execution trace from B.

---

## 3. Phasing

The two layers are delivered in phases, easiest first. Each phase is useful
on its own before the next is built.

### Phase 0 — Event-timeline CLI (Layer A)

Ship the no-instrumentation CLI. De-risks nothing about Binaryen; gives
immediate AI value.

Exit codes: 0 clean, 2 `ReplayError` (mismatch or a trap during replay),
3 when a recorded `process_error_event` / `process_killed_event` stops the
walk. A trap inside `waos_socket_data` is exit 2, not 3: the kernel catches
it in `ModuleProcess.handleData` and does not emit `process_error_event`, so
the dump has no error frame. `dbg_fail` (`ok` then `__builtin_trap`) is the
fixture for that case.

### Phase 1 — Function / position trace (Layer B, no DWARF)

Trace injector emits `locId` per function / basic block. Printer shows
"entered fn X, block #N" interleaved with events. Determinism is asserted by
replaying fixtures and checking OUT bytes still match the recording's
expects.

### Phase 2 — DWARF line mapping

Resolve `locId` to `file:line` from a side-table captured at injection time.
The instrumented module's `.debug_line` is not that map: Experiment 2 showed
it stays valid but points at the wrong instructions after `--use-gas`. The
printer shows source lines instead of block ids, and falls back to
function / block ids when the input wasm has no DWARF.

### Phase 3 — Variable values

The hardest part. The realistic spectrum:

- **Locals / globals** — injectable via `local.get` / `global.get` + a value
  import. Less useful to AI than source-named variables, but cheap.
- **Source-named variables** — needs DWARF to map `localIdx` → source variable
  name, combined with the local-value injection above.
- **Full source-level inspection** — may require a C++ interpreter / stepper
  the way Chrome DevTools does it, rather than injection alone. This is
  explicitly a later investigation, not part of the first variable-value
  delivery.

Phase 3 starts only after Phase 2 proves DWARF mapping is reliable.

---

## 4. Cross-cutting decisions

### 4.1 Instrument at replay time, not record time

The recorder stores the original `code.wasm` from `start_recording.code`. The
trace injector runs on `dump.code` during replay. The recording format does
not change; the tracer is optional and can be iterated without re-recording
fixtures.

### 4.2 Configurable gas import name

`wasm-determinism` used to hardcode `(import "env" "wad__useGas")`. The
production kernel host provides the function as `waos.waos_use_mana`. The
module namespace and the field name are both configurable (`GasImport` on
`UseGasInjector`, `--gas-module` and `--gas-import` on the CLI). Defaults stay
`env` / `wad__useGas`. A module for the waos kernel / trace-printer is built
with `--gas-module=waos --gas-import=waos_use_mana`.

Calls inside the module keep the Binaryen name `$wad__useGas`, so a user
function named `waos_use_mana` does not collide. The trace injector, when it
exists, takes the same `{ module, name }` pair for its own imports. The
import type stays `(param i64) -> void`. Hosts coerce that bigint with
`Number` before adding it to `manaUsed`.

### 4.3 Determinism is the contract

The instrumented module must behave identically to the original: same OUT
bytes, same mana, same failure. Trace imports are void and side-effect-only
(no memory writes, no returns), exactly like the existing gas import. Every
phase asserts this by replaying fixtures and comparing OUT bytes against the
recording's expects.

### 4.4 Trace volume and sampling

Full per-instruction traces are too large for an AI context window. The
sweet spot is per basic-block (Phase 1) or per source-line (Phase 2). If
volume is still too high, the printer limits the trace to a window of N
frames before the failure, or to the function that threw. Volume is
measured in the experiments before committing to a strategy.

### 4.5 Reuse, do not fork, the replay runtime

`ReplayRuntime` and `ReplayHost` in
[`module-debugger/src/replay/`](../module-debugger/src/replay/) are reused.
The CLI host extends `ReplayHost` with the trace imports; it does not
duplicate the replay logic. The only browser-specific bit (`debugger;` in
`callSocketData`, gated by `breakBeforeSocketData`) is already off by
default.

---

## 5. Experiments (de-risking, before Phase 1+)

Ordered cheapest first. Each de-risks one unknown.

1. **CLI baseline (Phase 0).** Node script runs `ReplayRuntime` on a fixture
   and prints the timeline + failure. Proves the headless path works end to
   end.
2. **DWARF survival.** Done. A `-g -O0` wasm32 `calc` (loop, if/else) was
   passed through `wasmDeterminism --use-gas`. Decision in §6: side-table.
3. **Void-import tracer is deterministic.** Minimal `TraceInjector` inserts
   `call $wad__trace(i32 locId)` at block starts. Replay a fixture, assert
   OUT bytes still match. Proves the injector pattern is safe for tracer
   imports.
4. **Local value capture.** Extend the tracer to insert `local.get` + a value
   import after `local.set/tee`. Assert determinism again. Measures module
   size growth and trace event count.
5. **Trace volume.** From experiments 3-4, measure event count for a typical
   session before failure. Decides the sampling / windowing strategy.

Experiments 1-2 can run in parallel. Experiments 3-5 are sequential and
build on the tracer from experiment 3.

---

## 6. Open questions

- **DWARF (decided, Experiment 2).** Phase 2 uses a side-table, not the line
  table of the instrumented module.

  Fixture: 14-line C function, `clang --target=wasm32 -g -O0` and `wasm-ld`,
  then `wasmDeterminism --use-gas`. `llvm-dwarfdump --verify` is clean before
  and after. `.debug_line` is still there (0x9d bytes → 0x137). The same
  `is_stmt` lines remain, in the same order: 1, 2, 3, 4, 5, 6, 7, 3, 10, 11,
  13. Addresses moved by uneven deltas, so Binaryen rewrote the program
  instead of leaving a stale copy.

  The rewrite is not instruction-accurate. `llvm-objdump -d -l` shows the
  inserted `i64.const` / `call $wad__useGas` pairs taking a neighboring source
  line, and original ops sliding onto the next statement. `acc += i` moved
  from line 11 to line 13, which is `return`. The injector also adds blocks
  and an `unreachable`, so a line lookup at a trace address in the output
  names the wrong statement. Module size went from 1187 bytes to 1593.

  The side-table is recorded when the injector still has the original
  expression's debug location: `locId → file, line, column`, one record per
  trace point (a basic block, not an instruction). This function gained 9 gas
  calls; at a few bytes per record the table is far smaller than the code
  growth. A release build with no DWARF stores the locId and leaves file:line
  empty, and the printer falls back to function / block ids.

- Is per-source-line trace volume acceptable for AI context, or do we need a
  failure-windowed trace? (Experiment 5.)
- For Phase 3 variable values, is injection + DWARF local mapping enough, or
  do we need a C++ interpreter / stepper? Decided after Phase 2.
