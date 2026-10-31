# trace-printer

Command-line tool that replays a `.waosrec` recording and prints what
happened before a failure — the event timeline and the execution trace — so
the output can be fed to an AI assistant during development.

Status: **Phase 2 source lines shipped**. `--trace` prints
`trace: fn=<name> block=<name>` for each data frame and leaves startup out.
When the source file is on disk, the trace prints `source: <relative path>`
once for that file and then the line number with the source text. A missing
file keeps ` <file>:<line>` on the trace line. A release module stays on
`fn` / `block`. Design:
[`PRD.md`](./PRD.md). Checklist: [`TODO.md`](./TODO.md).

Related:

- Spec / design: [`PRD.md`](./PRD.md)
- Checklist: [`TODO.md`](./TODO.md)
- Replay runtime: [`@daemonarium/replay`](../replay/)
- Recording format: [module-debugger `RECORDING_DEBUGGER.md`](../module-debugger/RECORDING_DEBUGGER.md)
- Binaryen injection pattern: [wasm-determinism `use-gas-injector.cpp`](../../kernel/wasm-determinism/src/use-gas-injector.cpp)

---

## What it does

`trace-printer` combines two replay layers into one report:

1. **Event timeline** — runs the existing headless `ReplayRuntime` in Node
   and prints the ordered monitor frames (stimulus / expect / topology) up to
   the failure.
2. **Execution trace** — re-instruments `dump.code` at replay time with a
   Binaryen trace injector (modeled on the gas injector), replays the same
   events, and interleaves the trace with the timeline so the reader sees
   "after this message, this code ran, then it failed."

The two layers do not conflict; together they give the full picture. The
recording format is unchanged — instrumentation happens at replay time.
`--trace` adds the block trace on top of the timeline.

## Usage

From the repo root, after `npm install` and a built `@daemonarium/rpc` /
`@daemonarium/kernel`:

```sh
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session.waosrec
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session-dir --format json
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session-dir --trace
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session-dir --trace --trace-startup
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session-dir --trace --trace-request=1
npx tsx daemonarium/debug/trace-printer/src/cli.ts path/to/session-dir --trace --trace-lines
```

`--trace` needs a built `wasmDeterminism` binary
(`daemonarium/kernel/wasm-determinism/build/wasmDeterminism`). It instruments
`dump.code` in memory (stdin/stdout) with both `waos.waos_use_mana` and
`waos.waos_trace`, then prints a block line under the data frame that was
running. A block whose source file is on disk prints the path once, then
the line:

```text
  source: path/to/calc.c
    11  return acc;
```

A missing file stays `trace: fn=calc block=block calc.c:11`. A block with
no DWARF stays `trace: fn=5467 block=#2`. With no further selector, startup
(`_initialize` / `start`, `frameIndex` -1) is left out and every monitor
frame is included. The `trace:` section counts printed block entries and
omitted startup. `--trace-startup`, `--trace-frame`, and `--trace-request`
replace that default and can be combined. `--trace-request=1` is the data
frame that handled RPC request `#1`. `--trace-lines` adds a call where an
`is_stmt` source line changes inside a block. A release module has no line
table, so that flag adds nothing.

`--registry` overrides the default meta registry
(`module-debugger/fixtures/waosrec.rpc_description.bin`). That blob describes
`session_meta` / `snapshot_meta` / `waosrec_file`, not the target's API.

| Exit | Meaning |
|------|---------|
| 0 | Replay finished. Every recorded Copy OUT matched. |
| 1 | Bad arguments, or the load/replay threw something other than `ReplayError`. |
| 2 | `ReplayError`: Copy OUT mismatch, or the module trapped while a frame was applied. |
| 3 | Replay stopped on `process_error_event` or `process_killed_event` without throwing. |

A trap inside an RPC method does **not** produce exit 3 today. The kernel
catches it in `ModuleProcess.handleData` and never emits
`process_error_event`. The recorder therefore stores the stimulus for that
call, and replay (which does not catch the trap) exits 2. `dbg_fail` is that
case: `ok()` then `boom()` (`__builtin_trap`).

### Clean replay

```text
session: fixture-dbg_echo
process: 5
status: OPEN
snapshot: 1
mana: 0 / 100
memory: 65536 bytes
code: 12000 bytes
frames: 6
bindings: 0

timeline:
[0] stimulus process_copy_event sock=0 in=11b
[1] stimulus process_data_event sock=0
[2] expect process_copy_event sock=0 out=11b

result: clean
expect matches: 2
```

### Replay error (exit 2)

```text
result: replay error
failed at frame: 2
error: Copy OUT mismatch on socket 0: actual=11b expected=11b
expect matches: 0
```

### Stopped on a recorded error frame (exit 3)

```text
result: stopped
stopped at frame: 4 process_error_event
error: unreachable
expect matches: 1
```

## Tests

```sh
npm test --prefix daemonarium/debug/trace-printer
npm run test:stack --prefix daemonarium/debug/trace-printer
```

`test` runs the report/args unit suite, the `dbg_echo` `--trace` replay
(`trace.e2e.test.ts`), and the clang `-g` `calc.c` line check
(`traceDwarf.test.ts`, skipped when that clang is absent). It needs
`dbg_echo.wasm` and `build/wasmDeterminism`.
`test:stack` records `dbg_echo` and `dbg_fail` through the module-debugger harness and runs the CLI. It skips
when the wasm modules and `waosrec` binary are not built (the harness still
looks under `module-debugger/extern/` and `recorder-cpp/build/`).

## Roadmap (checkable)

These mirror [`TODO.md`](./TODO.md). Mark a step done here when its TODO
criterion is met.

- [x] **0. Bootstrap** — `PRD.md`, `TODO.md`, `README.md` in place
- [x] **1. Experiment 1 — CLI baseline (Phase 0)** — Node script runs
  `ReplayRuntime` headless and prints timeline + failure
- [x] **2. Configurable gas import name in wasm-determinism** — `--gas-module`
  and `--gas-import`; waos uses `waos.waos_use_mana`. `ctest` passed.
  The trace injector uses its own pair of the same shape (`--trace-module` /
  `--trace-import`).
- [x] **3. Experiment 2 — DWARF survival** — the line table survives
  `--use-gas`. The lookup is the original expression's location, not the
  inserted call (`PRD.md` §6).
- [x] **4. Experiment 3 — Void-import tracer is deterministic** —
  `TraceInjector` plus `--trace`. `dbg_echo` replays with the same OUT bytes,
  and the report shows `fn=` / `block=` lines between the data event and the
  expect. The loc map is the `waos_trace_loc` custom section.
- [ ] **5. Experiment 4 — Local value capture** — `local.get` + value import
  after `local.set/tee`, assert determinism, measure volume
- [x] **6. Experiment 5 — Trace volume** — startup is ~37k block entries and
  is omitted. One `echo` data frame is 2225, so the print keeps every data
  frame. Phase 2 labels those lines with `file:line` (`PRD.md` §4.4)
- [x] **7. Phase 1 — Function / position trace** — `locId` per function /
  basic block, interleaved with the event timeline. `dbg_echo` OUT bytes
  match and `dbg_fail` exits 2
- [x] **8. Phase 2 — DWARF line mapping** — `file:line` beside `fn` /
  `block` when the module has DWARF, and `fn` / `block` alone when it does
  not
- [ ] **9. Phase 3 — Variable values** — injection + DWARF local mapping or
  C++ interpreter / stepper (decided after Phase 2)
- [ ] **10. Polish** — usage, exit codes, `--trace`, and the tests are in
  place. `--no-trace` and `--trace-window N` are still open
- [x] **11. Experiment 6 — Line-dense trace** — opt-in `--trace-lines`.
  A `-g` module records each `is_stmt` line (`acc += i`, `return`). A
  release module matches `--trace` (`PRD.md` §4.4)

## Phasing summary

| Phase | Delivers | Needs Binaryen |
|-------|----------|---------------|
| 0 | Event-timeline CLI | no |
| 1 | Function / position trace | yes |
| 2 | Source-line trace via DWARF | yes |
| 3 | Variable values | yes (+ possibly C++ interpreter) |

See [`PRD.md`](./PRD.md) §3 for the full phasing and §5 for the experiment
plan that de-risks each phase.
