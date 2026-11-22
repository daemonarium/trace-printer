import { expect } from 'chai'
import { TypeDescription, TypeKind } from '@daemonarium/rpc'
import { arrayValue, scalarValue, structValue } from '../../src/traceFormat.js'
import { rpcValueToTraceValue } from '../../src/derivedView.js'

const sint32 = TypeDescription.create({ name: 'sint32', kind: TypeKind.SignedInteger32 })

describe('rpcValueToTraceValue', () => {
  it('keeps a scalar as its text', () => {
    expect(rpcValueToTraceValue(100, sint32)).to.deep.equal(scalarValue('100'))
    expect(rpcValueToTraceValue(false, TypeDescription.create({ name: 'bool', kind: TypeKind.Boolean })))
      .to.deep.equal(scalarValue('false'))
  })

  it('names an enum member', () => {
    const color = TypeDescription.create({
      name: 'color',
      kind: TypeKind.Enum,
      enumMembers: [
        { name: 'red', value: 0 },
        { name: 'blue', value: 1 },
      ],
    })
    expect(rpcValueToTraceValue(1, color)).to.deep.equal(scalarValue('blue'))
  })

  it('walks a struct by its members', () => {
    const point = TypeDescription.create({
      name: 'point',
      kind: TypeKind.Object,
      members: [
        { name: 'x', type: sint32, annotations: [] },
        { name: 'y', type: sint32, annotations: [] },
      ],
    })
    expect(rpcValueToTraceValue({ x: 1, y: 2 }, point)).to.deep.equal(structValue([
      { name: 'x', value: scalarValue('1') },
      { name: 'y', value: scalarValue('2') },
    ]))
  })

  it('walks an array and a map', () => {
    const nums = TypeDescription.create({
      name: 'nums',
      kind: TypeKind.Array,
      item: sint32,
    })
    expect(rpcValueToTraceValue([3, 4], nums)).to.deep.equal(arrayValue([
      scalarValue('3'),
      scalarValue('4'),
    ]))
    const pairs = TypeDescription.create({
      name: 'pairs',
      kind: TypeKind.Map,
      key: TypeDescription.create({ name: 'string', kind: TypeKind.String }),
      item: sint32,
    })
    expect(rpcValueToTraceValue({ left: 1 }, pairs)).to.deep.equal(arrayValue([
      structValue([
        { name: 'key', value: scalarValue('left') },
        { name: 'value', value: scalarValue('1') },
      ]),
    ]))
  })
})
