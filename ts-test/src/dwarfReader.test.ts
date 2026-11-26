import { expect } from 'chai'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  containerOf,
  elementNests,
  findSubprogram,
  memoryPlanFor,
  readDwarf,
  typeByteSize,
  type DwarfInfo,
  type DwarfSubprogram,
} from '../../src/dwarfReader.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STACK_ROOT = join(__dirname, '../../../../..')
const TOOL = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/usr/local/bin')
const CLANG = join(TOOL, 'clang')
const WASM_LD = join(TOOL, 'wasm-ld')
const FIXTURES = join(STACK_ROOT, 'daemonarium/kernel/wasm-determinism/tests/fixtures')
const SYSROOT = join(STACK_ROOT, 'daemonarium/reflection-toolchain/sysroot/emscripten/cache/sysroot')
const LIBCXX = join(SYSROOT, 'lib/wasm32-emscripten/libc++-debug-noexcept.a')
const LIBCXXABI = join(SYSROOT, 'lib/wasm32-emscripten/libc++abi-debug-noexcept.a')

async function compile(source: string, exports: string[]): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'dwarf-reader-'))
  try {
    const object = join(dir, 'unit.o')
    const wasm = join(dir, 'unit.wasm')
    const compiled = spawnSync(CLANG, [
      '--target=wasm32', '-g', '-O0', '-c', '-ffreestanding', '-fno-builtin', '-nostdlib',
      '-o', object, source,
    ])
    expect(compiled.status, compiled.stderr?.toString()).to.equal(0)
    const linked = spawnSync(WASM_LD, [
      '--no-entry', '--allow-undefined',
      ...exports.map((name) => `--export=${name}`),
      '-o', wasm, object,
    ])
    expect(linked.status, linked.stderr?.toString()).to.equal(0)
    return new Uint8Array(await readFile(wasm))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('dwarf reader', function () {
  it('reads calc locals as fbreg slots off wasm local 1', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD)) {
      this.skip()
      return
    }
    const info = readDwarf(await compile(join(FIXTURES, 'calc.c'), ['calc']))
    expect(info).to.be.ok
    const calc = info!.subs.get('calc')
    expect(calc?.frameBase).to.deep.equal({ kind: 'local', index: 1 })
    const vars = new Map((calc?.vars ?? []).map((variable) => [variable.name, variable]))
    expect(vars.get('n')?.loc).to.deep.equal({ kind: 'fbreg', offset: 12 })
    expect(vars.get('acc')?.loc).to.deep.equal({ kind: 'fbreg', offset: 8 })
    expect(vars.get('i')?.loc).to.deep.equal({ kind: 'fbreg', offset: 4 })
    const intType = info!.types.get(vars.get('n')!.type)
    expect(intType).to.include({ kind: 'base', name: 'int', byteSize: 4 })
    const plan = memoryPlanFor(info!, [{ locId: 3, functionName: 'calc' }, { locId: 4, functionName: 'other' }])
    expect(plan.get(3)?.frameBaseLocal).to.equal(1)
    expect(plan.get(3)?.vars.map((variable) => variable.offset).sort((a, b) => a - b)).to.deep.equal([4, 8, 12])
    expect(plan.get(4)).to.equal(undefined)
  })

  it('reads a pointer to a struct', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD)) {
      this.skip()
      return
    }
    const info = readDwarf(await compile(join(FIXTURES, 'struct.c'), ['read', 'demo']))
    expect(info).to.be.ok
    const read = info!.subs.get('read')
    const demo = info!.subs.get('demo')
    expect(read?.frameBase).to.deep.equal({ kind: 'local', index: 1 })
    expect(demo?.frameBase).to.deep.equal({ kind: 'local', index: 0 })
    const pointer = info!.types.get(read!.vars[0]!.type)
    expect(pointer?.kind).to.equal('pointer')
    if (pointer?.kind !== 'pointer') return
    const point = info!.types.get(pointer.type)
    expect(point).to.include({ kind: 'struct', name: 'Point', byteSize: 8 })
    if (point?.kind !== 'struct') return
    expect(point.members.map((member) => [member.name, member.offset])).to.deep.equal([['x', 0], ['y', 4]])
    expect(point.params).to.deep.equal([])
    expect(typeByteSize(info!, read!.vars[0]!.type)).to.equal(4)
    const byValue = demo!.vars.find((variable) => variable.name === 'p')
    expect(byValue?.loc).to.deep.equal({ kind: 'fbreg', offset: 8 })
    expect(typeByteSize(info!, byValue!.type)).to.equal(8)
  })

  it('reads an array count and element size', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD)) {
      this.skip()
      return
    }
    const dir = await mkdtemp(join(tmpdir(), 'dwarf-array-'))
    try {
      const source = join(dir, 'arr.c')
      await writeFile(source, 'int sum(void) { int a[3]; a[0] = 1; return a[0]; }\n')
      const info = readDwarf(await compile(source, ['sum']))
      const sum = info?.subs.get('sum')
      const array = info?.types.get(sum!.vars[0]!.type)
      expect(array).to.include({ kind: 'array', count: 3, byteSize: 12 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names an out-of-line method from DW_AT_specification', async function () {
    if (!existsSync(CLANG) || !existsSync(WASM_LD)) {
      this.skip()
      return
    }
    const dir = await mkdtemp(join(tmpdir(), 'dwarf-spec-'))
    try {
      const source = join(dir, 'spec.cpp')
      await writeFile(source, [
        'struct Sender { int play(); };',
        'int Sender::play() { int left = 1; int right = 2; int num = 3; return left + right + num; }',
        'extern "C" int run() { Sender s; return s.play(); }',
        '',
      ].join('\n'))
      const info = readDwarf(await compile(source, ['run']))
      expect(info).to.be.ok
      const plays = info!.byName?.get('play') ?? []
      expect(plays.length).to.be.greaterThan(0)
      const names = new Set(plays.flatMap((sub) => sub.vars.map((variable) => variable.name)))
      expect(names.has('left'), [...names].join(',')).to.equal(true)
      expect(names.has('right'), [...names].join(',')).to.equal(true)
      expect(names.has('num'), [...names].join(',')).to.equal(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads libc++ string and vector as 12-byte containers', async function () {
    this.timeout(15_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(LIBCXXABI)) {
      this.skip()
      return
    }
    const info = readDwarf(await compileContainers(join(FIXTURES, 'containers.cpp')))
    expect(info).to.be.ok
    const play = info!.subs.get('play')
    const vars = new Map((play?.vars ?? []).map((variable) => [variable.name, variable]))
    expect(typeByteSize(info!, vars.get('s')!.type)).to.equal(12)
    expect(typeByteSize(info!, vars.get('longText')!.type)).to.equal(12)
    expect(typeByteSize(info!, vars.get('v')!.type)).to.equal(12)
    expect(containerOf(info!, vars.get('s')!.type)).to.deep.equal({ layout: 'libcxx-string' })
    expect(containerOf(info!, vars.get('longText')!.type)).to.deep.equal({ layout: 'libcxx-string' })
    expect(containerOf(info!, vars.get('v')!.type)).to.deep.equal({ layout: 'libcxx-vector', elementSize: 4 })
  })

  it('reads libc++ map, set, and unordered_map', async function () {
    this.timeout(60_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(LIBCXXABI)) {
      this.skip()
      return
    }
    const info = readDwarf(await compileContainers(join(FIXTURES, 'assoc.cpp')))
    expect(info).to.be.ok
    const play = info!.subs.get('play')
    const vars = new Map((play?.vars ?? []).map((variable) => [variable.name, variable]))
    expect(typeByteSize(info!, vars.get('m')!.type)).to.equal(12)
    expect(typeByteSize(info!, vars.get('s')!.type)).to.equal(12)
    expect(typeByteSize(info!, vars.get('u')!.type)).to.equal(20)
    expect(containerOf(info!, vars.get('m')!.type)).to.deep.equal({
      layout: 'libcxx-tree',
      elementSize: 8,
      keySize: 4,
      valueOffset: 4,
    })
    expect(containerOf(info!, vars.get('s')!.type)).to.deep.equal({ layout: 'libcxx-tree', elementSize: 4 })
    expect(containerOf(info!, vars.get('u')!.type)).to.deep.equal({
      layout: 'libcxx-hash',
      elementSize: 8,
      keySize: 4,
      valueOffset: 4,
    })
  })

  it('joins an escaped C++ name and leaves a mismatched overload without a plan', () => {
    const sized: DwarfSubprogram = {
      name: 'operator new',
      frameBase: { kind: 'local', index: 0 },
      vars: [{ name: 'size', type: 1, loc: { kind: 'fbreg', offset: 0 } }],
      formals: [{ type: 1 }],
    }
    const aligned: DwarfSubprogram = {
      name: 'operator new',
      frameBase: { kind: 'local', index: 0 },
      vars: [{ name: 'size', type: 1, loc: { kind: 'fbreg', offset: 0 } }],
      formals: [{ type: 2 }],
    }
    const run: DwarfSubprogram = {
      name: 'run',
      frameBase: { kind: 'local', index: 0 },
      vars: [{ name: 'n', type: 2, loc: { kind: 'fbreg', offset: 4 } }],
      formals: [],
    }
    const info: DwarfInfo = {
      types: new Map([
        [1, { kind: 'base', name: 'unsigned long', encoding: 7, byteSize: 4 }],
        [2, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
      ]),
      subs: new Map([
        ['operator new', aligned],
        ['run', run],
        ['_ZL3runv', run],
      ]),
      byName: new Map([
        ['operator new', [sized, aligned]],
        ['run', [run]],
      ]),
    }
    expect(findSubprogram(info, 'run\\28\\29')).to.equal(run)
    expect(findSubprogram(info, 'run\\28\\29_2')).to.equal(run)
    expect(findSubprogram(info, '_ZL3runv')).to.equal(run)
    expect(findSubprogram(info, 'operator new\\28unsigned\\20long\\29')).to.equal(sized)
    expect(findSubprogram(info, 'operator new\\28int\\29')).to.equal(aligned)
    expect(findSubprogram(info, 'operator new\\28nope\\29')).to.equal(undefined)
    expect(memoryPlanFor(info, [{ locId: 1, functionName: 'operator new\\28nope\\29' }]).size).to.equal(0)
    expect(memoryPlanFor(info, [{ locId: 2, functionName: 'run\\28\\29' }]).size).to.equal(1)
  })

  describe('findSubprogram normalization', () => {
    function signatureInfo() {
      const byVoid: DwarfSubprogram = { name: 'f', vars: [], formals: [] }
      const byInt: DwarfSubprogram = { name: 'f', vars: [], formals: [{ type: 2 }] }
      const opnew: DwarfSubprogram = { name: 'operator new', vars: [], formals: [{ type: 3 }] }
      const info: DwarfInfo = {
        types: new Map([
          [1, { kind: 'base', name: 'unsigned long', encoding: 7, byteSize: 4 }],
          [2, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
          [3, { kind: 'typedef', name: 'size_t', type: 1 }],
        ]),
        subs: new Map([
          ['f', byInt],
          ['operator new', opnew],
        ]),
        byName: new Map([
          ['f', [byVoid, byInt]],
          ['operator new', [opnew]],
        ]),
      }
      return { info, byVoid, byInt, opnew }
    }

    it('strips const from the signature', () => {
      const { info, byInt } = signatureInfo()
      expect(findSubprogram(info, 'f\\28const\\20int\\29')).to.equal(byInt)
    })

    it('treats void as no parameters', () => {
      const { info, byVoid } = signatureInfo()
      expect(findSubprogram(info, 'f\\28void\\29')).to.equal(byVoid)
    })

    it('drops a default argument and the parameter name', () => {
      const { info, byInt } = signatureInfo()
      expect(findSubprogram(info, 'f\\28int\\20x\\20=\\200\\29')).to.equal(byInt)
    })

    it('cuts a template argument list off the function name', () => {
      const { info, byInt } = signatureInfo()
      expect(findSubprogram(info, 'f\\3Cint\\3E\\28int\\29')).to.equal(byInt)
    })

    it('keeps a typedef name and strips a std prefix', () => {
      const { info, opnew } = signatureInfo()
      expect(findSubprogram(info, 'operator new\\28std::__2::size_t\\29')).to.equal(opnew)
    })

    it('matches a qualified method to the DWARF name after the last qualifier', () => {
      const apply: DwarfSubprogram = { name: 'apply', vars: [], formals: [] }
      const info: DwarfInfo = {
        types: new Map(),
        subs: new Map([['apply', apply]]),
        byName: new Map([['apply', [apply]]]),
      }
      expect(findSubprogram(info, 'DbgCalc::apply\\28\\29')).to.equal(apply)
      expect(findSubprogram(info, 'DbgCalc::apply\\28\\29_2')).to.equal(apply)
    })

    it('attaches nothing when the normalized parameters still miss', () => {
      const { info } = signatureInfo()
      expect(findSubprogram(info, 'f\\28nope\\29')).to.equal(undefined)
    })

    it('returns the same subprogram from the cache', () => {
      const { info } = signatureInfo()
      expect(findSubprogram(info, 'f\\28int\\29')).to.equal(findSubprogram(info, 'f\\28int\\29'))
    })

    it('spells a pointer with no target type as void*', () => {
      const bare: DwarfSubprogram = { name: 'operator delete', vars: [], formals: [{ type: 4 }] }
      const sized: DwarfSubprogram = {
        name: 'operator delete',
        vars: [],
        formals: [{ type: 4 }, { type: 1 }],
      }
      const info: DwarfInfo = {
        types: new Map([
          [1, { kind: 'base', name: 'unsigned long', encoding: 7, byteSize: 4 }],
          [4, { kind: 'pointer', type: 0, byteSize: 4 }],
        ]),
        subs: new Map([['operator delete', sized]]),
        byName: new Map([['operator delete', [bare, sized]]]),
      }
      const matched = 'operator delete\\28void*\\2C\\20unsigned\\20long\\29'
      const qualified = 'operator delete\\28const\\20void*\\2C\\20unsigned\\20long\\29'
      expect(findSubprogram(info, matched)).to.equal(sized)
      expect(findSubprogram(info, qualified)).to.equal(sized)
      expect(findSubprogram(info, 'operator delete\\28void*\\29')).to.equal(bare)
      expect(findSubprogram(info, 'operator delete\\28int\\29')).to.equal(undefined)
    })
  })

  it('treats vector of string as a vector and copies base members', async function () {
    this.timeout(60_000)
    if (!existsSync(CLANG) || !existsSync(WASM_LD) || !existsSync(LIBCXX) || !existsSync(LIBCXXABI)) {
      this.skip()
      return
    }
    const info = readDwarf(await compileContainers(join(FIXTURES, 'names.cpp')))
    expect(info).to.be.ok
    const run = findSubprogram(info!, 'run\\28\\29')
    const vars = new Map((run?.vars ?? []).map((variable) => [variable.name, variable]))
    const child = info!.types.get(vars.get('child')!.type)
    expect(child?.kind).to.equal('struct')
    if (child?.kind === 'struct') {
      const members = new Map(child.members.map((member) => [member.name, member.offset]))
      expect(members.get('base')).to.equal(0)
      expect(members.get('extra')).to.equal(4)
    }
    expect(containerOf(info!, vars.get('words')!.type)).to.deep.equal({
      layout: 'libcxx-vector',
      elementSize: 12,
    })
    const bits = [...info!.types.values()].find((type) => type.kind === 'struct' && type.name === 'Bits')
    expect(bits?.kind).to.equal('struct')
    if (bits?.kind === 'struct') {
      expect(bits.members.map((member) => member.offset)).to.deep.equal([0, 0])
    }
    const malloc = findSubprogram(info!, 'malloc')
    expect(malloc?.vars.find((variable) => variable.name === 'size')?.paramIndex).to.equal(0)
    const deleted = findSubprogram(info!, 'operator delete\\28void*\\2C\\20unsigned\\20long\\29')
    expect(deleted?.vars.some((variable) => variable.name === 'pointer')).to.equal(true)
  })

  it('names coroutine locals through the resume clone and location lists', function () {
    const wasmPath = join(STACK_ROOT, 'daemonarium/rpc/rpc-cpp/build-web/examples/modules/dbg_calc_sender.wasm')
    if (!existsSync(wasmPath)) {
      this.skip()
      return
    }
    const info = readDwarf(new Uint8Array(readFileSync(wasmPath)))
    expect(info).to.be.ok
    const resume = findSubprogram(info!, 'DbgCalcSender::play() (resume)')
    expect(resume?.vars.find((variable) => variable.name === 'left')?.loc).to.deep.equal({
      kind: 'fbreg',
      offset: 92,
      indirect: 0xa0,
    })
    expect(resume?.vars.find((variable) => variable.name === 'right')?.loc).to.deep.equal({
      kind: 'fbreg',
      offset: 92,
      indirect: 0xa4,
    })
    const ramp = findSubprogram(info!, 'DbgCalcSender::play()')
    expect(ramp?.vars.find((variable) => variable.name === 'left')?.loc).to.deep.equal({
      kind: 'local',
      index: 3,
      indirect: 0xa0,
    })
    const wrapper = findSubprogram(info!, '.L_ZN13DbgCalcSender4playEv.__await_suspend_wrapper__await')
    expect(wrapper).to.equal(ramp)
    const plan = memoryPlanFor(info!, [{ locId: 1, functionName: 'DbgCalcSender::play() (resume)' }])
    const planned = plan.get(1)?.vars.find((variable) => variable.offset === 92 && variable.indirect === 0xa0)
    expect(planned?.byteSize).to.equal(4)
    expect(planned?.baseLocal).to.equal(undefined)
  })

  it('plans one nest per nested container down to the given depth', () => {
    const intType = 1
    const pointer = 8
    const vectorInt = 2
    const vectorVector = 3
    const stringType = 4
    const vectorString = 5
    const vectorVectorString = 6
    const mapType = 7
    const vector = (ref: number, name: string, param: number) => ({
      kind: 'struct' as const,
      name,
      byteSize: 12,
      members: [{ name: '__begin_', type: pointer, offset: 0 }],
      params: [param],
    })
    const info: DwarfInfo = {
      types: new Map([
        [intType, { kind: 'base', name: 'int', encoding: 5, byteSize: 4 }],
        [pointer, { kind: 'pointer', type: intType, byteSize: 4 }],
        [vectorInt, vector(vectorInt, 'std::__2::vector<int, std::__2::allocator<int>>', intType)],
        [vectorVector, vector(vectorVector, 'std::__2::vector<std::__2::vector<int>>', vectorInt)],
        [stringType, {
          kind: 'struct',
          name: 'std::__2::basic_string<char, std::__2::char_traits<char>, std::__2::allocator<char>>',
          byteSize: 12,
          members: [],
        }],
        [vectorString, vector(vectorString, 'std::__2::vector<std::__2::basic_string<char>>', stringType)],
        [vectorVectorString, vector(vectorVectorString, 'std::__2::vector<std::__2::vector<std::__2::basic_string<char>>>', vectorString)],
        [mapType, {
          kind: 'struct',
          name: 'std::__2::map<int, std::__2::vector<int>>',
          byteSize: 12,
          members: [],
          params: [intType, vectorInt],
        }],
      ]),
      subs: new Map(),
    }
    expect(elementNests(info, vectorInt, 8)).to.deep.equal([])
    expect(elementNests(info, vectorVector, 8)).to.deep.equal([{
      offset: 0,
      byteSize: 12,
      layout: 'libcxx-vector',
      elementSize: 4,
    }])
    expect(elementNests(info, vectorVectorString, 1)).to.deep.equal([{
      offset: 0,
      byteSize: 12,
      layout: 'libcxx-vector',
      elementSize: 12,
    }])
    expect(elementNests(info, vectorVectorString, 2)[0]?.children).to.deep.equal([{
      offset: 0,
      byteSize: 12,
      layout: 'libcxx-string',
    }])
    expect(elementNests(info, mapType, 8)).to.deep.equal([{
      offset: 4,
      byteSize: 12,
      layout: 'libcxx-vector',
      elementSize: 4,
    }])
  })
})

async function compileContainers(source: string): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'dwarf-cxx-'))
  try {
    const object = join(dir, 'unit.o')
    const wasm = join(dir, 'unit.wasm')
    const compiled = spawnSync(CLANG, [
      '--target=wasm32', '-g', '-O0', '-std=c++20', '-fno-exceptions', '-fno-rtti',
      '-nostdlib', '-nostdinc++',
      '-isystem', join(SYSROOT, 'include/c++/v1'),
      '-isystem', join(SYSROOT, 'include'),
      '-c', '-o', object, source,
    ])
    expect(compiled.status, compiled.stderr?.toString()).to.equal(0)
    const linked = spawnSync(WASM_LD, [
      '--no-entry', '--allow-undefined', '--export=play', '--export=memory',
      '-o', wasm, object, LIBCXX, LIBCXXABI,
    ])
    expect(linked.status, linked.stderr?.toString()).to.equal(0)
    return new Uint8Array(await readFile(wasm))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
