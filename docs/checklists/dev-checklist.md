# Wangbijib RMS — 개발 진행 체크리스트 (API · 전체 단계)

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 개발 진행 체크리스트  
**버전:** Draft 0.5  
**최근작성일:** 2026.12.04 11:45:54  
**상위 문서:** [README.md](../../README.md)

> 기능 단위로 "API 먼저 → 그 API를 쓰는 화면" 순서로 진행한다. 이 문서는 전체 단계와 `wangbijib-rms-api` 작업을 관리하며, 화면 작업은 각 레포의 체크리스트에서 관리한다.
> - 고객 예약 화면: [booking dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/main/docs/checklists/dev-checklist.md)
> - 관리자 콘솔: [console dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/main/docs/checklists/dev-checklist.md)
> - 외부 계정·인프라 세팅: [setup-checklist.md](setup-checklist.md)
>
> 브랜치 규칙: `main` 직접 push 금지. 작업 브랜치 → push → PR → `main` 머지.

---

## 단계 요약

| 단계 | 내용 | 레포 순서 |
|---|---|---|
| 0 | 뼈대 · 로컬 실행 · dev 서버 배포 경로 | api |
| 1 | 고객 예약 (보증금 없는 8인 이하) | api → booking |
| 2 | 관리자 로그인 · 예약 관리 | api → console |
| 3 | 알림 (Brevo 메일 · 텔레그램 · SSE) | api → console |
| 4 | 9인 이상 보증금 (PayPal) | api → booking → console |
| 5 | 운영 기능 (설정 · 템플릿 · 통계 · 감사 로그 · 백업) | api → console |
| 6 | 데이터 이관 · 운영 배포 · 전환 | 전체 |

---

## 0. 뼈대 · 로컬 실행 · dev 서버 배포 경로

- [x] Fastify + TypeScript 프로젝트 생성(Node 22, pnpm, `.nvmrc`), 디렉터리 구조·모듈 경계 ([backend-architecture.md](../architecture/backend-architecture.md) 3절)
- [x] 환경변수 로딩·검증(Zod, 미설정 시 부팅 실패, `PAYPAL_ENV=live` 비운영 차단, prod 필수 시크릿) (2.3절)
- [ ] `APP_ENV`별 Adapter DI 골격 — Port를 처음 쓰는 단계(1단계 Turnstile·Clock)에서 추가 (2.2절)
- [x] 공통 미들웨어: `DomainError`·표준 에러 Envelope, RequestContext, Pino PII 레닥션 (5.1·5.4절)
- [x] Drizzle 설정·DB 클라이언트·마이그레이션 실행기(`pnpm db:generate` / `db:migrate`), 지점·영업시간·공휴일·슬롯·텔레그램 채널 테이블 ([data-model.md](../architecture/data-model.md) 3.1절)
- [ ] 나머지 테이블은 쓰는 단계에서 추가 — 예약·멱등성(1단계), 관리자·권한·세션·감사 로그(2단계, `telegram_channels.updated_by` FK 포함), 알림 로그·outbox(3단계), 결제·webhook(4단계), 메일 템플릿(5단계)
- [x] 시드: 지점 9개(레거시 `branch` 시트의 ID·한국어명·주소·지도 링크 유지)·운영시간·슬롯 기본값, 텔레그램 채널(`seed/telegram-channels.local.json`, 비어 있는 값만 채움) — `pnpm db:seed`
- [x] `compose.local.yml`(로컬 PostgreSQL, `127.0.0.1`만 개방, `pnpm db:up`), 로컬 실행·마이그레이션·시드 확인
- [x] `GET /health` ([reservation-api.md](../api/reservation-api.md) 3절) — 실제 DB 연결 확인
- [x] `@fastify/swagger`로 `openapi.json` 생성, `pnpm openapi:export` / `openapi:check` (backend-architecture 7.1절)
- [x] 테스트 골격: Vitest (단위·`app.inject()`)
- [x] Testcontainers PostgreSQL 통합 테스트 — 시드 멱등성·제약 조건·health (7.2절)
- [x] `Dockerfile`(Node 22 alpine, 비루트 실행, HEALTHCHECK), `compose.dev.yml` / `compose.prod.yml`(리소스 제한·로그 로테이션), `deploy/caddy/Caddyfile.{dev,prod}` — 로컬에서 이미지로 migrate·seed·`/health` 확인(`docker compose -f compose.local.yml --profile app up --build`)
- [x] GitHub Actions 작성: `ci.yml`(PR: typecheck·test·openapi:check·docker build), `deploy.yml`(`dev`/`main` push: arm64 이미지 GHCR 푸시 → Tailscale OAuth client로 VM 접속 → compose·Caddyfile·`ops/` 동기화 → migrate → 롤아웃 → `/health` 실패 시 이전 태그로 롤백) ([infrastructure.md](../architecture/infrastructure.md) 7절)
- [x] 배포 사전 준비(setup-checklist 2절): Tailscale OAuth client(dev·prod 분리), 배포용 SSH 키(dev·prod 분리), GitHub Environments `dev`/`prod` 시크릿·변수, 배포 결과 텔레그램 알림(dev·prod 모두 테스트 채널) *(2026.12.04)*
- [x] 첫 dev 배포 수정: Postgres 헬스체크 대기(PR #5), `compose run`이 원격 스크립트 표준입력을 읽는 문제(PR #6)
- [x] dev 서버 `/opt/wangbijib/.env` 작성(`.env.example` 순서), 시드 실행(지점 9·영업시간 63·슬롯 522·채널 ID), `https://dev-api.<도메인>/health` 200 확인 *(2026.12.04)*
- [x] UptimeRobot dev `/health` Monitor 등록 (5분 간격, 이메일 알림, 웹 화면 오류로 API `newMonitor`로 등록) *(2026.12.04)* — prod는 첫 운영 배포 후

## 1. 고객 예약 (보증금 없는 8인 이하)

- [ ] `GET /public/branches` (4.1절)
- [ ] `POST /public/booking-session` — Turnstile 검증, `X-Booking-Session` 발급 (4.1.1절)
- [ ] `GET /public/branches/:slug/availability` — 슬롯·정원·마감·공휴일 반영 (4.2절)
- [ ] `POST /public/reservations` — Advisory Lock 동시성, 영문 이름 검증, 고객당 1건 제한 (4.3절)
- [ ] 관리 링크 HMAC 토큰, `GET /public/manage/:token` (4.5절)
- [ ] `PATCH /public/manage/:token` — 변경 마감·슬롯 재검증 (4.6절, 보증금 재승인은 4단계)
- [ ] `POST /public/manage/:token/cancel` — `Idempotency-Key` (4.8절, 1.5절)
- [ ] `POST /public/manage/resend-link`, `POST /public/manage/lookup` (4.9·4.10절)
- [ ] Rate Limiting (11절)
- [ ] `openapi.json` 갱신 → booking 1단계 착수

## 2. 관리자 로그인 · 예약 관리

- [ ] Google · Kakao OAuth(`state` 검증), 가입 승인 워크플로우, 세션 (5절)
- [ ] RBAC: `ADMIN` / `MANAGER` / `VIEWER`, 지점 권한 (5.2절, [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md))
- [ ] 예약 목록·검색·필터, 월·주·일 캘린더 (6절)
- [ ] 예약 상세·수정(`PATCH`, `allowOverbooking` + `reason`), 관리자 예약 생성
- [ ] 상태 변경(취소·노쇼 마킹·복구), 개인 읽음 상태(`reservation_reads`)
- [ ] 지점 이동(`POST /admin/reservations/:id/transfer`)
- [ ] 개인정보 마스킹
- [ ] `openapi.json` 갱신 → console 2단계 착수

## 3. 알림 (Brevo 메일 · 텔레그램 · SSE)

- [ ] `outbox_jobs` 및 배치 스케줄러 리더 락 (backend-architecture 6절)
- [ ] Brevo Adapter + `DevGuardEmailAdapter`, 예약 확정·변경·취소 메일 ([notification-and-template-policy.md](../policies/notification-and-template-policy.md))
- [ ] 텔레그램 Adapter + `DevGuardTelegramAdapter`, `BRANCH`·`HQ`·`ALERT` 발송, `telegram_logs`, 수동 재발송
- [ ] Brevo 바운스 Webhook (9절) — 배포 후 Brevo에 URL 등록 (setup-checklist)
- [ ] SSE `GET /admin/events` (backend-architecture 5.5절)

## 4. 9인 이상 보증금 (PayPal)

- [ ] PayPal Adapter (Orders v2 `AUTHORIZE`), 15분 TTL ([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md))
- [ ] `POST /public/reservations/:code/paypal/authorize` (4.4절)
- [ ] 재승인 `authorize-additional` — 증원·날짜 연기, `MAX(새 보증금, 현재 가승인액)`, 기존 건 `VOID_PENDING` → `VOIDED` (4.7절)
- [ ] 관리자 보증금 처리: Void · 매입 · 환불, `details.reason` (6.7·6.9절)
- [ ] 방문일 +3일 자동 Void 등 정기 배치 (backend-architecture 6.2절)
- [ ] PayPal Webhook + `webhook_events` 멱등성 (9절, 5.3절) — 배포 후 PayPal 앱에 URL 등록 (setup-checklist)

## 5. 운영 기능

- [ ] 지점·운영시간·슬롯 오버라이드 API (7절)
- [ ] 공휴일: 특일정보 API 동기화 배치·수동 동기화, 수동 공휴일 ([reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 4.1절)
- [ ] 메일 템플릿·바운스·사용자 관리·감사 로그·통계 API (8절)
- [ ] 텔레그램 채널 설정 API(`ADMIN`)
- [ ] 호스트 스크립트: `ops/backup-db.sh`, `ops/check-host.sh`, `ops/systemd/*` ([infrastructure.md](../architecture/infrastructure.md) 5.3절)

## 6. 데이터 이관 · 운영 배포 · 전환

- [ ] Google Sheets → PostgreSQL 1회 이관 스크립트, 드라이런 대조 리포트 ([data-model.md](../architecture/data-model.md) 8절)
- [ ] prod 서버 `/opt/wangbijib/.env` 작성, 시드, `main` 배포, 백업 타이머 확인
- [ ] 백업 복구 검증 (임시 컨테이너 복원)
- [ ] 전환 절차는 [setup-checklist.md](setup-checklist.md) 3절
