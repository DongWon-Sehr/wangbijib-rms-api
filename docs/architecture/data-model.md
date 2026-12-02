# Wangbijib RMS — 데이터 모델 상세설계

**프로젝트명:** wangbijib-rms  
**문서 유형:** 데이터 모델 상세설계  
**버전:** Draft 0.13  
**최근작성일:** 2026.12.02 17:35:00  
**상위 문서:** [README.md](../../README.md)

---

## 1. 설계 원칙

- **DBMS:** PostgreSQL 16+ (Oracle Cloud VM 로컬 운영, 유일한 Source of Truth)
- **네이밍 규칙:** 모든 테이블명·컬럼명·인덱스명은 `snake_case`를 사용한다.
- **기본키(PK):** `public_holidays`(날짜 PK)와 `duplicate_group_members`(복합 PK)를 제외한 모든 테이블은 `UUID` (`gen_random_uuid()`)를 사용한다. 기존 Google Sheets 레거시 데이터의 UUID를 그대로 승계하여 마이그레이션 멱등성을 보장한다.
- **타임존:** 모든 생성·수정·결제·발송 시각은 `TIMESTAMPTZ`(UTC)로 저장한다. 예약 일자(`reserved_date`, `DATE`)와 슬롯 시각(`slot_time`, `TIME`)은 매장 현지 시각(`Asia/Seoul`, KST) 비즈니스 기준으로 저장하고, `reserved_at`(`TIMESTAMPTZ`)에 KST 오프셋(`+09:00`)을 결합한 정확한 시점을 함께 보관한다.
- **상태값 제약:** 상태·역할·타입 컬럼은 확장성과 마이그레이션 유연성을 고려해 `TEXT` + `CHECK` 제약(또는 애플리케이션 스키마 검증 병행)으로 관리한다.

---

## 2. 핵심 ERD

```mermaid
erDiagram
    branches ||--o{ slot_defaults : "지점 기본 슬롯"
    branches ||--o{ slot_overrides : "일자별 슬롯 재정의"
    branches ||--o{ reservations : "예약"
    branches ||--o{ user_branch_permissions : "지점 권한"

    slot_masters ||--o{ slot_defaults : "시간대 기준"
    slot_masters ||--o{ slot_overrides : "시간대 기준"

    reservations ||--o{ reservation_payments : "단체 보증금 결제"
    reservations ||--o{ duplicate_group_members : "중복 그룹 멤버"
    reservations ||--o{ email_logs : "발송 이력"

    duplicate_groups ||--o{ duplicate_group_members : "포함 예약"
    mail_templates ||--o{ email_logs : "사용 템플릿"
    admin_users ||--o{ user_branch_permissions : "접근 지점"
    admin_users ||--o{ user_oauth_accounts : "Google·Kakao 연동"
    admin_users ||--o{ admin_sessions : "HttpOnly 세션"
```

> `public_holidays`는 지점별 `time_rules` 평가 시 참조하는 기준 테이블이며, `activity_logs`는 다형적 감사 대상(`target_type`, `target_id`)을 기록하므로 FK를 걸지 않는다.

---

## 3. 테이블별 상세 스키마

### 3.1 지점·공휴일·슬롯

#### `branches` — 지점 마스터 및 운영 규칙

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 지점 ID (레거시 UUID 승계) |
| `slug` | `TEXT` | `NOT NULL UNIQUE` | URL 딥링크 식별자 (예: `jongno`, `myeongdong-central`) |
| `name_ko` | `TEXT` | `NOT NULL` | 지점명 (한국어) |
| `name_en` | `TEXT` | `NOT NULL` | 지점명 (영어, 기본 표시명) |
| `name_i18n` | `JSONB` | `NOT NULL DEFAULT '{}'` | 다국어 지점명 (`{"ja": "...", "zh": "..."}`) |
| `address` | `TEXT` | `NOT NULL DEFAULT ''` | 지점 주소 |
| `google_map_link` | `TEXT` | `NULL` | Google Maps 링크 |
| `description_i18n` | `JSONB` | `NOT NULL DEFAULT '{}'` | 다국어 지점 소개 문구 (`{"en": "...", "ko": "..."}`) |
| `promo_text` | `TEXT` | `NULL` | 지점 프로모션 배너 문구 |
| `is_new` | `BOOLEAN` | `NOT NULL DEFAULT false` | 신규 오픈 배지(`✨ Newly Opened`) 표시 여부 |
| `display_order` | `SMALLINT` | `NOT NULL DEFAULT 0` | 예약 화면 지점 목록 노출 순서 (오름차순) |
| `max_pax` | `SMALLINT` | `NOT NULL DEFAULT 20 CHECK (max_pax >= 0 AND max_pax <= 79)` | 지점별 1팀 최대 예약 인원 (비활성 지점은 `0`) |
| `cutoff_hours` | `SMALLINT` | `NOT NULL DEFAULT 6 CHECK (cutoff_hours >= 0)` | 예약 생성·변경·취소 마감 기준 (방문 시각 N시간 전, 기본 6시간 전) |
| `max_advance_days` | `SMALLINT` | `NOT NULL DEFAULT 21 CHECK (max_advance_days >= 1 AND max_advance_days <= 27)` | 최대 사전 예약 가능 일수 (KST 오늘 기준 기본 21일=3주, PayPal 29일 만료 대비 8일 여유 확보) |
| `time_rules` | `JSONB` | `NOT NULL DEFAULT '[]'` | 요일·공휴일별 브레이크타임(`disable`) / 미노출(`hide`) 규칙 배열 |
| `telegram_chat_id` | `TEXT` | `NULL` | 지점 직원용 텔레그램 채널/그룹 Chat ID (예약 이벤트 발생 시 본사 통합 채널 `TELEGRAM_CHAT_ID_HQ`와 함께 2곳 동시 발송, 미설정 시 본사 채널만 발송) |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 온라인 예약 활성화 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `public_holidays` — 대한민국 공휴일 및 대체공휴일

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `holiday_date` | `DATE` | `PK` | 공휴일 날짜 (`YYYY-MM-DD`, KST) |
| `name` | `TEXT` | `NOT NULL` | 공휴일명 (예: `설날`, `대체공휴일`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 등록 시각 |

#### `slot_masters` — 공통 예약 시간대 마스터

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 시간대 마스터 ID |
| `slot_time` | `TIME` | `NOT NULL UNIQUE` | 예약 슬롯 시각 (`HH:MM:00`, KST) |
| `default_capacity` | `SMALLINT` | `NOT NULL DEFAULT 3 CHECK (default_capacity >= 0)` | 지점별 기본 설정이 없을 때 적용되는 기본 팀 정원 |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 전역 시간대 활성 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `slot_defaults` — 지점별 기본 슬롯 정원

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 기본 슬롯 설정 ID |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `slot_master_id` | `UUID` | `NOT NULL FK -> slot_masters(id) ON DELETE CASCADE` | 시간대 마스터 ID |
| `capacity` | `SMALLINT` | `NOT NULL CHECK (capacity >= 0)` | 해당 지점·시간대 최대 수용 팀 수 |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 활성 여부 (`false`면 해당 시간대 정원 `0`으로 간주) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **유니크 제약:** `UNIQUE (branch_id, slot_master_id)`

#### `slot_overrides` — 특정 일자 슬롯 재정의 (임시 휴무·정원 조정)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 슬롯 재정의 ID |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `slot_master_id` | `UUID` | `NOT NULL FK -> slot_masters(id) ON DELETE CASCADE` | 시간대 마스터 ID |
| `override_date` | `DATE` | `NOT NULL` | 적용 날짜 (`YYYY-MM-DD`, KST) |
| `capacity` | `SMALLINT` | `NOT NULL CHECK (capacity >= 0)` | 재정의 팀 정원 (`0`이면 마감) |
| `reason` | `TEXT` | `NULL` | 변경 사유 (예: `단체 대관`, `임시 휴무`, `일괄 설정`) |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 재정의 적용 여부 (`false`면 무시하고 `slot_defaults`로 폴백) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **유니크 제약:** `UNIQUE (branch_id, slot_master_id, override_date)`

---

### 3.2 예약 및 단체 보증금 결제

#### `reservations` — 예약 본체

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 예약 ID |
| `reservation_code` | `TEXT` | `NOT NULL UNIQUE` | 고객 안내용 예약번호 (예: `WBJ-20261201-A3F9`) |
| `legacy_response_id` | `TEXT` | `NULL UNIQUE` | 레거시 Google Sheets `response_id` (마이그레이션 추적·멱등성) |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id)` | 예약 지점 ID |
| `reserved_date` | `DATE` | `NOT NULL` | 방문 일자 (`YYYY-MM-DD`, KST) |
| `slot_time` | `TIME` | `NOT NULL` | 방문 슬롯 시각 (`HH:MM:00`, KST) |
| `reserved_at` | `TIMESTAMPTZ` | `NOT NULL` | 방문 일시 (`reserved_date` + `slot_time`을 KST 기준 변환) |
| `booking_requested_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 고객 예약 요청 시각 |
| `pax` | `SMALLINT` | `NOT NULL CHECK (pax >= 1 AND pax <= 79)` | 예약 인원 (지점별 `max_pax` 이하는 애플리케이션에서 추가 검증) |
| `guest_name` | `TEXT` | `NOT NULL` | 예약자 성명 |
| `guest_email` | `TEXT` | `NOT NULL` | 예약자 이메일 (소문자 정규화 저장) |
| `guest_phone` | `TEXT` | `NOT NULL` | 예약자 연락처 (국제번호 포함 문자열) |
| `guest_country_code` | `VARCHAR(7)` | `NOT NULL DEFAULT 'UNKNOWN'` | 전화번호 국가번호 기반 파생 국가 코드 (`ISO 3166-1 alpha-2`, 예: `US`, `CA`, `JP`, `TW`, `SG`, `KR`). `libphonenumber-js`로 파싱(`+1` 등 공통 국가번호는 지역번호 기반 구분)하며, 식별 불가·비정상 번호는 기본 국가 추정 없이 `UNKNOWN`(이상 데이터)으로 저장 |
| `locale` | `VARCHAR(5)` | `NOT NULL DEFAULT 'en'` | 예약 시 언어 코드 (`en`, `ko`, `ja`, `zh`) |
| `notes` | `TEXT` | `NULL` | 고객 요청사항 |
| `internal_notes` | `TEXT` | `NULL` | 매장 직원 공유 메모 |
| `private_notes` | `TEXT` | `NULL` | 본사/관리자 전용 비공개 메모 |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('PENDING_PAYMENT','CONFIRMED','VISITED','CANCELLED','NO_SHOW'))` | 예약 상태 |
| `deposit_status` | `TEXT` | `NOT NULL DEFAULT 'NA' CHECK (deposit_status IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','REFUNDED'))` | 단체 보증금 상태 |
| `deposit_amount` | `NUMERIC(10,2)` | `NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0)` | 산출된 보증금 금액 |
| `deposit_currency` | `CHAR(3)` | `NOT NULL DEFAULT 'USD'` | 보증금 통화 코드 |
| `manage_token_hash` | `TEXT` | `NULL UNIQUE` | 비회원 예약 관리 링크 토큰의 SHA-256 해시 |
| `pending_expires_at` | `TIMESTAMPTZ` | `NULL` | `PENDING_PAYMENT` 상태 슬롯 점유 만료 시각 (생성 후 15분) |
| `is_read` | `BOOLEAN` | `NOT NULL DEFAULT false` | 관리자 확인 여부 |
| `message_sent_at` | `TIMESTAMPTZ` | `NULL` | 텔레그램 직원 자동 알림 최종 발송 시각 (레거시 카톡 공유 시각 승계) |
| `email_bounce_status` | `TEXT` | `NOT NULL DEFAULT 'NONE' CHECK (email_bounce_status IN ('NONE','BOUNCED','CORRECTED'))` | 이메일 반송(오류) 추적 상태 |
| `duplicate_excluded` | `BOOLEAN` | `NOT NULL DEFAULT false` | 관리자가 개별 중복 제외 처리한 예약 여부 (향후 자동 중복 묶임 방지) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **상태 정합성 체크:**
  - `PENDING_PAYMENT` 상태일 때는 반드시 `pending_expires_at IS NOT NULL`이어야 한다.
  - `CONFIRMED` 전환(결제 완료 또는 1~8인 즉시 확정) 시 `pending_expires_at`은 `NULL`로 초기화한다.

#### `reservation_payments` — 단체 예약 보증금 결제 이력

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 결제 이력 ID |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE CASCADE` | 대상 예약 ID |
| `provider` | `TEXT` | `NOT NULL CHECK (provider IN ('paypal','legacy_squarespace'))` | 결제 수단/제공사 (해외 고객 전용, 국내 고객은 캐치테이블·네이버예약 별도 운영) |
| `order_id` | `TEXT` | `NULL UNIQUE` | PG 주문 ID (PayPal Order ID 등) |
| `authorization_id` | `TEXT` | `NULL UNIQUE` | 가승인 ID (PayPal Authorization ID) |
| `capture_id` | `TEXT` | `NULL UNIQUE` | 매입 ID (PayPal Capture ID) |
| `amount` | `NUMERIC(10,2)` | `NOT NULL CHECK (amount >= 0)` | 결제/가승인 금액 |
| `currency` | `CHAR(3)` | `NOT NULL DEFAULT 'USD'` | 통화 코드 |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('CREATED','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','REFUNDED','FAILED'))` | 결제 트랜잭션 상태 |
| `authorized_at` | `TIMESTAMPTZ` | `NULL` | 가승인 완료 시각 |
| `expires_at` | `TIMESTAMPTZ` | `NULL` | 가승인 홀드 만료 시각 (PayPal 기준 `authorized_at + 29 days`) |
| `captured_at` | `TIMESTAMPTZ` | `NULL` | 노쇼 매입 완료 시각 |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | 방문 완료/취소 홀드 해제 시각 |
| `refunded_at` | `TIMESTAMPTZ` | `NULL` | 매입 후 환불 완료 시각 (레거시 Squarespace 환불 등) |
| `raw_payload` | `JSONB` | `NULL` | PG API 응답 및 Webhook 원본 페이로드 (감사·디버깅용) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

---

### 3.3 중복 예약 그룹 및 메일 템플릿

#### `duplicate_groups` — 중복 예약 의심 그룹

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 중복 그룹 ID |
| `group_code` | `TEXT` | `NOT NULL UNIQUE` | 표시용 그룹 코드 (`YYYYMMDD_01` 형식, 기존 `group_id` 승계) |
| `group_type` | `TEXT` | `NOT NULL CHECK (group_type IN ('AUTO','MANUAL'))` | 감지 유형 (자동 감지 / 관리자 수동 묶음) |
| `status` | `TEXT` | `NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLEARED'))` | 처리 상태 (중복 의심 / 확인 완료) |
| `mail_sent_at` | `TIMESTAMPTZ` | `NULL` | 중복 확인 안내 메일 발송 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `duplicate_group_members` — 중복 그룹-예약 매핑

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `group_id` | `UUID` | `NOT NULL FK -> duplicate_groups(id) ON DELETE CASCADE` | 중복 그룹 ID |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE CASCADE` | 소속 예약 ID |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 연결 시각 |

- **기본키:** `PRIMARY KEY (group_id, reservation_id)`
- **중복 자동 감지 및 정리 규칙 (레거시 `DuplicateGroupService` 계승):**
  - **대상:** 오늘(KST) 이후 방문 예정인 `PENDING_PAYMENT` / `CONFIRMED` 예약 중 `duplicate_excluded = false`이고 `CLEARED` 그룹에 속하지 않은 예약.
  - **판별 조건 (OR):** ① `LOWER(TRIM(guest_email))` 일치 또는 `EMAIL_TYPO_MAP` 정규화 이메일 일치, ② `LOWER(TRIM(guest_name))` 일치(길이 2자 이상), ③ 숫자만 추출한 `guest_phone` 일치(8자리 이상).
  - **자동 정리:** 예약이 `CANCELLED`되면 소속 `duplicate_group_members`에서 제거하며, 잔여 멤버가 1건 이하가 된 그룹은 고아 방지를 위해 자동 삭제한다. 관리자가 개별 제외한 예약은 `reservations.duplicate_excluded = true`로 표시해 재묶임을 방지한다.

#### `mail_templates` — 이메일 템플릿

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 템플릿 ID |
| `code` | `TEXT` | `NULL UNIQUE` | 시스템 자동 발송용 식별 코드 (예: `BOOKING_CONFIRMED`, `DEPOSIT_PENDING`, 수동 템플릿은 `NULL`) |
| `template_name` | `TEXT` | `NOT NULL` | 관리자 UI 표시명 |
| `locale` | `VARCHAR(5)` | `NOT NULL DEFAULT 'en'` | 템플릿 언어 코드 |
| `subject` | `TEXT` | `NOT NULL DEFAULT ''` | 이메일 제목 (치환 변수 지원) |
| `body_html` | `TEXT` | `NOT NULL` | 이메일 HTML 본문 |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 사용 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

---

### 3.4 관리자·권한 및 감사/이메일 로그

#### `admin_users` — 관리자 계정 (간편가입 및 승인 상태 포함)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 관리자 ID |
| `email` | `TEXT` | `NULL UNIQUE` | 로그인 이메일 (소문자 정규화, Kakao 이메일 미제공 시 `NULL` 허용) |
| `name` | `TEXT` | `NOT NULL` | 관리자 이름 (OAuth 프로필명 초기 반영) |
| `role` | `TEXT` | `NOT NULL DEFAULT 'VIEWER' CHECK (role IN ('ADMIN','MANAGER','VIEWER'))` | 권한 등급 (`ADMIN`: 전체, `MANAGER`: 담당 지점 관리, `VIEWER`: 조회 전용) |
| `approval_status` | `TEXT` | `NOT NULL DEFAULT 'PENDING' CHECK (approval_status IN ('PENDING','APPROVED','REJECTED','DISABLED'))` | 가입 승인 상태 (`PENDING`: 승인 대기, `APPROVED`: 정상 활성, `REJECTED`: 거절, `DISABLED`: 비활성화) |
| `approved_by` | `UUID` | `NULL FK -> admin_users(id) ON DELETE SET NULL` | 승인·거절 처리한 `ADMIN` ID |
| `approved_at` | `TIMESTAMPTZ` | `NULL` | 승인 처리 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 가입 신청(생성) 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `user_oauth_accounts` — Google · Kakao 간편가입 연동

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | OAuth 연동 ID |
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 관리자 ID |
| `provider` | `TEXT` | `NOT NULL CHECK (provider IN ('google','kakao'))` | OAuth 제공자 |
| `provider_user_id` | `TEXT` | `NOT NULL` | 제공자 고유 식별자 (`Google sub` / `Kakao id`) |
| `provider_email` | `TEXT` | `NULL` | 제공자 반환 이메일 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 연동 시각 |

- **유니크 제약:** `UNIQUE (provider, provider_user_id)`

#### `admin_sessions` — 관리자 HttpOnly 쿠키 세션

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 세션 ID |
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 관리자 ID |
| `token_hash` | `TEXT` | `NOT NULL UNIQUE` | 세션 쿠키 토큰의 SHA-256 해시 |
| `ip` | `TEXT` | `NULL` | 로그인 클라이언트 IP |
| `user_agent` | `TEXT` | `NULL` | 브라우저 User-Agent |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 세션 만료 시각 (기본 7일 슬라이딩 연장) |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | 로그아웃·권한 회수 시 즉시 무효화 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |

#### `user_branch_permissions` — 관리자-지점 접근 권한

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 권한 매핑 ID |
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 관리자 ID |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 허용 지점 ID |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 권한 활성 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **유니크 제약:** `UNIQUE (user_id, branch_id)`

#### `activity_logs` — 통합 감사 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 로그 ID |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 이벤트 발생 시각 |
| `actor_type` | `TEXT` | `NOT NULL CHECK (actor_type IN ('GUEST','ADMIN','SYSTEM','WEBHOOK'))` | 수행 주체 유형 |
| `actor_id` | `UUID` | `NULL` | 수행 주체 ID (관리자 `admin_users.id` 또는 예약 `reservations.id`) |
| `actor_email` | `TEXT` | `NULL` | 수행자 이메일 |
| `actor_name` | `TEXT` | `NULL` | 수행자 이름 |
| `ip` | `TEXT` | `NULL` | 요청 클라이언트 IP |
| `action` | `TEXT` | `NOT NULL` | 작업 코드 (예: `RESERVATION_CREATE`, `RESERVATION_CANCEL`, `PAYMENT_CAPTURE`) |
| `target_type` | `TEXT` | `NOT NULL` | 대상 엔티티 유형 (예: `RESERVATION`, `SLOT_OVERRIDE`, `BRANCH`) |
| `target_id` | `TEXT` | `NULL` | 대상 엔티티 ID |
| `target_summary` | `TEXT` | `NULL` | 사람이 읽을 수 있는 대상 요약 (예: `WBJ-20261201-A3F9 / John Doe (10)`) |
| `before_json` | `JSONB` | `NULL` | 변경 전 스냅샷 |
| `after_json` | `JSONB` | `NULL` | 변경 후 스냅샷 |
| `details` | `TEXT` | `NULL` | 추가 설명 또는 에러 메시지 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS','FAILURE'))` | 처리 결과 |

#### `email_logs` — 트랜잭션 이메일 발송·바운스 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 발송 로그 ID |
| `reservation_id` | `UUID` | `NULL FK -> reservations(id) ON DELETE SET NULL` | 연관 예약 ID |
| `template_id` | `UUID` | `NULL FK -> mail_templates(id) ON DELETE SET NULL` | 사용 템플릿 ID |
| `recipient_email` | `TEXT` | `NOT NULL` | 수신자 이메일 |
| `subject` | `TEXT` | `NOT NULL` | 발송 제목 |
| `provider` | `TEXT` | `NOT NULL` | 발송 제공사 (`brevo`, `resend`, `ses`) |
| `provider_message_id` | `TEXT` | `NULL` | 제공사 메시지 ID (Webhook 바운스 매칭용) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('QUEUED','SENT','DELIVERED','BOUNCED','FAILED'))` | 발송 상태 |
| `error_message` | `TEXT` | `NULL` | 실패/바운스 상세 사유 |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | 발송 완료 시각 |
| `bounced_at` | `TIMESTAMPTZ` | `NULL` | 바운스 수신 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 레코드 생성 시각 |

---

## 4. 핵심 인덱스 설계

```sql
-- 1. 슬롯 잔여 정원 조회 및 오버부킹 방지 핵심 Partial Index
CREATE INDEX idx_reservations_slot_active
  ON reservations (branch_id, reserved_date, slot_time)
  WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED');

-- 2. PENDING_PAYMENT 15분 TTL 만료 정리 배치용 Partial Index
CREATE INDEX idx_reservations_pending_expires
  ON reservations (pending_expires_at)
  WHERE status = 'PENDING_PAYMENT';

-- 3. 관리자 예약 목록 조회 (지점 + 방문일 기준 정렬) 및 고객 검색
CREATE INDEX idx_reservations_branch_date
  ON reservations (branch_id, reserved_date DESC, slot_time);
CREATE INDEX idx_reservations_guest_email
  ON reservations (LOWER(guest_email), reserved_date DESC);
CREATE INDEX idx_reservations_bounce
  ON reservations (email_bounce_status)
  WHERE email_bounce_status = 'BOUNCED';
CREATE INDEX idx_reservations_stats
  ON reservations (reserved_date, branch_id, status, guest_country_code);

-- 4. 슬롯 오버라이드 날짜 범위 조회
CREATE INDEX idx_slot_overrides_branch_date
  ON slot_overrides (branch_id, override_date);

-- 5. 결제 만료 모니터링 (PayPal 29일 홀드 만료 임박 조회)
CREATE INDEX idx_reservation_payments_auth_expires
  ON reservation_payments (expires_at)
  WHERE status = 'AUTHORIZED';
CREATE INDEX idx_reservation_payments_res_id
  ON reservation_payments (reservation_id);

-- 6. 중복 그룹 / 감사 로그 / 이메일 로그 조회
CREATE INDEX idx_duplicate_group_members_res
  ON duplicate_group_members (reservation_id);
CREATE INDEX idx_activity_logs_target
  ON activity_logs (target_type, target_id, created_at DESC);
CREATE INDEX idx_activity_logs_created
  ON activity_logs (created_at DESC);
CREATE INDEX idx_email_logs_reservation
  ON email_logs (reservation_id, created_at DESC);
CREATE INDEX idx_email_logs_provider_msg
  ON email_logs (provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX idx_admin_sessions_active
  ON admin_sessions (user_id, expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_admin_sessions_expires
  ON admin_sessions (expires_at);
CREATE INDEX idx_admin_users_pending
  ON admin_users (created_at DESC)
  WHERE approval_status = 'PENDING';
```

---

## 5. 슬롯 정원 계산 및 동시성 제어

### 5.1 유효 슬롯 정원(`effective_capacity`) 산출 우선순위

기존 `SlotService.getMaxSlot()` 규칙과 `CustomJs.js`의 지점 시간 규칙을 백엔드 단일 로직으로 통합한다.

1. **지점 및 마스터 활성 확인:** `branches.enabled = false`이거나 해당 `slot_time`의 `slot_masters` 행이 없거나 `slot_masters.enabled = false`이면 예약 불가(`0`).
2. **지점 시간 규칙(`time_rules`) 평가:**
   - 대상 `reserved_date`가 `public_holidays`에 존재하면 요일 값을 일요일(`0`)로 간주한다.
   - `branches.time_rules` 중 `days`에 해당 요일이 포함되고 `start <= slot_time <= end`인 규칙이 있으면:
     - `action = 'hide'` → 슬롯 목록에서 제외(예약 불가)
     - `action = 'disable'` → 슬롯은 노출하되 비활성 라벨(예: `(Break Time)`) 표시 및 예약 불가
3. **마감 시간(`cutoff_hours`) 확인:** 현재 시각(KST) 기준 `reserved_at - make_interval(hours => cutoff_hours)`가 이미 경과한 슬롯은 예약 불가.
4. **정원 우선순위 적용:**
   - **1순위 (`slot_overrides`):** `(branch_id, slot_master_id, override_date)` 일치 행 중 `enabled = true`가 존재하면 `slot_overrides.capacity` 반환.
   - **2순위 (`slot_defaults`):** `(branch_id, slot_master_id)` 일치 행이 존재하면 `enabled = true ? capacity : 0` 반환 (비활성 행도 명시 설정으로 취급).
   - **3순위 (`slot_masters`):** 위 두 테이블에 해당 행이 없으면 `slot_masters.default_capacity`(기본값 `3`) 반환.

### 5.2 동시성 제어 (오버부킹 방지) 및 `PENDING_PAYMENT` 15분 TTL

예약 생성·일시 변경 시 동일 `(branch_id, reserved_date, slot_time)`에 동시 요청이 들어와도 정원을 초과하지 않도록 트랜잭션 레벨 Advisory Lock을 사용한다.

```sql
-- 트랜잭션 시작 후 슬롯 단위 배타 잠금 획득 (커밋/롤백 시 자동 해제)
SELECT pg_advisory_xact_lock(
  hashtext(branch_id::text || ':' || reserved_date::text || ':' || slot_time::text)
);

-- 현재 유효 점유 팀 수 집계 (만료되지 않은 PENDING_PAYMENT 포함)
SELECT COUNT(*)
FROM reservations
WHERE branch_id = $1
  AND reserved_date = $2
  AND slot_time = $3
  AND (
    status = 'CONFIRMED'
    OR (status = 'PENDING_PAYMENT' AND pending_expires_at > NOW())
  );
```

- **1~8인 예약:** 잠금 내에서 잔여 슬롯(`effective_capacity - active_count >= 1`) 확인 후 `status = 'CONFIRMED'`, `deposit_status = 'NA'`로 즉시 INSERT 및 커밋한다.
- **9인 이상 단체 예약 (PayPal 가승인):**
  1. 잠금 내에서 잔여 슬롯 확인 후 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '15 minutes'`로 선점 INSERT 및 커밋한다.
  2. 고객이 15분 내에 PayPal 가승인을 완료하고 백엔드 검증을 통과하면 `status = 'CONFIRMED'`, `deposit_status = 'AUTHORIZED'`, `pending_expires_at = NULL`로 갱신한다.
  3. **TTL 만료 처리:** 집계 쿼리 자체가 `pending_expires_at > NOW()`를 조건으로 하므로 15분이 지나면 즉시 슬롯이 풀리며, 별도 주기 배치(1~5분 간격)가 만료된 `PENDING_PAYMENT` 건을 `status = 'CANCELLED'`, `deposit_status = 'EXPIRED'`로 정리한다.
  4. **TTL 만료 직후 지연 가승인 방어:** 15분 만료 이후 `authorize` 요청이나 PayPal Webhook이 뒤늦게 도착하면, 카드 홀드가 방치되지 않도록 백엔드가 즉시 PayPal `Void` API를 호출해 가승인을 자동 해제하고 `reservation_payments`(`VOIDED`) 및 `activity_logs`에 기록한다.
- **일시·지점 변경 시 원자적 잠금:** 예약의 지점·날짜·시간을 변경할 때는 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬된 순서로 `pg_advisory_xact_lock` 획득(데드락 방지)한 뒤 신규 슬롯 정원을 검증하므로, 신규 슬롯 마감 시 롤백되어 기존 슬롯이 유실되지 않는다.

---

## 6. 9개 지점 초기 시드 규칙

기존 `widget/elfsight/CustomJs.js`의 `STORE_CONFIGS`와 `HOLIDAYS`를 DB 초기 시드(`branches`, `public_holidays`)로 이관한다.

### 6.1 지점별 초기 설정 (`branches`)

| 순서 (`display_order`) | 지점명 (`name_en`) | `slug` | `max_pax` | `enabled` | `is_new` | `promo_text` | `time_rules` 요약 |
|---:|---|---|---:|---|---|---|---|
| 1 | Wangbijib Myeongdong Central Branch | `myeongdong-central` | `38` | `true` | `false` | `🧀 Free Grilling Cheese on BBQ meat orders` | `[]` |
| 2 | Hansik Wangbijib Central Branch | `hansik-central` | `46` | `true` | `true` | `🧀 Free Grilling Cheese on BBQ meat orders` | `[]` |
| 3 | Wangbijib Myeongdong Yukho Branch | `myeongdong-yukho` | `50` | `true` | `false` | `NULL` | `[]` |
| 4 | Hansik Wangbijib Euljiro Branch | `hansik-euljiro` | `60` | `true` | `false` | `NULL` | `[]` |
| 5 | Wangbijib Jongno Branch | `jongno` | `64` | `true` | `false` | `NULL` | 평일(1~5) `14:00~16:59` `disable` `(Break Time)` / 주말·공휴일(0,6) `00:00~16:59` `hide` |
| 6 | Wangbijib City Hall Branch | `city-hall` | `75` | `true` | `false` | `NULL` | 전요일(0~6) `14:00~16:59` `disable` `(Break Time)` |
| 7 | Wangbijib Myeongdong 2nd Branch | `myeongdong-2nd` | `40` | `true` | `false` | `NULL` | `[]` |
| 8 | Hansik Wangbijib Myeongdong Branch | `hansik-myeongdong` | `20` | `true` | `false` | `NULL` | `[]` |
| 9 | Wangbijib Myeongdong Main Store Branch | `myeongdong-main` | `0` | `false` | `false` | `NULL` | `[]` (온라인 예약 비활성) |

#### `time_rules` JSONB 구조 예시 (종로점)

```json
[
  {
    "days": [1, 2, 3, 4, 5],
    "start": "14:00",
    "end": "16:59",
    "action": "disable",
    "label": "(Break Time)"
  },
  {
    "days": [0, 6],
    "start": "00:00",
    "end": "16:59",
    "action": "hide",
    "label": ""
  }
]
```

> 요일 표기는 JavaScript/ISO Sun-0 기준(`0`: 일요일·공휴일, `1`: 월 ~ `6`: 토)을 유지한다.

### 6.2 공휴일 초기 시드 (`public_holidays`)

- 2026~2027년 대한민국 공휴일 및 대체공휴일 총 45일(`CustomJs.js`의 `HOLIDAYS` 배열 기준)을 초기 시드로 적재한다.
- 이후 연도 공휴일은 매년 말 관리자 화면 또는 시드 스크립트로 추가한다.

---

## 7. 단체 예약 보증금 산정 공식

기존 `Config.DEPOSIT` 및 `ReservationBatch.js`의 산정 정책을 그대로 계승한다.

- **대상:** `pax >= 9` (최대 `79`인, 80인 이상은 온라인 예약 불가)
- **산정식 (USD):**
  - `1 <= pax <= 8`: `$0` (`deposit_status = 'NA'`)
  - `9 <= pax <= 19`: `$100`
  - `20 <= pax <= 79`: `$100 + ceil((pax - 19) / 10) * $100`

| 인원 구간 (`pax`) | 보증금 (`deposit_amount`, USD) | 비고 |
|---|---:|---|
| 1 ~ 8명 | `$0.00` | 보증금 없음 (`deposit_status = 'NA'`) |
| 9 ~ 19명 | `$100.00` | 기본 보증금 |
| 20 ~ 29명 | `$200.00` | +1단위 |
| 30 ~ 39명 | `$300.00` | +2단위 |
| 40 ~ 49명 | `$400.00` | +3단위 |
| 50 ~ 59명 | `$500.00` | +4단위 |
| 60 ~ 69명 | `$600.00` | +5단위 |
| 70 ~ 79명 | `$700.00` | 최대 온라인 단체 인원 |
| 80명 이상 | 예약 불가 | `CHECK (pax BETWEEN 1 AND 79)` + 지점 `max_pax` 초과 차단 |

> PayPal Authorization 홀드는 `authorized_at`으로부터 최대 29일간 유효(`expires_at`)하다. 전 지점 최대 예약 가능 기간을 `max_advance_days = 21`(3주)로 제한하므로 방문 종료 후 노쇼 정산(`Capture`)까지 최소 8일의 여유가 보장되어 별도 재승인 워크플로우가 불필요하다.

---

## 8. 레거시 Google Sheets → PostgreSQL 초기 1회 마이그레이션

기존 `wangbijib-rms-admin`(`MigrationService.SCHEMA`)의 **10개 운영 시트**를 PostgreSQL로 1회 이관한다. 원본 설문 응답 시트(`Responses`)는 이미 `reservation` 시트로 가공 적재되어 있으므로 이관 대상에서 제외한다.

### 8.1 시트 → 테이블 매핑 (FK 의존성 적재 순서)

| 순서 | 레거시 시트 | 대상 테이블 | 주요 컬럼 매핑 및 변환 규칙 | 제외 컬럼 |
|---:|---|---|---|---|
| 1 | `branch` | `branches` | `id`→`id`, `branch_name_en`→`name_en`, `branch_name_ko`→`name_ko`, `address`, `google_map_link`, `enabled`. `slug`·`display_order`·`is_new`·`max_pax`·`promo_text`·`time_rules`는 6장 시드 규칙 병합 | `calendar_id` |
| 2 | `slot_master` | `slot_masters` | `id`→`id`, `time`→`slot_time`(Google Sheets 1899년 Date LMT +08:27:52 드리프트 방지를 위해 KST 벽시계 `HH:mm` 문자열/표시값으로 추출), `slot`→`default_capacity`, `enabled` | - |
| 3 | `slot_default` | `slot_defaults` | `id`→`id`, `branch_id`, `slot_master_id`, `slot`→`capacity`, `enabled` | - |
| 4 | `slot_override` | `slot_overrides` | `id`→`id`, `branch_id`, `slot_master_id`, `date`→`override_date`, `slot`→`capacity`, `reason`, `enabled` | - |
| 5 | `user` | `admin_users` | `id`→`id`, `LOWER(user_email)`→`email`, `user_name`→`name`, `UPPER(role)`→`role`, `enabled=true`→`approval_status='APPROVED'` / `enabled=false`→`'DISABLED'` | - |
| 6 | `user_branch_permission` | `user_branch_permissions` | `id`→`id`, `user_id`, `branch_id`, `enabled` (삭제된 `user_id`/`branch_id` 고아 행은 로그 기록 후 스킵) | - |
| 7 | `mail_template` | `mail_templates` | `id`→`id`, `template_name`, `body_html`, `enabled`. 기존 `DEPOSIT_PENDING` ID(`3ed5cdb9-...`)는 `code = 'DEPOSIT_PENDING'` 부여 | - |
| 8 | `reservation` | `reservations` (+ `reservation_payments`) | `id`→`id`, `response_id`→`legacy_response_id`, `booking_request_date`→`booking_requested_at`, `reservation_date`→`reserved_date` + `slot_time` + `reserved_at`(KST), `customer_name`→`guest_name`, `phone_number`→`guest_phone`(선행 `'` 제거) + `guest_country_code`(`libphonenumber-js` 파생, 식별 불가 시 `'UNKNOWN'`), `email`→`LOWER(guest_email)`, `notes`(선행 `'` 제거), `internal_notes`, `private_notes`, `is_read`, `message_sent_at`, `deposit_amount`(통화 기호/콤마 제거 후 수치 파싱). `reservation_code`는 `WBJ-YYYYMMDD-<id 앞 4자리 대문자>`(동일 일자 충돌 시 6자리 확장)로 결정적 생성 | `email_thread_id`, `calendar_id`, `event_id` |
| 9 | `duplicate_group` | `duplicate_groups`, `duplicate_group_members` (+ `reservations.duplicate_excluded`) | `group_id`가 `cleared_<reservationId>` 패턴인 개별 제외 행은 해당 예약의 `reservations.duplicate_excluded = true`로 전환. 그 외 평면 행은 `group_id` 기준으로 그룹화하여 `duplicate_groups`(`group_code`, `UPPER(group_type)`, `UPPER(status)`, `mail_sent_at`)와 `duplicate_group_members`로 분리 (존재하지 않는 `reservation_id` 고아 행은 스킵) | 시트 행 단위 `id` |
| 10 | `activity_log` | `activity_logs` | `id`→`id`, `timestamp`→`created_at`, `actor_type = 'ADMIN'`(이메일 부재 시 `'SYSTEM'`), `actor_email`, `actor_name`, `ip`, `action`, `target_type`, `target_id`, `target`→`target_summary`, `details`, `status`는 `'완료'`/`'SUCCESS'`→`'SUCCESS'`, `'실패'`/`'FAILURE'`→`'FAILURE'`로 매핑 (텍스트 컬럼 선행 `'` 제거) | - |

### 8.2 상태값 변환 매핑 (`reservation`)

#### 예약 상태 (`status`)

| 레거시 `status` | 조건 | 신규 `reservations.status` | 비고 |
|---|---|---|---|
| `confirm` | 방문일 경과 여부 무관 | `CONFIRMED` | 확정 예약 승계 |
| `pending` | 9인 미만 또는 보증금 완료 | `CONFIRMED` | 신규 시스템은 1~8인 즉시 확정 기준 |
| `pending` | 9인 이상 + `deposit_status = 'pending'` + 미래 예약 | `PENDING_PAYMENT` | 레거시 이관 건은 수동 확인 기간 부여(`pending_expires_at` 별도 설정) |
| `pending` | 9인 이상 + `deposit_status = 'pending'` + 과거 예약 | `CANCELLED` | 과거 미입금 건은 `deposit_status = 'EXPIRED'`로 정리 (`PENDING_PAYMENT` 불변조건 유지) |
| `cancel` | 전체 | `CANCELLED` | 취소 예약 승계 |

#### 보증금 상태 (`deposit_status`) 및 레거시 결제 레코드 생성

| 레거시 `deposit_status` | 신규 `reservations.deposit_status` | `reservation_payments` 이관 |
|---|---|---|
| `n/a` (또는 공백) | `NA` | 생성 안 함 |
| `pending` | `PENDING` (과거 미입금 `pending` 예약은 `EXPIRED`) | 생성 안 함 |
| `confirm` | `CAPTURED` | `provider = 'legacy_squarespace'`, `status = 'CAPTURED'`, `captured_at = deposit_paid_at` 레코드 1건 생성 |
| `refund` | `REFUNDED` | `provider = 'legacy_squarespace'`, `status = 'REFUNDED'`, `captured_at = deposit_paid_at`, `refunded_at = deposit_refund_at` 레코드 1건 생성 |

### 8.3 멱등성 및 검증 원칙

- **재실행 안전성:** 모든 테이블 이관은 기존 UUID를 유지하며 `INSERT ... ON CONFLICT (id) DO NOTHING`(마스터/시드 병합 대상은 `DO UPDATE`)으로 작성해 중복 적재를 원천 차단한다. `reservations`는 `legacy_response_id` 유니크 제약으로 2차 방어한다.
- **데이터 정제:** 기존 GAS에서 시트 수식 오인식을 막기 위해 `notes`·`phone_number` 및 `activity_log` 텍스트 컬럼(`safeCell`) 앞에 붙였던 선행 작은따옴표(`'`)를 마이그레이션 시 일괄 제거한다. 레거시 `reservation` 중 `pax <= 0` 또는 `pax > 79` 같은 이상 데이터는 사전 리포트에 출력하고 수동 확인 또는 격리 처리한다.
- **컷오버 검증:** 이관 직후 ① 테이블별 총 건수 대조, ② 전환 시점 기준 미래 예약(`reserved_date >= CURRENT_DATE`) 전수 비교(지점·일시·인원·상태·보증금), ③ 미래 예약 대상 `manage_token_hash` 발급(필요 시 고객 안내용)을 완료한 뒤 Google Sheets 및 GAS를 아카이브한다.

---

## 9. 개인정보 보관·마스킹 정책

- **최소 수집 원칙:** 예약 운영에 필수적인 `guest_name`, `guest_email`, `guest_phone`만 수집한다. 카드번호·CVC 등 민감 결제정보는 PayPal JS SDK가 직접 처리하며 당사 DB에 저장하지 않는다.
- **토큰 보안:** 비회원 예약 관리 링크의 원본 토큰은 이메일 발송 직후 폐기하고, DB(`reservations.manage_token_hash`)에는 SHA-256 해시값만 저장한다.
- **보관 및 마스킹:**
  - 방문 완료(`VISITED`), 취소(`CANCELLED`), 노쇼(`NO_SHOW`) 후 **1년**이 경과한 예약은 일괄 배치로 개인정보를 마스킹 처리한다(`guest_name = 'MASKED'`, `guest_email = 'masked@deleted.local'`, `guest_phone = ''`, `notes = NULL`, `manage_token_hash = NULL`).
  - 단체 보증금 매입(`CAPTURED`)·환불(`REFUNDED`)이 발생한 결제 이력(`reservation_payments`)은 전자상거래·세무 증빙 요건(5년)에 따라 거래 식별자·금액·시각만 분리 보관하고 `raw_payload` 내 불필요한 개인정보는 마스킹한다.
  - `activity_logs` 및 `email_logs`에 기록된 고객 이메일·요약 정보도 동일 보존 주기(1년) 경과 시 비식별화한다.
