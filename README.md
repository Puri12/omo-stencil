# omo-stencil

[omo](https://omo.dev)에서 omp pass(Stencil) 계정으로 로그인해 모델을 쓰고, 긴 도구 출력을 Spotlight로 줄이는 플러그인입니다. omo를 다시 빌드할 필요가 없습니다.

## 설치

```sh
omo install git:git@github.com:Puri12/omo-stencil
```

새 omo 세션부터 적용됩니다. 제거할 때는 `install`을 `remove`로 바꾸세요.

## omp pass 로그인

1. `/login`에서 **Stencil (omp pass)**를 고르고 브라우저에서 로그인합니다. 브라우저가 이 PC에 연결되지 않으면 마지막 주소를 붙여 넣습니다.
2. `/model`에서 `stencil/...` 모델을 고릅니다.

로그인 대신 `STENCIL_API_KEY` 환경 변수를 써도 됩니다. 로그인 정보는 omo의 기존 인증 저장소에 보관됩니다.

## Spotlight

긴 도구 출력에서 지금 작업에 필요한 줄만 에이전트에게 보여 줍니다. 원본은 파일로 남고, 숨긴 줄 범위와 파일 경로가 결과에 표시되어 에이전트가 다시 읽을 수 있습니다.

> **기본값은 꺼짐입니다.** 켜면 도구 출력, 그 출력을 만든 명령이나 코드, 현재 요청과 직전 대화 일부가 순위 서비스(기본값 Stencil Cloud)로 전송됩니다.

`~/.omo/agent/stencil.json`을 만들어 켭니다. 다음 요청부터 적용됩니다.

```json
{ "spotlight": { "enabled": true } }
```

| 항목 | 기본값 | 설명 |
| --- | --- | --- |
| `enabled` | `false` | Spotlight를 켭니다. |
| `url` | Stencil Cloud | 다른 순위 서버 주소. Stencil 로그인 정보는 보내지 않습니다. |
| `model` | `"whiskers-latest"` | 순위 모델 |
| `thinking` | `"med"` | `low`, `med`, `high`, `max`. 높을수록 비용이 늘어납니다. |
| `timeoutMs` | `5000` | 순위를 기다리는 시간(100~60000) |
| `tools` | `["*"]` | 출력을 줄일 도구 이름. `"*"`는 전체입니다. |

- 모르는 항목이나 잘못된 값이 있으면 경고를 띄우고 Spotlight를 끕니다.
- 저장소 안의 파일로는 이 설정을 바꿀 수 없습니다.
- 서버가 응답하지 않거나 계정이 거절되면 관련도 대신 줄 위치를 기준으로 줄입니다.
- eval 셀 안에서 호출한 도구는 결과를 그대로 받고, 셀의 최종 출력만 줄입니다.
- 오류, 이미지, `AGENTS.md`, 스킬 파일은 줄이지 않습니다.
- 도구 출력을 줄이는 다른 확장(`omp-spotlight-mlx`의 `omo.ts` 등)과 함께 켜면 두 번 줄어드니 하나만 쓰세요.

## 개발

```sh
bun install
bun run typecheck
bun run test
bun run test:live   # 설치된 omo를 임시 홈에서 가짜 Stencil 서버로 실행
```

`STENCIL_CLOUD_URL`과 `STENCIL_AUTH_URL`로 서버 주소를 바꿀 수 있습니다.

## 라이선스

MIT. `src/spotlight`는 [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)(MIT)의 `ec57302d13`에서 가져와 고친 코드이며, 원본 저작권 고지는 `src/spotlight/LICENSE`에 있습니다.
