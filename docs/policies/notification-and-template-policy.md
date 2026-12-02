# Wangbijib RMS — 알림 및 이메일 템플릿 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**버전:** Draft 0.5  
**최근작성일:** 2026.12.02 22:00:00  
**적용 범위:** 트랜잭션 이메일 발송·바운스 처리, 매장 텔레그램 알림, 다국어 템플릿 관리 (`wangbijib-rms-api`, `wangbijib-rms-console`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

## 1. 목적 및 채널 아키텍처 (Port / Adapter)

본 문서는 고객 이메일(Brevo)과 매장 직원 텔레그램 알림의 발송 기준, 비롤백·재발송 규약, 2트랙 다국어 메일 템플릿 보호 및 보안(XSS 방지), 이메일 오타 감지 및 바운스 복구, 비운영(`local`/`dev`) 오발송 차단 가드레일을 정의한다.

### 1.1 사용 제공사 및 추상화 경계

| 채널 | 제공사 | 백엔드 포트(Interface) | 어댑터 구현체 | 발신 / 수신 기준 |
|---|---|---|---|---|
| **고객 이메일** | **Brevo** (Transactional Email API) | `EmailProviderPort` | `BrevoEmailAdapter` (운영)<br>`DryRunEmailAdapter` (로컬/개발 차단) | `From`: `Wangbijib Reservation <noreply@wangbijib-restaurant.com>`<br>`Reply-To`: `wangbijib@gmail.com` (SPF·DKIM·DMARC 필수) |
| **매장 알림** | **Telegram Bot API** (`sendMessage`) | `TelegramNotifierPort` | `TelegramBotAdapter` (운영)<br>`TestRedirectTelegramAdapter` (로컬/개발 강제 리다이렉트) | 지점 채널(`branches.telegram_chat_id`) + 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`)<br>*(지점 채널 미설정 시 본사 채널 단독 발송)* |

> 도메인 서비스는 `EmailProviderPort`와 `TelegramNotifierPort` 인터페이스만 의존하므로, 향후 이메일 발송량 증가로 AWS SES 등으로 교체하더라도 비즈니스 로직을 변경하지 않는다.

---

## 2. 이벤트별 알림 발송 매트릭스

| 이벤트 | 고객 이메일 (Brevo) | 지점 텔레그램 | 본사 HQ 텔레그램 | 사용 시스템 템플릿 코드 / 비고 |
|---|:---:|:---:|:---:|---|
| **신규 예약 확정 (1~8인)** | **발송** | **발송** | **발송** | `BOOKING_CONFIRMED` (관리 링크 포함) |
| **단체 예약 생성 (`PENDING_PAYMENT`)** | 미발송 | 미발송 | 미발송 | 15분 내 결제 완료 후 확정 시점에 발송 |
| **단체 보증금 가승인 & 확정** | **발송** | **발송** | **발송** | `BOOKING_CONFIRMED` (보증금 홀드 금액·만료 안내 포함) |
| **15분 TTL 만료 (`EXPIRED`)** | 미발송 *(단, 지연 승인 자동 `Void` 발생 시 발송)* | 미발송 | 지연 승인 `Void` 시만 **발송** | 지연 승인 자동 해제 시 `PAYMENT_EXPIRED_VOIDED` |
| **보증금 해제 (`Void` — 정상 방문)** | **발송** | **발송** | **발송** | `DEPOSIT_VOIDED` (청구 `$0`·전액 해제 안내, 카드사 반영 3~7영업일 소요 가능) |
| **보증금 매입 (`Capture` — 노쇼 확정 / 수동 매입)** | **발송** | **발송** | **발송** | `DEPOSIT_CAPTURED` (위약금 매입 금액·사유 안내) |
| **보증금 환불 (`Refund` — 본사 오조작 복구)** | **발송** | **발송** | **발송** | `DEPOSIT_REFUNDED` (환불 완료 안내) |
| **예약 변경 (고객 셀프 / 관리자 수정)** | **발송** *(관리자 메모만 수정 시 미발송)* | **발송** *(일시·지점·인원·요청 변경 시)* | **발송** | `BOOKING_MODIFIED` |
| **예약 취소 (고객 셀프 / 관리자 취소)** | **발송** | **발송** | **발송** | `BOOKING_CANCELLED` (9인+ 보증금 4단계 위약금 결과 포함: **0% 전액 해제(`Void`) / 50% 위약금 매입 + 잔여 50% 홀드 해제(`Partial Capture`) / 100% 위약금 전액 매입(`Full Capture`)** 금액 명시) |
| **비회원 관리 링크 재발송** (`resend-link`) | **발송** | 미발송 | 미발송 | `MANAGE_LINK_RESEND` (새 회전 토큰 포함) |
| **이메일 오타 교정 및 재발송** (`correct-and-resend`) | **발송** | 미발송 | **발송** *(교정 이력)* | `BOOKING_CONFIRMED` (새 회전 토큰 포함) |
| **중복 예약 감지 (자동)** | 미발송 | 미발송 | **발송** | 본사 중복 확인 경보 |
| **중복 확인 메일 발송** (`duplicates/:id/send-mail`) | **발송** | 미발송 | 미발송 | `DUPLICATE_CHECK` (`mail_sent_at` 기록) |
| **수동 템플릿 메일 발송** (`email/send-template`) | **발송** | 미발송 | 미발송 | 관리자 선택 템플릿 ( **`SYSTEM` · `CUSTOM` 모두 선택 가능**, 예: 대체 지점 안내, 확정 안내 재발송) |
| **운영 시스템 경보** (이메일 바운스, 가입 승인 대기, PayPal 29일 만료 D-3/만료, PG-DB 불일치) | 미발송 | 미발송 | **발송** | 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`) 단독 발송 |

> **취소 확인 메일(`BOOKING_CANCELLED`) 9인+ 보증금 위약금 표기 규칙:**
> - **위약금 0% (`Void`, D-3 이전 취소 또는 관리자 위약금 면제):** 위약금 비율(`0%`), 청구 금액(`$0 USD`), 전액 가승인 해제 금액(`[[release_amount]]`) 및 카드사 해제 반영 3~7영업일 안내를 표시한다.
> - **위약금 50% (`Partial Capture`, D-2 취소):** 위약금 비율(`50%`), 위약금 청구 금액(`[[penalty_amount]]`), 잔여 50% 가승인 자동 해제 금액(`[[release_amount]]`) 및 카드사 해제 반영 3~7영업일 안내를 함께 표시한다.
> - **위약금 100% (`Full Capture`, D-1·당일 취소):** 위약금 비율(`100%`), 전액 청구 금액(`[[penalty_amount]]`), 해제 금액 `$0 USD` (환불 불가)를 명확히 안내한다.
>
> **텔레그램 메시지 본문 보안 원칙:** 텔레그램 알림에는 예약번호, 지점명, 일시, 인원, 고객명, 연락처, 보증금 상태, `notes`(고객 요청사항), `internal_notes`(직원 공유 메모)를 포함할 수 있으나, **`private_notes`(내부 전용 비공개 메모)와 비회원 관리 링크 원본 토큰(`manage_url`)은 절대 포함하지 않는다.**

---

## 3. 비롤백 원칙 및 실패 가시성·재발송 정책

### 3.1 비롤백 원칙 (Non-Blocking & Non-Rollback)

- 이메일(Brevo) 또는 텔레그램(Telegram Bot API)의 네트워크 장애, 지연, 일시적 5xx 오류는 **예약 생성·변경·취소·결제 DB 트랜잭션을 절대 롤백하지 않는다.**
- 모든 외부 알림은 DB 트랜잭션 커밋 이후 비동기(또는 요청 후처리)로 실행하며, 일시적 네트워크/5xx 오류에 한해 경량 지수 백오프 재시도(최대 2회, 4xx 영구 오류 제외)를 수행한다.

### 3.2 실패 가시성 (`telegram_logs` 전용 테이블 및 `MANAGER` 노출 보장)

- **이메일 실패:** `email_logs` 테이블에 `status = 'FAILED'` 또는 `'BOUNCED'`와 `error_message`를 기록하고, `GET /admin/reservations/:id`의 `emailLogs` 배열로 반환한다.
- **텔레그램 이력 (`telegram_logs`) 및 요약 상태:** 텔레그램 발송 이력은 전용 테이블 **`telegram_logs`** (`target_type`: `'BRANCH' | 'HQ'`, `status`: `'SENT' | 'FAILED' | 'SKIPPED'`, `error_message`, `sent_at`)에 채널별 건 단위로 기록한다. 또한 `reservations` 테이블에 요약 컬럼 **`telegram_status`** 및 **`telegram_last_sent_at`** 을 유지하여 목록·상세 화면에서 발송 상태를 즉시 식별한다.
- **권한 가시성 보장:** `GET /admin/reservations/:id` 응답에 `telegramLogs` 배열과 요약 상태(`telegramStatus`, `telegramLastSentAt`)를 포함하므로, `ADMIN` 전용 감사 로그에 접근할 수 없는 **할당 지점의 `MANAGER`와 `VIEWER`도 예약 상세 화면에서 실패 여부를 즉시 인지하고 재발송할 수 있다.**

### 3.3 텔레그램 수동 재발송 쿨다운 및 대상 선택

`POST /admin/reservations/:id/notify/telegram` 호출 시 아래 규칙을 적용한다.

- **쿨다운:** 동일 예약에 대한 수동 재발송은 **`telegram_logs`의 최근 발송 시각(`sent_at`) 기준 60초 쿨다운** 을 적용한다. 60초 이내 중복 호출 시 `429 RATE_LIMITED`(`Retry-After` 헤더 포함)를 반환하여 채팅방 도배를 방지한다.
- **대상 채널 선택 (`targets` 배열):**
  - `targets: ["BRANCH", "HQ"]` (기본값): 지점 채널 + 본사 HQ 채널 모두 발송
  - `targets: ["BRANCH"]`: 해당 지점 채널(`branches.telegram_chat_id`)만 선택 재발송 (지점 채널 미설정 시 `400 VALIDATION_ERROR`)
  - `targets: ["HQ"]`: 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`)만 선택 재발송
- 발송 결과는 대상 채널별로 `telegram_logs`에 기록하고, `reservations.telegram_status` 및 `reservations.telegram_last_sent_at`을 갱신한 뒤 `activity_logs`(`TELEGRAM_RESEND`)에 남긴다.

---

## 4. 2트랙 다국어 메일 템플릿 및 보안 정책

### 4.1 2트랙 구조 (`template_type`), 다국어 폴백 체인 및 `requires_alt_branch`

- **2트랙 분리 (`template_type`):** `mail_templates` 테이블은 시스템 연동 자동 메일( **`SYSTEM`** )과 직원 수동 템플릿( **`CUSTOM`** )을 `template_type` 컬럼으로 명확히 분리한다.
  - **`SYSTEM`:** `code IS NOT NULL`. 부분 유니크 인덱스 **`UNIQUE (code, locale) WHERE code IS NOT NULL`** 으로 언어별 1:1 관리한다.
  - **`CUSTOM`:** `code IS NULL`. 지점 운영·고객 응대 목적의 수동 템플릿을 복수 생성·관리한다.
- **대체 지점 필요 여부 명시 (`requires_alt_branch BOOLEAN`):** 대체 지점 선택 필수 여부는 명시적 DB 컬럼 **`requires_alt_branch BOOLEAN NOT NULL DEFAULT false`** 로 선언한다. `requires_alt_branch = true`인 템플릿 발송 시 `altBranchId`가 누락되면 `400 VALIDATION_ERROR`를 반환한다.
- **지원 언어 (`locale`):** `en` (기본), `ko` (1차 지원), `ja`, `zh` (단계 확장).
- **조회 폴백 체인:**
  1. `(code, reservation.locale)`에 해당하는 `SYSTEM` 템플릿 조회
  2. 존재하지 않으면 **`(code, 'en')`** 기본 영문 템플릿으로 자동 폴백
  3. 영문 기본 `SYSTEM` 템플릿은 초기 시드로 보장하며 생성·삭제·비활성화를 API 레벨에서 원천 차단한다.

### 4.2 2트랙 템플릿 권한 및 수동 발송 정책 (`SYSTEM` vs `CUSTOM`)

| 구분 (`template_type`) | 식별 기준 | 조회 | 생성 | 수정 | 삭제 / 비활성화 | 수동 발송 (`send-template`) |
|---|---|:---:|:---:|:---:|:---:|:---:|
| **`SYSTEM` (시스템 템플릿)** | `template_type = 'SYSTEM'` (`code IS NOT NULL`) | `ADMIN` / `MANAGER` / `VIEWER` | 시스템 시드·마이그레이션 전용 (API 차단) | **`ADMIN` 전용** (`subject`, `body_html`, `requires_alt_branch`) | **원천 금지** (`409 SYSTEM_TEMPLATE_PROTECTED`) | **선택 가능** (`ADMIN` / `MANAGER`) |
| **`CUSTOM` (직원 수동 템플릿)** | `template_type = 'CUSTOM'` (`code IS NULL`) | `ADMIN` / `MANAGER` / `VIEWER` | `ADMIN` / `MANAGER` | `ADMIN` / `MANAGER` | `ADMIN` / `MANAGER` | **선택 가능** (`ADMIN` / `MANAGER`) |

- **수동 발송 화면 통합 선택 원칙:** 관리자의 수동 메일 발송 화면(`POST /admin/reservations/:id/email/send-template`)에서는 **`CUSTOM` 템플릿뿐만 아니라 `SYSTEM` 템플릿도 함께 선택해 발송할 수 있다.** (예: 예약 확정 안내 재발송, 보증금 안내 재발송 등)
- **보호 대상 `SYSTEM` 코드 (`code`):**
  - `BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`
  - `DEPOSIT_VOIDED`, `DEPOSIT_CAPTURED`, `DEPOSIT_REFUNDED`
  - `MANAGE_LINK_RESEND`, `DUPLICATE_CHECK`, `PAYMENT_EXPIRED_VOIDED`

### 4.3 치환 변수(`[[...]]`) 사전

레거시 Google Sheets에서 이관된 기존 템플릿과의 하위 호환성을 유지하면서 신규 예약번호·셀프 관리 링크 변수를 함께 지원한다.

| 변수명 | 설명 | 값 출처 | 이스케이프 / 검증 규칙 |
|---|---|---|---|
| `[[customer_name]]` | 예약자 성명 | `reservations.guest_name` | **HTML 이스케이프 필수** |
| `[[pax]]` | 예약 인원 | `reservations.pax` | 정수 문자열 |
| `[[reservation_code]]` | 예약번호 (`WBJ-...`) | `reservations.reservation_code` | 영숫자·하이픈 |
| `[[reservation_date]]` | 방문 일자 (`YYYY-MM-DD`, KST) | `reservations.reserved_date` | 날짜 포맷 |
| `[[reservation_time]]` | 방문 시각 (`HH:mm`, KST) | `reservations.slot_time` | 시각 포맷 |
| `[[branch_name_en]]` | 지점 영문명 | `branches.name_en` | HTML 이스케이프 |
| `[[branch_name_ko]]` | 지점 한글명 | `branches.name_ko` | HTML 이스케이프 |
| `[[branch_address]]` | 지점 주소 | `branches.address` | HTML 이스케이프 |
| `[[branch_google_link]]` | 지점 Google Maps URL | `branches.google_map_link` | `https://` 검증 + URL 인코딩 |
| `[[deposit_amount]]` | 보증금 금액 (예: `$100 USD`) | `reservations.deposit_amount` | 포맷 문자열 |
| `[[deposit_status]]` | 보증금 상태 라벨 | `reservations.deposit_status` | 시스템 상수 |
| `[[penalty_rate]]` | 취소 위약금 비율 (`0%`, `50%`, `100%`) | `reservation_payments.penalty_rate` | 정수·퍼센트 포맷 (`BOOKING_CANCELLED`) |
| `[[penalty_amount]]` | 취소 위약금 청구(매입) 금액 (예: `$0 USD`, `$50 USD`, `$100 USD`) | `reservation_payments.captured_amount` (미매입 시 `$0 USD`) | 포맷 문자열 (`BOOKING_CANCELLED`) |
| `[[release_amount]]` | 가승인 해제(반환) 금액 (예: `$100 USD`, `$50 USD`, `$0 USD`) | `authorized_amount - captured_amount` (전액 `Void` 시 `authorized_amount`) | 포맷 문자열 (`BOOKING_CANCELLED`) |
| `[[manage_url]]` | 비회원 셀프 관리 URL (`/r/:token`) | 서버 생성 보안 URL | **`https://` 화이트리스트 + URL 인코딩 보호** |
| `[[notes]]` | 고객 요청사항 | `reservations.notes` | **HTML 이스케이프 필수** (줄바꿈은 이스케이프 후 `<br>`) |
| `[[alt_branch_name_en]]` | 대체 안내 지점 영문명 | 선택 `altBranchId` | HTML 이스케이프 (`requires_alt_branch = true`일 때 누락 시 `400 VALIDATION_ERROR`) |
| `[[alt_branch_address]]` | 대체 안내 지점 주소 | 선택 `altBranchId` | HTML 이스케이프 |
| `[[alt_branch_google_link]]` | 대체 안내 지점 Google Maps URL | 선택 `altBranchId` | `https://` 검증 + URL 인코딩 |
| `[[duplicate_reservation_list]]` | 중복 의심 예약 목록 HTML | 서버 렌더링 안전 목록 | 각 예약 필드 이스케이프 후 서버 측 생성 |
| `[[duplicate_count]]` | 중복 의심 건수 | 그룹 멤버 수 | 정수 문자열 |
| `[[custom_note]]` | 수동 발송 시 관리자 추가 문구 | 요청 `variables.customNote` | **HTML 이스케이프 필수** |

### 4.4 XSS / HTML Injection 방지 및 TipTap 이메일 렌더링 규약

1. **사용자 입력 HTML 이스케이프:** `[[customer_name]]`, `[[notes]]`, `[[custom_note]]` 등 외부·사용자 입력에서 유래한 모든 변수는 본문 및 제목에 치환하기 전 반드시 HTML 엔티티(`&`, `<`, `>`, `"`, `'`)로 이스케이프한다. (예약자 이름에 `<script>` 또는 `<a href="phishing">`을 삽입해 이메일 수신자나 관리자를 공격하는 HTML Injection 차단)
2. **URL 속성 보호 (`href="[[manage_url]]"`):** `href` 속성에 주입되는 URL 변수는 `https://` 스킴만 허용하고 `encodeURI` / 속성 이스케이프를 적용해 `javascript:` 프로토콜 주입 및 속성 탈출(`" onclick=...`)을 차단한다.
3. **TipTap 저장 시 서버 측 HTML Sanitization:**
   - 콘솔 TipTap 에디터로 저장되는 `body_html`은 백엔드에서 화이트리스트 기반 Sanitizer(예: `sanitize-html` / `DOMPurify`)를 통과해야 한다.
   - **허용 태그:** `p`, `br`, `strong`, `b`, `em`, `i`, `u`, `s`, `h1`, `h2`, `h3`, `h4`, `ul`, `ol`, `li`, `blockquote`, `hr`, `a`, `span`, `div`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `img`.
   - **허용 속성 제한:** `a`는 `href` (`https://`, `mailto:`, `[[...]]` 치환자만 허용), `target`, `rel`; `img`는 `src` (`https://`만 허용), `alt`, `width`, `height`. 모든 `on*` 이벤트 핸들러, `<script>`, `<iframe>`, `<form>`, `<style>` 내 위험 표현식은 무조건 제거한다.
4. **이메일 인라인 CSS 변환:** Gmail·Apple Mail·Outlook은 외부/head `<style>`을 제거하는 경우가 많으므로, 이메일 발송 직전 표준 브랜드 레이아웃(헤더/푸터/KST 기준 안내)으로 래핑하고 CSS 스타일을 **인라인 `style="..."` 속성으로 변환(Inlining)** 하여 발송한다.

---

## 5. 이메일 오타 감지 (Damerau-Levenshtein) 및 바운스 복구 정책

### 5.1 15개 주요 도메인 Damerau-Levenshtein 오타 감지

외국인 고객의 다양한 해외·아시아 이메일 도메인 오타를 포괄적으로 감지하기 위해, **15개 기준 도메인** 을 대상으로 **Damerau-Levenshtein 편집 거리 `<= 2`** (인접 문자 전치·삽입·삭제·치환 포함) 알고리즘을 적용해 오타 도메인을 감지하고 교정 추천(`suggestedEmail`)을 생성한다.

| 권역 | 기준 도메인 목록 (총 15종) | 개수 |
|---|---|---:|
| **글로벌 주요 도메인** | `gmail.com`, `icloud.com`, `yahoo.com`, `hotmail.com`, `outlook.com`, `live.com`, `me.com` | 7 |
| **아시아·보안 도메인** | `yahoo.co.jp`, `yahoo.com.tw`, `qq.com`, `163.com`, `naver.com`, `daum.net`, `hanmail.net`, `protonmail.com` | 8 |

- **단일 기준 계산 (백엔드):** 관리자 콘솔의 바운스·오타 목록 및 예약 상세에 표시되는 **`suggestedEmail`** 과 중복 예약 자동 감지의 이메일 도메인 정규화는 백엔드가 단일 로직으로 계산해 제공한다.
- **클라이언트 경량 매처 (Booking 웹):** 고객 예약 화면(`wangbijib-rms-booking`)에서는 입력 즉시 오타 주의 안내를 제공하기 위해 동일한 15개 기준 도메인 기반의 경량 Damerau-Levenshtein 매처를 클라이언트 측에서 병행 실행한다.

### 5.2 Brevo Webhook 바운스 처리 및 오타 교정 시 토큰 회전

1. **Webhook 수신 (`POST /webhooks/brevo`):**
   - Brevo Webhook 인증(Secret 토큰/서명 검증) 실패 시 `401 UNAUTHORIZED` 반환.
   - `webhook_events(provider='brevo', event_id)`로 멱등 처리.
   - `delivered` → `email_logs.status = 'DELIVERED'`.
   - `hard_bounce`, `soft_bounce`, `blocked`, `invalid_email` → `email_logs.status = 'BOUNCED'`, `bounced_at = NOW()`, `error_message` 저장.
   - **순서 역전 방어 (Order-Guard):** 지연 도착한 과거 바운스 이벤트가 관리자가 이미 교정한 이메일 상태를 덮어쓰지 않도록, **`email_logs.recipient_email === reservations.guest_email`** 인 경우에만 연관 예약의 `reservations.email_bounce_status = 'BOUNCED'`로 갱신하고 본사 텔레그램 경보를 발송한다.
2. **콘솔 이메일 오타 교정 및 재발송 (`POST /admin/reservations/:id/email/correct-and-resend`):**
   - 관리자가 교정된 `newEmail`을 제출하면:
     1. 이메일 형식 검증 및 소문자 정규화 후 `reservations.guest_email = newEmail`, `email_bounce_status = 'CORRECTED'` 갱신.
     2. **보안 핵심 — 관리 토큰 회전(Rotation):** 오타 주소의 실제 제3자가 기존 확인 메일을 수신했을 가능성을 원천 차단하기 위해 **기존 `manage_token_hash`를 즉시 무효화하고 새 256-bit 관리 토큰을 재발급** 한다.
     3. 새 관리 링크가 담긴 `BOOKING_CONFIRMED` 이메일을 교정된 주소로 발송하고 `email_logs` 및 감사 로그(`EMAIL_CORRECT_RESEND`)를 기록한다.

---

## 6. `local` / `dev` 환경 오발송 원천 차단 가드레일

개발·테스트·스테이징 환경에서 실제 고객 이메일이나 운영 매장 텔레그램 방으로 테스트 알림이 오발송되는 사고를 코드·인프라 계층에서 원천 차단한다.

| 환경 (`APP_ENV`) | 이메일 (`EmailProviderPort`) | 텔레그램 (`TelegramNotifierPort`) |
|---|---|---|
| **`production`** | `BrevoEmailAdapter`로 실제 수신자 발송 | `branches.telegram_chat_id` + `TELEGRAM_CHAT_ID_HQ` 실제 발송 |
| **`local` / `dev` / `test`** | **`EMAIL_DEV_ALLOWLIST` 화이트리스트 강제 검사:** <br>- 허용된 테스트 도메인/이메일만 제목에 `[DEV]` 접두어를 붙여 발송 허용<br>- 화이트리스트 외 모든 수신자는 Brevo API 호출을 **원천 차단(DryRun/Sink)** 하고 `email_logs`에 `[DRY_RUN]` 기록만 남김 | **강제 테스트 채널 리다이렉트:** <br>- `branches.telegram_chat_id` 및 `TELEGRAM_CHAT_ID_HQ` 값을 **무조건 무시** <br>- 모든 메시지를 **`TELEGRAM_CHAT_ID_TEST`** 로 강제 리다이렉트하고 본문 상단에 `[DEV][원본대상:지점명/HQ]` 태그 부착<br>- `TELEGRAM_CHAT_ID_TEST` 미설정 시 발송 스킵 + 로그 기록 |

> **환경 기동 검증:** `APP_ENV === 'production'`에서 `BREVO_API_KEY` 또는 `TELEGRAM_CHAT_ID_HQ`가 누락되면 서버 부팅 단계에서 fail-fast로 기동을 중단한다. 반대로 `APP_ENV !== 'production'`에서는 운영 텔레그램 ID(`TELEGRAM_CHAT_ID_HQ`)가 실수로 `.env.dev`에 복사되었더라도 가드레일이 이를 무시하므로 운영 채널 오발송이 구조적으로 불가능하다.
