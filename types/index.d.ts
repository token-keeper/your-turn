// 차례 종류: 기다림 = Claude 가 일하는 중, 결정 = 사용자가 골라야 함, 확인 = 사용자가 결과를 봐야 함
export type Kind = '기다림' | '결정' | '확인'

// bin/your-turn 이 세션별 파일에 쓴 값. since 는 쓴 시각(epoch ms)
export type Turn = {
  kind: Kind
  text: string
  since: number
}

declare module 'claude-code' {
  interface PluginState {
    'your-turn': { turn: Shaped<Turn | null> }
  }
}
