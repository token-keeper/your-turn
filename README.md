# your-turn

Claude Code 입력창 아래에 **지금 누구 차례인지**를 칩 하나와 설명 한 줄로 보여 주는 mod.
긴 작업을 맡기고 자리를 비웠다 돌아와도 채팅을 다 읽지 않고 "기다리면 되나, 내가 뭘 해야 하나"를 바로 알 수 있다.

## 화면

```
  ⏵⏵ bypass permissions on (shift+tab to cycle)
   결정  데이터 방식 1/2/3 중 고르기 · 12-04 18:40부터
  (다른 mod 줄: 바인딩 등)

     캐시 띠 (cache-necromancer)
```

- 칩 3종: `기다림`(파랑, Claude 가 일하는 중) · `결정`(주황, 내가 골라야 함) · `확인`(초록, 내가 결과를 봐야 함)
- 칩 3종 모두 시작 시각이 붙는다 — 오래 남은 칩인지 바로 보인다
- 값이 없으면 아무것도 그리지 않는다
- 사람이 직접 메시지를 보내면(터미널 Enter, 폰 · 웹 원격, 데스크톱 앱, Slack 호출) 칩을 지운다. 알림 · 다른 세션 · 예약 · 플러그인(keepalive 등)이 보낸 메시지는 칩을 둔다. Claude 가 그 턴에서 새 차례를 쓰면 다시 뜬다

## 설치

```
/plugin marketplace add token-keeper/plugins
/plugin install your-turn@token-keeper
```

## 명령

플러그인의 `bin/` 이 PATH 에 붙어 Claude Code 의 Bash 도구에서 바로 부를 수 있다.

```
your-turn <기다림|결정|확인> "설명"   # 차례 저장
your-turn clear                       # 지우기
```

인자 없이 `your-turn` 은 지금 값을 보여 준다. 세션 id 는 `CLAUDE_CODE_SESSION_ID` 에서 읽고, 맨 앞에 `--session <id>` 를 주면 바꿀 수 있다.

## 언제 바꿀지 — CLAUDE.md 예시

언제 갱신할지는 쓰는 쪽 지침이 정한다. 예:

```
사용자 차례가 바뀌면 `your-turn 결정 "…"`, 내가 작업을 시작하면 `your-turn 기다림 "…"`, 끝나면 `your-turn clear`.
```

## 저장 위치

`~/.claude/your-turn/<세션id>.json` — `{"kind": "결정", "text": "…", "since": <epoch ms>}`.
mod 는 3초마다 파일 수정 시각을 보고 바뀌었을 때만 다시 읽는다.
사람이 메시지를 보내면 mod 가 이 파일을 지운다. 예외: 슬래시 명령(`/compact` 등), 엔진이 만든 숨은 메시지(`isMeta`), 그리고 Claude 가 일하는 중에 끼워 보낸 메시지일 때 `기다림` 칩.
한계:
- orca · tmux 로 터미널에 보낸 글도 Enter 로 들어와 엔진이 사람 입력(`composer`)과 구분하지 못한다. 그런 글도 칩을 지운다.
- `sdk` 출처는 데스크톱 앱 입력 말고도 `claude -p` · Agent SDK 의 턴을 포함한다(그 세션의 칩 파일만 지운다).
- 지우기는 메시지를 넘기기 전에 하므로, 그 뒤 다른 mod 가 메시지를 막아도 칩은 이미 지워진다.
- 파일 작업이 멈추면 메시지는 2초만 기다리고 넘어가며, 그때는 칩을 지우지 않는다(옛 칩은 Claude 가 새 차례를 쓰며 덮어쓴다). 한 작업이 5초 넘게 끝나지 않으면 포기하고 다음 작업으로 넘어간다.

## 다른 mod 와 순서

your-turn 은 자기 줄을 아래 mod 들이 그린 것 **앞에** 그려서, 다른 mod 가 자기 줄을 `next(e)` 앞에 그리지 않는 한 어느 mod 가 먼저 불리든 맨 위(권한 안내 줄 바로 아래)에 온다.
다른 mod 도 앞에 그리면 순서가 바뀔 수 있다 (예: cache-necromancer `strip_position = top` 이면 캐시 띠가 칩 위에 올 수 있다).
cache-necromancer 캐시 띠와 함께 쓰면 위 화면처럼 your-turn → 다른 mod 줄 → 캐시 띠 순서가 된다.

## 라이선스

MIT
