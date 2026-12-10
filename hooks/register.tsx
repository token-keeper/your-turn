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

const isKind = (v: unknown): v is Kind => typeof v === 'string' && v in COLORS

function parse(body: unknown): Turn | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const { kind, text, since } = body as Record<string, unknown>
  if (!isKind(kind) || typeof text !== 'string' || typeof since !== 'number' || !Number.isFinite(since)) return null

  // 제어문자(ESC · 줄바꿈 등)는 공백으로: 손으로 고친 파일도 한 줄로 그린다
  return { kind, text: text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '), since }
}

const pad = (n: number) => String(n).padStart(2, '0')
// 결정만 대기 시작 시각을 붙인다 (로컬 시각)
const sinceOf = (t: Turn) => {
  if (t.kind !== '결정') return ''
  const d = new Date(t.since)

  return ` · ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}부터`
}

// 파일이 바뀌었거나 세션 id 가 바뀌었을 때(/clear 등)만 다시 읽는다
let lastMtime = -1
let lastSessionId = ''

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

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // 디스패치보다 오래 가는 일은 session.start 에서 건다 (리로드 때도 다시 온다)
    await load($, true).catch(() => undefined)
    $.clock.every(POLL_MS, () => void load($).catch(() => undefined))

    return next(e)
  })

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
