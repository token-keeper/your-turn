import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Kind, Turn } from '../types'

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
      // 포기한 작업이 늦게 끝나 옛 값을 썼을 수 있으니, 끝나면 다음 3초 확인이 파일을 다시 읽게 한다
      return Promise.race([work, timeout]).catch(err => {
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
  if (!force && sessionId === lastSessionId && mtime === lastMtime) return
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
  const before = await read($, turn)
  if (JSON.stringify(before) !== JSON.stringify(found)) {
    await update($, turn, () => found)
  }
}

// 사람이 직접 보낸 메시지만 차례가 넘어온 것으로 본다: 터미널 Enter · 폰/웹 원격 · 데스크톱 앱 · Slack 호출.
// 알림 · 다른 세션 · 예약 · 채널 · 플러그인(keepalive 등)이 보낸 것은 사람이 답한 게 아니라 칩을 둔다
const PERSON_ORIGINS = new Set(['composer', 'bridge', 'sdk', 'slack-ping'])

// 사람이 답하면 칩 파일을 지운다. Claude 가 이 턴에서 새 차례를 쓰면 그 값이 다시 뜬다.
// 실행 중인 턴에 끼워 보낸 메시지(midTurn)는 Claude 가 아직 일하는 중이라 기다림 칩을 둔다. serial 안에서만 부른다
async function clearOnReply($: EngineInterface, midTurn: boolean): Promise<void> {
  if (midTurn) {
    await load($, true)
    if ((await read($, turn))?.kind === '기다림') return
  }
  const file = await turnFile($, await $.session.id())
  // 확인 없이 바로 지운다: 확인과 지우기 사이에 새로 쓴 값을 지우는 틈을 없앤다. 없으면 실패를 무시한다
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
    // 슬래시 명령(/compact 등)과 엔진이 만든 숨은 메시지(isMeta)는 질문에 답한 게 아니라 칩을 둔다
    if (PERSON_ORIGINS.has(e.origin.kind) && !e.command && !e.isMeta) {
      const midTurn = e.turnId !== undefined
      // 2초가 먼저 지나면 늦은 지우기는 하지 않는다: 그 사이 Claude 가 쓴 새 칩을 지우지 않게.
      // 못 지운 옛 칩은 Claude 가 작업을 시작하며 쓰는 차례가 곧 덮어쓴다
      let late = false
      await Promise.race([
        serial($, () => (late ? Promise.resolve() : clearOnReply($, midTurn))).catch(() => undefined),
        $.clock.sleep(SUBMIT_WAIT_MS).then(() => {
          late = true
        }),
      ])
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // 입력창 아래 안내 줄 자리. 자기 줄을 next(e) 앞에 그려 다른 mod 줄보다 항상 위에 둔다
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const t = await read($, turn)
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
