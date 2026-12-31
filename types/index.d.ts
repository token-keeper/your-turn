// 차례 종류: 기다림 = Claude 가 일하는 중, 결정 = 사용자가 골라야 함, 확인 = 사용자가 결과를 봐야 함
export type Kind = '기다림' | '결정' | '확인'

// bin/your-turn 이 세션별 파일에 쓴 값. since 는 쓴 시각(epoch ms)
export type Turn = {
  kind: Kind
  text: string
  since: number
}

// 적힌 칩이 없을 때 그릴 기본 칩의 재료. 화면에서만 쓰고 파일에 쓰지 않는다
export type Base = {
  // 이 값을 만든 세션 id. 지금 세션과 다르면 버리고 새로 만든다
  session: string
  // 대화가 있는지 (명령 기록만 있으면 false)
  talked: boolean
  // 도는 턴이 시작된 시각(epoch ms), 안 돌면 null
  busySince: number | null
  // 마지막 턴이 끝난 시각, 없으면 세션을 열거나 대화를 비운 시각(epoch ms)
  idleSince: number
  // 마지막 Stop 때 아직 돌던 백그라운드 일 수(셸 · 서브에이전트 · Monitor)
  bg: number
}

declare module 'claude-code' {
  interface PluginState {
    'your-turn': { turn: Shaped<Turn | null>; base: Shaped<Base | null> }
  }
}
