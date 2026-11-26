import { expect } from 'chai'
import {
  deserializeTraceLine,
  formatTraceValue,
  serializeTraceLine,
  type TraceLine,
} from '../../src/traceFormat.js'

describe('traceFormat', () => {
  it('round-trips a line with a nested value, a write, and a read', () => {
    const line: TraceLine = {
      file: 'dbg_calc.hpp',
      line: 96,
      column: 7,
      functionName: 'DbgCalc::minus()',
      text: 'acc = acc - entered',
      variables: [
        {
          name: 'point',
          access: 'write',
          value: {
            kind: 'struct',
            text: '',
            fields: [
              {
                name: 'x',
                value: { kind: 'scalar', text: '0', fields: [], items: [] },
              },
              {
                name: 'ys',
                value: {
                  kind: 'array',
                  text: '',
                  fields: [],
                  items: [{ kind: 'scalar', text: '1', fields: [], items: [] }],
                },
              },
            ],
            items: [],
          },
        },
        {
          name: 'mem',
          access: 'read',
          value: { kind: 'scalar', text: '0', fields: [], items: [] },
        },
      ],
    }
    expect(formatTraceValue(line.variables[0]!.value)).to.equal('{ x: 0, ys: [1] }')
    const restored = deserializeTraceLine(serializeTraceLine(line))
    expect(restored).to.deep.equal(line)
  })
})
