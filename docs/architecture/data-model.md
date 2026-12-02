# Wangbijib RMS — 데이터 모델 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 데이터 모델 상세설계  
**버전:** Draft 0.23  
**최근작성일:** 2026.12.02 22:42:00  
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [백엔드 아키텍처 상세설계](./backend-architecture.md) · [인프라 상세설계](./infrastructure.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·보증금 정책](../policies/payment-and-deposit-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

---

## 1. 설계 원칙

- **DBMS:** PostgreSQL 16+ (Oracle Cloud VM 로컬 운영, 유일한 Source of Truth)
- **네이밍 규칙:** 모든 테이블명·컬럼명·인덱스명은 `snake_case`를 사용한다.
- **기본키(PK):** 자연키·복합 PK를 사용하는 `slot_masters`(`slot_time`), `slot_defaults`(`branch_id, slot_time`), `slot_overrides`(`branch_id, override_date, slot_time`), `user_branch_permissions`(`user_id, branch_id`), `reservation_reads`(`user_id, reservation_id`), `duplicate_group_members`(`group_id, reservation_id`), `idempotency_keys`(`key, scope`)를 제외한 모든 테이블은 `UUID` (`gen_random_uuid()`)를 사용한다. 기존 Google Sheets 이관 대상 엔티티의 UUID를 그대로 승계하여 마이그레이션 멱등성을 보장한다.
- **타임존:** 모든 생성·수정·결제·발송 시각은 `TIMESTAMPTZ`(UTC)로 저장한다. 예약 일자(`reserved_date`, `DATE`)와 슬롯 시각(`slot_time`, `TIME`)은 매장 현지 시각(`Asia/Seoul`, KST) 비즈니스 기준으로 저장하고, `reserved_at`(`TIMESTAMPTZ`)은 `BEFORE INSERT OR UPDATE` 트리거로 KST 오프셋(`+09:00`)을 자동 결합해 정합성을 강제한다.
- **상태값 제약:** 상태·역할·타입 컬럼은 확장성과 마이그레이션 유연성을 고려해 `TEXT` + `CHECK` 제약(또는 애플리케이션 스키마 검증 병행)으로 관리한다.

---

## 2. 핵심 ERD

```mermaid
erDiagram
    branches ||--o{ branch_operating_hours : "요일별 영업·브레이크타임"
    branches ||--o{ slot_defaults : "지점 기본 슬롯"
    branches ||--o{ slot_overrides : "일자별 슬롯 재정의"
    branches ||--o{ reservations : "예약"
    branches ||--o{ user_branch_permissions : "지점 권한"

    slot_masters ||--o{ slot_defaults : "시간대 기준"
    slot_masters ||--o{ slot_overrides : "시간대 기준"

    reservations ||--o{ reservation_payments : "단체 보증금 결제"
    reservations ||--o{ reservation_reads : "관리자별 열람 기록"
    reservations ||--o{ duplicate_group_members : "중복 그룹 멤버"
    reservations ||--o{ email_logs : "이메일 발송 이력"
    reservations ||--o{ telegram_logs : "텔레그램 알림 이력"

    duplicate_groups ||--o{ duplicate_group_members : "포함 예약"
    mail_templates ||--o{ email_logs : "사용 템플릿"
    admin_users ||--o{ user_branch_permissions : "접근 지점"
    admin_users ||--o{ reservation_reads : "예약 열람 기록"
    admin_users ||--o{ user_oauth_accounts : "Google·Kakao 연동"
    admin_users ||--o{ admin_sessions : "HttpOnly 세션"
```

> `activity_logs`(다형적 감사 대상 `target_type`/`target_id`), `idempotency_keys`(API 요청 멱등성), `webhook_events`(외부 Webhook 중복 수신 방지)는 독립 운영 테이블이므로 별도 FK를 걸지 않는다.

---

## 3. 테이블별 상세 스키마

### 3.1 지점·슬롯

#### `branches` — 지점 마스터 및 운영 규칙

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 지점 ID (기존 UUID 승계) |
| `slug` | `TEXT` | `NOT NULL UNIQUE` | URL 딥링크 식별자 (예: `jongno`, `myeongdong-central`) |
| `name_i18n` | `JSONB` | `NOT NULL CHECK (name_i18n ? 'en' AND name_i18n ? 'ko')` | 다국어 지점명 (`{"en": "...", "ko": "...", "ja": "...", "zh": "..."}`; `en`·`ko` 필수) |
| `address` | `TEXT` | `NOT NULL DEFAULT ''` | 지점 주소 |
| `google_map_link` | `TEXT` | `NULL` | Google Maps 링크 |
| `description_i18n` | `JSONB` | `NOT NULL DEFAULT '{}'` | 다국어 지점 소개 문구 (`{"en": "...", "ko": "..."}`) |
| `promo_text_i18n` | `JSONB` | `NULL` | 다국어 지점 프로모션 배너 문구 (`{"en": "...", "ko": "..."}`, 미사용 시 `NULL`) |
| `is_new` | `BOOLEAN` | `NOT NULL DEFAULT false` | 신규 오픈 배지(`✨ Newly Opened`) 표시 여부 |
| `display_order` | `SMALLINT` | `NOT NULL DEFAULT 0` | 예약 화면 지점 목록 노출 순서 (오름차순) |
| `max_pax` | `SMALLINT` | `NOT NULL DEFAULT 20 CHECK (max_pax >= 0 AND max_pax <= 79)` | 지점별 1팀 최대 예약 인원 (워크인 전용·비활성 지점은 `0`) |
| `booking_cutoff_hours` | `INTEGER` | `NOT NULL DEFAULT 6 CHECK (booking_cutoff_hours >= 0)` | **신규 예약 마감 기준** (방문 시각 N시간 전, 기본 6시간 전) |
| `modify_cutoff_minutes` | `INTEGER` | `NOT NULL DEFAULT 30 CHECK (modify_cutoff_minutes >= 0)` | **고객 셀프 변경 마감 기준** (기존 방문 시각 N분 전, 기본 30분 전) |
| `cancel_cutoff_minutes` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (cancel_cutoff_minutes >= 0)` | **고객 셀프 취소 마감 기준** (기존 방문 시각 N분 전, 기본 1분 전) |
| `max_advance_days` | `INTEGER` | `NOT NULL DEFAULT 21 CHECK (max_advance_days >= 1 AND max_advance_days <= 27)` | 최대 사전 예약 가능 일수 (전 인원 1~79인 통일, KST 오늘 기준 기본 21일=3주 — PayPal 29일 만료 대비 8일 여유 확보) |
| `telegram_chat_id` | `TEXT` | `NULL` | 지점 직원용 텔레그램 채널/그룹 Chat ID (예약 이벤트 발생 시 본사 통합 채널 `TELEGRAM_CHAT_ID_HQ`와 함께 2곳 동시 발송, 미설정 시 본사 채널만 발송) |
| `booking_mode` | `TEXT` | `NOT NULL DEFAULT 'ONLINE' CHECK (booking_mode IN ('ONLINE', 'WALK_IN_ONLY', 'HIDDEN'))` | 지점 예약 운영 모드 (`ONLINE`: 온라인 예약 활성, `WALK_IN_ONLY`: 목록 노출·워크인 전용, `HIDDEN`: 예약 화면 미노출) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

> **공휴일·특수일 운영 정책:** 요일별 정기 영업시간·휴무·브레이크타임은 아래 `branch_operating_hours`에서 관리한다. 지점마다 공휴일 영업·브레이크타임 운영 방식이 상이하므로 전역 `public_holidays` 테이블을 두지 않으며, 공휴일·대관·임시 휴무 등 특정 일자 운영 조정은 지점별 `slot_overrides`로 개별 관리한다.

#### `branch_operating_hours` — 지점별 요일 영업시간 및 브레이크타임

지점당 정확히 **7행** (`day_of_week`: `0`=일요일 ~ `6`=토요일, KST 기준)을 보유하는 정규화 테이블이다. 다국어 브레이크타임 라벨은 DB에 저장하지 않고 프론트엔드 i18n에서 `status = 'BREAK_TIME'`에 매핑해 렌더링한다.

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 영업시간 행 ID |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `day_of_week` | `SMALLINT` | `NOT NULL CHECK (day_of_week BETWEEN 0 AND 6)` | 요일 (`0`=일, `1`=월, `2`=화, `3`=수, `4`=목, `5`=금, `6`=토, KST) |
| `is_closed` | `BOOLEAN` | `NOT NULL DEFAULT false` | 정기 휴무 여부 (`true`이면 해당 요일 전체 예약 불가) |
| `open_time` | `TIME` | `NOT NULL DEFAULT '11:30:00'` | 영업 시작 시각 (`HH:MM:00`, KST) |
| `close_time` | `TIME` | `NOT NULL DEFAULT '21:00:00'` | 영업 종료(마지막 예약 가능) 시각 (`HH:MM:00`, KST) |
| `break_start_time` | `TIME` | `NULL` | 브레이크타임 시작 시각 (`NULL`이면 브레이크타임 없음) |
| `break_end_time` | `TIME` | `NULL` | 브레이크타임 종료 시각 (`break_start_time <= slot_time < break_end_time` 구간이 브레이크타임) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **유니크 및 무결성 제약:**
  ```sql
  ALTER TABLE branch_operating_hours
    ADD CONSTRAINT uq_branch_operating_hours_branch_day
      UNIQUE (branch_id, day_of_week),
    ADD CONSTRAINT chk_branch_operating_hours_open_close
      CHECK (open_time < close_time),
    ADD CONSTRAINT chk_branch_operating_hours_break_range
      CHECK (
        (break_start_time IS NULL AND break_end_time IS NULL)
        OR (
          break_start_time IS NOT NULL
          AND break_end_time IS NOT NULL
          AND open_time < break_start_time
          AND break_start_time < break_end_time
          AND break_end_time <= close_time
        )
      );
  ```

#### `slot_masters` — 공통 예약 시간대 마스터

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `slot_time` | `TIME` | `PRIMARY KEY` | 예약 슬롯 시각 (`HH:MM:00`, KST; 자연 기본키) |
| `default_capacity` | `SMALLINT` | `NOT NULL DEFAULT 3 CHECK (default_capacity >= 0)` | 지점별 기본 설정이 없을 때 적용되는 기본 팀 정원 |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 전역 시간대 활성 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `slot_defaults` — 지점별 기본 슬롯 정원

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `slot_time` | `TIME` | `NOT NULL FK -> slot_masters(slot_time) ON DELETE CASCADE` | 예약 슬롯 시각 |
| `capacity` | `SMALLINT` | `NOT NULL CHECK (capacity >= 0)` | 해당 지점·시간대 최대 수용 팀 수 (`0`이면 해당 시간대 마감) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **기본키:** `PRIMARY KEY (branch_id, slot_time)`

#### `slot_overrides` — 특정 일자 슬롯 재정의 (공휴일·임시 휴무·정원 조정)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `override_date` | `DATE` | `NOT NULL` | 적용 날짜 (`YYYY-MM-DD`, KST) |
| `slot_time` | `TIME` | `NOT NULL FK -> slot_masters(slot_time) ON DELETE CASCADE` | 예약 슬롯 시각 |
| `capacity` | `SMALLINT` | `NOT NULL CHECK (capacity >= 0)` | 재정의 팀 정원 (`0`이면 해당 일자·시간대 마감) |
| `reason` | `TEXT` | `NULL` | 변경 사유 (예: `공휴일 운영 조정`, `단체 대관`, `임시 휴무`, `일괄 설정`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **기본키:** `PRIMARY KEY (branch_id, override_date, slot_time)`
- **오버라이드 의미 규칙:**
  - **행 존재 = 오버라이드 적용:** 특정 일자의 예외를 해제할 때는 해당 행을 `DELETE`하여 **`slot_defaults` 기본 정원으로 자동 복귀** 한다.
  - **임시 마감 / 공휴일 휴무:** 해당 `(branch_id, override_date, slot_time)`에 **`capacity = 0`** 행을 등록(`UPSERT`)하여 마감 처리한다.

---

### 3.2 예약 및 단체 보증금 결제

#### `reservations` — 예약 본체

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 예약 ID |
| `reservation_code` | `TEXT` | `NOT NULL UNIQUE` | 고객 안내용 예약번호 (예: `WBJ-20261201-A3F9`) |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id)` | 예약 지점 ID |
| `reserved_date` | `DATE` | `NOT NULL` | 방문 일자 (`YYYY-MM-DD`, KST) |
| `slot_time` | `TIME` | `NOT NULL` | 방문 슬롯 시각 (`HH:MM:00`, KST) |
| `reserved_at` | `TIMESTAMPTZ` | `NOT NULL` | 방문 일시 (`BEFORE INSERT OR UPDATE` 트리거가 `(reserved_date + slot_time) AT TIME ZONE 'Asia/Seoul'`로 자동 계산·유지) |
| `pax` | `SMALLINT` | `NOT NULL CHECK (pax >= 1 AND pax <= 79)` | 예약 인원 (지점별 `max_pax` 이하는 애플리케이션에서 추가 검증) |
| `guest_name` | `TEXT` | `NOT NULL` | 예약자 성명 |
| `guest_email` | `TEXT` | `NOT NULL` | 예약자 이메일 (소문자 정규화 저장) |
| `guest_phone` | `TEXT` | `NOT NULL` | 예약자 연락처 (국제번호 포함 문자열) |
| `guest_country_code` | `VARCHAR(7)` | `NOT NULL DEFAULT 'UNKNOWN'` | 전화번호 국가번호 기반 파생 국가 코드 (`ISO 3166-1 alpha-2`, 예: `US`, `CA`, `JP`, `TW`, `SG`, `KR`). `libphonenumber-js`로 파싱(`+1` 등 공통 국가번호는 지역번호 기반 구분)하며, 식별 불가·비정상 번호는 기본 국가 추정 없이 `UNKNOWN`(이상 데이터)으로 저장 |
| `locale` | `VARCHAR(5)` | `NOT NULL DEFAULT 'en'` | 예약 시 언어 코드 (`en`, `ko`, `ja`, `zh`) |
| `notes` | `TEXT` | `NULL` | 고객 요청사항 |
| `internal_notes` | `TEXT` | `NULL` | 매장 직원 공유 메모 |
| `private_notes` | `TEXT` | `NULL` | 본사/관리자 전용 비공개 메모 |
| `search_text` | `TEXT` | `GENERATED ALWAYS AS (reservation_code \|\| ' ' \|\| guest_name \|\| ' ' \|\| guest_email \|\| ' ' \|\| guest_phone \|\| ' ' \|\| COALESCE(notes, '') \|\| ' ' \|\| COALESCE(internal_notes, '') \|\| ' ' \|\| COALESCE(private_notes, '')) STORED` | 관리자 콘솔 통합 키워드 부분 검색(`ILIKE`)용 자동 생성 컬럼 (단일 `pg_trgm` GIN 인덱스 대상) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('PENDING_PAYMENT','CONFIRMED','NO_SHOW','CANCELLED','EXPIRED'))` | 예약 상태 ( **방문 마킹 `VISITED` 없음** — 방문일 기준 3일 이내(D+0 ~ D+2) 노쇼만 수동 마킹, +3일 미처리 보증금은 정상 방문 판단 자동 `Void`; 15분 결제 TTL 만료는 `EXPIRED`로 분리) |
| `deposit_status` | `TEXT` | `NOT NULL DEFAULT 'NA' CHECK (deposit_status IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED'))` | 단체 보증금 상태 (결제 요약 캐시; 50% 사후 부분 환불 시 `PARTIALLY_REFUNDED`, 100% 전액 환불 시 `REFUNDED`) |
| `deposit_amount` | `NUMERIC(10,2)` | `NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0)` | 산출된 총 보증금 금액 요약 캐시 (USD 기준, API에서 `totalAuthorizedAmountUsd` 등으로 노출; 통화 코드는 `reservation_payments.currency`에서 관리; 인원 증가 차액 가승인 시 합산 증액, 인원 축소 시 감액 없이 원액 유지) |
| `manage_token_hash` | `TEXT` | `NULL UNIQUE` | 비회원 예약 관리 링크 토큰의 SHA-256 해시 |
| `pending_expires_at` | `TIMESTAMPTZ` | `NULL` | `PENDING_PAYMENT` 상태 슬롯 점유 만료 시각 (생성 후 15분) |
| `telegram_status` | `TEXT` | `NOT NULL DEFAULT 'PENDING' CHECK (telegram_status IN ('PENDING','SENT','PARTIAL_FAILED','FAILED','SKIPPED'))` | 텔레그램 직원 자동 알림 집계 상태 (`PENDING`: 대기, `SENT`: 대상 채널 전체 성공, `PARTIAL_FAILED`: 본사·지점 일부 실패, `FAILED`: 전체 실패, `SKIPPED`: 발송 대상 없음) |
| `telegram_last_sent_at` | `TIMESTAMPTZ` | `NULL` | 텔레그램 직원 자동 알림 최종 발송 성공 시각 |
| `email_bounce_status` | `TEXT` | `NOT NULL DEFAULT 'NONE' CHECK (email_bounce_status IN ('NONE','BOUNCED','CORRECTED'))` | 이메일 반송(오류) 추적 상태 |
| `duplicate_excluded` | `BOOLEAN` | `NOT NULL DEFAULT false` | 관리자가 개별 중복 제외 처리한 예약 여부 (향후 자동 중복 묶임 방지) |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1` | 낙관적 락(Optimistic Locking) 버전 — 동시 수정/상태 변경 충돌 방지 |
| `policy_version` | `VARCHAR(32)` | `NULL` | 예약 생성 시 고객이 동의한 예약·보증금 정책 버전 (예: `"2026-12-v1"`) |
| `policy_agreed_at` | `TIMESTAMPTZ` | `NULL` | 고객 정책 동의 시각 |
| `cancel_reason` | `TEXT` | `NULL` | 예약 취소 사유 (고객 셀프 취소 또는 관리자 취소 시 기록) |
| `cancelled_at` | `TIMESTAMPTZ` | `NULL` | 예약 취소 처리 시각 |
| `no_show_at` | `TIMESTAMPTZ` | `NULL` | 관리자 노쇼 수동 마킹 시각 |
| `anonymized_at` | `TIMESTAMPTZ` | `NULL` | 1년 경과 개인정보 마스킹 완료 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 예약 접수·생성 시각 (이관 과거 데이터의 `booking_request_date`도 `created_at`으로 통합 적재) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **상태 정합성 `CHECK` 제약:**
  ```sql
  ALTER TABLE reservations
    ADD CONSTRAINT chk_reservations_pending_expires
    CHECK ((status = 'PENDING_PAYMENT') = (pending_expires_at IS NOT NULL));
  ```
  - 모든 예약은 `status = 'PENDING_PAYMENT'`일 때만 `pending_expires_at IS NOT NULL`이며, `CONFIRMED`·`NO_SHOW`·`CANCELLED`·`EXPIRED` 전환 시 반드시 `pending_expires_at = NULL`로 초기화한다.
- **`reserved_at` 자동 동기화 트리거:**
  ```sql
  CREATE OR REPLACE FUNCTION sync_reservation_reserved_at() RETURNS trigger AS $$
  BEGIN
    NEW.reserved_at := (NEW.reserved_date + NEW.slot_time) AT TIME ZONE 'Asia/Seoul';
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE TRIGGER trg_reservations_sync_reserved_at
    BEFORE INSERT OR UPDATE OF reserved_date, slot_time ON reservations
    FOR EACH ROW EXECUTE FUNCTION sync_reservation_reserved_at();
  ```

#### `reservation_reads` — 관리자별 예약 열람 기록

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 열람한 관리자 ID (`ADMIN`·`MANAGER`·`VIEWER` 전체 지원) |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE CASCADE` | 열람한 예약 ID |
| `read_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 열람 처리 시각 |

- **기본키:** `PRIMARY KEY (user_id, reservation_id)` — 전역 단일 플래그 대신 관리자 개인별 미열람 카운트·배지 추적을 지원한다.

#### `reservation_payments` — 단체 예약 보증금 결제 이력 (`1:N` 다중 가승인 지원)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 결제 이력 ID |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE RESTRICT` | 대상 예약 ID ( **5년 결제 증빙 보관 보호** 를 위해 물리 삭제 차단; 1개 예약당 복수의 활성 `AUTHORIZED` 건 보유 가능) |
| `provider` | `TEXT` | `NOT NULL CHECK (provider IN ('paypal','legacy_squarespace'))` | 결제 수단/제공사 (해외 고객 전용, 국내 고객은 캐치테이블·네이버예약 별도 운영) |
| `payment_kind` | `TEXT` | `NOT NULL DEFAULT 'INITIAL' CHECK (payment_kind IN ('INITIAL', 'INCREMENTAL'))` | 결제 구분 (`INITIAL`: 최초 예약 시 가승인, `INCREMENTAL`: 확정 예약 인원 증가로 인한 차액 추가 가승인) |
| `order_id` | `TEXT` | `NULL UNIQUE` | PG 주문 ID (PayPal Order ID 등) |
| `authorization_id` | `TEXT` | `NULL UNIQUE` | 가승인 ID (PayPal Authorization ID) |
| `capture_id` | `TEXT` | `NULL UNIQUE` | 매입 ID (PayPal Capture ID) |
| `authorized_amount` | `NUMERIC(10,2)` | `NOT NULL CHECK (authorized_amount >= 0)` | 해당 결제 건의 가승인(또는 레거시 결제) 금액 (예약 총 보증금 = 활성 `AUTHORIZED` 건들의 합계) |
| `captured_amount` | `NUMERIC(10,2)` | `NULL CHECK (captured_amount >= 0)` | 실제 매입 완료 금액 ( **D-2 취소 시 각 활성 건 50% 부분 매입** 지원; D-1·당일·노쇼 전액 매입 시 `authorized_amount`와 동일) |
| `refunded_amount` | `NUMERIC(10,2)` | `NULL CHECK (refunded_amount >= 0)` | 사후 수동 환불 완료 금액 (USD 기준; 100% 전액 환불 시 `captured_amount`와 동일, 50% 부분 환불 시 `captured_amount × 50%`; `/analytics` 순매입액 계산 시 차감 기준) |
| `paypal_fee` | `NUMERIC(10,2)` | `NULL CHECK (paypal_fee >= 0)` | PayPal `Capture` 응답(`seller_receivable_breakdown`)에서 추출한 결제 수수료 (USD 기준, 본사→지점 정산 시 지점 부담; `Void` 시 `NULL`) |
| `net_amount` | `NUMERIC(10,2)` | `NULL CHECK (net_amount >= 0)` | 본사 PayPal 계정 순수령액이자 지점 정산 기준액 (`captured_amount - paypal_fee`, `seller_receivable_breakdown` 추출, USD 기준; `Void` 시 `NULL`) |
| `penalty_rate` | `SMALLINT` | `NULL CHECK (penalty_rate IN (0, 50, 100))` | 적용된 취소·노쇼 위약금 비율 (`0`: 정상 방문·D-3 이전 취소·관리자 면제 `Void`, `50`: D-2 취소 50% `Partial Capture`, `100`: D-1·당일 취소 또는 노쇼 100% `Full Capture`) |
| `capture_reason` | `TEXT` | `NULL CHECK (capture_reason IN ('NO_SHOW', 'LATE_CANCEL_50', 'LATE_CANCEL_100', 'ADMIN_MANUAL'))` | 보증금 매입 사유 (`NO_SHOW`: 노쇼 확정, `LATE_CANCEL_50`: D-2 취소 50% 위약금, `LATE_CANCEL_100`: D-1·당일 취소 100% 위약금, `ADMIN_MANUAL`: 관리자 수동 매입) |
| `currency` | `CHAR(3)` | `NOT NULL DEFAULT 'USD'` | 통화 코드 |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('CREATED','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','FAILED'))` | 결제 트랜잭션 상태 (`PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불) |
| `pending_changes_json` | `JSONB` | `NULL` | `INCREMENTAL` 추가 가승인 대기 중 기존 확정 예약을 덮어쓰지 않고 임시 보관하는 변경 예정 스냅샷 (`pax`, `reservedDate`, `slotTime`, `notes`). 추가 가승인 확정 시 `reservations`에 원자적 반영 |
| `pending_expires_at` | `TIMESTAMPTZ` | `NULL` | `INCREMENTAL` 추가 가승인 주문(`status = 'CREATED'`)의 결제 대기 만료 시각 (`NOW() + 15분`). 만료 시 해당 결제 건만 `EXPIRED` 전환하며 기존 확정 예약은 유지 |
| `authorized_at` | `TIMESTAMPTZ` | `NULL` | 가승인 완료 시각 |
| `expires_at` | `TIMESTAMPTZ` | `NULL` | 가승인 홀드 만료 시각 (PayPal 기준 `authorized_at + 29 days`; 다중 `1:N` 가승인 예약의 유효 만료일은 활성 건들의 **`MIN(expires_at)`** 기준) |
| `captured_at` | `TIMESTAMPTZ` | `NULL` | 위약금 취소 또는 노쇼 매입 완료 시각 |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | 정상 방문(방문일 +3일 자동 `Void` / 현장 수동 `Void`)·D-3 이전 취소·관리자 면제·지연 승인 자동 해제 시각 |
| `refunded_at` | `TIMESTAMPTZ` | `NULL` | 매입 후 환불 완료 시각 (100% 전액 또는 50% 부분 사후 수동 환불, 레거시 Squarespace 환불 등) |
| `raw_payload` | `JSONB` | `NULL` | PG API 응답 및 Webhook 원본 페이로드 (감사·디버깅용) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

> **다중(`1:N`) 활성 가승인 및 `Capture` 정산 저장 규칙:**
> - 확정 예약에서 인원 증가로 보증금 구간이 상승하면 기존 `reservations`를 즉시 덮어쓰지 않고 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'`, `pending_changes_json`, `pending_expires_at = NOW() + 15분`으로 차액 주문을 생성한다.
> - 추가 가승인이 확정되면 1개 예약이 복수의 활성 `AUTHORIZED` 결제 건을 보유(`1:N`)하며, 예약 총 보증금(`reservations.deposit_amount`)은 활성 `AUTHORIZED` 건들의 `SUM(authorized_amount)`, 유효 만료일은 **`MIN(expires_at)`** 로 산출한다.
> - `Void` / `Partial Capture(50%)` / `Full Capture(100%)` / `Refund`는 모든 활성 대상 건을 순회 실행하며, 부분 실패 시 성공 건은 반영하고 미처리 건은 `AUTHORIZED`(환불 시 `CAPTURED`) 상태로 남겨 콘솔에서 재실행(Reconciliation)한다.
> - 모든 `Capture` 금액은 **본사 PayPal 계정으로 매입** 되며, PayPal `Capture` 응답(및 `PAYMENT.CAPTURE.COMPLETED` Webhook)의 `seller_receivable_breakdown`에서 추출한 `paypal_fee`와 `net_amount`를 저장해 본사→지점 정산(수수료 지점 부담, 순수령액 기준)의 원장 근거로 사용한다.
> - 매입 완료(`CAPTURED`) 건의 사후 수동 환불(`100%` 전액 또는 `50%` 부분 환불) 시 실제 환불액을 `refunded_amount`에 기록하고 상태를 `REFUNDED` 또는 `PARTIALLY_REFUNDED`로 전환하며, `/analytics` 순매입액 집계에서 `COALESCE(refunded_amount, 0)`를 차감해 전액·부분 환불을 모두 정확히 반영한다.

---

### 3.3 중복 예약 그룹 및 메일 템플릿

#### `duplicate_groups` — 중복 예약 의심 그룹

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 중복 그룹 ID |
| `group_no` | `BIGINT` | `GENERATED ALWAYS AS IDENTITY UNIQUE` | 단조 증가 그룹 번호 (관리자 UI 표시 형식: `DUP-1042`) |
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
- **중복 자동 감지 및 정리 규칙 (이벤트 기반 즉시 감지):**
  - **실행 시점:** 별도 주기 배치 없이 예약 생성·수정(연락처·이메일·성명·방문일 변경) 이벤트 발생 시 즉시 감지한다.
  - **대상:** 오늘(KST) 이후 방문 예정인 `status IN ('PENDING_PAYMENT', 'CONFIRMED')` 예약 중 `duplicate_excluded = false`이고 `CLEARED` 그룹에 속하지 않은 예약.
  - **판별 조건 (OR):** ① `LOWER(TRIM(guest_email))` 일치 또는 `EMAIL_TYPO_MAP` 정규화 이메일 일치, ② `LOWER(TRIM(guest_name))` 일치(길이 2자 이상, 방문일 **±2일 범위** 한정), ③ 숫자만 추출한 `guest_phone` 일치(8자리 이상).
  - **자동 정리:** 예약이 `CANCELLED` 또는 `EXPIRED`되면 소속 `duplicate_group_members`에서 제거하며, 잔여 멤버가 1건 이하가 된 그룹은 고아 방지를 위해 자동 삭제한다. 관리자가 개별 제외한 예약은 `reservations.duplicate_excluded = true`로 표시해 재묶임을 방지한다.

#### `mail_templates` — 이메일 템플릿

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 템플릿 ID |
| `template_type` | `TEXT` | `NOT NULL CHECK (template_type IN ('SYSTEM', 'CUSTOM'))` | 템플릿 유형 (`SYSTEM`: 시스템 자동 발송용·조회/수정 전용, `CUSTOM`: 관리자 수동 작성용·전체 CRUD 지원; 수동 발송 UI에서는 `SYSTEM`과 `CUSTOM` 모두 선택 가능) |
| `code` | `VARCHAR(50)` | `NULL` | 시스템 자동 발송용 식별 코드 (`SYSTEM`은 필수, 예: `BOOKING_CONFIRMED`, `DEPOSIT_PENDING`; `CUSTOM`은 `NULL`) |
| `template_name` | `TEXT` | `NOT NULL` | 관리자 UI 표시명 |
| `locale` | `VARCHAR(5)` | `NOT NULL DEFAULT 'en'` | 템플릿 언어 코드 (`en`, `ko`, `ja`, `zh`) |
| `subject` | `TEXT` | `NOT NULL DEFAULT ''` | 이메일 제목 (치환 변수 지원) |
| `body_html` | `TEXT` | `NOT NULL` | 이메일 HTML 본문 |
| `requires_alt_branch` | `BOOLEAN` | `NOT NULL DEFAULT false` | 대안 지점 선택 입력 필수 여부 (문자열 치환 변수 추론 대신 명시적 플래그로 제어) |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | 사용 여부 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **유형-코드 정합성 `CHECK` 제약 및 부분 유니크 인덱스:**
  ```sql
  ALTER TABLE mail_templates
    ADD CONSTRAINT chk_mail_templates_type_code
    CHECK ((template_type = 'SYSTEM') = (code IS NOT NULL));

  CREATE UNIQUE INDEX uq_mail_templates_code_locale
    ON mail_templates (code, locale)
    WHERE code IS NOT NULL;
  ```
  - 동일 `SYSTEM` 템플릿(`BOOKING_CONFIRMED` 등)을 언어별(`en`/`ko`/`ja`/`zh`)로 1건씩 등록할 수 있도록 `(code, locale)` 부분 유니크 인덱스를 적용하며, `CUSTOM` 템플릿(`code IS NULL`)은 제한 없이 다수 등록 가능하다.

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
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 관리자 ID |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 허용 지점 ID |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 권한 부여 시각 |

- **기본키:** `PRIMARY KEY (user_id, branch_id)` — 권한 회수 시 해당 행을 `DELETE`한다.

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
| `action` | `TEXT` | `NOT NULL` | 작업 코드 (예: `RESERVATION_CREATE`, `RESERVATION_CANCEL`, `DEPOSIT_CAPTURE`, `DEPOSIT_AUTO_VOID`) |
| `target_type` | `TEXT` | `NOT NULL` | 대상 엔티티 유형 (예: `RESERVATION`, `SLOT_OVERRIDE`, `BRANCH`) |
| `target_id` | `TEXT` | `NULL` | 대상 엔티티 ID |
| `target_summary` | `TEXT` | `NULL` | 사람이 읽을 수 있는 대상 요약 (예: `WBJ-20261201-A3F9 / John Doe (10)`) |
| `changes_json` | `JSONB` | `NOT NULL DEFAULT '{}'` | 변경된 필드만 저장하는 경량 Diff (`{"field": {"before": ..., "after": ...}}`) |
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
| `provider` | `TEXT` | `NOT NULL` | 발송 제공사 (`brevo`; 추상화 확장 시 `ses`, `resend` 등 허용) |
| `provider_message_id` | `TEXT` | `NULL` | 제공사 메시지 ID (Webhook 바운스 매칭용) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('QUEUED','SENT','DELIVERED','BOUNCED','FAILED'))` | 발송 상태 |
| `error_message` | `TEXT` | `NULL` | 실패/바운스 상세 사유 |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | 발송 완료 시각 |
| `bounced_at` | `TIMESTAMPTZ` | `NULL` | 바운스 수신 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 레코드 생성 시각 |

#### `telegram_logs` — 텔레그램 직원 알림 발송 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 발송 로그 ID |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE CASCADE` | 대상 예약 ID |
| `target_type` | `TEXT` | `NOT NULL CHECK (target_type IN ('BRANCH','HQ'))` | 발송 대상 채널 구분 (`BRANCH`: 담당 지점 채널, `HQ`: 본사 통합 채널) |
| `chat_id` | `TEXT` | `NOT NULL` | 발송 대상 Telegram Chat ID |
| `event_type` | `TEXT` | `NOT NULL` | 알림 이벤트 유형 (예: `RESERVATION_CONFIRMED`, `RESERVATION_MODIFIED`, `RESERVATION_CANCELLED`, `DEPOSIT_EXPIRING_D3`) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('SENT','FAILED','SKIPPED'))` | 발송 결과 상태 |
| `error_message` | `TEXT` | `NULL` | 실패 시 오류 상세 메시지 |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | 발송 성공 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 레코드 생성 시각 |

---

### 3.5 API 멱등성 및 Webhook 처리

#### `idempotency_keys` — API 변경 요청 멱등성 관리

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `key` | `TEXT` | `NOT NULL` | 클라이언트가 전달한 `Idempotency-Key` 헤더 값 |
| `scope` | `TEXT` | `NOT NULL` | 적용 엔드포인트·주체 스코프 (예: `POST:/v1/reservations`, `POST:/v1/admin/reservations/:id/no-show`) |
| `request_hash` | `TEXT` | `NOT NULL` | 정규화된 요청 본문의 SHA-256 해시 (동일 키로 다른 페이로드 재전송 시 `409` 충돌 감지) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED'))` | 멱등 요청 처리 상태 |
| `response_status` | `SMALLINT` | `NULL` | 저장된 HTTP 응답 상태 코드 |
| `response_body` | `JSONB` | `NULL` | 저장된 JSON 응답 본문 (완료된 요청 재호출 시 그대로 반환) |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 멱등성 키 만료 시각 (기본 생성 후 24시간, 일일 배치 정리 대상) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |

- **기본키:** `PRIMARY KEY (key, scope)`

#### `webhook_events` — 외부 Webhook 멱등 수신 및 처리 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | Webhook 이벤트 내부 ID |
| `provider` | `TEXT` | `NOT NULL CHECK (provider IN ('paypal','brevo'))` | Webhook 발신 제공사 |
| `external_event_id` | `TEXT` | `NOT NULL` | 제공사 고유 이벤트 ID (PayPal `event.id`, Brevo 이벤트 식별 키) |
| `event_type` | `TEXT` | `NOT NULL` | 이벤트 유형 (예: `PAYMENT.AUTHORIZATION.VOIDED`, `hard_bounce`) |
| `payload_json` | `JSONB` | `NOT NULL` | 서명 검증을 통과한 원본 Webhook 페이로드 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSED','IGNORED','FAILED'))` | 처리 결과 상태 |
| `processed_at` | `TIMESTAMPTZ` | `NULL` | 처리 완료 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수신 시각 |

- **유니크 제약:** `UNIQUE (provider, external_event_id)` — 동일 Webhook 재전송 시 `ON CONFLICT DO NOTHING`으로 중복 처리를 원천 차단한다.

---

## 4. 핵심 인덱스 설계

```sql
-- 0. 부분 일치 검색 성능 향상을 위한 pg_trgm 확장
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 슬롯 잔여 정원 조회 및 오버부킹 방지 핵심 Partial Index
CREATE INDEX idx_reservations_slot_active
  ON reservations (branch_id, reserved_date, slot_time)
  WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED');

-- 2. PENDING_PAYMENT 15분 TTL 만료 정리 배치용 Partial Index
CREATE INDEX idx_reservations_pending_expires
  ON reservations (pending_expires_at)
  WHERE status = 'PENDING_PAYMENT';

-- 2-1. 방문예정일 +3일 노쇼 미처리 정상 방문 보증금 자동 Void 배치용 Partial Index
CREATE INDEX idx_reservations_auto_void_due
  ON reservations (reserved_date)
  WHERE status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED';

-- 3. 관리자 예약 목록 조회 (지점 + 방문일 / 접수일 / 반송 / 통계 / PII 마스킹)
CREATE INDEX idx_reservations_branch_date
  ON reservations (branch_id, reserved_date DESC, slot_time);
CREATE INDEX idx_reservations_created_at
  ON reservations (created_at DESC);
CREATE INDEX idx_reservations_guest_email
  ON reservations (LOWER(guest_email), reserved_date DESC);
CREATE INDEX idx_reservations_bounce
  ON reservations (email_bounce_status)
  WHERE email_bounce_status = 'BOUNCED';
CREATE INDEX idx_reservations_stats
  ON reservations (reserved_date, branch_id, status, guest_country_code);
CREATE INDEX idx_reservations_unmasked
  ON reservations (reserved_date)
  WHERE anonymized_at IS NULL;

-- 3-1. 관리자 콘솔 통합 키워드 부분 검색(ILIKE '%...%')용 단일 pg_trgm GIN 인덱스
CREATE INDEX idx_reservations_search_text_trgm
  ON reservations USING GIN (search_text gin_trgm_ops);

-- 3-2. 관리자별 예약 열람 역조회 (PK (user_id, reservation_id)로 사용자 기준 조회 커버)
CREATE INDEX idx_reservation_reads_res
  ON reservation_reads (reservation_id);

-- 4. 슬롯 오버라이드 날짜 범위 조회는 복합 PK (branch_id, override_date, slot_time) 선두 컬럼으로 커버됨

-- 5. 결제 만료 모니터링 (PayPal 29일 홀드 만료 임박 조회 — 1:N 예약은 활성 건 중 MIN(expires_at) 기준)
CREATE INDEX idx_reservation_payments_auth_expires
  ON reservation_payments (expires_at)
  WHERE status = 'AUTHORIZED';
CREATE INDEX idx_reservation_payments_res_id
  ON reservation_payments (reservation_id);
-- 5-1. 인원 증원 차액 추가 가승인(INCREMENTAL) 15분 TTL 만료 정리 배치용 Partial Index
CREATE INDEX idx_reservation_payments_inc_pending_expires
  ON reservation_payments (pending_expires_at)
  WHERE payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at IS NOT NULL;

-- 6. 다국어 시스템 메일 템플릿 부분 유니크 인덱스
CREATE UNIQUE INDEX uq_mail_templates_code_locale
  ON mail_templates (code, locale)
  WHERE code IS NOT NULL;

-- 7. 중복 그룹 / 감사 로그 / 이메일·텔레그램 로그 / 세션 / 멱등성 / Webhook 조회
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
CREATE INDEX idx_telegram_logs_reservation
  ON telegram_logs (reservation_id, created_at DESC);
CREATE INDEX idx_telegram_logs_failed
  ON telegram_logs (created_at DESC)
  WHERE status = 'FAILED';
CREATE INDEX idx_admin_sessions_active
  ON admin_sessions (user_id, expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_admin_sessions_expires
  ON admin_sessions (expires_at);
CREATE INDEX idx_admin_users_pending
  ON admin_users (created_at DESC)
  WHERE approval_status = 'PENDING';
CREATE INDEX idx_idempotency_keys_expires
  ON idempotency_keys (expires_at);
CREATE INDEX idx_webhook_events_status_created
  ON webhook_events (status, created_at DESC);
```

---

## 5. 슬롯 정원 계산 및 동시성 제어

### 5.1 유효 슬롯 정원(`effective_capacity`) 산출 우선순위

지점별 요일 영업시간(`branch_operating_hours`)과 슬롯 정원 규칙을 백엔드 단일 순수 정책(`policy.ts`)으로 통합하여 아래 **5단계 우선순위** 로 평가한다.

1. **1순위 — 지점 예약 모드 확인 (`branches.booking_mode`):** `booking_mode !== 'ONLINE'`(`WALK_IN_ONLY` 또는 `HIDDEN`)이면 해당 지점 전체 온라인 예약 불가(`effective_capacity = 0`).
2. **2순위 — 시간대 마스터 활성 확인 (`slot_masters.enabled`):** 해당 `slot_time`의 `slot_masters` 행이 없거나 `slot_masters.enabled = false`이면 전역 비활성(미노출, `0`).
3. **3순위 — 지점 요일별 영업시간 (`branch_operating_hours`):** `reserved_date`의 KST 요일(`day_of_week`: `0`=일 ~ `6`=토) 행을 평가한다.
   - `is_closed = true` → 정기 휴무(`0`)
   - `slot_time < open_time OR slot_time > close_time` → 영업시간 외 미노출(`0`)
   - `break_start_time IS NOT NULL AND break_start_time <= slot_time AND slot_time < break_end_time` → 브레이크타임(`0`, `status = 'BREAK_TIME'`, 다국어 라벨은 프론트엔드 i18n 렌더링)
   - 공휴일·특수일 운영 조정은 전역 공휴일 테이블 대신 4순위의 지점별 `slot_overrides`로 개별 제어한다.
4. **4순위 — 날짜 지정 오버라이드 (`slot_overrides`):** `(branch_id, override_date, slot_time)` 일치 행이 존재하면 `slot_overrides.capacity` 반환 (`0` = `CLOSED`). 행이 없으면(`DELETE`로 해제 포함) 5순위(`slot_defaults`)로 복귀한다.
5. **5순위 — 지점 기본 슬롯 (`slot_defaults`):** `(branch_id, slot_time)` 일치 행이 존재하면 `slot_defaults.capacity` 반환 (`0` = `CLOSED`). 해당 행이 없으면 `slot_masters.default_capacity`(기본 `3`)로 폴백한다.

- **마감 시간 추가 확인:** 위 5단계 결과 `effective_capacity > 0`이더라도 아래 마감 기준을 검증한다.
  - **신규 예약 생성 (및 셀프 변경 시 새 대상 슬롯):** 현재 시각(KST) 기준 `reserved_at - make_interval(hours => booking_cutoff_hours)`(기본 6시간 전)이 경과한 슬롯은 예약·이동 불가.
  - **기존 예약 셀프 변경:** 현재 시각(KST) 기준 `reserved_at - make_interval(mins => modify_cutoff_minutes)`(기본 30분 전)이 경과한 예약은 고객 셀프 변경 불가.
  - **기존 예약 셀프 취소:** 현재 시각(KST) 기준 `reserved_at - make_interval(mins => cancel_cutoff_minutes)`(기본 1분 전)이 경과한 예약은 고객 셀프 취소 불가.

### 5.2 동시성 제어 (오버부킹 방지) 및 `PENDING_PAYMENT` 15분 TTL

예약 생성·일시 변경 시 동일 `(branch_id, reserved_date, slot_time)`에 동시 요청이 들어와도 정원을 초과하지 않도록 64-bit 트랜잭션 레벨 Advisory Lock을 사용한다.

```sql
-- 트랜잭션 시작 후 슬롯 단위 64-bit 배타 잠금 획득 (커밋/롤백 시 자동 해제)
SELECT pg_advisory_xact_lock(
  hashtextextended(branch_id::text || ':' || reserved_date::text || ':' || slot_time::text, 0)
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

- **1~8인 예약:** 잠금 내에서 잔여 슬롯(`effective_capacity - active_count >= 1`) 확인 후 `status = 'CONFIRMED'`, `deposit_status = 'NA'`, `pending_expires_at = NULL`로 즉시 INSERT 및 커밋한다.
- **9인 이상 단체 예약 (PayPal 가승인):**
  1. 짧은 트랜잭션 + 잠금 내에서 잔여 슬롯 확인 후 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '15 minutes'`로 선점 INSERT 및 커밋한다(외부 PayPal HTTP 호출은 반드시 트랜잭션 밖에서 수행).
  2. 고객이 15분 내에 PayPal 가승인을 완료하고 백엔드 검증을 통과하면 `version` 낙관적 락 확인 후 `status = 'CONFIRMED'`, `deposit_status = 'AUTHORIZED'`, `pending_expires_at = NULL`로 갱신한다.
  3. **TTL 만료 처리 (신규 예약 + 증원 추가 주문 통합 배치):** 집계 쿼리 자체가 `pending_expires_at > NOW()`를 조건으로 하므로 15분이 지나면 즉시 슬롯이 풀리며, 별도 주기 배치(매 1분)가 ① 만료된 신규 `PENDING_PAYMENT` 건을 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`로 정리하고, ② 만료된 인원 증가 차액 추가 가승인 주문(`reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()`)도 `status = 'EXPIRED'`로 전환한다(이때 기존 확정 예약의 원래 인원·원래 가승인은 전혀 훼손되지 않고 그대로 유지).
  4. **TTL 만료 직후 지연 가승인 방어:** 신규 예약 또는 `INCREMENTAL` 추가 주문의 15분 만료 이후 `authorize` / `authorize-additional` 요청이나 PayPal Webhook이 뒤늦게 도착하면, 카드 홀드가 방치되지 않도록 백엔드가 즉시 PayPal `Void` API를 호출해 해당 가승인을 자동 해제하고 `reservation_payments`(`VOIDED`) 및 `activity_logs`에 기록한다.
- **일시·지점 변경 시 원자적 잠금:** 예약의 지점·날짜·시간을 변경할 때는 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬된 순서로 `pg_advisory_xact_lock(hashtextextended(..., 0))` 획득(데드락 방지)한 뒤 신규 슬롯 정원을 검증하므로, 신규 슬롯 마감 시 롤백되어 기존 슬롯이 유실되지 않는다.

---

## 6. 9개 지점 초기 시드 규칙

9개 지점의 기본 정보(`branches`)와 지점당 7개 요일 영업시간(`branch_operating_hours`)을 초기 시드로 적재한다. (전역 `public_holidays` 시드는 사용하지 않으며, 공휴일 등 특수일 영업 조정은 각 지점이 `slot_overrides`로 개별 설정한다.)

### 6.1 지점별 초기 설정 (`branches` + `branch_operating_hours` 요약)

| 순서 (`display_order`) | 지점명 (`name_i18n.en`) | `slug` | `max_pax` | `booking_mode` | `is_new` | `promo_text_i18n` (`en` 예시) | `branch_operating_hours` 요약 (요일 기준) |
|---:|---|---|---:|---|---|---|---|
| 1 | Wangbijib Myeongdong Central Branch | `myeongdong-central` | `38` | `ONLINE` | `false` | `🧀 Free Grilling Cheese on BBQ meat orders` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 2 | Hansik Wangbijib Central Branch | `hansik-central` | `46` | `ONLINE` | `true` | `🧀 Free Grilling Cheese on BBQ meat orders` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 3 | Wangbijib Myeongdong Yukho Branch | `myeongdong-yukho` | `50` | `ONLINE` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 4 | Hansik Wangbijib Euljiro Branch | `hansik-euljiro` | `60` | `ONLINE` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 5 | Wangbijib Jongno Branch | `jongno` | `64` | `ONLINE` | `false` | `NULL` | 평일(1~5) `11:30~21:00` (브레이크 `14:00~17:00`) / 주말(0,6) `17:00~21:00` (브레이크 없음) |
| 6 | Wangbijib City Hall Branch | `city-hall` | `75` | `ONLINE` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 `14:00~17:00`) |
| 7 | Wangbijib Myeongdong 2nd Branch | `myeongdong-2nd` | `40` | `ONLINE` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 8 | Hansik Wangbijib Myeongdong Branch | `hansik-myeongdong` | `20` | `ONLINE` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 없음) |
| 9 | Wangbijib Myeongdong Main Store Branch | `myeongdong-main` | `0` | `WALK_IN_ONLY` | `false` | `NULL` | 전요일(0~6) `11:30~21:00` (브레이크 없음, `booking_mode = 'WALK_IN_ONLY'`) |

### 6.2 `branch_operating_hours` 시드 예시 (종로점 `jongno`, 7행)

| `day_of_week` | 요일 | `is_closed` | `open_time` | `close_time` | `break_start_time` | `break_end_time` |
|---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `0` | 일 | `false` | `17:00:00` | `21:00:00` | `NULL` | `NULL` |
| `1` | 월 | `false` | `11:30:00` | `21:00:00` | `14:00:00` | `17:00:00` |
| `2` | 화 | `false` | `11:30:00` | `21:00:00` | `14:00:00` | `17:00:00` |
| `3` | 수 | `false` | `11:30:00` | `21:00:00` | `14:00:00` | `17:00:00` |
| `4` | 목 | `false` | `11:30:00` | `21:00:00` | `14:00:00` | `17:00:00` |
| `5` | 금 | `false` | `11:30:00` | `21:00:00` | `14:00:00` | `17:00:00` |
| `6` | 토 | `false` | `17:00:00` | `21:00:00` | `NULL` | `NULL` |

> 요일 표기는 Sun-0 기준(`0`: 일요일, `1`: 월 ~ `6`: 토)을 사용한다. 공휴일에 주말과 동일한 운영 제한이 필요한 지점은 해당 날짜의 `slot_overrides`에 `capacity = 0` 행을 등록한다.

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

> PayPal Authorization 홀드는 각 결제 건의 `authorized_at`으로부터 최대 29일간 유효(`expires_at`)하며, 다중(`1:N`) 가승인 예약의 유효 만료일은 활성 건들의 **`MIN(expires_at)`** 을 기준으로 관리한다. 전 인원(1~79인)의 최대 사전 예약 기간을 `max_advance_days = 21`(3주)로 통일 제한하므로 방문 종료 후 노쇼 정산(`Capture`)까지 최소 8일의 여유가 보장되어 별도 재승인 워크플로우가 불필요하다.
>
> **인원 증감 및 4단계 취소·노쇼 위약금 저장 규칙 (`Asia/Seoul` KST 달력 일수 기준):**
> - **인원 증가로 보증금 구간 상승 (8인 이하→9인+ 및 9인+→상위 구간):** 차액(`calcDeposit(newPax) - currentAuthorizedTotalUsd`)만 `payment_kind = 'INCREMENTAL'`로 추가 PayPal 가승인(`1:N`)하여 셀프 증원할 수 있으며, 승인 확정 시 `reservations.deposit_amount`를 활성 `AUTHORIZED` 건들의 합계로 갱신한다(결제 이탈·15분 TTL 만료 시 기존 확정 예약 원형 유지).
> - **인원 축소 (9인+ 구간 내 축소 및 9인+→8인 이하 축소 모두):** **보증금 감액 및 자동 `Void` 없이 원래 가승인 총액을 그대로 유지** 한다. 따라서 인원 축소는 D-2 이후에도 변경 마감(30분 전)까지 허용되며, D-2 이후에는 위약금 우회 방지를 위해 고객 셀프 **날짜 변경(연기)** 만 차단한다.
> - **D-3 이전(`daysUntilVisit >= 3`) 취소 또는 정상 방문 (8인 이하로 축소한 `AUTHORIZED` 건 포함):** 위약금 `0%` → 모든 활성 `AUTHORIZED` 건 순회 PayPal `Void` (`penalty_rate = 0`, `capture_reason = NULL`, `voided_at` 기록). 정상 방문 건은 방문일 기준 3일 이내(D+0 ~ D+2) 노쇼 미마킹 시 방문일 +3일 `04:00 KST` 배치(`auto-void-visited-deposits`)가 자동 `Void` 실행하며, 현장 요청 시 콘솔 수동 즉시 `Void`도 가능하다.
> - **D-2(`daysUntilVisit === 2`) 취소:** 위약금 `50%` → 모든 활성 `AUTHORIZED` 건 순회 PayPal `Partial Capture` (각 건 `authorized_amount × 50%` + `final_capture: true`, 잔여 50% 자동 해제, `penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`, `captured_amount`·`paypal_fee`·`net_amount` 기록).
> - **D-1·방문 당일 취소(`daysUntilVisit <= 1`) 또는 노쇼(`NO_SHOW`):** 위약금 `100%` → 인원 축소 여부와 무관하게 원래 총 가승인액 기준으로 모든 활성 `AUTHORIZED` 건 순회 PayPal `Full Capture` (`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'` 또는 `'NO_SHOW'`, `captured_amount`·`paypal_fee`·`net_amount` 기록). 모든 `Capture` 금액은 본사 PayPal 계정으로 매입되며, 본사가 각 지점에 수수료 차감 순수령액(`net_amount`) 기준으로 정산한다.
> - **관리자 수동 취소 예외 및 사후 수동 환불 (`MANAGER` 이상):** 가승인(`AUTHORIZED`) 상태의 관리자 수동 취소 시 기본은 현재 KST D-Day 정책을 자동 제안하되 `MANAGER` 이상(`ADMIN` 및 할당 지점 `MANAGER`)은 0~2일 전 구간에서도 `reason` 입력 후 `VOID`(100% 해제)·`CAPTURE_50`(50% 해제)·`CAPTURE_100`(환불 불가) 선택이 가능하다. 매입 완료(`CAPTURED`) 건도 `MANAGER` 이상이 이중 확인 및 `reason` 입력 후 `refundRate: 100 | 50`을 명시 선택해 사후 환불할 수 있으며, `refunded_amount`와 상태(`REFUNDED` / `PARTIALLY_REFUNDED`)를 기록해 `/analytics` 순매입액 계산에서 차감한다. 상세는 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 참조.

---

## 8. Google Sheets → PostgreSQL 초기 1회 마이그레이션

기존 `wangbijib-rms-admin`(`MigrationService.SCHEMA`)의 **10개 운영 시트** 를 PostgreSQL로 1회 이관한다. 원본 설문 응답 시트(`Responses`)는 이미 `reservation` 시트로 가공 적재되어 있으므로 이관 대상에서 제외한다.

> **전환기 운영 및 이관 원칙:** 시스템 전환 시점 기준 기존에 접수된 진행 중 예약은 **기존 GAS 어드민에서 끝까지 관리·종료** 한다. PostgreSQL로 이관된 과거 예약 데이터는 별도의 레거시 플래그 없이 `reservations` 테이블에 표준 상태(`CONFIRMED`·`CANCELLED`·`EXPIRED`)로 통합 적재되며, 방문 일자(`reserved_date`) 기준으로 자연스럽게 구분되어 관리자 콘솔 과거 이력·통계 조회 및 1년 PII 마스킹 대상에 포함된다.

### 8.1 시트 → 테이블 매핑 (FK 의존성 적재 순서)

| 순서 | 원본 시트 | 대상 테이블 | 주요 컬럼 매핑 및 변환 규칙 | 제외 컬럼 |
|---:|---|---|---|---|
| 1 | `branch` | `branches`, `branch_operating_hours` | `id`→`id`, `branch_name_en`·`branch_name_ko`→`name_i18n`, `address`, `google_map_link`, `enabled=true`→`booking_mode='ONLINE'`(명동본점은 `'WALK_IN_ONLY'`). `slug`·`display_order`·`is_new`·`max_pax`·`promo_text_i18n`·`booking_cutoff_hours(6)`·`modify_cutoff_minutes(30)`·`cancel_cutoff_minutes(1)` 및 지점당 7행 `branch_operating_hours`는 6장 시드 규칙 병합 | `calendar_id` |
| 2 | `slot_master` | `slot_masters` | `time`→`slot_time`(자연 PK; **Google Sheets 1899년 Date LMT `+08:27:52` 32분 드리프트** 방지를 위해 반드시 KST 벽시계 표시값 `HH:mm` 문자열로 추출), `slot`→`default_capacity`, `enabled` | `id` |
| 3 | `slot_default` | `slot_defaults` | `branch_id`, `slot_master.time`→`slot_time`, `enabled=true ? slot : 0`→`capacity` (복합 PK `(branch_id, slot_time)`) | `id`, `enabled` |
| 4 | `slot_override` | `slot_overrides` | `enabled=true` 행만 이관(`enabled=false`는 기본 정원 복귀 의미이므로 미적재). `branch_id`, `date`→`override_date`, `slot_master.time`→`slot_time`, `slot`→`capacity`, `reason` (복합 PK `(branch_id, override_date, slot_time)`) | `id`, `enabled` |
| 5 | `user` | `admin_users` | `id`→`id`, `LOWER(user_email)`→`email`, `user_name`→`name`, `UPPER(role)`→`role`, `enabled=true`→`approval_status='APPROVED'` / `enabled=false`→`'DISABLED'` | - |
| 6 | `user_branch_permission` | `user_branch_permissions` | `enabled=true` 행만 `(user_id, branch_id)`로 이관 (삭제된 `user_id`/`branch_id` 고아 행은 로그 기록 후 스킵) | `id`, `enabled` |
| 7 | `mail_template` | `mail_templates` | `id`→`id`, `template_name`, `body_html`, `enabled`, `locale = 'en'`. 기존 `DEPOSIT_PENDING` ID(`3ed5cdb9-...`)는 `code = 'DEPOSIT_PENDING'`, `template_type = 'SYSTEM'` 부여(그 외 `code = NULL`, `template_type = 'CUSTOM'`). 본문에 `[[alt_`가 포함된 템플릿은 `requires_alt_branch = true`로 설정 | - |
| 8 | `reservation` | `reservations` (+ `reservation_payments`) | `id`→`id`, `booking_request_date`→`created_at`, `reservation_date`→`reserved_date` + `slot_time`(1899 LMT 32분 드리프트 방어, `reserved_at`은 DB 트리거 자동 계산), `customer_name`→`guest_name`, `phone_number`→`guest_phone`(선행 `'` 제거) + `guest_country_code`(`libphonenumber-js` 파생, 식별 불가 시 `'UNKNOWN'`), `email`→`LOWER(guest_email)`, `notes`(선행 `'` 제거), `internal_notes`, `private_notes`, `message_sent_at`→`telegram_last_sent_at`(존재 시 `telegram_status = 'SENT'`, 미존재 시 `'SKIPPED'`), `deposit_amount`(통화 기호/콤마 제거 후 수치 파싱). `reservation_code`는 `WBJ-YYYYMMDD-<id 앞 4자리 대문자>`(동일 일자 충돌 시 6자리 확장)로 결정적 생성 | `response_id`, `is_read`, `email_thread_id`, `calendar_id`, `event_id` |
| 9 | `duplicate_group` | `duplicate_groups`, `duplicate_group_members` (+ `reservations.duplicate_excluded`) | `group_id`가 `cleared_<reservationId>` 패턴인 개별 제외 행은 해당 예약의 `reservations.duplicate_excluded = true`로 전환. 그 외 평면 행은 `group_id` 기준으로 그룹화하여 `duplicate_groups`(`group_no` 자동 발번, `UPPER(group_type)`, `UPPER(status)`, `mail_sent_at`)와 `duplicate_group_members`로 분리 (존재하지 않는 `reservation_id` 고아 행은 스킵) | 시트 행 단위 `id`, `group_id` |
| 10 | `activity_log` | `activity_logs` | `id`→`id`, `timestamp`→`created_at`, `actor_type = 'ADMIN'`(이메일 부재 시 `'SYSTEM'`), `actor_email`, `actor_name`, `ip`, `action`, `target_type`, `target_id`, `target`→`target_summary`, `changes_json = '{}'`, `details`, `status`는 `'완료'`/`'SUCCESS'`→`'SUCCESS'`, `'실패'`/`'FAILURE'`→`'FAILURE'`로 매핑 (텍스트 컬럼 선행 `'` 제거) | - |

### 8.2 상태값 변환 매핑 (`reservation`)

#### 예약 상태 (`status`)

| 원본 `status` | 조건 | 신규 `reservations.status` | 비고 |
|---|---|---|---|
| `confirm` | 전체 | `CONFIRMED` | 확정 예약 승계 (`pending_expires_at = NULL`) |
| `pending` | 9인 미만 또는 보증금 완료 | `CONFIRMED` | 확정 예약 승계 |
| `pending` | 9인 이상 + `deposit_status = 'pending'` | `EXPIRED` | 미입금 종료 건 정리 (`deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`; 진행 중인 전환기 건은 기존 GAS에서 마무리) |
| `cancel` | 전체 | `CANCELLED` | 취소 예약 승계 |

#### 보증금 상태 (`deposit_status`) 및 과거 결제 레코드 생성

| 원본 `deposit_status` | 신규 `reservations.deposit_status` | `reservation_payments` 이관 |
|---|---|---|
| `n/a` (또는 공백) | `NA` | 생성 안 함 |
| `pending` | `EXPIRED` | 생성 안 함 |
| `confirm` | `CAPTURED` | `provider = 'legacy_squarespace'`, `status = 'CAPTURED'`, `authorized_amount = deposit_amount`, `captured_amount = deposit_amount`, `captured_at = deposit_paid_at` 레코드 1건 생성 |
| `refund` | `REFUNDED` | `provider = 'legacy_squarespace'`, `status = 'REFUNDED'`, `authorized_amount = deposit_amount`, `captured_amount = deposit_amount`, `refunded_amount = deposit_amount`, `captured_at = deposit_paid_at`, `refunded_at = deposit_refund_at` 레코드 1건 생성 |

### 8.3 멱등성 및 정제·검증 원칙

- **재실행 안전성:** UUID 기반 테이블은 기존 UUID를 유지하며 `INSERT ... ON CONFLICT (id) DO NOTHING`(마스터·시드 병합 및 자연키·복합 PK 테이블은 해당 PK 기준 `ON CONFLICT ... DO UPDATE`)으로 작성해 중복 적재를 원천 차단한다.
- **데이터 정제 필수 항목:**
  1. **Google Sheets 1899 LMT 32분 드리프트 방어:** Sheets 내부 시리얼 Date의 `1899-12-30` 기준 서울 LMT(`+08:27:52`) 오프셋으로 인해 32분 오차가 발생하는 문제를 막기 위해 시간 컬럼은 반드시 표시 문자열(`HH:mm`) 기준으로 파싱한다.
  2. **선행 작은따옴표(`'`) 일괄 제거:** 기존 GAS `safeCell`이 수식 오인식을 막기 위해 `phone_number`, `notes`, `activity_log` 텍스트 앞에 붙였던 선행 `'`를 제거한다.
  3. **이상치 격리 리포트:** `pax <= 0` 또는 `pax > 79` 등 스키마 제약 위반 행은 사전 드라이런 리포트에 출력하고 별도 확인 후 정제한다.
- **이관 검증:** 이관 직후 ① 테이블별 총 건수 대조, ② 상태별·지점별 집계 및 결제 합계 대조, ③ 트리거 기반 `reserved_at` 및 `search_text` 생성 정합성 확인을 완료한다. 기존 전환기 예약이 모두 소화되면 Google Sheets 및 GAS를 최종 아카이브한다.

---

## 9. 개인정보 보관·마스킹 정책

- **최소 수집 원칙:** 예약 운영에 필수적인 `guest_name`, `guest_email`, `guest_phone`만 수집한다. 카드번호·CVC 등 민감 결제정보는 PayPal JS SDK가 직접 처리하며 당사 DB에 저장하지 않는다.
- **토큰 보안:** 비회원 예약 관리 링크의 원본 토큰은 이메일 발송 직후 폐기하고, DB(`reservations.manage_token_hash`)에는 SHA-256 해시값만 저장한다.
- **1년 경과 PII 자동 마스킹 기준 (일일 배치):**
  - **대상 조건:** `reserved_date < (CURRENT_DATE AT TIME ZONE 'Asia/Seoul') - INTERVAL '1 year'` AND `anonymized_at IS NULL`
  - **적용 범위:** 방문 마킹(`VISITED`)을 사용하지 않으므로 상태(`CONFIRMED`, `NO_SHOW`, `CANCELLED`, `EXPIRED`)와 무관하게 방문일로부터 1년이 지난 **모든 예약(이관 과거 데이터 포함)** 을 대상으로 한다.
  - **예약 테이블 처리:** `guest_name = 'MASKED'`, `guest_email = 'masked@deleted.local'`, `guest_phone = ''`, `notes = NULL`, `manage_token_hash = NULL`, `anonymized_at = NOW()`로 일괄 갱신한다(`search_text` 생성 컬럼도 자동 갱신; 통계 유지용 `guest_country_code`, `pax`, `branch_id`, `reserved_date`, `status`는 보존).
  - **`activity_logs` / `email_logs` 비식별화:** 동일 1년 보존 주기 경과 시 `email_logs`의 `recipient_email`·개인정보 포함 제목을 마스킹하고, `activity_logs`의 고객 `actor_email`·`actor_name`·`ip`·`target_summary` 및 **`changes_json` JSONB 내부의 PII 키(`guest_name`, `guest_email`, `guest_phone`, `notes` 등)** 를 재귀적으로 마스킹한다.
- **결제 증빙 5년 분리 보관:**
  - `reservation_payments`는 `ON DELETE RESTRICT` 외래키로 물리 삭제를 차단하여 전자상거래·세무 증빙 요건(5년)을 준수한다.
  - 매입(`CAPTURED`)·부분 환불(`PARTIALLY_REFUNDED`)·전액 환불(`REFUNDED`) 이력의 거래 식별자(`order_id`, `authorization_id`, `capture_id`), 금액 및 정산 필드(`authorized_amount`, `captured_amount`, `refunded_amount`, `paypal_fee`, `net_amount`), 처리 시각은 5년간 보존하되, 1년 경과 시 `raw_payload` JSONB 내부의 불필요한 고객 개인정보(이메일·이름·주소 등)만 마스킹한다.
