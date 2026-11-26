import {
  customSection,
  type ExpandField,
  type MemoryPlanSite,
  type MemoryPlanVar,
  type NestedContainerPlan,
} from '@daemonarium/replay/browser'

const DW_TAG_ARRAY = 0x01
const DW_TAG_CLASS = 0x02
const DW_TAG_FORMAL = 0x05
const DW_TAG_LEXICAL = 0x0b
const DW_TAG_MEMBER = 0x0d
const DW_TAG_POINTER = 0x0f
const DW_TAG_COMPILE_UNIT = 0x11
const DW_TAG_STRUCTURE = 0x13
const DW_TAG_TYPEDEF = 0x16
const DW_TAG_UNION = 0x17
const DW_TAG_INHERITANCE = 0x1c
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
const DW_AT_VIRTUALITY = 0x4c
const DW_AT_DECLARATION = 0x3c
const DW_AT_DECL_LINE = 0x3b
const DW_AT_SPECIFICATION = 0x47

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

const DW_OP_DEREF = 0x06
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

export interface DwarfBaseRef {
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
  /** Non-virtual bases. Cleared once their members are copied in. */
  bases?: DwarfBaseRef[]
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
  /** Set for a named typedef. Absent for const, volatile, and restrict. */
  name?: string
}

export type DwarfType = DwarfBaseType | DwarfPointerType | DwarfStructType | DwarfArrayType | DwarfTypedefType

export type WasmLocation =
  | { kind: 'local'; index: number; /** Byte addend. The value lives at this local's address plus the addend. */ indirect?: number }
  | { kind: 'global'; index: number }
  | { kind: 'fbreg'; offset: number; /** Byte addend after dereferencing the frame slot. */ indirect?: number }

export interface DwarfVar {
  name: string
  type: number
  loc: WasmLocation
  /** Formal index. Wasm local i holds the argument at function entry. */
  paramIndex?: number
  /** DW_AT_decl_line. A snapshot from an earlier line is not printed. */
  declLine?: number
}

export interface DwarfFormal {
  type: number
}

export interface DwarfSubprogram {
  name: string
  /** DW_AT_linkage_name. Coroutine clones end in `.resume`, `.destroy`, or `.cleanup`. */
  linkage?: string
  frameBase?: { kind: 'local' | 'global'; index: number }
  vars: DwarfVar[]
  /** Formal parameters in DIE order, including ones with no location. */
  formals?: DwarfFormal[]
}

export interface DwarfInfo {
  types: Map<number, DwarfType>
  subs: Map<string, DwarfSubprogram>
  /** Every subprogram that shares a DW_AT_name. subs keeps the last one. */
  byName?: Map<string, DwarfSubprogram[]>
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

interface NamedDie {
  name: string
  linkage: string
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
  let deref = false
  while (cursor < bytes.length) {
    const op = bytes[cursor]!
    cursor += 1
    if (op === DW_OP_FBREG) {
      const offset = readSleb(bytes, cursor)
      found = { kind: 'fbreg', offset: offset.value }
      cursor = offset.next
      deref = false
    } else if (op === DW_OP_WASM_LOCATION) {
      if (cursor >= bytes.length) break
      const kind = bytes[cursor]!
      cursor += 1
      const index = readUleb(bytes, cursor)
      cursor = index.next
      if (kind === 0) found = { kind: 'local', index: index.value }
      else if (kind === 1) found = { kind: 'global', index: index.value }
      deref = false
    } else if (op === DW_OP_STACK_VALUE) {
      continue
    } else if (op === DW_OP_DEREF) {
      if (found?.kind !== 'fbreg') break
      found = { kind: 'fbreg', offset: found.offset, indirect: 0 }
      deref = true
    } else if (op === DW_OP_PLUS_UCONST || op === DW_OP_CONSTU) {
      const value = readUleb(bytes, cursor)
      cursor = value.next
      if (deref && found?.kind === 'fbreg') {
        found = { kind: 'fbreg', offset: found.offset, indirect: value.value }
      } else if (!deref && found?.kind === 'local') {
        found = { kind: 'local', index: found.index, indirect: value.value }
      } else if (!found) {
        found = { kind: 'fbreg', offset: value.value }
      }
      deref = false
    } else if (op === DW_OP_CONSTS) {
      const value = readSleb(bytes, cursor)
      cursor = value.next
      if (!found) found = { kind: 'fbreg', offset: value.value }
      deref = false
    } else {
      break
    }
  }
  return found
}

/** First expression of a DWARF 4 `.debug_loc` list. Later ranges repeat it at `-O0`. */
function firstLocExpr(section: Uint8Array, offset: number, addressSize: number): Uint8Array | undefined {
  if (addressSize !== 4 && addressSize !== 2) return undefined
  const max = addressSize === 4 ? 0xffffffff : 0xffff
  let cursor = offset
  while (cursor + addressSize * 2 <= section.length) {
    const start = addressSize === 4 ? readU32(section, cursor) : readU16(section, cursor)
    const end = addressSize === 4
      ? readU32(section, cursor + addressSize)
      : readU16(section, cursor + addressSize)
    cursor += addressSize * 2
    if (start === 0 && end === 0) return undefined
    // A base-address entry has no expression. The following entry does.
    if (start === max) continue
    if (cursor + 2 > section.length) return undefined
    const length = readU16(section, cursor)
    cursor += 2
    if (length <= 0 || cursor + length > section.length) return undefined
    return section.subarray(cursor, cursor + length)
  }
  return undefined
}

function locationOf(die: Die, addressSize: number, locBytes: Uint8Array | undefined): WasmLocation | undefined {
  const attr = die.attrs.get(DW_AT_LOCATION)
  if (!attr) return undefined
  if (attr.bytes && attr.bytes.length > 0) return parseLocation(attr.bytes)
  if (attr.num !== undefined && locBytes) return parseLocation(firstLocExpr(locBytes, attr.num, addressSize))
  return undefined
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

function isDeclaration(die: Die): boolean {
  const attr = die.attrs.get(DW_AT_DECLARATION)
  if (!attr) return false
  if (attr.flag) return true
  return (attr.num ?? 0) !== 0
}

function collect(
  die: Die,
  info: DwarfInfo,
  addressSize: number,
  sub: DwarfSubprogram | undefined,
  named: Map<number, NamedDie>,
  locBytes: Uint8Array | undefined
): void {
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
  if (die.tag === DW_TAG_STRUCTURE || die.tag === DW_TAG_CLASS || die.tag === DW_TAG_UNION) {
    const members: DwarfMember[] = []
    const params: number[] = []
    const bases: DwarfBaseRef[] = []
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
      } else if (child.tag === DW_TAG_INHERITANCE) {
        const virtuality = attrNum(child, DW_AT_VIRTUALITY) ?? 0
        if (virtuality !== 0) continue
        const ref = attrRef(child, DW_AT_TYPE)
        if (ref === undefined) continue
        bases.push({
          type: ref,
          offset: memberOffset(child.attrs.get(DW_AT_DATA_MEMBER_LOCATION)),
        })
      } else {
        collect(child, info, addressSize, undefined, named, locBytes)
      }
    }
    const record: DwarfStructType = {
      kind: 'struct',
      name: attrStr(die, DW_AT_NAME),
      byteSize: attrNum(die, DW_AT_BYTE_SIZE) ?? 0,
      members,
      params,
    }
    if (bases.length > 0) record.bases = bases
    info.types.set(die.offset, record)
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
    const name = attrStr(die, DW_AT_NAME)
    const record: DwarfTypedefType = { kind: 'typedef', type: attrRef(die, DW_AT_TYPE) ?? 0 }
    if (name) record.name = name
    info.types.set(die.offset, record)
    return
  }
  if (die.tag === DW_TAG_SUBPROGRAM) {
    let name = attrStr(die, DW_AT_NAME)
    let linkage = attrStr(die, DW_AT_LINKAGE_NAME)
    const spec = attrRef(die, DW_AT_SPECIFICATION)
    if (spec !== undefined) {
      const from = named.get(spec)
      if (from) {
        if (!name) name = from.name
        if (!linkage) linkage = from.linkage
      }
    }
    named.set(die.offset, { name, linkage })
    // A header declaration has no locations and must not hide the definition.
    if (isDeclaration(die)) return
    const frame = parseLocation(die.attrs.get(DW_AT_FRAME_BASE)?.bytes)
    const next: DwarfSubprogram = { name, vars: [], formals: [] }
    if (linkage) next.linkage = linkage
    if (frame && (frame.kind === 'local' || frame.kind === 'global')) {
      next.frameBase = { kind: frame.kind, index: frame.index }
    }
    if (name) {
      info.subs.set(name, next)
      const listed = info.byName?.get(name) ?? []
      listed.push(next)
      info.byName?.set(name, listed)
    }
    if (linkage && linkage !== name) info.subs.set(linkage, next)
    for (const child of die.children) collect(child, info, addressSize, next, named, locBytes)
    return
  }
  if (die.tag === DW_TAG_FORMAL && sub) {
    sub.formals = sub.formals ?? []
    sub.formals.push({ type: attrRef(die, DW_AT_TYPE) ?? 0 })
  }
  if ((die.tag === DW_TAG_FORMAL || die.tag === DW_TAG_VARIABLE) && sub) {
    const loc = locationOf(die, addressSize, locBytes)
    const name = attrStr(die, DW_AT_NAME)
    if (loc && name) {
      const variable: DwarfVar = { name, type: attrRef(die, DW_AT_TYPE) ?? 0, loc }
      if (die.tag === DW_TAG_FORMAL) variable.paramIndex = (sub.formals?.length ?? 1) - 1
      const declLine = attrNum(die, DW_AT_DECL_LINE)
      if (declLine) variable.declLine = declLine
      sub.vars.push(variable)
    }
    return
  }
  if (die.tag === DW_TAG_LEXICAL || die.tag === DW_TAG_COMPILE_UNIT || die.tag === DW_TAG_NAMESPACE) {
    for (const child of die.children) collect(child, info, addressSize, sub, named, locBytes)
  }
}

function fillArraySizes(info: DwarfInfo): void {
  for (const type of info.types.values()) {
    if (type.kind !== 'array') continue
    const element = typeByteSize(info, type.element)
    type.byteSize = element > 0 && type.count > 0 ? element * type.count : 0
  }
}

/** Copy non-virtual base members onto the derived type. An empty base adds nothing. */
function flattenBases(info: DwarfInfo): void {
  const updates: { type: DwarfStructType; members: DwarfMember[] }[] = []
  for (const type of info.types.values()) {
    if (type.kind !== 'struct' || !type.bases?.length) continue
    const seen = new Set<number>()
    const inherited: DwarfMember[] = []
    for (const base of type.bases) {
      inherited.push(...inheritedMembers(info, base.type, base.offset, seen))
    }
    updates.push({ type, members: [...inherited, ...type.members] })
  }
  for (const update of updates) {
    update.type.members = update.members
    update.type.bases = undefined
  }
}

function inheritedMembers(
  info: DwarfInfo,
  typeRef: number,
  shift: number,
  seen: Set<number>
): DwarfMember[] {
  if (seen.has(typeRef)) return []
  const type = info.types.get(typeRef)
  if (!type || type.kind !== 'struct' || type.byteSize === 0) return []
  seen.add(typeRef)
  const out: DwarfMember[] = []
  for (const base of type.bases ?? []) {
    out.push(...inheritedMembers(info, base.type, shift + base.offset, seen))
  }
  for (const member of type.members) {
    out.push({ name: member.name, type: member.type, offset: member.offset + shift })
  }
  return out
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

/** One `std::__2::` or `std::` prefix, so a container named inside a template argument stays nested. */
function outerCppName(name: string): string {
  if (name.startsWith('std::__2::')) return name.slice('std::__2::'.length)
  if (name.startsWith('std::')) return name.slice('std::'.length)
  return name
}

export type LibcxxValueKind = 'tuple' | 'optional' | 'unique-ptr' | 'shared-ptr'

/** tuple, optional, unique_ptr, and shared_ptr print as values. A nested name stays a field. */
export function libcxxValueKind(name: string): LibcxxValueKind | undefined {
  const outer = outerCppName(name)
  if (outer.startsWith('tuple<')) return 'tuple'
  if (outer.startsWith('optional<')) return 'optional'
  if (outer.startsWith('unique_ptr<')) return 'unique-ptr'
  if (outer.startsWith('shared_ptr<')) return 'shared-ptr'
  return undefined
}

/** A pointer to a 1-byte base stays an address, so a char* is not one character. */
function isCharPointer(info: DwarfInfo, typeRef: number): boolean {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'pointer') return false
  const pointee = unwrap(info, type.type)
  return pointee?.kind === 'base' && typeByteSize(info, type.type) === 1
}

function isLibcxxString(name: string): boolean {
  return outerCppName(name).startsWith('basic_string<char')
}

function isLibcxxVector(name: string): boolean {
  const outer = outerCppName(name)
  if (outer.startsWith('vector<bool')) return false
  return outer.startsWith('vector<')
}

type AssocKind = 'hash-map' | 'hash-set' | 'tree-map' | 'tree-set'

function assocKind(name: string): AssocKind | undefined {
  const outer = outerCppName(name)
  if (outer.startsWith('unordered_map')) return 'hash-map'
  if (outer.startsWith('unordered_set')) return 'hash-set'
  if (outer.startsWith('multimap<') || outer.startsWith('map<')) return 'tree-map'
  if (outer.startsWith('multiset<') || outer.startsWith('set<')) return 'tree-set'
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

/** Alignment of a type. A struct uses its members, so a 12-byte vector stays 4 on wasm32. */
function typeAlign(info: DwarfInfo, typeRef: number, seen = new Set<number>()): number {
  const type = unwrap(info, typeRef)
  if (!type) return 1
  if (type.kind === 'base' || type.kind === 'pointer') return naturalAlign(type.byteSize || 1)
  if (type.kind === 'array') return typeAlign(info, type.element, seen)
  if (type.kind === 'struct') {
    if (seen.has(typeRef) || type.members.length === 0) return naturalAlign(type.byteSize || 1)
    seen.add(typeRef)
    let align = 1
    for (const member of type.members) align = Math.max(align, typeAlign(info, member.type, seen))
    seen.delete(typeRef)
    return align
  }
  return 1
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
  const keyAlign = keyRef !== undefined ? typeAlign(info, keyRef) : 1
  const valueAlign = valueRef !== undefined ? typeAlign(info, valueRef) : 1
  const valueOffset = alignUp(keySize, valueAlign)
  const elementSize = alignUp(valueOffset + valueSize, Math.max(keyAlign, valueAlign))
  return {
    layout: hashed ? 'libcxx-hash' : 'libcxx-tree',
    elementSize,
    keySize,
    valueOffset,
  }
}

/**
 * Containers inside each element of this container, up to depth levels.
 * The container's own elements are not a level. A string's image is its
 * characters, so a string has no children.
 */
export function elementNests(info: DwarfInfo, typeRef: number, depth: number): NestedContainerPlan[] {
  if (depth <= 0) return []
  const container = containerOf(info, typeRef)
  if (!container) return []
  return nestsInElements(info, typeRef, container, depth)
}

function nestsInElements(
  info: DwarfInfo,
  typeRef: number,
  container: ContainerInfo,
  depth: number
): NestedContainerPlan[] {
  if (depth <= 0 || container.layout === 'libcxx-string') return []
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'struct') return []
  const keyed = container.keySize !== undefined && container.valueOffset !== undefined
  if (!keyed) {
    const param = type.params?.[0]
    if (param === undefined) return []
    return nestOf(info, param, 0, depth)
  }
  const nests: NestedContainerPlan[] = []
  const keyRef = type.params?.[0]
  const valueRef = type.params?.[1]
  if (keyRef !== undefined) nests.push(...nestOf(info, keyRef, 0, depth))
  if (valueRef !== undefined) nests.push(...nestOf(info, valueRef, container.valueOffset ?? 0, depth))
  return nests
}

function nestOf(info: DwarfInfo, typeRef: number, offset: number, depth: number): NestedContainerPlan[] {
  if (depth <= 0) return []
  const container = containerOf(info, typeRef)
  const type = unwrap(info, typeRef)
  if (!container || !type || type.kind !== 'struct') return []
  const children = nestsInElements(info, typeRef, container, depth - 1)
  const plan: NestedContainerPlan = {
    offset,
    byteSize: type.byteSize,
    layout: container.layout,
  }
  if (container.elementSize !== undefined) plan.elementSize = container.elementSize
  if (container.keySize !== undefined) plan.keySize = container.keySize
  if (container.valueOffset !== undefined) plan.valueOffset = container.valueOffset
  if (children.length > 0) plan.children = children
  return [plan]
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
    // A char* is text, not a value to walk. Leave it as an address.
    if (isCharPointer(info, typeRef)) {
      return { offset: 0, size: type.byteSize || 4, kind: 'pointer' }
    }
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
    // unique_ptr and shared_ptr are one pointer, not the control block or deleter.
    const smart = smartPointerSchema(info, typeRef, type, depth, stack)
    if (smart) return smart
    if (stack.has(typeRef)) return { offset: 0, size: type.byteSize, kind: 'struct' }
    stack.add(typeRef)
    const fields: ExpandField[] = []
    if (depth > 0) {
      for (const member of type.members) {
        const child = schemaOf(info, member.type, depth - 1, stack)
        if (!child) continue
        const memberType = unwrap(info, member.type)
        const smartMember = memberType?.kind === 'struct' && (
          libcxxValueKind(memberType.name) === 'unique-ptr' || libcxxValueKind(memberType.name) === 'shared-ptr'
        )
        fields.push({
          ...child,
          offset: member.offset + (smartMember ? child.offset : 0),
          size: child.size || typeByteSize(info, member.type),
        })
      }
    }
    stack.delete(typeRef)
    return { offset: 0, size: type.byteSize, kind: 'struct', fields }
  }
  return { offset: 0, size: typeByteSize(info, typeRef), kind: 'scalar' }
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

/** Full loc-map path or the file's own name. */
export function sourceFileMatches(locFile: string, wanted: string): boolean {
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
      if (entry.line !== expand.line || !sourceFileMatches(entry.file, expand.file)) continue
      const site = plan.get(entry.locId)
      const sub = findSubprogram(info, entry.functionName)
      if (!site || !sub) continue
      const source = sub.vars.find((variable) =>
        variable.loc.kind === 'fbreg' && variable.name === expand.name
      )
      if (!source || source.loc.kind !== 'fbreg') continue
      const offset = source.loc.offset
      const indirect = source.loc.indirect ?? 0
      const index = site.vars.findIndex((variable) =>
        variable.baseLocal === undefined && variable.offset === offset && (variable.indirect ?? 0) === indirect
      )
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
      const linked = elements ? undefined : variableExpand(
        info,
        source.type,
        typeByteSize(info, source.type),
        expand.depth
      )
      const schema = elements && container
        ? elementSchema(info, source.type, container, expand.depth)
        : linked ?? schemaOf(info, source.type, expand.depth, new Set())
      if (!schema) continue
      variable.expand = schema
      variable.expandDepth = expand.depth
      variable.expandElements = elements
      const nests = elementNests(info, source.type, expand.depth)
      variable.nests = nests.length > 0 ? nests : undefined
      applied = true
    }
    if (!applied) unmatched.push(expand)
  }
  return unmatched
}

/**
 * Read `.debug_info` from a wasm module. Undefined when the module has no
 * DWARF. The subset is what clang -g -O0 emits for C scalars, pointers,
 * structs, unions, non-virtual bases, and libc++ string / vector.
 */
export function readDwarf(wasm: Uint8Array): DwarfInfo | undefined {
  const infoBytes = customSection(wasm, '.debug_info')
  const abbrevBytes = customSection(wasm, '.debug_abbrev')
  if (!infoBytes || !abbrevBytes || infoBytes.length < 11) return undefined
  const strings = customSection(wasm, '.debug_str') ?? new Uint8Array()
  const locBytes = customSection(wasm, '.debug_loc')
  const info: DwarfInfo = { types: new Map(), subs: new Map(), byName: new Map() }
  const named = new Map<number, NamedDie>()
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
      collect(read.die, info, addressSize, undefined, named, locBytes)
    }
    cursor = unitEnd
  }
  fillArraySizes(info)
  flattenBases(info)
  return info
}

function hexNibble(ch: string): number | undefined {
  const code = ch.charCodeAt(0)
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return undefined
}

/** Undo Binaryen's `\xx` escapes. A sequence that is not two hex digits stays as written. */
export function unescapeWasmName(name: string): string {
  let out = ''
  for (let index = 0; index < name.length; index++) {
    const ch = name[index]!
    if (ch === '\\') {
      const hi = hexNibble(name[index + 1] ?? '')
      const lo = hexNibble(name[index + 2] ?? '')
      if (hi !== undefined && lo !== undefined) {
        out += String.fromCharCode((hi << 4) | lo)
        index += 2
        continue
      }
    }
    out += ch
  }
  return out
}

function stripDedup(name: string): string | undefined {
  const match = /^(.*)_(\d+)$/.exec(name)
  if (!match?.[1]) return undefined
  return match[1]
}

function trailingSignature(name: string): { prefix: string; params: string } | undefined {
  if (!name.endsWith(')')) return undefined
  let depth = 0
  for (let index = name.length - 1; index >= 0; index--) {
    const ch = name[index]
    if (ch === ')') depth += 1
    else if (ch === '(') {
      depth -= 1
      if (depth === 0) {
        const params = name.slice(index + 1, -1)
        if (params.includes('(') || params.includes(')')) return undefined
        return { prefix: name.slice(0, index), params }
      }
    }
  }
  return undefined
}

/** Loc-map parameter text and formal spellings share one shape. */
function normalizeParams(text: string): string {
  if (text === 'void') return ''
  const parts = text.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
  const out: string[] = []
  for (let part of parts) {
    part = part.replace(/\s*=\s.*$/, '')
    for (;;) {
      const match = /^(const |volatile |restrict )(.*)$/.exec(part)
      if (!match) break
      part = match[2] ?? ''
    }
    part = part.replace(/^std::__2::/, '').replace(/^std::/, '')
    if (part.length > 0) out.push(part)
  }
  return out.join(', ')
}

function sameParams(formal: string, fromName: string): boolean {
  const normalized = normalizeParams(fromName)
  if (formal === normalized) return true
  // `int x = 0` keeps the parameter name after the default is cut.
  const dropped = normalized
    .split(', ')
    .map((part) => part.replace(/ [A-Za-z_][A-Za-z0-9_]*$/, ''))
    .join(', ')
  return formal === dropped
}

function subsNamed(info: DwarfInfo, name: string): DwarfSubprogram[] {
  if (info.byName) return info.byName.get(name) ?? []
  const one = info.subs.get(name)
  return one ? [one] : []
}

function typeSpell(info: DwarfInfo, typeRef: number, seen = new Set<number>()): string {
  if (typeRef === 0 || seen.has(typeRef)) return '?'
  seen.add(typeRef)
  const type = info.types.get(typeRef)
  if (!type) return '?'
  if (type.kind === 'typedef') {
    // const, volatile, and restrict are unnamed wrappers. A named typedef keeps its name.
    if (!type.name) return typeSpell(info, type.type, seen)
    return type.name
  }
  if (type.kind === 'base') return type.name || '?'
  if (type.kind === 'pointer') {
    // A pointer with no target type is void*.
    const pointee = type.type === 0 ? 'void' : typeSpell(info, type.type, seen)
    return `${pointee}*`
  }
  if (type.kind === 'struct') return type.name || '?'
  // A parameter array decays to a pointer.
  if (type.kind === 'array') return `${typeSpell(info, type.element, seen)}*`
  return '?'
}

function formalText(info: DwarfInfo, sub: DwarfSubprogram): string {
  return normalizeParams((sub.formals ?? []).map((formal) => typeSpell(info, formal.type)).join(', '))
}

function cloneRole(linkage: string | undefined): string | undefined {
  if (!linkage) return undefined
  const match = /\.(resume|destroy|cleanup)$/.exec(linkage)
  return match?.[1]
}

function matchPlain(info: DwarfInfo, plain: string, role?: string): DwarfSubprogram | undefined {
  const signature = trailingSignature(plain)
  if (signature) {
    let list = subsNamed(info, signature.prefix)
    if (list.length === 0) {
      const angle = signature.prefix.lastIndexOf('<')
      if (angle > 0) list = subsNamed(info, signature.prefix.slice(0, angle))
    }
    if (list.length === 0) return undefined
    if (role) {
      const byRole = list.filter((sub) => cloneRole(sub.linkage) === role)
      if (byRole.length === 1) return byRole[0]
    }
    if (list.length === 1) return list[0]
    const matched = list.filter((sub) => sameParams(formalText(info, sub), signature.params))
    if (matched.length === 1) return matched[0]
    // Coroutine clones share the name. The unsuffixed loc-map entry is the original function.
    if (!role) {
      const plainOnes = list.filter((sub) => !cloneRole(sub.linkage))
      if (plainOnes.length === 1) return plainOnes[0]
    }
    return undefined
  }
  return info.subs.get(plain)
}

const findCache = new WeakMap<DwarfInfo, Map<string, DwarfSubprogram | undefined>>()

/**
 * Loc-map name to the DWARF subprogram. Escapes come off first. A trailing
 * `(...)` selects one DW_AT_name, and overloads need the same formal types.
 * `Class::method` falls back to `method` when the qualified name is absent.
 * `name (resume|destroy|cleanup)` and an await-suspend label select the clone.
 * No matching overload returns nothing. The result is cached per module.
 */
function withoutQualifier(plain: string): string | undefined {
  const signature = trailingSignature(plain)
  const body = signature ? signature.prefix : plain
  const cut = body.lastIndexOf('::')
  if (cut < 0) return undefined
  const short = body.slice(cut + 2)
  if (!short) return undefined
  return signature ? `${short}(${signature.params})` : short
}

function matchName(info: DwarfInfo, plain: string, role?: string): DwarfSubprogram | undefined {
  const found = matchPlain(info, plain, role)
  if (found) return found
  const short = withoutQualifier(plain)
  return short ? matchPlain(info, short, role) : undefined
}

/** `play() (resume)` and `.L_mangled.__await_suspend_wrapper__*` name the same function. */
function coroutineParts(plain: string): { base: string; role?: string } {
  const marked = /^(.*) \((resume|destroy|cleanup)\)$/.exec(plain)
  if (marked?.[1] && marked[2]) return { base: marked[1], role: marked[2] }
  let base = plain
  if (base.startsWith('.L')) base = base.slice(2)
  const wrapper = base.indexOf('.__await_suspend_wrapper__')
  if (wrapper >= 0) base = base.slice(0, wrapper)
  return { base }
}

function findSubprogramUncached(info: DwarfInfo, functionName: string): DwarfSubprogram | undefined {
  const plain = unescapeWasmName(functionName)
  const parts = coroutineParts(plain)
  const found = matchName(info, parts.base, parts.role)
  if (found) return found
  const stripped = stripDedup(parts.base)
  if (!stripped || stripped === parts.base) return undefined
  return matchName(info, stripped, parts.role)
}

export function findSubprogram(info: DwarfInfo, functionName: string): DwarfSubprogram | undefined {
  let cache = findCache.get(info)
  if (!cache) {
    cache = new Map()
    findCache.set(info, cache)
  }
  if (cache.has(functionName)) return cache.get(functionName)
  const result = findSubprogramUncached(info, functionName)
  cache.set(functionName, result)
  return result
}

function firstPointer(
  info: DwarfInfo,
  type: DwarfType,
  base: number,
  seen: Set<number>
): { offset: number; pointee: number } | undefined {
  if (type.kind !== 'struct') return undefined
  for (const member of type.members) {
    const child = unwrap(info, member.type)
    if (child?.kind === 'pointer') return { offset: base + member.offset, pointee: child.type }
  }
  for (const member of type.members) {
    const child = unwrap(info, member.type)
    if (child?.kind !== 'struct' || seen.has(member.type)) continue
    seen.add(member.type)
    const found = firstPointer(info, child, base + member.offset, seen)
    if (found) return found
  }
  return undefined
}

/** The pointer stored in a libc++ unique_ptr, through an empty compressed pair. */
export function uniquePtrSlot(
  info: DwarfInfo,
  typeRef: number
): { offset: number; pointee: number } | undefined {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'struct' || libcxxValueKind(type.name) !== 'unique-ptr') return undefined
  return firstPointer(info, type, 0, new Set())
}

function sameUnwrapped(info: DwarfInfo, left: number, right: number): boolean {
  if (left === right) return true
  const a = unwrap(info, left)
  const b = unwrap(info, right)
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'struct' && b.kind === 'struct') return a.name !== '' && a.name === b.name
  if (a.kind === 'base' && b.kind === 'base') return a.name === b.name && a.byteSize === b.byteSize
  return a === b
}

/** A pointer whose target is the wanted type, through nested structs. */
function pointerTo(
  info: DwarfInfo,
  type: DwarfType,
  base: number,
  wanted: number,
  seen: Set<number>
): { offset: number; pointee: number } | undefined {
  if (type.kind !== 'struct') return undefined
  for (const member of type.members) {
    const child = unwrap(info, member.type)
    if (child?.kind === 'pointer' && sameUnwrapped(info, child.type, wanted)) {
      return { offset: base + member.offset, pointee: child.type }
    }
  }
  for (const member of type.members) {
    const child = unwrap(info, member.type)
    if (child?.kind !== 'struct' || seen.has(member.type)) continue
    seen.add(member.type)
    const found = pointerTo(info, child, base + member.offset, wanted, seen)
    if (found) return found
  }
  return undefined
}

/** The element pointer stored in a libc++ shared_ptr. The control block is the other pointer. */
export function sharedPtrSlot(
  info: DwarfInfo,
  typeRef: number
): { offset: number; pointee: number } | undefined {
  const type = unwrap(info, typeRef)
  if (!type || type.kind !== 'struct' || libcxxValueKind(type.name) !== 'shared-ptr') return undefined
  const wanted = type.params?.[0]
  if (wanted !== undefined) {
    const match = pointerTo(info, type, 0, wanted, new Set())
    if (match) return match
  }
  return firstPointer(info, type, 0, new Set())
}

function smartSlot(
  info: DwarfInfo,
  typeRef: number,
  kind: LibcxxValueKind | undefined
): { offset: number; pointee: number } | undefined {
  if (kind === 'unique-ptr') return uniquePtrSlot(info, typeRef)
  if (kind === 'shared-ptr') return sharedPtrSlot(info, typeRef)
  return undefined
}

/**
 * unique_ptr and shared_ptr walk as one pointer to the element.
 * The offset is the pointer inside the smart-pointer object.
 */
function smartPointerSchema(
  info: DwarfInfo,
  typeRef: number,
  type: DwarfStructType,
  depth: number,
  stack: Set<number>
): ExpandField | undefined {
  const kind = libcxxValueKind(type.name)
  const slot = smartSlot(info, typeRef, kind)
  if (!slot) return undefined
  const pointeeSize = typeByteSize(info, slot.pointee)
  if (pointeeSize <= 0) return undefined
  const pointee = depth > 0 ? schemaOf(info, slot.pointee, depth - 1, stack) : undefined
  const child = pointee ?? { offset: 0, size: pointeeSize, kind: 'scalar' as const }
  return {
    offset: slot.offset,
    size: 4,
    kind: 'pointer',
    fields: [{ ...child, size: child.size || pointeeSize }],
  }
}

/** True when a value of this type can point at another value within depth. Containers stay opaque. */
function containsPointer(info: DwarfInfo, typeRef: number, depth: number, seen = new Set<number>()): boolean {
  if (depth <= 0) return false
  const type = unwrap(info, typeRef)
  if (!type) return false
  if (type.kind === 'pointer') return !isCharPointer(info, typeRef)
  if (type.kind === 'array') return containsPointer(info, type.element, depth - 1, seen)
  if (type.kind !== 'struct') return false
  if (containerOf(info, typeRef)) return false
  const kind = libcxxValueKind(type.name)
  if (kind === 'unique-ptr' || kind === 'shared-ptr') return true
  if (seen.has(typeRef)) return false
  seen.add(typeRef)
  for (const member of type.members) {
    const memberType = unwrap(info, member.type)
    const memberKind = memberType?.kind === 'struct' ? libcxxValueKind(memberType.name) : undefined
    const immediate = (memberType?.kind === 'pointer' && !isCharPointer(info, member.type))
      || memberKind === 'unique-ptr'
      || memberKind === 'shared-ptr'
    if (immediate || containsPointer(info, member.type, depth - 1, seen)) {
      seen.delete(typeRef)
      return true
    }
  }
  seen.delete(typeRef)
  return false
}

/** Schema for a variable that contains a pointer. A smart pointer keeps its element pointer's offset. */
function variableExpand(info: DwarfInfo, typeRef: number, byteSize: number, depth: number): ExpandField | undefined {
  if (!containsPointer(info, typeRef, depth)) return undefined
  const schema = schemaOf(info, typeRef, depth, new Set())
  if (!schema) return undefined
  const type = unwrap(info, typeRef)
  const kind = type?.kind === 'struct' ? libcxxValueKind(type.name) : undefined
  if (kind === 'unique-ptr' || kind === 'shared-ptr') {
    return { offset: 0, size: byteSize, kind: 'struct', fields: [schema] }
  }
  return schema
}

/**
 * One memory-read plan per locId whose function has frame or indirect locals.
 * Every locId of that function shares the same frame base and variable list.
 */
export function memoryPlanFor(
  info: DwarfInfo,
  entries: { locId: number; functionName: string }[],
  depth = 8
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
    const sub = findSubprogram(info, name)
    if (!sub) continue
    const vars: MemoryPlanVar[] = []
    for (const variable of sub.vars) {
      // The coroutine frame object is the pointer the user locals hang off.
      if (variable.name === '__coro_frame' || variable.name === '__promise') continue
      const byteSize = typeByteSize(info, variable.type)
      if (byteSize <= 0) continue
      const follow = pointerFollowBytes(info, variable.type)
      const container = containerOf(info, variable.type)
      const nests = elementNests(info, variable.type, depth)
      const expand = variableExpand(info, variable.type, byteSize, depth)
      const planned: MemoryPlanVar = {
        offset: 0,
        byteSize,
        followBytes: follow > 0 ? follow : undefined,
        layout: container?.layout,
        elementSize: container?.elementSize,
        nests: nests.length > 0 ? nests : undefined,
        expand,
        expandDepth: expand ? depth : undefined,
      }
      if (variable.loc.kind === 'fbreg') {
        planned.offset = variable.loc.offset
        if (variable.loc.indirect !== undefined) planned.indirect = variable.loc.indirect
        vars.push(planned)
      } else if (variable.loc.kind === 'local' && variable.loc.indirect !== undefined) {
        planned.offset = variable.loc.indirect
        planned.baseLocal = variable.loc.index
        vars.push(planned)
      }
    }
    if (vars.length === 0) continue
    const needsFrame = vars.some((variable) => variable.baseLocal === undefined)
    if (needsFrame && !sub.frameBase) continue
    const site: MemoryPlanSite = { locIds: ids, vars }
    if (sub.frameBase?.kind === 'local') site.frameBaseLocal = sub.frameBase.index
    else if (sub.frameBase?.kind === 'global') site.frameBaseGlobal = sub.frameBase.index
    for (const locId of ids) plan.set(locId, site)
  }
  return plan
}
