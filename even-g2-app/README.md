# 이븐 G2 안경 앱 + 위젯 (`even-g2-app/`)

Even Realities G2용 Even Hub 플러그인(TypeScript + Vite)과 Even Widget을 함께 담은 `.ehpk` 프로젝트입니다. 공식 SDK `@evenrealities/even_hub_sdk@0.0.16`을 사용합니다.

## 명령

```bash
npm install
npm test           # Vitest 22개 (crypto 공유 벡터, emoji, format, protocol)
npm run build      # tsc --noEmit && vite build → dist/ (widget 포함)
npx evenhub pack app.json dist -o kakao-even-g2.ehpk
npm run simulate   # 선택: Even Hub 시뮬레이터 (위젯·실기기 알림은 미리보기 불가)
```

## 구성

- `app.json` — package_id `com.leebyeongug.kakaoeveng2`, 이름 `G2 카카오톡 알림`, `min_app_version 2.5.0`(위젯 + 롱프레스), `min_sdk_version 0.0.16`, 권한 `network`(Render 도메인 화이트리스트) + `g2-microphone`
- `src/settings.ts` — 휴대폰 Even 앱 WebView에 보이는 설정 화면(서버 주소, 서버 비밀번호, 내용 암호, 연결 상태·`태블릿이 꺼져 있음` 안내, 준비 순서 안내)
- `src/glasses/controller.ts` — G2 화면과 입력 처리
  - 대화방 목록: `▶` 커서 리스트(576×288 `TextContainer` 2개 — 투명 캡처 레이어 `evt` `isEventCapture: 1` + 보이는 `main` `isEventCapture: 0`를 `textContainerUpgrade`로 갱신). 위/아래 스와이프(`SCROLL_TOP_EVENT`/`SCROLL_BOTTOM_EVENT`)로 커서 이동, 한 번 탭(`CLICK_EVENT`)으로 커서의 방 열기, 두 번 탭 → 종료 확인. 헤더 + 구분선 + 7줄 창, 단톡방 인원수·안 읽은 수·시각 표시, 이모지 텍스트 치환, 줄 폭 560px로 미리 자름
  - 대화 보기: `TextContainer` 한 페이지(id 1 `main`, `isEventCapture: 1`)에 최신 메시지부터 `[HH:mm] 보낸사람: 내용` 한 줄씩 쭉 표시(페이지 나눔 없음, 최신 메시지부터 최대 1,870자, 이후 펌웨어 스크롤), 탭 → 답장 메뉴, 두 번 탭 → 목록
  - 답장 메뉴: 목록과 같은 `▶` 커서 리스트(헤더 `답장 보내기 · 방이름` + 구분선 + 7줄). 빠른 답장 5개 + `음성 답장`(대체 경로) + `목록으로` — 스와이프로 커서 이동, 탭으로 선택
  - 음성 답장: 링 길게 누르기(`LONG_PRESS_EVENT`/`LONG_PRESS_RELEASE_EVENT`, `eventSource=TOUCH_EVENT_FROM_RING`) → `audioControl(true, AudioInputSource.Glasses)`로 PCM 수집 → 봉투 암호화 → `POST /kakao/cmd {type:"stt"}` → `stt_result` 수신 → 확인 화면 → 탭으로 전송
  - 25초 롱폴링 루프, 서버 `epoch` 변경 시 커서/상태 버전 리셋, 설정 저장 시 즉시 재연결
- `src/lib/crypto.ts` — WebCrypto PBKDF2-SHA256(150,000) + AES-256-GCM, `v1.<salt>.<iv>.<ct>` (Android `Crypto.kt`와 공유 벡터)
- `src/lib/format.ts` — 방 이름 정규화(인원수 접미사 제거), 목록 라벨, 대화 한 페이지 포맷(최신 메시지 위·문자 상한), 시간 표시
- `src/lib/emoji.ts` — 글꼴에 없는 이모지 → `(웃음)`, `(하트)`, `(좋아요)` … / 미등록 그림문자는 `(이모지)`
- `src/lib/api.ts`, `protocol.ts`, `storage.ts` — 서버 클라이언트, 타입/검증, SDK 로컬 스토리지 래퍼
- `public/widget/` — `manifest.json`(60초, `$.summary`), `layout.json`(Card 352×288 / Expanded 576×288), `fixture.json`

## 로컬 스토리지 키

`bridge.setLocalStorage`로 저장합니다. 위젯 `manifest.json`의 `config.accessKey.source.localStorage`가 `kakaoAccessKey`와 일치해야 합니다.

- `kakaoServerUrl` — 중계 서버 주소
- `kakaoAccessKey` — 서버 비밀번호(ACCESS_KEY, 12자 이상)
- `kakaoContentPass` — 내용 암호(8자 이상, 태블릿과 동일)
- `kakaoCursor`, `kakaoStateVersion`, `kakaoEpoch` — 폴링 상태

## 배포 전에 바꿀 것

1. Render 서비스 주소가 `https://kakao-even-g2-relay.onrender.com`과 다르면:
   - `app.json` → `permissions[0].whitelist`에 실제 도메인 추가/교체
   - `public/widget/manifest.json` → `data.endpoint`와 `data.request.url`을 `https://<실제주소>/kakao/widget`으로 변경
2. 다시 `npm run build && npx evenhub pack app.json dist -o kakao-even-g2.ehpk`
3. 실제 배포는 사용자가 `npx evenhub login` 후 `evenhub create/upload`, `testers add`, `promote --to beta` 순서로 진행합니다. (공개 배포·심사는 Even Hub 포털에서만 가능)
