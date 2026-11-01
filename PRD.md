# trace-printer — PRD

Command-line tool that replays a `.waosrec` recording and prints what happened
before a failure, so the output can be fed straight to an AI assistant during
development.

Related:

- Replay runtime: [`@daemonarium/replay`](../replay/)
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
[`@daemonarium/replay`](../replay/) in Node:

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
- A location map `locId → (function, block, instruction offset, file, line,
  column)` is emitted in the module so the printer can resolve ids to
  readable positions. `line` is 0 when the module has no DWARF.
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

The instrumented module's `.debug_line` is the map. Binaryen keeps each
original expression's `file:line:column` and writes that line back at the
expression's new address. The loc map copies that location. The lookup is
the original expression, not the address of the inserted `call $wad__trace`
or `call $wad__useGas` (`llvm-objdump -l` smears a neighboring line onto
those calls). Line rows stay inside their compile unit and keep the
full DWARF address, so a header row at the same offset does not take the
user's line.

The printer keeps `trace: fn=<name> block=<name>`. When the source file
from the loc map is readable, it prints `source: <path relative to the
working directory>` the first time that file appears under a frame, and
again when the file changes. The following lines are the line number,
padded to the widest printed line, and the source text. The number starts
one space to the right of `source:`. A missing file
keeps ` <basename>:<line>` on the trace line. A module with no DWARF
leaves `line` at 0, so the line stays `fn` / `block`.

### Phase 3 — Variable values

Decided. Capture and display stay separate. The injector does not read
`.debug_info` and does not understand C++.

**Capture.** Same shape as the trace call. After `local.set` / `local.tee`,
a `local.get` plus a void value import records the scalar. Globals use
`global.get` and come after locals. The wasm type (`i32` / `i64` / `f32` /
`f64`) comes from the function signature. The call is void, so OUT bytes
and mana stay the same. Locals first.

**Display.** Three layers. Raw scalars are already useful to an AI
(`acc = 4`, or `local 3 = 4` when the module has no DWARF name). On top of
that:

- **B, the path we build.** A type-driven memory walker in the printer. It
  reads `.debug_info` for the source name, the type, and
  `DW_AT_data_member_location`, and it reads linear memory at the trace
  call for the bytes behind a pointer. Scalars print as values. Pointers
  dereference one level into that snapshot. Structs and arrays lay out
  field by field, with a depth limit of 3. The first cut is in: `n = 4`,
  `acc = 2`, and `p = { x: 5, y: 7 }` (`PRD.md` §4.4). Emscripten libc++
  `std::string` and `std::vector` print as text (`s = "hi"`,
  `v = [1, 2, 4]`). The walker does
  not evaluate C++ expressions and does not call functions. Virtual bases
  and vtables stay out.
- **D, later, if the hand-rolled DIE walk is the limit.** A mature DWARF
  reader supplies the same type tree: LLVM (already linked into
  wasm-determinism), libdw, or gimli. The walker stays. The reader changes.
- **Outside this phase.** A full C/C++ expression interpreter, the Chrome
  DevTools path (`@vscode/dwarf-debugging` wraps the DevTools frontend
  worker). Raw values plus B plus D should be enough for the structures in
  this code.

The printer does the interpretation. The injector only emits raw scalars
and the trace point they belong to.

---

## 4. Cross-cutting decisions

### 4.1 Instrument at replay time, not record time

The recorder stores the original `code.wasm` from `start_recording.code`. The
trace injector runs on `dump.code` during replay. The recording format does
not change; the tracer is optional and can be iterated without re-recording
fixtures.

### 4.2 Configurable import names

`wasm-determinism` used to hardcode `(import "env" "wad__useGas")`. The
production kernel host provides the function as `waos.waos_use_mana`. The
module namespace and the field name are both configurable (`GasImport` on
`UseGasInjector`, `--gas-module` and `--gas-import` on the CLI). Defaults stay
`env` / `wad__useGas`. A module for the waos kernel / trace-printer is built
with `--gas-module=waos --gas-import=waos_use_mana`.

Calls inside the module keep the Binaryen name `$wad__useGas`, so a user
function named `waos_use_mana` does not collide. The gas import type stays
`(param i64) -> void`. Hosts coerce that bigint with `Number` before adding
it to `manaUsed`.

The trace injector takes the same shape of pair (`TraceImport`,
`--trace` / `--trace-module` / `--trace-import`). Defaults are `env` /
`wad__trace`. trace-printer builds with `--trace-module=waos
--trace-import=waos_trace` and also passes the waos gas flags, so a mana
failure still reproduces. `--trace` does not require `--use-gas`. The
internal Binaryen name stays `$wad__trace`. The import type is
`(param i32) -> void`: the argument is a `locId`, not a cost.

The location map travels in the instrumented module, not in a sidecar file.
`TraceInjector` writes a custom section named `waos_trace_loc`. The payload
is one compressed RPC value (the same stream the rest of the stack uses),
with this fixed schema:

```
trace_loc_entry: object {
  locId: uint32,
  functionName: string,
  blockName: string,
  instructionOffset: uint32,
  file: string,
  line: uint32,
  column: uint32
}
trace_loc_map: object { entries: array<trace_loc_entry> }
```

`locId` is assigned in walk order. `functionName` is the function name, or
the export name when the function itself is unnamed. `blockName` is the
Binaryen block name, or empty. `instructionOffset` is the block's ordinal
inside that function (walk order), not a code-section byte offset: byte
offsets are not known until the module is written, and gas injection moves
them. The printer shows an empty block name as `#<instructionOffset>`.
`file` is empty and `line` / `column` are 0 when the anchor expression has
no debug location. When `line` is greater than 0 the printer appends
` <basename>:<line>`. `readTraceLocMap` scans the section and deserializes
it with the same `TypeRegistry`. Calls during `_initialize` / `start` are
logged with `frameIndex` -1. The printer leaves those entries out (§4.4).

### 4.3 Determinism is the contract

The instrumented module must behave identically to the original: same OUT
bytes, same mana, same failure. Trace imports are void and side-effect-only
(no memory writes, no returns), exactly like the existing gas import. Every
phase asserts this by replaying fixtures and comparing OUT bytes against the
recording's expects.

### 4.4 Trace volume and sampling

Measured on the per-block log from Experiment 3. Local values were not
part of the count. A readable print is about 2000 block lines.

`dbg_echo`, one `echo` call:

- startup (`frameIndex` < 0): 37154 entries, 1435 functions
- copy frames: 0
- `process_data_event`: 2225 entries, 525 functions
- CLI stdout before this cut: 2385134 bytes

`dbg_fail`, `ok()` then `boom()` (trap, exit 2):

- startup: 39251 entries, 1439 functions
- `ok` data frame: 1538 entries, 465 functions
- `boom` data frame: 566 entries, 186 functions
- copy frames: 0
- CLI stdout before this cut: 2505083 bytes

The default stays per basic block. Per-instruction is rejected: startup
alone is about 37k block entries, and an instruction trace is a multiple
of that. Per-source-line is a label change for Phase 2, not a smaller
stream. Collapsing consecutive identical lines can wait until lines exist.

The host keeps the full log. The default print omits `frameIndex` < 0,
which is libc++ and `start`, and prints every monitor frame. The timeline
is the only copy of the block lines. The trailing `trace:` section is one
count of printed entries and omitted startup. Copy frames added no block
entries on these fixtures. After this cut the same CLI runs print 60281
bytes (`echo`) and 57126 bytes (`fail`).

An explicit selector replaces that default, and several selectors union.
`--trace-startup` prints the startup calls. `--trace-frame=4`,
`--trace-frame=1:4`, `--trace-frame=4:`, and `--trace-frame=:2` pick
monitor frames. `--trace-request=1` picks the `process_data_event` that
ran that RPC request, because the request bytes sit on a copy frame and
the blocks run on the following data frame. The event list stays whole
either way. `--trace-window` will be another selector into this same set.

A single data frame can pass the 2000-line budget (`echo` is 2225, and
that includes RPC dispatch). There is no function allowlist and no
`--trace-window`. A frame window does not make one C++ call fit; the next
cut is a label, not a shorter log. Phase 2 appends `file:line` on the
same block entries. Every `process_data_event` frame is printed, including
`ok()` in front of `boom()`.

`--trace-lines` is the opt-in denser mode. Gas stays per block. Before a
leaf whose covering `.debug_line` row belongs to an `is_stmt` line
different from the previous inserted line, the injector adds another void
`call $wad__trace`. On `tests/fixtures/calc.c` (`clang -g -O0`): the module
is 1298 bytes, 2181 after the block trace plus gas, and 2741 with
`--trace-lines`. The loc map grows from 4 entries to 9, and one `calc(4)`
run makes 11 trace calls in block mode and 20 in line mode. The `calc.c`
lines in that map are 1, 2, 3, 4, 5, and 8, so `acc += i` and `return`
have their own entries. A module with no DWARF gets zero extra calls:
`dbg_echo` and `dbg_fail` keep the same loc-map length, the same printed
count, and exits 0 and 2.

`--trace-locals` is the opt-in raw local capture. It does not read
`.debug_info`. After each `local.set` / `local.tee`, and once per parameter
at function entry, it emits `call $wad__traceLocal(locId, localIndex, bits)`.
`bits` is an i64: i32 and f32 are zero-extended, f64 is reinterpreted. The
`locId` is the dominating trace point, baked into the call. The static
table `waos_trace_locals` lists every packable slot as
`(function, index, wasm type)` so a later walker can join the bits to a
DWARF name. A catch `pop` stays the first instruction; its value call is
the next sibling. `-O0` clang keeps C locals such as `acc` in linear
memory, so this log is wasm slots (`local 0` for `calc`'s parameter), not
source names. On `dbg_echo` the block-traced module is 944182 bytes and
the local-traced module is 1436994; `traceLog` stays 39379 and `localLog`
is 92251, exit 0. On `dbg_fail` the sizes are 944456 and 1437071; `traceLog`
stays 41355 and `localLog` is 97134, exit 2. `calc(4)` still returns 2 and
records local 0 as i32 4.

`--trace-globals` is the same capture for wasm globals. After each
`global.set`, and once per packable global at function entry, it emits
`call $wad__traceGlobal(locId, globalIndex, bits)`. The static table is
`waos_trace_globals`. The printer shows `global N = i32 value` when the
function has no DWARF name. On `dbg_echo` the block-traced module is
944182 bytes and the global-traced module is 1231582; `traceLog` stays
39379 and `globalLog` is 104023, exit 0. On `dbg_fail` the sizes are
944456 and 1231992; `traceLog` stays 41355 and `globalLog` is 109535,
exit 2.

`--trace-stores` wraps every `i32`/`i64`/`f32`/`f64` store (including
`store8`/`store16`) with `call $wad__traceStore(locId, addr, bits, size)`.
The `locId` is the source line that contains the store, not an inner block.
`--trace-changed` turns that capture on, plus local capture so the frame
base is known, and prints the field on the writing line: `p.x = 5` sits on
`p.x = 5`, not on the next line. A pointer spill prints the pointee
(`p = { x: 5, y: 7 }` on `int read(struct Point* p)`). A value that is only
read is printed once, on its first line. Consecutive repeats of one
source line in the same call are printed once when a repeat adds no
value. `--trace-window=N` keeps the last N trace entries up to the
failure frame, or through the last frame when the run is clean.
`--no-trace` leaves the module uninstrumented; the later of `--trace`
and `--no-trace` wins. On `dbg_echo` the store-traced
module is 1266381 bytes; `traceLog` stays 39379 and `storeLog` is 44086,
exit 0. On `dbg_fail` the size is 1266700; `traceLog` stays 41355 and
`storeLog` is 46077, exit 2.

The walker (B) is the first cut of source names. It reads `.debug_info`
in the printer, not in the injector. A variable at `DW_OP_fbreg` is read
from the module's linear memory at the trace call, using the frame-base
wasm local (or global) already captured. One pointer is followed into
that same snapshot. Struct and array fields print up to depth 3.
`calc(4)` with `--trace --trace-lines --trace-locals` prints `n = 4`,
`acc = 0` on `acc += i` and `acc = 2` on the next line, and `i` as
0, 1, 2, 3, then 4 at the failing check. `struct.c`'s `Point*` prints
`p = { x: 5, y: 7 }`.

Emscripten libc++ ABI 2 (`_LIBCPP_ABI_ALTERNATE_STRING_LAYOUT`) is a
printer special case. The injector stays unchanged. On wasm32 both
`std::string` and `std::vector<T>` are 12 bytes. A short string keeps its
characters in the object; the length is the low 7 bits of byte 11, and bit
7 is clear. A long string sets that bit and stores a pointer at offset 0
and a length at offset 4; the characters are read from that buffer. A
vector is `__begin_` / `__end_` / `__cap_`, and the count is
`(end - begin) / sizeof(T)`. The host reads that image when it samples the
object and when a store lands in the 12 bytes or in the buffer. The
printer shows `s = "hi"` and `v = [1, 2, 4]`. A string stops at 64
characters and a vector at 16 elements, then `...`. A container inside an
element is read the same way, and one such container costs one
`--trace-depth` level (default 8). `vector<vector<int>>` prints
`[[1, 2], [3]]`. A long string element prints in quotes. Past the depth
the next container stays a struct and a long string stays `0xADDR/len`.
`vector<bool>`,
`wstring`, and an allocator that grows the object stay a plain struct.
Host clang ABI 1 is out of scope. `containers.cpp`'s `play()` returns 22
and the log contains `s = "hi"`, `longText = "hello-world-!!"`,
`v = [1, 2, 4]` on `fill(v);`, `nested = [[1, 2], [3]]`, and
`texts = ["hello-world-!!"]`.

`std::map` and `std::set` are the same 12-byte `__tree`. The leftmost node
is at offset 0, the element count at offset 8, and each node's value is at
offset 16. The printer walks inorder and shows `m = {1: 2, 3: 4}` or
`s = [1, 2, 4]`, at most 16 elements. `std::unordered_map` and
`std::unordered_set` are the 20-byte hash table. Elements come from the
`__first_node_` list, value at offset 8 of each node, in list order. The
same layouts cover the multi variants. A repeated node address stops the
walk. A comparator or hash that grows the object stays a plain struct.
`assoc.cpp`'s `play()` returns 8, including `mv = {1: [2, 4]}`.

`--trace-expand=file:line:name` follows pointers of that variable on that
line, and turns on `--trace-lines` and local capture. `--trace-depth=N`
sets the maximum depth, default 8, and it works with `--trace` alone.
The default read follows a pointer chain to that depth for any variable
whose type contains a pointer. `int**` prints the final integer. A
`const char*` stays an address. `shared_ptr` prints its pointee the same
way `unique_ptr` does, and the control block is not read. An empty one
prints `0x0`. A pointer inside that pointee follows the same chain.
A `:depth` suffix on one expand lowers
it and cannot exceed the maximum. Each pointer hop, each nested struct
or array, and each nested container costs one level. The host records bytes it followed and the
addresses it has already seen. A second pointer to one of those addresses
prints `0xADDR cycle` and is not read again, even when depth remains.
One expansion stops at 32
nodes. An expand that matches no location prints one stderr line and replay
continues. `expand.c` shows `head = { value: 1, next: { value: 2, next: 0x… cycle } }`
with no `--trace-expand` and at depth 4, and only one hop at depth 1.

A C++ loc-map name is the Binaryen spelling, so `run()` is stored as
`run\28\29`. The printer unescapes it and joins `DW_AT_name` or the linkage
name. One subprogram of that name wins. Several overloads are compared with
the formal types, after const, volatile, and restrict are removed.
No matching overload gets a memory plan. `fn=` prints the unescaped name.
Call-frame identity stays on the raw loc-map name. The loc-map signature
text is normalized: `const`, `volatile`, `restrict`, a default argument, a
`std::` prefix, and `void` as no parameters come off. A typedef spells as
its own name, not the underlying type. A declaration is left out of the
function map, a pointer with no target type spells as `void*`, and a
parameter's wasm local is used only on the first trace of that call (a
later line reads the frame slot; an unnamed parameter stays `local N`).
A snapshot from before the variable's declaration line is not printed. A
snapshot that changes without a store in the function is printed on the
previous line of that call. A pointer to a 1-byte base type stays the
address; a pointer to a wider base type dereferences one level. A store
whose location fell in another file is printed on that function's own
line. A template in the name (`f<int>`)
is cut off before the `DW_AT_name` lookup. The `findSubprogram` result is
cached for that module. `containerOf` classifies
the outer template, after one `std::__2::` or `std::` prefix, so
`vector<string>` is a vector of 12-byte elements and not a string. A short
string element is read from those bytes. A long one is read from its
buffer, down to `--trace-depth`. Unions share the struct path,
including members that overlap. Nested type DIEs are collected, and method
subprograms stay out of the function map. A second pass copies non-virtual
base members in at the base offset. An empty base adds nothing, and a base
with `DW_AT_virtuality` set is skipped. `tuple` prints `{ 7, 8 }`.
`optional` prints its value, or `nullopt` when it is empty.
`unique_ptr` and `shared_ptr` show the pointee, or the pointer address when that read is
absent. A pointer inside the pointee follows the chain up to `--trace-depth`, and a repeated address stops that branch. A value written by a
callee is printed again on the next line of the caller when the bytes
differ. `names.cpp` shows `child.base`,
`s = "hi"`, `words = ["hi"]`, `tup = { 7, 8 }`, `opt = 11`, and the
`unique_ptr` pointee. `play()` returns 50. Repeatable `--trace-file=name` requires
`--trace`. The name matches the full loc-map path or the file name, the
same way `--trace-expand` does. A trace line that matches none is dropped,
including a line with no file. The event timeline and `messages:` stay
whole. A mature DWARF reader (D) stays open.

### 4.5 Reuse, do not fork, the replay runtime

`ReplayRuntime` and `ReplayHost` in
[`@daemonarium/replay`](../replay/) are reused.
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
   passed through `wasmDeterminism --use-gas`. The line table survives.
   Decision in §6: copy the original expression's location.
3. **Void-import tracer is deterministic.** Done. `TraceInjector` inserts
   `call $wad__trace(i32 locId)` as the first call of every real block, and
   stores the loc map in the `waos_trace_loc` custom section (§4.2). A
   `dbg_echo` replay with `--trace` keeps the same OUT bytes as the
   uninstrumented run, and the report prints `fn=` / `block=` lines between
   the data event and the following expect.
4. **Local value capture.** Done. `--trace-locals` requires `--trace`. One
   packed import `$wad__traceLocal (param i32 i32 i64)` records the
   dominating `locId`, the wasm local index, and the raw bits. Parameters
   are snapshotted at function entry. The static table is the
   `waos_trace_locals` custom section. The printer shows
   `local N = i32 4` under that trace point. Source names and memory-resident
   C locals are the walker's job. The walker now prints those names from
   `.debug_info` and the frame memory. Numbers are in §4.4.
5. **Trace volume.** Done. Counts are in §4.4. The print drops startup and
   the second copy of the log, and keeps every data frame. One `echo` data
   frame is 2225 block entries, so a frame window is not enough. Phase 2
   labels those entries with `file:line`.
6. **Source-line trace density.** Done. `--trace-lines` requires `--trace`.
   It inserts a void trace call before each `is_stmt` whose line differs
   from the previous inserted line. Gas stays per block, so mana and OUT
   bytes stay the same. A module with no line table gets no extra calls,
   and `--trace-lines` on a release module matches `--trace`. Numbers are
   in §4.4.

Experiments 1-2 can run in parallel. Experiments 3-6 are sequential and
build on the tracer from experiment 3. Experiment 6 is opt-in; the default
print stays per block.

---

## 6. Open questions

- **DWARF (decided).** The instrumented module's `.debug_line` is the map.
  The lookup is the original expression's location, not the address of the
  inserted call.

  Experiment 2: a `-g -O0` wasm32 `calc` (loop, if/else),
  `clang --target=wasm32` and `wasm-ld`, then `wasmDeterminism --use-gas`.
  `llvm-dwarfdump --verify` is clean before and after. `.debug_line` is
  still there (0x9d bytes → 0x137). The same `is_stmt` lines remain, in the
  same order: 1, 2, 3, 4, 5, 6, 7, 3, 10, 11, 13. Addresses moved by uneven
  deltas, so Binaryen rewrote the program and the line table survived.

  `llvm-objdump -d -l` smears a neighboring line onto the inserted
  `i64.const` / `call $wad__useGas` pairs. Those calls are not the
  statement. The original expression still has its line, and that is the
  line Binaryen writes back at the expression's new address. Phase 2 copies
  `file`, `line`, and `column` from that expression into the loc map, one
  record per block. A release build with no DWARF leaves `line` at 0, and
  the printer stays on `fn` / `block`.

  `tests/fixtures/calc.c` is compiled with the reflection-toolchain clang
  (`--target=wasm32 -g -O0`, then `wasm-ld`) when that clang is present.
  `traceDwarf.test.ts` asserts an entry whose file ends with `calc.c` and
  whose line is one of the source lines. `dbg_echo` has no DWARF and still
  prints `trace: fn=`.

- **Variable values (decided).** Capture is raw scalar injection. Display
  is a type-driven memory walker in the printer (B). A mature DWARF reader
  (D: LLVM, libdw, or gimli) can replace the hand-rolled DIE walk later.
  A C/C++ expression interpreter stays out of this phase. Raw scalars plus
  B plus D should be enough. Detail in Phase 3.
