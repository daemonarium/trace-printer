import { expect } from 'chai'
import { traceFault } from '../../src/traceView.js'
import type { TraceLine } from '../../src/traceFormat.js'

function row(lineNo: number, text: string): TraceLine {
  return { file: 'dbg_calc.hpp', line: lineNo, text, variables: [] }
}

describe('traceFault', () => {
  const div = row(100, 'acc = acc / entered')
  const zero = row(0, '')

  it('selects the last source row of the frame that trapped', () => {
    const fault = traceFault(
      { index: 4, lastError: { message: 'integer divide by zero' } },
      [],
      [[], [], [], [row(96, 'acc = acc - entered'), div, zero]],
    )
    expect(fault).to.deep.equal({
      frameIndex: 3,
      message: 'integer divide by zero',
      row: div,
    })
  })

  it('keeps the message when the frame has no source line', () => {
    const fault = traceFault(
      { index: 1, lastError: { message: 'unreachable' } },
      [],
      [[zero]],
    )
    expect(fault).to.deep.equal({ frameIndex: 0, message: 'unreachable', row: null })
  })

  it('returns null for a clean recording', () => {
    expect(traceFault(
      { index: 2 },
      [{ typeName: 'process_data_event', header: {} }],
      [[]],
    )).to.equal(null)
    expect(traceFault(
      { index: 1 },
      [{ typeName: 'process_error_event', header: { error: '' } }],
      [[]],
    )).to.equal(null)
  })

  it('uses the process error text when replay itself is clean', () => {
    const stopped = row(64, 'co_return;')
    const fault = traceFault(
      { index: 2 },
      [
        { typeName: 'process_data_event', header: {} },
        { typeName: 'process_error_event', header: { error: 'unreachable' } },
      ],
      [[], [stopped]],
    )
    expect(fault).to.deep.equal({ frameIndex: 1, message: 'unreachable', row: stopped })
  })
})
