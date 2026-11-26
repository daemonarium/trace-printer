import {
  CodecRegistry,
  FlatReader,
  FlatWriter,
  TypeDescription,
  TypeKind,
  TypeRegistry,
  deserializeValueByType,
  serializeValueByType,
  type JsonValue,
  type TypeMember,
} from '@daemonarium/rpc'

export type TraceAccess = 'read' | 'write'
export type TraceValueKind = 'scalar' | 'struct' | 'array'

export interface TraceValue {
  kind: TraceValueKind
  text: string
  fields: TraceField[]
  items: TraceValue[]
}

export interface TraceField {
  name: string
  value: TraceValue
}

export interface TraceVariable {
  name: string
  access: TraceAccess
  value: TraceValue
}

/** One source line of a frame. Not a finished text report line. */
export interface TraceLine {
  file: string
  line: number
  /** Source column from the loc map. 0 when the module has no column. */
  column?: number
  /** Loc-map function, including a coroutine clone suffix such as `(resume)`. */
  functionName?: string
  text: string
  variables: TraceVariable[]
}

const ACCESS_NAMES: TraceAccess[] = ['read', 'write']
const KIND_NAMES: TraceValueKind[] = ['scalar', 'struct', 'array']

function member(name: string, type: TypeDescription): TypeMember {
  return { name, type, annotations: [] }
}

function enumType(name: string, names: string[]): TypeDescription {
  return TypeDescription.create({
    name,
    kind: TypeKind.Enum,
    enumMembers: names.map((memberName, value) => ({ name: memberName, value })),
  })
}

/** Registry of the trace line. Built from the kinds the RPC codec already writes. */
export function createTraceRegistry(): TypeRegistry {
  const registry = new TypeRegistry()
  const stringType = registry.getTypeByName('string')!
  const uint32Type = registry.getTypeByName('uint32')!
  const access = enumType('trace_access', ACCESS_NAMES)
  const kind = enumType('trace_value_kind', KIND_NAMES)
  const value = TypeDescription.create({ name: 'trace_value', kind: TypeKind.Object })
  const field = TypeDescription.create({
    name: 'trace_field',
    kind: TypeKind.Object,
    members: [
      member('name', stringType),
      member('value', value),
    ],
  })
  const fieldList = TypeDescription.create({
    name: 'trace_field_list',
    kind: TypeKind.Array,
    item: field,
  })
  const valueList = TypeDescription.create({
    name: 'trace_value_list',
    kind: TypeKind.Array,
    item: value,
  })
  value.members = [
    member('kind', kind),
    member('text', stringType),
    member('fields', fieldList),
    member('items', valueList),
  ]
  const variable = TypeDescription.create({
    name: 'trace_variable',
    kind: TypeKind.Object,
    members: [
      member('name', stringType),
      member('access', access),
      member('value', value),
    ],
  })
  const variableList = TypeDescription.create({
    name: 'trace_variable_list',
    kind: TypeKind.Array,
    item: variable,
  })
  const line = TypeDescription.create({
    name: 'trace_line',
    kind: TypeKind.Object,
    members: [
      member('file', stringType),
      member('line', uint32Type),
      member('column', uint32Type),
      member('functionName', stringType),
      member('text', stringType),
      member('variables', variableList),
    ],
  })
  for (const type of [access, kind, value, field, fieldList, valueList, variable, variableList, line]) {
    registry.registerType(type)
  }
  return registry
}

export function scalarValue(text: string): TraceValue {
  return { kind: 'scalar', text, fields: [], items: [] }
}

export function structValue(fields: TraceField[]): TraceValue {
  return { kind: 'struct', text: '', fields, items: [] }
}

export function arrayValue(items: TraceValue[]): TraceValue {
  return { kind: 'array', text: '', fields: [], items }
}

/** Same spelling the text report uses for a structured value. */
export function formatTraceValue(value: TraceValue): string {
  if (value.kind === 'scalar') return value.text
  if (value.kind === 'struct') {
    const parts = value.fields.map((field) => `${field.name}: ${formatTraceValue(field.value)}`)
    return `{ ${parts.join(', ')} }`
  }
  return `[${value.items.map(formatTraceValue).join(', ')}]`
}

export function formatTraceAssignment(variable: TraceVariable): string {
  return `${variable.name} = ${formatTraceValue(variable.value)}`
}

export function serializeTraceLine(line: TraceLine): Uint8Array {
  const registry = createTraceRegistry()
  const type = registry.getTypeByName('trace_line')!
  const codecs = new CodecRegistry()
  const writer = new FlatWriter(codecs)
  serializeValueByType(writer, registry, type, line as unknown as JsonValue)
  writer.writeRest()
  return writer.toUint8Array()
}

export function deserializeTraceLine(bytes: Uint8Array): TraceLine {
  const registry = createTraceRegistry()
  const type = registry.getTypeByName('trace_line')!
  const codecs = new CodecRegistry()
  const reader = new FlatReader(bytes, codecs)
  let result: JsonValue = null
  deserializeValueByType(reader, registry, type, (value) => {
    result = value
  })
  reader.readRest()
  return readTraceLine(result)
}

function readEnum<T extends string>(names: readonly T[], value: JsonValue): T {
  if (typeof value === 'string' && (names as readonly string[]).includes(value)) return value as T
  const index = Number(value)
  const name = names[index]
  if (!name) throw new Error(`Unknown trace enum value ${String(value)}`)
  return name
}

function readTraceValue(value: JsonValue): TraceValue {
  const row = value as Record<string, JsonValue>
  const fields = Array.isArray(row.fields) ? row.fields.map(readTraceField) : []
  const items = Array.isArray(row.items) ? row.items.map(readTraceValue) : []
  return {
    kind: readEnum(KIND_NAMES, row.kind ?? null),
    text: typeof row.text === 'string' ? row.text : '',
    fields,
    items,
  }
}

function readTraceField(value: JsonValue): TraceField {
  const row = value as Record<string, JsonValue>
  return {
    name: String(row.name ?? ''),
    value: readTraceValue(row.value ?? null),
  }
}

function readTraceVariable(value: JsonValue): TraceVariable {
  const row = value as Record<string, JsonValue>
  return {
    name: String(row.name ?? ''),
    access: readEnum(ACCESS_NAMES, row.access ?? null),
    value: readTraceValue(row.value ?? null),
  }
}

function readTraceLine(value: JsonValue): TraceLine {
  const row = value as Record<string, JsonValue>
  const variables = Array.isArray(row.variables) ? row.variables.map(readTraceVariable) : []
  return {
    file: String(row.file ?? ''),
    line: Number(row.line ?? 0),
    column: Number(row.column ?? 0),
    functionName: typeof row.functionName === 'string' ? row.functionName : '',
    text: String(row.text ?? ''),
    variables,
  }
}
