import { expect } from 'chai'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { kernelApi } from '@daemonarium/kernel'
import { containerImage, encodeMonitorFrame, parseMonitorFrames } from '@daemonarium/replay'
import type { DecodedFrame, RecordingDump } from '@daemonarium/replay'
import '../../src/sourceLines.js'
import { parseArgs, CliUsageError } from '../../src/args.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
  frameLine,
  renderContainer,
  traceRowsForFrame,
  type ReportInput,
} from '../../src/report.js'
import { SourceIndex } from '../../src/sourceIndex.js'
import { resolveTraceFrames } from '../../src/traceSelection.js'
import { sampleRpcReport } from './rpcSample.js'

function dump(): RecordingDump {
  return {
    formatVersion: 1,
    session: {
      name: 'fixture-dbg_echo',
      processId: 5,
      status: 'OPEN',
      error: '',
      labels: {},
    },
    anchor: {
      snapshotUid: 3,
      manaUsed: 10,
      manaLimit: 100,
      memorySize: 64,
    },
    code: new Uint8Array(8),
    memory: new Uint8Array(64),
    events: new Uint8Array(0),
    bindings: { processId: 5, bindings: [] },
    registries: new Map(),
  }
}

function frame(
  typeName: string,
  cls: DecodedFrame['class'],
  extra: Partial<DecodedFrame> = {}
): DecodedFrame {
  return {
    typeName,
    header: { socket: 0, ...extra.header },
    payload: extra.payload ?? new Uint8Array(0),
    offset: 0,
    class: cls,
  }
}

function input(partial: Partial<ReportInput> & Pick<ReportInput, 'frames' | 'state'>): ReportInput {
  return {
    dump: dump(),
    error: undefined,
    ...partial,
  }
}

describe('formatReport', () => {
  it('prints a clean timeline and exit 0', () => {
    const report = input({
      frames: [
        frame('process_copy_event', 'stimulus', { payload: new Uint8Array(4) }),
        frame('process_data_event', 'stimulus'),
        frame('process_copy_event', 'expect', { payload: new Uint8Array(4) }),
      ],
      state: { index: 3, expectMatches: 1, stopped: true },
    })
    expect(classifyOutcome(report)).to.equal('clean')
    expect(exitCodeFor(classifyOutcome(report))).to.equal(0)
    const text = formatReport(report)
    expect(text).to.include('session: fixture-dbg_echo')
    expect(text).to.include('process: 5')
    expect(text).to.include('snapshot: 3')
    expect(text).to.include('frames: 3')
    expect(text).to.include('[0] stimulus process_copy_event sock=0 in=4b')
    expect(text).to.include('[2] expect process_copy_event sock=0 out=4b')
    expect(text).to.include('result: clean')
    expect(text).to.include('expect matches: 1')
    expect(text).to.not.include('FAILED')
  })

  it('prints a replay error and exit 2', () => {
    const report = input({
      frames: [
        frame('process_copy_event', 'expect', { payload: new Uint8Array(2) }),
      ],
      state: { index: 1, expectMatches: 0, stopped: true },
      error: { message: 'Copy OUT mismatch on socket 0: actual=2b expected=2b' },
    })
    expect(classifyOutcome(report)).to.equal('replay-error')
    expect(exitCodeFor(classifyOutcome(report))).to.equal(2)
    const text = formatReport(report)
    expect(text).to.include('result: replay error')
    expect(text).to.include('failed at frame: 0')
    expect(text).to.include('Copy OUT mismatch on socket 0')
    expect(text).to.include('expect matches: 0')
  })

  it('prints a stopped lifecycle frame and exit 3', () => {
    const report = input({
      frames: [
        frame('process_copy_event', 'expect', { payload: new Uint8Array(1) }),
        frame('process_error_event', 'anchor', {
          header: { error: 'unreachable' },
        }),
      ],
      state: { index: 2, expectMatches: 1, stopped: true },
    })
    expect(classifyOutcome(report)).to.equal('stopped')
    expect(exitCodeFor(classifyOutcome(report))).to.equal(3)
    const text = formatReport(report)
    expect(text).to.include('result: stopped')
    expect(text).to.include('stopped at frame: 1 process_error_event')
    expect(text).to.include('error: unreachable')
    expect(text).to.include('[1] anchor process_error_event sock=0 error="unreachable"')
    expect(text).to.include('expect matches: 1')
  })

  it('interleaves a block trace under the frame that ran it', () => {
    const report = input({
      frames: [
        frame('process_data_event', 'stimulus'),
        frame('process_copy_event', 'expect', { payload: new Uint8Array(1) }),
      ],
      state: { index: 2, expectMatches: 1, stopped: true },
      trace: [{
        frameIndex: 0,
        locId: 3,
        functionName: 'echo',
        blockName: '',
        instructionOffset: 2,
        manaUsed: 10,
      }],
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    const lines = timeline.split('\n')
    const dataAt = lines.findIndex((line) => line.includes('process_data_event'))
    const expectAt = lines.findIndex((line) => line.includes('] expect '))
    expect(lines[dataAt + 1]).to.equal('  trace: fn=echo block=#2')
    expect(expectAt).to.be.greaterThan(dataAt + 1)
    expect(text).to.include('printed: 1 block entries, omitted startup: 0')
    expect(text).to.not.include('[frame 0] trace:')
  })

  it('prints the source file and line beside the block', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [{
        frameIndex: 0,
        locId: 3,
        functionName: 'calc',
        blockName: 'block',
        instructionOffset: 0,
        file: '/tmp/src/calc.c',
        line: 11,
        column: 3,
        manaUsed: 4,
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('  trace: fn=calc block=block calc.c:11')
    const json = JSON.parse(formatReportJson(report)) as {
      trace: { file: string, line: number, column: number, text: string }[]
    }
    expect(json.trace[0]).to.include({ file: '/tmp/src/calc.c', line: 11, column: 3 })
    expect(json.trace[0]!.text).to.equal('trace: fn=calc block=block calc.c:11')
  })

  it('prints an escaped function name with the escapes undone', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'run\\28\\29',
        blockName: '',
        instructionOffset: 2,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
      }],
    })
    expect(formatReport(report)).to.include('trace: fn=run() block=#2')
  })

  it('drops trace lines from other files and keeps the event frame', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      traceFiles: ['probe.cpp'],
      trace: [
        {
          frameIndex: 0,
          locId: 1,
          functionName: 'run',
          blockName: '',
          instructionOffset: 1,
          file: '/tmp/src/probe.cpp',
          line: 4,
          column: 1,
          manaUsed: 0,
        },
        {
          frameIndex: 0,
          locId: 2,
          functionName: 'destroy',
          blockName: '',
          instructionOffset: 2,
          file: '/tmp/string',
          line: 9,
          column: 1,
          manaUsed: 0,
        },
        {
          frameIndex: 0,
          locId: 3,
          functionName: 'bare',
          blockName: '',
          instructionOffset: 3,
          file: '',
          line: 0,
          column: 0,
          manaUsed: 0,
        },
      ],
    })
    const text = formatReport(report)
    expect(text).to.include('process_data_event')
    expect(text).to.include('fn=run')
    expect(text).to.not.include('fn=destroy')
    expect(text).to.not.include('fn=bare')
    const json = JSON.parse(formatReportJson(report)) as {
      trace: { functionName: string }[]
      timeline: string[]
    }
    expect(json.trace.map((entry) => entry.functionName)).to.deep.equal(['run'])
    expect(json.timeline.join('\n')).to.include('process_data_event')
  })

  it('prints a short string from the 12-byte object', () => {
    const stringType = 2
    const info = {
      types: new Map([
        [stringType, {
          kind: 'struct' as const,
          name: 'std::__2::basic_string<char, std::__2::char_traits<char>, std::__2::allocator<char>>',
          byteSize: 12,
          members: [],
        }],
      ]),
      subs: new Map(),
    }
    const bytes = new Uint8Array(12)
    bytes[0] = 0x68
    bytes[1] = 0x69
    bytes[11] = 2
    expect(renderContainer(info, stringType, undefined, false, undefined, bytes)).to.equal('"hi"')
    const long = new Uint8Array(12)
    long[0] = 0x10
    long[4] = 6
    long[11] = 0x80
    expect(renderContainer(info, stringType, undefined, false, undefined, long)).to.equal('0x10/6')
  })

  it('prints a nested vector and a long string from their element images', () => {
    const intType = 1
    const vectorInt = 2
    const vectorVector = 3
    const stringType = 4
    const vectorString = 5
    const info = {
      types: new Map<number, { kind: 'base' | 'struct'; name: string; encoding?: number; byteSize: number; members: never[]; params?: number[] }>([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4, members: [] }],
        [vectorInt, {
          kind: 'struct',
          name: 'std::__2::vector<int>',
          byteSize: 12,
          members: [],
          params: [intType],
        }],
        [vectorVector, {
          kind: 'struct',
          name: 'std::__2::vector<std::__2::vector<int>>',
          byteSize: 12,
          members: [],
          params: [vectorInt],
        }],
        [stringType, {
          kind: 'struct',
          name: 'std::__2::basic_string<char, std::__2::char_traits<char>, std::__2::allocator<char>>',
          byteSize: 12,
          members: [],
        }],
        [vectorString, {
          kind: 'struct',
          name: 'std::__2::vector<std::__2::basic_string<char>>',
          byteSize: 12,
          members: [],
          params: [stringType],
        }],
      ]),
      subs: new Map(),
    }
    const ints = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0])
    const tail = new Uint8Array([3, 0, 0, 0])
    expect(renderContainer(info, vectorVector, new Uint8Array(24), false, undefined, undefined, [
      [{ image: ints }],
      [{ image: tail }],
    ])).to.equal('[[1, 2], [3]]')
    const chars = new TextEncoder().encode('hello-world-!!')
    expect(renderContainer(info, vectorString, new Uint8Array(12), false, undefined, undefined, [
      [{ image: chars }],
    ])).to.equal('["hello-world-!!"]')

    const memory = new Uint8Array(80)
    const write = (offset: number, value: number) => {
      new DataView(memory.buffer).setUint32(offset, value, true)
    }
    write(48, 1)
    write(52, 2)
    write(64, 3)
    write(16, 48)
    write(20, 56)
    write(24, 56)
    write(28, 64)
    write(32, 68)
    write(36, 68)
    write(0, 16)
    write(4, 40)
    write(8, 40)
    const vectors = containerImage(memory, memory.subarray(0, 12), 'libcxx-vector', 12, 0, [{
      offset: 0,
      byteSize: 12,
      layout: 'libcxx-vector',
      elementSize: 4,
    }])
    expect([...(vectors.elements?.[0]?.[0]?.image ?? [])]).to.deep.equal([...ints])
    expect([...(vectors.elements?.[1]?.[0]?.image ?? [])]).to.deep.equal([...tail])

    const text = new Uint8Array(48)
    const put = (offset: number, value: number) => {
      new DataView(text.buffer).setUint32(offset, value, true)
    }
    const letters = new TextEncoder().encode('hello-world-!!')
    text.set(letters, 32)
    put(16, 32)
    put(20, letters.length)
    text[27] = 0x80
    put(0, 16)
    put(4, 28)
    put(8, 28)
    const strings = containerImage(text, text.subarray(0, 12), 'libcxx-vector', 12, 0, [{
      offset: 0,
      byteSize: 12,
      layout: 'libcxx-string',
    }])
    expect(new TextDecoder().decode(strings.elements?.[0]?.[0]?.image ?? new Uint8Array())).to.equal('hello-world-!!')
  })

  it('prints raw local values under the trace line', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [{
        frameIndex: 0,
        locId: 3,
        functionName: 'hold',
        blockName: 'block',
        instructionOffset: 0,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 1,
        locals: [
          { localIndex: 0, wasmType: 0, bits: 4n },
          { localIndex: 2, wasmType: 1, bits: (1n << 64n) - 1n },
          { localIndex: 1, bits: 4n },
        ],
      }],
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline.split('\n')).to.deep.equal([
      '[0] stimulus process_data_event sock=0',
      '  trace: fn=hold block=block  local 0 = i32 4, local 2 = i64 -1, local 1 = i64 4',
    ])
    const json = JSON.parse(formatReportJson(report)) as {
      trace: { locals: { index: number, bits: string, text: string }[] }[]
    }
    expect(json.trace[0]!.locals.map((local) => local.bits)).to.deep.equal([
      '4',
      '18446744073709551615',
      '4',
    ])
    expect(json.trace[0]!.locals[1]!.text).to.equal('local 2 = i64 -1')
  })

  it('keeps a long local list on its own lines', () => {
    const locals = Array.from({ length: 9 }, (_, index) => ({
      localIndex: index,
      wasmType: 0,
      bits: BigInt(index),
    }))
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'hold',
        blockName: 'block',
        instructionOffset: 0,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
        locals,
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('  trace: fn=hold block=block\n')
    expect(text).to.include('    local 0 = i32 0')
    expect(text).to.include('    local 8 = i32 8')
    expect(text).to.not.include('local 0 = i32 0, local 1')
  })

  it('prints source names for memory variables and one struct deref', () => {
    const intType = 1
    const pointType = 2
    const pointerType = 3
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const point = new Uint8Array(8)
    const view = new DataView(point.buffer)
    view.setInt32(0, 5, true)
    view.setInt32(4, 7, true)
    const dwarf = {
      types: new Map<number, {
        kind: 'base' | 'struct' | 'pointer'
        name?: string
        encoding?: number
        byteSize: number
        type?: number
        members?: { name: string; type: number; offset: number }[]
      }>([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [pointType, {
          kind: 'struct',
          name: 'Point',
          byteSize: 8,
          members: [
            { name: 'x', type: intType, offset: 0 },
            { name: 'y', type: intType, offset: 4 },
          ],
        }],
        [pointerType, { kind: 'pointer', type: pointType, byteSize: 4 }],
      ]),
      subs: new Map([
        ['calc', {
          name: 'calc',
          frameBase: { kind: 'local' as const, index: 1 },
          vars: [
            { name: 'n', type: intType, loc: { kind: 'fbreg' as const, offset: 12 } },
            { name: 'acc', type: intType, loc: { kind: 'fbreg' as const, offset: 8 } },
          ],
        }],
        ['read', {
          name: 'read',
          vars: [
            { name: 'p', type: pointerType, loc: { kind: 'fbreg' as const, offset: 12 } },
          ],
        }],
      ]),
    }
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [
        {
          frameIndex: 0,
          locId: 1,
          functionName: 'calc',
          blockName: '',
          instructionOffset: 1,
          file: '',
          line: 0,
          column: 0,
          manaUsed: 0,
          memory: [
            { offset: 12, bytes: i32(4) },
            { offset: 8, bytes: i32(2) },
          ],
        },
        {
          frameIndex: 0,
          locId: 2,
          functionName: 'read',
          blockName: '',
          instructionOffset: 0,
          file: '',
          line: 0,
          column: 0,
          manaUsed: 0,
          memory: [{ offset: 12, bytes: i32(0x100), follow: point }],
        },
      ],
    })
    const text = formatReport(report)
    expect(text).to.include('n = 4, acc = 2')
    expect(text).to.include('p = { x: 5, y: 7 }')
    const json = JSON.parse(formatReportJson(report)) as {
      trace: { variables: { name: string; type: string; value: string }[] }[]
    }
    expect(json.trace[0]!.variables).to.deep.equal([
      { name: 'n', type: 'int', value: '4' },
      { name: 'acc', type: 'int', value: '2' },
    ])
    expect(json.trace[1]!.variables[0]).to.deep.equal({
      name: 'p',
      type: 'Point*',
      value: '{ x: 5, y: 7 }',
    })
  })

  it('reads a parameter from its wasm local and keeps an unnamed formal', () => {
    const intType = 1
    const ulong = 2
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const created = {
      name: 'operator new',
      frameBase: { kind: 'local' as const, index: 1 },
      vars: [{ name: 'size', type: ulong, loc: { kind: 'fbreg' as const, offset: 12 }, paramIndex: 0 }],
      formals: [{ type: ulong }],
    }
    const deleted = {
      name: 'operator delete',
      vars: [{ name: 'pointer', type: intType, loc: { kind: 'fbreg' as const, offset: 12 }, paramIndex: 0 }],
      formals: [{ type: intType }, { type: ulong }],
    }
    const dwarf = {
      types: new Map([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [ulong, { kind: 'base', name: 'unsigned long', encoding: 7, byteSize: 4 }],
      ]),
      subs: new Map([
        ['operator new', created],
        ['operator delete', deleted],
      ]),
      byName: new Map([
        ['operator new', [created]],
        ['operator delete', [deleted]],
      ]),
    }
    const step = (
      locId: number,
      functionName: string,
      locals: { localIndex: number; wasmType: number; bits: bigint }[] | undefined,
      bytes: Uint8Array
    ) => ({
      frameIndex: 0,
      locId,
      functionName,
      blockName: '',
      instructionOffset: locId,
      file: '',
      line: 0,
      column: 0,
      manaUsed: 0,
      locals,
      memory: [{ offset: 12, bytes }],
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [
        step(1, 'operator new(unsigned long)', [
          { localIndex: 0, wasmType: 0, bits: 4n },
          { localIndex: 1, wasmType: 0, bits: 197840n },
        ], i32(197840)),
        step(2, 'operator new(unsigned long)', [
          { localIndex: 0, wasmType: 0, bits: 104n },
        ], i32(9)),
        step(3, 'operator delete(void*, unsigned long)', [
          { localIndex: 0, wasmType: 0, bits: 197856n },
          { localIndex: 1, wasmType: 0, bits: 4n },
          { localIndex: 2, wasmType: 0, bits: 197680n },
        ], i32(0)),
      ],
    })
    const text = formatReport(report)
    expect(text).to.include('size = 4')
    expect(text).to.include('size = 9')
    expect(text).to.not.include('size = 104')
    expect(text).to.not.include('197840')
    expect(text).to.include('pointer = 197856')
    expect(text).to.include('local 1 = i32 4')
    expect(text).to.not.include('local 0')
    expect(text).to.not.include('local 2')
  })

  it('hides the frame pointer when the only formal is unnamed', () => {
    const pointer = 1
    const freed = {
      name: 'free',
      vars: [],
      formals: [{ type: pointer }],
    }
    const dwarf = {
      types: new Map([[pointer, { kind: 'pointer', type: 0, byteSize: 4 }]]),
      subs: new Map([['free', freed]]),
    }
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'free',
        blockName: '',
        instructionOffset: 1,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
        locals: [
          { localIndex: 0, wasmType: 0, bits: 197856n },
          { localIndex: 1, wasmType: 0, bits: 197664n },
        ],
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('local 0 = i32 197856')
    expect(text).to.not.include('local 1')
  })

  it('prints a tuple, an optional, and the pointee of a unique_ptr', () => {
    const intType = 1
    const boolType = 2
    const charType = 3
    const unionType = 4
    const optionalType = 5
    const leafType = 6
    const tupleType = 7
    const pairType = 8
    const pointerType = 9
    const uniqueType = 10
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const object = (parts: Uint8Array[]) => {
      const size = parts.reduce((sum, part) => sum + part.length, 0)
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const part of parts) {
        bytes.set(part, offset)
        offset += part.length
      }
      return bytes
    }
    const hold = {
      name: 'hold',
      vars: [
        { name: 'tup', type: tupleType, loc: { kind: 'fbreg' as const, offset: 0 } },
        { name: 'opt', type: optionalType, loc: { kind: 'fbreg' as const, offset: 8 } },
        { name: 'empty', type: optionalType, loc: { kind: 'fbreg' as const, offset: 16 } },
        { name: 'ptr', type: uniqueType, loc: { kind: 'fbreg' as const, offset: 24 } },
      ],
      formals: [],
    }
    const dwarf = {
      types: new Map<number, object>([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [boolType, { kind: 'base', name: 'bool', encoding: 2, byteSize: 1 }],
        [charType, { kind: 'base', name: 'char', encoding: 6, byteSize: 1 }],
        [unionType, {
          kind: 'struct',
          name: '',
          byteSize: 4,
          members: [
            { name: '__null_state_', type: charType, offset: 0 },
            { name: '__val_', type: intType, offset: 0 },
          ],
        }],
        [optionalType, {
          kind: 'struct',
          name: 'std::optional<int>',
          byteSize: 8,
          members: [
            { name: '', type: unionType, offset: 0 },
            { name: '__engaged_', type: boolType, offset: 4 },
          ],
        }],
        [leafType, {
          kind: 'struct',
          name: '',
          byteSize: 8,
          members: [
            { name: '__value_', type: intType, offset: 0 },
            { name: '__value_', type: intType, offset: 4 },
          ],
        }],
        [tupleType, {
          kind: 'struct',
          name: 'std::tuple<int, int>',
          byteSize: 8,
          members: [{ name: '__base_', type: leafType, offset: 0 }],
        }],
        [pointerType, { kind: 'pointer', type: intType, byteSize: 4 }],
        [pairType, {
          kind: 'struct',
          name: 'std::__compressed_pair<int*, std::default_delete<int>>',
          byteSize: 4,
          members: [{ name: '__value_', type: pointerType, offset: 0 }],
        }],
        [uniqueType, {
          kind: 'struct',
          name: 'std::unique_ptr<int>',
          byteSize: 4,
          members: [{ name: '__ptr_', type: pairType, offset: 0 }],
        }],
      ]),
      subs: new Map([['hold', hold]]),
    }
    const engaged = new Uint8Array(8)
    engaged.set(i32(11), 0)
    engaged[4] = 1
    const vacant = new Uint8Array(8)
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'hold',
        blockName: '',
        instructionOffset: 1,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
        memory: [
          { offset: 0, bytes: object([i32(7), i32(8)]) },
          { offset: 8, bytes: engaged },
          { offset: 16, bytes: vacant },
          {
            offset: 24,
            bytes: i32(0x100),
            followed: [{ addr: 0x100, bytes: i32(9) }],
            expandDepth: 1,
          },
        ],
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('tup = { 7, 8 }')
    expect(text).to.include('opt = 11')
    expect(text).to.include('empty = nullopt')
    expect(text).to.include('ptr = 9')
    expect(text).to.not.include('__value_')
    expect(text).to.not.include('__ptr_')
  })

  it('follows a pointer chain, a shared_ptr, and stops on a cycle', () => {
    const intType = 1
    const nodeType = 2
    const nodePtr = 3
    const intPtr = 4
    const intPtrPtr = 5
    const sharedType = 6
    const holderType = 7
    const uniquePtrType = 8
    const uniquePairType = 9
    const loopType = 10
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setUint32(0, value, true)
      return bytes
    }
    const join = (parts: Uint8Array[]) => {
      const size = parts.reduce((sum, part) => sum + part.length, 0)
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const part of parts) {
        bytes.set(part, offset)
        offset += part.length
      }
      return bytes
    }
    const hold = {
      name: 'hold',
      vars: [
        { name: 'pp', type: intPtrPtr, loc: { kind: 'fbreg' as const, offset: 0 } },
        { name: 'head', type: nodePtr, loc: { kind: 'fbreg' as const, offset: 4 } },
        { name: 'sp', type: sharedType, loc: { kind: 'fbreg' as const, offset: 8 } },
        { name: 'box', type: holderType, loc: { kind: 'fbreg' as const, offset: 16 } },
        { name: 'empty', type: sharedType, loc: { kind: 'fbreg' as const, offset: 24 } },
        { name: 'up', type: uniquePtrType, loc: { kind: 'fbreg' as const, offset: 32 } },
        { name: 'own', type: loopType, loc: { kind: 'fbreg' as const, offset: 36 } },
      ],
      formals: [],
    }
    const dwarf = {
      types: new Map<number, object>([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [nodeType, {
          kind: 'struct',
          name: 'Node',
          byteSize: 8,
          members: [
            { name: 'value', type: intType, offset: 0 },
            { name: 'next', type: nodePtr, offset: 4 },
          ],
        }],
        [nodePtr, { kind: 'pointer', type: nodeType, byteSize: 4 }],
        [intPtr, { kind: 'pointer', type: intType, byteSize: 4 }],
        [intPtrPtr, { kind: 'pointer', type: intPtr, byteSize: 4 }],
        [sharedType, {
          kind: 'struct',
          name: 'std::shared_ptr<Node>',
          byteSize: 8,
          members: [
            { name: '__ptr_', type: nodePtr, offset: 0 },
            { name: '__cntrl_', type: nodePtr, offset: 4 },
          ],
          params: [nodeType],
        }],
        [holderType, {
          kind: 'struct',
          name: 'Holder',
          byteSize: 8,
          members: [{ name: 'link', type: sharedType, offset: 0 }],
        }],
        [uniquePairType, {
          kind: 'struct',
          name: 'std::__compressed_pair<Node*, std::default_delete<Node>>',
          byteSize: 4,
          members: [{ name: '__value_', type: nodePtr, offset: 0 }],
        }],
        [uniquePtrType, {
          kind: 'struct',
          name: 'std::unique_ptr<Node>',
          byteSize: 4,
          members: [{ name: '__ptr_', type: uniquePairType, offset: 0 }],
          params: [nodeType],
        }],
        [loopType, {
          kind: 'struct',
          name: 'Loop',
          byteSize: 8,
          members: [
            { name: 'value', type: intType, offset: 0 },
            { name: 'next', type: nodePtr, offset: 4 },
          ],
        }],
      ]),
      subs: new Map([['hold', hold]]),
    }
    const nodeA = join([i32(1), i32(0x300)])
    const nodeB = join([i32(2), i32(0x200)])
    const sharedBytes = join([i32(0x300), i32(0x400)])
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'hold',
        blockName: '',
        instructionOffset: 1,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
        memory: [
          {
            offset: 0,
            bytes: i32(0x10),
            followed: [
              { addr: 0x10, bytes: i32(0x20) },
              { addr: 0x20, bytes: i32(7) },
            ],
            expandDepth: 8,
          },
          {
            offset: 4,
            bytes: i32(0x200),
            followed: [
              { addr: 0x200, bytes: nodeA },
              { addr: 0x300, bytes: nodeB },
            ],
            cycles: [0x200],
            expandDepth: 8,
          },
          {
            offset: 8,
            bytes: sharedBytes,
            followed: [
              { addr: 0x300, bytes: nodeB },
              { addr: 0x200, bytes: nodeA },
            ],
            cycles: [0x300],
            expandDepth: 8,
          },
          {
            offset: 16,
            bytes: sharedBytes,
            followed: [
              { addr: 0x300, bytes: nodeB },
              { addr: 0x200, bytes: nodeA },
            ],
            cycles: [0x300],
            expandDepth: 8,
          },
          { offset: 24, bytes: join([i32(0), i32(0)]), expandDepth: 8 },
          {
            offset: 32,
            bytes: i32(0x200),
            followed: [
              { addr: 0x200, bytes: nodeA },
              { addr: 0x300, bytes: nodeB },
            ],
            cycles: [0x200],
            expandDepth: 8,
          },
          {
            offset: 36,
            bytes: join([i32(3), i32(0x500)]),
            cycles: [0x500],
            expandDepth: 8,
          },
        ],
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('pp = 7')
    expect(text).to.match(/head = \{ value: 1, next: \{ value: 2, next: 0x200 cycle \} \}/)
    expect(text).to.match(/sp = \{ value: 2, next: \{ value: 1, next: 0x300 cycle \} \}/)
    expect(text).to.match(/box = \{ link: \{ value: 2, next: \{ value: 1, next: 0x300 cycle \} \} \}/)
    expect(text).to.include('empty = 0x0')
    expect(text).to.match(/up = \{ value: 1, next: \{ value: 2, next: 0x200 cycle \} \}/)
    expect(text).to.match(/own = \{ value: 3, next: 0x500 cycle \}/)
    expect(text).to.not.include('__ptr_')
    expect(text).to.not.include('__cntrl_')
  })

  it('hides a variable until its declaration and keeps a later value', () => {
    const intType = 1
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const hold = {
      name: 'hold',
      vars: [{ name: 'mask', type: intType, loc: { kind: 'fbreg' as const, offset: 0 }, declLine: 22 }],
      formals: [],
    }
    const dwarf = {
      types: new Map([[intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }]]),
      subs: new Map([['hold', hold]]),
    }
    const step = (locId: number, line: number, value: number) => ({
      frameIndex: 0,
      locId,
      functionName: 'hold',
      blockName: '',
      instructionOffset: locId,
      file: '',
      line,
      column: 0,
      manaUsed: 0,
      memory: [{ offset: 0, bytes: i32(value) }],
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      trace: [step(1, 20, 197840), step(2, 21, 197764), step(3, 22, 8)],
    })
    const text = formatReport(report)
    expect(text).to.include('mask = 8')
    expect(text).to.not.include('197840')
    expect(text).to.not.include('197764')
  })

  it('moves a snapshot change onto the previous line of the call', () => {
    const intType = 1
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const hold = {
      name: 'hold',
      vars: [{ name: 'n', type: intType, loc: { kind: 'fbreg' as const, offset: 0 } }],
      formals: [],
    }
    const dwarf = {
      types: new Map([[intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }]]),
      subs: new Map([['hold', hold]]),
    }
    const step = (locId: number, line: number, value: number) => ({
      frameIndex: 0,
      locId,
      functionName: 'hold',
      blockName: '',
      instructionOffset: locId,
      file: '',
      line,
      column: 0,
      manaUsed: 0,
      memory: [{ offset: 0, bytes: i32(value) }],
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      trace: [step(1, 10, 0), step(2, 11, 7)],
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    const traces = timeline.split('\n').filter((line) => line.includes('fn=hold'))
    expect(traces[0]).to.include('n = 7')
    expect(traces[1] ?? '').to.not.include('n = 7')
  })

  it('shows a row variable only when that line reads or writes it', () => {
    const intType = 1
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const hold = {
      name: 'hold',
      vars: [
        { name: 'n', type: intType, loc: { kind: 'fbreg' as const, offset: 0 }, declLine: 10 },
        { name: 'spare', type: intType, loc: { kind: 'fbreg' as const, offset: 4 }, declLine: 10 },
      ],
      formals: [],
    }
    const dwarf = {
      types: new Map([[intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }]]),
      subs: new Map([['hold', hold]]),
    }
    const step = (
      locId: number,
      line: number,
      n: number,
      spare: number,
      stores?: { name: string, fieldPath: string[], value: string }[]
    ) => ({
      frameIndex: 0,
      locId,
      functionName: 'hold',
      blockName: '',
      instructionOffset: locId,
      file: 'hold.c',
      line,
      column: 0,
      manaUsed: 0,
      memory: [
        { offset: 0, bytes: i32(n) },
        { offset: 4, bytes: i32(spare) },
      ],
      stores,
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      trace: [
        step(1, 10, 1, 5),
        step(2, 11, 7, 5, [{ name: 'n', fieldPath: [], value: '7' }]),
      ],
    })
    const rows = traceRowsForFrame(report, 0)
    const names = (line: number) => rows
      .filter((row) => row.line === line)
      .flatMap((row) => row.variables.map((variable) => `${variable.access}:${variable.name}`))
    expect(names(10).sort()).to.deep.equal(['read:n', 'read:spare'])
    expect(names(11)).to.deep.equal(['write:n'])

    const lines = Array.from({ length: 12 }, () => '')
    lines[9] = 'int n = 1;'
    lines[10] = 'n = 7;'
    lines[11] = 'use(n);'
    const sourced = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      sources: new SourceIndex(new Map([['hold.c', lines.join('\n')]])),
      trace: [
        step(1, 10, 1, 5),
        step(2, 11, 7, 5, [{ name: 'n', fieldPath: [], value: '7' }]),
        step(3, 12, 7, 5),
      ],
    })
    const sourcedRows = traceRowsForFrame(sourced, 0)
    const sourcedNames = (line: number) => sourcedRows
      .filter((row) => row.line === line)
      .flatMap((row) => row.variables.map((variable) => `${variable.access}:${variable.name}`))
    expect(sourcedNames(10)).to.deep.equal(['read:n'])
    expect(sourcedNames(11)).to.deep.equal(['write:n'])
    expect(sourcedNames(12)).to.deep.equal(['read:n'])
  })

  it('drops an empty repeat of the same source line in one call', () => {
    const step = (
      locId: number,
      line: number,
      functionName = 'hold',
      stores?: { name: string, fieldPath: string[], value: string }[]
    ) => ({
      frameIndex: 0,
      locId,
      functionName,
      blockName: '',
      instructionOffset: locId,
      file: '',
      line,
      column: 0,
      manaUsed: 0,
      stores,
    })
    const textOf = (trace: ReturnType<typeof step>[], traceChanged = true) => formatReport(input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      traceChanged,
      trace,
    }))
    const blocks = (text: string) => (text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? '')
      .split('\n')
      .filter((line) => line.includes('block=#'))

    const filled = textOf([
      step(1, 22),
      step(2, 22, 'hold', [{ name: 'mask', fieldPath: [], value: '8' }]),
    ])
    expect(blocks(filled).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['2'])
    expect(filled).to.include('mask = 8')
    expect(filled).to.include('printed: 2 block entries')

    const both = textOf([
      step(1, 22, 'hold', [{ name: 'mask', fieldPath: [], value: '8' }]),
      step(2, 22, 'hold', [{ name: 'mask', fieldPath: [], value: '16' }]),
    ])
    expect(blocks(both).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1', '2'])
    expect(both).to.include('mask = 8')
    expect(both).to.include('mask = 16')

    const empty = textOf([step(1, 22), step(2, 22), step(3, 22)])
    expect(blocks(empty).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1'])

    const split = textOf([step(1, 22), step(2, 21), step(3, 22)])
    expect(blocks(split).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1', '2', '3'])

    const other = textOf([step(1, 22), step(2, 22, 'other'), step(3, 22)])
    expect(blocks(other).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1', '2', '3'])

    const reentry = textOf([step(1, 22), step(1, 22)])
    expect(blocks(reentry).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1', '1'])

    const off = textOf([step(1, 22), step(2, 22)], false)
    expect(blocks(off).map((line) => /block=#(\d+)/.exec(line)?.[1])).to.deep.equal(['1', '2'])

    const json = formatReportJson(input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      traceChanged: true,
      trace: [step(1, 22), step(2, 22)],
    }))
    expect(JSON.parse(json).trace).to.have.length(2)
  })

  it('keeps a char pointer as an address when a later line follows the character', () => {
    const charType = 1
    const constChar = 2
    const pointerType = 3
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setUint32(0, value, true)
      return bytes
    }
    const strlen = {
      name: 'strlen',
      frameBase: { kind: 'local' as const, index: 1 },
      vars: [{
        name: 's',
        type: pointerType,
        loc: { kind: 'fbreg' as const, offset: 12 },
        paramIndex: 0,
        declLine: 56,
      }],
      formals: [{ type: pointerType }],
    }
    const dwarf = {
      types: new Map([
        [charType, { kind: 'base', name: 'char', encoding: 6, byteSize: 1 }],
        [constChar, { kind: 'typedef', type: charType }],
        [pointerType, { kind: 'pointer', type: constChar, byteSize: 4 }],
      ]),
      subs: new Map([['strlen', strlen]]),
    }
    const step = (
      locId: number,
      line: number,
      localBits: bigint,
      slot: number,
      follow: number
    ) => ({
      frameIndex: 0,
      locId,
      functionName: 'strlen',
      blockName: '',
      instructionOffset: locId,
      file: '',
      line,
      column: 0,
      manaUsed: 0,
      locals: [{ localIndex: 0, wasmType: 0, bits: localBits }],
      memory: [{ offset: 12, bytes: i32(slot), follow: Uint8Array.of(follow) }],
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      trace: [
        step(1, 56, 0x407n, 0x407, 104),
        step(2, 58, 104n, 0x407, 104),
      ],
    })
    const text = formatReport(report)
    expect(text).to.include('s = 0x407')
    expect(text).to.not.include('s = 104')
  })

  it('prints the integer behind an int pointer', () => {
    const intType = 1
    const pointerType = 2
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const read = {
      name: 'read',
      vars: [{ name: 'p', type: pointerType, loc: { kind: 'fbreg' as const, offset: 12 } }],
      formals: [{ type: pointerType }],
    }
    const dwarf = {
      types: new Map([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [pointerType, { kind: 'pointer', type: intType, byteSize: 4 }],
      ]),
      subs: new Map([['read', read]]),
    }
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      trace: [{
        frameIndex: 0,
        locId: 1,
        functionName: 'read',
        blockName: '',
        instructionOffset: 1,
        file: '',
        line: 0,
        column: 0,
        manaUsed: 0,
        memory: [{ offset: 12, bytes: i32(0x100), follow: i32(9) }],
      }],
    })
    const text = formatReport(report)
    expect(text).to.include('p = 9')
    expect(text).to.not.include('p = 0x100')
  })

  it('prints only the struct field that changed when asked', () => {
    const intType = 1
    const pointType = 2
    const i32 = (value: number) => {
      const bytes = new Uint8Array(4)
      new DataView(bytes.buffer).setInt32(0, value, true)
      return bytes
    }
    const point = (x: number, y: number) => {
      const bytes = new Uint8Array(8)
      const view = new DataView(bytes.buffer)
      view.setInt32(0, x, true)
      view.setInt32(4, y, true)
      return bytes
    }
    const dwarf = {
      types: new Map([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [pointType, {
          kind: 'struct',
          name: 'Point',
          byteSize: 8,
          members: [
            { name: 'x', type: intType, offset: 0 },
            { name: 'y', type: intType, offset: 4 },
          ],
        }],
      ]),
      subs: new Map([
        ['demo', {
          name: 'demo',
          vars: [{ name: 'p', type: pointType, loc: { kind: 'fbreg' as const, offset: 8 } }],
        }],
        ['read', {
          name: 'read',
          vars: [{ name: 'n', type: intType, loc: { kind: 'fbreg' as const, offset: 4 } }],
        }],
      ]),
    }
    const step = (
      locId: number,
      functionName: string,
      bytes: Uint8Array,
      offset: number,
      stores?: { name: string; fieldPath: string[]; value: string }[]
    ) => ({
      frameIndex: 0,
      locId,
      functionName,
      blockName: '',
      instructionOffset: locId,
      file: '',
      line: 0,
      column: 0,
      manaUsed: 0,
      memory: [{ offset, bytes }],
      stores,
    })
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      dwarf: dwarf as ReportInput['dwarf'],
      traceChanged: true,
      trace: [
        step(1, 'demo', point(0, 0), 8),
        step(2, 'demo', point(5, 0), 8, [{ name: 'p', fieldPath: ['x'], value: '5' }]),
        step(3, 'demo', point(5, 7), 8, [{ name: 'p', fieldPath: ['y'], value: '7' }]),
        step(4, 'demo', point(5, 7), 8),
        step(5, 'read', i32(4), 4),
        step(3, 'demo', point(5, 8), 8, [{ name: 'p', fieldPath: ['y'], value: '8' }]),
        step(1, 'demo', point(1, 1), 8),
      ],
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline.split('\n')).to.deep.equal([
      '[0] stimulus process_data_event sock=0',
      '  trace: fn=demo block=#1  p = { x: 0, y: 0 }',
      '  trace: fn=demo block=#2  p.x = 5',
      '  trace: fn=demo block=#3  p.y = 7',
      '  trace: fn=demo block=#4',
      '  trace: fn=read block=#5  n = 4',
      '  trace: fn=demo block=#3  p.y = 8',
      '  trace: fn=demo block=#1  p = { x: 1, y: 1 }',
    ])
    const json = JSON.parse(formatReportJson(report)) as {
      trace: { variables: { name: string; type: string; value: string }[] }[]
    }
    expect(json.trace[1]!.variables).to.deep.equal([
      { name: 'p', type: 'Point', value: '{ x: 5, y: 0 }' },
    ])
    const stores = (json.trace[1] as { stores: { name: string; fieldPath: string[]; value: string }[] }).stores
    expect(stores).to.deep.equal([
      { name: 'p', fieldPath: ['x'], value: '5' },
    ])
  })

  it('prints a source file once, then the numbered line text', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'trace-src-'))
    const calc = path.join(root, 'src', 'calc.c')
    const other = path.join(root, 'src', 'other.cpp')
    const missing = path.join(root, 'missing.c')
    try {
      mkdirSync(path.dirname(calc), { recursive: true })
      const body = [
        'int calc(int n) {',
        '  int acc = 0;',
      ]
      while (body.length < 11) body.push(`pad ${body.length + 1}`)
      body.push('  return acc;')
      writeFileSync(calc, `${body.join('\n')}\n`)
      writeFileSync(other, 'void other() {}\n')
      const located = (
        file: string,
        line: number,
        frameIndex: number,
        functionName = 'calc'
      ) => ({
        frameIndex,
        locId: line,
        functionName,
        blockName: 'block',
        instructionOffset: 0,
        file,
        line,
        column: 1,
        manaUsed: 1,
      })
      const report = input({
        frames: [
          frame('process_data_event', 'stimulus'),
          frame('process_data_event', 'stimulus'),
        ],
        state: { index: 2, expectMatches: 0, stopped: true },
        trace: [
          located(calc, 2, 0),
          located(calc, 12, 0),
          located(other, 1, 0, 'other'),
          located(missing, 4, 0),
          located(calc, 2, 1),
        ],
      })
      const text = formatReport(report)
      const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
      const rel = (file: string) => path.relative(process.cwd(), file).split(path.sep).join('/')
      expect(timeline.split('\n')).to.deep.equal([
        '[0] stimulus process_data_event sock=0',
        `  source: ${rel(calc)}`,
        '    2    int acc = 0;',
        '   12    return acc;',
        `  source: ${rel(other)}`,
        '    1  void other() {}',
        '  trace: fn=calc block=block missing.c:4',
        '[1] stimulus process_data_event sock=0',
        `  source: ${rel(calc)}`,
        '    2    int acc = 0;',
      ])
      const json = JSON.parse(formatReportJson(report)) as { trace: { text: string }[] }
      expect(json.trace.map((entry) => entry.text)).to.deep.equal([
        ' 2    int acc = 0;',
        '12    return acc;',
        ' 1  void other() {}',
        'trace: fn=calc block=block missing.c:4',
        ' 2    int acc = 0;',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('omits startup traces and counts them once', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [
        {
          frameIndex: -1,
          locId: 1,
          functionName: 'start',
          blockName: 'block',
          instructionOffset: 0,
          manaUsed: 0,
        },
        {
          frameIndex: 0,
          locId: 3,
          functionName: 'echo',
          blockName: '',
          instructionOffset: 2,
          manaUsed: 10,
        },
      ],
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    expect(timeline).to.not.include('fn=start')
    expect(timeline).to.include('  trace: fn=echo block=#2')
    expect(text).to.include('printed: 1 block entries, omitted startup: 1')
    expect(text).to.not.include('[frame -1]')
    const json = JSON.parse(formatReportJson(report)) as { trace: { functionName: string }[] }
    expect(json.trace.map((entry) => entry.functionName)).to.deep.equal(['echo'])
  })

  it('prints startup when that fragment is selected', () => {
    const report = input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [
        {
          frameIndex: -1,
          locId: 1,
          functionName: 'start',
          blockName: 'block',
          instructionOffset: 0,
          manaUsed: 0,
        },
        {
          frameIndex: 0,
          locId: 3,
          functionName: 'echo',
          blockName: '',
          instructionOffset: 2,
          manaUsed: 10,
        },
      ],
      traceFrames: new Set([-1]),
      traceSelectionLabel: 'startup',
    })
    const text = formatReport(report)
    const timeline = text.split('timeline:\n')[1]?.split('\n\nmessages:')[0] ?? ''
    const lines = timeline.split('\n').filter((line) => line.length > 0)
    expect(lines[0]).to.equal('trace: fn=start block=block')
    expect(timeline).to.not.include('fn=echo')
    expect(text).to.include('printed: 1 block entries (startup), omitted: 1')
  })

  it('prints block lines only for the selected frame', () => {
    const report = input({
      frames: [
        frame('process_data_event', 'stimulus'),
        frame('process_data_event', 'stimulus'),
      ],
      state: { index: 2, expectMatches: 0, stopped: true },
      trace: [
        {
          frameIndex: 0,
          locId: 1,
          functionName: 'ok',
          blockName: '',
          instructionOffset: 0,
          manaUsed: 1,
        },
        {
          frameIndex: 1,
          locId: 2,
          functionName: 'boom',
          blockName: '',
          instructionOffset: 0,
          manaUsed: 2,
        },
      ],
      traceFrames: new Set([1]),
      traceSelectionLabel: 'frame 1',
    })
    const text = formatReport(report)
    expect(text).to.include('  trace: fn=boom block=#0')
    expect(text).to.not.include('fn=ok')
    expect(text).to.include('printed: 1 block entries (frame 1), omitted: 1')
    const json = JSON.parse(formatReportJson(report)) as { trace: { functionName: string }[] }
    expect(json.trace.map((entry) => entry.functionName)).to.deep.equal(['boom'])
  })
})

function opaque(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  new DataView(bytes.buffer).setUint32(0, 0x00ffffff, true)
  return bytes
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * dbg_token-shaped wire stream: host on socket 0, kv peer on socket 2,
 * a mana event with no socket, an ignore frame, and a Copy OUT mismatch
 * on the second expect (not the first frame and not the last).
 */
function tokenLikeReport(): ReportInput {
  const dir = kernelApi.direction
  const proc = 7
  const frames = parseMonitorFrames(concat([
    encodeMonitorFrame('process_bind_event', {
      _type: 'process_bind_event',
      process: proc,
      socket: 0,
      peer_process: 6,
      peer_socket: 0,
      direction: dir.BOTH,
    }),
    encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: proc,
      socket: 0,
      direction: dir.IN,
      amount: 28,
    }, opaque(28)),
    encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: proc,
      socket: 0,
      direction: dir.IN,
    }),
    encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: proc,
      socket: 2,
      direction: dir.OUT,
      amount: 19,
    }, opaque(19)),
    encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: proc,
      socket: 2,
      direction: dir.IN,
      amount: 6,
    }, opaque(6)),
    encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: proc,
      socket: 2,
      direction: dir.IN,
    }),
    encodeMonitorFrame('process_measure_mana_event', {
      _type: 'process_measure_mana_event',
      process: proc,
      new_mana: 40,
    }),
    encodeMonitorFrame('process_set_mana_limit_event', {
      _type: 'process_set_mana_limit_event',
      process: proc,
      mana_limit: 100000,
    }),
    encodeMonitorFrame('process_copy_event', {
      _type: 'process_copy_event',
      process: proc,
      socket: 0,
      direction: dir.OUT,
      amount: 12,
    }, opaque(12)),
    encodeMonitorFrame('process_unbind_event', {
      _type: 'process_unbind_event',
      process: proc,
      socket: 2,
      peer_process: 9,
      peer_socket: 0,
      direction: dir.BOTH,
    }),
    encodeMonitorFrame('process_data_event', {
      _type: 'process_data_event',
      process: proc,
      socket: 0,
      direction: dir.OUT,
    }),
    encodeMonitorFrame('process_drain_event', {
      _type: 'process_drain_event',
      process: proc,
      socket: 0,
      direction: dir.OUT,
    }),
  ]))

  return {
    dump: {
      formatVersion: 1,
      session: {
        name: 'fixture-dbg_token',
        processId: proc,
        status: 'OPEN',
        error: '',
        labels: { sample: 'dbg_token' },
      },
      anchor: {
        snapshotUid: 12,
        manaUsed: 40,
        manaLimit: 100000,
        memorySize: 131072,
      },
      code: new Uint8Array(245760),
      memory: new Uint8Array(131072),
      events: new Uint8Array(0),
      bindings: {
        processId: proc,
        bindings: [
          { socket: 0, peerProcess: 6, peerSocket: 0, direction: dir.BOTH },
          { socket: 2, peerProcess: 9, peerSocket: 0, direction: dir.BOTH },
        ],
      },
      registries: new Map(),
    },
    frames,
    state: { index: 9, expectMatches: 1, stopped: true },
    error: { message: 'Copy OUT mismatch on socket 0: actual=12b expected=12b' },
  }
}

const TOKEN_REPORT = `\
session: fixture-dbg_token
process: 7
status: OPEN
snapshot: 12
mana: 40 / 100000
memory: 131072 bytes
code: 245760 bytes
frames: 12
bindings: 2

timeline:
[0] topology process_bind_event sock=0 peer=6:0 dir=BOTH
[1] stimulus process_copy_event sock=0 in=28b
[2] stimulus process_data_event sock=0
[3] expect process_copy_event sock=2 out=19b
[4] stimulus process_copy_event sock=2 in=6b
[5] stimulus process_data_event sock=2
[6] stimulus process_measure_mana_event
[7] stimulus process_set_mana_limit_event
[8] expect process_copy_event sock=0 out=12b
[9] topology process_unbind_event sock=2 peer=9:0 dir=BOTH
[10] ignore process_data_event sock=0
[11] stimulus process_drain_event sock=0

messages:
[in sock=0 frames=1] incomplete (28b)
[out sock=2 frames=3] incomplete (19b)
[in sock=2 frames=4] incomplete (6b)
[out sock=0 frames=8] incomplete (12b)

result: replay error
failed at frame: 8
error: Copy OUT mismatch on socket 0: actual=12b expected=12b
expect matches: 1
`

describe('formatReport token-like session', () => {
  it('prints the full multi-socket timeline, including the frame after the failure', () => {
    const report = tokenLikeReport()
    expect(report.frames).to.have.length(12)
    expect(classifyOutcome(report)).to.equal('replay-error')
    expect(exitCodeFor(classifyOutcome(report))).to.equal(2)
    expect(formatReport(report)).to.equal(TOKEN_REPORT)

    const json = JSON.parse(formatReportJson(report)) as {
      outcome: string
      exitCode: number
      failedFrame: number
      expectMatches: number
      bindingCount: number
      frameCount: number
      timeline: string[]
    }
    expect(json.outcome).to.equal('replay-error')
    expect(json.exitCode).to.equal(2)
    expect(json.failedFrame).to.equal(8)
    expect(json.expectMatches).to.equal(1)
    expect(json.bindingCount).to.equal(2)
    expect(json.frameCount).to.equal(12)
    expect(json.timeline.join('\n')).to.equal(
      TOKEN_REPORT.split('timeline:\n')[1]?.split('\n\nmessages:')[0]
    )
  })
})

describe('formatReport rpc messages', () => {
  it('prints decoded calls, a split frame, a peer socket, and an error', () => {
    const text = formatReport(sampleRpcReport())
    const messages = text.split('messages:\n')[1]?.split('\nresult:')[0]?.trim()
    expect(messages).to.equal([
      '[in sock=0 frames=0] #1 DbgHello.hello()',
      '[out sock=0 frames=2] #1 DbgHello.hello -> "hello"',
      '[in sock=0 frames=3,4] #2 DbgHello.fib(n=10)',
      '[out sock=0 frames=6] #2 DbgHello.fib -> 55',
      '[out sock=2 frames=8] #3 DbgKv.put(key="alpha", value="one")',
      '[in sock=2 frames=9] #3 DbgKv.put -> void',
      '[out sock=2 frames=10] #4 DbgKv.get(key="missing")',
      '[in sock=2 frames=11] #4 DbgKv.get error runtime_error "missing"',
    ].join('\n'))
  })
})

describe('resolveTraceFrames', () => {
  const frames = [
    frame('process_copy_event', 'stimulus'),
    frame('process_data_event', 'stimulus'),
    frame('process_copy_event', 'expect', { payload: new Uint8Array(1) }),
  ]
  const messages = [{
    direction: 'in' as const,
    socket: 0,
    frameIndices: [0],
    rpc: { kind: 'request', requestId: '1' },
  }]

  it('resolves request 1 to the following data frame', () => {
    const resolved = resolveTraceFrames(
      { startup: false, frames: [], requests: [1] },
      frames,
      messages
    )
    expect(resolved).to.be.instanceOf(Set)
    expect([...(resolved as Set<number>)]).to.deep.equal([1])
  })

  it('unions startup with that request', () => {
    const resolved = resolveTraceFrames(
      { startup: true, frames: [], requests: [1] },
      frames,
      messages
    )
    expect([...(resolved as Set<number>)]).to.deep.equal([-1, 1])
  })

  it('rejects an unknown request and a frame past the end', () => {
    expect(() => resolveTraceFrames(
      { startup: false, frames: [], requests: [9] },
      frames,
      messages
    )).to.throw(/unknown request 9/)
    expect(() => resolveTraceFrames(
      { startup: false, frames: [{ raw: '9', from: 9, to: 9 }], requests: [] },
      frames,
      messages
    )).to.throw(/past the end/)
  })
})

describe('parseArgs', () => {
  it('reads a path, registry, and format', () => {
    const args = parseArgs(['rec.waosrec', '--registry', 'reg.bin', '--format', 'json'])
    expect(args.path).to.equal('rec.waosrec')
    expect(args.registry).to.equal('reg.bin')
    expect(args.format).to.equal('json')
    expect(args.trace).to.equal(false)
  })

  it('accepts --trace', () => {
    const args = parseArgs(['rec.waosrec', '--trace'])
    expect(args.trace).to.equal(true)
    expect(args.traceLines).to.equal(false)
    expect(args.traceLocals).to.equal(false)
    expect(args.traceGlobals).to.equal(false)
    expect(args.traceChanged).to.equal(false)
    expect(args.traceStores).to.equal(false)
    expect(args.traceSelection.startup).to.equal(false)
    expect(args.traceSelection.frames).to.have.length(0)
    expect(args.traceSelection.requests).to.have.length(0)
  })

  it('accepts a repeated --trace-file', () => {
    const args = parseArgs([
      'rec.waosrec',
      '--trace',
      '--trace-file=probe.cpp',
      '--trace-file',
      'other.cpp',
    ])
    expect(args.traceFiles).to.deep.equal(['probe.cpp', 'other.cpp'])
  })

  it('parses startup, frame ranges, and request ids', () => {
    const args = parseArgs([
      'rec.waosrec',
      '--trace',
      '--trace-startup',
      '--trace-frame=1:4',
      '--trace-frame',
      '4:',
      '--trace-request=#2',
    ])
    expect(args.traceSelection.startup).to.equal(true)
    expect(args.traceSelection.frames.map((spec) => spec.raw)).to.deep.equal(['1:4', '4:'])
    expect(args.traceSelection.requests).to.deep.equal([2])
  })

  it('rejects a trace selector without --trace', () => {
    expect(() => parseArgs(['rec.waosrec', '--trace-lines'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-locals'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-globals'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-changed'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-stores'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-expand=a.c:1:p'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-depth=4'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-frame=1'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-file=probe.cpp'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace-window=4'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace', '--trace-window=0'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace', '--no-trace', '--trace-lines'])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace', '--trace-frame='])).to.throw(CliUsageError)
    expect(() => parseArgs(['rec.waosrec', '--trace', '--trace-request=nope'])).to.throw(CliUsageError)
  })

  it('accepts --no-trace after --trace and the reverse', () => {
    expect(parseArgs(['rec.waosrec', '--trace', '--no-trace']).trace).to.equal(false)
    expect(parseArgs(['rec.waosrec', '--no-trace', '--trace']).trace).to.equal(true)
    expect(parseArgs(['rec.waosrec', '--trace', '--trace-window=2']).traceWindow).to.equal(2)
  })

  it('keeps the last trace entries up to the anchor frame', () => {
    const step = (locId: number, frameIndex: number) => ({
      frameIndex,
      locId,
      functionName: 'hold',
      blockName: '',
      instructionOffset: locId,
      file: '',
      line: 0,
      column: 0,
      manaUsed: 0,
    })
    const clean = formatReport(input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [step(1, 0), step(2, 0), step(3, 0)],
      traceWindow: 2,
    }))
    expect(clean).to.include('block=#2')
    expect(clean).to.include('block=#3')
    expect(clean).to.not.include('block=#1')
    expect(clean).to.include('printed: 2 block entries (window), omitted: 1')
    const json = JSON.parse(formatReportJson(input({
      frames: [frame('process_data_event', 'stimulus')],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [step(1, 0), step(2, 0), step(3, 0)],
      traceWindow: 2,
    }))) as { trace: unknown[] }
    expect(json.trace).to.have.length(2)

    const failed = formatReport(input({
      frames: [
        frame('process_error_event', 'stimulus'),
        frame('process_data_event', 'stimulus'),
      ],
      state: { index: 1, expectMatches: 0, stopped: true },
      trace: [step(1, 0), step(2, 1)],
      traceWindow: 5,
    }))
    expect(failed).to.include('process_error_event')
    expect(failed).to.include('block=#1')
    expect(failed).to.not.include('block=#2')
    expect(failed).to.not.include('process_data_event')
  })

  it('rejects a missing path', () => {
    expect(() => parseArgs([])).to.throw(CliUsageError)
  })

  it('parses an expand and clamps it with --trace-depth', () => {
    const args = parseArgs([
      'rec.waosrec',
      '--trace',
      '--trace-depth=4',
      '--trace-expand=scene.cpp:88:root',
      '--trace-expand=scene.cpp:90:next:2',
    ])
    expect(args.traceLines).to.equal(true)
    expect(args.traceLocals).to.equal(true)
    expect(args.traceDepth).to.equal(4)
    expect(args.traceExpands).to.deep.equal([
      { file: 'scene.cpp', line: 88, name: 'root', depth: 4 },
      { file: 'scene.cpp', line: 90, name: 'next', depth: 2 },
    ])
    expect(() => parseArgs([
      'rec.waosrec',
      '--trace',
      '--trace-depth=4',
      '--trace-expand=scene.cpp:88:root:6',
    ])).to.throw(CliUsageError)
    expect(parseArgs(['rec.waosrec', '--trace', '--trace-depth=4']).traceDepth).to.equal(4)
  })

  it('rejects an unknown format', () => {
    expect(() => parseArgs(['rec.waosrec', '--format', 'yaml'])).to.throw(CliUsageError)
  })
})

describe('shared buffer frames', () => {
  it('prints process_buffer_event with the action and length', () => {
    const frame: DecodedFrame = {
      typeName: 'process_buffer_event',
      header: { buffer_id: 7, len: 4, action: 2, process: 3 },
      payload: new Uint8Array([9, 8, 7, 6]),
      offset: 0,
      class: 'stimulus',
    }
    expect(frameLine(0, frame)).to.equal('[0] stimulus process_buffer_event in=4b buf=7 borrow len=4')
  })
})
