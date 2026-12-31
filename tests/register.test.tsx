import { expect, mock, test } from 'claude-code/testing'
import type { On, PromptOrigin, SessionMessage, TurnCompleteReason } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const SID = 'SID_aaa'
const NEW_SID = 'SID_bbb'
const FILE = `/home/t/.claude/your-turn/${SID}.json`
const NEW_FILE = `/home/t/.claude/your-turn/${NEW_SID}.json`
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
const DONE = [' 확인 ', ' 답변 왔어요 · 12-04 18:40부터', '? for shortcuts']

// 파일을 바꿀 때마다 수정 시각이 달라지게 쓴 횟수를 mtime 으로 준다
const mtimes = new Map<string, number>()
let writes = 0
function put(files: Record<string, string>, path: string, body: string) {
  files[path] = body
  mtimes.set(path, ++writes)
}

// 엔진 자리: 세션 id · HOME · 파일(경로 → 내용) · 안내 줄. 파일이 없으면 stat · read 가 실패한다
// onSubmit: 엔진 아래에서 프롬프트가 들어간 뒤(턴 시작) 할 일 — Claude 가 새 차례를 쓰는 자리
// removeFails: 파일 지우기가 늘 실패하는 엔진
// sid · rows: 지금 세션 id 와 대화 기록. 테스트가 도중에 바꾼다
// rowsAfterLoad: session.load 뒤의 대화 기록 (기본은 빈 대화). id 없이 부르면(/clear) 새 id 를 쓴다
// onLoad: 세션이 바뀌는 도중(next(e) 가 끝나기 전)에 할 일
// onId: 세션 id 를 읽을 때마다 할 일 (기다리면 그 훅이 늦어진다)
// onMessages: 대화를 읽을 때마다 할 일. 던지면 읽기 실패, 기다리면 읽기가 멈춘다
// drop: 다른 mod 가 메시지를 막음 · stateWrites: mod 가 $.state 에 쓴 차례
type Opts = {
  onSubmit?: () => void
  removeFails?: boolean
  sid?: string
  rows?: SessionMessage[]
  rowsAfterLoad?: SessionMessage[]
  onLoad?: () => Promise<void>
  onId?: () => void | Promise<void>
  onMessages?: () => void | Promise<void>
  drop?: boolean
  stateWrites?: string[]
}
function engine(on: On, files: Record<string, string>, opts: Opts = {}) {
  on('session.id', async () => {
    await opts.onId?.()
    return { value: opts.sid ?? SID }
  })
  on('session.messages', async () => {
    await opts.onMessages?.()
    return { value: opts.rows ?? [] }
  })
  // 실제 엔진처럼 세션 id 가 바뀌면 $.state 를 비운다(/rewind 는 그대로): 다시 쓸 때까지 값 없음으로 읽힌다
  const wiped = new Set<string>()
  on('state.get', async (_, e, next) => {
    const r = await next(e)
    return 'value' in r && r.value && wiped.has(e.key) ? { value: { ...r.value, value: undefined } } : r
  })
  on('state.set', async (_, e, next) => {
    const r = await next(e)
    wiped.delete(e.key)
    opts.stateWrites?.push(e.key)
    return r
  })
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.load', async (_, e) => {
    const id = e.id ?? NEW_SID
    if (id !== (opts.sid ?? SID)) {
      wiped.add('turn')
      wiped.add('base')
    }
    await opts.onLoad?.()
    opts.sid = id
    opts.rows = opts.rowsAfterLoad ?? []
    // 테스트 도구는 맨 아래에서 { id } 를 돌려주는 것을 막아 { skip } 으로 답한다. mod 는 둘을 구분하지 않는다
    return { skip: 'mock' }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/t' : undefined }))
  on('fs.stat', (_, e) => {
    const body = files[e.path]
    if (body === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: { kind: 'file', size: body.length, mtimeMs: mtimes.get(e.path) ?? 1, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const body = files[e.path]
    if (body === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: body }
  })
  on('fs.remove', (_, e) => {
    if (opts.removeFails) throw new Error(`EPERM ${e.path}`)
    if (files[e.path] === undefined) throw new Error(`ENOENT ${e.path}`)
    delete files[e.path]
    mtimes.delete(e.path)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    opts.onSubmit?.()
    if (opts.drop) return { drop: '막음' }
    return { text: e.text }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>? for shortcuts</Text>
  })
  return mock.clock(on, { now: SINCE })
}

const saved = (kind: string, text: string) => JSON.stringify({ kind, text, since: SINCE })

test('칩 3종: 글자 · 색, 모두 시작 시각이 붙는다', async ($, on) => {
  const cases = [
    { kind: '기다림', bg: '#8fb7ff', fg: '#0b1830', tail: ' · 12-04 18:40부터' },
    { kind: '결정', bg: '#f0b25a', fg: '#1a1205', tail: ' · 12-04 18:40부터' },
    { kind: '확인', bg: '#6fd39a', fg: '#06190e', tail: ' · 12-04 18:40부터' },
  ]
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  for (const c of cases) {
    put(files, FILE, saved(c.kind, '설명 한 줄'))
    await clock.advance(3_000)
    const ui = await $.ui.mount(HINT)

    const chip = await ui.find({ type: 'Text', text: c.kind })
    expect(chip?.text).toBe(` ${c.kind} `)
    expect(chip?.props.color).toBe(c.fg)
    expect(chip?.props.bold).toBe(true)
    const line = await ui.find({ type: 'Text', text: /설명 한 줄/ })
    expect(line?.text).toBe(` 설명 한 줄${c.tail}`)
    expect(line?.props.color).toBe(c.bg)
    const boxes = await ui.findAll({ type: 'Box' })
    expect(boxes.some(b => b.props.backgroundColor === c.bg && b.text === ` ${c.kind} `)).toBe(true)
    await ui.unmount()
  }
})

test('칩 줄이 next(e) 결과보다 위 (빈 줄 없음)', async ($, on) => {
  engine(on, { [FILE]: saved('결정', '데이터 방식 고르기') })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(HINT)

  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(texts[0]).toBe(' 결정 ')
  expect(texts.indexOf('? for shortcuts')).toBe(texts.length - 1)
  await ui.unmount()
})

test('새 세션, 값이 없으면 결정 「첫 대화」 + next(e) 결과 (빈 줄 없음)', async ($, on) => {
  engine(on, {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(HINT)

  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(texts).toEqual(FIRST)
  await ui.unmount()
})

for (const [name, body] of [
  ['깨진 JSON', '{"kind": "결정", "te'],
  ['모르는 종류', JSON.stringify({ kind: 'decide', text: 'x', since: SINCE })],
]) {
  test(`${name} → 상태에 맞는 기본 칩`, async ($, on) => {
    const opts: Opts = {}
    engine(on, { [FILE]: body ?? '' }, opts)
    await start($)
    expect(await shown($)).toEqual(FIRST)

    await begin($)
    expect(await shown($, WORKING)).toEqual(BUSY)
    opts.rows = TALK
    await end($)
    expect(await shown($)).toEqual(DONE)
  })
}

test('session.start 뒤 파일이 바뀌면 3초 안에 갱신된다', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  let ui = await $.ui.mount(HINT)
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(FIRST)
  await ui.unmount()

  put(files, FILE, saved('확인', '결과 보기'))
  await clock.advance(3_000)
  ui = await $.ui.mount(HINT)
  expect((await ui.find({ type: 'Text', text: /결과 보기/ }))?.text).toBe(' 결과 보기 · 12-04 18:40부터')
  await ui.unmount()
})

test('설명의 제어문자(ESC · 줄바꿈)는 공백으로 바꿔 한 줄로 그린다', async ($, on) => {
  engine(on, { [FILE]: saved('결정', '앞\u001b[31m빨강\n다음 줄') })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(HINT)

  expect((await ui.find({ type: 'Text', text: ' 결정 ' }))?.text).toBe(' 결정 ')
  expect((await ui.find({ type: 'Text', text: /빨강/ }))?.text).toBe(' 앞 [31m빨강 다음 줄 · 12-04 18:40부터')
  await ui.unmount()
})

const texts = async (ui: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text)
const start = ($: Engine) =>
  $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const shown = async ($: Engine, props: typeof HINT | typeof WORKING = HINT) => {
  const ui = await $.ui.mount(props)
  const t = await texts(ui)
  await ui.unmount()
  return t
}
const row = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [] })
const TALK = [row('user', '안녕'), row('assistant', '네')]
const send = ($: Engine, origin: PromptOrigin = { kind: 'composer' }, turnId?: string) =>
  $.prompt.submit({ text: '안녕', wait: false, origin, ...(turnId === undefined ? {} : { turnId }) })
const begin = ($: Engine, agentId?: string) =>
  $.turn.start({ text: '안녕', turnId: 't1', ...(agentId === undefined ? {} : { agentId }) })
const end = ($: Engine, reason: TurnCompleteReason = 'answer', agentId?: string) =>
  $.turn.complete({
    answer: '네',
    durationMs: 1,
    isAborted: reason === 'aborted',
    turnId: 't1',
    ...(reason === 'refusal' ? { reason, refusal: { category: null, explanation: null } } : { reason }),
    ...(agentId === undefined ? {} : { agentId }),
  })
const MIN = 60_000
const ASK = saved('결정', '방식 고르기')

for (const origin of [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'sdk' }, { kind: 'slack-ping' }] as const) {
  test(`사람이 보낸 메시지(${origin.kind})면 칩 파일을 지우고 바로 기다림 기본 칩으로 바꾼다`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, ASK)
    engine(on, files)
    await start($)

    expect(await $.prompt.submit({ text: '1번', wait: false, origin })).toEqual({ text: '1번' })
    expect(files[FILE]).toBe(undefined)
    const ui = await $.ui.mount(WORKING)
    expect(await texts(ui)).toEqual(BUSY)
    await ui.unmount()
  })
}

for (const origin of [
  { kind: 'plugin', name: 'cache-necromancer' },
  { kind: 'plugin', name: 'x', asUser: true },
  { kind: 'task-notification' },
  { kind: 'scheduled-trigger' },
  { kind: 'peer' },
  { kind: 'channel', server: 's' },
  { kind: 'unclassified' },
] as const) {
  test(`사람이 아닌 출처(${origin.kind}${'asUser' in origin ? ' asUser' : ''})면 칩을 그대로 둔다`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, ASK)
    engine(on, files)
    await start($)

    await $.prompt.submit({ text: 'ok', wait: false, origin })
    expect(files[FILE]).toBe(ASK)
    const ui = await $.ui.mount(HINT)
    expect((await texts(ui))[0]).toBe(' 결정 ')
    await ui.unmount()
  })
}

test('원래 사고: 대기 중 남은 기다림 칩도 사람이 답하면 지운다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, saved('기다림', '골드피시 리뷰 2명 진행 중'))
  engine(on, files)
  await start($)

  await $.prompt.submit({ text: '그러면 끝난건가?', wait: false, origin: { kind: 'composer' } })
  expect(files[FILE]).toBe(undefined)
})

test('엔진이 만든 숨은 메시지(isMeta)는 칩을 그대로 둔다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  engine(on, files)
  await start($)

  await $.prompt.submit({ text: 'x', wait: false, origin: { kind: 'composer' }, isMeta: true })
  expect(files[FILE]).toBe(ASK)
})

test('모르는 이름("toString" 등)은 칩 종류로 받지 않는다', async ($, on) => {
  engine(on, { [FILE]: JSON.stringify({ kind: 'toString', text: 'x', since: SINCE }) })
  await start($)
  const ui = await $.ui.mount(HINT)
  expect(await texts(ui)).toEqual(FIRST)
  await ui.unmount()
})

test('슬래시 명령(/compact 등)은 답이 아니라 칩을 그대로 둔다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  engine(on, files)
  await start($)

  await $.prompt.submit({ text: '/compact', wait: false, origin: { kind: 'composer' }, command: { name: 'compact', args: '' } })
  expect(files[FILE]).toBe(ASK)
})

test('작업 중 끼워 보낸 메시지: 기다림 칩은 두고, 결정 칩은 지운다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, saved('기다림', '작업 중'))
  engine(on, files)
  await start($)

  await $.prompt.submit({ text: '이것도', wait: false, origin: { kind: 'composer' }, turnId: 't1' })
  expect(files[FILE]).toBe(saved('기다림', '작업 중'))

  put(files, FILE, ASK)
  await $.prompt.submit({ text: '2번', wait: false, origin: { kind: 'composer' }, turnId: 't1' })
  expect(files[FILE]).toBe(undefined)
})

test('지우기는 프롬프트를 넘기기 전: 턴이 시작된 뒤 Claude 가 쓴 새 차례는 남는다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  engine(on, files, { onSubmit: () => put(files, FILE, saved('기다림', '1번 진행 중')) })
  await start($)

  await $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } })
  expect(files[FILE]).toBe(saved('기다림', '1번 진행 중'))
})

for (const [name, files, opts] of [
  ['칩 파일이 없을 때', {}, {}],
  ['지우기가 실패할 때', { [FILE]: ASK }, { removeFails: true }],
] as const) {
  test(`${name}도 프롬프트는 그대로 넘어간다`, async ($, on) => {
    engine(on, { ...files }, opts)
    await start($)

    expect(await $.prompt.submit({ text: '안녕', wait: false, origin: { kind: 'composer' } })).toEqual({ text: '안녕' })
  })
}

test('답한 뒤 Claude 가 새 차례를 쓰면 3초 안에 다시 뜬다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  const clock = engine(on, files)
  await start($)

  await $.prompt.submit({ text: '1번', wait: false, origin: { kind: 'composer' } })
  put(files, FILE, saved('기다림', '1번 진행 중'))
  await clock.advance(3_000)
  const ui = await $.ui.mount(HINT)
  expect((await texts(ui))[0]).toBe(' 기다림 ')
  await ui.unmount()
})

test('명령 기록만 있는 세션도 「첫 대화」', async ($, on) => {
  engine(on, {}, {
    rows: [
      row('user', '<command-name>/model</command-name>'),
      row('user', '<local-command-stdout>Set model</local-command-stdout>'),
      row('user', '<bash-input>ls</bash-input>'),
    ],
  })
  await start($)
  expect(await shown($)).toEqual(FIRST)
})

test('메시지를 보내면 turn.start 전에도 기다림, 칩 없이 끝나면 확인 + 끝난 시각', async ($, on) => {
  const opts: Opts = {}
  const clock = engine(on, {}, opts)
  await start($)

  await clock.advance(MIN)
  await send($)
  const busy = [' 기다림 ', ' 답변 쓰는 중 · 12-04 18:41부터', '? for shortcuts']
  expect(await shown($, WORKING)).toEqual(busy)
  await begin($)
  expect(await shown($, WORKING)).toEqual(busy)

  opts.rows = TALK
  await clock.advance(2 * MIN)
  expect(await end($)).toEqual({ text: '네' })
  expect(await shown($)).toEqual([' 확인 ', ' 답변 왔어요 · 12-04 18:43부터', '? for shortcuts'])
})

for (const [name, rows] of [
  ['이어 연 세션', TALK],
  [
    '압축 요약만 있는 세션',
    [row('user', 'This session is being continued from a previous conversation'), row('user', '<command-name>/compact</command-name>')],
  ],
] as const) {
  test(`${name}은 「첫 대화」가 아니라 확인`, async ($, on) => {
    engine(on, {}, { rows: [...rows] })
    await start($)
    expect(await shown($)).toEqual(DONE)
  })
}

test('your-turn clear 뒤 3초 확인: 일하는 중이면 기다림, 아니면 확인', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files, { rows: TALK })
  put(files, FILE, ASK)
  await start($)
  delete files[FILE]
  await clock.advance(3_000)
  expect(await shown($)).toEqual(DONE)

  await begin($)
  put(files, FILE, ASK)
  await clock.advance(3_000)
  expect((await shown($, WORKING))[0]).toBe(' 결정 ')
  delete files[FILE]
  await clock.advance(3_000)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('/clear: 옛 세션의 결정 칩이 남지 않고 3초를 기다리지 않고 바로 「첫 대화」', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  const clock = engine(on, files, { rows: TALK })
  await start($)
  expect((await shown($))[1]).toBe(' 방식 고르기 · 12-04 18:40부터')

  await clock.advance(MIN)
  expect(await $.session.load({ messages: [] })).toEqual({ skip: 'mock' })
  const first = [' 결정 ', ' 첫 대화를 시작해주세요! · 12-04 18:41부터', '? for shortcuts']
  expect(await shown($)).toEqual(first)
  await clock.advance(2 * MIN) // 그 뒤 3초 확인들이 시각을 새로 쓰지 않는다
  expect(await shown($)).toEqual(first)
  expect(files[FILE]).toBe(ASK)
})

test('/rewind: 대화가 남으면 시각 그대로, 처음까지 되돌리면 「첫 대화」 + 되돌린 시각', async ($, on) => {
  const opts: Opts = { rows: TALK, rowsAfterLoad: TALK }
  const clock = engine(on, {}, opts)
  await start($)
  await clock.advance(MIN)
  await $.session.load({ id: SID, messages: [] })
  expect(await shown($)).toEqual(DONE)

  opts.rowsAfterLoad = []
  let reads = 0
  opts.onMessages = () => void (reads += 1)
  await $.session.load({ id: SID, messages: [] })
  expect(await shown($)).toEqual([' 결정 ', ' 첫 대화를 시작해주세요! · 12-04 18:41부터', '? for shortcuts'])
  expect(reads).toBe(1)
})

for (const reason of ['aborted', 'error', 'refusal'] as const) {
  test(`${reason} 로 끝난 턴: 확인, 「답변 쓰는 중」이 남지 않는다`, async ($, on) => {
    const clock = engine(on, {}, { rows: TALK })
    await start($)
    await send($)
    await begin($)
    await clock.advance(MIN)
    // turn.complete 가 아직(또는 끝내) 안 와도 isWorking 이 꺼지면 바로 바뀐다
    expect(await shown($)).toEqual(DONE)

    await end($, reason)
    const done = [' 확인 ', ' 답변 왔어요 · 12-04 18:41부터', '? for shortcuts']
    expect(await shown($)).toEqual(done)
    // 턴이 끝난 뒤 명령이 돌아 isWorking 만 켜져도 되살아나지 않는다
    expect(await shown($, WORKING)).toEqual(done)
  })
}

test('첫 답 전에 Esc 해서 대화가 다시 비면 「첫 대화」 + 세션을 연 시각', async ($, on) => {
  const opts: Opts = {}
  const clock = engine(on, {}, opts)
  await start($)
  await send($)
  opts.rows = [row('user', '안녕')]
  await begin($)
  await clock.advance(MIN)
  opts.rows = []
  await end($, 'aborted')
  expect(await shown($)).toEqual(FIRST)
})

for (const origin of [
  { kind: 'plugin', name: 'cache-necromancer' },
  { kind: 'task-notification' },
  { kind: 'scheduled-trigger' },
  { kind: 'peer' },
] as const) {
  test(`자동 메시지(${origin.kind}) 턴이 돌고 끝나도 저장된 칩 3종은 그대로`, async ($, on) => {
    const files: Record<string, string> = {}
    const clock = engine(on, files, { rows: TALK })
    await start($)
    for (const kind of ['결정', '확인', '기다림']) {
      const body = saved(kind, '저장된 칩')
      put(files, FILE, body)
      await clock.advance(3_000)
      const chip = [` ${kind} `, ' 저장된 칩 · 12-04 18:40부터', '? for shortcuts']

      await send($, origin)
      await begin($)
      expect(await shown($, WORKING)).toEqual(chip)
      await end($)
      await clock.advance(3_000)
      expect(await shown($)).toEqual(chip)
      expect(files[FILE]).toBe(body)
    }
  })
}

test('keepalive(plugin) 턴은 도는 중에도 끝난 뒤에도 확인 + 원래 시각', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await clock.advance(MIN)

  await send($, { kind: 'plugin', name: 'cache-necromancer' })
  await begin($)
  expect(await shown($, WORKING)).toEqual(DONE)
  await clock.advance(MIN)
  await end($)
  expect(await shown($)).toEqual(DONE)

  // 조용한 턴은 그 턴에서 끝난다: 다음 턴은 보통 턴
  await begin($)
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:42부터')
})

test('keepalive 턴에 사람이 끼워 보내면 기다림, 끝나면 확인 + 새 시각', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await send($, { kind: 'plugin', name: 'cache-necromancer' })
  await begin($)
  await clock.advance(MIN)

  await send($, { kind: 'composer' }, 't1')
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
  await clock.advance(MIN)
  await end($)
  expect((await shown($))[1]).toBe(' 답변 왔어요 · 12-04 18:42부터')
})

test('사람의 턴에 keepalive 가 끼어들어도 보통 턴으로 끝난다', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  await begin($)
  await send($, { kind: 'plugin', name: 'cache-necromancer' }, 't1')
  expect(await shown($, WORKING)).toEqual(BUSY)
  await clock.advance(MIN)
  await end($)
  expect((await shown($))[1]).toBe(' 답변 왔어요 · 12-04 18:41부터')
})

for (const origin of [{ kind: 'task-notification' }, { kind: 'plugin', name: 'x', asUser: true }] as const) {
  test(`${origin.kind}${'asUser' in origin ? ' asUser' : ''} 턴: 도는 중 기다림, 끝나면 확인 + 새 시각`, async ($, on) => {
    const clock = engine(on, {}, { rows: TALK })
    await start($)
    await clock.advance(MIN)
    await send($, origin)
    await begin($)
    expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
    await clock.advance(MIN)
    await end($)
    expect(await shown($)).toEqual([' 확인 ', ' 답변 왔어요 · 12-04 18:42부터', '? for shortcuts'])
  })
}

test('끼워 보내 결정 칩이 지워지면 기본 기다림 + 턴 시작 시각', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files, { rows: TALK })
  await start($)
  await begin($)
  put(files, FILE, ASK)
  await clock.advance(MIN)

  await send($, { kind: 'composer' }, 't1')
  expect(files[FILE]).toBe(undefined)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('/compact 처럼 턴 없이 isWorking 만 켜지면 확인 그대로', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await $.prompt.submit({ text: '/compact', wait: false, origin: { kind: 'composer' }, command: { name: 'compact', args: '' } })
  expect(await shown($, WORKING)).toEqual(DONE)
})

test('서브에이전트 턴은 기본 칩을 바꾸지 않는다', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await clock.advance(MIN)
  await begin($, 'a1')
  expect(await shown($, WORKING)).toEqual(DONE)
  await end($, 'answer', 'a1')
  expect(await shown($)).toEqual(DONE)

  await begin($)
  await end($, 'answer', 'a1')
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
})

test('저장된 칩은 일하는 중에도 끝난 뒤에도 기본 칩보다 먼저', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files, { rows: TALK })
  await start($)
  await send($)
  await begin($)
  put(files, FILE, saved('기다림', '빌드 중'))
  await clock.advance(3_000)
  const chip = [' 기다림 ', ' 빌드 중 · 12-04 18:40부터', '? for shortcuts']
  expect(await shown($, WORKING)).toEqual(chip)
  await end($)
  expect(await shown($)).toEqual(chip)
})

test('끼워 보내기: Claude 가 방금 쓴 기다림(3초 확인 전)도 지우지 않는다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  engine(on, files, { rows: TALK })
  await start($)
  await begin($)
  const fresh = saved('기다림', '방금 씀')
  put(files, FILE, fresh)

  await send($, { kind: 'composer' }, 't1')
  expect(files[FILE]).toBe(fresh)
  expect((await shown($, WORKING))[1]).toBe(' 방금 씀 · 12-04 18:40부터')
})

test('끼워 보내기: Claude 가 방금 기다림을 결정으로 바꿨으면(3초 확인 전) 지운다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, saved('기다림', '작업 중'))
  engine(on, files, { rows: TALK })
  await start($)
  await begin($)
  put(files, FILE, ASK)

  await send($, { kind: 'composer' }, 't1')
  expect(files[FILE]).toBe(undefined)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

const KEEPALIVE = { kind: 'plugin', name: 'cache-necromancer' } as const
const DROPPED = { drop: '막음' }

for (const [name, body, before] of [
  ['저장된 칩', ASK, [' 결정 ', ' 방식 고르기 · 12-04 18:40부터', '? for shortcuts']],
  ['기본 칩', '', DONE],
] as const) {
  test(`세션이 바뀌는 동안에도 비지 않고 마지막 칩(${name})을 이어 그린다`, async ($, on) => {
    let during: string[] = []
    const opts: Opts = {
      rows: TALK,
      onLoad: async () => {
        during = await shown($)
      },
    }
    engine(on, body ? { [FILE]: body } : {}, opts)
    await start($)
    expect(await shown($)).toEqual([...before])

    await $.session.load({ messages: [] })
    expect(during).toEqual([...before])
    expect(await shown($)).toEqual(FIRST)
  })
}

for (const [name, body, after] of [
  ['저장된 칩이 있으면 그 칩', saved('확인', '그 세션의 칩'), [' 확인 ', ' 그 세션의 칩 · 12-04 18:40부터', '? for shortcuts']],
  ['없으면 확인 + 연 시각', '', [' 확인 ', ' 답변 왔어요 · 12-04 18:41부터', '? for shortcuts']],
] as const) {
  test(`실행 중 /resume: ${name}`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, ASK)
    if (body) put(files, NEW_FILE, body)
    const clock = engine(on, files, { rowsAfterLoad: TALK })
    await start($)
    expect((await shown($))[0]).toBe(' 결정 ')
    await clock.advance(MIN)

    await $.session.load({ id: NEW_SID })
    expect(await shown($)).toEqual([...after])
  })
}

test('turn.start 전에 끊긴 메시지: 쉬는 상태가 되면 /compact 때 「답변 쓰는 중」이 뜨지 않는다', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  expect(await shown($, WORKING)).toEqual(BUSY)
  await $.session.state({ status: 'idle' })
  expect(await shown($, WORKING)).toEqual(DONE)
})

test('막힌 메시지 뒤 5분 지나 다시 보내면 새 시각', async ($, on) => {
  const opts: Opts = { rows: TALK, drop: true }
  const clock = engine(on, {}, opts)
  await start($)
  expect(await send($)).toEqual(DROPPED)
  opts.drop = false
  await clock.advance(5 * MIN)
  await send($)
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:45부터')
})

test('turn.start 는 메시지를 보낸 시각 대신 턴 시작 시각을 새로 쓴다', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  await clock.advance(MIN)
  await begin($)
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
})

test('keepalive 턴에 알림이 끼어들면 기다림, 끝나면 확인 + 새 시각', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await send($, KEEPALIVE)
  await begin($)
  await clock.advance(MIN)
  await send($, { kind: 'task-notification' }, 't1')
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
  await clock.advance(MIN)
  await end($)
  expect((await shown($))[1]).toBe(' 답변 왔어요 · 12-04 18:42부터')
})

test('keepalive 턴에 /model 을 쳐도 조용한 턴 그대로', async ($, on) => {
  const clock = engine(on, {}, { rows: TALK })
  await start($)
  await send($, KEEPALIVE)
  await begin($)
  await clock.advance(MIN)
  await $.prompt.submit({
    text: '/model',
    wait: false,
    origin: { kind: 'composer' },
    command: { name: 'model', args: '' },
    turnId: 't1',
  })
  expect(await shown($, WORKING)).toEqual(DONE)
  await end($)
  expect(await shown($)).toEqual(DONE)
})

test('대화 없는 세션의 keepalive 턴은 끝나도 「첫 대화」 그대로', async ($, on) => {
  const opts: Opts = {}
  const clock = engine(on, {}, opts)
  await start($)
  await send($, KEEPALIVE)
  await begin($)
  opts.rows = [row('user', 'ping'), row('assistant', 'ok')]
  await clock.advance(MIN)
  await end($)
  expect(await shown($)).toEqual(FIRST)
})

for (const origin of [{ kind: 'composer' }, { kind: 'task-notification' }] as const) {
  test(`대화 읽기가 멈춰도 메시지(${origin.kind})는 2초 뒤 넘어가고, 늦게 풀려도 「답변 쓰는 중」을 남기지 않는다`, async ($, on) => {
    let release = () => {}
    const gate = new Promise<void>(res => (release = res))
    const clock = engine(on, {}, { rows: TALK, onMessages: () => gate })
    void start($)
    await clock.settle()

    let passed = false
    const p = send($, origin).then(() => (passed = true))
    await clock.advance(1_999)
    expect(passed).toBe(false)
    await clock.advance(1)
    expect(passed).toBe(true)
    await p

    release()
    await clock.settle()
    expect(await shown($, WORKING)).toEqual(DONE)
  })
}

test('세션 시작 때 대화 읽기가 실패해도 다음 3초 확인이 기본 칩을 채운다', async ($, on) => {
  const opts: Opts = {
    rows: TALK,
    onMessages: () => {
      throw new Error('messages')
    },
  }
  const clock = engine(on, {}, opts)
  await start($)
  expect(await shown($)).toEqual(['? for shortcuts'])
  delete opts.onMessages
  await clock.advance(3_000)
  expect(await shown($)).toEqual(DONE)
})

for (const turnId of [undefined, 't1']) {
  test(`기본 칩을 못 만들어도 적힌 칩은 지운다 (${turnId === undefined ? '새 턴' : '끼워 보내기'})`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, ASK)
    engine(on, files, {
      onMessages: () => {
        throw new Error('messages')
      },
    })
    await start($)
    expect(await send($, { kind: 'composer' }, turnId)).toEqual({ text: '안녕' })
    expect(files[FILE]).toBe(undefined)
  })
}

test('저장된 칩을 먼저 쓰고 기본 칩을 만든다', async ($, on) => {
  const opts: Opts = { stateWrites: [] }
  engine(on, { [FILE]: ASK }, opts)
  await $.session.state({ status: 'idle' }) // 시작 전에 와도 기본 칩을 먼저 만들지 않는다
  expect(opts.stateWrites).toEqual([])
  await start($)
  expect(opts.stateWrites).toEqual(['turn', 'base'])
})

test('기본 칩을 만드는 사이 턴이 시작돼도 그 값을 덮지 않는다', async ($, on) => {
  let release = () => {}
  const gate = new Promise<void>(res => (release = res))
  let reads = 0
  const clock = engine(on, {}, {
    rows: TALK,
    onMessages: () => (++reads === 1 ? gate : undefined), // 세션 시작의 읽기만 멈춘다
  })
  const starting = start($)
  await clock.settle()
  expect(reads).toBe(1)
  await send($, { kind: 'task-notification' })
  await begin($)
  expect(await shown($, WORKING)).toEqual(BUSY)

  release()
  await starting
  expect(await shown($, WORKING)).toEqual(BUSY)
})

const idle = ($: Engine) => $.session.state({ status: 'idle' })

test('앞 턴의 idle 처리가 도는 중에 새 턴이 시작돼도 새 턴의 기다림을 지우지 않는다', async ($, on) => {
  const opts: Opts = { rows: TALK }
  const clock = engine(on, {}, opts)
  await start($)
  await send($)
  await clock.advance(MIN)

  let release = () => {}
  const gate = new Promise<void>(res => (release = res))
  opts.onId = () => {
    delete opts.onId // idle 훅의 첫 읽기만 멈춘다
    return gate
  }
  const late = idle($)
  await clock.settle()
  expect(opts.onId).toBe(undefined)
  await begin($)
  release()
  await late
  expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
})

for (const name of ['보통 턴', '사람이 끼어든 keepalive 턴']) {
  test(`앞 턴의 idle 이 새 턴이 시작된 뒤에야 와도 기다림 그대로 (${name})`, async ($, on) => {
    const clock = engine(on, {}, { rows: TALK })
    await start($)
    await send($)
    await begin($)
    await end($)
    await clock.advance(MIN)

    if (name === '보통 턴') {
      await send($)
      await begin($)
    } else {
      await send($, KEEPALIVE)
      await begin($)
      await send($, { kind: 'composer' }, 't1')
    }
    await idle($)
    expect((await shown($, WORKING))[1]).toBe(' 답변 쓰는 중 · 12-04 18:41부터')
  })
}

test('턴이 한 번 끝난 뒤에도, turn.start 전에 끊긴 메시지는 idle 때 지운다', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  await begin($)
  await end($)
  await send($)
  await idle($)
  expect(await shown($, WORKING)).toEqual(DONE)
})

for (const state of [{ status: 'busy' }, { status: 'waiting', waitingFor: 'input needed' }] as const) {
  test(`${state.status} 상태는 기다림을 지우지 않는다`, async ($, on) => {
    engine(on, {}, { rows: TALK })
    await start($)
    await send($) // turn.start 전이라 도는 턴 표시가 막아 주지 않는다
    await $.session.state(state)
    expect(await shown($, WORKING)).toEqual(BUSY)
  })
}

test('/resume 은 적힌 칩을 먼저 쓰고 기본 칩을 만든다', async ($, on) => {
  const stateWrites: string[] = []
  engine(on, { [NEW_FILE]: ASK }, { rows: TALK, rowsAfterLoad: TALK, stateWrites })
  await start($)
  stateWrites.length = 0
  await $.session.load({ id: NEW_SID })
  expect(stateWrites.slice(0, 2)).toEqual(['turn', 'base'])
})

test('턴 중에 서브에이전트가 끝나고 늦은 idle 이 와도 기다림을 지우지 않는다', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  await begin($)
  await begin($, 'a1')
  await end($, 'answer', 'a1')
  await idle($)
  expect(await shown($, WORKING)).toEqual(BUSY)
})

test('쉬는 중에 서브에이전트가 돌아도, turn.start 전에 끊긴 메시지는 idle 때 지운다', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await begin($, 'a1')
  await send($)
  await idle($)
  expect(await shown($, WORKING)).toEqual(DONE)
})

// 메인 턴이 멈출 때 엔진이 주는 백그라운드 일 목록 (실제 Stop 입력 모양)
const stop = ($: Engine, n: number) =>
  $.classic.Stop({
    stop_hook_active: false,
    background_tasks: Array.from({ length: n }, (_, i) => ({
      id: `b${i}`,
      type: 'shell',
      status: 'running',
      description: 'sleep',
    })),
  })
const BG = (n: number) => [' 기다림 ', ` 백그라운드 작업 ${n}개 진행 중 · 12-04 18:40부터`, '? for shortcuts']

test('턴이 끝날 때 백그라운드 일이 남아 있으면 확인 대신 기다림, 다 끝나면 확인', async ($, on) => {
  const opts: Opts = { rows: TALK }
  engine(on, {}, opts)
  await start($)
  await send($)
  await begin($)
  await stop($, 2)
  await end($)
  expect(await shown($)).toEqual(BG(2))

  // 작업 알림이 새 턴을 띄우고, 그 턴의 Stop 이 줄어든 수를 준다
  await send($, { kind: 'task-notification' })
  await begin($)
  expect(await shown($, WORKING)).toEqual(BUSY)
  await stop($, 0)
  await end($)
  expect(await shown($)).toEqual(DONE)
})

test('Stop 에 목록이 없으면(옛 엔진) 예전처럼 확인', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await send($)
  await begin($)
  await $.classic.Stop({ stop_hook_active: false })
  await end($)
  expect(await shown($)).toEqual(DONE)
})

test('적힌 칩이 있으면 백그라운드 일이 있어도 적힌 칩이 먼저', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files, { rows: TALK })
  await start($)
  await stop($, 1)
  put(files, FILE, ASK)
  await clock.advance(3_000)
  expect(await shown($)).toEqual([' 결정 ', ' 방식 고르기 · 12-04 18:40부터', '? for shortcuts'])
})

test('/clear 뒤에는 백그라운드 수를 버린다', async ($, on) => {
  engine(on, {}, { rows: TALK })
  await start($)
  await stop($, 1)
  expect(await shown($)).toEqual(BG(1))
  await $.session.load({})
  expect(await shown($)).toEqual(FIRST)
})

for (const text of [
  '\nYou have 1 orchestration message. Run `orca orchestration check --run run_1`.',
  'You have new orchestration messages. They arrive next, one at a time; act on each.',
]) {
  test(`Orca 작업자 알림은 터미널 입력이어도 적힌 칩을 둔다 (${text.slice(0, 20).trim()})`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, saved('기다림', '리뷰 중 → 끝나면 보고'))
    engine(on, files, { rows: TALK })
    await start($)
    await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
    expect(files[FILE]).toBe(saved('기다림', '리뷰 중 → 끝나면 보고'))
  })
}

test('알림 문구를 인용한 사람 메시지는 칩을 지운다', async ($, on) => {
  const files: Record<string, string> = {}
  put(files, FILE, ASK)
  engine(on, files, { rows: TALK })
  await start($)
  await $.prompt.submit({ text: '"You have 1 orchestration message" 가 뭐야?', wait: false, origin: { kind: 'composer' } })
  expect(files[FILE]).toBe(undefined)
})
