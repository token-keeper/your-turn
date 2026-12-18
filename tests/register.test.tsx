import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const SID = 'SID_aaa'
const FILE = `/home/t/.claude/your-turn/${SID}.json`
const SINCE = new Date(2026, 11, 4, 18, 40).getTime()
const HINT = {
  plugin: 'your-turn',
  component: 'PromptHint',
  surface: 'terminal',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const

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
type Opts = { onSubmit?: () => void; removeFails?: boolean }
function engine(on: On, files: Record<string, string>, opts: Opts = {}) {
  on('session.id', () => ({ value: SID }))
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

test('값이 없으면 next(e) 결과 그대로 (빈 줄 없음)', async ($, on) => {
  engine(on, {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(HINT)

  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(texts).toEqual(['? for shortcuts'])
  await ui.unmount()
})

for (const [name, body] of [
  ['깨진 JSON', '{"kind": "결정", "te'],
  ['모르는 종류', JSON.stringify({ kind: 'decide', text: 'x', since: SINCE })],
]) {
  test(`${name} → 숨김`, async ($, on) => {
    engine(on, { [FILE]: body ?? '' })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount(HINT)

    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(texts).toEqual(['? for shortcuts'])
    await ui.unmount()
  })
}

test('session.start 뒤 파일이 바뀌면 3초 안에 갱신된다', async ($, on) => {
  const files: Record<string, string> = {}
  const clock = engine(on, files)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  let ui = await $.ui.mount(HINT)
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['? for shortcuts'])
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
const ASK = saved('결정', '방식 고르기')

for (const origin of [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'sdk' }, { kind: 'slack-ping' }] as const) {
  test(`사람이 보낸 메시지(${origin.kind})면 칩 파일을 지우고 바로 숨긴다`, async ($, on) => {
    const files: Record<string, string> = {}
    put(files, FILE, ASK)
    engine(on, files)
    await start($)

    expect(await $.prompt.submit({ text: '1번', wait: false, origin })).toEqual({ text: '1번' })
    expect(files[FILE]).toBe(undefined)
    const ui = await $.ui.mount(HINT)
    expect(await texts(ui)).toEqual(['? for shortcuts'])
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
  expect(await texts(ui)).toEqual(['? for shortcuts'])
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
