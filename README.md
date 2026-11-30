# 마음의 소리함

참가자는 링크로 들어와 익명 사연을 보내고, 진행자는 그 사연을 변조된 목소리(헬륨·괴물·로봇·익명 제보자 등 11종)로 읽어 주는 일회성 이벤트용 PWA. 비용은 0원.

| 구성 | 내용 |
|---|---|
| 프런트 | `index.html` 1개 (Vanilla JS ES5, 빌드 없음) + `manifest.webmanifest` + `icons/` → GitHub Pages |
| 백엔드 | `apps-script/Code.gs` 1개 → Apps Script 웹앱 (화면 HTML 포함) |
| DB | Google Sheets `messages` 탭 (`id, text, status, createdAt, readAt`) |
| 음성 | 구글 번역 TTS(비공식, 무료) → Web Audio로 변조. 실패하면 기기 TTS로 폴백(피치·속도만 적용) |

## 배포 순서

### 1. 스프레드시트
새 구글 시트를 만들고, 주소의 `/d/` 와 `/edit` 사이 값(ID)을 복사해 둔다. 탭은 `setup()`이 자동으로 만든다.

### 2. Apps Script
1. [script.google.com](https://script.google.com) → 새 프로젝트 → 기본 `Code.gs` 내용을 지우고 `apps-script/Code.gs` 전체를 붙여넣는다.
2. 맨 위 설정 3개를 채운다.
   - `SPREADSHEET_ID`: 1번에서 복사한 ID
   - `HOST_KEY`: 진행자 비밀 키(16자 이상). 비워 둔 채 `setup()`을 실행하면 로그에 추천값이 찍힌다.
   - `APP_URL`: GitHub Pages 주소 (예: `https://아이디.github.io/maum-sori/`)
3. 함수 선택에서 `setup` → 실행 → 권한 승인(시트 + 외부 요청) → 실행 로그에서 ✓ 확인.
4. **배포 → 새 배포** → 유형 "웹 앱" → 실행 사용자 **나**, 액세스 권한 **모든 사용자** → 배포 → `/exec` URL 복사.

> 코드를 고친 뒤에는 **반드시 "배포 관리 → 연필(편집) → 버전: 새 버전 → 배포"**로 업데이트한다. "새 배포"를 다시 누르면 URL이 바뀌어서 `index.html`의 `API_URL`도 다시 바꿔야 한다.

### 3. GitHub Pages
1. `index.html`의 `var API_URL = '...'`에 2-4의 `/exec` 주소를 넣는다.
2. `index.html`, `manifest.webmanifest`, `icons/`를 레포에 올린다 → Settings → Pages → Branch: main / root.
3. `index.html`을 고쳤다면 `npm run build`로 `apps-script/Code.gs`를 다시 만들어 Apps Script에도 붙여넣는다(GAS 화면용 HTML이 그 안에 있음).

> `HOST_KEY`를 채운 Code.gs는 절대 레포에 커밋하지 말 것. 레포의 Code.gs는 키가 빈 상태로 둔다.

## 사용법
- **참가자 링크**: `https://아이디.github.io/maum-sori/` (진행자 화면의 "참가 링크 복사")
- **진행자 링크**: `https://아이디.github.io/maum-sori/#host=HOST_KEY`
  - `#` 뒤에 있는 값은 서버로 전송되지 않아서 GitHub 로그나 Referer에 키가 남지 않는다.
  - 한 번 열면 그 기기에 저장된다. 상단 "나가기"를 누르면 지워진다.
- 아이폰: Safari → 공유 → 홈 화면에 추가. 안드로이드: Chrome 메뉴 → 홈 화면에 추가.
  - iOS 홈 화면 앱은 Safari와 저장소가 분리돼 있다. 진행자는 **진행자 링크를 연 상태에서** 홈 화면에 추가해야 한다.

## 현장 체크리스트
- 진행자 폰은 **무음 스위치를 끄고** 블루투스 스피커나 앰프에 연결한다. iOS 17 미만에서는 무음 모드면 Web Audio 소리가 안 난다.
- 시작 전에 "미리 듣기"로 TTS가 살아 있는지 확인한다. 구글이 비공식 엔드포인트를 막으면 오류 바에 "기기 음성으로 듣기" 버튼이 뜬다(피치·속도만 적용).
- 카카오톡 인앱 브라우저에서도 동작하지만, 안드로이드 인앱 브라우저는 기기 TTS 폴백이 없을 수 있다. 진행자는 Safari나 Chrome으로 여는 게 안전하다.

## 개발 / 테스트
```bash
npm install          # acorn(ES5 문법 검사)만 설치. Playwright는 전역에 있다고 가정
npm test             # Code.gs 빌드 → 서버 단위 테스트(vm 목) + ES5 검사 + DSP 검증 + Playwright E2E
npm run dev          # 로컬에서 실제 Code.gs(vm 목)로 앱 실행. 콘솔에 참가자/진행자 URL 출력
```
- `tests/gas-mock.js`: SpreadsheetApp / LockService / CacheService / ContentService / HtmlService / UrlFetchApp / Utilities 목. 시트 목은 실제처럼 "일반" 서식 셀의 문자열을 숫자·날짜·수식으로 자동 변환한다(서식 고정 검증용).
- `tests/dev-server.js`: GAS처럼 `/exec` POST → 302 → GET 리다이렉트와 CORS를 흉내 내고, OPTIONS(사전요청)는 거부한다.

## 한도 (Code.gs `LIMITS`)
사연 300자 / 20줄, 최대 1000건, 기기당 10분에 10건, 전체 10분에 300건, 요청 본문 20KB, TTS는 180자 단위로 나눠 최대 4청크, TTS 결과는 6시간 캐시.
