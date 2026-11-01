import {
  customSection,
  type ExpandField,
  type MemoryPlanSite,
  type MemoryPlanVar,
} from '@daemonarium/replay'

const DW_TAG_ARRAY = 0x01
const DW_TAG_CLASS = 0x02
const DW_TAG_FORMAL = 0x05
const DW_TAG_LEXICAL = 0x0b
const DW_TAG_MEMBER = 0x0d
const DW_TAG_POINTER = 0x0f
const DW_TAG_COMPILE_UNIT = 0x11
const DW_TAG_STRUCTURE = 0x13
const DW_TAG_TYPEDEF = 0x16
const DW_TAG_SUBRANGE = 0x21
const DW_TAG_BASE = 0x24
const DW_TAG_CONST = 0x26
const DW_TAG_SUBPROGRAM = 0x2e
const DW_TAG_TEMPLATE_TYPE = 0x2f
const DW_TAG_VARIABLE = 0x34
const DW_TAG_VOLATILE = 0x35
const DW_TAG_RESTRICT = 0x37
const DW_TAG_NAMESPACE = 0x39

const DW_AT_NAME = 0x03
const DW_AT_BYTE_SIZE = 0x0b
const DW_AT_LOCATION = 0x02
const DW_AT_DATA_MEMBER_LOCATION = 0x38
const DW_AT_COUNT = 0x37
const DW_AT_UPPER_BOUND = 0x2f
const DW_AT_TYPE = 0x49
const DW_AT_ENCODING = 0x3e
const DW_AT_FRAME_BASE = 0x40
const DW_AT_LINKAGE_NAME = 0x6e

const DW_FORM_ADDR = 0x01
const DW_FORM_BLOCK2 = 0x03
const DW_FORM_BLOCK4 = 0x04
const DW_FORM_DATA2 = 0x05
const DW_FORM_DATA4 = 0x06
const DW_FORM_DATA8 = 0x07
const DW_FORM_STRING = 0x08
const DW_FORM_BLOCK = 0x09
const DW_FORM_BLOCK1 = 0x0a
const DW_FORM_DATA1 = 0x0b
const DW_FORM_FLAG = 0x0c
const DW_FORM_SDATA = 0x0d
const DW_FORM_STRP = 0x0e
const DW_FORM_UDATA = 0x0f
const DW_FORM_REF_ADDR = 0x10
const DW_FORM_REF1 = 0x11
const DW_FORM_REF2 = 0x12
const DW_FORM_REF4 = 0x13
const DW_FORM_REF8 = 0x14
const DW_FORM_REF_UDATA = 0x15
const DW_FORM_SEC_OFFSET = 0x17
const DW_FORM_EXPRLOC = 0x18
const DW_FORM_FLAG_PRESENT = 0x19
const DW_FORM_IMPLICIT_CONST = 0x21

const DW_OP_FBREG = 0x91
const DW_OP_WASM_LOCATION = 0xed
const DW_OP_STACK_VALUE = 0x9f
const DW_OP_PLUS_UCONST = 0x23
const DW_OP_CONSTU = 0x10
const DW_OP_CONSTS = 0x11

const WRAPPER_TAGS = new Set([DW_TAG_TYPEDEF, DW_TAG_CONST, DW_TAG_VOLATILE, DW_TAG_RESTRICT])

export interface DwarfBaseType {
  kind: 'base'
  name: string
  encoding: number
  byteSize: number
}

export interface DwarfPointerType {
  kind: 'pointer'
  type: number
  byteSize: number
}

export interface DwarfMember {
  name: string
  type: number
  offset: number
}

export interface DwarfStructType {
  kind: 'struct'
  name: string
  byteSize: number
  members: DwarfMember[]
  /** DW_TAG_template_type_parameter children, in source order. */
  params?: number[]
}

export interface DwarfArrayType {
  kind: 'array'
  element: number
  count: number
  byteSize: number
}

export interface DwarfTypedefType {
  kind: 'typedef'
  type: number
}

export type DwarfType = DwarfBaseType | DwarfPointerType | DwarfStructType | DwarfArrayType | DwarfTypedefType

export type WasmLocation =
  | { kind: 'local'; index: number }
  | { kind: 'global'; index: number }
  | { kind: 'fbreg'; offset: number }

export interface DwarfVar {
  name: string
  type: number
  loc: WasmLocation
}

export interface DwarfSubprogram {
  name: string
  frameBase?: { kind: 'local' | 'global'; index: number }
  vars: DwarfVar[]
}

export interface DwarfInfo {
  types: Map<number, DwarfType>
  subs: Map<string, DwarfSubprogram>
}

interface AttrValue {
  num?: number
  str?: string
  bytes?: Uint8Array
  ref?: number
  flag?: boolean
}

interface AbbrevAttr {
  attr: number
  form: number
  implicit?: number
}

interface Abbrev {
  tag: number
  children: boolean
  attrs: AbbrevAttr[]
}

interface Die {
  offset: number
  tag: number
  attrs: Map<number, AttrValue>
  children: Die[]
}

function readUleb(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0
  let shift = 0
  let next = offset
  // libc++ const values such as ULLONG_MAX are 10-byte ulebs. The numeric
  // value past 2^53 is unused; the cursor still has to land on the next field.
  while (next < bytes.length && shift <= 63) {
    const byte = bytes[next]!
    next += 1
    result += (byte & 0x7f) * (2 ** shift)
    if ((byte & 0x80) === 0) return { value: result, next }
    shift += 7
  }
  throw new Error('truncated DWARF uleb')
}

function readSleb(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0
  let shift = 0
  let next = offset
  let byte = 0
  while (next < bytes.length && shift <= 63) {
    byte = bytes[next]!
    next += 1
    result += (byte & 0x7f) * (2 ** shift)
    shift += 7
    if ((byte & 0x80) === 0) break
  }
  if ((byte & 0x80) !== 0) throw new Error('truncated DWARF sleb')
  if (shift < 64 && (byte & 0x40) !== 0) result -= 2 ** shift
  return { value: result, next }
}

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8)
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0
}

function cString(bytes: Uint8Array, offset: number): string {
  let end = offset
  while (end < bytes.length && bytes[end] !== 0) end += 1
  return new TextDecoder().decode(bytes.subarray(offset, end))
}

function parseAbbrevs(bytes: Uint8Array, offset: number): Map<number, Abbrev> {
  const table = new Map<number, Abbrev>()
  let cursor = offset
  while (cursor < bytes.length) {
    const code = readUleb(bytes, cursor)
    cursor = code.next
    if (code.value === 0) break
    const tag = readUleb(bytes, cursor)
    cursor = tag.next
    const children = bytes[cursor] === 1
    cursor += 1
    const attrs: AbbrevAttr[] = []
    while (cursor < bytes.length) {
      const attr = readUleb(bytes, cursor)
      cursor = attr.next
      const form = readUleb(bytes, cursor)
      cursor = form.next
      if (attr.value === 0 && form.value === 0) break
      let implicit: number | undefined
      if (form.value === DW_FORM_IMPLICIT_CONST) {
        const extra = readSleb(bytes, cursor)
        implicit = extra.value
        cursor = extra.next
      }
      attrs.push({ attr: attr.value, form: form.value, implicit })
    }
    table.set(code.value, { tag: tag.value, children, attrs })
  }
  return table
}

function readForm(
  info: Uint8Array,
  strings: Uint8Array,
  cursor: number,
  form: number,
  addressSize: number,
  unitStart: number,
  implicit?: number
): { value: AttrValue; next: number } {
  const need = (size: number) => {
    if (cursor + size > info.length) throw new Error('truncated DWARF form')
  }
  switch (form) {
    case DW_FORM_ADDR: {
      need(addressSize)
      const num = addressSize === 4 ? readU32(info, cursor) : readU16(info, cursor)
      return { value: { num }, next: cursor + addressSize }
    }
    case DW_FORM_DATA1:
    case DW_FORM_FLAG:
    case DW_FORM_REF1:
      need(1)
      return {
        value: form === DW_FORM_REF1 ? { ref: unitStart + info[cursor]! } : { num: info[cursor]! },
        next: cursor + 1,
      }
    case DW_FORM_DATA2:
    case DW_FORM_REF2:
      need(2)
      return {
        value: form === DW_FORM_REF2
          ? { ref: unitStart + readU16(info, cursor) }
          : { num: readU16(info, cursor) },
        next: cursor + 2,
      }
    case DW_FORM_DATA4:
    case DW_FORM_SEC_OFFSET:
    case DW_FORM_REF_ADDR:
    case DW_FORM_REF4:
      need(4)
      return {
        value: form === DW_FORM_REF4 || form === DW_FORM_REF_ADDR
          ? { ref: unitStart + readU32(info, cursor) }
          : { num: readU32(info, cursor) },
        next: cursor + 4,
      }
    case DW_FORM_DATA8:
    case DW_FORM_REF8:
      need(8)
      return {
        value: form === DW_FORM_REF8 ? { ref: unitStart + readU32(info, cursor) } : { num: readU32(info, cursor) },
        next: cursor + 8,
      }
    case DW_FORM_STRING: {
      const text = cString(info, cursor)
      return { value: { str: text }, next: cursor + text.length + 1 }
    }
    case DW_FORM_STRP: {
      need(4)
      const at = readU32(info, cursor)
      return { value: { str: strings.length > 0 ? cString(strings, at) : '' }, next: cursor + 4 }
    }
    case DW_FORM_UDATA:
    case DW_FORM_REF_UDATA: {
      const num = readUleb(info, cursor)
      return {
        value: form === DW_FORM_REF_UDATA ? { ref: unitStart + num.value } : { num: num.value },
        next: num.next,
      }
    }
    case DW_FORM_SDATA: {
      const num = readSleb(info, cursor)
      return { value: { num: num.value }, next: num.next }
    }
    case DW_FORM_BLOCK1:
    case DW_FORM_BLOCK2:
    case DW_FORM_BLOCK4:
    case DW_FORM_BLOCK:
    case DW_FORM_EXPRLOC: {
      let length = 0
      let next = cursor
      if (form === DW_FORM_BLOCK1) {
        need(1)
        length = info[cursor]!
        next = cursor + 1
      } else if (form === DW_FORM_BLOCK2) {
        need(2)
        length = readU16(info, cursor)
        next = cursor + 2
      } else if (form === DW_FORM_BLOCK4) {
        need(4)
        length = readU32(info, cursor)
        next = cursor + 4
      } else {
        const counted = readUleb(info, cursor)
        length = counted.value
        next = counted.next
      }
      if (next + length > info.length) throw new Error('truncated DWARF block')
      return { value: { bytes: info.slice(next, next + length) }, next: next + length }
    }
    case DW_FORM_FLAG_PRESENT:
      return { value: { flag: true }, next: cursor }
    case DW_FORM_IMPLICIT_CONST:
      return { value: { num: implicit ?? 0 }, next: cursor }
    default:
      throw new Error(`unsupported DWARF form ${form}`)
  }
}

function readDie(
  info: Uint8Array,
  strings: Uint8Array,
  cursor: number,
  abbrevs: Map<number, Abbrev>,
  addressSize: number,
  unitStart: number,
  unitEnd: number
): { die: Die | undefined; next: number } {
  if (cursor >= unitEnd) return { die: undefined, next: cursor }
  const code = readUleb(info, cursor)
  if (code.value === 0) return { die: undefined, next: code.next }
  const abbrev = abbrevs.get(code.value)
  if (!abbrev) throw new Error(`missing DWARF abbrev ${code.value}`)
  const attrs = new Map<number, AttrValue>()
  let next = code.next
  for (const attr of abbrev.attrs) {
    const read = readForm(info, strings, next, attr.form, addressSize, unitStart, attr.implicit)
    attrs.set(attr.attr, read.value)
    next = read.next
  }
  const children: Die[] = []
  if (abbrev.children) {
    while (next < unitEnd) {
      const child = readDie(info, strings, next, abbrevs, addressSize, unitStart, unitEnd)
      next = child.next
      if (!child.die) break
      children.push(child.die)
    }
  }
  return {
    die: { offset: code.value === 0 ? cursor : cursor, tag: abbrev.tag, attrs, children },
    next,
  }
}

function parseLocation(bytes: Uint8Array | undefined): WasmLocation | undefined {
  if (!bytes || bytes.length === 0) return undefined
  let cursor = 0
  let found: WasmLocation | undefined
  while (cursor < bytes.length) {
    const op = bytes[cursor]!
    cursor += 1
    if (op === DW_OP_FBREG) {
      const offset = readSleb(bytes, cursor)
      found = { kind: 'fbreg', offset: offset.value }
      cursor = offset.next
    } else if (op === DW_OP_WASM_LOCATION) {
      if (cursor >= bytes.length) break
      const kind = bytes[cursor]!
      cursor += 1
      const index = readUleb(bytes, cursor)
      cursor = index.next
      if (kind === 0) found = { kind: 'local', index: index.value }
      else if (kind === 1) found = { kind: 'global', index: index.value }
    } else if (op === DW_OP_STACK_VALUE) {
      continue
    } else if (op === DW_OP_PLUS_UCONST || op === DW_OP_CONSTU) {
      const value = readUleb(bytes, cursor)
      found = { kind: 'fbreg', offset: value.value }
      cursor = value.next
    } else if (op === DW_OP_CONSTS) {
      const value = readSleb(bytes, cursor)
      found = { kind: 'fbreg', offset: value.value }
      cursor = value.next
    } else {
      break
    }
  }
  return found
}

function memberOffset(attr: AttrValue | undefined): number {
  if (!attr) return 0
  if (attr.num !== undefined) return attr.num
  const loc = parseLocation(attr.bytes)
  return loc?.kind === 'fbreg' ? loc.offset : 0
}

function attrNum(die: Die, attr: number): number | undefined {
  return die.attrs.get(attr)?.num
}

function attrStr(die: Die, attr: number): string {
  return die.attrs.get(attr)?.str ?? ''
}

function attrRef(die: Die, attr: number): number | undefined {
  return die.attrs.get(attr)?.ref
}

function collect(die: Die, info: DwarfInfo, addressSize: number, sub: DwarfSubprogram | undefined): void {
  if (die.tag === DW_TAG_BASE) {
    info.types.set(die.offset, {
      kind: 'base',
      name: attrStr(die, DW_AT_NAME),
      encoding: attrNum(die, DW_AT_ENCODING) ?? 0,
      byteSize: attrNum(die, DW_AT_BYTE_SIZE) ?? 0,
    })
    return
  }
  if (die.tag === DW_TAG_POINTER) {
    info.types.set(die.offset, {
      kind: 'pointer',
      type: attrRef(die, DW_AT_TYPE) ?? 0,
      byteSize: attrNum(die, DW_AT_BYTE_SIZE) ?? addressSize,
    })
    return
  }
  if (die.tag === DW_TAG_STRUCTURE || die.tag === DW_TAG_CLASS) {
    const members: DwarfMember[] = []
    const params: number[] = []
    for (const child of die.children) {
      if (child.tag === DW_TAG_MEMBER) {
        members.push({
          name: attrStr(child, DW_AT_NAME),
          type: attrRef(child, DW_AT_TYPE) ?? 0,
          offset: memberOffset(child.attrs.get(DW_AT_DATA_MEMBER_LOCATION)),
        })
      } else if (child.tag === DW_TAG_TEMPLATE_TYPE) {
        const ref = attrRef(child, DW_AT_TYPE)
        if (ref !== undefined) params.push(ref)
      }
    }
    info.types.set(die.offset, {
      kind: 'struct',
      name: attrStr(die, DW_AT_NAME),
      byteSize: attrNum(die, DW_AT_BYTE_SIZE) ?? 0,
      members,
      params,
    })
    return
  }
  if (die.tag === DW_TAG_ARRAY) {
    let count = 0
    for (const child of die.children) {
      if (child.tag !== DW_TAG_SUBRANGE) continue
      const direct = attrNum(child, DW_AT_COUNT)
      const upper = attrNum(child, DW_AT_UPPER_BOUND)
      const subCount = direct ?? (upper !== undefined ? upper + 1 : 0)
      count = count === 0 ? subCount : count * subCount
    }
    const element = attrRef(die, DW_AT_TYPE) ?? 0
    info.types.set(die.offset, { kind: 'array', element, count, byteSize: 0 })
    return
  }
  if (WRAPPER_TAGS.has(die.tag)) {
    info.types.set(die.offset, { kind: 'typedef', type: attrRef(die, DW_AT_TYPE) ?? 0 })
    return
  }
  if (die.tag === DW_TAG_SUBPROGRAM) {
    const name = attrStr(die, DW_AT_NAME)
    const linkage = attrStr(die, DW_AT_LINKAGE_NAME)
    const frame = parseLocation(die.attrs.get(DW_AT_FRAME_BASE)?.bytes)
    const next: DwarfSubprogram = { name, vars: [] }
    if (frame && (frame.kind === 'local' || frame.kind === 'global')) {
      next.frameBase = { kind: frame.kind, index: frame.index }
    }
    if (name) info.subs.set(name, next)
    if (linkage && linkage !== name) info.subs.set(linkage, next)
    for (const child of die.children) collect(child, info, addressSize, next)
    return
  }
  if ((die.tag === DW_TAG_FORMAL || die.tag === DW_TAG_VARIABLE) && sub) {
    const loc = parseLocation(die.attrs.get(DW_AT_LOCATION)?.bytes)
    const name = attrStr(die, DW_AT_NAME)
    if (loc && name) sub.vars.push({ name, type: attrRef(die, DW_AT_TYPE) ?? 0, loc })
    return
  }
  if (die.tag === DW_TAG_LEXICAL || die.tag === DW_TAG_COMPILE_UNIT || die.tag === DW_TAG_NAMESPACE) {
    for (const child of die.children) collect(child, info, addressSize, sub)
  }
}

function fillArraySizes(info: DwarfInfo): void {
  for (const type of info.types.values()) {
    if (type.kind !== 'array') continue
    const element = typeByteSize(info, type.element)
    type.byteSize = element > 0 && type.count > 0 ? element * type.count : 0
  }
}

/** Byte size of a type, unwrapping typedefs. 0 when the type is unknown. */
export function typeByteSize(info: DwarfInfo, typeRef: number, seen = new Set<number>()): number {
  if (seen.has(typeRef)) return 0
  seen.add(typeRef)
  const type = info.types.get(typeRef)
  if (!type) return 0
  if (type.kind === 'typedef') return typeByteSize(info, type.type, seen)
  if (type.kind === 'array') {
    if (type.byteSize > 0) return type.byteSize
    const element = typeByteSize(info, type.element, seen)
    return element > 0 && type.count > 0 ? element * type.count : 0
  }
  return type.byteSize
}

function unwrap(info: DwarfInfo, typeRef: number, seen = new Set<number>()): DwarfType | undefined {
  if (seen.has(typeRef)) return undefined
  seen.add(typeRef)
  const type = info.types.get(typeRef)
  if (!type) return undefined
  if (type.kind === 'typedef') return unwrap(info, type.type, seen)
  return type
}

export interface ResolvedField {
  path: string[]
  typeRef: number
}

/** Member path of the field at fieldOffset within typeRef. A scalar at 0 has an empty path. */
export function resolveField(info: DwarfInfo, typeRef: number, fieldOffset: number): ResolvedField | undefined {
  const type = unwrap(info, typeRef)
  if (!type) return undefined
  if (type.kind === 'base' || type.kind === 'pointer') {
    if (fieldOffset !== 0) return undefined
    return { path: [], typeRef }
  }
  if (type.kind === 'struct') {
    for (const member of type.members) {
      const size = Math.max(typeByteSize(info, member.type), 1)
      if (fieldOffset < member.offset || fieldOffset >= member.offset + size) continue
      const inner = resolveField(info, member.type, fieldOffset - member.offset)
      if (!inner) return undefined
      return { path: [member.name, ...inner.path], typeRef: inner.typeRef }
    }
    return undefined
  }
  if (type.kind === 'array') {
    const elementSize = typeByteSize(info, type.element)
    if (elementSize <= 0) return undefined
    const index = Math.floor(fieldOffset / elementSize)
    if (index < 0 || index >= type.count) return undefined
    const inner = resolveField(info, type.element, fieldOffset - index * elementSize)
    if (!inner) return undefined
    return { path: [`[${index}]`, ...inner.path], typeRef: inner.typeRef }
  }
  return undefined
}

/** Pointee type of a pointer, unwrapping typedefs. */
export function pointeeType(info: DwarfInfo, typeRef: number): number | undefined {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'pointer') return undefined
  return type.type
}

/** Bytes to read through one pointer. 0 when the type is not a pointer. */
export function pointerFollowBytes(info: DwarfInfo, typeRef: number): number {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'pointer') return 0
  return typeByteSize(info, type.type)
}

/** libc++ ABI 2 object the walker prints as text instead of raw fields. */
export interface ContainerInfo {
  layout: 'libcxx-string' | 'libcxx-vector' | 'libcxx-tree' | 'libcxx-hash'
  /** Element width. Absent for strings. */
  elementSize?: number
  /** Map key width. The value starts at valueOffset. */
  keySize?: number
  valueOffset?: number
}

const CONTAINER_BYTES = 12
const HASH_OBJECT_BYTES = 20

export interface TraceExpandRequest {
  file: string
  line: number
  name: string
  depth: number
}

function isLibcxxString(name: string): boolean {
  return name.includes('basic_string<char,') || name.includes('basic_string<char>')
}

function isLibcxxVector(name: string): boolean {
  if (name.includes('vector<bool')) return false
  return name.includes('vector<')
}

type AssocKind = 'hash-map' | 'hash-set' | 'tree-map' | 'tree-set'

function assocKind(name: string): AssocKind | undefined {
  const unordered = name.includes('unordered_')
  if (unordered && name.includes('map<')) return 'hash-map'
  if (unordered && name.includes('set<')) return 'hash-set'
  if (name.includes('map<')) return 'tree-map'
  if (name.includes('set<')) return 'tree-set'
  return undefined
}

function naturalAlign(size: number): number {
  if (size >= 8) return 8
  if (size >= 4) return 4
  if (size >= 2) return 2
  return 1
}

function alignUp(value: number, align: number): number {
  if (align <= 1) return value
  return (value + align - 1) & ~(align - 1)
}

/**
 * libc++ containers on wasm32 ABI 2. String, vector, map, and set are 12
 * bytes. unordered_map and unordered_set are 20. A stateful comparator or
 * hash that grows the object stays a plain struct.
 */
export function containerOf(info: DwarfInfo, typeRef: number): ContainerInfo | undefined {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'struct') return undefined
  if (isLibcxxString(type.name)) {
    if (type.byteSize !== CONTAINER_BYTES) return undefined
    return { layout: 'libcxx-string' }
  }
  if (isLibcxxVector(type.name)) {
    if (type.byteSize !== CONTAINER_BYTES) return undefined
    const param = type.params?.[0]
    const elementSize = param !== undefined ? typeByteSize(info, param) : 0
    if (elementSize <= 0) return undefined
    return { layout: 'libcxx-vector', elementSize }
  }
  const kind = assocKind(type.name)
  if (!kind) return undefined
  const hashed = kind === 'hash-map' || kind === 'hash-set'
  if (type.byteSize !== (hashed ? HASH_OBJECT_BYTES : CONTAINER_BYTES)) return undefined
  const keyed = kind === 'hash-map' || kind === 'tree-map'
  if (!keyed) {
    const elementSize = type.params?.[0] !== undefined ? typeByteSize(info, type.params[0]) : 0
    if (elementSize <= 0) return undefined
    return { layout: hashed ? 'libcxx-hash' : 'libcxx-tree', elementSize }
  }
  const keyRef = type.params?.[0]
  const valueRef = type.params?.[1]
  const keySize = keyRef !== undefined ? typeByteSize(info, keyRef) : 0
  const valueSize = valueRef !== undefined ? typeByteSize(info, valueRef) : 0
  if (keySize <= 0 || valueSize <= 0) return undefined
  const valueOffset = alignUp(keySize, naturalAlign(valueSize))
  const elementSize = alignUp(valueOffset + valueSize, Math.max(naturalAlign(keySize), naturalAlign(valueSize)))
  return {
    layout: hashed ? 'libcxx-hash' : 'libcxx-tree',
    elementSize,
    keySize,
    valueOffset,
  }
}

function schemaOf(
  info: DwarfInfo,
  typeRef: number,
  depth: number,
  stack: Set<number>
): ExpandField | undefined {
  const type = unwrap(info, typeRef)
  if (!type) return undefined
  if (type.kind === 'pointer') {
    const pointeeSize = typeByteSize(info, type.type)
    // A pointer starts a new by-value path. Depth bounds the chain.
    const pointee = depth > 0 ? schemaOf(info, type.type, depth - 1, new Set()) : undefined
    const child = pointee ?? (pointeeSize > 0 ? { offset: 0, size: pointeeSize, kind: 'scalar' as const } : undefined)
    return {
      offset: 0,
      size: type.byteSize || 4,
      kind: 'pointer',
      fields: child ? [{ ...child, size: child.size || pointeeSize }] : undefined,
    }
  }
  if (type.kind === 'array') {
    const element = depth > 0 ? schemaOf(info, type.element, depth - 1, stack) : undefined
    return {
      offset: 0,
      size: type.byteSize,
      kind: 'array',
      count: type.count,
      fields: element ? [element] : undefined,
    }
  }
  if (type.kind === 'struct') {
    if (stack.has(typeRef)) return { offset: 0, size: type.byteSize, kind: 'struct' }
    stack.add(typeRef)
    const fields: ExpandField[] = []
    if (depth > 0) {
      for (const member of type.members) {
        const child = schemaOf(info, member.type, depth - 1, stack)
        if (!child) continue
        fields.push({
          ...child,
          offset: member.offset,
          size: child.size || typeByteSize(info, member.type),
        })
      }
    }
    stack.delete(typeRef)
    return { offset: 0, size: type.byteSize, kind: 'struct', fields }
  }
  return { offset: 0, size: type.byteSize, kind: 'scalar' }
}

function elementSchema(info: DwarfInfo, typeRef: number, container: ContainerInfo, depth: number): ExpandField | undefined {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'struct') return undefined
  if (container.keySize === undefined || container.valueOffset === undefined) {
    const param = type.params?.[0]
    if (param === undefined) return undefined
    return schemaOf(info, param, depth, new Set())
  }
  const keyRef = type.params?.[0]
  const valueRef = type.params?.[1]
  if (keyRef === undefined || valueRef === undefined) return undefined
  const key = schemaOf(info, keyRef, depth, new Set())
  const value = schemaOf(info, valueRef, depth, new Set())
  if (!key || !value) return undefined
  return {
    offset: 0,
    size: container.elementSize ?? 0,
    kind: 'struct',
    fields: [
      { ...key, offset: 0 },
      { ...value, offset: container.valueOffset },
    ],
  }
}

function expandFileMatches(locFile: string, wanted: string): boolean {
  if (locFile === wanted) return true
  const base = locFile.split(/[/\\]/).pop() ?? locFile
  return base === wanted
}

/**
 * Copy the site of each matching locId and attach a pointer schema to the
 * named variable. Returns expands that matched no location.
 */
export function applyExpands(
  info: DwarfInfo,
  plan: Map<number, MemoryPlanSite>,
  entries: { locId: number; functionName: string; file: string; line: number }[],
  expands: TraceExpandRequest[]
): TraceExpandRequest[] {
  const unmatched: TraceExpandRequest[] = []
  const cloned = new Set<number>()
  for (const expand of expands) {
    let applied = false
    for (const entry of entries) {
      if (entry.line !== expand.line || !expandFileMatches(entry.file, expand.file)) continue
      const site = plan.get(entry.locId)
      const sub = info.subs.get(entry.functionName)
      if (!site || !sub) continue
      const source = sub.vars.find((variable) =>
        variable.loc.kind === 'fbreg' && variable.name === expand.name
      )
      if (!source || source.loc.kind !== 'fbreg') continue
      const index = site.vars.findIndex((variable) => variable.offset === source.loc.offset)
      if (index < 0) continue
      if (!cloned.has(entry.locId)) {
        plan.set(entry.locId, {
          ...site,
          vars: site.vars.map((variable) => ({ ...variable })),
        })
        cloned.add(entry.locId)
      }
      const variable = plan.get(entry.locId)!.vars[index]!
      const container = containerOf(info, source.type)
      const elements = container?.layout === 'libcxx-tree' || container?.layout === 'libcxx-hash'
      const schema = elements && container
        ? elementSchema(info, source.type, container, expand.depth)
        : schemaOf(info, source.type, expand.depth, new Set())
      if (!schema) continue
      variable.expand = schema
      variable.expandDepth = expand.depth
      variable.expandElements = elements
      applied = true
    }
    if (!applied) unmatched.push(expand)
  }
  return unmatched
}

/**
 * Read `.debug_info` from a wasm module. Undefined when the module has no
 * DWARF. The subset is what clang -g -O0 emits for C scalars, pointers,
 * structs, arrays, and libc++ string / vector.
 */
export function readDwarf(wasm: Uint8Array): DwarfInfo | undefined {
  const infoBytes = customSection(wasm, '.debug_info')
  const abbrevBytes = customSection(wasm, '.debug_abbrev')
  if (!infoBytes || !abbrevBytes || infoBytes.length < 11) return undefined
  const strings = customSection(wasm, '.debug_str') ?? new Uint8Array()
  const info: DwarfInfo = { types: new Map(), subs: new Map() }
  const abbrevCache = new Map<number, Map<number, Abbrev>>()
  let cursor = 0
  while (cursor + 11 <= infoBytes.length) {
    const unitStart = cursor
    const length = readU32(infoBytes, cursor)
    if (length === 0xffffffff) throw new Error('DWARF64 units are not supported')
    if (length < 7 || unitStart + 4 + length > infoBytes.length) break
    const version = readU16(infoBytes, cursor + 4)
    if (version < 2 || version > 5) break
    const abbrevOffset = readU32(infoBytes, cursor + 6)
    const addressSize = infoBytes[cursor + 10] ?? 4
    const unitEnd = unitStart + 4 + length
    let abbrevs = abbrevCache.get(abbrevOffset)
    if (!abbrevs) {
      abbrevs = parseAbbrevs(abbrevBytes, abbrevOffset)
      abbrevCache.set(abbrevOffset, abbrevs)
    }
    let dieAt = cursor + 11
    while (dieAt < unitEnd) {
      const read = readDie(infoBytes, strings, dieAt, abbrevs, addressSize, unitStart, unitEnd)
      dieAt = read.next
      if (!read.die) break
      collect(read.die, info, addressSize, undefined)
    }
    cursor = unitEnd
  }
  fillArraySizes(info)
  return info
}

/**
 * One memory-read plan per locId whose function has fbreg variables.
 * Every locId of that function shares the same frame base and variable list.
 */
export function memoryPlanFor(
  info: DwarfInfo,
  entries: { locId: number; functionName: string }[]
): Map<number, MemoryPlanSite> {
  const locIds = new Map<string, number[]>()
  for (const entry of entries) {
    if (!entry.functionName) continue
    const list = locIds.get(entry.functionName) ?? []
    list.push(entry.locId)
    locIds.set(entry.functionName, list)
  }
  const plan = new Map<number, MemoryPlanSite>()
  for (const [name, ids] of locIds) {
    const sub = info.subs.get(name)
    if (!sub?.frameBase) continue
    const vars: MemoryPlanVar[] = []
    for (const variable of sub.vars) {
      if (variable.loc.kind !== 'fbreg') continue
      const byteSize = typeByteSize(info, variable.type)
      if (byteSize <= 0) continue
      const follow = pointerFollowBytes(info, variable.type)
      const container = containerOf(info, variable.type)
      vars.push({
        offset: variable.loc.offset,
        byteSize,
        followBytes: follow > 0 ? follow : undefined,
        layout: container?.layout,
        elementSize: container?.elementSize,
      })
    }
    if (vars.length === 0) continue
    const site: MemoryPlanSite = { locIds: ids, vars }
    if (sub.frameBase.kind === 'local') site.frameBaseLocal = sub.frameBase.index
    else site.frameBaseGlobal = sub.frameBase.index
    for (const locId of ids) plan.set(locId, site)
  }
  return plan
}
