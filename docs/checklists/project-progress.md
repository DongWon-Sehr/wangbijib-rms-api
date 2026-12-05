# Wangbijib RMS — 프로젝트 통합 진행 현황

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 통합 진행 현황 (3개 레포)  
**버전:** Draft 0.19  
**최근작성일:** 2026.12.05 16:46:50  
**상위 문서:** [README.md](../../README.md)

> 세 레포(`wangbijib-rms-api` · `wangbijib-rms-booking` · `wangbijib-rms-console`)의 단계별 진행·배포 환경·외부 세팅을 한 장으로 본다. 세부 작업은 각 체크리스트에서 관리하고, 이 문서는 단계가 끝나거나 환경이 바뀔 때 함께 갱신한다.
> - API·전체 단계 세부: [dev-checklist.md](dev-checklist.md) ("현재 상태 및 인수인계" 절 포함)
> - 고객 예약 화면: [booking dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/dev/docs/checklists/dev-checklist.md)
> - 관리자 콘솔: [console dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/dev/docs/checklists/dev-checklist.md)
> - 외부 계정·인프라 세팅: [setup-checklist.md](setup-checklist.md)

**레포(저장소)별 역할**

| 이름 | 무엇인가 | 사용자 | 주소 (운영) |
|---|---|---|---|
| **api** (`wangbijib-rms-api`) | 예약·보증금·알림을 처리하고 데이터를 저장하는 **서버**. 아래 두 화면이 모두 이 서버를 통해 동작한다 | (화면 뒤에서 동작) | `api.<도메인>` |
| **booking** (`wangbijib-rms-booking`) | 고객이 지점·날짜·인원을 골라 **예약하고, 예약을 조회·변경·취소하는 화면** (현재 Elfsight 예약 폼을 대체) | 고객 | `booking.<도메인>` |
| **console** (`wangbijib-rms-console`) | 직원이 **예약을 확인·관리하고 지점·슬롯·알림 등을 설정하는 관리자 화면** (현재 구글 시트 기반 어드민을 대체) | 매장·본사 직원 | `admin.<도메인>` |

**진행률 (2026.12.05 코드 점검 기준)**

| 구분 | 진행률 | 완료 / 전체 |
|---|---|:---:|
| **전체 개발** | `██████░░░░` 60% | 12 / 20 |
| api (서버) | `████████░░` 75% | 6 / 8 |
| booking (고객 예약 화면) | `████░░░░░░` 40% | 2 / 5 |
| console (관리자 화면) | `██████░░░░` 57% | 4 / 7 |
| 외부 세팅 (계정·서버·키) | `███████░░░` 69% | 5.5 / 8 |

- **계산 방법:** 개발은 1절 표에서 각 레포가 해야 하는 단계 칸(➖ 제외)을 1로 세고 ✅ 칸 수를 나눈 값이다. 외부 세팅은 3절 표의 영역별로 ✅ = 1, 🔄 = 0.5로 센다.
- **참고:** 단계마다 작업량이 달라 실제 소요 시간과 비례하지 않는다. 0단계(뼈대·배포)는 작고, 1·4단계(예약·보증금)가 가장 크다.

상태 표기: ✅ 완료 · 🔄 진행 중 · ⬜ 대기 · ➖ 해당 없음

---

## 1. 단계별 진행 현황

| 단계 | 내용 | api | booking | console | 비고 |
|---|---|:---:|:---:|:---:|---|
| 0 | 뼈대 · 로컬 실행 · 배포 경로 | ✅ | ✅ | ✅ | api·booking·console 모두 `dev` 자동 배포 완료 (`dev-api` · `dev-booking` · `dev-admin`) |
| 1 | 고객 예약 (보증금 없는 8인 이하) | ✅ | 🔄 | ➖ | api 2026.12.04 완료. booking은 관리 링크 직접 진입(새 탭·메일 링크) 시 가짜 Turnstile로 슬롯 조회 `422 TURNSTILE_FAILED` — 8인 이하도 영향 |
| 2 | 관리자 로그인 · 예약 관리 | ✅ | ➖ | ✅ | api·console 2026.12.05 완료 |
| 3 | 알림 (Brevo 메일 · 텔레그램 · SSE) | ✅ | ➖ | 🔄 | 관리자 생성·수정·취소·노쇼·지점 이동 메일·텔레그램 연동 완료. 텔레그램 `예약 상세보기`가 `/reservations/<id>`로 열리므로 `console` 딥링크 라우트 필요 |
| 4 | 9인 이상 보증금 (PayPal) | 🔄 | 🔄 | 🔄 | `dev` Sandbox 가승인·Void 검증 완료. `api` 관리자 매입·환불·`depositAction`·지점 이동 가승인 이전 완료(Fake 어댑터 검증, Sandbox 매입·환불 실검증 남음). `api` 9인+ 셀프 수정·보증금 셀프 취소 완료. 남음: `console` 보증금 API `Idempotency-Key` 필수 반영 · `booking` 증원 모달 · `console` 위약금 `depositAction` UI, `409 REAUTHORIZATION_REQUIRED` 처리, 환불 UI(서버 매입 의존) |
| 5 | 운영 기능 (설정 · 템플릿 · 통계 · 감사 로그 · 백업) | ✅ | ➖ | ✅ | api·console 2026.12.05 완료 (호스트 백업·점검 스크립트는 6단계로 이동) |
| 6 | 데이터 이관 · 운영 배포 · 전환 | 🔄 | ⬜ | ⬜ | api 호스트 스크립트(백업·복구 검증·호스트 점검·systemd)·레거시 이관 스크립트(합성 CSV 검증) 작성 완료 — 서버 타이머 설치·R2 실업로드·실제 CSV 이관은 prod 배포 시 |
| 공통 | 보안 취약점 점검 (의존성·시크릿·인증·권한·헤더·인프라) | ✅ | ✅ | ✅ | 2026.12.05 기준선·2차 점검 완료 — High·Medium 수정, 잔여 Low는 위험 수용(근거는 [dev-checklist.md](dev-checklist.md) "보안 점검 결과") |

## 2. 배포 환경 현황

| 환경 | 대상 | 상태 | 배포 방식 |
|---|---|:---:|---|
| api dev 서버 | `https://dev-api.<도메인>` | ✅ 운영 중 | `dev` 머지 시 GitHub Actions 자동 배포, 결과 테스트 채널 알림(`[Github]`) |
| api prod 서버 | `https://api.<도메인>` | ⬜ 배포 전 | `main` 머지(릴리스 PR) 시 자동 배포 — 서버 `.env`·시드 준비 필요 |
| booking dev / prod | `dev-booking.` / `booking.` | 🔄 dev 운영 중 | GitHub Actions → Cloudflare Pages (`dev` 자동 배포 완료, `main`은 6단계) |
| console dev / prod | `dev-admin.` / `admin.` | 🔄 dev 배포 완료 (DNS 대기) | GitHub Actions → Cloudflare Pages (`dev` 배포 완료, DNS `dev-console.` → `dev-admin.` 변경 대기) |
| 외부 감시 | UptimeRobot `/health` | 🔄 dev만 | prod는 첫 운영 배포 후 등록 |

## 3. 외부 세팅 요약

세부 항목과 완료 기록은 [setup-checklist.md](setup-checklist.md)에 있다.

| 영역 | 상태 | 남은 일 |
|---|:---:|---|
| OCI 서버 2대 · Tailscale · 방화벽 · DNS(`api.`·`dev-api.`) | ✅ | prod 서버 `.env`·시드 파일 |
| GitHub (브랜치 규칙 · Environments · 배포 시크릿) | ✅ | — |
| Brevo · Google · Kakao · Turnstile · 텔레그램 · 공휴일 API 키 | ✅ | dev 바운스 Webhook 완료, prod Webhook 대기 |
| PayPal | 🔄 | Sandbox Webhook·`VITE_PAYPAL_CLIENT_ID` 완료, Live Webhook(6단계) 대기 |
| Cloudflare R2 · age 백업 키 | ✅ | 백업 스크립트 작성 완료, prod `.env` 입력·타이머 설치·실업로드·복구 검증(6단계) |
| Cloudflare Pages · DNS(`booking.`·`admin.` 등) | 🔄 | `dev-booking.` 완료, `dev-admin.` DNS CNAME 수정 및 운영 도메인 대기 |
| UptimeRobot | 🔄 | prod 감시, 텔레그램 연동(선택) |
| 운영 정책 · 약관 · 전환 준비 | ⬜ | setup-checklist 3절 |

## 4. 주요 이정표

| 이정표 | 상태 | 날짜 |
|---|:---:|---|
| 설계 문서 확정 · 3개 레포 브랜치 규칙(`dev`·`main` PR 전용) | ✅ | 2026.12.04 |
| API 0단계 · dev 서버 첫 자동 배포 | ✅ | 2026.12.04 |
| API 1단계 (고객 예약 API) | ✅ | 2026.12.04 |
| booking 1단계 (고객 예약 웹 · 셀프 관리) | 🔄 | 2026.12.05 배포 (관리 링크 직접 진입 Turnstile 수정 잔여) |
| booking dev 첫 배포 (Cloudflare Pages) | ✅ | 2026.12.05 |
| API 2단계 (관리자 로그인 · 예약 관리 API) | ✅ | 2026.12.05 |
| console dev 첫 배포 (Cloudflare Pages) | ✅ | 2026.12.05 |
| console 3·5단계 · API 5단계 완료 (`dev`) — API 3·4단계는 관리자 알림·매입 잔여 | 🔄 | 2026.12.05 |
| prod 첫 릴리스 (`dev` → `main`) | ⬜ | |
| 레거시 데이터 이관 · 오픈(Elfsight 교체) | ⬜ | |

## 5. 갱신 규칙

- 단계가 끝나거나 배포 환경·외부 세팅 상태가 바뀌면 해당 레포 체크리스트와 이 문서를 같은 PR에서 갱신한다. 상단 진행률(막대·퍼센트·기준일)도 함께 다시 계산한다.
- 날짜는 완료한 날(KST)을 적는다. 진행 중 단계는 🔄로 바꾸고 비고에 현재 작업을 한 줄로 적는다.
