# 마음의 소리함

각 참가자가 자기 폰에서 앱을 열고, 자기 차례가 오면 직접 쓴 글을 변조된 목소리로 재생하는 일회성 이벤트용 PWA야. 목소리는 익명 제보자, 헬륨, 괴물, 로봇 등 11종이고 비용은 0원.

| 구성 | 내용 |
|---|---|
| 프런트 | `index.html` 1개(Vanilla JS ES5, 빌드 없음) + `manifest.webmanifest` + `icons/` → GitHub Pages |
| 서버 | `apps-script/Code.gs` 1개 → Apps Script 웹앱. **설정값 없음**, TTS 중계만 함 |
| 저장 | 없음. 작성 중인 글과 목소리 설정만 그 기기의 localStorage에 남음 |
| 음성 | 구글 번역 TTS(비공식, 무료)를 받아 Web Audio로 변조. 실패하면 기기 TTS로 폴백(피치·속도만 적용) |

## 배포

### Apps Script (처음 한 번, 또는 Code.gs가 바뀌었을 때)
1. 프로젝트의 `Code.gs` 내용을 **전부 지우고** `apps-script/Code.gs` 전체를 붙여넣은 뒤 저장(Ctrl+S). 채울 설정값은 없어.
2. 처음이면 **배포 → 새 배포** → 웹 앱 / 실행: **나** / 액세스: **모든 사용자** → `/exec` URL을 `index.html`의 `API_URL`에 넣어.
3. 이미 배포했으면 **배포 → 배포 관리 → 연필 → 버전: 새 버전 → 배포**. 이렇게 해야 URL이 유지돼. "새 배포"를 누르면 URL이 바뀌어.

### GitHub Pages
Settings → Pages → Branch `main` / `/(root)`.

## 사용
- 링크: `https://song-503.github.io/maum-sori/`
- 홈 화면에 추가: 아이폰은 Safari → 공유 → 홈 화면에 추가, 안드로이드는 Chrome → ⋮ → 홈 화면에 추가.
- 카카오톡 인앱 브라우저에서도 재생돼. 실패하면 "다른 브라우저로 열기" 버튼이 떠.
- 재생 전에 **무음 스위치를 꺼야 해.** iOS 17 미만은 무음 모드면 Web Audio 소리가 안 나.

## 개발 / 테스트
```bash
npm install   # acorn(ES5 문법 검사)
npm test      # Code.gs 빌드 → 서버(vm 목) + ES5 검사 + DSP 수치 검증 + Playwright E2E
npm run dev   # 로컬에서 실제 Code.gs(vm 목)로 실행
```
`index.html`을 고쳤으면 `npm run build`로 `apps-script/Code.gs`를 다시 만들어. Code.gs 안에 `/exec`를 직접 열었을 때 쓰는 화면 HTML이 들어 있어.

## 한도 (Code.gs `LIMITS`)
- 글자 수: 300자 / 20줄
- TTS 호출: 기기당 10분에 40회, 전체 10분에 1500회. 같은 문장은 6시간 캐시돼서 횟수에 안 들어가.
- 요청 본문: 5KB
