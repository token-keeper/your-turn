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
- `결정`에만 기다리기 시작한 시각이 붙는다
- 값이 없으면 아무것도 그리지 않는다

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

## 다른 mod 와 순서

your-turn 은 자기 줄을 아래 mod 들이 그린 것 **앞에** 그려서, 다른 mod 가 자기 줄을 `next(e)` 앞에 그리지 않는 한 어느 mod 가 먼저 불리든 맨 위(권한 안내 줄 바로 아래)에 온다.
다른 mod 도 앞에 그리면 순서가 바뀔 수 있다 (예: cache-necromancer `strip_position = top` 이면 캐시 띠가 칩 위에 올 수 있다).
cache-necromancer 캐시 띠와 함께 쓰면 위 화면처럼 your-turn → 다른 mod 줄 → 캐시 띠 순서가 된다.

## 라이선스

MIT
