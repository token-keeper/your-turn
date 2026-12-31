import { expect, mock, test } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const SID = 'SID_aaa'
const NEW_SID = 'SID_bbb'
const FILE = `/home/t/.claude/your-turn/${SID}.json`
const SINCE = new Date(2026, 11, 4, 18, 40).getTime()
const hint = (isWorking: boolean) =>
  ({
    plugin: 'your-turn',
    component: 'PromptHint',
    surface: 'terminal',
    props: { isDraft: false, isWorking, hint: '? for shortcuts' },
  }) as const
const HINT = hint(false)
const WORKING = hint(true)

// 기본 칩이 그려진 화면 전체 (다른 줄이 없는 것까지 본다)
const FIRST = [' 결정 ', ' 첫 대화를 시작해주세요! · 12-04 18:40부터', '? for shortcuts']
const BUSY = [' 기다림 ', ' 답변 쓰는 중 · 12-04 18:40부터', '? for shortcuts']

type Held = { release: () => void }
let holding = false
let holdRead = false
// 파일별 수정 시각 (없으면 7)
const mt = new Map<string, number>()
let held: Held[] = []
let onHeld: (() => void) | null = null
const heldCount = (n: number) =>
  new Promise<void>(res => {
    const check = () => (held.length >= n ? res() : (onHeld = check))
    check()
  })

type Opts = { sid?: string; rows?: SessionMessage[] }
function engine(on: On, files: Record<string, string>, opts: Opts = {}) {
  on('session.id', () => ({ value: opts.sid ?? SID }))
  on('session.messages', () => ({ value: opts.rows ?? [] }))
  on('session.load', (_, e) => {
    if (e.id === undefined) opts.sid = NEW_SID
    opts.rows = []
    // 테스트 도구는 맨 아래에서 { id } 를 돌려주는 것을 막아 { skip } 으로 답한다. mod 는 둘을 구분하지 않는다
    return { skip: 'mock' }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/t' : undefined }))
  on('fs.stat', async (_, e) => {
    if (holding) {
      await new Promise<void>(res => {
        held.push({ release: res })
        const f = onHeld
        onHeld = null
        f?.()
      })
    }
    const body = files[e.path]
    if (body === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: { kind: 'file', size: body.length, mtimeMs: mt.get(e.path) ?? 7, isLink: false } }
  })
  // 실제 디스크처럼 읽는 순간의 내용을 잡아 두고, 돌려주는 것만 늦춘다
  on('fs.read', async (_, e) => {
    const body = files[e.path]
    if (holdRead) {
      await new Promise<void>(res => {
        held.push({ release: res })
        const f = onHeld
        onHeld = null
        f?.()
      })
    }
    if (body === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: body }
  })
  on('fs.remove', (_, e) => {
    if (files[e.path] === undefined) throw new Error(`ENOENT ${e.path}`)
    delete files[e.path]
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>? for shortcuts</Text>
  })
  return mock.clock(on, { now: SINCE })
}

const ASK = JSON.stringify({ kind: '결정', text: '방식 고르기', since: SINCE })
const WAIT = JSON.stringify({ kind: '기다림', text: '작업 중', since: SINCE })
const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const flush = async () => {
  for (let i = 0; i < 500; i++) await Promise.resolve()
}
const shown = async ($: Engine, props: typeof HINT | typeof WORKING = HINT) => {
  const ui = await $.ui.mount(props)
  const t = (await ui.findAll({ type: 'Text' })).map(x => x.text)
  await ui.unmount()
  return t
}
const reset = () => {
  held = []
  onHeld = null
  holding = false
  holdRead = false
  mt.clear()
}

test('경쟁: 답장 지우기 중에 온 3초 확인은 건너뛰고, 지운 칩은 남지 않는다', async ($, on) => {
  reset()
  const files: Record<string, string> = { [FILE]: ASK }
  const clock = engine(on, files)
  await start($)

  holding = true
  const p = $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } })
  await heldCount(1) // 지우기 뒤 다시 읽는 load 의 stat 에서 멈춤
  holding = false
  await clock.advance(3_000) // 3초 확인: 앞 작업이 돌고 있어 건너뜀 (2초 대기도 지나 프롬프트는 넘어감)
  expect(held.length).toBe(1)
  held[0]?.release()
  await p
  await flush()

  expect(files[FILE]).toBe(undefined)
  await clock.advance(3_000)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('경쟁: 읽기 중이던 3초 확인이 끝난 뒤 지운다 — 옛 값이 지운 칩을 되살리지 않는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)
  files[FILE] = ASK // mtime 7 (전에는 없음)

  holdRead = true
  const adv = clock.advance(3_000) // 3초 확인: 바뀐 파일(결정)을 읽은 채 돌려주기 전에 멈춤
  await heldCount(1)
  await adv
  holdRead = false
  const p = $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } }) // 지우기는 줄 뒤에 섬
  await flush() // 줄이 없다면 지우기가 여기서 먼저 끝난다
  held[0]?.release() // 이제야 옛 읽기가 끝남. 줄이 없으면 이 옛 값이 지운 칩을 되살린다
  await p
  await flush()

  expect(files[FILE]).toBe(undefined)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('경쟁: 3초 확인이 막 쓴 기다림을 읽는 중에 끼워 보내도 기다림은 남는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)
  files[FILE] = WAIT // Claude 가 턴 중에 방금 씀

  holdRead = true
  const adv = clock.advance(3_000)
  await heldCount(1)
  holdRead = false
  const p = $.prompt.submit({ text: '이것도', wait: false, origin: { kind: 'composer' }, turnId: 't1' })
  held[0]?.release()
  await adv
  await p
  await flush()

  expect(files[FILE]).toBe(WAIT)
})

test('파일 작업이 멈춰도 사람의 메시지는 2초 뒤 넘어간다', async ($, on) => {
  reset()
  const clock = engine(on, { [FILE]: ASK })
  await start($)

  holding = true
  const p = $.prompt.submit({ text: '급함', wait: false, origin: { kind: 'composer' } })
  await heldCount(1)
  await clock.advance(2_000)
  expect(await p).toEqual({ text: '급함' })
  holding = false
  held[0]?.release()
})

test('막힌 파일 작업은 5초 뒤 포기하고 줄이 다시 돈다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)

  files[FILE] = ASK
  mt.set(FILE, 10)
  holding = true
  await clock.advance(3_000) // 3초 확인의 stat 이 영영 안 끝남 (3초)
  await heldCount(1)
  holding = false

  files[FILE] = WAIT // Claude 가 새로 씀
  mt.set(FILE, 20)
  await clock.advance(3_000) // 6초: 아직 막힘 → 건너뜀
  await clock.advance(3_000) // 8초에 포기 → 9초 확인이 새 칩을 읽음
  await flush()
  expect((await shown($))[0]).toBe(' 기다림 ')

  await $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } }) // 2초를 기다리지 않고 바로 지움
  await flush()
  expect(files[FILE]).toBe(undefined)
})

test('2초가 지나 메시지가 먼저 넘어가면 늦은 지우기는 하지 않는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)

  files[FILE] = ASK
  mt.set(FILE, 10)
  holding = true
  await clock.advance(3_000) // 3초 확인이 막혀 줄이 멈춤
  await heldCount(1)
  holding = false

  const p = $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } }) // 지우기는 줄 뒤에 섬
  await clock.advance(2_000) // 2초 대기가 먼저 끝남
  await p
  files[FILE] = WAIT // 턴이 시작돼 Claude 가 새 칩을 씀
  mt.set(FILE, 20)
  held[0]?.release() // 막혔던 확인이 끝나고, 줄 뒤의 지우기 차례
  await flush()

  expect(files[FILE]).toBe(WAIT)
  expect((await shown($))[0]).toBe(' 기다림 ')
})

test('5초에 포기한 읽기가 늦게 끝나 옛 값을 써도 다음 3초 확인이 바로잡는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)

  files[FILE] = ASK
  mt.set(FILE, 10)
  holdRead = true
  await clock.advance(3_000) // 3초 확인: 결정을 읽은 채 돌려주기 전에 멈춤
  await heldCount(1)
  holdRead = false
  await clock.advance(5_000) // 8초: 포기, 줄이 다시 돎
  await flush()

  await $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } }) // 사람이 답함 → 지움
  await flush()
  expect(files[FILE]).toBe(undefined)
  held[0]?.release() // 포기했던 읽기가 늦게 끝나 옛 결정을 씀
  await flush()
  await clock.advance(3_000)
  await flush()

  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('/clear: 파일 작업이 멈춰도 2초 안에 끝나고, 풀리면 옛 칩 없이 「첫 대화」', async ($, on) => {
  reset()
  const clock = engine(on, { [FILE]: ASK }, { rows: [{ role: 'assistant', text: '네', toolUses: [] }] })
  await start($)
  expect((await shown($))[1]).toBe(' 방식 고르기 · 12-04 18:40부터')

  holding = true
  const p = $.session.load({ messages: [] })
  await heldCount(1)
  await clock.advance(2_000)
  expect(await p).toEqual({ skip: 'mock' })
  holding = false
  held[0]?.release()
  await clock.settle()
  expect(await shown($)).toEqual(FIRST)
})

test('경쟁: 3초 확인이 옛 세션 칩을 읽는 중에 /clear 해도 그 칩이 새 세션에 남지 않는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files, { rows: [{ role: 'assistant', text: '네', toolUses: [] }] })
  await start($)
  files[FILE] = ASK

  holdRead = true
  const adv = clock.advance(3_000) // 3초 확인: 옛 세션의 결정을 읽은 채 멈춤
  await heldCount(1)
  await adv
  holdRead = false
  const p = $.session.load({ messages: [] })
  await clock.settle()
  held[0]?.release()
  await p
  expect(await shown($)).toEqual(FIRST)
})

test('끼워 보내기의 파일 읽기가 2초 넘게 멈췄다 풀려도 그 사이 Claude 가 쓴 결정 칩은 지우지 않는다', async ($, on) => {
  reset()
  const files: Record<string, string> = { [FILE]: ASK }
  const clock = engine(on, files)
  await start($)

  holding = true
  const p = $.prompt.submit({ text: '이것도', wait: false, origin: { kind: 'composer' }, turnId: 't1' })
  await heldCount(1)
  await clock.advance(2_000)
  await p
  const next = JSON.stringify({ kind: '결정', text: '새로 고르기', since: SINCE })
  files[FILE] = next
  mt.set(FILE, 20)
  holding = false
  held[0]?.release()
  await clock.settle()

  expect(files[FILE]).toBe(next)
  expect((await shown($))[1]).toBe(' 새로 고르기 · 12-04 18:40부터')
})

test('포기한 읽기가 끝내 안 끝나도 다음 3초 확인이 같은 파일을 다시 읽는다', async ($, on) => {
  reset()
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await start($)

  files[FILE] = ASK
  holdRead = true
  await clock.advance(3_000) // 3초 확인: 내용을 읽다 멈춤 (수정 시각은 이미 봄)
  await heldCount(1)
  holdRead = false
  await clock.advance(6_000) // 8초에 포기 → 9초 확인
  expect((await shown($))[1]).toBe(' 방식 고르기 · 12-04 18:40부터')
})

test('/clear 뒤 파일 작업이 늦게 풀려도 그 사이 시작된 첫 턴의 기다림을 지우지 않는다', async ($, on) => {
  reset()
  const opts: Opts = { rows: [{ role: 'assistant', text: '네', toolUses: [] }] }
  const clock = engine(on, {}, opts)
  await start($)

  holding = true
  const cleared = $.session.load({ messages: [] })
  await heldCount(1)
  await clock.advance(2_000)
  await cleared
  const sent = $.prompt.submit({ text: '안녕', wait: false, origin: { kind: 'composer' } })
  await clock.advance(2_000)
  await sent
  opts.rows = [{ role: 'user', text: '안녕', toolUses: [] }]
  await $.turn.start({ text: '안녕', turnId: 't1' })
  expect(await shown($, WORKING)).toEqual(BUSY)

  holding = false
  held[0]?.release()
  await clock.settle()
  expect(await shown($, WORKING)).toEqual(BUSY)
})
