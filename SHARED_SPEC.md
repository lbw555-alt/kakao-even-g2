# 공유 규격 (SHARED_SPEC) — kakao-even-g2 1단계

세 구성요소가 100% 같은 규격을 쓰도록 정리한 문서입니다.

- **안경 앱** (`even-g2-app/`, TypeScript/WebCrypto) — Even Realities G2(Even 앱 WebView)
- **중계 서버** (`server/`, Node.js 내장 http) — Render 무료 플랜 배포
- **태블릿 브리지** (`android-bridge/`, Kotlin/JCE) — Android 14 태블릿

```
카카오톡 알림 ──▶ 태블릿 브리지(NotificationListenerService)
                   │  방 이름 정규화 · RemoteInput 보관 · AES-256-GCM 암호화
                   ├── POST /kakao/state  (암호화된 대화 목록, 서버 메모리 최신 1건)
                   └── POST /kakao/widget (방 이름·안 읽은 수·시각 요약, 평문·내용 없음)
                              │
                              ▼
                        중계 서버 (Render)
                    GET /kakao/poll (롱폴링 최대 25초) ◀──▶ 안경 앱 (Even 앱 WebView)
                    POST /kakao/cmd (send / stt)      ◀── 안경 앱
                    POST /kakao/event (결과)          ◀── 태블릿 브리지
                               │
                               ▼
                     G2 안경 화면 576×288 (TextContainer / ListContainer)
```

2단계 기능(접근성 서비스 기반 지난 대화 불러오기, 카카오 이미지 검색·전송)은 이 프로젝트에 포함되지 않으며, 접근성 권한이나 카카오 REST API 키를 사용하지 않습니다.

---

## 1. 인증

- 환경변수 `ACCESS_KEY`(12자 이상 권장) 하나로 모든 `/kakao/*` 요청을 인증합니다.
- 허용 방식
  - 헤더 `x-access-key: <ACCESS_KEY>`
  - 헤더 `Authorization: Bearer <ACCESS_KEY>`
  - 예외: `GET /kakao/widget`만 Even Widget 런타임이 커스텀 헤더를 붙일 수 없어 쿼리 `?accessKey=<ACCESS_KEY>`(또는 `?key=`)도 허용합니다. (HTTPS 구간에서만 사용, 서버 로그에 남지 않도록 주의)
- `/health`는 인증 없이 공개입니다.

## 2. 암호화 봉투 (Envelope)

대화 목록과 `send`/`stt` 명령 본문은 모두 하나의 문자열 봉투로 암호화합니다.

```
v1.<b64url(salt 16바이트)>.<b64url(iv 12바이트)>.<b64url(ciphertext || GCM tag 16바이트)>
```

- `b64url`: RFC 4648 base64url, 패딩(`=`) 없음
- 키 유도: `PBKDF2-HMAC-SHA256`, 비밀번호 UTF-8, salt 16바이트, **150,000회**, 32바이트(256비트)
- 암호: `AES-256-GCM`, IV 12바이트, 태그 128비트, AAD 없음 (암호문 끝에 태그 16바이트를 붙여 base64url)
- 평문은 항상 UTF-8 문자열입니다. (음성 바이너리는 JSON 안에 표준 base64로 넣습니다)
- 구현
  - 안경 앱: `even-g2-app/src/lib/crypto.ts` (WebCrypto `crypto.subtle`, salt/IV는 `crypto.getRandomValues`)
  - 태블릿: `android-bridge/.../Crypto.kt` (`PBKDF2WithHmacSHA256` + `AES/GCM/NoPadding`, `SecureRandom`)
  - 검증: Node `node:crypto`, 브라우저 WebCrypto, Android JCE 세 구현이 아래 고정 벡터를 모두 통과합니다.

### 고정 테스트 벡터

| 항목 | 값 |
|---|---|
| 비밀번호 | `test-password-123` |
| salt (hex) | `000102030405060708090a0b0c0d0e0f` |
| iv (hex) | `101112131415161718191a1b` |
| 평문 | `안녕 G2 카카오톡!` |
| 봉투 | `v1.AAECAwQFBgcICQoLDA0ODw.EBESExQVFhcYGRob.EoEoEEm4y2jyyHsta2qpIZm9N_6VHcNWBoDtCH2dvRxq8dCrNVNm` |

검증 위치:
- `server/test/e2e.test.js` (node:crypto)
- `even-g2-app/src/lib/crypto.test.ts` (WebCrypto via Vitest)
- `android-bridge/app/src/test/.../CryptoTest.kt` (JCE, JVM 단위 테스트)

> 비밀번호는 되도록 영문·숫자·기호로 정하세요. Java `PBEKeySpec`과 WebCrypto 모두 UTF-8로 변환하지만, 일부 구형 Android 보안 제공자에서 한글 비밀번호 처리 차이가 있을 수 있어 ASCII를 권장합니다.

## 3. 상태 평문 (복호화된 대화 목록)

태블릿이 `POST /kakao/state`로 보내는 `blob`을 복호화하면:

```json
{
  "v": 1,
  "updatedAt": 1766184600000,
  "rooms": [
    {
      "id": "모임방",
      "name": "모임방",
      "memberCount": 15,
      "unread": 2,
      "updatedAt": 1766184590000,
      "canReply": true,
      "messages": [
        { "sender": "민수", "text": "밥 먹자", "time": 1766184580000 },
        { "sender": "지영", "text": "좋아 😂", "time": 1766184590000 }
      ]
    }
  ]
}
```

- `id` = 정규화된 방 이름(아래 4번). 같은 값이 RemoteInput 답장 대상 방 키로 재사용됩니다.
- `memberCount`: 단톡방 인원수(없으면 `null`)
- `unread`: 안 읽은 수 0~999
- `canReply`: RemoteInput 답장 액션이 메모리에 보관돼 있으면 `true`
- `messages`: 방마다 최근 최대 100개, 시간 오름차순. `sender`는 MessagingStyle/Person에서 얻지 못하면 생략(`null`)됩니다.
- 방은 `updatedAt` 내림차순 정렬, 최대 30개.
- 서버는 이 평문을 절대 보지 못하며, 암호문 봉투 문자열만 최신 1건 메모리에 보관합니다(디스크 저장 없음).

## 4. 방 이름 정규화 (Kotlin `RoomNameNormalizer` = TS `splitRoomName`)

정규식: `\s*[\(\[]?\s*(\d{1,4})\s*명\s*[\)\]]?\s*$` (문자열 끝에서 제거)

| 입력 | name | memberCount |
|---|---|---|
| `모임방 15명` | `모임방` | 15 |
| `모임방15명` | `모임방` | 15 |
| `모임방 (15명)` | `모임방` | 15 |
| `모임방(15명)` | `모임방` | 15 |
| `모임방 (15)` | `모임방 (15)` | null |
| `엄마` | `엄마` | null |

## 5. 명령 (`POST /kakao/cmd`, 안경 앱 → 서버 → 태블릿)

요청: `{ "type": "send" | "stt", "blob": "<envelope>" }` (헤더 인증)

서버 응답 `202`: `{ "ok": true, "cmdId": "c_12", "seq": 12, "createdAt": 1766... }`

### send — 빠른 답장/음성 답장 전송

`blob` 복호화 결과(JSON):

```json
{ "roomId": "모임방", "roomName": "모임방", "text": "네" }
```

태블릿은 `RoomStore`에서 `roomId`의 RemoteInput 핸들을 찾아 `RemoteInput.addResultsToIntent` + `PendingIntent.send`로 답장을 보내고 결과를 이벤트로 반환합니다.

### stt — 음성 답장 받아쓰기

`blob` 복호화 결과(JSON):

```json
{
  "format": "pcm_s16le",
  "sampleRate": 16000,
  "channels": 1,
  "audioBase64": "<표준 base64 PCM>"
}
```

- 안경 마이크(`AudioInputSource.Glasses`) PCM: 16 kHz, 모노, signed 16-bit little-endian, 최대 60초(1,920,000바이트).
- 태블릿은 Base64를 풀어 캐시 파일에 쓰고, Android 13+ `SpeechRecognizer`의 `RecognizerIntent.EXTRA_AUDIO_SOURCE`(ParcelFileDescriptor) + `EXTRA_AUDIO_SOURCE_CHANNEL_COUNT=1`, `EXTRA_AUDIO_SOURCE_ENCODING=PCM_16BIT`, `EXTRA_AUDIO_SOURCE_SAMPLING_RATE=sampleRate`, 언어 `ko-KR`로 텍스트를 얻습니다.

## 6. 이벤트 (`POST /kakao/event`, 태블릿 → 서버 → 안경)

요청 예:

```json
{ "type": "send_result", "cmdId": "c_12", "ok": true }
{ "type": "send_result", "cmdId": "c_12", "ok": false, "error": "no_remote_input" }
{ "type": "stt_result",  "cmdId": "c_13", "ok": true, "text": "내일 열 시에 봐요" }
{ "type": "stt_result",  "cmdId": "c_13", "ok": false, "error": "stt_no_result" }
```

- 서버가 `seq`와 `createdAt`을 붙여 안경 앱 큐에 넣습니다. (기본 대상 `glasses`, `"to":"bridge"`로 변경 가능)
- 응답 `202`: `{ "ok": true, "seq": 14, "target": "glasses" }`

오류 코드: `no_remote_input`, `room_not_found`, `decrypt_failed`, `empty_text`, `send_failed`, `invalid_audio`, `unsupported_cmd`, `stt_unavailable`, `stt_permission`, `stt_no_result`, `stt_failed`, `stt_timeout`.

## 7. 엔드포인트

모든 응답에 CORS 헤더(`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: Content-Type, x-access-key, Authorization`)가 붙으며 `OPTIONS`는 204를 반환합니다.

| 메서드 | 경로 | 인증 | 설명 |
|---|---|---|---|
| GET | `/health` | 없음 | `{ok, service, version, epoch, time, bridgeOnline, stateVersion}` |
| GET | `/kakao/poll?role=bridge&wait=25000&cursor=0` | 필요 | 태블릿용 롱폴링. 안경 명령 대기 |
| GET | `/kakao/poll?role=glasses&wait=25000&cursor=0&stateVersion=0` | 필요 | 안경 앱용 롱폴링 (`role` 생략 시 glasses) |
| POST | `/kakao/state` | 필요 | `{blob, updatedAt?}` 암호화된 대화 목록 — 메모리 최신 1건만 |
| POST | `/kakao/event` | 필요 | `{type, cmdId, ok, text?, error?}` 명령 결과 |
| POST | `/kakao/widget` | 필요 | `{title, totalUnread, rooms:[{name, unread, time, memberCount}], updatedAt}` — 평문 요약, 허용 필드만 저장 |
| GET | `/kakao/widget` | 필요(쿼리 키 허용) | `{ok, epoch, title, summary, totalUnread, rooms, updatedAt, bridgeOnline, ...}`; `?format=text`면 `text/plain` 요약 |
| POST | `/kakao/cmd` | 필요 | `{type:"send"|"stt", blob}` 안경 앱 → 태블릿 |
| GET | `/kakao/status` | 필요 | `{ok, epoch, bridgeOnline, bridgeLastSeen, glassesOnline, glassesLastSeen, stateVersion, hasState, widgetUpdatedAt, serverTime}` |

### 롱폴링 규칙

- `wait`: 0~25000ms (기본 25000). 새 데이터가 없으면 최대 `wait`까지 연결을 유지하고 빈 목록을 반환합니다.
- `cursor`: 역할별 큐의 마지막으로 받은 `seq`. `seq > cursor`인 항목만 반환하고 `nextCursor`를 돌려줍니다.
- `stateVersion`: 안경이 마지막으로 받은 상태 버전. 서버의 최신 `version`이 더 크면 `state`에 `{version, blob, updatedAt, receivedAt}`을 실어 보냅니다. `state`는 버전이 더 클 때만 포함됩니다.
- **`epoch`**: 서버 프로세스마다 하나의 임의 UUID. Render 무료 플랜이 슬립 후 재시작하면 `seq`와 `stateVersion`이 0부터 다시 시작하므로, 클라이언트는 응답의 `epoch`가 저장된 값과 다르면 `cursor`/`stateVersion`을 0으로 리셋하고 다시 폴링합니다. (태블릿은 `kakao_bridge_cursor` SharedPreferences, 안경 앱은 SDK 로컬 스토리지 `kakaoEpoch`)
- 온라인 판정: `bridgeOnline` = 마지막 브리지 요청(폴링·상태·위젯)이 40초 이내. 태블릿 롱폴링이 25초마다 갱신하므로 정상 연결 시 계속 `true`입니다.

### 위젯 요약

- `POST /kakao/widget`에서 서버는 `rooms`의 `name`(최대 40자)·`unread`(0~999)·`time`(최대 8자)·`memberCount`만 남기고 `lastMessage`/`content`/`text` 등 다른 필드는 버립니다.
- `GET /kakao/widget`의 `summary` 예:

```
카카오톡 · 안 읽음 3

모임방 (15명)  2 · 10:31
엄마  1 · 09:12
```

브리지가 꺼져 있으면 끝에 `태블릿이 꺼져 있음`이 붙습니다.

## 8. 안경 앱 로컬 스토리지 키 (`bridge.setLocalStorage`)

| 키 | 의미 | 위젯 연동 |
|---|---|---|
| `kakaoServerUrl` | 중계 서버 주소 | — |
| `kakaoAccessKey` | 서버 비밀번호(ACCESS_KEY, 12자 이상) | 위젯 `manifest.json`의 `config.accessKey.source.localStorage` |
| `kakaoContentPass` | 내용 암호(8자 이상) | — |
| `kakaoCursor`, `kakaoStateVersion`, `kakaoEpoch` | 폴링 커서/상태 버전/서버 epoch | — |

태블릿 `SharedPreferences("kakao_bridge_settings")`: `serverUrl`, `accessKey`, `contentPass`, `autoStart`.

## 9. 안경 UI 규격 (Even Hub SDK 0.0.16, 캔버스 576×288)

- 컨테이너(대화 보기·상태 화면, `text` 레이아웃): `TextContainer`(id 1, name `main`, 0,0, 576×288, `isEventCapture: 1`) 1개 — 긴 대화는 펌웨어가 스크롤
- 컨테이너(대화방 목록·답장 메뉴, `cursor` 레이아웃): 투명 캡처 레이어 `TextContainer`(id 1, name `evt`, content `' '`, `isEventCapture: 1`, `zOrderIndex: 1`) + 보이는 `TextContainer`(id 2, name `main`, `isEventCapture: 0`, `zOrderIndex: 2`) — 탭/스와이프는 `evt`가 받고 `main`만 `textContainerUpgrade`로 갱신한다(스크롤 흔들림 없음, `listEvent` 의존 없음)
- 커서 리스트: 헤더 + `────────────────` + 최대 7줄 창(`▶ ` 현재 줄, `  ` 나머지), 줄마다 560px 폭으로 잘라 펌웨어 줄바꿈 없음
- `zOrderIndex`는 한 페이지에서 모든 컨테이너에 설정하거나 전부 생략해야 하며 중복 불가
- `containerName` 16자 이하, 리스트 항목 최대 20개·항목당 64자, 텍스트 컨테이너 생성/재구성 1000자·업그레이드 2000자
- `createStartUpPageContainer`는 앱 시작 시 1회, 이후 화면 전환은 `rebuildPageContainer`, 같은 텍스트 레이아웃 내 갱신은 `textContainerUpgrade`
- 입력(Even Hub 공식 문서 기준)
  - 텍스트 컨테이너: 탭/두 번 탭은 `sysEvent`(`CLICK_EVENT=0`, `DOUBLE_CLICK_EVENT=3`), 스와이프는 `textEvent`(`SCROLL_TOP_EVENT=1`, `SCROLL_BOTTOM_EVENT=2`)
  - 리스트 컨테이너: 항목 탭은 `listEvent.currentSelectItemIndex`, 두 번 탭은 `sysEvent`
  - 길게 누르기: `LONG_PRESS_EVENT(9)` / `LONG_PRESS_RELEASE_EVENT(10)`, `eventSource`가 `TOUCH_EVENT_FROM_RING(2)`이면 R1 링
- 동작
  - 대화방 목록: 스와이프(`SCROLL_TOP_EVENT`=다음 줄, `SCROLL_BOTTOM_EVENT`=이전 줄)로 `▶` 커서 이동, 한 번 탭(`CLICK_EVENT`) → 커서의 방 열기, 두 번 탭 → `shutDownPageContainer(1)` 시스템 종료 확인. `listEvent.currentSelectItemIndex`도 같은 선택으로 호환 처리
  - 대화 보기: 한 `TextContainer` 페이지에 최신 메시지부터 `[HH:mm] 보낸사람: 내용` 한 줄씩 쭉 표시(페이지 나눔 없음, 펌웨어가 스크롤, 본문은 TextContainer 상한에 맞춰 최신 메시지부터 최대 1,870자, 더 오래된 메시지는 `… 이전 메시지 더 있음`으로 표시). 탭 → 답장 메뉴, 두 번 탭 → 목록, 링 길게 누르기 → G2 마이크 녹음(`audioControl(true, AudioInputSource.Glasses)`) → 손 떼면 `stt` 명령 → 결과 확인 화면 → 탭으로 전송
  - 답장 메뉴(같은 `cursor` 레이아웃): 스와이프로 `▶` 커서 이동, 탭으로 선택. 빠른 답장 5개(`네`, `오케이`, `지금 확인할게요`, `나중에 연락할게요`, `고마워요`) + `음성 답장`(길게 누르기가 안 될 때의 대체 경로) + `목록으로`
- 이모지: 글꼴에 없는 그림문자는 `(웃음)`, `(하트)`, `(좋아요)` 등으로 치환하고, 표에 없는 그림문자는 `(이모지)`로 치환합니다 (`src/lib/emoji.ts`)

## 10. 위젯 (Even Widget, `public/widget/`)

- `manifest.json`
  - `interval.seconds`와 `data.interval` 모두 60, `data.endpoint`와 `data.request.url` 동일
  - `config.accessKey`: `type: "string"`, `source.localStorage: "kakaoAccessKey"`, `required: true`
  - `data.request.query.accessKey: { from: "config.accessKey" }`
  - `data.responseMap.summary: "$.summary"`, `bindings.summary.from: "data.summary"`
- `layout.json`: Card 352×288, Expanded 576×288. 각 뷰에 `summary` 텍스트 컨테이너 1개(높이 252 = 28×9, 폭 320/528, 위치 16,16 / 24,16), 초기 `content`는 32 UTF-8 바이트 이하(`카카오톡 알림`)
- `fixture.json`: 오프라인 미리보기용 `{config, response}`
- 배포 시 `manifest.json`의 `endpoint`/`url`을 실제 Render 주소로 바꾸고 `app.json`의 네트워크 화이트리스트에도 그 도메인을 넣어야 합니다.

## 11. 제한값

| 항목 | 값 |
|---|---|
| 롱폴링 최대 대기 | 25,000 ms |
| 요청 본문 최대 | 6 MB (`stt` 60초 PCM + 봉투 포함) |
| 상태 보관 | 메모리 최신 1건 (`blob` 최대 5,000,000자) |
| 역할별 큐 | 최대 200건 (오래된 것부터 삭제) |
| 방/메시지 | 방 최대 30개, 방당 메시지 최대 100개 |
| 위젯 | 방 최대 8개, 요약 줄 최대 6방, 초기 텍스트 32 UTF-8 바이트, 갱신 텍스트 512 UTF-8 바이트 |
| 녹음 | 최대 60초 (16 kHz·16 bit 모노 = 1,920,000 바이트) |
