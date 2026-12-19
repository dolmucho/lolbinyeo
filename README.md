# 빈여의 내전서버

롤 내전(사용자 설정 게임) 기록을 모아 선수 등급, 라인별 점수, 팀 밸런스, 예상 승률, 내전 일정을 보여주는 사이트.

- 공개 주소: https://dolmucho.github.io/naejeon/ (GitHub Pages, 저장소 dolmucho/naejeon — 화면 파일만)
- API: https://naejeon-api.chodolmu.workers.dev (Cloudflare Workers + D1 `naejeon`) — PC 없이 24시간

## 구조
- `worker/` — **운영 서버.** 업로드 검증·라인 판정(`src/ingest.js`), 저장, 일정·신청(`src/index.js`). D1 스키마 `schema.sql`.
  무료 요금제 CPU 한도(요청당 10ms) 때문에 점수·팀짜기는 서버가 아니라 브라우저가 계산한다.
- `server/static/` — 웹 화면. `engine.js` = 점수·퍼포먼스·레이더·팀짜기 계산(브라우저), `app.js` = 화면.
  `api.json`(Pages에만 있음)이 API 주소를 가리킨다.
- `uploader/` — 롤 클라이언트(LCU)에서 내전 기록·솔랭 티어를 읽어 보내는 exe. 누가 돌려도 됨, 게임 ID로 중복 제거.
- `server/*.py` — 예전 FastAPI 서버(참고용, 운영 안 함). 현재 운영 계산과 저장은 브라우저의 `engine.js`와 Worker가 담당한다.
- `config.json` — `upload_token`, `admin_token`. Worker에는 같은 값이 secret(`UPLOAD_TOKEN`, `ADMIN_TOKEN`)으로 들어가 있다.

## 배포
```
cd worker
npx wrangler@4 deploy                     # API 배포
npx wrangler@4 d1 execute naejeon --remote --command "SELECT COUNT(*) FROM games"
```
화면 배포: `.venv\Scripts\python -c "import start_public as s; s.publish('https://naejeon-api.chodolmu.workers.dev')"`
(정적 파일을 data/pages로 복사 → dolmucho/naejeon에 push. 이름은 남았지만 터널은 더 안 씀.)

스키마 변경: `worker/migrations/*.sql`을 `d1 execute --remote --file`로 적용. 저장 항목을 늘렸으면 `python worker/reingest.py <API>`로 예전 게임을 원본(data/naejeon.db)에서 다시 채운다(이 PC에만 원본이 있음).

로컬 개발: `worker/.dev.vars`(토큰) + `npx wrangler@4 dev --local --port 8787`, 데이터는 `python worker/migrate.py http://127.0.0.1:8787`.

## 업로더 배포 (멤버 전원)
- 다운로드: https://github.com/dolmucho/naejeon/releases/latest/download/naejeon-uploader.exe (토큰 없음, 공개 OK)
- 처음 켜면 업로드 토큰을 물어본다 → `config.json`의 `upload_token`을 디스코드 등 비공개로 전달. 이후엔 그냥 켜면 됨.
- 새 버전 배포: `uploader.py`의 `VERSION` 올림 → pyinstaller 빌드 → `gh release create uploader-vX.Y ...` → Pages publish(`api.json`에 버전이 실려 구버전 창에 안내가 뜸).
- 2.4부터 자동 확인 없음: 켤 때 한 번 + 창에서 엔터를 누를 때만 확인·전송(새 멤버 조회·솔랭 갱신 포함). 클라이언트 최근 100판 안의 놓친 내전도 따라잡음. 원본(gzip+base64)을 같이 보내 서버 `raws`에 보관.
- 사이트는 브라우저(localStorage)에 저장된 데이터를 먼저 띄우고, 접속할 때(열어 둔 탭으로 1분 넘어 돌아올 때 포함) 최신 데이터를 뒤에서 받아 교체한다. 그 외에는 내 수정 때만 다시 받고, 주기적 폴링은 없다.
- **2.0 이전 exe는 Worker에 못 올린다** (Cloudflare 1010).

업로드 조건: 사용자 설정 게임 · 소환사의 협곡 · 사람 10명 · 10분 이상.
**10명 전원이 등록 멤버**(실계정, 또는 선수 추가로 넣어 둔 같은 Riot ID)일 때만 저장하고, 아니면 거절한다. 업로더는 거절된 판을 다시 보내지 않으니 새 멤버는 판 전에 선수 추가로 등록한다.
항목을 늘린 뒤 예전 판 다시 채우기: `python worker/reingest.py <API>` (서버 원본 사용).

## 계산 방식
- **라인**: 클라이언트의 lane 값은 부정확해서 쓰지 않음. 강타 보유자 = 정글, 나머지는 2~10분 위치로 탑/미드/바텀 판정, 바텀 중 10분 CS 많은 쪽 = 원딜. 틀리면 내전 기록 탭에서 관리자가 수정.
- **포지션**: 선수 상세에서 주 포지션 한 개, 부·비선호 포지션 여러 개를 직접 선택한다. 선택하지 않은 항목은 미설정으로 둔다.
- **점수**: 시작 점수 = 솔랭 티어 환산(없으면 지난 시즌, 그것도 없으면 1500) + 라인 보정(주 0 / 각 부 -100 / 그 외 -250). 주·부 포지션 미설정 시 전 라인 보정은 0이다. 이후 내전 결과로 라인별 Elo 갱신(K 40→28→20). 변화폭은 그 판 퍼포먼스로 조절: 이기면 ×(1+(퍼포−50)/100), 지면 ×(1−(퍼포−50)/100), 0.6~1.4배로 제한.
- **퍼포먼스**: 같은 라인 내전 기록 대비 z-점수 평균, 50 = 그룹 평균. 라인별로 보는 지표가 다름(`engine.js` PERF_METRICS).
- **등급**: 최고 라인 점수의 고정 기준선 — S 1900+(에메랄드2) / A 1650+(플래3) / B 1450+(골드3) / C 1200+(실버4) / D. 예전엔 그룹 평균·표준편차 기준이라 남의 결과·새 멤버에 등급이 흔들려서 2026-12-05 고정으로 바꿈. 그룹 실력이 한쪽으로 몰리면 기준선만 조정.
- **팀짜기**: 126개 분할의 라인 배정을 비교한다. 수동 고정을 최대한 지키고 비선호 배정 인원을 최소화한다. 그다음 예상 승률의 50% 차이와 포지션 벌점(주 0, 부 3, 그 외 12)을 합쳐 비교한다. 주·부 포지션 미설정 시 비선호 외 벌점은 0이다.
- **드래프트**(팀짜기 탭, 서버 없이 브라우저만): 10명 중 팀장 2명 → 블루/레드·선픽 → 선픽 1명, 이후 2명씩 번갈아, 마지막 1명. 결과 링크 `#/draft/<선픽 b|r>~<블루팀장>~<레드팀장>~<픽 8명>`로 공유, 결과는 팀만 보여주고 포지션은 정하지 않음 → **포지션 추천** 버튼을 누르면 각 팀 안에서 최적 라인(비주력 벌점 최소, 같으면 평균 점수 높은 쪽)과 예상 승률(`Engine.evalSplit`).
- **내전 일정**: 달력에서 누구나 롤 클라이언트에서 내전을 시작할 시각을 정해 일정을 연다. 예정 시각부터 진행 중으로 표시한다. 종료 전까지 신청 순으로 10명이 확정되고, 빈자리가 나면 대기 1순위가 자동 승격된다. 관리자가 종료 버튼을 누르거나 시작 시각부터 24시간이 지나면 종료된다. 10명이 차면 카드에 자동 팀 3안을 표시하고, 관리자가 확정한 팀은 참가자가 바뀔 때까지 유지한다.
