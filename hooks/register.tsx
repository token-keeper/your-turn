import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Base, Kind, Turn } from '../types'

// bin/your-turn 이 쓰는 파일: ~/.claude/your-turn/<세션id>.json
const turnFile = async ($: EngineInterface, sessionId: string) =>
  `${(await $.env.get('HOME')) ?? ''}/.claude/your-turn/${sessionId}.json`
// 파일은 다른 프로세스(bin/your-turn)가 바꾸므로 수정 시각을 이만큼마다 본다($.fs 에 파일 감시 API 가 없다)
const POLL_MS = 3_000

// 칩 색: 배경 · 글자
const COLORS: Record<Kind, { bg: string; fg: string }> = {
  기다림: { bg: '#8fb7ff', fg: '#0b1830' },
  결정: { bg: '#f0b25a', fg: '#1a1205' },
  확인: { bg: '#6fd39a', fg: '#06190e' },
}

// 모양이 바뀌면 shape 를 올린다: 예전 값을 버리고 파일에서 다시 읽는다
const turn = atom({ plugin: 'your-turn', key: 'turn' } as const, null, { shape: 'turn-1' })
// 적힌 칩이 없을 때 그릴 기본 칩의 재료. 파일에 쓰지 않는다: 옛 값이 되살아나거나 Claude 가 쓴 칩과 겹치지 않게
const base = atom({ plugin: 'your-turn', key: 'base' } as const, null, { shape: 'base-2' })

// in 대신 hasOwn: 손으로 고친 파일의 "toString" 같은 값이 칩 종류로 통과하지 않게
const isKind = (v: unknown): v is Kind => typeof v === 'string' && Object.hasOwn(COLORS, v)

function parse(body: unknown): Turn | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const { kind, text, since } = body as Record<string, unknown>
  if (!isKind(kind) || typeof text !== 'string' || typeof since !== 'number' || !Number.isFinite(since)) return null

  // 제어문자(ESC · 줄바꿈 등)는 공백으로: 손으로 고친 파일도 한 줄로 그린다
  return { kind, text: text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '), since }
}

const pad = (n: number) => String(n).padStart(2, '0')
// 칩 3종 모두 시작 시각을 붙인다 (로컬 시각): 오래 남은 칩인지 한눈에 보이게
const sinceOf = (t: Turn) => {
  const d = new Date(t.since)

  return ` · ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}부터`
}

function defaultTurn(b: Base, isWorking: boolean): Turn {
  // 둘 다 봐야 한다: isWorking 은 /compact 같은 명령과 keepalive 턴에도 켜지고, busySince 는 Esc 뒤 끝난 신호가 올 때까지 남는다
  if (isWorking && b.busySince !== null) return { kind: '기다림', text: '답변 쓰는 중', since: b.busySince }
  // 맡겨 둔 일(백그라운드 셸 · 서브에이전트 · Monitor)이 남아 있으면 사람이 볼 차례가 아니다
  if (b.bg > 0) return { kind: '기다림', text: `백그라운드 작업 ${b.bg}개 진행 중`, since: b.idleSince }
  if (!b.talked) return { kind: '결정', text: '첫 대화를 시작해주세요!', since: b.idleSince }
  return { kind: '확인', text: '답변 왔어요', since: b.idleSince }
}

// 명령 기록(/model 등)은 대화로 치지 않는다. 압축 뒤에는 답 없이 요약(user)만 남으므로 user 행도 본다
const COMMAND_ROW = /^\s*<(command|local-command|bash)-/
const hasTalk = async ($: EngineInterface) =>
  (await $.session.messages()).some(m => m.role === 'assistant' || !COMMAND_ROW.test(m.text))

async function newBase($: EngineInterface): Promise<Base> {
  const session = await $.session.id()
  const idleSince = await $.clock.now()
  return { session, talked: await hasTalk($), busySince: null, idleSince, bg: 0 }
}

// 이 세션의 값이 없으면 새로 만든 값에, 있으면 그 값에 change 를 적용한다
async function updateBase($: EngineInterface, change: (b: Base, now: number) => Base = b => b): Promise<void> {
  const session = await $.session.id()
  const now = await $.clock.now()
  const fresh = (await read($, base))?.session === session ? null : await newBase($)
  await update($, base, b => {
    // 기다리는 사이 바뀐 값을 덮지 않게 쓰는 순간의 값을 다시 본다
    const current = b?.session === session ? b : fresh
    return current ? change(current, now) : b
  })
}

// 플러그인이 자기 이름으로 보낸 메시지(캐시 keepalive 등)로 도는 턴: 사람이 볼 새 답이 아니라 기본 칩을 바꾸지 않는다
let quietTurn = false
// 턴이 도는 중인지. 늦게 처리된 앞 턴의 idle 이나 /clear 뒷정리가 새 턴의 시작 시각을 지우지 않게 한다
let inTurn = false
// 마지막에 그린 칩. 세션을 바꾸는 동안 엔진이 $.state 를 비워 그릴 값이 없을 때 쓴다
let lastShown: Turn | null = null

// 파일이 바뀌었거나 세션 id 가 바뀌었을 때(/clear 등)만 다시 읽는다
let lastMtime = -1
let lastSessionId = ''

// 파일 읽기와 답장 지우기는 한 줄로 세워 차례로 한다: 둘이 겹쳐 옛 값이 지운 칩을 되살리는 틈을 없앤다
let queue: Promise<void> = Promise.resolve()
let busy = 0
// 한 작업이 끝나지 않아도 줄이 영영 막히지 않게, 작업마다 이만큼 지나면 포기하고 다음으로 넘어간다
const JOB_LIMIT_MS = 5_000
function serial($: EngineInterface, job: () => Promise<void>): Promise<void> {
  busy += 1
  // 제한 시간은 자기 차례가 와서 시작할 때부터 잰다 (앞 작업을 기다린 시간은 넣지 않는다)
  const run = queue
    .then(() => {
      const timeout = $.clock.sleep(JOB_LIMIT_MS).then(() => {
        throw new Error('your-turn: 파일 작업이 5초 안에 끝나지 않음')
      })
      const work = job()
      // 포기하면 다음 3초 확인이 파일을 다시 읽게 한다. 포기한 작업이 늦게 끝나 옛 값을 썼을 수 있으니 끝난 뒤에도 한 번 더
      return Promise.race([work, timeout]).catch(err => {
        lastMtime = -1
        void work.catch(() => undefined).then(() => {
          lastMtime = -1
        })
        throw err
      })
    })
    .finally(() => {
      busy -= 1
    })
  queue = run.catch(() => undefined)
  return run
}
// 파일 작업이 멈춰도 사람의 메시지는 이만큼만 기다리고 넘긴다
const SUBMIT_WAIT_MS = 2_000

async function load($: EngineInterface, force = false): Promise<void> {
  const sessionId = await $.session.id()
  const file = await turnFile($, sessionId)
  let mtime = 0
  try {
    mtime = (await $.fs.stat(file)).mtimeMs
  } catch {
    mtime = 0
  }
  const isSameFile = sessionId === lastSessionId && mtime === lastMtime
  // 기본 칩을 만들지 못했으면(대화 읽기 실패 등) 파일이 그대로여도 다시 시도한다
  if (!force && isSameFile && (await read($, base))?.session === sessionId) return
  lastSessionId = sessionId
  lastMtime = mtime

  let found: Turn | null = null
  if (mtime !== 0) {
    try {
      found = parse(JSON.parse(await $.fs.read(file)))
    } catch {
      // 깨진 JSON 은 값 없음. 다음에 파일이 바뀌면 다시 읽는다
      found = null
    }
  }
  // 같은 값인지 미리 비교하지 않고 늘 쓴다: 한 훅 안의 read 는 첫 read 때의 값에 멈춰 있어,
  // 줄을 기다리는 사이 앞 작업이 쓴 옛 칩을 못 보고 그대로 두게 된다
  await update($, turn, () => found)
  // 저장된 칩을 확인한 뒤에 만든다: 기본 칩이 먼저 비쳤다 바뀌지 않게. 실패해도 칩 지우기는 이어 간다
  if ((await read($, base))?.session !== sessionId) await updateBase($).catch(() => undefined)
}

// 사람이 직접 보낸 메시지만 차례가 넘어온 것으로 본다: 터미널 Enter · 폰/웹 원격 · 데스크톱 앱 · Slack 호출.
// 알림 · 다른 세션 · 예약 · 채널 · 플러그인(keepalive 등)이 보낸 것은 사람이 답한 게 아니라 칩을 둔다
const PERSON_ORIGINS = new Set(['composer', 'bridge', 'sdk', 'slack-ping'])
// Orca 작업자 알림은 터미널에 친 글로 들어와 엔진이 composer 로 찍는다. 문구로만 가려낸다
// ponytail: Orca 문구에 기대는 판별, 엔진이 출처를 따로 주면 그걸로 바꾼다
const ORCA_NOTICE = /^\s*You have (?:\d+|new) orchestration messages?\b/

// 사람이 답하면 칩 파일을 지운다. Claude 가 이 턴에서 새 차례를 쓰면 그 값이 다시 뜬다.
// 실행 중인 턴에 끼워 보낸 메시지(midTurn)는 Claude 가 아직 일하는 중이라 기다림 칩을 둔다. serial 안에서만 부른다
async function clearOnReply($: EngineInterface, midTurn: boolean, isLate: () => boolean): Promise<void> {
  if (midTurn) {
    await load($, true)
    if ((await read($, turn))?.kind === '기다림') return
  }
  const file = await turnFile($, await $.session.id())
  // 위에서 기다리는 사이 메시지가 먼저 넘어갔으면, 지금 파일은 Claude 가 새로 쓴 칩일 수 있다
  if (isLate()) return
  // 파일 확인 없이 바로 지운다: 확인과 지우기 사이에 새로 쓴 값을 지우는 틈을 없앤다. 없으면 실패를 무시한다
  await $.fs.remove(file).catch(() => undefined)
  await load($, true)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // 디스패치보다 오래 가는 일은 session.start 에서 건다 (리로드 때도 다시 온다)
    await serial($, () => load($, true)).catch(() => undefined)
    // 앞 작업이 아직 돌면 이번 확인은 건너뛴다 (다음 3초에 다시 본다)
    $.clock.every(POLL_MS, () => {
      if (busy === 0) void serial($, () => load($)).catch(() => undefined)
    })

    return next(e)
  })

  // 지우기는 프롬프트를 넘기기 전에 한다: 턴이 시작된 뒤 Claude 가 쓴 새 차례를 지우지 않게.
  // 지우기가 실패해도 프롬프트는 반드시 넘긴다
  on('prompt.submit', async ($, e, next) => {
    // 도는 턴에 끼어든 것은 진짜 메시지일 때만 조용한 턴을 보통 턴으로 바꾼다 (/model 같은 명령과 keepalive 는 그대로)
    const isQuiet = e.origin.kind === 'plugin' && !e.origin.asUser
    if (e.turnId === undefined || (!isQuiet && !e.command)) quietTurn = isQuiet
    const isWork = !quietTurn && !e.command
    // 슬래시 명령(/compact 등)과 엔진이 만든 숨은 메시지(isMeta)는 질문에 답한 게 아니라 칩을 둔다
    const isReply = PERSON_ORIGINS.has(e.origin.kind) && !e.command && !e.isMeta && !ORCA_NOTICE.test(e.text)
    const midTurn = e.turnId !== undefined
    // 2초가 먼저 지나면 늦은 준비는 하지 않는다: 그 사이 Claude 가 쓴 새 칩을 지우지 않게.
    // 못 지운 옛 칩은 Claude 가 작업을 시작하며 쓰는 차례가 곧 덮어쓴다
    let late = false
    const prepare = async () => {
      if (isWork) {
        // 칩을 지운 순간부터 turn.start 까지 옛 기본 칩이 비치지 않게 여기서 미리 바꾼다
        await updateBase($, (b, now) =>
          late ? b : { ...b, busySince: midTurn ? (b.busySince ?? now) : now },
        ).catch(() => undefined)
      }
      if (isReply) {
        await serial($, () => (late ? Promise.resolve() : clearOnReply($, midTurn, () => late))).catch(() => undefined)
      }
    }
    await Promise.race([
      prepare(),
      $.clock.sleep(SUBMIT_WAIT_MS).then(() => {
        late = true
      }),
    ])

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      inTurn = true
      if (!quietTurn) await updateBase($, (b, now) => ({ ...b, busySince: now }))
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // 메인 턴이 멈출 때 엔진이 아직 도는 백그라운드 일(셸 · 서브에이전트 · Monitor) 목록을 준다.
  // 일이 끝나면 알림이 새 턴을 띄우고, 그 턴의 Stop 이 줄어든 수를 다시 알려 준다
  on('classic.Stop', async ($, e, next) => {
    const bg = e.background_tasks?.length ?? 0
    await updateBase($, b => (b.bg === bg ? b : { ...b, bg })).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      const wasQuiet = quietTurn
      quietTurn = false
      inTurn = false
      if (!wasQuiet) {
        // 이미 대화가 있으면 턴마다 기록 전체를 다시 읽지 않는다
        const talked = (await read($, base))?.talked || (await hasTalk($))
        // 첫 답 전에 Esc 하면 대화가 다시 비므로, 새 세션 그대로 연 시각을 둔다
        await updateBase($, (b, now) => ({ ...b, talked, busySince: null, idleSince: talked ? now : b.idleSince }))
      }
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // turn.start 전에 Esc 하거나 다른 mod 가 막은 메시지는 turn.complete 가 오지 않는다. 쉬는 상태가 되면 남은 값을 지운다
  on('session.state', async ($, e, next) => {
    if (e.status === 'idle' && typeof (await read($, base))?.busySince === 'number') {
      // 쓰는 순간에 본다: 이 훅은 새 턴이 시작된 뒤에 처리될 수 있다
      await updateBase($, b => (inTurn ? b : { ...b, busySince: null }))
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // /clear · /rewind 는 session.start 가 오지 않는다. 3초 확인을 기다리지 않고 바로 바꾼다
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    const refresh = async () => {
      // 파일을 먼저 읽는다: 적힌 칩이 있는 세션으로 옮길 때 기본 칩이 먼저 비치지 않게
      await serial($, () => load($, true))
      const fresh = await newBase($)
      // 대화가 남은 /rewind 와, 기다리는 사이 시작된 턴은 시각을 그대로 둔다
      await update($, base, b =>
        b?.session === fresh.session && (inTurn || b.talked === fresh.talked) ? b : fresh,
      )
    }
    // 여기서 실패하거나 파일 작업이 멈춰도 바뀐 세션(r)은 그대로 돌려준다
    await Promise.race([refresh(), $.clock.sleep(SUBMIT_WAIT_MS)]).catch(() => undefined)

    return r
  }).catch(($, e, next) => next(e))

  // 입력창 아래 안내 줄 자리. 자기 줄을 next(e) 앞에 그려 다른 mod 줄보다 항상 위에 둔다
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const saved = await read($, turn)
    const b = await read($, base)
    // b 는 플러그인이 켜질 때와 세션을 바꾸는 동안(엔진이 $.state 를 비운다) 없다.
    // 바꾸는 동안은 마지막 칩을 이어 그리므로, 빈 줄은 아직 아무것도 못 그린 첫 순간뿐이다
    const t = saved ?? (b ? defaultTurn(b, e.props.isWorking) : lastShown)
    lastShown = t
    if (!t) return next(e)

    const below = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    const { bg, fg } = COLORS[t.kind]

    return (
      <Box flexDirection="column">
        <Box>
          <Box backgroundColor={bg}>
            <Text color={fg} bold>
              {` ${t.kind} `}
            </Text>
          </Box>
          <Text color={bg} wrap="truncate-end">
            {` ${t.text}${sinceOf(t)}`}
          </Text>
        </Box>
        {below}
      </Box>
    )
  })
}
