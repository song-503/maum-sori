# 마음의 소리함

참가자가 각자 휴대폰에서 앱을 열고, 자기 차례가 오면 직접 쓴 글을 변조된 목소리로 재생하는 일회성 이벤트용 PWA다. 목소리는 익명 제보자, 헬륨, 괴물, 로봇 등 11종이고 운영 비용은 0원이다.

- 링크: https://song-503.github.io/maum-sori/

## 구성

| 구성 | 내용 |
|---|---|
| 프런트엔드 | `index.html` 1개(Vanilla JS ES5, 빌드 없음) + `manifest.webmanifest` + `icons/` → GitHub Pages |
| 서버 | `apps-script/Code.gs` 1개 → Apps Script 웹앱. 설정값 없이 TTS 중계만 한다 |
| 저장 | 서버 저장 없음. 작성 중인 글과 목소리 설정만 해당 기기의 localStorage에 남는다 |
| 음성 | 구글 번역 TTS(비공식, 무료)를 받아 Web Audio로 변조한다. 실패하면 기기 내장 TTS로 대체한다(피치·속도만 적용) |

## 설계 포인트

- **비용 0원:** 별도 서버 없이 GitHub Pages와 Apps Script만 사용한다.
- **장애 대응:** 외부 TTS 호출이 실패하면 기기 내장 TTS로 대체해 재생이 끊기지 않게 한다.
- **남용 방지:** 기기별·전체 호출 한도를 두고, 같은 문장은 6시간 캐시해 호출 수를 줄인다.
- **실사용 환경 대응:** 카카오톡 인앱 브라우저와 iOS 무음 모드에서 생기는 재생 문제를 따로 처리한다.

## 한도 (`Code.gs`의 `LIMITS`)

| 항목 | 값 |
|---|---|
| 글자 수 | 300자 / 20줄 |
| TTS 호출 | 기기당 10분에 40회, 전체 10분에 1500회 (같은 문장은 6시간 캐시되어 횟수에서 제외) |
| 요청 본문 | 5KB |

## 개발 / 테스트

```bash
npm install   # acorn(ES5 문법 검사)
npm test      # Code.gs 빌드 → 서버(vm 목) + ES5 검사 + DSP 수치 검증 + Playwright E2E
npm run dev   # 로컬에서 실제 Code.gs(vm 목)로 실행
```

`index.html`을 수정하면 `npm run build`로 `apps-script/Code.gs`를 다시 생성해야 한다. `Code.gs` 안에 `/exec`를 직접 열었을 때 보여 줄 화면 HTML이 포함되어 있기 때문이다.

| 테스트 | 검증 내용 |
|---|---|
| `server.test.js` | 실제 `Code.gs`를 Node vm + GAS 목(`gas-mock.js`)으로 실행해 TTS 중계 서버 검증 |
| `es5.test.js` | 카카오톡 인앱 브라우저 호환을 위해 인라인 스크립트가 ES5 문법만 쓰는지, 위험 API를 쓰지 않는지 검사 |
| `dsp.test.js` | 시간 늘이기(WSOLA) 결과가 길이는 배율만큼 바뀌고 피치는 유지되는지 수치 검증 |
| `e2e.test.js` | 글 입력 → 새로고침 복원 → 목소리 선택 → 재생 → 정지, 전체 프리셋, TTS 실패 시 대체 재생, 레이아웃 |

## 배포

### Apps Script (처음 한 번, 또는 `Code.gs`가 바뀌었을 때)

1. 프로젝트의 `Code.gs` 내용을 전부 지우고 `apps-script/Code.gs` 전체를 붙여넣은 뒤 저장한다. 채울 설정값은 없다.
2. 처음 배포할 때는 **배포 → 새 배포** → 웹 앱 / 실행: 나 / 액세스: 모든 사용자로 배포하고, 발급된 `/exec` URL을 `index.html`의 `API_URL`에 넣는다.
3. 이미 배포했다면 **배포 → 배포 관리 → 수정 → 버전: 새 버전 → 배포**로 올린다. 이렇게 해야 URL이 유지된다. "새 배포"를 누르면 URL이 바뀐다.

### GitHub Pages

Settings → Pages → Branch `main` / `/(root)`

## 사용 방법

- **홈 화면에 추가:** iPhone은 Safari → 공유 → 홈 화면에 추가, Android는 Chrome → ⋮ → 홈 화면에 추가.
- **카카오톡 인앱 브라우저:** 그대로 재생된다. 실패하면 "다른 브라우저로 열기" 버튼이 나타난다.
- **무음 스위치:** 재생 전에 꺼야 한다. iOS 17 미만에서는 무음 모드일 때 Web Audio 소리가 나지 않는다.
