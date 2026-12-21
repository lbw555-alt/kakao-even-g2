# 중계 서버 (`server/`)

Node.js 20+ 내장 `http` 모듈만 쓰는 의존성 0 서버입니다. 암호화된 대화 목록 1건만 메모리에 보관하고 안경 앱·태블릿 브리지의 롱폴링을 중계합니다.

## 실행 / 테스트

```bash
npm test                                  # node --test test/ (단위 + e2e, 외부 의존성 없음)
ACCESS_KEY=your-access-key-12chars PORT=8787 npm start
```

- `ACCESS_KEY`가 없거나 12자 미만이면 서버가 시작을 거부합니다.
- `/health`는 인증 없이 열려 있고, 나머지 `/kakao/*`는 `x-access-key` 또는 `Authorization: Bearer` 헤더가 필요합니다. (`GET /kakao/widget`만 위젯 런타임용으로 `?accessKey=` 쿼리 허용)
- 규격 전문은 [`../SHARED_SPEC.md`](../SHARED_SPEC.md)를 참고하세요.

## Render 무료 플랜 배포

- 저장소 루트가 `kakao-even-g2` 폴더이면 루트의 [`../render.yaml`](../render.yaml)을 Render Blueprint로 사용합니다.
- `server/` 폴더만 별도 저장소로 푸시했다면 [`render.yaml`](./render.yaml)을 사용합니다.
- Render 대시보드에서 `ACCESS_KEY`를 직접 입력해야 합니다 (`sync: false`).
- `Dockerfile`은 `node:22-alpine`, `USER node`, `EXPOSE 10000`으로 동작합니다. `PORT`는 Render가 주입합니다.
- 무료 플랜은 유휴 시 슬립하며 재시작하면 메모리 상태와 시퀀스가 초기화됩니다. 응답의 `epoch` 값이 프로세스마다 바뀌므로 클라이언트가 커서를 0으로 리셋합니다.

## 파일

- `src/relay.js` — 라우팅, 인증, 롱폴링 대기열, 위젯 요약 정제 (`createRelay`)
- `src/index.js` — 프로세스 진입점 (`PORT`, `ACCESS_KEY`, SIGTERM 처리)
- `test/server.test.js` — API 단위/통합 테스트 18개
- `test/e2e.test.js` — 실제 암호 봉투(`node:crypto`) 기반 전체 흐름 5개
