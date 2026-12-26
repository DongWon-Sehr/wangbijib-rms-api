# Wangbijib RMS — 알림 및 이메일 템플릿 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**문서버전:** Draft 0.63
**최근작성일:** 2026.12.26 18:43:02
**적용 범위:** 트랜잭션 이메일 발송·바운스 처리, 매장 텔레그램 알림, 메일 템플릿 관리 (`wangbijib-rms-api`, `wangbijib-rms-console`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

## 1. 목적 및 채널 아키텍처 (Port / Adapter)

본 문서는 고객 이메일(Brevo)과 매장 직원 텔레그램 알림의 발송 기준, 비롤백·재발송 규약, 메일 템플릿(DB 시드 + 콘솔 수정 자동 메일, DB 수동 템플릿, 언어 개념 없음) 및 보안(XSS 방지), 이메일 오타 감지 및 바운스 복구, 비운영(`local`/`dev`) 오발송 차단 가드레일을 정의한다.

### 1.1 사용 제공사 및 추상화 경계

| 채널 | 제공사 | 백엔드 포트(Interface) | 어댑터 구현체 | 발신 / 수신 기준 |
|---|---|---|---|---|
| **고객 이메일** | **Brevo** (Transactional Email API) | `EmailProviderPort` | `BrevoEmailAdapter` (운영)<br>`DevGuardEmailAdapter` (로컬/개발 차단) | `From`: `Wangbijib Reservation <noreply@wangbijib-restaurant.com>`<br>`Reply-To`: `wangbijib@gmail.com` (DKIM·DMARC 필수 — DMARC 정렬은 Brevo DKIM 으로 충족, `_dmarc` `p=quarantine; pct=100`(2026.12.18 강화). SPF `v=spf1 include:spf.brevo.com ~all` 도 2026.12.18 추가) |
| **매장 알림** | **Telegram Bot API** (`sendMessage`) | `TelegramNotifierPort` | `TelegramBotAdapter` (운영)<br>`DevGuardTelegramAdapter` (로컬/개발 강제 리다이렉트) | 지점 채널(`branches.telegram_chat_id`) + 통합 예약알림(`telegram_channels.HQ`) + 시스템알림(`telegram_channels.ALERT`) + DEV 채널(`TELEGRAM_CHAT_ID_TEST`, 기술 경보) — 채널별 용도는 1.2절<br>*(지점 채널 미설정 시 예약 이벤트는 예약 채널 단독 발송)*<br>*(지점·통합 예약알림·시스템알림 chat ID는 DB(`telegram_channels`·`branches.telegram_chat_id`)가 단일 기준이며 환경변수로 두지 않는다(DEV 채널만 환경변수). 초기값은 gitignore 대상 시드 파일 `seed/telegram-channels.local.json`에서 DB 값이 `NULL`일 때만 적재하고, 이후 변경·조회는 `ADMIN` 전용 콘솔 설정에서 수행 — [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md) 2.1절)* |

> 도메인 서비스는 `EmailProviderPort`와 `TelegramNotifierPort` 인터페이스만 의존하므로, 향후 이메일 발송량 증가로 AWS SES 등으로 교체하더라도 비즈니스 로직을 변경하지 않는다.

### 1.2 텔레그램 채널 구분 (지점 / 통합 예약알림 / 시스템알림 / DEV)

채널 분리 원칙(2026.12.18 확정, v1.2.0): **예약 카드에 반영되는 일** 은 지점·통합 예약알림, **관리자가 처리할 운영 알림** 은 시스템알림, **슈퍼 관리자(개발자)만 보는 기술 알림** 은 DEV 채널로 보낸다. 콘솔 설정 화면 이름은 `HQ` = "통합 예약알림", `ALERT` = "시스템알림" 이다(콘솔 별도 변경).

| 채널 | 설정 위치 | `telegram_logs.target_type` | 수신 내용 |
|---|---|:---:|---|
| **지점 채널** | DB `branches.telegram_chat_id` (지점별, `ADMIN` 전용 조회·수정, 미설정 시 생략) | `BRANCH` | 해당 지점의 예약 이벤트(생성·변경·취소)와 예약금 결과(해제·매입·환불·매입 거절·가승인 실패) |
| **통합 예약알림** | DB `telegram_channels.code = 'HQ'` (`ADMIN` 전용 조회·수정) | `HQ` | 전 지점의 위 지점 채널 내용 |
| **시스템알림** | DB `telegram_channels.code = 'ALERT'` (`ADMIN` 전용 조회·수정) | `ALERT` | 관리자가 처리할 운영 알림. 제목 `[어드민]`·`[예약]` (아래 "알림 제목 규칙") |
| **DEV 채널** | 서버 환경변수 `TELEGRAM_CHAT_ID_TEST` (운영·dev 서버 모두 설정됨 — 2026.12.18 사용자 확인) | `DEV` | 개발·인프라 기술 알림. 제목 `[서버]`·`[배치]`·`[예약]`·`[배포]`, 운영 서버 발송분은 앞에 `[PROD] ` |

- **알림 제목 규칙 (2026.12.18 확정, v1.2.0):** 지점·통합 예약알림의 예약 메시지를 뺀 모든 텔레그램 알림은 첫 줄을 `[분류] 대상 - 상태` 로 쓴다(예전 `[업무]`·`[시스템]`·`[Github]` 대체). 환경 접두어(`[PROD]`·`[DEV]`·`[LOCAL]`)는 맨 앞에 그대로 붙는다. 이모지는 예약 메시지의 기존 이모지와 배포 결과 ✅/❌ 만 쓴다.

  | 분류 | 쓰는 곳 | 제목 (이벤트) |
  |---|---|---|
  | `[예약]` | 예약방 밖으로 나가는 예약·예약금 알림 | `[예약] 고객 메일 - 반송` (`EMAIL_BOUNCED`), `[예약] 예약금 - 지연 승인 자동 해제` (`PAYMENT_EXPIRED_VOIDED`), `[예약] 예약금 - 가승인 미확정 (상태)` (`PAYMENT_AUTH_NOT_HELD`), `[예약] 예약금 - PG·DB 불일치 (작업 종류)` (`PG_DB_MISMATCH`), `[예약] 예약금 - PayPal 가승인 만료` / `[예약] 예약금 - Stripe 가승인 만료` (`PAYMENT_AUTH_EXPIRED`, 결제사 이름 그대로) |
  | `[어드민]` | 콘솔 관리자 계정 | `[어드민] 가입 신청 - 승인대기` (`USER_SIGNUP_PENDING`), `[어드민] 가입 신청 - 7일째 승인대기 (N명)` (`USER_PENDING_REMINDER`), `[어드민] 가입 신청 - 승인` (`USER_APPROVED`), `[어드민] 가입 신청 - 거절` (`USER_REJECTED`) |
  | `[서버]` | API 서버·호스트·DB 백업·설정 경고 | `[서버] API - 시작` / `[서버] API - 종료` (`SERVER_STARTED`·`SERVER_STOPPED`), `[서버] 설정 경고 - 결제 테스트 이메일` (`PAYMENT_TEST_EMAILS_IN_PROD`, 설명은 본문 줄), `[서버] 호스트 - 경고` / `[서버] 호스트 점검 - 스크립트 오류 (종료 코드 N)` (`ops/check-host.sh`), `[서버] DB 백업 - 실패 (단계: …, 종료 코드 N)` (`ops/backup-db.sh`) |
  | `[배치]` | 자동 작업 실패 | `[배치] 자동 작업 - 실패` (`BATCH_JOB_FAILED`, 본문 `작업:`·`사유:`), `[배치] 알림 발송 작업 - 최종 실패` (`OUTBOX_JOB_DEAD`) |
  | `[배포]` | GitHub Actions 배포 결과 | `[PROD] ✅ [배포] API - 성공` / `[PROD] ❌ [배포] API - 실패 (롤백 확인 필요)` (dev 는 `[DEV]`, 1.3절) |

  호스트 스크립트는 같은 `.env` 의 `APP_ENV` 로 `[PROD] `(prod)·`[DEV] `(dev) 를 붙인다(그 외 값·미설정은 접두어 없음).
- **예약 메시지 지점 표기 (2026.12.18 확정):** 지점·통합 예약알림의 예약 메시지는 분류 태그 없이 `{이모지} [{지점}] {제목}` 을 유지한다. `{지점}` 은 한글 지점명에서 앞의 "왕비집 명동" 을 떼고(왕비집 명동본점 → 본점, 왕비집 명동중앙점 → 중앙점, 왕비집 명동2호점 → 2호점), 그 밖에는 "왕비집" 만 뗀다(왕비집 육호점 → 육호점, 왕비집 종로점 → 종로점, 한식왕비집 중앙점 → 한식 중앙점, 한식왕비집 을지로점 → 한식 을지로점, 한식왕비집 명동점 → 한식 명동점). 예외로 왕비집 시청무교점은 시청점으로 줄인다(2026.12.24 오너 결정). 공백은 정리하고, 남는 글자가 없으면 전체 이름을 쓴다(`shortBranchName`). 텔레그램 예약 메시지와 웹앱 푸시 알림 제목이 같은 표기를 쓴다.
- **시스템알림 (`ALERT`, `sendSystemAlertTelegram`):** 관리자 가입 승인 대기(`USER_SIGNUP_PENDING`), 가입 대기 7일 경과 리마인더(`USER_PENDING_REMINDER`, 계정당 1회), 관리자 가입 승인 완료(`USER_APPROVED`)·거절(`USER_REJECTED`) (v1.2.0 신규), 고객 메일 반송(`EMAIL_BOUNCED`), 지연 승인 가승인 자동 해제(`PAYMENT_EXPIRED_VOIDED`), 예약금 가승인 상태 이상(`PAYMENT_AUTH_NOT_HELD`, 예약 미확정이라 지점 알림이 나가지 않음).
  - 가입 승인 대기·7일 경과 리마인더는 HTML 모드로 보내고(이름·이메일 이스케이프), 마지막 줄에 콘솔 승인 페이지 링크 `승인 페이지 열기`(`{CONSOLE_ORIGIN}/settings?tab=users&status=PENDING` — 콘솔이 `status`를 읽어 승인 대기 목록을 연다)를 단다. `CONSOLE_ORIGIN`이 `https://`가 아니면(로컬 등) 링크 대신 "콘솔 설정 > 사용자에서 승인·거절해 주세요." 문구를 쓴다.
  - 가입 승인 완료·거절은 `POST /admin/users/:id/approve`·`/reject` 성공 직후 HTML 모드(본문 이스케이프)로 1건 보낸다. 승인: `[어드민] 가입 신청 - 승인` / 이름 / 이메일 / 역할 / 지점(`ADMIN` 은 `전체`) / 처리자. 거절: `[어드민] 가입 신청 - 거절` / 이름 / 이메일 / 사유 / 처리자. 이메일은 가입 승인 대기 알림과 같이 마스킹하지 않는다(`ADMIN` 전용 채널). 재개(`reopen`)·비활성화(`PATCH`)는 알림 없음.
  - 예약에 연결된 경보(`PAYMENT_EXPIRED_VOIDED`, `PAYMENT_AUTH_NOT_HELD`, `EMAIL_BOUNCED`, DEV 의 `PG_DB_MISMATCH`)는 HTML 모드(본문 이스케이프)로 보내고 마지막 줄에 콘솔 예약 상세 링크를 단다(링크 규칙은 2장 "예약 텔레그램 메시지 포맷"의 `consoleLinkLine`과 같음, outbox 의존성 `consoleOrigin` 사용).
- **지점 + 통합 예약알림으로 옮긴 예약금 알림 (v1.2.0, 시스템알림 발송 없음):** 예약 텔레그램 형식(2장)으로 지점 채널과 통합 예약알림에 보낸다(outbox `TELEGRAM_SEND`).
  - 예약금 매입 거절(`CAPTURE_DECLINED`, outbox 매입·`PAYMENT.CAPTURE.DENIED` Webhook 공통): 제목 `⚠️ [지점] 예약금 매입 거절`, 추가 줄 "카드사가 매입을 거절해 $X USD 를 청구하지 못했습니다. 재청구할 수 없습니다." 고객 메일 없음.
  - 예약금 환불 완료(`DEPOSIT_REFUNDED`): 기존 `예약금 환불` 메시지를 지점만이 아니라 통합 예약알림에도 보낸다(고객 메일 `DEPOSIT_REFUNDED` 그대로). 시스템알림 사본은 없앴다.
  - 저장 카드 가승인 재시도 중단(`SAVED_CARD_HOLD_STOPPED`): 402 거절과 같은 제목 `⚠️ [지점] 예약금 가승인 실패`, 추가 줄 "결제사 오류로 가승인을 하지 못했습니다. 자동 취소되지 않으니 고객에게 연락해 주세요." 고객 메일 없음. 결제사 원문 오류는 결제 행 `raw_payload` 에만 남긴다.
- **DEV 채널 (`DEV`, `sendDevAlertTelegram`):** outbox 작업 `DEAD`(`OUTBOX_JOB_DEAD`), PG-DB 불일치(`PG_DB_MISMATCH`), 운영 결제 테스트 이메일 설정(`PAYMENT_TEST_EMAILS_IN_PROD`), API 서버 시작·종료(`SERVER_STARTED`·`SERVER_STOPPED` — 환경·버전 표시, `APP_ENV=local` 은 보내지 않음(`dev`·`prod` 만), 배포·재시작마다 1쌍, 크래시·OOM 종료는 종료 알림 없이 재시작 경고와 시작 알림만), 배치 실패(`BATCH_JOB_FAILED` — 공휴일 동기화 실패도 이 경보로 나가며 작업별 1시간에 1건으로 제한, 사유 300자, 오류 메시지가 비면 오류 코드·첫 내부 오류·오류 이름으로 대신해 사유가 빈칸이 되지 않음), PayPal 가승인 만료(`PAYMENT_AUTH_EXPIRED`, `PAYMENT.AUTHORIZATION.EXPIRED` Webhook — 날짜 연기 재가승인 규칙상 정상 흐름에서는 발생하지 않는 이상 상황), 호스트 스크립트 경보(일일 백업 실패, 디스크 사용률·컨테이너 비정상 재시작).
  - **`[PROD]` 접두어:** 운영 서버(`APP_ENV=prod`)는 DEV 채널 메시지 앞에 `[PROD] ` 를 붙인다(`[PROD] [서버] API - 시작`). `dev` 서버는 `DevGuardTelegramAdapter` 가 모든 메시지를 같은 채널로 보내며 `[DEV] ` 를 붙이므로 따로 붙이지 않는다(접두어 중복 없음).
  - **폴백:** `TELEGRAM_CHAT_ID_TEST` 가 비어 있으면 DEV 경보를 시스템알림(`ALERT`, 아래 폴백 포함) 경로로 보낸다(경보 유실 없음, 이때 `target_type = 'ALERT'`).
- **시스템알림 폴백:** `ALERT`의 `chat_id`가 `NULL`이면 시스템알림 메시지를 태그를 유지한 채 통합 예약알림(`HQ`)으로 발송한다(경보 유실 없음, `telegram_logs.target_type`은 `ALERT` 유지).
- **`HQ` 미설정:** `HQ`의 `chat_id`가 `NULL`이면 통합 예약알림 발송(및 `ALERT` 폴백 발송)을 로그 없이 생략하며(outbox 작업·`telegram_logs` 미생성), 콘솔이 `ADMIN`에게 "텔레그램 채널 미설정" 배너를 표시한다. 서버 기동은 막지 않는다.
- **인프라 스크립트 경보:** 백업 실패·디스크·컨테이너 재시작 등 호스트 스크립트 경보는 API를 거치지 않고 Bot API로 직접 발송한다(제목은 위 "알림 제목 규칙" 의 `[서버]`). 호스트 스크립트는 DB를 읽지 않으므로 서버 환경 파일(`<배포 경로>/.env`)의 `TELEGRAM_CHAT_ID_TEST`(DEV 채널)를 쓰고, 비어 있으면 `TELEGRAM_CHAT_ID_ALERT`(DB `ALERT` 사본)를 쓴다. 둘 다 비면 표준 오류에만 기록한다([infrastructure.md](../architecture/infrastructure.md) 4.6·5.3절). 메시지의 `호스트:` 줄로 운영·dev 를 구분한다.
- **`local` / `dev`:** 모든 채널을 `DevGuardTelegramAdapter`가 `TELEGRAM_CHAT_ID_TEST`로 강제 리다이렉트한다(6절).

### 1.3 테스트 채널(개발 알림 채널) 메시지 포맷

`TELEGRAM_CHAT_ID_TEST` 채널(DEV 채널)은 여러 출처의 알림을 함께 받는 개발자용 채널이다(매장·본사 직원 채널과 분리, 운영 서버의 기술 경보도 `[PROD]` 접두어로 받음 — 1.2절). 출처를 첫 글자에서 바로 구분하도록 외부 출처(GitHub 배포) 메시지도 위 "알림 제목 규칙" 을 따르고, API 앱 알림은 원본 메시지에 `[DEV]`(`dev` 서버)·`[LOCAL]`(로컬 실행) 접두어만 붙인다.

```text
[환경] 상태이모지 [분류] 대상 - 상태    (상태이모지는 배포 결과만)
항목: 값
항목: 값
링크(있으면 마지막 줄)
```

| 출처 태그 | 보내는 곳 | 대상·요약 예시 |
|---|---|---|
| `[배포]` | GitHub Actions `deploy.yml`의 `notify` 작업 (dev·prod 배포 결과) | `[DEV] ✅ [배포] API - 성공` / `[PROD] ❌ [배포] API - 실패 (롤백 확인 필요)` (예전 `[Github] ✅ API dev 배포 성공`) + PR 제목 `(#번호)`(`#번호`에만 PR 링크, 괄호 제외) · `실행자: <계정> · <SHA>` · `실행 로그 보기` 링크 ([infrastructure.md](../architecture/infrastructure.md) 7.1절) |
| `[UptimeRobot]` | 텔레그램으로 보내지 않음 (`/health` 다운·복구) | UptimeRobot 텔레그램 연동은 유료(Solo 이상)라 연결하지 않는다(사용자 결정 2026.12.18). 다운·복구 알림은 UptimeRobot 이메일 + 앱 푸시로만 받는다(세팅 체크리스트) |
| `[DEV]` / `[LOCAL]` | API 앱의 `DevGuardTelegramAdapter`가 `dev` 서버(`[DEV]`)·로컬 실행(`APP_ENV=local`, `[LOCAL]`)에서 가로챈 앱 알림 (예약·예약금 메시지, `[예약]`·`[어드민]`·`[서버]`·`[배치]` 알림) | 운영과 같은 원본 메시지 앞에 환경 접두어(`[DEV] ` 또는 `[LOCAL] `)만 붙인다(이미 그 접두어로 시작하면 그대로). 로컬 경보를 dev 서버 경보로 오인하지 않도록 둘을 구분한다. 원래 대상 채널(`BRANCH`/`HQ`/`ALERT`)·환경 줄은 붙이지 않으므로 원래 대상은 `telegram_logs.target_type`으로 확인한다. 위 공통 형식(상태 이모지 줄)으로 감싸지 않는다 |
| `[PROD]` | 운영 서버(`APP_ENV=prod`)가 DEV 채널로 직접 보내는 기술 경보(`[서버]`·`[배치]`·`[예약]`, 1.2절) | 원본 메시지 앞에 `[PROD] ` 만 붙인다(`sendDevAlertTelegram`). 원래 대상은 `telegram_logs.target_type = 'DEV'` |

- **상태 이모지:** 배포 결과의 `✅` 성공, `❌` 실패만 쓴다(2026.12.18, 그 밖의 알림은 이모지 없이 분류 태그로 구분).
- **운영 채널과의 관계:** 분류 태그(`[어드민]`·`[예약]`·`[서버]`·`[배치]`)는 그대로 두고, 테스트 채널에서는 `[DEV] [어드민] 가입 신청 - 승인대기`(로컬은 `[LOCAL] …`)처럼 접두어 뒤에 그대로 보인다.
- **배포 알림:** 운영 채널로 보내지 않고 `dev`·`prod` 모두 테스트 채널로 보낸다(GitHub Environments `TELEGRAM_DEPLOY_CHAT_ID`, [infrastructure.md](../architecture/infrastructure.md) 7.1절).

---

## 2. 이벤트별 알림 발송 매트릭스

| 이벤트 | 고객 이메일 (Brevo) | 지점 텔레그램 | 통합 예약알림 (`HQ`) | 시스템알림 (`ALERT`) | 자동 메일 템플릿 코드 / 비고 |
|---|:---:|:---:|:---:|:---:|---|
| **신규 예약 확정 (예약금 비대상 — 기본 1~4인, 2026.12.26 전 1~8인)** | **발송** | **발송** | **발송** | 미발송 | `BOOKING_CONFIRMED` (관리 링크 포함) |
| **관리자 수동 예약 생성** (`POST /admin/reservations`) | **발송** | **발송** | **발송** | 미발송 | `BOOKING_CONFIRMED` (관리 링크 포함). 예약금 대상 인원(기본 5인 이상, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 2.1절)이면 `DEPOSIT_REQUESTED` 예약금 결제 요청 메일도 발송(v1.3.0 9인 이상, 2026.12.26 부터 구간표 기준, 결제 기한 요청 후 1시간·리마인더 없음, 이메일이 없거나 템플릿이 꺼져 있으면 대신 지점·본사 `⚠️ 예약금 미결제` 텔레그램 `event_type = DEPOSIT_PENDING_STAFF_CONTACT`) |
| **단체 예약 생성 (`PENDING_PAYMENT`)** | 미발송 | 미발송 | 미발송 | 미발송 | 10분 내 결제 완료 후 확정 시점에 발송 |
| **단체 예약금 가승인 & 확정** | **발송** | **발송** | **발송** | 미발송 | `BOOKING_CONFIRMED` (상세 표에 예약금 금액 행 표시. 홀드 만료 안내 문구는 시드 본문에 없음) |
| **10분 TTL 만료 (`EXPIRED`)** | 미발송 *(단, 지연 승인 자동 `Void` 시 발송)* | 미발송 | 미발송 | 지연 승인 `Void` 시만 **발송** `[예약]` | 만료 후 `authorize` 요청은 PayPal authorize 없이 `409`(홀드·메일 없음). `PAYMENT_EXPIRED_VOIDED` 메일과 `[예약] 예약금 - 지연 승인 자동 해제` 알림은 ① `authorize` 처리 중(PayPal 가승인 성공 직후) 홀드가 만료·해제된 것을 확인해 새 가승인을 해제한 경우, ② `PAYMENT.AUTHORIZATION.CREATED` Webhook 안전망으로 최초 결제(`INITIAL`)의 지연 가승인을 해제한 경우에 발송한다(증원 재가승인 `INCREMENTAL` 의 지연 승인은 해제만 하고 알림 없음) |
| **예약금 해제 (`Void` — 정상 방문)** | **발송** | **발송** | **발송** | 미발송 | `DEPOSIT_VOIDED` (청구 `$0`·전액 해제 안내, 카드사 반영 3~7영업일 소요 가능) |
| **예약금 승인 (`Capture` — 노쇼 확정 / 늦은 취소 / 관리자 취소 승인)** | **발송** *(매입 거절 시 미발송)* | **발송** *(매입 거절 시 `예약금 매입 거절`)* | **발송** *(매입 거절 시 `예약금 매입 거절`)* | 미발송 | `DEPOSIT_CAPTURED` (위약금 승인 금액·사유 안내) |
| **예약금 처리 공통 (구현)** | — | — | — | — | 결과 메일은 PayPal 처리 성공 후 outbox 핸들러가 보낸다(텔레그램 제목은 아래 "텔레그램 제목", 예: `🔴 [종로점] 예약 취소 / 예약금 50% 매입`). 취소와 함께 처리되는 `Void`도 PayPal 해제 성공 후 `DEPOSIT_VOIDED` 를 발송한다(고객·관리자 취소 공통, Stripe 도 같다) — 취소 메일(`BOOKING_CANCELLED`)은 결제사 응답 전에 나가므로 예약금 결과를 적지 않는다(2026.12.08 개정, 2026.12.15 구현 v0.9.1). 증원 교체로 해제되는 기존 가승인도 미발송 |
| **예약금 환불 (`Refund` — `MANAGER` 이상 사후 환불: 오조작 복구·위약금 감면)** | **발송** | **발송** `예약금 환불` | **발송** `예약금 환불` | 미발송 *(v1.2.0 부터)* | `DEPOSIT_REFUNDED` (환불 완료 안내) |
| **예약 변경 (고객 / 관리자 수정)** | **발송** *(관리자 메모만 수정 시 미발송)* | **발송** *(일시·인원·요청 변경 시)* | **발송** | 미발송 | `BOOKING_MODIFIED` (증원 재가승인(교체) 시에도 같은 본문 — 기존 홀드 해제·일시적 홀드 2건 안내 문구는 시드 본문에 없음) |
| **관리자 지점 이동** (`POST /admin/reservations/:id/transfer` — 원래 예약 취소 + 새 예약 생성) | **1통만 발송** (`BOOKING_TRANSFERRED`, `email_logs.reservation_id`는 새 예약) — `BOOKING_CANCELLED`/`BOOKING_CONFIRMED` 별도 발송 안 함 | **원래 지점 + 대상 지점 모두 발송** — 원래 지점 `예약 취소` (사유: {새 지점}으로 이동), 대상 지점 `신규 예약` ({원래 지점}에서 이동, 전체 예약 정보) | **1건 발송** `지점 이동` (`변경 내역:` 줄에 지점 {원래} → {새}·이전 예약번호·바뀐 날짜·시간·인원) | 미발송 | 고객 메일: "Your reservation has been moved to {branch}" + 새 예약번호 + 새 관리 링크. 지점 채널 미설정 지점은 생략 |
| **관리자 노쇼 처리** (`PATCH .../status` → `NO_SHOW`) | 미발송 *(예약금 승인 시 `DEPOSIT_CAPTURED`만)* | **발송** `노쇼` | **발송** `노쇼` | 미발송 | 텔레그램 `event_type = BOOKING_NO_SHOW`. `ADMIN`의 노쇼 → `CONFIRMED` 복구는 알림 없음 |
| **관리자 취소 복구** (`PATCH .../status` `CANCELLED` → `CONFIRMED`, `ADMIN` 전용) | **발송** | **발송** `취소 복구` | **발송** `취소 복구` | 미발송 | `BOOKING_CONFIRMED`, 텔레그램 `event_type = BOOKING_RESTORED`. 취소 시 정리된 예약금은 재가승인하지 않음 |
| **예약 취소 (고객 / 관리자 취소)** | **발송** | **발송** | **발송** | 미발송 | `BOOKING_CANCELLED` (취소 확인만 — 예약금 결과는 PayPal 처리 성공 후 `DEPOSIT_VOIDED`(0%) / `DEPOSIT_CAPTURED`(50%·100%) 메일로 따로 안내) |
| **방문 전날 리마인더** (`send-visit-reminders` 매시 잡) | **발송** | 미발송 | 미발송 | 미발송 | `VISIT_REMINDER` — 방문 전날 10:00 KST(`VISIT_REMINDER_KST_TIME`)부터 다음 날(KST) 방문하는 `CONFIRMED`·비익명화·이메일 보유 예약에 1통. `reservations.reminder_sent_date` 를 outbox 적재와 같은 트랜잭션에서 선점해 잡이 겹쳐도 1통만 보내며, 방문일이 바뀌면 새 방문일 전날 다시 발송. 방문 2일 전 이전에 잡은 예약만 보낸다 — 방문 전날(KST)에 잡은 예약(`created_at` 기준)과 방문 전날 방문일을 내일로 바꾼 예약(고객·직원 변경, 감사 로그 `RESERVATION_UPDATE` 의 `reservedDate` 변경 기준)은 확정·변경 메일을 막 받았으므로 보내지 않는다(v0.16.1, 지점 이동은 새 예약이라 `created_at` 으로 같이 걸러짐) |
| **비회원 관리 링크 재발송** (`resend-link`, 이메일만 입력) | **발송** | 미발송 | 미발송 | 미발송 | `MANAGE_LINK_RESEND` (요청 이메일의 방문 전 `CONFIRMED` 예약(방문 시각 + 10분 전, v0.12.0 — 없으면 메일 없이 `404`) 중 방문 일시가 가장 이른 **1건** — 예약번호와 현재 유효한 관리 링크 — 을 그 주소로만 발송, 기존 링크 무효화 없음. 고객당 예정 예약은 1건이 원칙. 메일이 실제로 적재될 때만 감사 로그 `MANAGE_LINK_RESEND` 기록) |
| **이메일 오타 교정 및 재발송** (`correct-and-resend`) | **발송** | 미발송 | 미발송 | 미발송 | `BOOKING_CONFIRMED` (토큰 버전 +1로 새 관리 링크 포함, 기존 링크 무효화). 교정 이력은 감사 로그(`EMAIL_CORRECT_RESEND`)에만 남는다 |
| **고객 이메일 직접 교정** (`PATCH /public/manage/:token`의 `guestEmail`) | **발송** *(새 주소)* | 미발송 | 미발송 | 미발송 | `BOOKING_CONFIRMED` (토큰 버전 +1로 새 관리 링크 포함, 기존 링크 무효화) |
| **수동 템플릿 메일 발송** (`email/send-template`) | **발송** | 미발송 | 미발송 | 미발송 | 관리자 선택 DB 수동 템플릿(`templateId`, 예: 대체 지점 안내) 또는 확정 메일 재발송(`systemTemplate: "BOOKING_CONFIRMED"`) 중 1개. 비활성(`is_active = false`) 수동 템플릿은 `404` |
| **직원 증원으로 아직 잡히지 않은 예약금 증가** (직원 콘솔 수정, `DEPOSIT_PENDING`·`AUTH_FAILED`·`CARD_SAVED`, 2026.12.26) | **발송** `DEPOSIT_AMOUNT_CHANGED` *(이 수정의 `BOOKING_MODIFIED` 대신 1통)* | 인원만 요청이면 없음, 날짜·시간도 바꾸면 `예약 변경` *(미납 예약금 메일을 못 보내면 `예약금 미결제`/`예약금 가승인 실패` 직원 연락 요청 추가)* | 같음 | 미발송 | **결제 대기·가승인 실패:** 늘린 인원은 바로 반영되지 않고 원래 결제 기한(결제 대기 `deposit_due_at`, 가승인 실패 방문 3일 전 23:59 KST)까지 결제해야 반영된다(payment-and-deposit-policy.md 3.4.1절). 메일은 "매장이 인원을 N명으로 변경 요청, 새 인원 예약금, 결제하면 확정, 기한(KST)까지 결제, 미결제 시 예약 무료 자동 취소, 가승인 설명"과 `Pay Deposit` 버튼(관리 링크). 고객이 결제하면 그때 `BOOKING_MODIFIED` 메일·`예약 변경` 텔레그램(3.4절 재가승인과 같음). **카드 저장:** 인원 바로 반영, 결제 버튼·기한 없이 "방문 3일 전 저장된 카드로 새 금액 가승인" 안내. `request_key = deposit-amount-changed:<예약 ID>:<수정 시각 ms>`, 아직 안 나간 이전 금액 예약금 메일(`DEPOSIT_REQUESTED`·이관·`DEPOSIT_AUTH_FAILED`·`DEPOSIT_AMOUNT_CHANGED`)은 취소, 요청이 열려 있는 동안 이관 예약 리마인더도 보내지 않는다. 이메일 없음·템플릿 꺼짐·재시도 중단(`holdRetryStopped`)이면 메일 없이 텔레그램 직원 연락 요청(인원 변경 요청·새 금액). 예약금이 내려가거나(재결제 없음) 고객이 직접 바꾼 경우(그 자리에서 결제)는 발송하지 않고 `BOOKING_MODIFIED` 만. 가승인(`AUTHORIZED`)·예약금 없음(`NA`) 증원은 `PAX_INCREASE_REQUESTED`. [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0·3.4.1절 |
| **저장 카드 가승인 재시도 중단** (`SAVED_CARD_HOLD_STOPPED`, 결제사 오류가 무료 취소 기한까지 계속됨) | 미발송 | **발송** `예약금 가승인 실패` | **발송** `예약금 가승인 실패` | 미발송 | v1.2.0 부터 지점·통합 예약알림(1.2절). 예약은 자동 취소되지 않음 |
| **업무 경보** (고객 메일 반송, 가입 승인 대기(`USER_SIGNUP_PENDING`), 가입 대기 7일 경과 리마인더(`USER_PENDING_REMINDER`, 계정당 1회), 가입 승인 완료·거절(`USER_APPROVED`·`USER_REJECTED`), 지연 승인 자동 해제, 가승인 상태 이상(`PAYMENT_AUTH_NOT_HELD`)) | 미발송 | 미발송 | 미발송 | **발송** `[어드민]`·`[예약]` | 시스템알림(`telegram_channels.ALERT`, 미설정 시 통합 예약알림 폴백) 단독 발송 (알림 채널 로그는 예약 연결 여부와 무관하게 항상 `telegram_logs.reservation_id = NULL`, `target_type = 'ALERT'` 로 기록). 관리자 가입 거절·비활성화는 신청자에게 이메일을 발송하지 않는다(콘솔 `/denied` 안내만) |
| **시스템 경보** (outbox `DEAD`(`OUTBOX_JOB_DEAD`), PG-DB 불일치, PayPal 가승인 만료(이상 상황), 공휴일 동기화(`sync-public-holidays`) 실패, 배치 실패, 서버 시작·종료, 운영 결제 테스트 이메일, 백업 실패·디스크·컨테이너 재시작 경고) | 미발송 | 미발송 | 미발송 | 미발송 | **DEV 채널**(`TELEGRAM_CHAT_ID_TEST`, `target_type = 'DEV'`, 운영은 `[PROD] ` 접두어) 단독 발송, 미설정 시 시스템알림 폴백 (인프라 스크립트 경보는 Bot API 직접 발송, 1.2절) |

> **취소 시 예약금 안내 규칙 (2026.12.08 개정 — 2026.12.15 구현, v0.9.1):** 취소 확인 메일(`BOOKING_CANCELLED`)에는 예약금 결과를 적지 않는다. 취소는 PayPal 호출 전에 확정되므로 "해제됐다"·"청구됐다"는 문구는 PayPal 성공 응답을 받은 뒤 보내는 아래 메일에만 쓴다(PayPal 실패 시 서버가 재시도하고, 끝내 실패하면 고객 메일 없이 직원 경보만 보낸다). PayPal 가승인이 없는 예약(예약금 없음, 레거시 이관 예약 — `deposit_status` `NA`/`VOIDED`, 카드만 저장된 예약 `CARD_SAVED`/`AUTH_FAILED`)은 예약금 메일을 보내지 않으며, 취소 메일에도 예약금 문구가 없다(이관 금액이 있어도 "가승인 $0 해제" 문구가 나가지 않음). Stripe 가승인도 같은 규칙(해제·승인 성공 후 `DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED`)을 따른다. 배포된 `BOOKING_CANCELLED` 본문에서는 마이그레이션 `0019_cancel_mail_reason` 이 `[[deposit_notice]]` 를 `[[cancel_reason]]` 문단으로 바꾼다.
> - **위약금 0% (`Void`, D-3 이전 취소 또는 관리자 위약금 면제) → `DEPOSIT_VOIDED`:** 청구 `$0`, 전액 가승인 해제 금액(`[[release_amount]]`) 및 카드사 해제 반영 3~7영업일 안내를 표시한다.
> - **위약금 50% (`Partial Capture`, D-2 취소) → `DEPOSIT_CAPTURED`:** 위약금 비율(`50%`), 위약금 청구 금액(`[[penalty_amount]]`), 잔여 50% 가승인 자동 해제 금액 및 카드사 해제 반영 3~7영업일 안내를 함께 표시한다.
> - **위약금 100% (`Full Capture`, D-1·당일 취소) → `DEPOSIT_CAPTURED`:** 위약금 비율(`100%`), 전액 청구 금액(`[[penalty_amount]]`)을 명확히 안내한다(환불 불가).
>
> **변경 알림 본문 자동 생성 (수동 메모 대체, 2026.12.15 개정 — v0.10.0):** `예약 변경` 알림(관리자 수정, 고객 수정, 증원 재가승인 확정 — 지점방·본사방 공통)은 변경 전 예약 행과 비교해 **보이는 값이 바뀐 줄만** `<s>이전 값</s> → 새 값` 으로 표시하고(HTML `parse_mode`, 이전·새 값 모두 이스케이프, 빈 값은 `(없음)`), 제목 줄 바로 아래에 `- 변경 항목: 방문일, 인원` 처럼 바뀐 항목 이름을 나열한다. 비교 대상은 방문일(날짜+시간), 이름, 인원, 연락처(마스킹된 표시값), 예약금(상태·금액 표시값), 고객메모, 관리자메모다. 바뀌지 않은 줄은 기존과 같고, 바뀐 것이 없으면 `변경 항목` 줄도 없다. 예전 관리자 수정의 `변경 내역: 인원 4 → 5` 줄은 이 표시로 대체했다. 본사 `지점 이동` 은 그대로 `변경 내역:` 줄(지점·이전 예약번호·날짜·시간·인원)을 붙인다. 직원이 관리자 메모에 변동 내역을 적어 공유하던 레거시 방식을 대체한다.
>
> 예시(날짜·인원 변경): `🟡 [종로점] 예약 변경` / `- 변경 항목: 방문일, 인원` / `- 예약번호: WBJ-ABC234` / `- 방문일: <s>2026-12-20 (일) 6:30 PM</s> → 2026-12-21 (월) 6:30 PM` / `- 이름: Alice Kim` / `- 인원: <s>4명</s> → 6명` / …
>
> **예약 텔레그램 메시지 포맷 (확정):** 공용 포맷터(`formatReservationTelegramText`)가 만들며 Telegram `parse_mode=HTML`로 발송한다(삽입되는 모든 값은 HTML 이스케이프). 줄 순서는 ① `{이모지} [{지점}] {제목}` (2026.12.17 개정 v0.22.0, 아래 "텔레그램 제목") ② `- 예약번호: WBJ-XXXXXX` ③ `- 방문일: YYYY-MM-DD (요일) h:mm AM/PM` (KST 기준 날짜·요일, `KST` 표기 생략, 예: `2026-12-07 (월) 6:30 PM`) ④ 이름·인원·연락처(마스킹) ⑤ `- 예약금: {상태}` 와, 예약에 적용된 프로모션이 있으면 `- 프로모션: {문구}`(v0.23.0) — **예약금 예약(예약금 대상 인원)만** 표시하고 예약금이 없는 예약(`deposit_status = 'NA'`)은 줄 자체를 생략 ⑥ 변경 내역(지점 이동)·고객메모·관리자메모(있을 때, `예약 변경` 이면 위 취소선 규칙) ⑦ 콘솔 링크는 URL 대신 링크 텍스트 `예약 상세보기` 로 표시하며 대상은 해당 예약 상세 딥링크 `{CONSOLE_ORIGIN}/reservations/<예약 UUID>` 다(지점 이동 시 원래 지점 `예약 취소` 는 원래 예약, 나머지는 새 예약). 링크 줄은 `consoleLinkLine` 이 만든다 — `CONSOLE_ORIGIN` 이 `https://` 면 HTML 링크 `<a href=…>예약 상세보기</a>`, `http://`(로컬)면 Telegram 이 localhost·http 링크를 클릭 가능하게 만들지 않으므로 복사 가능한 평문 `예약 상세보기: <url>`, 그 외 스킴이면 줄을 생략한다.

> **텔레그램 제목 (2026.12.17 개정, v0.22.0):** 제목만 보고 무슨 일인지 알 수 있게 한다. "알림"·`[태그]`·분류 표기는 쓰지 않고(분류 태그는 예약방 밖 알림만, 1.2절), 직원 알림에는 "보증금" 대신 "예약금" 을 쓴다. 이모지는 " / " 앞의 사건으로 정한다: 신규 예약·취소 복구 🟢, 예약 변경 🟡, 예약 취소 🔴, 노쇼 ⚫, 지점 이동 🔵, 방문완료 ✅, 예약금 가승인 실패 ⚠️ (직원 확인 필요), 그 밖의 예약금 알림(가승인·가승인 취소·매입·환불) 💳. 예: `🔴 [종로점] 예약 취소 / 예약금 50% 매입`, `⚫ [종로점] 노쇼 / 가승인 100% 매입`.
>
> | 제목 | 언제 |
> |---|---|
> | `신규 예약` / `예약 변경` / `예약 취소` / `노쇼` / `지점 이동` / `취소 복구` | 예약 상태 변경 (예전 `[신규]`·`[변경]`·`[취소]`·`[노쇼]`·`[지점 이동]`·`[취소 복구]`) |
> | `예약금 가승인` | Stripe 저장 카드로 방문 3일 전 가승인 성공 (`DEPOSIT_HOLD_PLACED`, 지점·본사 — 신규 발송) |
> | `예약금 가승인 실패` | 저장 카드 가승인 거절 (`DEPOSIT_AUTH_FAILED`) |
> | `방문완료 / 예약금 100% 환불` | 방문일이 지난 확정 예약의 가승인 해제 (D+2 00:00 KST 자동 해제, 방문 뒤 직원 해제) |
> | `예약금 100% 환불` | 방문일 전 직원 해제 |
> | `노쇼 / 가승인 100% 매입` (`50%` 도 가능) | 노쇼 처리로 예약금 승인 |
> | `예약 취소 / 예약금 100% 환불` | 무료 취소 기간 취소로 가승인 해제 |
> | `예약 취소 / 예약금 50% 매입` / `예약 취소 / 예약금 100% 매입` | 위약금 기간 취소로 예약금 승인 |
> | `예약금 50% 매입` / `예약금 100% 매입` | 취소·노쇼가 아닌 예약의 직원 수동 승인 |
> | `예약금 환불` | 승인된 예약금 환불 (지점·통합 예약알림, v1.2.0) |
> | `예약금 매입 거절` | 카드사 매입 거절 (`CAPTURE_DECLINED`, ⚠️, v1.2.0) |
>
> 예약금 결과 제목은 outbox 가 결제사 처리를 마친 뒤 `depositTelegramTitle` 이 알림 종류·예약 상태·방문일(KST)로 정한다.
>
> **직원 알림 용어 (확정):** 텔레그램 등 직원 알림 본문에는 DB·PayPal 용어(`CAPTURED`, `CAPTURE_DECLINED` 등)를 쓰지 않는다. 청구는 "매입", 청구 없이 가승인을 푼 것은 "환불" 로 쓴다(2026.12.17 개정, 예전 "승인"·"가승인 취소"). `- 예약금:` 줄은 다음 여섯 가지만 쓴다(`depositStatusKo`): 예약(가승인) `가승인 $100.00` / 50% 위약금 `부분 매입 ($100.00 중 $50.00)` / 노쇼·100% 위약금 `매입 $100.00` / 청구 없이 끝남(무료 취소·방문 후 해제·기한 만료) `환불` / 지점 이동으로 새 예약에 옮겨짐(원래 예약) `가승인 취소` / 카드사 거절 `매입 거절`. 관리자 수동 환불만 `부분 환불`·`전액 환불` 과 `- 환불 $X` 줄을 쓴다. 예약금 매입 거절·환불은 v1.2.0 부터 지점·통합 예약알림의 예약 메시지(예약번호 표시)로 나간다.
>
> **관리자 작업 알림 규칙 (구현):** 관리자 수정은 고객 노출 항목(날짜·시간·인원·이름·연락처)이 바뀔 때만 `BOOKING_MODIFIED` 를 보내고(`internal_notes`/`private_notes` 만 수정 시 미발송), 텔레그램 `예약 변경` 은 날짜·시간·인원이 바뀔 때만 보내며 바뀐 줄은 취소선으로 표시한다(위 "변경 알림 본문 자동 생성"). 지점 이동 텔레그램 3건은 모두 `event_type = BOOKING_TRANSFERRED` 이며 본사 `지점 이동` 은 `변경 내역: 지점 {원래} → {새}, 이전 예약번호 …, 날짜·시간·인원 변경` 줄을 붙인다. `dev`의 `[DEV]`·`local`의 `[LOCAL]` 접두어는 그대로 유지된다. 상태 변경 알림(취소 `BOOKING_CANCELLED` 메일 + `예약 취소`, 노쇼 `노쇼`, 취소 복구 `BOOKING_CONFIRMED` 메일 + `취소 복구`, 노쇼 복구는 없음)은 상태 변경과 같은 트랜잭션에서 outbox 에 적재하고 즉시 발송한다.
>
> **텔레그램 메시지 본문 보안 원칙:** 텔레그램 알림에는 예약번호, 지점명, 일시, 인원, 고객명, 연락처, 예약금 상태, `notes`(고객 요청사항), `internal_notes`(직원 공유 메모)를 포함할 수 있으나, **`private_notes`(내부 전용 비공개 메모)와 비회원 관리 링크 원본 토큰(`manage_url`)은 절대 포함하지 않는다.**

---

## 3. 비롤백 원칙 및 실패 가시성·재발송 정책

### 3.1 비롤백 원칙 (Non-Blocking & Non-Rollback)

- 이메일(Brevo) 또는 텔레그램(Telegram Bot API)의 네트워크 장애, 지연, 일시적 5xx 오류는 **예약 생성·변경·취소·결제 DB 트랜잭션을 절대 롤백하지 않는다.**
- 모든 외부 알림은 발송 의도를 도메인 변경과 **같은 DB 트랜잭션에서 `outbox_jobs`(`EMAIL_SEND`/`TELEGRAM_SEND`)로 기록** 한 뒤, 커밋 직후 즉시 1회 실행하고 실패·프로세스 중단 건은 `process-outbox` 잡(매 1분)이 지수 백오프(최대 1시간 간격)로 재시도한다(최대 8회, `429`를 제외한 4xx 영구 오류는 즉시 `DEAD`, `DEAD` 시 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`). 따라서 서버가 재시작되어도 알림이 유실되지 않는다([data-model.md](../architecture/data-model.md) 3.5절). 예외: 시스템알림(`ALERT`)·DEV 채널 경보(`sendSystemAlertTelegram`·`sendDevAlertTelegram`), 텔레그램 수동 재발송, 이메일 교정 재발송, 직원 수동 발송(`send-template`)은 outbox를 거치지 않고 요청 시점에 1회 직접 발송하며 자동 재시도가 없다(경보·교정 재발송 실패는 `telegram_logs`·`email_logs` 에 `FAILED` 로만 남고, 직원 수동 발송 실패는 `email_logs` 를 남기지 않고 오류를 반환한다).
- **텔레그램 연결:** 봇 API 호출은 시도마다 5초 제한(연결·전송·응답 포함, 시도마다 새로 잼)을 두고, 연결 단계 실패(`ETIMEDOUT`·`ECONNREFUSED`·`ENETUNREACH`·`EHOSTUNREACH`·`EAI_AGAIN`·`UND_ERR_CONNECT_TIMEOUT`, 요청이 텔레그램에 닿지 않은 경우)만 1초 뒤 같은 자리에서 1회 다시 시도한 뒤 outbox 재시도로 넘긴다. 요청이 텔레그램에 닿았을 수 있는 오류(5초 제한 초과·연결 끊김·응답을 받은 오류)는 중복 발송을 막기 위해 즉시 재시도하지 않고 outbox 백오프로 넘긴다. 따라서 작업 1회의 최대 소요는 약 11초(5초 + 1초 + 5초)다. 서버는 시작 시 Node의 주소 계열 자동 선택(happy eyeballs) 주소당 연결 대기를 기본 250ms에서 2.5초로 늘린다(`net.setDefaultAutoSelectFamilyAttemptTimeout`, 프로세스 전체 적용). 발송 로그의 오류 문구는 `fetch failed (원인 코드)` 처럼 원인 코드를 함께 보여 준다.
  - **장애 기록 (v0.9.2):** 2026.12.14부터 운영에서 지점·본사 두 채널의 텔레그램 발송이 간헐적으로 `fetch failed (ETIMEDOUT)` 로 실패했다. 원인은 Node 22 `fetch` 의 happy eyeballs 주소당 대기(250ms)와 운영 VM에서 `api.telegram.org`(유럽)까지의 TCP 연결 시간(약 250ms)이 겹친 것이다. 컨테이너에는 IPv6 경로가 없어 다음 주소로도 붙지 못하고 연결이 포기되었다. 메일(Brevo)·Stripe는 수십 ms 안에 연결되어 영향이 없었다. 채팅방 설정과 알림 적재는 원인이 아니었다(HTTP 오류 코드 없음, 작업은 모두 적재됨). 로컬에서 재현했다(기본 250ms: 같은 문구로 실패, 2.5초: 전부 성공). Stripe 배포 즈음에 시작된 이유는 확인하지 못했다(떠 있는 `node:22-alpine` 태그의 Node 변경 또는 경로 변화 추정) — 이후 Node 이미지는 정확한 버전으로 고정한다([infrastructure.md](../architecture/infrastructure.md) 7.1절).
  - **배포 후 확인:** 콘솔 예약 상세의 텔레그램 발송 로그에 `fetch failed (ETIMEDOUT)` 가 더 나오지 않는지 본다. 읽는 법: `fetch failed (ETIMEDOUT)` 등 연결 오류 = 텔레그램에 닿지 못함(1회 즉시 재시도 후에도 실패, outbox가 다시 보냄) / `The operation was aborted due to timeout`(`TimeoutError`) = 5초 안에 응답이 없음(이미 전송됐을 수 있어 outbox 백오프로만 재시도) / `Telegram error 4xx: …` = 텔레그램이 거절(채팅방 ID·봇 권한 확인, `429` 외 즉시 `DEAD`).
  - **구현:** 예약 알림 메일·텔레그램(`enqueueReservationEventNotifications(tx, …)`)은 고객(생성·수정·취소)·PayPal 승인(최초·증원 재가승인)·관리자(생성·수정·상태 변경·지점 이동) 흐름 모두 도메인 트랜잭션 안에서 기록하고, 커밋 후 `triggerOutboxImmediate`로 즉시 실행한다. 트랜잭션이 롤백되면 알림 행도 남지 않는다(`transactional-outbox.int.test.ts`). 예외적으로 PayPal 결과 알림(`DEPOSIT_*`, `outbox-handler.ts`)은 PayPal 호출 성공 후 결제 상태 갱신 직후에 기록한다.

### 3.2 실패 가시성 (`telegram_logs` 전용 테이블 및 `MANAGER` 노출 보장)

- **이메일 실패:** `email_logs` 테이블에 `status = 'FAILED'` 또는 `'BOUNCED'`와 `error_message`를 기록하고, `GET /admin/reservations/:id`의 `emailLogs` 배열로 반환한다 — 모든 콘솔 역할(`VIEWER` 포함)은 요약 `id`·`templateId`·`systemTemplateCode`·`status`·`sentAt`·`bouncedAt`·`createdAt` 을, 슈퍼 관리자만 상세 `recipientEmail`·`subject`·`provider`·`providerMessageId`·`errorMessage` 와 `telegramLogs` 를 받는다(v0.10.1, 상세 필드는 서버가 뺌). `error_message`(`telegram_logs`·`outbox_jobs.last_error` 동일)는 제공사 응답 본문을 포함한 전체 오류를 저장하되 8KB(8,192자)를 넘으면 잘라 끝에 `…[truncated N chars]`를 붙인다. `[배치] 알림 발송 작업 - 최종 실패` 본문에는 앞 500자만 싣는다(텔레그램 4,096자 제한).
- **텔레그램 이력 (`telegram_logs`) 및 요약 상태:** 텔레그램 발송 이력은 전용 테이블 **`telegram_logs`** (`target_type`: `'BRANCH' | 'HQ' | 'ALERT' | 'DEV'`, `status`: `'SENT' | 'FAILED' | 'SKIPPED'`, `error_message`, `sent_at`)에 채널별 건 단위로 기록한다. `reservations`에는 요약 컬럼을 두지 않으며, API 응답의 요약 상태는 조회 시 `telegram_logs`에서 산출한다.
  - **`telegramStatus`:** 해당 예약의 `BRANCH`·`HQ` 로그 중 최신 이벤트 발송 묶음 기준(`ALERT`·`DEV` 로그는 `reservation_id` 가 `NULL`이라 예약 상세 `telegramLogs[]`·요약 상태어디에도 포함되지 않는다) — 전부 `SENT` → `SENT`, 일부 `FAILED` → `PARTIAL_FAILED`, 전부 `FAILED` → `FAILED`, 최신 로그가 모두 `SKIPPED` → `SKIPPED`(`SKIPPED` 타깃은 다른 타깃 판정에 영향 없음). 로그가 없으면 해당 예약의 `TELEGRAM_SEND` outbox 작업으로 판정한다 — 작업이 없으면(지점·본사 채널 미설정 등 발송 대상 없음, 텔레그램을 보내지 않는 이벤트) `SKIPPED`, 작업이 있으면 가장 이른 작업 생성 후 1분 이내 `PENDING`, 1분이 지나도 로그가 없으면 `FAILED`(발송 지연·장애로 간주).
  - **`SKIPPED`는 정상 상태:** 비운영 환경에서 `TELEGRAM_CHAT_ID_TEST`가 비어 있거나(`telegram_logs.status = 'SKIPPED'`) 지점·본사 채널을 의도적으로 두지 않은 경우(작업 미생성)이며, 실패 알림(`failedTelegram`)·`텔레그램 실패` 필터 대상이 아니다. 발송 대상이 있었는데 처리되지 않은 경우만 1분 뒤 `FAILED`로 드러난다(outbox는 도메인 트랜잭션에서 기록되므로 작업 유무가 곧 발송 대상 유무다).
  - **`telegramLastSentAt`:** `MAX(telegram_logs.sent_at)`.
  - `GET /admin/reservations`의 `telegramStatus` 필터는 `EXISTS`/`LATERAL` 서브쿼리로 처리한다.
- **권한 가시성 보장:** `GET /admin/reservations/:id` 응답에 `telegramLogs` 배열과 요약 상태(`telegramStatus`, `telegramLastSentAt`)를 포함하므로, `ADMIN` 전용 감사 로그에 접근할 수 없는 **할당 지점의 `MANAGER`와 `VIEWER`도 예약 상세 화면에서 실패 여부를 즉시 인지할 수 있다(수동 재발송은 없음, 3.3).**

### 3.3 텔레그램 수동 재발송 없음 (v0.10.1)

텔레그램은 자동 발송만 한다(owner 결정, v0.10.1). 콘솔의 재발송 버튼과 `POST /admin/reservations/:id/notify/telegram`(60초 쿨다운, `[재발송]` 태그)을 삭제했다. 실패한 발송은 outbox 재시도(3.1)로 처리하고, 결과는 예약 상세 `telegramLogs[]`·`telegramStatus`(3.2)로 확인한다. 이전에 남은 `telegram_logs.event_type = TELEGRAM_RESEND`·`activity_logs.action = TELEGRAM_RESEND` 행은 과거 기록으로만 남는다.

---

## 4. 메일 템플릿 및 보안 정책

### 4.1 자동 메일(DB 시드, 수정만)과 수동 템플릿 분리, 언어 정책 및 `requires_alt_branch`

- **자동 메일 (DB 단일 소스, 수정만 가능):** 시스템이 자동 발송하는 메일의 제목·본문은 `mail_templates` 의 `system_code` 가 있는 행(메일 코드당 1행)에만 저장한다. 초기 문구는 시드 파일 `src/infra/db/seed-data/mail-templates.json` 에 있고, 배포 때마다 `runMigrations` 가 없는 코드의 행만 넣는다(`ON CONFLICT DO NOTHING`, 수정본은 덮어쓰지 않음). 코드에는 메일별 한글 이름·설명·허용 변수 메타데이터(`SYSTEM_MAIL_TEMPLATES`)만 남는다. `ADMIN` 이 콘솔에서 제목·본문을 수정하고 자동 발송을 켜고 끌 수 있으며(`is_active`, 아래 자동 발송 켜기·끄기) 생성·삭제는 없다(직원 템플릿 API는 `system_code` 행을 다루지 않음). 모든 발송 경로(outbox 적재, 이메일 교정 재발송, 직원의 `BOOKING_CONFIRMED` 재발송, 관리 링크 재발송)는 `renderSystemEmail(code, ctx, template)` 로 저장된 행을 렌더링하고, 행이 없거나 꺼져 있으면 outbox 경로는 메일을 건너뛰고 경고 로그(`warn`)를 남긴다(관리 링크 재발송 경로는 로그 없이 건너뜀, 행이 없을 때 직원 재발송은 `404`). 브랜드 헤더·푸터 외곽은 계속 코드가 붙인다. 저장 HTML은 직원 수동 템플릿과 같은 규칙으로 정화한다(4.4절).
  - **카드 저장 예약의 안내 (2026.12.14):** 예약 때 카드만 저장되고 방문 3일 전에 가승인되는 예약(Stripe, `deposit_status = 'CARD_SAVED'`)은 예약할 때 바로 가승인되는 예약(PayPal, 방문 3일 이내 Stripe)과 메일 내용이 다르다. ① `BOOKING_CONFIRMED`·`BOOKING_MODIFIED` 의 `[[deposit_notice]]` 가 "오늘은 잡힌 금액 없음, 가승인 일시(한국 시각), 실패 시 그날 23:59 까지 카드 재입력이 없으면 자동 취소" 문단으로 채워진다(바로 가승인된 예약에서는 빈 값이라 기존 메일과 같다). ② 가승인이 걸리면 `DEPOSIT_HOLD_PLACED`, 거절되면 `DEPOSIT_AUTH_FAILED`(기한 명시)를 보낸다. ③ 기한까지 재결제가 없어 자동 취소되면 `BOOKING_CANCELLED` 의 `[[cancel_reason]]` 에 취소 사유가 들어간다(2026.12.15부터 — 이전에는 `[[deposit_notice]]`). 카드 저장 상태에서 취소된 예약은 잡힌 금액이 없어 취소 메일에 예약금 문구가 없고 예약금 메일도 없다. 배포된 확정·변경 메일 템플릿에는 마이그레이션 `0017_mail_deposit_notice` 가 `[[deposit_notice]]` 자리를 넣는다.
  - **자동 메일 코드 (15종):** `DEPOSIT_AMOUNT_CHANGED` (이름 "예약금 변경 안내", 2026.12.26 — 직원이 인원을 늘려 아직 잡히지 않은 예약금(결제 대기·가승인 실패·카드 저장)이 올랐을 때 그 수정의 `BOOKING_MODIFIED` 대신 발송, 2절 표. 제목 "[Wangbijib] Party size and deposit update ([[reservation_code]])", 제목줄 "Your Party Size and Deposit", 본문은 "Dear [[customer_name]]," 다음 `[[deposit_notice]]`·`[[change_summary]]`·상세 표·`Pay Deposit` 버튼. `[[deposit_notice]]` 는 결제 대기·가승인 실패면 "The restaurant has asked to change your party size to N guests. The deposit for the new party size is $X USD, and the change is confirmed once it is paid. Please pay the deposit from the button below by <기한> (Korea time). If it is not paid by then, your reservation will be cancelled automatically, free of charge." + 가승인 설명이고 `[[pax]]`·`[[deposit_amount]]` 는 요청한 인원·금액, 카드 저장이면 "The restaurant has changed your party size to N guests, and the deposit for your reservation is now $X USD. Nothing to pay now. The new deposit will be held on your saved card on …(Korea time), 3 days before your visit" 이고 이때 `[[manage_url]]` 이 비어 `Pay Deposit` 버튼이 숨는다), `PAX_INCREASE_REQUESTED` (이름 "인원 변경 예약금 결제 요청", api 1.12.0 — 직원이 인원을 현재 구간 금액이 잡힌 금액보다 커지도록 늘렸을 때([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0절), 새 인원·예약금·결제 기한(요청 + 1시간)과 "미결제면 원래 인원 유지" 안내, outbox `request_key = pax-increase-request:<예약 ID>:<기한 ms>`), `DEPOSIT_REQUESTED` (이름 "예약금 결제 요청" — v1.2.0 까지 "레거시 예약금 결제 요청", 코드는 api 1.3.0 까지 `LEGACY_DEPOSIT_PENDING` 이고 1.4.0 에서 이름만 바꿈 — DB 행은 1.4.1(릴리스 2)이 새 코드로 바꿨고 옛 코드 조회는 없앴다, [data-model.md](../architecture/data-model.md) 10절. 예약금을 내지 않은 예약금 대상 인원 결제 대기(`DEPOSIT_PENDING`) 예약에 결제 링크: 직원이 콘솔에서 예약금 대상 인원으로 만들거나 예약금 비대상→대상으로 수정했을 때(v1.3.0, 2026.12.26 부터 구간표 기준), 결제 대기 예약을 지점 이동했을 때(새 예약, v1.3.0), 이관·재업로드로 결제 대기가 될 때(v0.16.0). outbox `request_key` 는 직원 요청이 요청마다 `deposit-request:<id>:<기한 epoch ms>`(9→8→9 재요청 시 새 기한으로 재발송), 이관 예약은 예약당 1회 `legacy-deposit-pending:<id>`. 본문 첫 문장은 조건 블록 없이 모두 "thank you for your reservation. A deposit of [[deposit_amount]] is required for your group and has not been paid yet."(v1.3.0 — 이전 홈페이지 문구 삭제), 굵은 안내는 "by the payment deadline", `[[deposit_notice]]` 는 그 예약의 결제 기한 일시(`deposit_due_at`, 예: 직원 요청 `Dec 24, 2026, 10:00 AM (Korea time)`, 이관 예약 `Dec 25, 2026, 11:59 PM (Korea time)` — 00:00 KST 기한은 전날 11:59 PM 으로 표기). 결제 기한 규칙은 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.6절. 이관 예약만 마지막 결제일 전날 10:00 KST 부터 같은 메일 리마인더 1회(`send-legacy-deposit-reminders`, `legacy-deposit-reminder:<id>:<방문일>`, 첫 메일 후 24시간 안이면 건너뜀 — 직원 요청 예약은 기한이 요청 후 1시간이라 리마인더 없음, 대표 결정 2026.12.18), 메일 자체엔 텔레그램 없음. 템플릿 코드값은 콘솔·발송 기록 호환을 위해 그대로 둠), `DEPOSIT_HOLD_PLACED`, `BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`, `VISIT_REMINDER` (방문 전날 리마인더, 2절), `DEPOSIT_VOIDED`, `DEPOSIT_CAPTURED`, `DEPOSIT_REFUNDED`, `MANAGE_LINK_RESEND`, `PAYMENT_EXPIRED_VOIDED`, `DEPOSIT_AUTH_FAILED` (Stripe 저장 카드로 방문 3일 전 가승인이 거절됐을 때 — 예약은 유지되고 관리 링크에서 카드를 다시 입력하도록 안내, 지점·본사 텔레그램 `예약금 가승인 실패` 동시 발송; 직원이 인원을 늘려 미납액이 오르면 이 메일 재발송 대신 `DEPOSIT_AMOUNT_CHANGED`, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.6절), `BOOKING_TRANSFERRED` (관리자 지점 이동 안내 — 새 지점·일시·인원, 새 예약번호, 새 관리 링크. 예약금은 상세 표의 금액 행만 표시하며 가승인 이전 안내 문구는 시드 본문에 없음. 기존 관리 링크는 이동된 원래 예약 안내 화면만 표시)
  - **`PAYMENT_EXPIRED_VOIDED` 형식:** 예약이 만들어지지 않았음을 확정 메일과 헷갈리지 않게 보인다 — 제목 `⚠️ NOT Confirmed`, 맨 위 빨간 경고 상자("Your reservation was NOT made" + 카드 미청구·가승인 해제), 예약번호·예약 상세 표·관리 버튼 없음, 시도한 지점·일시는 본문 한 줄, `[[booking_url]]` 다시 예약하기(`Book Again`) 버튼. 결제 승인을 하지 않은 고객(가승인 없음)에게는 발송하지 않는다.
  - **고객 문구 원칙 (영문):** 결제 업계 용어·enum을 쓰지 않는다 — captured → "charged to your card", voided → "released", authorization hold → "temporary hold on your card". 결제되지 않은 가승인 해제에는 "refund"를 쓰지 않고 "You have not been charged."로 안내하며, "refund"는 청구된 금액을 돌려줄 때(`DEPOSIT_REFUNDED`)만 쓴다. `DEPOSIT_CAPTURED`는 "a cancellation fee of $50 USD (50% of your $100 USD deposit) has been charged to your card for reservation {code}. The remaining $50 USD hold has been released and will not be charged."(100%면 둘째 문장 생략; 템플릿 컨텍스트에 취소/노쇼 구분이 없어 노쇼도 "cancellation fee"로 안내). 상세 표의 예약금 라벨은 `Deposit`.
  - **자동 발송 켜기·끄기:** 자동 메일 행도 `is_active` 를 쓴다(`ADMIN`, 콘솔 메일 템플릿 탭 `활성`). 꺼진 코드는 자동 발송을 오류 없이 건너뛰고, `VISIT_REMINDER` 잡은 예약을 선점하지 않고 끝낸다. 직원이 콘솔에서 직접 보내는 메일은 꺼져 있어도 발송한다.
  - **발송 이력:** `email_logs.system_template_code`에 코드를 기록하고 `email_logs.template_id`는 `NULL`로 둔다.
- **직원 수동 템플릿 (DB):** `mail_templates` 의 `system_code IS NULL` 행이 지점 운영·고객 응대 목적의 직원 수동 템플릿이다(생성·수정·삭제·수동 발송 모두 이 행만 대상). 수동 발송 이력은 `email_logs.template_id`로 연결한다.
- **대체 지점 필요 여부 명시 (`requires_alt_branch BOOLEAN`):** 대체 지점 선택 필수 여부는 명시적 DB 컬럼 **`requires_alt_branch BOOLEAN NOT NULL DEFAULT false`** 로 선언한다. `requires_alt_branch = true`인 템플릿 발송 시 `altBranchId`가 누락되면 `400 VALIDATION_ERROR`를 반환한다.
- **지점 변경 문의 중 표시 (api 1.7.0):** `requires_alt_branch = true` 템플릿 발송이 성공하면 `CONFIRMED` 예약의 `reservations.transfer_requested_at` 을 발송 시각으로 설정한다. 예약 상태는 바꾸지 않으므로 슬롯·리마인더·예약금 잡·고객 관리 페이지는 그대로다. 콘솔은 목록 `transferRequested=true` 필터로 답을 기다리는 예약을 모아 본다. 고객이 이동에 동의하면 지점 이동(표시 자동 해제), 유지하면 `DELETE /admin/reservations/:id/transfer-request`, 취소·노쇼도 자동 해제([reservation-api.md](../api/reservation-api.md) 6.6.2·6.12절).
- **언어 개념 없음:** 메일에는 언어(로케일) 개념이 없다. 모든 메일은 정의·저장된 내용 그대로 발송하며, 번역이나 고객별 언어 선택을 하지 않는다. 운영 언어는 영어다 — 자동 메일은 저장된 영문 문구 1벌, 직원 수동 템플릿은 저장된 제목·본문 그대로(브랜드 외곽·푸터도 영문 고정, `<html>`에 `lang` 속성 없음). `reservations`·`mail_templates`에는 언어 컬럼이 없다(`locale` 컬럼은 마이그레이션 `0008_drop_locale_columns`로 삭제). 고객 예약 화면의 en/ko UI 번역은 화면 표시용일 뿐 메일과 무관하다.
- **지점명은 번역하지 않음:** 자동 메일(상세 표·제목·본문)은 지점 영문명만 쓴다(예: `Myeongdong`, 한글명 괄호 병기 없음). 직원 수동 템플릿은 작성한 그대로 발송하므로 치환 변수는 이름 그대로의 값을 넣는다(`[[branch_name_en]]` 영문명, `[[branch_name_ko]]` 한글명). 직원용 텔레그램 메시지의 한글 지점명은 내부용이라 해당 없다.
- **레거시 이관:** 레거시 `mail_template` 시트 9개 중 `지점 변경 문의` (id `4e643f4a-fd39-4d02-84a6-c9b5b7f58ab5`, `requires_alt_branch = true`, 제목 `[Wangbijib] Request to change your reservation branch`)만 시드 스크립트(`node dist/scripts/seed.js`, 환경별 1회)가 같은 시드 파일에서 삭제 가능한 직원 수동 템플릿으로 넣는다(`ON CONFLICT DO NOTHING`, 배포 마이그레이션은 넣지 않으므로 삭제 후 되살아나지 않음). 나머지 8개는 이관하지 않는다 — 확정·변경·취소·환불은 자동 메일로 대체, 예약금 요청·확인·미납 리마인더는 예약 시 예약금을 결제하므로 불필요, 레거시 당일 리마인더는 자동 메일 `VISIT_REMINDER` (전날 발송)로 대체. CLI `mail_template` 시트 가져오기는 남아 있으나 롤아웃에서는 쓰지 않는다.

### 4.2 수동 템플릿 권한 및 수동 발송 정책

| 구분 | 조회 | 생성 | 수정 | 삭제 / 비활성화 | 수동 발송 (`send-template`) |
|---|:---:|:---:|:---:|:---:|:---:|
| **직원 수동 템플릿 (`mail_templates`, `system_code IS NULL`)** | `ADMIN` / `MANAGER` / `VIEWER` | `ADMIN` | `ADMIN` | `ADMIN` | `ADMIN` / `MANAGER` |
| **자동 메일 (`mail_templates.system_code`)** | `ADMIN` / `MANAGER` / `VIEWER` | 불가 (시드 15종 고정) | `ADMIN` | 삭제 불가 / 자동 발송 켜기·끄기만 `ADMIN` | 확정 메일(`BOOKING_CONFIRMED`) 재발송만 `ADMIN` / `MANAGER` |

- **템플릿 작성은 `ADMIN` 전용 (2026.12.24):** 지점관리자(`MANAGER`)는 수동 템플릿을 조회·발송만 하고 생성·수정·삭제는 못 한다(콘솔 메일 템플릿 관리는 읽기 전용, API `403`).

- **편집기 미리보기 (`POST /admin/mail-templates/preview`, `VIEWER` 이상):** 콘솔 편집 화면은 저장 전 초안을 샘플 고객 값과 실제 지점 정보로 서버 렌더링해(수동 발송과 같은 이스케이프·브랜드 외곽) 빈 `sandbox` iframe에 표시한다. 발송·저장하지 않는다. 자동 메일 편집 화면은 `systemCode` 를 함께 보내 자동 메일 컨텍스트로 렌더링한다(샘플: 50% 일부 청구·시스템 자동 취소·날짜와 인원 변경이라 `[[deposit_notice]]`·`[[cancel_reason]]`·`[[change_summary]]` 가 보임).
- **`requiresAltBranch` 자동 체크 (콘솔):** 제목·본문에 `[[alt_` 변수가 있으면 콘솔이 `requiresAltBranch`를 켜고 해제를 막는다(대체 지점 값 없이 발송되는 것을 방지). 변수가 없을 때는 직원이 직접 켜고 끌 수 있으며, 서버 판단 기준은 여전히 저장된 플래그다.
- **수동 발송 요청 (`POST /admin/reservations/:id/email/send-template`):** 본문에 **`templateId`** (DB 수동 템플릿) 또는 **`systemTemplate: "BOOKING_CONFIRMED"`** (확정 메일 재발송) 중 **정확히 1개** 를 지정한다. 둘 다 없거나 둘 다 있으면 `400 VALIDATION_ERROR`를 반환한다.

### 4.3 치환 변수(`[[...]]`) 사전

레거시 Google Sheets에서 이관된 기존 템플릿과의 하위 호환성을 유지하면서 신규 예약번호·고객 예약 관리 링크 변수를 함께 지원한다.

| 변수명 | 설명 | 값 출처 | 이스케이프 / 검증 규칙 |
|---|---|---|---|
| `[[customer_name]]` | 예약자 성명 | `reservations.guest_name` | **HTML 이스케이프 필수** |
| `[[pax]]` | 예약 인원 | `reservations.pax` | 정수 문자열 |
| `[[reservation_code]]` | 예약번호 (`WBJ-` + 6자리, 예: `WBJ-8K3P2M`) | `reservations.reservation_code` | 영숫자·하이픈 |
| `[[reservation_date]]` | 방문 일자 (영문 `Mon D`, 예: `Dec 3` — 레거시 GmailService와 같은 형식, KST. 저장·API는 `YYYY-MM-DD` 유지) | `reservations.reserved_date` | 날짜 포맷 |
| `[[reservation_time]]` | 방문 시각 (12시간제 `h:mm AM/PM`, 예: `6:30 PM`, KST — 저장·API는 24시간 `HH:mm` 유지) | `reservations.slot_time` | 시각 포맷 |
| `[[branch_name_en]]` | 지점 영문명 | `branches.name_i18n.en` | HTML 이스케이프 |
| `[[branch_name_ko]]` | 지점 한글명 (템플릿 작성자가 쓴 그대로 치환. 직원 수동 발송·미리보기에서만 값이 들어가며 자동 메일에서는 빈 값) | `branches.name_i18n.ko` | HTML 이스케이프 |
| `[[branch_address]]` | 지점 주소 | `branches.address` | HTML 이스케이프 |
| `[[branch_google_link]]` | 지점 Google Maps URL | `branches.google_map_link` | `https://` 검증 + URL 인코딩 |
| `[[deposit_amount]]` | 예약금 금액 (예: `$100 USD`) | `reservations.deposit_amount` | 포맷 문자열 |
| `[[deposit_status]]` | 예약금 상태 라벨 | `reservations.deposit_status` | 시스템 상수 |
| `[[penalty_rate]]` | 취소 위약금 비율 (`0%`, `50%`, `100%`) | 취소 시점의 정책 비율 / 승인 작업의 `penaltyRate` | 정수·퍼센트 포맷 (`BOOKING_CANCELLED`, `DEPOSIT_CAPTURED`; 그 외 `0%`) |
| `[[penalty_amount]]` | 취소 위약금 청구(승인) 금액 (예: `$0 USD`, `$50 USD`, `$100 USD`) | 취소 시점의 예정 금액(가승인액 × 비율, PayPal 처리 전) / `DEPOSIT_CAPTURED` 는 PayPal 응답 승인액 (그 외 `$0 USD`) | 포맷 문자열 (`BOOKING_CANCELLED`, `DEPOSIT_CAPTURED`) |
| `[[release_amount]]` | 가승인 해제(반환) 금액 (예: `$100 USD`, `$50 USD`, `$0 USD`) | 취소 시점의 가승인액 − 예정 위약금 / `DEPOSIT_VOIDED` 는 예약금 금액 / `DEPOSIT_REFUNDED` 는 환불액 | 포맷 문자열 (`BOOKING_CANCELLED`, `DEPOSIT_VOIDED`, `DEPOSIT_REFUNDED`) |
| `[[manage_url]]` | 비회원 고객 예약 관리 URL (`/r/:token`) | 서버 생성 보안 URL | **`https://` 화이트리스트 + URL 인코딩 보호** |
| `[[booking_url]]` | 예약 사이트 첫 화면 URL (다시 예약하기 버튼용) | 서버 설정 `BOOKING_ORIGIN` | `https://` 화이트리스트 + URL 인코딩 보호 |
| `[[notes]]` | 고객 요청사항 | `reservations.notes` | **HTML 이스케이프 필수** (줄바꿈은 이스케이프 후 `<br>`) |
| `[[promo]]` | 예약할 때 적용된 프로모션 (영문, v0.23.0) | `reservations.promo_text` | HTML 이스케이프. 지점의 현재 문구가 아니라 예약에 저장된 값이다. 예약 상세 표 블록의 `Promotion` 행(`data-if="promo"`)은 값이 없으면 발송 시 빠진다. 마이그레이션 `0026` 이 예약 상세 표가 있는 기존 템플릿의 `Special Request` 행 아래에 이 행을 넣었다 |
| `[[alt_branch_name_en]]` | 대체 안내 지점 영문명 | 선택 `altBranchId` | HTML 이스케이프 (`requires_alt_branch = true`일 때 누락 시 `400 VALIDATION_ERROR`) |
| `[[alt_branch_address]]` | 대체 안내 지점 주소 | 선택 `altBranchId` | HTML 이스케이프 |
| `[[alt_branch_google_link]]` | 대체 안내 지점 Google Maps URL | 선택 `altBranchId` | `https://` 검증 + URL 인코딩 |
| `[[custom_note]]` | 수동 발송 시 관리자 추가 문구 | 요청 `variables.customNote` | **HTML 이스케이프 필수** |
| `[[signature]]` | 공용 메일 서명 (블록, v1.4.0) — 자동·수동 템플릿 모두 사용. 관리자 `시스템 설정 → 서명 관리` 에서 하나만 관리한다(`mail_signature` 1행, `GET`/`PUT /admin/mail-signature`). 발송·미리보기 때 서명 HTML 이 그대로 들어간다 — 서명 안의 `[[...]]`·`data-if` 는 처리하지 않는다(v1.4.2, 오너 결정 2026.12.18 "변수 안 씀"). 서명의 api 자산 이미지(`src="/api/v1/assets/..."`, 상대 경로로 저장)는 발송 시 환경별 `API_BASE_URL` 절대 주소로 바뀐다 | `mail_signature.body_html` (저장 시 템플릿과 같은 `sanitizeTemplateHtml`) | 본문 HTML 전용 (제목에서는 빈 값) |
| `[[reservation_details]]` | 예약 상세 표 (블록, 하위 호환 전용 — 변수 목록에서 제외, 새 템플릿은 프리셋 블록 사용) | 코드 생성 HTML | 본문 HTML 전용 (제목에서는 빈 값) |
| `[[manage_button]]` | 예약 관리 버튼 (블록, 하위 호환 전용 — 변수 목록에서 제외, 새 템플릿은 프리셋 블록 사용) | 코드 생성 HTML (`manage_url`) | 본문 HTML 전용 (제목에서는 빈 값) |
| `[[deposit_notice]]` | 예약금 안내 문단 (블록, 자동 메일 전용) — `BOOKING_CONFIRMED`·`BOOKING_MODIFIED` 는 카드만 저장된 예약의 가승인 일시·자동 취소 안내, `DEPOSIT_CAPTURED` 는 일부 청구 시 잔여 홀드 해제 문장, `DEPOSIT_REQUESTED`·`PAX_INCREASE_REQUESTED` 는 결제 기한, `DEPOSIT_AMOUNT_CHANGED` 는 결제 기한·자동 취소 안내(카드 저장은 가승인 예정 안내), 그 외 빈 값. `BOOKING_CANCELLED` 에서는 뺐다(예약금 결과는 결제사 성공 후 `DEPOSIT_*` 메일로 안내, 2026.12.08 결정) | 코드 계산 HTML | 본문 HTML 전용 (제목에서는 빈 값) |
| `[[change_summary]]` | 바뀐 항목 표 (블록, `BOOKING_MODIFIED` 전용, v0.10.0) — 변경 전 예약과 비교해 바뀐 고객 노출 항목만 `What changed` 표로 보여 준다. 항목: Date &amp; Time, Guests, Name, Phone, Special Request, Deposit(관리자메모 등 내부 값은 넣지 않음). 이전 값은 취소선(`<s style="text-decoration:line-through">`, 메일 클라이언트용 인라인 스타일), 새 값은 굵게, 빈 값은 `—`. 바뀐 항목이 없으면 빈 값(표째 없음). 메일은 영어 1벌이라(4.1) 라벨도 영어. 배포된 변경 메일 본문에는 마이그레이션 `0020_change_mail_summary` 가 첫 표(예약 상세) 앞에, 표가 없으면 맨 끝에 넣는다(이미 있으면 건너뜀). 그 아래 예약 상세 표(변경 후 최종 정보)는 본문에 직접 쓴 HTML 이며 v0.10.1 부터 같은 스타일의 `Updated reservation` 헤더 행을 첫 행으로 가진다(바뀐 항목이 없어도 표시). 배포된 본문에는 마이그레이션 `0021_change_mail_details_header` 가 첫 행이 `Reservation Code` 인 표에만 넣는다(이미 있거나 그런 표가 없으면 건너뜀). 다른 메일의 상세 표와 콘솔 "블록" 메뉴의 예약 상세 표에는 헤더가 없다 | 코드 계산 HTML (값은 이스케이프) | 본문 HTML 전용 (제목에서는 빈 값) |
| `[[cancel_reason]]` | 고객에게 보이는 취소 사유 (`BOOKING_CANCELLED` 전용) — 시스템 자동 취소일 때만 사유 문장(`cancel_reason = 'DEPOSIT_AUTH_FAILED'`: "기한까지 가승인이 걸리지 않아 자동 취소, 청구 없음", `'DEPOSIT_UNPAID'`: "기한까지 예약금이 결제되지 않아 자동 취소, 청구 없음"), 고객·직원이 적은 취소 사유는 내부용이라 빈 값 | 코드 계산 문장 (`reservations.cancel_reason`) | HTML 이스케이프 (기본 본문은 `<p data-if="cancel_reason">` 로 빈 값이면 문단째 숨김) |

> **프리셋 블록과 빈 값 숨김 (`data-if`):** 콘솔 편집기의 `블록` 메뉴는 `GET /admin/mail-template-presets` 의 **편집 가능한 HTML** 을 넣는다. 예약 상세 표(항목명은 일반 글자, 값은 `[[reservation_code]]` 등 인라인 변수)와 예약 관리 버튼(`<a href="[[manage_url]]">`, 글자 수정 가능)이며, 자동 메일 기본 본문도 같은 HTML을 쓴다. 요소에 `data-if="<변수>"` 가 있으면(`tr`·`p`·`div`·`span`·`a`) 발송 시 그 변수 값이 비면 요소째 뺀다 — 프리셋의 주소·예약금(`$0` 포함)·고객 요청사항 행, Google Maps 링크(`https` 아님), 관리 버튼(안전한 링크 없음)에 쓴다. 인라인 요소를 먼저 판단한 뒤 행 단위를 판단한다. 변수를 쉼표로 여러 개 적으면(`data-if="reservation_date,reservation_time"`) 모두 비었을 때만 뺀다. 콘솔은 표 셀 메뉴의 `값 없으면 숨김` 토글로 그 행에 든 변수를 자동으로 조건에 넣는다(변수를 고르지 않음, 변수 없는 행은 비활성).

> **자동 메일 기본값:** `DEPOSIT_VOIDED`/`DEPOSIT_REFUNDED` 는 `release_amount` 가 주어지지 않으면 예약금 금액을, `DEPOSIT_CAPTURED` 는 `penalty_rate` 기본값 100%를 쓴다. 자동 메일별 허용 변수는 `GET /admin/system-mail-templates` 의 `variables[]` 로 내려준다.

### 4.4 XSS / HTML Injection 방지 및 TipTap 이메일 렌더링 규약

1. **사용자 입력 HTML 이스케이프:** `[[customer_name]]`, `[[notes]]`, `[[custom_note]]` 등 외부·사용자 입력에서 유래한 모든 변수는 본문 및 제목에 치환하기 전 반드시 HTML 엔티티(`&`, `<`, `>`, `"`, `'`)로 이스케이프한다. (예약자 이름에 `<script>` 또는 `<a href="phishing">`을 삽입해 이메일 수신자나 관리자를 공격하는 HTML Injection 차단)
2. **URL 속성 보호 (`href="[[manage_url]]"`):** `href` 속성에 주입되는 URL 변수는 `https://` 스킴(로컬 개발용 `http://localhost` 접두 포함)만 허용하고 `encodeURI` / 속성 이스케이프를 적용해 `javascript:` 프로토콜 주입 및 속성 탈출(`" onclick=...`)을 차단한다.
3. **TipTap 저장 시 서버 측 HTML Sanitization (수동 템플릿):**
   - 콘솔 TipTap 에디터로 저장되는 `body_html`은 저장·미리보기 시 백엔드 `sanitizeTemplateHtml`(허용 목록 방식, `sanitize-html`)을 거친다(2026.12.14 차단 목록 → 허용 목록).
   - **허용 대상:** 본문·표·목록·링크·이미지 태그(`p`, `br`, `hr`, `div`, `span`, `h1`~`h6`, `blockquote`, `pre`, `strong`, `b`, `em`, `i`, `u`, `s`, `sub`, `sup`, `font`, `ul`, `ol`, `li`, `a`, `img`, `table`, `thead`, `tbody`, `tfoot`, `tr`, `td`, `th`)와 속성(`style`, `data-if`, `role`, `title`, 표 배치 속성, `a` 의 `href`·`target`·`rel`, `img` 의 `src`·`alt`, `font` 의 `color`·`size`·`face`), 주소 스킴 `http`·`https`·`mailto`(`[[manage_url]]` 같은 변수는 그대로 통과).
   - **제거 대상:** 그 밖의 모든 태그(`<script>`·`<style>`·`<iframe>`·`<form>`·`<svg>` 등, `script`·`style` 은 내용까지)와 속성(모든 `on*` 이벤트 핸들러 포함), `javascript:`·`data:` 주소.
   - **미적용:** 태그·속성 화이트리스트, `href`/`src` 스킴 제한, `<style>` 제거는 적용하지 않는다(화이트리스트 기반 Sanitizer는 미구현).
4. **이메일 인라인 CSS 변환:** Gmail·Apple Mail·Outlook은 외부/head `<style>`을 제거하는 경우가 많으므로, 이메일 발송 직전 표준 브랜드 레이아웃(헤더/푸터 — 푸터 첫 문장 `All reservation times are in Korea time.` 이 시간대 안내)으로 래핑한다. 고객 메일 문구(항목명 `Date & Time`, 푸터, 가승인 기한 문장 등)에는 `KST` 표기를 쓰지 않고 `Korea time` 으로만 적는다(v0.10.1, 마이그레이션 `0022_mail_drop_kst` 가 배포된 본문의 `Date &amp; Time (KST)`·`Korea time (KST)` 를 치환). 값 계산은 그대로 KST 기준이다. 브랜드 외곽과 프리셋 블록은 처음부터 **인라인 `style="..."` 속성** 으로 작성되어 있으며, 저장된 본문에 대한 별도 CSS 인라인 변환(Inlining) 단계는 없으므로 템플릿 본문도 인라인 스타일로 작성한다.
5. **브랜드 헤더 로고:** 모든 고객 메일(자동·수동 템플릿) 헤더는 흰 배경 가운데에 왕비집 공식 로고(126×48px 표시)와 `WANGBIJIB · 왕비집`·태그라인을 두고 하단에 브랜드색(`#8B2635`) 3px 선을 긋는다. 이미지를 차단하는 메일 앱에서는 `alt` 텍스트로 대체된다. **로고 위치 (2026.12.14):** 메일용 로고는 api 가 직접 제공한다 — 파일은 api 저장소 `assets/public/brand/wangbijib-logo.png`, 주소는 `{API_BASE_URL}/assets/brand/wangbijib-logo.png`(`API_BASE_URL` 은 `/api/v1` 포함, 필수 환경변수; `GET`, 인증 없음, 1일 캐시). 실제 발송과 콘솔 미리보기는 같은 주소를 쓴다(미리보기가 실제 메일과 다르면 깨진 로고를 발견할 수 없으므로 예약 사이트 사본으로 대체하지 않는다). 메일 앱은 이미지를 공개 주소로만 불러오므로 파일을 메일에 넣지 않는다. **로고 교체 시** 세 저장소의 `wangbijib-logo.png`(api `assets/public/brand/` — 메일, booking `public/brand/` — 예약 사이트 화면과 이미 발송된 옛 메일, console `public/brand/` — 콘솔 화면)를 함께 바꾼다. 화면용 로고는 각 앱이 자기 정적 파일로 가진다(api 장애 때도 화면이 온전히 뜨도록 api 로 합치지 않는다). booking 의 파일은 옛 메일이 가리키므로 지우거나 경로를 바꾸지 않는다.
6. **메일 서명 로고 (v1.4.0):** 서명 로고(160×160 JPEG)는 Gmail 서명 이미지 주소(`ci3.googleusercontent.com/mail-sig/…`)에서 api 저장소 `assets/public/brand/wangbijib-signature-logo.jpg` 로 옮겨 `{API_BASE_URL}/assets/brand/wangbijib-signature-logo.jpg` 로 제공한다(헤더 로고와 같은 라우트·1일 캐시). 옮긴 이유: 콘솔 CSP `img-src` 가 `'self'`·`data:`·api 도메인만 허용해 미리보기에서 Gmail 주소 이미지가 깨졌다(실제 메일은 정상). 허용 도메인을 늘리는 대신 api 자산으로 옮겨 미리보기와 발송이 같은 주소를 쓴다. 마이그레이션 `0031_mail_signature` 가 저장된 템플릿의 서명 표(로고 `mail-sig/` 를 감싼 `<table>`)만 `[[signature]]` 로 바꾸고 나머지 본문은 그대로 둔다. 서명 초기값은 서명을 고친 템플릿이 정확히 1개면 그 서명, 아니면 시드 서명이다. 서명 표 경계를 찾지 못하거나 표가 중첩되면 그 템플릿은 바꾸지 않고 `NOTICE` 만 남긴다.
7. **발신자 프로필 사진(받은편지함 아바타):** 메일 본문이 아니라 수신 측(Gmail·Apple Mail·Yahoo 등)이 표시하며 Brevo 설정으로는 지정할 수 없다. BIMI(DMARC 강제 정책 + SVG Tiny PS 로고 + DNS 레코드, Gmail·Apple Mail은 VMC/CMC 인증서 필요)로 설정한다. 로고 `assets/public/brand/wangbijib-bimi.svg`(SVG Tiny PS)는 api 가 `{API_BASE_URL}/assets/brand/wangbijib-bimi.svg`(`GET`, 인증 없음, 1일 캐시, `image/svg+xml` — 메일 로고와 같은 공용 라우트 `GET /api/v1/assets/brand/:file`)로 제공하고 DNS `default._bimi` 레코드가 이 주소를 가리킨다(v1.1.0). 절차는 setup-checklist 참고.

---

## 5. 이메일 오타 감지 (Damerau-Levenshtein) 및 바운스 복구 정책

### 5.1 15개 주요 도메인 Damerau-Levenshtein 오타 감지

외국인 고객의 다양한 해외·아시아 이메일 도메인 오타를 포괄적으로 감지하기 위해, **15개 기준 도메인** 을 대상으로 **Damerau-Levenshtein 편집 거리 `<= 2`** (인접 문자 전치·삽입·삭제·치환 포함) 알고리즘을 적용해 오타 도메인을 감지하고 교정 추천(`suggestedEmail`)을 생성한다.

| 권역 | 기준 도메인 목록 (총 15종) | 개수 |
|---|---|---:|
| **글로벌 주요 도메인** | `gmail.com`, `icloud.com`, `yahoo.com`, `hotmail.com`, `outlook.com`, `live.com`, `me.com` | 7 |
| **아시아·보안 도메인** | `yahoo.co.jp`, `yahoo.com.tw`, `qq.com`, `163.com`, `naver.com`, `daum.net`, `hanmail.net`, `protonmail.com` | 8 |

- **다른 국가 코드 예외:** 입력 도메인과 기준 도메인이 **마지막 라벨만 다르고 둘 다 2글자** 이면, 입력 쪽 라벨을 JavaScript 내장 국가 목록(`new Intl.DisplayNames(['en'], { type: 'region' })`)으로 확인해 실제 국가 코드면 그 기준 도메인은 추천하지 않는다(예: `yahoo.com.hk`·`yahoo.com.sg`·`yahoo.co.uk` 는 추천 없음, 없는 코드 `yahoo.com.tq` 는 `yahoo.com.tw` 추천). API·Booking 두 구현이 같은 규칙을 쓴다.
- **단일 기준 계산 (백엔드):** 관리자 콘솔의 바운스·오타 목록 및 예약 상세에 표시되는 **`suggestedEmail`** 은 백엔드가 단일 로직으로 계산해 제공한다(교정 추천 전용이며 다른 예약과의 매칭에는 사용하지 않는다).
- **클라이언트 경량 매처 (Booking 웹):** 고객 예약 화면(`wangbijib-rms-booking`)에서는 입력 즉시 오타 주의 안내를 제공하기 위해 동일한 15개 기준 도메인 기반의 경량 Damerau-Levenshtein 매처를 클라이언트 측에서 병행 실행한다.

### 5.2 Brevo Webhook 바운스 처리 및 오타 교정 시 관리 링크 무효화

1. **Webhook 수신 (`POST /api/v1/webhooks/brevo`):**
   - Brevo Webhook 인증(Secret 토큰/서명 검증) 실패 시 `401 UNAUTHORIZED` 반환.
   - `webhook_events(provider='brevo', external_event_id)`로 멱등 처리.
   - `delivered` → `email_logs.status = 'DELIVERED'`.
   - `hard_bounce`, `soft_bounce`, `blocked`, `invalid_email` → `email_logs.status = 'BOUNCED'`, `bounced_at = NOW()`, `error_message` 저장.
   - **`email_logs`만 갱신:** Webhook은 `reservations`를 갱신하지 않는다. 예약의 `emailBounceStatus`는 조회 시 `email_logs`에서 산출한다 — 현재 `guest_email`로 보낸 최신 `email_logs` 행이 `BOUNCED`이면 `BOUNCED`, 이전(다른) 주소에만 바운스 행이 있고 현재 주소에는 바운스가 없으면 `CORRECTED`, 그 외 `NONE`. `GET /admin/reservations`의 `emailBounceStatus` 필터는 `EXISTS`/`LATERAL` 서브쿼리와 `email_logs(reservation_id, recipient_email, created_at DESC)` 인덱스로 처리한다.
   - **순서 역전 방어 (Order-Guard):** 상태가 수신 주소별 로그에서 산출되므로, 지연 도착한 과거 주소의 바운스 이벤트는 교정된 현재 주소의 상태에 영향을 주지 않는다. 시스템알림 `[예약] 고객 메일 - 반송` 알림은 **`email_logs.recipient_email === reservations.guest_email`** 인 경우에만 발송한다.
2. **콘솔 이메일 오타 교정 및 재발송 (`POST /admin/reservations/:id/email/correct-and-resend`):**
   - 관리자가 교정된 `newEmail`을 제출하면:
     1. 이메일 형식 검증 및 소문자 정규화 후 `reservations.guest_email = newEmail` 갱신(`emailBounceStatus`는 이전 주소의 바운스 로그로부터 `CORRECTED`로 산출되며 별도 컬럼 갱신 없음).
     2. **보안 핵심 — 관리 링크 무효화(버전 +1):** 오타 주소의 실제 제3자가 기존 확인 메일을 수신했을 가능성을 원천 차단하기 위해 **`manage_token_version`을 1 올려 기존 관리 링크를 즉시 무효화하고 새 버전의 HMAC 관리 링크를 발급** 한다.
     3. 새 관리 링크가 담긴 `BOOKING_CONFIRMED` 이메일을 교정된 주소로 발송하고 `email_logs` 및 감사 로그(`EMAIL_CORRECT_RESEND`)를 기록한다.

---

## 6. `local` / `dev` 환경 오발송 원천 차단 가드레일

개발·테스트·스테이징 환경에서 실제 고객 이메일이나 운영 매장 텔레그램 방으로 테스트 알림이 오발송되는 사고를 코드·인프라 계층에서 원천 차단한다.

| 환경 (`APP_ENV`) | 이메일 (`EmailProviderPort`) | 텔레그램 (`TelegramNotifierPort`) |
|---|---|---|
| **`prod`** | `BrevoEmailAdapter`로 실제 수신자 발송 | `branches.telegram_chat_id` + `telegram_channels`의 `HQ` + `ALERT`(미설정 시 `HQ` 폴백) 실제 발송, 기술 경보는 `TELEGRAM_CHAT_ID_TEST`(DEV 채널)에 `[PROD] ` 접두어로 발송 |
| **`local` / `dev`** | **`DevGuardEmailAdapter` 강제 검사:** <br>- `EMAIL_DRY_RUN=true`이면 Brevo API를 호출하지 않고 **발송 차단(Dry-Run)** 후 로그·`email_logs` 기록만 남김<br>- `EMAIL_DRY_RUN=false`이면 제목에 `[DEV]` 접두어를 붙여 실제 발송(수신자 허용 목록 없음 — PR #24 결정, 실발송 점검 시에만 잠시 `false`) | **`DevGuardTelegramAdapter` 강제 테스트 채널 리다이렉트:** <br>- `branches.telegram_chat_id`, `telegram_channels`(`HQ`·`ALERT`) 값을 **무조건 무시** <br>- 모든 메시지를 **`TELEGRAM_CHAT_ID_TEST`** 로 강제 리다이렉트하고 원본 메시지 앞에 `[DEV]`(`dev`)·`[LOCAL]`(`local`) 접두어만 붙여 발송(1.3절, 원래 대상·환경 줄 없음)<br>- `TELEGRAM_CHAT_ID_TEST` 미설정 시 발송 스킵(`telegram_logs.status = 'SKIPPED'`) — 원래 대상 chat으로 폴백하지 않음 |

> **환경 기동 검증:** `APP_ENV === 'prod'`에서 `EMAIL_API_KEY`, `EMAIL_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID` 중 하나라도 누락되면 서버 부팅 단계에서 fail-fast로 기동을 중단한다. 채널 chat ID는 DB 값이므로 기동 검증 대상이 아니다(`HQ` 미설정 시 로그 없이 발송 생략 + `ADMIN` 콘솔 배너, `ALERT` 미설정 시 `HQ` 폴백). 반대로 `APP_ENV !== 'prod'`에서는 DB(`telegram_channels`·`branches.telegram_chat_id`)에 운영 chat ID가 들어 있더라도 가드레일이 이를 무시하고 `TELEGRAM_CHAT_ID_TEST`로만 보내므로 운영 채널 오발송이 구조적으로 불가능하다.
