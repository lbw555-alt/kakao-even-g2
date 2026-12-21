# 안드로이드 태블릿 브리지 (`android-bridge/`)

로컬 Wi-Fi나 PC를 거치지 않고, 태블릿이 직접 카카오톡 알림을 읽어 암호화한 뒤 중계 서버로 보내고 안경 명령(빠른 답장·음성 받아쓰기)을 처리하는 Android 14(targetSdk 34, minSdk 26) Kotlin 앱입니다.

## 빌드 / 테스트

필요: JDK 17, Android SDK Platform 34 + Build-Tools 34.0.0 (Android Studio 또는 commandline-tools)

```bash
./gradlew testDebugUnitTest      # CryptoTest(6) + RoomNameNormalizerTest(3)
./gradlew assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
```

- `DEBUG_KEYSTORE_PATH` 환경변수를 지정하면 디버그 서명 키스토어를 바꿀 수 있습니다(샌드박스/CI용 선택 사항).
- GitHub에 푸시하면 `.github/workflows/build-apk.yml`이 테스트·APK 빌드를 돌리고 `kakao-even-g2-bridge-debug-apk` 아티팩트로 올립니다.

## 동작 요약

| 클래스 | 역할 |
|---|---|
| `KakaoNotificationListener` | `NotificationListenerService`. `com.kakao.talk` 알림만 처리, `cancelNotification()`을 호출하지 않아 읽음 처리하지 않음. 무음 알림(`Ranking` importance ≤ `IMPORTANCE_LOW`, `isAmbient`, 소리·진동 모두 없는 채널, `FLAG_GROUP_SUMMARY`)은 걸러냄 |
| `RoomNameNormalizer` | `모임방 15명` / `모임방15명` / `모임방 (15명)`에서 인원수 접미사를 떼어 같은 방 키로 정규화 (안경 앱 `splitRoomName`과 동일) |
| `RoomStore` | 방·최근 메시지(방당 100개)·안 읽은 수·RemoteInput 답장 핸들을 **메모리에만** 보관. 암호화된 상태 JSON과 평문 위젯 요약 JSON 생성 |
| `Crypto` | PBKDF2-HMAC-SHA256 150,000회 + AES-256-GCM, `v1.<salt>.<iv>.<ct>` 봉투 (안경 앱과 공유 테스트 벡터 통과) |
| `SpeechToText` | Android 13+ `RecognizerIntent.EXTRA_AUDIO_SOURCE`로 받은 PCM 파일을 `SpeechRecognizer(ko-KR)`에 넣어 텍스트 변환 |
| `BridgeService` | 포그라운드 서비스(`specialUse`). `/kakao/poll?role=bridge` 25초 롱폴링, 명령 처리 후 `/kakao/event`, 알림 변경 시 `/kakao/state`(암호화)·`/kakao/widget`(평문 요약) 업로드. 서버 `epoch`가 바뀌면 커서 리셋 |
| `MainActivity` | 서버 주소·서버 비밀번호(12자 이상)·내용 암호(8자 이상) 입력, 알림 접근/마이크/배터리 최적화 바로가기, 연결 상태·마지막 통신 시각 표시 |
| `BootReceiver` | 부팅 시 설정이 유효하면 브리지 자동 시작 시도 |

## 권한

- `INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS`, `RECORD_AUDIO`
- `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE` (Android 14 FGS 타입 `specialUse`)
- `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `RECEIVE_BOOT_COMPLETED`
- 알림 접근은 `BIND_NOTIFICATION_LISTENER_SERVICE` 시스템 바인딩으로 별도 허용

## 알려진 한계

- `RoomStore`는 메모리 저장이라 서비스가 재시작되면 방 목록이 비워집니다(다음 카카오톡 알림부터 다시 누적).
- RemoteInput 답장은 카카오톡 알림에 답장 액션이 있을 때만 성공합니다. 없으면 `no_remote_input` 오류를 돌려줍니다.
- 음성 받아쓰기는 `EXTRA_AUDIO_SOURCE`를 지원하는 기기 인식 서비스에 의존합니다. 지원하지 않으면 `stt_unavailable`/`stt_failed`가 됩니다.
- 안드로이드 실기기 테스트는 이 저장소를 만든 환경에서 수행하지 못했습니다(APK 빌드·JVM 단위 테스트까지 검증).
