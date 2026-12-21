# 🛠️ 이븐 G2 카카오톡 1단계 연동 (`kakao-even-g2`)

Even Realities G2 안경에서 **새 카카오톡 알림 보기 + 빠른 답장 + 음성 답장**을 할 수 있게 하는 1단계 프로젝트입니다.

- **포함(1단계)**: 카카오톡 알림(`com.kakao.talk`)을 읽어 방 목록·대화 보기, 빠른 답장, G2 마이크 음성 녹음 → 태블릿 한국어 받아쓰기 → 확인 후 전송, 휴대폰 설정 화면, 대시보드 위젯(방 이름·안 읽은 수·시각, 60초 갱신)
- **제외(2단계)**: 접근성 서비스로 지난 대화 불러오기, 카카오 이미지 검색·사진 전송, 카카오 REST API 키 — 이 프로젝트에는 접근성 권한도 REST API 키 설정도 넣지 않았습니다.

## 폴더 구조

```
projects/kakao-even-g2/
├── README.md                 ← 이 문서
├── SHARED_SPEC.md            ← 암호화 봉투·평문 JSON·API 전체 규격
├── render.yaml               ← Render Blueprint (루트가 저장소일 때)
├── .github/workflows/build-apk.yml  ← 푸시 시 APK·.ehpk 자동 빌드
├── server/                   ← 중계 서버 (Node.js 내장 http, 의존성 0)
│   ├── src/relay.js, src/index.js
│   ├── test/server.test.js, test/e2e.test.js
│   ├── Dockerfile, .env.example, render.yaml (server/만 저장소일 때)
│   └── package.json
├── android-bridge/           ← 안드로이드 태블릿 브리지 (Kotlin, targetSdk 34)
│   ├── app/src/main/java/com/leebyeongug/kakaoforeven/bridge/
│   │   ├── Crypto.kt, RoomNameNormalizer.kt, RoomStore.kt
│   │   ├── KakaoNotificationListener.kt, SpeechToText.kt
│   │   ├── BridgeService.kt, BridgeSettings.kt, BridgeStatus.kt
│   │   └── MainActivity.kt, BootReceiver.kt
│   ├── app/src/main/res/layout/activity_main.xml
│   ├── app/src/test/.../CryptoTest.kt, RoomNameNormalizerTest.kt
│   └── gradlew, gradle/wrapper/...
└── even-g2-app/              ← 이븐 G2 안경 앱 + 위젯 (TypeScript + Vite)
    ├── app.json              ← Even Hub 앱 매니페스트
    ├── public/widget/manifest.json, layout.json, fixture.json
    ├── src/lib/ (crypto, emoji, format, protocol, api, storage + tests)
    ├── src/glasses/controller.ts (화면·입력·음성·롱폴링)
    ├── src/settings.ts, src/main.ts, src/styles.css
    └── kakao-even-g2.ehpk    ← 패키징 결과물
```

## 동작 방식 한눈에

1. **태블릿 브리지**가 `NotificationListenerService`로 카카오톡 알림만 읽습니다(알림을 지우지 않으므로 읽음 처리되지 않음). 방 제목의 `모임방 15명` / `모임방15명` / `모임방 (15명)` 접미사를 떼어 같은 방으로 묶고, 답장 액션(`RemoteInput`)을 메모리에 보관합니다.
2. 알림이 오면 방 목록을 JSON으로 만들어 **내용 암호**로 AES-256-GCM 암호화(PBKDF2-SHA256 150,000회)한 뒤 `POST /kakao/state`로 보내고, 위젯용 요약(방 이름·안 읽은 수·시각만, 평문)을 `POST /kakao/widget`으로 보냅니다.
3. **중계 서버**는 암호문 최신 1건만 메모리에 들고 안경 앱의 롱폴링(`GET /kakao/poll`)에 전달합니다. 디스크에 아무것도 저장하지 않습니다.
4. **안경 앱**(Even 앱 WebView)이 같은 내용 암호로 복호화해 G2 화면(576×288)에 대화방 목록 → 대화 보기를 띄웁니다.
5. 탭으로 빠른 답장을 고르거나 링을 길게 눌러 말하면, 안경 앱이 내용을 암호화해 `POST /kakao/cmd`로 보내고 → 태블릿이 `RemoteInput`으로 전송하거나 `SpeechRecognizer(ko-KR)`로 받아쓰기해 → 결과를 `POST /kakao/event` → 안경 앱에 표시합니다.

자세한 규격은 [`SHARED_SPEC.md`](./SHARED_SPEC.md)를 보세요.

## 검증 결과 (이 작업 환경에서 실제 실행)

| 항목 | 결과 |
|---|---|
| 중계 서버 테스트 (`npm test`, node:test) | **23개 전체 통과** — 인증 헤더/Bearer/401, CORS, 롱폴링 대기·깨우기, 상태 최신 1건, 이벤트 커서, 위젯 평문 누출 방지·쿼리 키, 온라인 판정/만료, 413/404/400, epoch, `node:crypto` 실제 암호 봉투 e2e 5개 |
| 안경 앱 테스트 (Vitest) | **25개 전체 통과** — 공유 암호 벡터(WebCrypto), emoji 치환, 방 이름 정규화, 대화 페이지, 상태 파싱, 설정 검증 + **실제 릴레이 서버와 `GlassesController` e2e 3개**(방 목록→방 열기→빠른 답장→결과, 음성 녹음→`stt` 명령→확인→전송 및 링 길게 누르기, 설정 미완료 안내) |
| 안경 앱 빌드 (`npm run build`) | **성공** (`tsc --noEmit` + `vite build`, dist에 위젯 파일 포함) |
| `.ehpk` 패키징 (`evenhub pack`) | **성공** — `even-g2-app/kakao-even-g2.ehpk` (52,312 bytes, 위젯 manifest/layout/fixture 포함 검증 통과) |
| 안드로이드 단위 테스트 (`./gradlew testDebugUnitTest`) | **9개 전체 통과** — CryptoTest 6개(공유 벡터 포함), RoomNameNormalizerTest 3개 |
| 안드로이드 APK 빌드 (`./gradlew assembleDebug`) | **성공** — `android-bridge/app/build/outputs/apk/debug/app-debug.apk` (약 6.5 MB, package `com.leebyeongug.kakaoforeven.bridge`, minSdk 26 / targetSdk 34) |
| 실제 안드로이드 기기 설치·알림 수신·RemoteInput 전송·G2 실기 테스트 | **환경상 미실행** (태블릿·카카오톡 계정·G2 실기 없음) |

> 이 환경에는 JDK·Gradle·Android SDK가 처음엔 없어 임시 도구(JDK 17, Gradle 8.10.2, Android SDK 34)를 `/workspace/.cache/tools`에 내려 받아 빌드했습니다. 프로젝트 자체는 `gradlew` 래퍼를 포함하므로 다른 PC/CI에서는 JDK 17 + Android SDK만 있으면 `./gradlew assembleDebug`로 같은 APK가 나옵니다.

## 다음에 사용자가 해야 할 최소 단계

### 1) Render에 중계 서버 배포 (5~10분)

1. GitHub에 새 저장소를 만들고 이 `kakao-even-g2` 폴더를 그대로 푸시합니다. (또는 `server/` 폴더만 별도 저장소로 푸시하고 `server/render.yaml`을 사용)
2. Render → **New → Blueprint** → 저장소 선택 → Blueprint path `render.yaml` → **Apply**.
3. 환경변수 `ACCESS_KEY`에 12자 이상의 비밀번호를 직접 입력합니다(예: 영문+숫자 20자). Render가 자동으로 `PORT=10000`을 넣습니다.
4. 배포가 끝나면 `https://<서비스이름>.onrender.com/health`가 `{"ok":true,...}`를 반환하는지 확인합니다.
5. 서비스 이름을 기본값 `kakao-even-g2-relay`와 다르게 정했다면 아래 두 파일의 주소를 실제 주소로 바꿉니다.
   - `even-g2-app/app.json` → `permissions[0].whitelist`
   - `even-g2-app/public/widget/manifest.json` → `data.endpoint`, `data.request.url`
   그다음 `even-g2-app`에서 `npm install && npm run build && npx evenhub pack app.json dist -o kakao-even-g2.ehpk`로 다시 패키징합니다.

> Render 무료 플랜은 15분 동안 요청이 없으면 슬립합니다. 다음 요청 때 깨어나는 데 수십 초가 걸려 첫 폴링이 실패할 수 있으며, 앱·브리지는 자동으로 재시도합니다.

### 2) 태블릿에 브리지 APK 설치·설정

1. `android-bridge/app/build/outputs/apk/debug/app-debug.apk`를 태블릿에 복사해 설치합니다(알 수 없는 앱 설치 허용). 또는 GitHub에 푸시하면 Actions의 `kakao-even-g2-bridge-debug-apk` 아티팩트를 받을 수 있습니다.
2. 앱을 열고 **서버 주소**(`https://<서비스이름>.onrender.com`), **서버 비밀번호**(= Render `ACCESS_KEY`), **내용 암호**(8자 이상, 안경 앱과 동일)를 입력 → **저장**.
3. 세 버튼을 차례로 눌러 허용:
   - **설정 열기** → 알림 접근 허용 목록에서 `G2 카카오톡 브리지` 켜기
   - **권한 허용** → 마이크 권한 허용 (음성 답장용)
   - **제외하기** → 배터리 최적화 제외
4. **브리지 시작** → 상태가 **연결됨 (중계 서버와 통신 중)**으로 바뀌고 마지막 통신 시각이 1초마다 갱신되는지 확인합니다.
5. 카카오톡 알림이 오는지 확인: 카카오톡 알림 설정에서 메시지 알림이 켜져 있어야 하고, 태블릿이 방해 금지 모드·절전 대상이 아니어야 합니다.

### 3) Even 앱에 안경 앱 등록·값 입력

1. Even Realities 계정으로 Even Hub CLI 로그인(비밀번호 입력이 필요해 대화형 터미널에서 직접):
   ```bash
   npx evenhub login
   ```
2. 업로드·테스터 등록(예시):
   ```bash
   cd even-g2-app
   npx evenhub create kakao-even-g2.ehpk --name "G2 카카오톡 알림" --tagline "카톡 알림 보기·빠른/음성 답장" --icon icon.png
   npx evenhub testers add <본인 이메일>
   npx evenhub promote 0.1.0 --to beta
   ```
   `--icon`은 24×24 PNG 규칙(불투명 `#F4F4F4` 2×2 블록)을 따라야 하며, 생략하면 임시 아이콘이 들어갑니다. 로컬 개발 중에는 `evenhub qr`(개발 서버 QR)로도 바로 열어 볼 수 있습니다.
3. Even 앱 → Me → Beta tester → 설치 → 앱 실행 → **휴대폰 화면의 설정 페이지**에서 서버 주소·서버 비밀번호·내용 암호를 태블릿과 똑같이 입력 → **저장하고 연결**.
4. 상태 카드에서 **중계 서버: 연결됨**, **태블릿: 태블릿 연결됨**인지 확인합니다. 태블릿 서비스가 꺼져 있으면 **태블릿이 꺼져 있음**으로 표시됩니다.
5. 안경에서 앱을 엽니다. 두 번 탭하면 종료 확인이 뜹니다.

### 4) 위젯 추가

- Even 앱 대시보드에 위젯을 추가하면 60초마다 `/kakao/widget`을 조회해 방 이름·안 읽은 수·시각 요약을 보여 줍니다. (Widget은 QR 미리보기·시뮬레이터가 아닌 설치된 빌드 + Even 앱 2.5.0 이상에서 동작합니다)
- 위젯은 설정 페이지에서 저장한 `kakaoAccessKey`를 쿼리로 붙여 인증합니다. Even 앱에서 이 앱의 설정을 한 번 저장해야 위젯 요청이 시작됩니다.

## 직접 빌드·테스트하기

```bash
# 1) 중계 서버 (Node.js 20+)
cd server && npm test && ACCESS_KEY=your-access-key-12chars npm start

# 2) 안경 앱 (Node.js 20+)
cd even-g2-app && npm install && npm test && npm run build
npx evenhub pack app.json dist -o kakao-even-g2.ehpk

# 3) 안드로이드 브리지 (JDK 17 + Android SDK 34)
cd android-bridge && ./gradlew testDebugUnitTest assembleDebug
```

## 사용 시 알아둘 점 / 한계

- **1단계는 알림 기반**이라, 브리지가 알림을 받은 뒤부터의 새 메시지만 보입니다. 과거 대화 이력은 표시되지 않습니다(2단계 접근성 기능 제외).
- **RemoteInput 답장**은 카카오톡 알림의 답장 액션이 있는 경우에만 동작합니다. 알림에 답장 액션이 없으면 안경에 `이 알림에는 답장 기능이 없습니다`가 표시됩니다.
- **음성 받아쓰기**는 Android 13(API 33) 이상의 `EXTRA_AUDIO_SOURCE`를 지원하는 기기 기본 인식 서비스에서 동작합니다. 기기에 따라 결과가 `onPartialResults`로만 오거나 지원하지 않을 수 있어, 부분 결과를 최종 결과로 대체하는 처리만 넣어 두었습니다. 실기기 확인이 필요합니다.
- **태블릿이 재부팅되거나 브리지 서비스가 종료되면** 메모리 방 목록이 비워지고, 이후 들어오는 알림부터 다시 쌓입니다. `BootReceiver`가 부팅 시 자동 시작을 시도합니다.
- **서버는 디스크에 아무것도 저장하지 않고** 최신 암호문 1건만 메모리에 둡니다. Render 무료 플랜이 슬립/재시작하면 서버 메모리의 방 상태가 사라지며(태블릿이 다음 알림 때 다시 올림), epoch 기반으로 커서를 자동 리셋합니다.
- **내용 암호**는 태블릿과 안경 앱이 정확히 같아야 합니다. 다르면 안경에 `복호화 실패: 내용 암호가 맞지 않거나 데이터가 손상되었습니다`가 표시됩니다.
- 위젯 요약에는 대화 내용이 절대 포함되지 않습니다. 서버도 `POST /kakao/widget`에서 `name`, `unread`, `time`, `memberCount`만 남기고 나머지 필드를 버립니다.
- 안경 앱의 링 길게 누르기(`LONG_PRESS_EVENT`/`LONG_PRESS_RELEASE_EVENT`, SDK 0.0.14+/Even 앱 2.2.9+)는 OS가 문맥 메뉴에 먼저 가져가는 경우가 있어, 탭 메뉴에 **음성 답장** 항목을 대체 경로로 넣었습니다. (정식 명칭: 탭 후 길게 누르기)
