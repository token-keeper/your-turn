import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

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
function engine(on: On, files: Record<string, string>) {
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
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>? for shortcuts</Text>
  })
  return mock.clock(on, { now: SINCE })
}

const saved = (kind: string, text: string) => JSON.stringify({ kind, text, since: SINCE })

test('칩 3종: 글자 · 색, 결정만 시각이 붙는다', async ($, on) => {
  const cases = [
    { kind: '기다림', bg: '#8fb7ff', fg: '#0b1830', tail: '' },
    { kind: '결정', bg: '#f0b25a', fg: '#1a1205', tail: ' · 12-04 18:40부터' },
    { kind: '확인', bg: '#6fd39a', fg: '#06190e', tail: '' },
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
  expect((await ui.find({ type: 'Text', text: /결과 보기/ }))?.text).toBe(' 결과 보기')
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
