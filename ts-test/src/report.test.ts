import { expect } from 'chai'
import { kernelApi } from '@daemonarium/kernel'
import { encodeMonitorFrame, parseMonitorFrames } from '@daemonarium/replay'
import type { DecodedFrame, RecordingDump } from '@daemonarium/replay'
import { parseArgs, CliUsageError } from '../../src/args.js'
import {
  classifyOutcome,
  exitCodeFor,
  formatReport,
  formatReportJson,
  type ReportInput,
} from '../../src/report.js'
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

describe('parseArgs', () => {
  it('reads a path, registry, and format', () => {
    const args = parseArgs(['rec.waosrec', '--registry', 'reg.bin', '--format', 'json'])
    expect(args.path).to.equal('rec.waosrec')
    expect(args.registry).to.equal('reg.bin')
    expect(args.format).to.equal('json')
  })

  it('rejects a missing path', () => {
    expect(() => parseArgs([])).to.throw(CliUsageError)
  })

  it('rejects an unknown format', () => {
    expect(() => parseArgs(['rec.waosrec', '--format', 'yaml'])).to.throw(CliUsageError)
  })
})
