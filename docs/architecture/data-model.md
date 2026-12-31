# Wangbijib RMS — 데이터 모델 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 데이터 모델 상세설계  
**문서버전:** Draft 0.78
**최근작성일:** 2026.12.31 18:25:48
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [백엔드 아키텍처 상세설계](./backend-architecture.md) · [인프라 상세설계](./infrastructure.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·예약금 정책](../policies/payment-and-deposit-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

---

## 1. 설계 원칙

- **DBMS:** PostgreSQL 16+ (Oracle Cloud VM 로컬 운영, 유일한 Source of Truth)
- **네이밍 규칙:** 모든 테이블명·컬럼명·인덱스명은 `snake_case`를 사용한다.
- **기본키(PK):** 복합 PK를 사용하는 `slot_defaults`(`branch_id, slot_time`), `slot_overrides`(`branch_id, override_date, slot_time`), `user_branch_permissions`(`user_id, branch_id`), `reservation_reads`(`user_id, reservation_id`), `idempotency_keys`(`key, scope`)와 날짜 자연키 PK를 사용하는 `public_holidays`(`holiday_date`), 채널 코드 자연키 PK를 사용하는 `telegram_channels`(`code`)를 제외한 모든 테이블은 `UUID` (`gen_random_uuid()`)를 사용한다. 기존 Google Sheets 이관 대상 엔티티의 UUID를 그대로 승계하여 마이그레이션 멱등성을 보장한다.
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

    slot_defaults ||--o{ slot_overrides : "지점 슬롯 시각 기준"

    reservations ||--o{ reservation_payments : "단체 예약금 결제"
    reservations |o--o| reservations : "지점 이동 (transferred_from / transferred_to)"
    reservations ||--o{ reservation_reads : "관리자별 열람 기록"
    reservations |o--o{ email_logs : "이메일 발송 이력"
    reservations |o--o{ telegram_logs : "텔레그램 알림 이력"

    mail_templates |o--o{ email_logs : "수동 발송 템플릿"
    admin_users ||--o{ user_branch_permissions : "접근 지점"
    admin_users ||--o{ reservation_reads : "예약 열람 기록"
    admin_users ||--o{ notification_dismissals : "헤더 알림 숨김"
    admin_sessions ||--o{ push_subscriptions : "웹 푸시 기기"
    admin_users ||--o{ user_oauth_accounts : "Google·Kakao 연동"
    admin_users ||--o{ admin_sessions : "HttpOnly 세션"
    admin_users |o--o{ telegram_channels : "본사 채널 ID 수정자"
```

> `public_holidays`(전역 한국 공휴일, 날짜로만 참조), `activity_logs`(다형적 감사 대상 `target_type`/`target_id`), `idempotency_keys`(API 요청 멱등성), `webhook_events`(외부 Webhook 중복 수신 방지), `outbox_jobs`(외부 호출 대기열)는 독립 운영 테이블이므로 별도 FK를 걸지 않는다.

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
| `google_map_link` | `TEXT` | `NULL` | Google Maps 외부 링크 (예약 확정·관리 화면 길찾기용) |
| `google_map_embed_url` | `TEXT` | `NULL` | Google Maps 공식 임베드 URL (`https://www.google.com/maps/embed?pb=...`, 미설정 시 예약 화면에서 `address` 기반 지도로 폴백) |
| `description_i18n` | `JSONB` | `NOT NULL DEFAULT '{}'` | 다국어 지점 소개 문구 (`{"en": "...", "ko": "..."}`) |
| `promo_text_i18n` | `JSONB` | `NULL` | 다국어 지점 프로모션 배너 문구 (`{"en": "...", "ko": "..."}`, 미사용 시 `NULL`) |
| `is_new` | `BOOLEAN` | `NOT NULL DEFAULT false` | 신규 오픈 배지(`✨ Newly Opened`) 표시 여부 |
| `display_order` | `SMALLINT` | `NOT NULL DEFAULT 0` | 예약 화면 지점 목록 노출 순서 (오름차순, 같으면 `slug` 순). 콘솔 지점 목록의 순서 편집(`PUT /admin/branches/order`, `ADMIN`)이 전 지점을 1부터 다시 매기고, 신규 지점은 기존 최댓값 + 1(맨 뒤). 예약 사이트는 `ONLINE` 지점 뒤에 `WALK_IN_ONLY` 지점을 표시하고(각 묶음 안에서 이 순서), `HIDDEN` 지점은 표시하지 않는다 |
| `max_pax` | `SMALLINT` | `NOT NULL DEFAULT 20 CHECK (max_pax >= 0 AND max_pax <= 79)` | 지점별 1팀 최대 예약 인원 (워크인 전용·비활성 지점은 `0`) |
| `telegram_chat_id` | `TEXT` | `NULL` | 지점 직원용 텔레그램 채널/그룹 Chat ID — **지점 채널의 유일한 Source of Truth** (환경변수 미사용). 초기값은 시드 파일(`seed/telegram-channels.local.json`의 `branches.<slug>`)에서 DB 값이 `NULL`일 때만 채우고(6장), 이후 변경은 `ADMIN`이 콘솔에서 수행하며 조회·수정 모두 `ADMIN` 전용. 예약 이벤트 발생 시 본사 예약 채널(`telegram_channels.code = 'HQ'`)과 함께 2곳 동시 발송, 미설정 시 예약 채널만 발송 (채널 구분: [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.2절) |
| `booking_mode` | `TEXT` | `NOT NULL DEFAULT 'ONLINE' CHECK (booking_mode IN ('ONLINE', 'WALK_IN_ONLY', 'HIDDEN'))` | 지점 예약 운영 모드 (`ONLINE`: 온라인 예약 활성, `WALK_IN_ONLY`: 목록 노출·워크인 전용, `HIDDEN`: 예약 화면 미노출) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

> **공휴일·특수일 운영 정책:** 요일별 정기 영업시간·휴무·브레이크타임은 아래 `branch_operating_hours`에서 관리한다. 한국 공휴일은 전역 `public_holidays` 테이블로 관리하되, 공휴일에는 전 지점이 일요일 영업시간을 적용한다(5.1절, 지점별 옵션 `holiday_uses_sunday_hours`는 api 0.21.0 마이그레이션 `0025_branches_drop_holiday_sunday`로 삭제). 공휴일을 다르게 운영하는 지점은 그 날짜의 `slot_overrides`로 설정한다. 그 밖의 대관·임시 휴무 등 특정 일자 운영 조정은 지점별 `slot_overrides`로 개별 관리한다.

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

#### `public_holidays` — 한국 공휴일 (전역)

공공데이터포털 한국천문연구원 특일정보(`SpcdeInfoService/getRestDeInfo`, `isHoliday = Y`)를 `sync-public-holidays` 배치(매년 12월 1일 05:00 KST 다음 해 + 매월 1일 05:00 KST 당해·다음 해 재동기화)로 자동 적재하고, `ADMIN`이 콘솔 설정 "공휴일" 탭에서 수동 보정한다([backend-architecture.md](./backend-architecture.md) 6.2절, [reservation-api.md](../api/reservation-api.md) 7.4절).

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `holiday_date` | `DATE` | `PK` | 공휴일 날짜 (`YYYY-MM-DD`, KST) |
| `name` | `TEXT` | `NOT NULL` | 공휴일명 (예: `기독탄신일`, `대체공휴일`; 고객 응답 `holidayName`) |
| `source` | `TEXT` | `NOT NULL CHECK (source IN ('API','MANUAL'))` | 출처 (`API`: 자동 동기화, `MANUAL`: 관리자 수동 추가) |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | 활성 여부 (`false`이면 공휴일로 평가하지 않음) |
| `admin_override` | `BOOLEAN` | `NOT NULL DEFAULT false` | 관리자가 `API` 행의 `is_active`를 직접 바꿨는지 여부 (`true`이면 동기화가 `is_active`를 유지) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **동기화 규칙:** `API` 행만 UPSERT하고 `MANUAL` 행은 절대 덮어쓰거나 삭제하지 않는다. 원본 응답에서 사라진 `API` 행은 삭제하지 않고 `is_active = false`로 전환하며, 원본에 다시 나타나면 `is_active = true`로 되돌린다. 단 `admin_override = true` 행은 `is_active`를 바꾸지 않는다(관리자 보정 우선). 실패 시 기존 행을 유지하고 DEV 채널 `[배치] 자동 작업 - 실패` 알림 후 다음 실행에서 재시도한다.
- **관리 규칙:** `MANUAL` 행은 추가·수정·삭제, `API` 행은 비활성화·재활성화만 허용한다(모든 변경 `ADMIN` 전용, 감사 대상 `HOLIDAY`).

> **슬롯 단위 및 정원 기준:** 예약 슬롯은 **10분 단위** (`11:30`, `11:40`, `11:50`, …)로 운영하며, 현재 운영 정원은 슬롯당 **1팀** 이다(`0`=마감, `1`=오픈; 정원 초과는 관리자 `allowOverbooking` + 사유 입력 시에만 예외). 정원 컬럼은 정수(`>= 0`)로 두어 향후 증설 시 값만 변경한다. 정원은 **방문 시작 시각 기준 팀 수** 만 계산하며, 식사 시간(테이블 점유 시간)은 현재 모델에 반영하지 않는다(추후 검토).

#### `slot_defaults` — 지점별 슬롯 목록 및 기본 정원

지점의 예약 가능 시각 목록 자체다. **행이 있으면 해당 지점에 그 시각이 존재하고, 행이 없으면 그 시각은 존재하지 않는다** (전역 시간대 마스터 테이블 없음). 시드·신규 지점 생성 시 요일별 가장 이른 `open_time`부터 가장 늦은 `close_time`까지 10분 간격으로 `capacity = 1` 행을 자동 생성한다(6장).

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `slot_time` | `TIME` | `NOT NULL CHECK (EXTRACT(MINUTE FROM slot_time)::int % 10 = 0 AND EXTRACT(SECOND FROM slot_time) = 0)` | 예약 슬롯 시각 (`HH:MM:00`, KST, **10분 단위** ) |
| `capacity` | `SMALLINT` | `NOT NULL DEFAULT 1 CHECK (capacity >= 0)` | 해당 지점·시간대 최대 수용 팀 수 (기본 **1팀** , `0`이면 해당 시간대 마감) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **기본키:** `PRIMARY KEY (branch_id, slot_time)`

#### `slot_overrides` — 특정 일자 슬롯 재정의 (공휴일·임시 휴무·정원 조정)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id) ON DELETE CASCADE` | 지점 ID |
| `override_date` | `DATE` | `NOT NULL` | 적용 날짜 (`YYYY-MM-DD`, KST) |
| `slot_time` | `TIME` | `NOT NULL CHECK (EXTRACT(MINUTE FROM slot_time)::int % 10 = 0 AND EXTRACT(SECOND FROM slot_time) = 0)` | 예약 슬롯 시각 (`HH:MM:00`, KST, **10분 단위** ) |
| `capacity` | `SMALLINT` | `NOT NULL CHECK (capacity >= 0)` | 재정의 팀 정원 (`0`이면 해당 일자·시간대 마감) |
| `reason` | `TEXT` | `NULL` | 변경 사유 (예: `공휴일 운영 조정`, `단체 대관`, `임시 휴무`, `일괄 설정`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **기본키:** `PRIMARY KEY (branch_id, override_date, slot_time)`
- **외래키:** `FOREIGN KEY (branch_id, slot_time) REFERENCES slot_defaults (branch_id, slot_time) ON DELETE CASCADE` — 오버라이드는 해당 지점 `slot_defaults`에 존재하는 시각에만 등록할 수 있으며, 슬롯 목록에서 시각을 제거하면 그 시각의 오버라이드도 함께 삭제된다.
- **오버라이드 의미 규칙:**
  - **행 존재 = 오버라이드 적용:** 특정 일자의 예외를 해제할 때는 해당 행을 `DELETE`하여 **`slot_defaults` 기본 정원으로 자동 복귀** 한다.
  - **임시 마감 / 공휴일 휴무:** 해당 `(branch_id, override_date, slot_time)`에 **`capacity = 0`** 행을 등록(`UPSERT`)하여 마감 처리한다.

---

### 3.2 예약 및 단체 예약금 결제

#### `reservations` — 예약 본체

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 예약 ID |
| `reservation_code` | `TEXT` | `NOT NULL UNIQUE` | 고객 안내용 예약번호 (예: `WBJ-A3F9KX`). `WBJ-` + 31자 알파벳(`23456789ABCDEFGHJKMNPQRSTUVWXYZ`, `0 O 1 I L` 제외) 6자(약 8.9×10^8 조합)를 CSPRNG로 생성하며 날짜를 포함하지 않는다. `UNIQUE` 충돌 시 재생성 후 재시도. 예약 조회(`POST /public/manage/lookup`)의 1요소 |
| `branch_id` | `UUID` | `NOT NULL FK -> branches(id)` | 예약 지점 ID |
| `reserved_date` | `DATE` | `NOT NULL` | 방문 일자 (`YYYY-MM-DD`, KST) |
| `slot_time` | `TIME` | `NOT NULL` | 방문 슬롯 시각 (`HH:MM:00`, KST) |
| `reserved_at` | `TIMESTAMPTZ` | `NOT NULL` | 방문 일시 (`BEFORE INSERT OR UPDATE` 트리거가 `(reserved_date + slot_time) AT TIME ZONE 'Asia/Seoul'`로 자동 계산·유지) |
| `pax` | `SMALLINT` | `NOT NULL CHECK (pax >= 1 AND pax <= 100)` | 예약 인원. 고객 경로는 애플리케이션에서 `MIN(79, branches.max_pax)` 이하로 검증하며, 관리자 생성·수정·지점 이동만 `allowOverbooking: true` + 사유(`reason`) 입력 시 지점 `max_pax`·79인 초과(80인+ 대형 단체 등, 최대 100)를 허용 |
| `guest_name` | `TEXT` | `NOT NULL` | 예약자 성명 |
| `guest_email` | `TEXT` | `NOT NULL` | 예약자 이메일 (소문자 정규화 저장) |
| `guest_phone` | `TEXT` | `NOT NULL` | 예약자 연락처 (국제번호 포함 문자열) |
| `guest_country_code` | `VARCHAR(7)` | `NOT NULL DEFAULT 'UNKNOWN'` | 전화번호 국가번호 기반 파생 국가 코드 (`ISO 3166-1 alpha-2`, 예: `US`, `CA`, `JP`, `TW`, `SG`, `KR`). `libphonenumber-js`로 파싱(`+1` 등 공통 국가번호는 지역번호 기반 구분)하며, 식별 불가·비정상 번호는 기본 국가 추정 없이 `UNKNOWN`(이상 데이터)으로 저장 |
| `notes` | `TEXT` | `NULL` | 고객 요청사항 |
| `promo_text` | `TEXT` | `NULL` | 예약할 때 적용된 지점 프로모션 문구(영문, v0.23.0). 온라인 예약 생성 시 `branches.promo_text_i18n.en` 을 복사하며 이후 지점 문구가 바뀌거나 지워져도 유지된다. 직원 입력 예약은 `NULL`, 지점 이동은 원래 예약 값을 그대로 옮긴다. 마이그레이션 `0026` 이 배포 시점의 방문 예정 온라인 예약(`created_by_admin_id IS NULL`, 레거시 이관 제외)에 현재 지점 문구를 채웠다 |
| `internal_notes` | `TEXT` | `NULL` | 매장 직원 공유 메모 |
| `private_notes` | `TEXT` | `NULL` | 본사/관리자 전용 비공개 메모 |
| `search_text` | `TEXT` | `GENERATED ALWAYS AS (reservation_code \|\| ' ' \|\| guest_name \|\| ' ' \|\| guest_email \|\| ' ' \|\| guest_phone \|\| ' ' \|\| COALESCE(notes, '') \|\| ' ' \|\| COALESCE(internal_notes, '') \|\| ' ' \|\| COALESCE(private_notes, '')) STORED` | 관리자 콘솔 통합 키워드 부분 검색(`ILIKE`)용 자동 생성 컬럼 (단일 `pg_trgm` GIN 인덱스 대상) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('PENDING_PAYMENT','CONFIRMED','NO_SHOW','CANCELLED','EXPIRED'))` | 예약 상태 ( **방문 마킹 `VISITED` 없음** — `reserved_at + 10분` ~ `reserved_date + 1일`(KST) 구간에서만 노쇼 수동 마킹(구간 밖 `409 NO_SHOW_WINDOW_INVALID`), +2일 미처리 예약금은 정상 방문 판단 자동 `Void`; 10분 결제 TTL 만료는 `EXPIRED`로 분리. 콘솔의 `방문완료` 는 저장하지 않는 표시 상태 — `CONFIRMED` 이고 `reserved_at + 10분 <= NOW()`, 관리자 API `displayStatus`) |
| `deposit_status` | `TEXT` | `NOT NULL DEFAULT 'NA' CHECK (deposit_status IN ('NA','PENDING','AUTHORIZED','CAPTURED','VOIDED','EXPIRED','PARTIALLY_REFUNDED','REFUNDED','CAPTURE_DECLINED','TRANSFERRED','CARD_SAVED','AUTH_FAILED','DEPOSIT_PENDING'))` | 단체 예약금 상태 (`CARD_SAVED`: Stripe 카드만 저장, 방문 3일 전 가승인 예정 / `AUTH_FAILED`: 저장 카드 가승인 실패 — [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절 / `DEPOSIT_PENDING`: 결제 대기 — 예약금을 내지 않은 예약금 대상 인원 예약(직원 생성·증원, 레거시 이관), v0.16.0 `LEGACY_PENDING`(마이그레이션 `0024_legacy_pending_deposit`)을 v1.3.0 에 이름 변경(`0029_deposit_pending`), 기한 `deposit_due_at` — 8.2절·[payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절) (결제 요약 캐시; 50% 사후 부분 환불 시 `PARTIALLY_REFUNDED`, 100% 전액 환불 시 `REFUNDED`, 위약금 승인이 카드사·PayPal에 거절되어 한 건도 승인되지 못하면 `CAPTURE_DECLINED`, 관리자 지점 이동으로 활성 가승인을 새 예약으로 옮긴 원래 예약은 `TRANSFERRED` — 승인·정산·예약금 통계 제외) |
| `deposit_amount` | `NUMERIC(10,2)` | `NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0)` | 산출된 총 예약금 금액 요약 캐시 (USD 기준, 단일 활성 가승인 금액과 같음, API에서 `totalAuthorizedAmountUsd` 등으로 노출; 통화 코드는 `reservation_payments.currency`에서 관리; 증원 재가승인(교체) 성공 시 새 전체 예약금액으로 갱신, 인원 축소 시 감액 없이 원액 유지) |
| `deposit_due_at` | `TIMESTAMPTZ` | `NULL` | 결제 대기(`DEPOSIT_PENDING`) 예약금의 결제 기한(v1.3.0). 이 시각까지 미결제면 자동 취소(이관 예약은 결제 링크 메일을 보낸 행만). 직원 생성·증원은 요청 시각 + 1시간(`depositRequestDeadline`, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절), 이관 예약은 방문 2일 전 00:00 KST, 지점 이동은 그대로 이어받음. 그 밖의 상태에서는 쓰지 않음 |
| `manage_token_version` | `INTEGER` | `NOT NULL DEFAULT 1` | 비회원 관리 링크 토큰 버전. 토큰은 저장하지 않고 `HMAC(MANAGE_TOKEN_SECRET, id:version)`으로 매번 재계산하며, 관리자 이메일 교정·고객 이메일 수정·1년 PII 마스킹 시 `+1` 하여 기존 링크를 무효화(링크 재발송·예약 조회는 버전 유지) ([security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 3절) |
| `created_by_admin_id` | `UUID` | `NULL FK -> admin_users(id) ON DELETE SET NULL` | 관리자 콘솔에서 직접 생성한 예약(전화·대형 단체 등)의 생성자. 고객 온라인 예약·이관 데이터는 `NULL` |
| `pending_expires_at` | `TIMESTAMPTZ` | `NULL` | `PENDING_PAYMENT` 상태 슬롯 점유 만료 시각 (생성 후 10분) |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1` | 낙관적 락(Optimistic Locking) 버전 — 동시 수정/상태 변경 충돌 방지 |
| `policy_version` | `VARCHAR(32)` | `NULL` | 예약 생성 시 고객이 동의한 예약·예약금 정책 버전 (예: `"2026-12-v3"`; 관리자 생성 예약은 `NULL`) |
| `policy_agreed_at` | `TIMESTAMPTZ` | `NULL` | 고객 정책 동의 시각 |
| `cancel_reason` | `TEXT` | `NULL` | 예약 취소 사유 (고객 취소 또는 관리자 취소 시 기록). 관리자 지점 이동의 원래 예약은 예약어 `'BRANCH_TRANSFER'`(취소율 분자·분모 제외). 예약금 가승인 실패 후 기한 내 재결제가 없어 시스템이 취소한 예약은 `'DEPOSIT_AUTH_FAILED'`, 예약금을 내지 않은 레거시 예약(`DEPOSIT_PENDING`)이 기한까지 결제하지 않아 취소된 예약은 `'DEPOSIT_UNPAID'` |
| `transferred_from_reservation_id` | `UUID` | `NULL FK -> reservations(id)` | 지점 이동으로 생성된 새 예약에서 원래 예약을 가리킴 (그 외 `NULL`) |
| `transferred_to_reservation_id` | `UUID` | `NULL FK -> reservations(id)` | 지점 이동으로 취소된 원래 예약에서 새 예약을 가리킴 (그 외 `NULL`) |
| `cancelled_at` | `TIMESTAMPTZ` | `NULL` | 예약 취소 처리 시각 |
| `no_show_at` | `TIMESTAMPTZ` | `NULL` | 관리자 노쇼 수동 마킹 시각 |
| `anonymized_at` | `TIMESTAMPTZ` | `NULL` | 1년 경과 개인정보 마스킹 완료 시각 |
| `reminder_sent_date` | `DATE` | `NULL` | 방문 전날 리마인더(`VISIT_REMINDER`)를 보낸 방문 일자. `send-visit-reminders` 잡이 outbox 적재와 같은 트랜잭션에서 선점하며, `reserved_date` 와 다르면(방문일 변경) 다시 발송 대상. 방문 전날(KST)에 만든 예약(`created_at`)이나 방문 전날 방문일을 바꾼 예약(`activity_logs` `RESERVATION_UPDATE` 의 `reservedDate`)은 발송하지 않음 |
| `transfer_requested_at` | `TIMESTAMPTZ` | `NULL` | 지점 변경 문의 중 표시(api 1.7.0, 마이그레이션 `0035_transfer_requested_at`). 직원이 `requires_alt_branch = true` 템플릿을 보낸 시각 — 예약 상태는 `CONFIRMED` 유지(새 상태를 두지 않음: `PENDING_PAYMENT` 는 만료 잡이 자동 만료시킴). 취소(관리자·고객·예약금 미결제 자동 취소)·노쇼·지점 이동(원래 예약) 시 `NULL`, 지점 이동 새 예약은 `NULL` 로 생성, 고객이 지점 유지 시 직원이 `DELETE /admin/reservations/:id/transfer-request` 로 `NULL`. API 는 `CONFIRMED` 가 아니면 `null` 로 내려 남은 값이 보이지 않게 한다. 마이그레이션이 방문 예정(`reserved_date >= 오늘 KST`) `CONFIRMED`·미이동 예약에 그 템플릿 발송 기록(`email_logs.status IN ('SENT','DELIVERED')`)의 마지막 `sent_at` 을 채움(`IS NULL` 행만, 재실행 안전) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 예약 접수·생성 시각 (이관 과거 데이터의 `booking_request_date`도 `created_at`으로 통합 적재) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **알림·바운스 상태는 저장하지 않음:** API 응답의 `telegramStatus`·`telegramLastSentAt`·`emailBounceStatus`는 요약 컬럼 없이 조회 시점에 `telegram_logs`·`email_logs`에서 계산한다(4장 하단 파생 상태 계산 규칙).
- **상태 정합성 `CHECK` 제약:**
  ```sql
  ALTER TABLE reservations
    ADD CONSTRAINT chk_reservations_pending_expires
    CHECK ((status = 'PENDING_PAYMENT') = (pending_expires_at IS NOT NULL));
  ```
  - 모든 예약은 `status = 'PENDING_PAYMENT'`일 때만 `pending_expires_at IS NOT NULL`이며, `CONFIRMED`·`NO_SHOW`·`CANCELLED`·`EXPIRED` 전환 시 반드시 `pending_expires_at = NULL`로 초기화한다.
- **직원 노출 상태 (`STAFF_VISIBLE_STATUSES`):** 직원용 API는 `CONFIRMED`·`NO_SHOW`·`CANCELLED`(한 번이라도 확정된 예약)만 반환한다. `PENDING_PAYMENT`·`EXPIRED` 행은 만료 직후 삭제하지 않고 DB에 남아 슬롯 점유 집계(5.2절)·`reservation_payments`·`webhook_events`·`activity_logs`가 참조하지만, 직원 목록·캘린더·상세·알림에는 노출하지 않는다(상세 계열은 `404`, [reservation-api.md](../api/reservation-api.md) 6장).
- **미결제 만료 행 30일 후 삭제 (`purge-abandoned-holds`):** `status = 'EXPIRED'` 이고 `updated_at < NOW() - 30일`(`ABANDONED_HOLD_RETENTION_DAYS`)인 예약 중 결제 행에 `authorization_id`가 없고 상태가 모두 `CREATED`/`EXPIRED`이며 지점 이동 연결(`transferred_from_reservation_id` 또는 이를 참조하는 행)이 없는 예약만 한 트랜잭션에서 삭제한다. 자식 처리: `reservation_payments`(`ON DELETE RESTRICT`)·`outbox_jobs`(FK 없음)·`email_logs`(`SET NULL` 대신 PII 고아 방지로 삭제)는 명시 삭제, `telegram_logs`·`reservation_reads`는 FK `CASCADE`, `activity_logs`(텍스트 `target_id`)·`webhook_events`·`idempotency_keys`(24시간 만료 후 별도 정리)는 보관·무관. 가승인 이력이 있으면 5년 결제 증빙 보관 대상이라 삭제하지 않는다([reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 2.4절). 삭제가 있었던 실행은 `activity_logs`에 `RESERVATION_PURGE`(`actor_type = SYSTEM`, 삭제 건수·기준 시각만) 1건을 남긴다.
- **결제 대기 홀드 재사용·해제:** `POST /public/reservations`에 `resumePendingToken`(생성 응답의 `pendingToken`, `APP_SECRET` HMAC + 예약 ID, DB 저장 없음)이 오면 같은 `PENDING_PAYMENT` 행을 제자리 갱신(`version + 1`, `pending_expires_at` 유지)하고, `POST /public/reservations/:code/release`는 같은 토큰으로 TTL 만료와 동일한 `EXPIRED` 전이를 즉시 수행한다([reservation-api.md](../api/reservation-api.md) 4.3.1·4.3.2절).
- **지점 이동 연결 (`POST /admin/reservations/:id/transfer`):** 한 트랜잭션에서 원래 예약(`CANCELLED`, `cancel_reason = 'BRANCH_TRANSFER'`, `transferred_to_reservation_id` 설정)과 대상 지점 새 예약(`transferred_from_reservation_id` 설정)을 양방향 연결하고, 활성 `AUTHORIZED` `reservation_payments` 행의 `reservation_id`를 새 예약으로 갱신한다(원래 예약 `deposit_status = 'TRANSFERRED'`, [reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 5.3.2절).
  ```sql
  ALTER TABLE reservations
    ADD CONSTRAINT chk_reservations_transfer_to
    CHECK (transferred_to_reservation_id IS NULL OR (status = 'CANCELLED' AND cancel_reason = 'BRANCH_TRANSFER'));
  CREATE UNIQUE INDEX uq_reservations_transferred_from
    ON reservations (transferred_from_reservation_id)
    WHERE transferred_from_reservation_id IS NOT NULL;
  ```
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
| `read_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 마지막 열람 시각 (v0.18.0 부터 열 때마다·전체 읽음 때마다 `NOW()` 로 갱신). 헤더 예약 알림은 이 시각 이후의 `activity_logs` 이벤트를 읽지 않음으로 표시 |

- **기본키:** `PRIMARY KEY (user_id, reservation_id)` — 전역 단일 플래그 대신 관리자 개인별 미열람 카운트·배지 추적을 지원한다.
- **인덱스:** `idx_reservation_reads_reservation (reservation_id)` (api 1.4.0, `0030_provider_neutral_names`) — PK 가 `user_id` 로 시작하므로, 예약 삭제(보관 기간 만료) 시 `ON DELETE CASCADE` 가 이 표를 전체 스캔하지 않게 한다.

#### `notification_dismissals` — 관리자별 헤더 알림 숨김 (마이그레이션 `0023_notification_dismissals`)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `user_id` | `UUID` | `NOT NULL FK -> admin_users(id) ON DELETE CASCADE` | 숨긴 관리자 ID (`VIEWER` 이상 전원) |
| `item_key` | `TEXT` | `NOT NULL` | 숨긴 항목: 시스템 알림은 API 항목 `id`(`bounce:<예약 ID>`·`tg:<예약 ID>`·`deposit:<예약 ID>`·`user:<사용자 ID>`), 예약 알림은 `activity:<activity_logs.id>` |
| `dismissed_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 숨긴 시각 (DB 시각 — 항목 시각도 DB `created_at` 기준) |

- **기본키:** `PRIMARY KEY (user_id, item_key)` — 다시 숨기면 `dismissed_at` 만 갱신한다.
- **규칙:** 항목 발생 시각(`occurredAt`)이 `dismissed_at` 이후면 다시 보인다(같은 예약의 새 반송·새 발송 실패). 전체 비우기는 `admin_users.notification_items_cleared_at`·`activity_feed_cleared_at` 한 값으로 처리하고, 그 피드의 개별 숨김 행은 지운다(테이블이 커지지 않음). 숨김은 그 관리자 본인에게만 적용되고 원본 데이터(`email_logs`·`telegram_logs`·`activity_logs`·`admin_users`·예약)는 지우지 않는다.

#### `reservation_payments` — 단체 예약금 결제 이력 (활성 가승인은 예약당 최대 1건)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 결제 이력 ID |
| `reservation_id` | `UUID` | `NOT NULL FK -> reservations(id) ON DELETE RESTRICT` | 대상 예약 ID ( **5년 결제 증빙 보관 보호** 를 위해 물리 삭제 차단; 1개 예약당 활성 `AUTHORIZED` 건은 최대 1건, 교체·해제된 과거 건은 이력으로 보관. 예외: 가승인 이력 없는 `CREATED`/`EXPIRED` 행은 30일 정리 배치가 예약과 함께 명시 삭제) |
| `provider` | `TEXT` | `NOT NULL DEFAULT 'paypal' CHECK (provider IN ('paypal','stripe','legacy_squarespace'))` | 결제 수단/제공사 (`paypal`, `stripe`, `legacy_squarespace`; 해외 고객 전용, 국내 고객은 캐치테이블·네이버예약 별도 운영) |
| `payment_kind` | `TEXT` | `NOT NULL DEFAULT 'INITIAL'` | 결제 구분 (`INITIAL`: 최초 예약 시 가승인, `INCREMENTAL`: 증원 재가승인(교체) — 확정 예약에서 현재 구간 금액이 더 큰 인원 증가 시 새 전체 예약금액으로 받은 교체 가승인) |
| `order_id` | `TEXT` | `NULL UNIQUE` | PG 주문 ID (PayPal Order ID 등) |
| `authorization_id` | `TEXT` | `NULL UNIQUE` | 가승인 ID (PayPal Authorization ID) |
| `saved_customer_id` | `TEXT` | `NULL` | Stripe 고객 ID. 예약 때 카드만 저장한 결제 건(`CARD_SAVED`)에서 방문 3일 전 가승인에 사용 (마이그레이션 `0015_saved_card_deposit`) |
| `saved_payment_method_id` | `TEXT` | `NULL` | Stripe 저장 카드 ID (위와 같은 용도). 두 컬럼은 저장 카드를 더 쓸 일이 없어져 Stripe 에서 삭제하면 `NULL` 로 비운다(결제 정책 3.6) |
| `card_brand` | `TEXT` | `NULL` | 카드 브랜드(대문자, 예: `VISA`). 콘솔 표시용 마스킹 카드 (마이그레이션 `0018_masked_card`). PayPal 지갑 결제·이전 결제 건은 `NULL` |
| `card_last4` | `TEXT` | `NULL` | 카드 끝 4자리(위와 같은 용도). 카드 번호 전체는 저장하지 않는다 |
| `capture_id` | `TEXT` | `NULL UNIQUE` | 승인 ID (PayPal Capture ID) |
| `refund_id` | `TEXT` | `NULL UNIQUE` | 환불 ID (PayPal Refund ID, API `payments[].refundId`로 노출) |
| `authorized_amount` | `NUMERIC(10,2)` | `NOT NULL` | 해당 결제 건의 가승인(또는 레거시 결제) 금액 (`INCREMENTAL`은 차액이 아닌 `calcDeposit(newPax)` 전체 금액; 예약의 예약금 = 단일 활성 `AUTHORIZED` 건의 금액) |
| `captured_amount` | `NUMERIC(10,2)` | `NULL` | 실제 승인 완료 금액 ( **D-2 취소 시 활성 건 50% 부분 승인** 지원; D-1·당일·노쇼 전액 승인 시 `authorized_amount`와 동일) |
| `refunded_amount` | `NUMERIC(10,2)` | `NULL` | 사후 수동 환불 완료 금액 (USD 기준; 100% 전액 환불 시 `captured_amount`와 동일, 50% 부분 환불 시 `captured_amount × 50%`; `/analytics` 순승인액 계산 시 차감 기준) |
| `provider_fee` | `NUMERIC(10,2)` | `NULL` | 결제사(PG) 결제 수수료, 결제사 공통 (PayPal `Capture` 응답 `seller_receivable_breakdown.paypal_fee`, Stripe 잔액 거래 `fee`; USD 기준, 본사→지점 정산 시 지점 부담; `Void` 시 `NULL`). api 1.4.0 에서 `paypal_fee` 를 이 이름으로 바꿈(10절): `0030` 이 열을 추가·복사하고 `paypal_fee` 는 릴리스 2 까지 DB 에만 남는다(1.4.0 은 읽지도 쓰지도 않음) |
| `refunded_fee` | `NUMERIC(10,2)` | `NULL` | 환불 시 PayPal이 돌려준 결제 수수료 누적액 (`seller_payable_breakdown.paypal_fee`, USD; 최종 부담 수수료 = `provider_fee - refunded_fee`, 마이그레이션 `0010`) |
| `net_amount` | `NUMERIC(10,2)` | `NULL` | 결제사 순수령액(결제 수수료를 뺀 실제 매입금액)이자 지점 정산 기준액 (`captured_amount - provider_fee`, `seller_receivable_breakdown` 추출, USD 기준; `Void` 시 `NULL`) |
| `penalty_rate` | `SMALLINT` | `NULL` | 적용된 취소·노쇼 위약금 비율 (`0`·`50`·`100`. `0`: 정상 방문·D-3 이전 취소·관리자 면제 `Void`, `50`: D-2 취소 50% `Partial Capture`, `100`: D-1·당일 취소 또는 노쇼 100% `Full Capture`) |
| `capture_reason` | `TEXT` | `NULL` | 예약금 승인 사유 (`NO_SHOW`: 노쇼 확정, `LATE_CANCEL_50`: D-2 취소 50% 위약금, `LATE_CANCEL_100`: D-1·당일 취소 100% 위약금, `ADMIN_MANUAL`: 관리자 취소 예외로 `CAPTURE_50`/`CAPTURE_100`을 직접 선택한 승인 — 임의 금액 승인 없음) |
| `currency` | `CHAR(3)` | `NOT NULL DEFAULT 'USD'` | 통화 코드 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'CREATED'` | 결제 트랜잭션 상태 (`CREATED`, `AUTHORIZED`, `CAPTURED`, `VOIDED`, `EXPIRED`, `PARTIALLY_REFUNDED`, `REFUNDED`, `FAILED`, `CAPTURE_DECLINED`, `VOID_PENDING`, `CARD_SAVED`(Stripe 카드 저장, 가승인 대기). `PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불, `CAPTURE_DECLINED`: 승인 거절 — 종결 상태, 매장 손실로 처리, `VOID_PENDING`: 증원 재가승인으로 교체되어 PayPal 해제 대기 중 — outbox 성공 시 `VOIDED`, `DEAD` 시 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` 후 이 상태 유지) |
| `pending_changes_json` | `JSONB` | `NULL` | `INCREMENTAL` 증원 재가승인 대기 중 기존 확정 예약을 덮어쓰지 않고 임시 보관하는 변경 예정 스냅샷 (`pax`, `reservedDate`, `slotTime`, `notes`). 재가승인 확정 시 `reservations`에 원자적 반영 |
| `base_version` | `INTEGER` | `NULL` | `INCREMENTAL` 주문 생성 시점의 `reservations.version`. 확정 시 현재 `version`과 다르면(대기 중 다른 변경 발생) 반영하지 않고 `409 VERSION_CONFLICT` 반환(이미 승인된 가승인은 `Void`) |
| `pending_expires_at` | `TIMESTAMPTZ` | `NULL` | `INCREMENTAL` 증원 재가승인 주문(`status = 'CREATED'`)의 결제 대기 만료 시각 (`NOW() + 10분`). 만료·가승인 실패 시 해당 결제 건만 `EXPIRED` 전환하며 기존 확정 예약과 기존 가승인은 유지 |
| `authorized_at` | `TIMESTAMPTZ` | `NULL` | 가승인 완료 시각 |
| `expires_at` | `TIMESTAMPTZ` | `NULL` | 가승인 홀드 만료 시각 (PayPal 기준 `authorized_at + 29 days`; 예약의 예약금 만료일은 단일 활성 건의 `expires_at`이며 API `depositExpiresAt`으로 노출. 날짜 연기 시 `new reserved_date + 2일 > expires_at`이면 재가승인(교체) 필요. 재가승인 시 새 건 기준으로 29일이 다시 시작됨) |
| `captured_at` | `TIMESTAMPTZ` | `NULL` | 위약금 취소 또는 노쇼 승인 완료 시각 |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | 정상 방문(방문일 +2일 자동 `Void` / 현장 수동 `Void`)·D-3 이전 취소·관리자 면제·지연 승인 자동 해제·증원 재가승인으로 교체된 기존 건 해제 시각 |
| `refunded_at` | `TIMESTAMPTZ` | `NULL` | 승인 후 환불 완료 시각 (100% 전액 또는 50% 부분 사후 수동 환불; 레거시 이관 결제 건은 콘솔 `[레거시 환불 완료]`(`deposit/legacy-refunded`) 처리 시각, 그 전에는 `NULL`) |
| `raw_payload` | `JSONB` | `NULL` | PG API 응답 및 Webhook 원본 페이로드 (감사·디버깅용) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

> `reservation_payments`·`email_logs`·`telegram_logs`·`webhook_events`·`outbox_jobs` 의 상태·종류·금액 값은 DB `CHECK` 없이 애플리케이션 타입(`src/infra/db/schema/`)으로만 제한한다.

> **단일 활성 가승인(증원 재가승인(교체)) 및 `Capture` 정산 저장 규칙:**
> - 예약당 활성 `AUTHORIZED` 결제 건은 항상 최대 1건이다(`uq_reservation_payments_one_authorized` 부분 유니크 인덱스).
> - 확정 예약에서 현재 구간 금액이 더 큰 인원 증가가 있거나 날짜 연기로 활성 가승인 만료 범위(`new reserved_date + 2일 <= expires_at`)를 벗어나면 기존 `reservations`를 즉시 덮어쓰지 않고 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'`, `authorized_amount = MAX(calcDeposit(newPax), 현재 활성 가승인액)`(새 전체 예약금액, 차액 아님 — 인원 축소 시 감액 없음; 증원은 정의상 `calcDeposit(newPax)`), `pending_changes_json`, `pending_expires_at = NOW() + 10분`으로 새 주문을 생성한다. 예약당 결제 대기 주문은 1건(`uq_reservation_payments_one_pending_incremental` 부분 유니크 인덱스).
> - 재가승인이 성공하면 같은 DB 트랜잭션에서 새 건을 `AUTHORIZED`로, 기존 활성 건을 `VOID_PENDING`으로 전환하고(해제 완료 시 `VOIDED`) 변경사항과 `reservations.deposit_amount = authorized_amount`를 반영하며, 기존 가승인의 PayPal 해제를 `PAYMENT_VOID` outbox 작업으로 기록한다(고객 카드에 잠시 두 홀드가 보일 수 있고 기존 홀드 해제에 영업일 3~7일 소요 가능). 새 가승인이 실패·만료되면 기존 예약과 기존 가승인은 그대로 유지된다.
> - `Void` / `Partial Capture(50%)` / `Full Capture(100%)` / `Refund`는 단일 대상 결제 건에 대한 `outbox_jobs` 작업 1건을 상태 변경과 같은 트랜잭션에 기록한 뒤 실행하며, 실패 시 결제 건은 `AUTHORIZED`(환불 시 `CAPTURED`) 상태로 남겨 `process-outbox` 잡이 자동 재시도한다(3.5절 `outbox_jobs`).
> - 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며, PayPal `Capture` 응답(및 `PAYMENT.CAPTURE.COMPLETED` Webhook)의 `seller_receivable_breakdown`에서 추출한 `provider_fee`와 `net_amount`를 저장해 본사→지점 정산(수수료 지점 부담, 순수령액 기준)의 원장 근거로 사용한다.
> - 승인 완료(`CAPTURED`) 건의 사후 수동 환불(`100%` 전액 또는 `50%` 부분 환불) 시 실제 환불액을 `refunded_amount`에 기록하고 상태를 `REFUNDED` 또는 `PARTIALLY_REFUNDED`로 전환하며, `/analytics` 순승인액 집계에서 `COALESCE(refunded_amount, 0)`를 차감해 전액·부분 환불을 모두 정확히 반영한다.

---

#### `legacy_reservation_payments` (레거시 예약금 실제 결제 내역, api 1.15.0)

마이그레이션 `0039_legacy_reservation_payments`, `0040_legacy_payments_eximbay`(`branch_paid` 추가, `source` 에 `eximbay` 허용), `0041_legacy_payments_refund_pending`(`refund_pending` 추가). 레거시 예약금의 실제 결제·환불·수수료를 결제 1건당 1행으로 저장한다. 한 예약에 결제가 여러 건이거나 예약을 못 찾은 결제가 있고, 기존 `legacy_squarespace` 결제 건은 환불 기록 동작에 쓰이므로 `reservation_payments` 에 합치지 않는다. 근거와 적재 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.1절.

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 식별자 |
| `source` | `TEXT` | `NOT NULL CHECK (source IN ('stripe','paypal','eximbay'))` | 결제 경로 (`stripe` = Squarespace 등, `eximbay` = 카페24 자사몰, 파일로 적재) |
| `external_id` | `TEXT` | `NOT NULL UNIQUE` | 결제사 거래 ID (Stripe 결제 ID, PayPal 거래 ID, Eximbay 는 파일의 ID) — 재실행 중복 방지 |
| `reservation_id` | `UUID` | `NULL FK → reservations(id) ON DELETE RESTRICT` | 연결된 예약, 못 찾으면 `NULL`. 예약을 삭제하면 앱이 먼저 비우고 방문일·인원을 이 행에 옮긴다 |
| `branch_id` | `UUID` | `NULL FK → branches(id) ON DELETE RESTRICT` | 정산 지점. 연결된 예약의 지점 또는 사람이 정한 지점, 모르면 `NULL`(`지점 미지정`) |
| `charged_at` | `TIMESTAMPTZ` | `NOT NULL` | 실제 결제 시각 |
| `refunded_at` | `TIMESTAMPTZ` | `NULL` | 마지막 환불 시각 |
| `currency` | `CHAR(3)` | `NOT NULL` | 결제 통화 (`USD`·`KRW`·`JPY`), 환산하지 않음 |
| `gross` | `NUMERIC(12,2)` | `NOT NULL` | 결제액 |
| `refunded_amount` | `NUMERIC(12,2)` | `NOT NULL DEFAULT 0` | 환불액 합계 |
| `fee` | `NUMERIC(12,2)` | `NULL` | 결제 때 나간 수수료(Squarespace 수수료 포함), 모르면 `NULL`(`미확인`). `eximbay` 만 정산 화면에서 고칠 수 있음 |
| `fee_returned` | `NUMERIC(12,2)` | `NOT NULL DEFAULT 0` | 환불 때 돌아온 수수료 |
| `match_method` | `TEXT` | `NULL CHECK (match_method IN ('email','name','memo_name','manual'))` | 예약·지점을 정한 방법, 아직 아무도 정하지 않았으면 `NULL`. 사람이 연결을 푼 건은 예약·지점이 비어 있어도 `manual` 로 남겨 재적재가 다시 연결하지 않는다. 날짜 추정은 사람이 확인한 뒤 `manual` |
| `customer_name` / `customer_email` | `TEXT` | `NULL` | 고객 이름·이메일. 적재 때 결제자 정보로 채우고 `ADMIN` 이 고칠 수 있음. 마스킹 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.1.2절 |
| `visit_date` / `pax` | `DATE` / `SMALLINT` | `NULL` | 예약이 등록되지 않은 건의 방문일·인원 (직접 입력) |
| `manual_refund_amount` / `manual_refunded_at` | `NUMERIC(12,2)` / `TIMESTAMPTZ` | `NULL` | 결제사 환불이 아니라 송금 등으로 돌려준 금액·시각 (직접 입력). 재적재가 덮어쓰지 않도록 `refunded_amount` 와 분리 |
| `fee_bearer` | `TEXT` | `NOT NULL DEFAULT 'BRANCH' CHECK (fee_bearer IN ('BRANCH','HQ'))` | 수수료 부담 주체 — 지점(기본)·본점 |
| `branch_paid` | `BOOLEAN` | `NOT NULL DEFAULT false` | 본점이 수수료를 떼기 전 결제액을 지점에 이미 준 건. 남은 정산은 수수료뿐 |
| `refund_pending` | `BOOLEAN` | `NOT NULL DEFAULT false` | 나중에 고객에게 환불할 건. 정산에서 이미 환불한 것으로 계산하고, 전액 환불되면 영향이 없다. 적재 스크립트는 바꾸지 않음 |
| `excluded` | `BOOLEAN` | `NOT NULL DEFAULT false` | 예약금이 아니거나 테스트라 정산에서 뺀 건 |
| `note` | `TEXT` | `NULL` | 직원 확인 메모 |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성·수정 시각 |

---

#### `settlement_statements` (월 정산, api 1.15.0)

마이그레이션 `0042_settlement_statements`. 지점 1곳의 한 달(방문월) 정산을 확정할 때 1행을 만든다. 취소한 행도 지우지 않는다. 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.2절.

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 식별자 |
| `branch_id` | `UUID` | `NOT NULL FK → branches(id) ON DELETE RESTRICT` | 지점 |
| `month` | `CHAR(7)` | `NOT NULL CHECK (YYYY-MM)` | 방문월 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','PAID','CANCELLED'))` | 상태 |
| `rates` / `rate_date` | `JSONB` / `DATE` | `NOT NULL` | 통화별 환율(1단위당 원화)과 기준일 |
| `pay_to_branch_krw` / `due_from_branch_krw` | `BIGINT` | `NOT NULL` | 본점이 줄 금액 / 지점이 낼 금액, 건별 원화의 합 |
| `confirmed_by` / `confirmed_at` | `UUID` / `TIMESTAMPTZ` | `NULL FK → admin_users(id) ON DELETE SET NULL` / `NOT NULL` | 확정한 사람·시각 |
| `paid_on` / `paid_note` / `paid_by` | `DATE` / `TEXT` / `UUID` | `NULL`, `paid_by` 는 `confirmed_by` 와 같은 FK | 완료한 날·메모·사람. 완료를 취소하면 비운다(이력은 감사 로그) |
| `cancel_reason` / `cancelled_by` / `cancelled_at` | `TEXT` / `UUID` / `TIMESTAMPTZ` | `NULL`, `cancelled_by` 는 `confirmed_by` 와 같은 FK | 확정 취소 사유·사람·시각 |

- **부분 유니크 인덱스** `uq_settlement_statements_live (branch_id, month) WHERE status <> 'CANCELLED'`: 지점·달마다 취소되지 않은 정산은 1행뿐이다.

#### `settlement_statement_items` (월 정산 건별 내역, api 1.15.0)

확정할 때 결제 1건의 금액을 복사한 행. 이후 결제가 바뀌거나 지워져도 그대로다. 고객 이름·이메일·메모는 저장하지 않는다.

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 식별자 |
| `statement_id` | `UUID` | `NOT NULL FK → settlement_statements(id) ON DELETE CASCADE` | 정산 (인덱스) |
| `kind` | `TEXT` | `NOT NULL CHECK (kind IN ('CHARGE','ADJUSTMENT'))` | 이번 달 결제 / 이전 달 조정 |
| `legacy_payment_id` / `payment_id` | `UUID` | `NULL FK → legacy_reservation_payments(id)` / `reservation_payments(id)`, 둘 다 `ON DELETE SET NULL` | 원래 결제. 이후 조정을 계산할 때만 쓴다 |
| `origin_month` | `CHAR(7)` | `NOT NULL` | 결제가 속한 달 (조정이면 조정 대상 달) |
| `reservation_code` / `visit_date` | `TEXT` / `DATE` | `NULL` | 확정 당시 예약번호·방문일 |
| `charged_at` / `refunded_at` | `TIMESTAMPTZ` | `NOT NULL` / `NULL` | 결제·환불 시각 |
| `currency` | `CHAR(3)` | `NOT NULL` | 통화 |
| `captured` / `refunded` / `fee` | `NUMERIC(12,2)` | `NOT NULL` / `NOT NULL` / `NULL` | 결제액·환불액·최종 수수료(모르면 `NULL`, 본점 부담 건만) |
| `fee_bearer` / `branch_paid` | `TEXT` / `BOOLEAN` | `NOT NULL`, `CHECK (fee_bearer IN ('BRANCH','HQ'))` | 수수료 부담 주체·지점 선지급 |
| `pay_to_branch` / `due_from_branch` | `NUMERIC(12,2)` | `NOT NULL` | 줄 금액 / 낼 금액. 조정이면 차액 |
| `rate` | `NUMERIC(12,4)` | `NOT NULL` | 적용 환율 |
| `pay_to_branch_krw` / `due_from_branch_krw` | `BIGINT` | `NOT NULL` | 원 단위로 반올림한 금액 |

---

#### `booking_policy` (전 지점 공통 예약 정책, 2026.12.17)

예약 마감·예약 가능 기간은 지점별이 아니라 전 지점 공통 1행이다. 마이그레이션 `0028_booking_policy` 가 테이블을 만들고, 기존 지점 값 중 가장 엄격한 값(마감은 최댓값, 예약 가능 기간은 최솟값, 지점이 없으면 기본값)으로 1행을 넣는다. `branches` 의 네 열(`booking_cutoff_hours`·`modify_cutoff_minutes`·`cancel_cutoff_minutes`·`max_advance_days`)과 그 `CHECK` 는 이번에 지우지 않고 남겨 두며, 0.26.0 부터 앱은 읽지도 쓰지도 않는다(1.3.0 까지 Drizzle 스키마에 deprecated 주석과 함께 유지). 배포는 구 컨테이너가 도는 중에 마이그레이션을 돌리고 `/health` 실패 시 이전 이미지로 자동 롤백하는데, 같은 마이그레이션에서 열을 지우면 롤백된 구 이미지가 없는 열을 조회해 예약 흐름이 `500` 이 되기 때문이다(Expand-Contract, [infrastructure.md](infrastructure.md)). 0.26.0 은 지점 행 전체를 조회하므로 삭제도 두 릴리스로 나눈다. 0.26.0 이 운영에서 안정화된 뒤 다음 릴리스는 Drizzle 스키마에서만 네 열과 `CHECK` 를 지우고 DROP 마이그레이션은 만들지 않으며(`drizzle-kit generate` 가 만든 DROP 은 빼거나 생성하지 않음), 그 다음 릴리스에서 DROP 마이그레이션으로 실제 열을 지운다. 그래야 어느 단계에서 롤백해도 이전 이미지가 조회하는 열이 남아 있다. **진행:** api 1.4.0(릴리스 1)이 Drizzle 스키마에서 네 열과 `CHECK` 를 뺐고(DROP 없음), 릴리스 2 의 DROP 마이그레이션이 실제 열을 지운다(10절). `ADMIN` 만 `PATCH /admin/booking-policy` 로 수정한다.

**예약금 구간표 (2026.12.26):** 인원별 예약금 구간표 전체를 `deposit_tiers`(JSONB) 한 열에 둔다. 처음에는 마이그레이션 `0037_small_group_deposit` 이 5~8인 구간만 설정하는 두 열(`small_group_deposit_min_pax`·`small_group_deposit_usd`, 9인 이상은 코드 고정)을 추가했으나, 같은 날 모든 구간을 콘솔에서 편집하도록 바꾸면서 마이그레이션 `0038_deposit_tiers` 가 `deposit_tiers` 를 기본 구간표와 함께 추가하고(`ADD COLUMN … NOT NULL DEFAULT`, 기존 1행은 기본값으로 채워짐) 0037 의 두 열과 그 `CHECK` 를 지운다. 0037 은 이력에 남지만 0037·0038 이 모두 api v1.13.0 으로 함께 나가고 0037 의 열을 읽은 배포 버전이 없어 같은 릴리스에서 지워도 롤백에 안전하다. JSONB 에는 DB `CHECK` 를 두지 않고 API 가 검증한다(0~20행, 정수, `1 <= minPax <= maxPax <= 79`, `amountUsd` 1~10000, `minPax` 오름차순·겹침 없음, 빈 인원 허용 — [reservation-api.md](../api/reservation-api.md) 7장). 수정은 `ADMIN` 이상(슈퍼 관리자 포함, 표 전체 교체), 조회는 다른 네 값과 같이 인증 없는 `GET /public/booking-policy` 의 `depositTiers`(콘솔은 `VIEWER` 에게 화면만 숨김). 표가 바뀌어도 기존 예약의 `deposit_amount`·`deposit_status` 는 바꾸지 않는다(소급 없음, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1절·3.4.0절).

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `id` | `BOOLEAN` | `PRIMARY KEY DEFAULT true`, `CHECK (id)` | 1행 고정 |
| `booking_cutoff_hours` | `INTEGER` | `NOT NULL DEFAULT 6 CHECK (0..720)` | **신규 예약 마감 기준** (방문 시각 N시간 전, 기본 6시간 전) |
| `modify_cutoff_minutes` | `INTEGER` | `NOT NULL DEFAULT 30 CHECK (0..43200)` | **고객 변경 마감 기준** (기존 방문 시각 N분 전, 기본 30분 전) |
| `cancel_cutoff_minutes` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (0..43200)` | **고객 취소 마감 기준** (기존 방문 시각 N분 전, 기본 1분 전) |
| `max_advance_days` | `INTEGER` | `NOT NULL DEFAULT 21 CHECK (1..30)` | 예약 가능 기간 (전 인원 1~79인 통일, KST 오늘 기준 기본 21일=3주 — PayPal 29일 만료 대비 8일 여유). PayPal 이 결제사로 켜져 있는 동안은 앱이 21일 이하로 제한한다(`PAYPAL_MAX_ADVANCE_DAYS`) |
| `deposit_tiers` | `JSONB` | `NOT NULL DEFAULT '[{"minPax":5,"maxPax":8,"amountUsd":50},{"minPax":9,"maxPax":19,"amountUsd":100},{"minPax":20,"maxPax":29,"amountUsd":200},{"minPax":30,"maxPax":39,"amountUsd":300},{"minPax":40,"maxPax":49,"amountUsd":400},{"minPax":50,"maxPax":59,"amountUsd":500},{"minPax":60,"maxPax":69,"amountUsd":600},{"minPax":70,"maxPax":79,"amountUsd":700}]'` (DB `CHECK` 없음, API 검증) | 예약금 구간표 — `{ minPax, maxPax, amountUsd }` 행 배열(`minPax` 오름차순, 금액은 USD 정수 달러). 어느 구간에도 없는 인원은 예약금 없음(2026.12.26, `0038_deposit_tiers`) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 마지막 수정 시각 |

#### `site_settings` (예약 사이트 표시 옵션, 2026.12.14)

`key`(PK, 현재 `all_locations_map` 하나) · `enabled`(기본 `false`) · `updated_at`. 행이 없으면 꺼짐으로 본다. 마이그레이션 `0013`.

#### `payment_provider_settings` (결제사 사용 설정, 2026.12.14)
고객이 새 예약금을 낼 수 있는 결제사를 정한다. API 키는 넣지 않는다(서버 환경변수). 마이그레이션 `0012` 가 `paypal` = 켜짐, `stripe` = 꺼짐으로 두 행을 넣는다.

| 컬럼 | 타입 | 제약 | 설명 |
|---|---|---|---|
| `code` | `TEXT` | `PRIMARY KEY` | `paypal` \| `stripe` |
| `enabled` | `BOOLEAN` | `NOT NULL DEFAULT false` | 고객 결제 단계에 열지 여부 |
| `checked_at` | `TIMESTAMPTZ` | `NULL` | 마지막 연동 확인 통과 시각(켤 때 갱신) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | 수정 시각 |

`reservation_payments.provider` 는 `paypal` \| `stripe` \| `legacy_squarespace`, `webhook_events.provider` 는 `paypal` \| `stripe` \| `brevo` 값을 가진다(api 1.4.0 부터 둘 다 DB `CHECK`, 아래 `CHECK` 목록 참고). Stripe 결제 행은 `order_id` 와 `authorization_id` 에 같은 PaymentIntent ID(`pi_…`), `capture_id` 에 charge ID(`ch_…`), `refund_id` 에 refund ID(`re_…`)를 넣는다.

#### `push_subscriptions` — 콘솔 기기 웹 푸시 구독 (api 1.5.0, 마이그레이션 `0033_push_subscriptions`)

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `endpoint` | `TEXT` | `PRIMARY KEY` | 브라우저 푸시 서비스 주소(기기·브라우저마다 하나) |
| `session_id` | `UUID` | `NOT NULL FK -> admin_sessions(id) ON DELETE CASCADE` | 저장한 로그인 세션 — 세션이 취소·만료되면(로그아웃 포함) 보내지 않고, 세션 행이 지워지면 함께 지워진다 |
| `p256dh` | `TEXT` | `NOT NULL` | 기기 공개키(푸시 내용 암호화용) |
| `auth` | `TEXT` | `NOT NULL` | 기기 인증 비밀값 |
| `notified_until` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 이 기기로 이미 보낸 가장 새 알림 시각 — 이보다 새 알림만 푸시 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 처음 저장 시각 |

- **인덱스:** `idx_push_subscriptions_session (session_id)` — 세션 삭제 시 CASCADE 용.
- **규칙:** 같은 기기를 다시 저장하면(새 로그인, 다른 관리자) 그 세션으로 옮긴다. 푸시 서비스가 `404`·`410` 을 주면 행을 지운다 ([reservation-api.md](../api/reservation-api.md) 6.14절).

### 3.3 메일 템플릿

#### `mail_templates` — 직원 수동 메일 템플릿

자동 발송 메일 15종(`DEPOSIT_AMOUNT_CHANGED`·`PAX_INCREASE_REQUESTED`·`DEPOSIT_REQUESTED`·`DEPOSIT_HOLD_PLACED` 포함, `BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`, `BOOKING_TRANSFERRED`, `VISIT_REMINDER`, `MANAGE_LINK_RESEND`, `DEPOSIT_VOIDED`, `DEPOSIT_CAPTURED`, `DEPOSIT_REFUNDED`, `PAYMENT_EXPIRED_VOIDED`, `DEPOSIT_AUTH_FAILED`)도 이 테이블에 `system_code` 를 채운 행으로 저장한다(마이그레이션 `0011_mail_template_system_code`). 초기 문구는 `src/infra/db/seed-data/mail-templates.json` 이며, 배포 때마다 `runMigrations` 가 없는 자동 메일 행만 넣고 수정본은 덮어쓰지 않는다. 자동 메일 행은 `VIEWER` 이상 조회·`ADMIN` 수정만 가능하고 생성·삭제하지 않는다. `is_active = false` 면 그 자동 메일을 발송하지 않는다(notification 정책 4.1~4.2절). 메일에는 언어 개념이 없어 이 테이블과 `reservations`에 언어 컬럼을 두지 않는다(기존 `locale` 컬럼은 마이그레이션 `0008_drop_locale_columns`로 삭제, notification 정책 4.1절). `system_code IS NULL` 행은 직원 수동 발송용 템플릿으로 `ADMIN` 만 생성·수정·삭제하고(2026.12.24, API 1.10.0), `MANAGER`·`VIEWER` 는 조회만 한다.

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 템플릿 ID |
| `name` | `TEXT` | `NOT NULL` | 관리자 UI 표시명 |
| `subject` | `TEXT` | `NOT NULL` | 이메일 제목 (치환 변수 지원) |
| `body_html` | `TEXT` | `NOT NULL` | 이메일 HTML 본문 |
| `requires_alt_branch` | `BOOLEAN` | `NOT NULL DEFAULT false` | 대안 지점 선택 입력 필수 여부 (문자열 치환 변수 추론 대신 명시적 플래그로 제어). 이 템플릿 발송이 성공하면 `CONFIRMED` 예약에 `reservations.transfer_requested_at` 을 설정(지점 변경 문의 중, api 1.7.0) |
| `system_code` | `TEXT` | `NULL UNIQUE` | 자동 메일 코드 (`NULL` = 직원 수동 템플릿). 값이 있으면 수정만 가능 |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | 사용 여부 (자동 메일 행은 `false`면 발송하지 않음) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

#### `mail_signature` — 공용 메일 서명 (v1.4.0, 마이그레이션 `0031_mail_signature`)

템플릿 본문의 `[[signature]]` 가 발송·미리보기 때 이 HTML 로 바뀐다(notification 정책 4.3절). 1행 고정(`booking_policy` 와 같은 방식). `VIEWER` 이상 조회, `ADMIN` 만 수정(자동 메일에도 들어가므로).

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `BOOLEAN` | `PK DEFAULT true`, `CHECK (id)` | 1행 고정 |
| `body_html` | `TEXT` | `NOT NULL` | 서명 HTML (저장 시 템플릿과 같은 허용 목록 정리). 로고는 상대 경로 `/api/v1/assets/brand/wangbijib-signature-logo.jpg` 로 저장하고 발송 시 환경별 절대 주소로 바꾼다(dev·운영 DB 가 같은 값을 써도 됨) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

마이그레이션은 추가만 한다(릴리스 1 규칙): 테이블 생성, 서명 1행(없을 때만), 저장된 템플릿의 서명 표(Gmail 서명 로고 `mail-sig/` 를 감싼 `<table>`)를 `[[signature]]` 로 치환(이미 `[[signature]]` 가 있으면 건너뜀, 다시 실행해도 안전). 1.3.0 으로 롤백되면 1.3.0 은 `[[signature]]` 를 빈 값으로 렌더링하므로 그동안 보내는 수동 메일에 서명이 빠진다(받아들인 위험).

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
| `is_super_admin` | `BOOLEAN` | `NOT NULL DEFAULT false`, `CONSTRAINT chk_admin_users_super_admin CHECK (NOT is_super_admin OR role = 'ADMIN')` | 슈퍼 관리자 여부 (별도 역할이 아닌 `ADMIN` 위 플래그 — 레거시 CSV 마이그레이션·예약 상세 알림 로그 상세 필드(메일 로그 요약은 모든 관리자, v0.10.1)·슈퍼 관리자 부여 전용 권한. `BOOTSTRAP_ADMIN_EMAIL` 계정은 OAuth 로그인과 배포 마이그레이션 `node dist/scripts/migrate.js` 시 자동 `true`, 그 외는 슈퍼 관리자가 콘솔에서 부여. `ADMIN` 강등·`DISABLED` 시 `false`. 마이그레이션 `0009_admin_users_super_admin`) |
| `approved_by` | `UUID` | `NULL FK -> admin_users(id) ON DELETE SET NULL` | 승인·거절 처리한 `ADMIN` ID ("처리자", `SYSTEM` 자동 거절은 `NULL`) |
| `approved_at` | `TIMESTAMPTZ` | `NULL` | 승인 처리 시각 |
| `rejected_reason` | `TEXT` | `NULL` | 거절 사유 (5자 이상, 내부 전용 — `ADMIN` 사용자 탭에만 노출, 신청자 비노출; 30일 미승인 자동 거절은 `'가입 승인 기한 만료(30일)'`; `REJECTED` 해제 시 `NULL`) |
| `rejected_at` | `TIMESTAMPTZ` | `NULL` | 거절 시각 (`REJECTED` 해제 시 `NULL`; 90일 경과 시 `purge-rejected-users` 배치가 행 물리 삭제) |
| `activity_feed_cleared_at` | `TIMESTAMPTZ` | `NULL` | 본인이 "예약 알림" 전체 비우기를 한 시각 — 이 시각 이전 피드 항목은 본인에게 숨김(`POST /admin/notifications/activity/clear`) |
| `notification_items_cleared_at` | `TIMESTAMPTZ` | `NULL` | 본인이 "시스템 알림" 전체 비우기를 한 시각 — 발생 시각이 이 시각 이전인 항목은 본인 목록·배지에서 숨김(`POST /admin/notifications/items/clear`) |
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
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 세션 만료 시각 (슬라이딩 갱신 시 `LEAST(NOW() + 7 days, absolute_expires_at)`) |
| `absolute_expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 세션 절대 만료 시각 (`created_at + 30 days`, 슬라이딩 연장 상한) |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | 로그아웃·권한 회수 시 즉시 무효화 시각 |
| `test_role` | `TEXT` | `NULL`, `CHECK (test_role IS NULL OR test_role IN ('VIEWER','MANAGER','ADMIN','SUPER_ADMIN'))` | 테스트 모드 역할(api 1.6.0, 마이그레이션 `0034_test_mode`). 값이 있고 계정이 실제 `ADMIN` 일 때만 이 세션을 그 역할로 인가(api 1.11.0). `SUPER_ADMIN`(= `ADMIN` + 슈퍼 관리자)은 계정이 실제 슈퍼 관리자일 때만 적용 |
| `test_branch_ids` | `UUID[]` | `NULL` | 테스트 모드 `VIEWER`·`MANAGER` 의 할당 지점(FK 없음 — 저장 시 존재 확인, 지점 삭제 시 해당 ID 는 그냥 매칭되지 않음) |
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
| `action` | `TEXT` | `NOT NULL` | 작업 코드 (예: `RESERVATION_CREATE`, `RESERVATION_CANCEL`, `PAYMENT_CAPTURE`, `PAYMENT_AUTO_VOID`; 전체 목록은 [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 4.4절) |
| `target_type` | `TEXT` | `NOT NULL` | 대상 엔티티 유형 (예: `RESERVATION`, `PAYMENT`, `SLOT_OVERRIDE`, `HOLIDAY`, `BRANCH`, `ADMIN_USER`) |
| `target_id` | `TEXT` | `NULL` | 대상 엔티티 ID |
| `target_summary` | `TEXT` | `NULL` | 사람이 읽을 수 있는 대상 요약 (예: `WBJ-A3F9KX / John Doe (10)`) |
| `changes_json` | `JSONB` | `NOT NULL DEFAULT '{}'` | 변경된 필드만 저장하는 경량 Diff (`{"field": {"before": ..., "after": ...}}`) |
| `details` | `TEXT` | `NULL` | 추가 설명 또는 에러 메시지 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS','FAILURE'))` | 처리 결과 |

#### `email_logs` — 트랜잭션 이메일 발송·바운스 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 발송 로그 ID |
| `reservation_id` | `UUID` | `NULL FK -> reservations(id) ON DELETE SET NULL` | 연관 예약 ID |
| `template_id` | `UUID` | `NULL FK -> mail_templates(id) ON DELETE SET NULL` | 직원 수동 발송 시 사용한 `mail_templates` ID (자동 발송 메일은 `NULL`) |
| `system_template_code` | `TEXT` | `NULL` | 자동 발송 메일의 코드 템플릿 식별자 (`BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`, `DEPOSIT_VOIDED`, `DEPOSIT_CAPTURED`, `DEPOSIT_REFUNDED`, `MANAGE_LINK_RESEND`, `PAYMENT_EXPIRED_VOIDED`, `BOOKING_TRANSFERRED`, `VISIT_REMINDER`; 수동 템플릿 발송은 `NULL`) |
| `alt_branch_id` | `UUID` | `NULL`, FK → `branches.id` (`ON DELETE SET NULL`) | 대체 지점이 필요한 템플릿(`requires_alt_branch = true`, 예: `지점 변경 문의`)을 보낼 때 고른 지점(api 1.8.0, 마이그레이션 `0036_email_log_alt_branch`). 그 밖의 메일은 `NULL`. 이전 발송분은 1회 스크립트 `node dist/scripts/backfill-email-alt-branch.js [--apply]`(기본 dry run)가 Brevo 에 남은 발송 본문(`provider_message_id` → 본문)에서 예약 지점이 아닌 지점의 주소(없으면 영어 이름)를 하나만 찾은 경우에 채운다(못 찾거나 둘 이상이면 비워 둠) |
| `recipient_email` | `TEXT` | `NOT NULL` | 수신자 이메일 |
| `subject` | `TEXT` | `NOT NULL` | 발송 제목 |
| `provider` | `TEXT` | `NOT NULL DEFAULT 'brevo'` | 발송 제공사 (`brevo`; 추상화 확장 시 `ses`, `resend` 등 허용) |
| `provider_message_id` | `TEXT` | `NULL` | 제공사 메시지 ID (Webhook 바운스 매칭용) |
| `status` | `TEXT` | `NOT NULL CHECK` | 발송 상태 (`QUEUED`, `SENT`, `DELIVERED`, `BOUNCED`, `FAILED`) |
| `error_message` | `TEXT` | `NULL` | 실패/바운스 상세 사유 (제공사 응답 포함 전체, 8KB 초과 시 `…[truncated N chars]` 표시와 함께 절단) |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | 발송 완료 시각 |
| `bounced_at` | `TIMESTAMPTZ` | `NULL` | 바운스 수신 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 레코드 생성 시각 |

#### `telegram_logs` — 텔레그램 직원 알림 발송 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 발송 로그 ID |
| `reservation_id` | `UUID` | `NULL FK -> reservations(id) ON DELETE CASCADE` | 대상 예약 ID (시스템알림(`ALERT`)·DEV 채널(`DEV`) 경보는 예약과 연결돼도 항상 `NULL`) |
| `target_type` | `TEXT` | `NOT NULL` | 발송 대상 채널 구분 (`BRANCH`: 담당 지점 채널, `HQ`: 통합 예약알림, `ALERT`: 시스템알림 — `telegram_channels`의 `ALERT` 미설정(`chat_id IS NULL`)으로 `HQ`에 폴백 발송해도 `ALERT` 유지, `DEV`: DEV 채널(`TELEGRAM_CHAT_ID_TEST`, 기술 경보, v1.2.0 — 환경변수가 비어 시스템알림으로 폴백하면 `ALERT`). DB `CHECK` 없음, 마이그레이션 불필요) |
| `chat_id` | `TEXT` | `NOT NULL` | 발송 대상 Telegram Chat ID |
| `event_type` | `TEXT` | `NOT NULL` | 알림 이벤트 유형 (예약 알림은 메일 템플릿 코드와 같은 `BOOKING_*` 명명: `BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`, `BOOKING_TRANSFERRED`, `BOOKING_RESTORED`(취소 복구) 등; 시스템알림 `USER_SIGNUP_PENDING`, `USER_PENDING_REMINDER`, `USER_APPROVED`, `USER_REJECTED`, `EMAIL_BOUNCED`, `PAYMENT_EXPIRED_VOIDED`, `PAYMENT_AUTH_NOT_HELD`; DEV `OUTBOX_JOB_DEAD`, `BATCH_JOB_FAILED`, `PG_DB_MISMATCH`, `SERVER_STARTED`·`SERVER_STOPPED`, `PAYMENT_AUTH_EXPIRED`, `PAYMENT_TEST_EMAILS_IN_PROD`; 지점·통합 예약알림 예약금 `CAPTURE_DECLINED`, `DEPOSIT_REFUNDED`, `SAVED_CARD_HOLD_STOPPED`, `DEPOSIT_PENDING_STAFF_CONTACT`(v1.3.0 결제 대기 직원 연락 필요)). 호스트 스크립트 경보(DB 백업 실패 등)는 Bot API로 직접 발송하며 `telegram_logs`에 기록하지 않는다 |
| `status` | `TEXT` | `NOT NULL CHECK` | 발송 결과 상태 (`SENT`, `FAILED`, `SKIPPED`) |
| `error_message` | `TEXT` | `NULL` | 실패 시 오류 상세 메시지 (제공사 응답 포함 전체, 8KB 초과 시 `…[truncated N chars]` 표시와 함께 절단) |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | 발송 성공 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 레코드 생성 시각 |

#### `telegram_channels` — 본사 텔레그램 채널 Chat ID

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `code` | `TEXT` | `PK CHECK (code IN ('HQ','ALERT'))` | 채널 코드 (`HQ`: 통합 예약알림, `ALERT`: 시스템알림 `[어드민]`·`[예약]` — `[서버]`·`[배치]` 기술 알림은 DEV 채널 환경변수 `TELEGRAM_CHAT_ID_TEST`, 미설정 시 이 채널) |
| `chat_id` | `TEXT` | `NULL` | Telegram Chat ID (`NULL`이면 미설정 — `ALERT`는 `HQ`로 폴백, `HQ`는 발송 생략) |
| `updated_by` | `UUID` | `NULL FK -> admin_users(id) ON DELETE SET NULL` | 마지막 수정 관리자 (시드 적재 시 `NULL`) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 마지막 수정 시각 |

- **Source of Truth:** 본사 채널 ID는 환경변수가 아닌 이 테이블에만 저장한다(지점 채널은 `branches.telegram_chat_id`). 조회·수정은 `ADMIN` 전용(`GET /admin/telegram-channels`, `PATCH /admin/telegram-channels/:code`)이며 수정 시 `activity_logs`(`TELEGRAM_CHANNEL_UPDATE`, `target_type = 'TELEGRAM'`)에 기록한다.
- **런타임 규칙:** `ALERT`가 `NULL`이면 시스템알림 메시지를 태그를 유지한 채 `HQ`로 발송한다. `HQ`가 `NULL`이면 본사 발송을 생략하고 구조화 에러 로그를 남기며, 콘솔이 `ADMIN`에게 "텔레그램 채널 미설정" 배너를 표시한다.
- **비운영 가드레일:** `APP_ENV !== 'prod'`에서는 이 테이블 값과 무관하게 환경변수 `TELEGRAM_CHAT_ID_TEST`로 강제 리다이렉트한다.

---

### 3.5 API 멱등성 및 Webhook 처리

#### `idempotency_keys` — API 변경 요청 멱등성 관리

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `key` | `TEXT` | `NOT NULL` | 클라이언트가 전달한 `Idempotency-Key` 헤더 값 |
| `scope` | `TEXT` | `NOT NULL` | 적용 엔드포인트·주체 스코프 (예: `POST:/api/v1/public/reservations`, `POST:/api/v1/admin/reservations/:id/deposit/void`) |
| `request_hash` | `TEXT` | `NOT NULL` | 정규화된 요청 본문의 SHA-256 해시 (동일 키로 다른 페이로드 재전송 시 `409 IDEMPOTENCY_MISMATCH`) |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED'))` | 멱등 요청 처리 상태 (`IN_PROGRESS` 중 동일 키 재요청 시 `409 IDEMPOTENCY_IN_PROGRESS`) |
| `response_status` | `SMALLINT` | `NULL` | 저장된 HTTP 응답 상태 코드 |
| `response_body` | `JSONB` | `NULL` | 저장된 JSON 응답 본문 (완료된 요청 재호출 시 그대로 반환) |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 멱등성 키 만료 시각 (기본 생성 후 24시간, 일일 배치 정리 대상) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |

- **기본키:** `PRIMARY KEY (key, scope)`

#### `webhook_events` — 외부 Webhook 멱등 수신 및 처리 로그

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | Webhook 이벤트 내부 ID |
| `provider` | `TEXT` | `NOT NULL CHECK (provider IN ('paypal','stripe','brevo'))` | Webhook 발신 제공사 (`paypal`, `stripe`, `brevo`) |
| `external_event_id` | `TEXT` | `NOT NULL` | 제공사 고유 이벤트 ID (PayPal `event.id`, Brevo 이벤트 식별 키) |
| `event_type` | `TEXT` | `NOT NULL` | 이벤트 유형 (예: `PAYMENT.AUTHORIZATION.VOIDED`, `hard_bounce`) |
| `payload_json` | `JSONB` | `NOT NULL` | 서명 검증을 통과한 원본 Webhook 페이로드 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'RECEIVED' CHECK` | 처리 결과 상태 (`RECEIVED`, `PROCESSED`, `IGNORED`, `FAILED`) |
| `processed_at` | `TIMESTAMPTZ` | `NULL` | 처리 완료 시각 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수신 시각 |

- **유니크 제약:** `UNIQUE (provider, external_event_id)` — 동일 Webhook 재전송 시 `ON CONFLICT DO NOTHING`으로 중복 처리를 원천 차단한다.

#### `outbox_jobs` — 외부 호출 대기열 (결제사(PayPal·Stripe) · 이메일 · 텔레그램)

DB 상태 변경과 외부 호출 사이의 유실·불일치(split-brain)를 막기 위해, 외부 호출이 필요한 모든 작업은 **도메인 상태 변경과 같은 트랜잭션에서 이 테이블에 먼저 기록** 한다. 커밋 직후 요청 처리 흐름에서 즉시 1회 실행을 시도하고, 실패·프로세스 중단으로 남은 작업은 `process-outbox` 잡(매 1분)이 끝까지 처리한다.

| 컬럼명 | 타입 | 제약 / 기본값 | 설명 |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | 작업 ID |
| `job_type` | `TEXT` | `NOT NULL CHECK` | 작업 유형 (`PAYMENT_VOID`, `PAYMENT_CAPTURE`, `PAYMENT_REFUND` — 결제사 공통 예약금 작업, `EMAIL_SEND`, `TELEGRAM_SEND`). api 1.3.0 까지의 이름 `PAYPAL_VOID`·`PAYPAL_CAPTURE`·`PAYPAL_REFUND` 는 1.4.0(릴리스 1)이 그대로 저장했고, 1.4.1(릴리스 2, `0032`)이 남은 행을 새 이름으로 바꾸고 `CHECK` 를 새 이름만 허용하도록 좁혔다(10절) |
| `reservation_id` | `UUID` | `NULL` | 연관 예약 ID (조회·콘솔 표시용, FK 없음) |
| `payment_id` | `UUID` | `NULL` | 예약금 작업 대상 `reservation_payments.id` |
| `payload_json` | `JSONB` | `NOT NULL` | 실행 파라미터 (승인 금액·`final_capture`·`penalty_rate`·`capture_reason`, 메일 템플릿 코드·수신자, 텔레그램 대상·본문 등) |
| `request_key` | `TEXT` | `NOT NULL UNIQUE` | 외부 멱등 키 (예약금 작업은 PayPal·Stripe 공통 `void:{paymentId}`, `capture:{paymentId}`, `refund:{paymentId}` — PayPal `PayPal-Request-Id`, Stripe `Idempotency-Key` / 메일·텔레그램: 작업 ID). 직원이 `DEAD` 예약금 작업을 원래 버튼으로 다시 실행하면 같은 행을 되살리고 제공사 키는 `payload_json.providerRequestId`(`{request_key}:{새 id}`)를 쓴다 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'PENDING'` | `PENDING`, `RUNNING`, `DONE`, `DEAD`. `DEAD`: 영구 오류(4xx) 또는 최대 시도 초과 — DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`(`OUTBOX_JOB_DEAD`). 예약금 작업은 콘솔에서 원래 결제 버튼을 다시 누르면 `PENDING`(시도 0)으로 되살아남(payment-and-deposit-policy.md 6.4절) |
| `attempts` | `SMALLINT` | `NOT NULL DEFAULT 0` | 시도 횟수 (최대 8회) |
| `next_attempt_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 다음 시도 시각 (지수 백오프: 1분 → 2분 → 4분 … 최대 1시간) |
| `locked_until` | `TIMESTAMPTZ` | `NULL` | `RUNNING` 작업 점유 만료 시각 (프로세스 중단 시 자동 회수) |
| `last_error` | `TEXT` | `NULL` | 최근 실패 사유 |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 생성 시각 |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 수정 시각 |

- **작업 점유:** `SELECT ... WHERE status IN ('PENDING','RUNNING') AND next_attempt_at <= NOW() AND (locked_until IS NULL OR locked_until < NOW()) FOR UPDATE SKIP LOCKED`로 점유해 다중 실행 시에도 1회만 처리한다.
- **PayPal 재시도 전 상태 확인:** `RUNNING` 점유가 만료된(직전 시도 결과를 모르는) PayPal 작업은 재호출 전에 `GET /v2/payments/authorizations/{id}`(환불은 `captures/{id}`)로 실제 상태를 조회해, 이미 처리된 경우 DB만 수렴시키고 `DONE` 처리한다. 동일 `request_key`를 `PayPal-Request-Id`로 재사용하므로 중복 실행도 PG 레벨에서 차단된다.
- **완료 반영:** PayPal 작업 성공 시 같은 트랜잭션에서 `reservation_payments`(상태·금액·`provider_fee`·`net_amount`) 및 예약 집계 `deposit_status`를 갱신하고 `status = 'DONE'`으로 마감한다. 메일·텔레그램 작업 결과는 `email_logs`·`telegram_logs`에 시도별로 기록한다.

---

## 4. 핵심 인덱스 설계

```sql
-- 0. 부분 일치 검색 성능 향상을 위한 pg_trgm 확장
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 슬롯 잔여 정원 조회 및 오버부킹 방지 핵심 Partial Index
CREATE INDEX idx_reservations_slot_active
  ON reservations (branch_id, reserved_date, slot_time)
  WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED');

-- 2. PENDING_PAYMENT 10분 TTL 만료 정리 배치용 Partial Index
CREATE INDEX idx_reservations_pending_expires
  ON reservations (pending_expires_at)
  WHERE status = 'PENDING_PAYMENT';

-- 2-1. 방문예정일 +2일 노쇼 미처리 정상 방문 예약금 자동 Void 배치용 Partial Index
CREATE INDEX idx_reservations_auto_void_due
  ON reservations (reserved_date)
  WHERE status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED';

-- 3. 관리자 예약 목록 조회 (지점 + 방문일 / 접수일 / 통계 / PII 마스킹)
CREATE INDEX idx_reservations_branch_date
  ON reservations (branch_id, reserved_date DESC, slot_time);
CREATE INDEX idx_reservations_created_at
  ON reservations (created_at DESC);
-- 고객당 활성 예약 1건 제한(전화번호 기준) 조회용
CREATE INDEX idx_reservations_guest_phone_active
  ON reservations (guest_phone)
  WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED');
CREATE INDEX idx_reservations_guest_email
  ON reservations (LOWER(guest_email), reserved_date DESC);
CREATE INDEX idx_reservations_stats
  ON reservations (reserved_date, branch_id, status, guest_country_code);
CREATE INDEX idx_reservations_unmasked
  ON reservations (reserved_date)
  WHERE anonymized_at IS NULL;

-- 3-1. 관리자 콘솔 통합 키워드 부분 검색(ILIKE '%...%')용 단일 pg_trgm GIN 인덱스
CREATE INDEX idx_reservations_search_text_trgm
  ON reservations USING GIN (search_text gin_trgm_ops);

-- 4. 슬롯 오버라이드 날짜 범위 조회는 복합 PK (branch_id, override_date, slot_time) 선두 컬럼으로 커버됨

-- 5. 예약별 결제 건 조회 (활성 가승인 expires_at 기반 날짜 연기 재가승인 판정 포함)
CREATE INDEX idx_reservation_payments_res_id
  ON reservation_payments (reservation_id);
-- 5-2. 예약당 결제 대기(CREATED) 재가승인 주문은 최대 1건 (새 변경 요청 시 기존 대기 주문은 EXPIRED 처리 후 생성)
CREATE UNIQUE INDEX uq_reservation_payments_one_pending_incremental
  ON reservation_payments (reservation_id)
  WHERE payment_kind = 'INCREMENTAL' AND status = 'CREATED';
-- 5-2-1. 예약당 활성 가승인(AUTHORIZED)은 최대 1건 (재가승인 확정 트랜잭션에서 기존 건을 VOID_PENDING으로 전환한 뒤 새 건을 AUTHORIZED로 전환, PAYMENT_VOID outbox 성공 시 기존 건 VOIDED)
CREATE UNIQUE INDEX uq_reservation_payments_one_authorized
  ON reservation_payments (reservation_id)
  WHERE status = 'AUTHORIZED';

-- 5-3. 외부 호출 대기열 처리 대상 조회
CREATE INDEX idx_outbox_jobs_status_next
  ON outbox_jobs (status, next_attempt_at);
CREATE INDEX idx_outbox_jobs_reservation
  ON outbox_jobs (reservation_id, created_at DESC);

-- 6. 감사 로그 / 이메일·텔레그램 로그 / 세션 / 멱등성 / Webhook 조회
CREATE INDEX idx_activity_logs_target
  ON activity_logs (target_type, target_id);
CREATE INDEX idx_activity_logs_created_at
  ON activity_logs (created_at DESC);
-- 예약별·수신 주소별 최신 바운스 판정(emailBounceStatus 계산·필터)용
CREATE INDEX idx_email_logs_res_recipient_created
  ON email_logs (reservation_id, recipient_email, created_at);
CREATE INDEX idx_email_logs_provider_msg_id
  ON email_logs (provider_message_id);
CREATE INDEX idx_telegram_logs_res_created
  ON telegram_logs (reservation_id, created_at);
CREATE INDEX idx_admin_sessions_active_user
  ON admin_sessions (user_id)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_idempotency_keys_expires
  ON idempotency_keys (expires_at);
CREATE UNIQUE INDEX uq_webhook_events_provider_ext
  ON webhook_events (provider, external_event_id);
-- 7. 예약 삭제(보관 기간 만료) 시 reservation_reads CASCADE 용 (PK 는 user_id 선두, api 1.4.0)
CREATE INDEX idx_reservation_reads_reservation
  ON reservation_reads (reservation_id);
```

> **값 목록 `CHECK` (api 1.4.0, `0030_provider_neutral_names`):** 코드 상수로만 막던 텍스트 상태값을 DB 에서도 막는다 — `reservation_payments` 의 `provider`·`payment_kind`·`status`·`capture_reason`(NULL 허용), `outbox_jobs` 의 `job_type`(1.4.1 부터 `PAYMENT_*`·`EMAIL_SEND`·`TELEGRAM_SEND` 만)·`status`, `email_logs.status`, `telegram_logs` 의 `target_type`·`status`, `webhook_events` 의 `provider`·`status`. 이름은 `chk_<테이블>_<열>` 이고 값은 Drizzle 스키마의 상수 배열(`PAYMENT_STATUSES` 등)에서 만든다. api 1.4.0 의 마이그레이션은 `NOT VALID` 로만 추가한다 — 새로 쓰거나 고치는 행은 바로 검사하지만 기존 행은 검사하지 않아, 운영에 예상 밖 옛 값이 있어도 마이그레이션(=배포)이 실패하지 않는다. 기존 행 검사(`VALIDATE CONSTRAINT`)는 운영 값 사전 확인(2026.12.18, 목록 밖 값 없음) 후 1.4.1 의 `0032` 가 실행해 11개 모두 검증됐다(10절).

> **파생 알림·바운스 상태 계산 (요약 컬럼 없음):** `reservations`에 집계 컬럼을 두지 않고 조회 시점에 로그에서 계산한다. 관리자 목록의 `telegramStatus`·`emailBounceStatus` 필터는 `EXISTS`/`LATERAL` 서브쿼리로 구현하며 `idx_telegram_logs_res_created`·`idx_email_logs_res_recipient_created`를 사용한다.
> - **`telegramStatus`:** 해당 예약의 `BRANCH`·`HQ` 로그 중 가장 최근 이벤트 발송 묶음(`telegram_logs`의 최신 `event_type` 1회 발송분)을 기준으로 전체 `SENT` → `SENT`, 일부 `FAILED` → `PARTIAL_FAILED`, 전체 `FAILED` → `FAILED`. 로그가 없으면 해당 예약의 `TELEGRAM_SEND` outbox 작업으로 판정한다 — 작업이 없으면(지점·본사 채널 미설정 등 발송 대상 없음, 텔레그램을 보내지 않는 이벤트) `SKIPPED`, 작업이 있으면 가장 이른 작업 생성 후 1분 이내 `PENDING`, 1분이 지나도 로그가 없으면 `FAILED`(발송 지연·장애로 간주). 최신 로그가 모두 `SKIPPED`이면(비운영 `TELEGRAM_CHAT_ID_TEST` 미설정) `SKIPPED`이며 실패로 세지 않는다.
> - **`telegramLastSentAt`:** `MAX(telegram_logs.sent_at)` (발송 성공 이력 없으면 `NULL`).
> - **`emailBounceStatus`:** 현재 `guest_email`로 보낸 최신 `email_logs` 행이 `BOUNCED`이면 `BOUNCED`, 다른(이전) 주소로 보낸 `BOUNCED` 행이 있고 현재 주소에는 바운스가 없으면 `CORRECTED`, 그 외 `NONE`.

---

## 5. 슬롯 정원 계산 및 동시성 제어

### 5.1 유효 슬롯 정원(`effective_capacity`) 산출 우선순위

지점별 요일 영업시간(`branch_operating_hours`)과 슬롯 정원 규칙을 백엔드 단일 순수 정책(`policy.ts`)으로 통합하여 아래 **4단계 우선순위** 로 평가한다. 평가 대상 시각은 해당 지점 `slot_defaults`에 행이 있는 시각뿐이다(행 없음 = 시각 미존재).

1. **1순위 — 지점 예약 모드 확인 (`branches.booking_mode`):** `booking_mode !== 'ONLINE'`(`WALK_IN_ONLY` 또는 `HIDDEN`)이면 해당 지점 전체 온라인 예약 불가(`effective_capacity = 0`).
2. **2순위 — 지점 요일별 영업시간 (`branch_operating_hours`):** `reserved_date`의 KST 요일(`day_of_week`: `0`=일 ~ `6`=토) 행을 평가한다.
   - `is_closed = true` → 정기 휴무(`0`)
   - `slot_time < open_time OR slot_time > close_time` → 영업시간 외 미노출(`0`)
   - `break_start_time IS NOT NULL AND break_start_time <= slot_time AND slot_time < break_end_time` → 브레이크타임(`0`, `status = 'BREAK_TIME'`, 다국어 라벨은 프론트엔드 i18n 렌더링)
   - **공휴일:** `reserved_date`가 활성 공휴일(`public_holidays.is_active = true`)이면 실제 요일 대신 일요일(`day_of_week = 0`) 행으로 위 규칙을 평가한다(전 지점 공통). 그 밖의 특수일 운영 조정은 3순위 `slot_overrides`가 이 결과 위에 그대로 적용된다.
3. **3순위 — 날짜 지정 오버라이드 (`slot_overrides`):** `(branch_id, override_date, slot_time)` 일치 행이 존재하면 `slot_overrides.capacity` 반환 (`0` = `CLOSED`). 행이 없으면(`DELETE`로 해제 포함) 4순위(`slot_defaults`)로 복귀한다.
4. **4순위 — 지점 기본 슬롯 (`slot_defaults`):** `(branch_id, slot_time)` 행의 `slot_defaults.capacity` 반환 (`0` = `CLOSED`).

- **마감 시간 추가 확인:** 위 4단계 결과 `effective_capacity > 0`이더라도 아래 마감 기준을 검증한다.
  - **신규 예약 생성 (및 고객 변경 시 새 대상 슬롯):** 현재 시각(KST) 기준 `reserved_at - make_interval(hours => booking_cutoff_hours)`(기본 6시간 전)이 경과한 슬롯은 예약·이동 불가.
  - **기존 예약 고객 변경:** 현재 시각(KST) 기준 `reserved_at - make_interval(mins => modify_cutoff_minutes)`(기본 30분 전)이 경과한 예약은 고객 변경 불가.
  - **기존 예약 고객 취소:** 현재 시각(KST) 기준 `reserved_at - make_interval(mins => cancel_cutoff_minutes)`(기본 1분 전)이 경과한 예약은 고객 취소 불가.

### 5.2 동시성 제어 (오버부킹 방지) 및 `PENDING_PAYMENT` 10분 TTL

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

- **예약금 비대상 예약 (기본 1~4인):** 잠금 내에서 잔여 슬롯(`effective_capacity - active_count >= 1`) 확인 후 `status = 'CONFIRMED'`, `deposit_status = 'NA'`, `pending_expires_at = NULL`로 즉시 INSERT 및 커밋한다.
- **예약금 대상 인원 예약 (기본 5인 이상, 결제사 가승인):**
  1. 짧은 트랜잭션 + 잠금 내에서 잔여 슬롯 확인 후 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '10 minutes'`로 선점 INSERT 및 커밋한다(외부 PayPal HTTP 호출은 반드시 트랜잭션 밖에서 수행).
  2. 고객이 10분 내에 PayPal 가승인을 완료하고 백엔드 검증을 통과하면 `version` 낙관적 락 확인 후 `status = 'CONFIRMED'`, `deposit_status = 'AUTHORIZED'`, `pending_expires_at = NULL`로 갱신한다. 고객의 `authorize` 호출이 도착하지 않아도 TTL 이내에 `CHECKOUT.ORDER.APPROVED` Webhook을 받으면 서버가 같은 처리를 멱등하게 완료한다.
  3. **TTL 만료 처리 (신규 예약 + 증원 재가승인 주문 통합 배치):** 집계 쿼리 자체가 `pending_expires_at > NOW()`를 조건으로 하므로 10분이 지나면 즉시 슬롯이 풀리며, 별도 주기 배치(매 1분)가 ① 만료된 신규 `PENDING_PAYMENT` 건을 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`로 정리하고, ② 만료된 증원 재가승인(교체) 주문(`reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()`)도 `status = 'EXPIRED'`로 전환한다(이때 기존 확정 예약의 원래 인원·원래 가승인은 전혀 훼손되지 않고 그대로 유지).
  4. **TTL 만료 직후 지연 가승인 방어:** 신규 예약 또는 `INCREMENTAL` 재가승인 주문의 10분 만료 이후 `authorize` / `authorize-additional` 요청이 도착하면 PayPal authorize를 호출하지 않고(홀드 미생성) 결제 행을 `EXPIRED`로 정리해 `409 PAYMENT_TTL_EXPIRED`를 반환한다. 안전망으로, 만료 주문의 가승인 성사가 PayPal Webhook(`PAYMENT.AUTHORIZATION.CREATED`)으로 뒤늦게 확인되면 `PAYMENT_VOID` `outbox_jobs` 작업으로 자동 해제하고 `reservation_payments`(`VOIDED`) 및 `activity_logs`에 기록한다.
- **일시 변경·지점 이동 시 원자적 잠금 (2-락):** 예약의 날짜·시간을 변경(`PATCH`)하거나 지점 이동(`POST /admin/reservations/:id/transfer` — 원래 예약 취소 + 새 예약 생성)할 때는 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬된 순서로 `pg_advisory_xact_lock(hashtextextended(..., 0))` 획득(데드락 방지)한 뒤 신규 슬롯 정원을 검증하므로, 신규 슬롯 마감 시 롤백되어 기존 슬롯이 유실되지 않는다.
- **고객당 방문 예정 활성 예약 1건 제한 (고객 식별 잠금):** 고객 예약 생성(`POST /public/reservations`) 트랜잭션은 슬롯 키와 함께 `hashtextextended('cust-email:' || guest_email, 0)`(정규화 이메일)·`hashtextextended('cust-phone:' || guest_phone, 0)`(E.164) 키를 **슬롯 키와 함께 바이트 순서로 정렬** 해 `pg_advisory_xact_lock`으로 획득한 뒤, 같은 이메일 또는 같은 전화번호의 활성 예약(`status = 'CONFIRMED' AND reserved_at > NOW()` 또는 `status = 'PENDING_PAYMENT' AND pending_expires_at > NOW()`, 지점·날짜 무관, 이관 예약 포함)이 있으면 `409 ACTIVE_RESERVATION_EXISTS`로 롤백한다. 단, 충돌 예약이 `PENDING_PAYMENT`뿐이면 같은 트랜잭션에서 이를 `EXPIRED`(`status`·`deposit_status`, 슬롯 반환)로 전환하고 진행한다. `resumePendingToken`으로 재사용하는 본인 홀드는 고객 식별 잠금 획득 후 `SELECT ... FOR UPDATE`로 잠그고 이 검사와 정원 집계(`id <> 본인`)에서 제외한 채 제자리 갱신한다. 같은 고객의 동시 제출 2건이 모두 통과할 수 없다. 관리자 수동 생성·전화번호 수정·취소 복구·이메일 교정과 고객 이메일 변경도 같은 잠금·검사를 하며(관리자 경로는 결제 대기 건도 차단, 만료시키지 않음), 레거시 CSV 이관은 해당 행을 거부한다. 빈 이메일·전화번호는 같은 고객으로 보지 않는다. 관리자 지점 이동(`POST /admin/reservations/:id/transfer`)과 기존 예약의 일시 변경은 이 검사·잠금 대상이 아니다.

---

## 6. 9개 지점 초기 시드 규칙

9개 지점의 기본 정보(`branches`)와 지점당 7개 요일 영업시간(`branch_operating_hours`)을 초기 시드로 적재한다. `public_holidays`는 시드하지 않고 배포 후 `sync-public-holidays` 배치(또는 콘솔 "지금 동기화")로 적재한다.

- **`slot_defaults` 시드 (지점별 슬롯 목록):** 지점마다 `branch_operating_hours`의 요일별 가장 이른 `open_time`부터 가장 늦은 `close_time`까지 **10분 간격** 시각을 `capacity = 1`로 적재한다(예: `11:30`~`21:00` → 58행). 신규 지점(`POST /admin/branches`)도 같은 규칙으로 자동 생성하며, 이후 시각 추가·제거·정원 변경은 콘솔에서 `PUT /admin/slots/defaults`로 지점 목록 전체를 교체한다.
- **텔레그램 채널 시드 (`telegram_channels` + `branches.telegram_chat_id`):** `scripts/seed.ts`가 gitignore 대상 시드 파일 `seed/telegram-channels.local.json`(`{ "HQ": "...", "ALERT": "...", "branches": { "<slug>": "..." } }`, 형식 예시는 커밋된 `seed/telegram-channels.example.json`)을 읽어 `telegram_channels`(`HQ`·`ALERT`)와 지점별 `branches.telegram_chat_id`(slug 기준)를 upsert한다. **DB 값이 `NULL`일 때만 채우며 콘솔에서 수정한 값은 덮어쓰지 않는다.** 파일이 없거나 키가 빠지면 해당 값은 `NULL`로 남는다(지점 미설정 시 본사 예약 채널 단독 발송). 실제 파일은 서버(`prod`/`dev`)마다 운영자가 직접 작성하고, 로컬에서는 테스트용 값으로 작성한다([infrastructure.md](./infrastructure.md)). 이후 변경은 `ADMIN`이 콘솔 설정에서 수행한다.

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

> 요일 표기는 Sun-0 기준(`0`: 일요일, `1`: 월 ~ `6`: 토)을 사용한다. 공휴일에는 전 지점이 일요일 행을 쓰므로 종로점은 평일 공휴일에도 위 `0`(일) 행이 적용된다. 그 외 공휴일별 추가 조정이 필요하면 해당 날짜의 `slot_overrides`를 등록한다.

---

## 7. 단체 예약금 산정 공식

기존 `Config.DEPOSIT` 및 `ReservationBatch.js`의 산정 정책(9인 이상 구간)을 기본값으로 계승하고, 2026.12.26 에 구간표 전체를 `booking_policy.deposit_tiers` 로 옮겨 콘솔에서 편집하게 하면서 기본 구간표에 5~8명 `$50` 을 더했다. 아래 표는 **기본 구간표** 이며 실제 값은 `booking_policy.deposit_tiers` 다. 이관(`migrate-legacy`)만 이전 규칙(9인 이상)을 코드 상수로 쓴다.

- **대상:** 예약금 대상 인원 — 현재 구간표에서 금액이 0보다 큰 구간에 들어가는 인원(기본 구간표 `5 ~ 79`인, 80인 이상은 온라인 예약 불가). 2026.12.26 전에는 `pax >= 9`. 구간표가 비면 아무도 대상이 아니다.
- **산정식 (USD, `calcDepositUsd(pax, deposit_tiers)`, `modules/payments/policy.ts`):** `minPax <= pax <= maxPax` 인 행의 `amountUsd`, 그런 행이 없으면(첫 구간 미만·구간 사이 빈 인원·빈 표) `$0`(`deposit_status = 'NA'`). 구간 금액은 인원 순으로 늘어난다고 가정하지 않으므로, 인원 변경 시 예약금이 늘어나는지는 금액을 직접 비교한다([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절).

| 인원 구간 (`pax`) | 예약금 (`deposit_amount`, USD) | 비고 |
|---|---:|---|
| 1 ~ 4명 (구간 없음) | `$0.00` | 예약금 없음 (`deposit_status = 'NA'`) |
| 5 ~ 8명 | `$50.00` | 2026.12.26 추가 |
| 9 ~ 19명 | `$100.00` | 기본 예약금 |
| 20 ~ 29명 | `$200.00` | +1단위 |
| 30 ~ 39명 | `$300.00` | +2단위 |
| 40 ~ 49명 | `$400.00` | +3단위 |
| 50 ~ 59명 | `$500.00` | +4단위 |
| 60 ~ 69명 | `$600.00` | +5단위 |
| 70 ~ 79명 | `$700.00` | 최대 온라인 단체 인원 |
| 80명 이상 | 온라인 예약 불가 | 고객 경로는 `MIN(79, max_pax)` 초과 차단. 관리자 생성·수정·지점 이동(`allowOverbooking` + 사유)만 최대 100인 허용(DB `CHECK (pax BETWEEN 1 AND 100)`), 예약금 미적용 |

> PayPal Authorization 홀드는 각 결제 건의 `authorized_at`으로부터 최대 29일간 유효(`expires_at`)하며, 예약의 예약금 만료일은 단일 활성 건의 `expires_at`으로 관리한다(증원 재가승인 시 새 건 기준으로 29일 재시작). 전 인원(1~79인)의 예약 가능 기간 `max_advance_days` 는 전 지점 공통(`booking_policy`, 기본 21일, 상한 30일)이지만 PayPal 이 결제사로 켜져 있는 동안은 21일(3주) 이하로 제한하므로 최초 예약은 방문 종료 후 노쇼 정산(`Capture`)까지 최소 8일의 여유가 보장된다. 예약금 예약의 날짜 연기로 새 방문일 + 2일이 활성 `expires_at`을 넘으면 증원과 같은 재가승인(교체) 흐름으로 새 가승인을 받아 29일을 재시작한다(관리자 변경은 `409 REAUTHORIZATION_REQUIRED`).
>
> **인원 증감 및 4단계 취소·노쇼 위약금 저장 규칙 (`Asia/Seoul` KST 달력 일수 기준):**
> - **현재 구간 금액이 더 큰 인원 증가 (예약금 비대상→대상 포함, 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절):** 새 전체 예약금액(`calcDeposit(newPax)`, 차액 아님)으로 `payment_kind = 'INCREMENTAL'` 증원 재가승인(교체)을 받아 직접 증원할 수 있으며, 승인 확정 시 같은 트랜잭션에서 `reservations.deposit_amount`를 새 건 금액으로 갱신하고 기존 가승인은 `PAYMENT_VOID` outbox로 해제한다(결제 이탈·10분 TTL 만료·가승인 실패 시 기존 확정 예약·기존 가승인 원형 유지).
> - **인원 축소 (예약금 구간 내 축소 및 예약금 대상→더 낮은 금액 구간·비대상 축소 모두):** 추가 결제 없이 **예약금 감액 및 자동 `Void` 없이 원래 가승인 금액을 그대로 유지** 한다(미납 청구 `DEPOSIT_PENDING`·`AUTH_FAILED` 는 새 금액이 더 작으면 낮추고 구간 밖이면 없앤다). 따라서 인원 축소는 D-2 이후에도 변경 마감(30분 전)까지 허용되며, D-2 이후에는 위약금 우회 방지를 위해 고객 **날짜 변경(연기)** 만 차단한다.
> - **D-3 이전(`daysUntilVisit >= 3`) 취소 또는 정상 방문 (예약금 비대상으로 축소한 `AUTHORIZED` 건 포함):** 위약금 `0%` → 활성 `AUTHORIZED` 건 PayPal `Void` (`penalty_rate = 0`, `capture_reason = NULL`, `voided_at` 기록). 정상 방문 건은 방문일 기준 2일 이내(D+0 ~ D+1) 노쇼 미마킹 시 방문일 +2일 `00:00 KST` 이후 매시간 실행되는 배치(`auto-void-visited-deposits`)가 자동 `Void` 실행하며, 현장 요청 시 콘솔 수동 즉시 `Void`도 가능하다.
> - **D-2(`daysUntilVisit === 2`) 취소:** 위약금 `50%` → 활성 `AUTHORIZED` 건 PayPal `Partial Capture` (`authorized_amount × 50%` + `final_capture: true`, 잔여 50% 자동 해제, `penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`, `captured_amount`·`provider_fee`·`net_amount` 기록).
> - **D-1·방문 당일 취소(`daysUntilVisit <= 1`) 또는 노쇼(`NO_SHOW`):** 위약금 `100%` → 인원 축소 여부와 무관하게 활성 `AUTHORIZED` 건의 가승인액 전체 PayPal `Full Capture` (`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'` 또는 `'NO_SHOW'`, `captured_amount`·`provider_fee`·`net_amount` 기록). 모든 `Capture` 금액은 사용 중인 결제사(PayPal·Stripe)로 매입되며, 본사가 각 지점에 수수료 차감 순수령액(`net_amount`) 기준으로 정산한다.
> - **관리자 수동 취소 예외 및 사후 수동 환불 (`MANAGER` 이상):** 가승인(`AUTHORIZED`) 상태의 관리자 수동 취소 시 기본은 현재 KST D-Day 정책을 자동 제안하되 `MANAGER` 이상(`ADMIN` 및 할당 지점 `MANAGER`)은 0~2일 전 구간에서도 `reason` 입력 후 `VOID`(100% 해제)·`CAPTURE_50`(50% 해제)·`CAPTURE_100`(100% 승인) 선택이 가능하다(`PATCH /admin/reservations/:id/status`의 `depositAction`, 노쇼는 항상 `CAPTURE_100`). 승인 완료(`CAPTURED`) 건도 `MANAGER` 이상이 이중 확인 및 `reason` 입력 후 `refundRate: 100 | 50`을 명시 선택해 사후 환불할 수 있으며, `refunded_amount`와 상태(`REFUNDED` / `PARTIALLY_REFUNDED`)를 기록해 `/analytics` 순승인액 계산에서 차감한다. 상세는 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 참조.

---

## 8. Google Sheets → PostgreSQL 초기 1회 마이그레이션

기존 `wangbijib-rms-admin`(`MigrationService.SCHEMA`)의 **10개 운영 시트** 를 PostgreSQL로 1회 이관한다. 원본 설문 응답 시트(Elfsight `Responses`)는 이미 `reservation` 시트로 가공 적재되어 있으므로 이관 대상에서 제외하되, 가공 과정에서 누락된 행은 드라이런 대조 리포트로 확인한다(8.3절).

> **전환기 운영 및 이관 원칙:** 시스템 전환 시점 기준 기존에 접수된 진행 중 예약은 **기존 GAS 어드민에서 끝까지 관리·종료** 한다. PostgreSQL로 이관된 과거 예약 데이터는 별도의 레거시 플래그 없이 `reservations` 테이블에 표준 상태(`CONFIRMED`·`CANCELLED`)로 통합 적재되며, 방문 일자(`reserved_date`) 기준으로 자연스럽게 구분되어 관리자 콘솔 과거 이력·통계 조회 및 1년 PII 마스킹 대상에 포함된다.

### 8.1 시트 → 테이블 매핑 (FK 의존성 적재 순서)

| 순서 | 원본 시트 | 대상 테이블 | 주요 컬럼 매핑 및 변환 규칙 | 제외 컬럼 |
|---:|---|---|---|---|
| 1 | `branch` | `branches`, `branch_operating_hours` | `id`→`id`, `branch_name_en`·`branch_name_ko`→`name_i18n`, `address`, `google_map_link`, `enabled=true`→`booking_mode='ONLINE'`(명동본점은 `'WALK_IN_ONLY'`). `slug`·`display_order`·`is_new`·`max_pax`·`promo_text_i18n` 및 지점당 7행 `branch_operating_hours`는 6장 시드 규칙 병합 | `calendar_id` |
| 2~4 | `slot_master`, `slot_default`, `slot_override` | *(이관 제외)* | 레거시 슬롯은 30분 단위·슬롯당 다팀 정원 기준이라 신규 **10분 단위·기본 1팀** 체계와 의미가 다르므로 이관하지 않는다. 지점별 `slot_defaults`는 6장 시드(영업시간 기준 10분 간격, `capacity = 1`)로 생성하고, 컷오버 이후 날짜의 정원 조정·날짜 지정 오버라이드는 오픈 전 콘솔에서 새로 설정한다. (레거시 예약의 `slot_time`은 대부분 `:00`/`:30`이라 10분 단위 CHECK 제약을 충족하며, 예외 시각은 8.4절 보정 규칙으로 정시로 맞춘다) | 전체 |
| 5 | `user` | `admin_users` | `id`→`id`, `LOWER(user_email)`→`email`, `user_name`→`name`, `UPPER(role)`→`role`, `enabled=true`→`approval_status='APPROVED'` / `enabled=false`→`'DISABLED'` | - |
| 6 | `user_branch_permission` | `user_branch_permissions` | `enabled=true` 행만 `(user_id, branch_id)`로 이관 (삭제된 `user_id`/`branch_id` 고아 행은 로그 기록 후 스킵) | `id`, `enabled` |
| 7 | `mail_template` | `mail_templates` | 롤아웃에서는 시트를 가져오지 않는다. `지점 변경 문의` (`4e643f4a-fd39-4d02-84a6-c9b5b7f58ab5`, `requires_alt_branch = true`) 1개만 시드 스크립트(`node dist/scripts/seed.js`)가 시드 파일에서 같은 id로 넣고(`ON CONFLICT DO NOTHING`, 삭제 가능, 배포 마이그레이션은 넣지 않음), 나머지 8개는 이관하지 않는다(확정·변경·취소·환불은 자동 메일, 예약금 요청·확인·미납 리마인더는 예약 시 결제로 불필요, 당일 리마인더는 자동 메일 `VISIT_REMINDER` 로 대체). CLI 시트 가져오기(`id`→`id`, `template_name`, `body_html`, `enabled`, `[[alt_` 포함 시 `requires_alt_branch = true`)는 남아 있으나 쓰지 않는다 | - |
| 8 | `reservation` | `reservations` (+ `reservation_payments`) | `id`→`id`, `booking_request_date`→`created_at`, `reservation_date`→`reserved_date` + `slot_time`(1899 LMT 32분 드리프트 방어, `reserved_at`은 DB 트리거 자동 계산), `customer_name`→`guest_name`, `phone_number`→`guest_phone`(선행 `'` 제거 후 `libphonenumber-js`로 E.164 정규화, 파싱 불가 시 숫자만 남긴 원문 보존 — 1건 제한 전화번호 비교 대상) + `guest_country_code`(`libphonenumber-js` 파생, 식별 불가 시 `'UNKNOWN'`), `email`→`LOWER(guest_email)`, `notes`(선행 `'` 제거), `internal_notes`, `private_notes`(첫 줄에 이관 표시 `[이관] 레거시 예약`, 원문이 있으면 다음 줄 — 8.2절), `deposit_amount`(통화 기호/콤마 제거 후 수치 파싱). `reservation_code`는 신규 예약과 동일한 `WBJ-` + 6자 랜덤 형식(3.2절 `reservations.reservation_code`, CSPRNG·`UNIQUE` 충돌 시 재시도)으로 새로 발급하며 `id`에서 파생하지 않는다(재실행 시 기존 행의 코드 유지) | `response_id`, `is_read`, `email_thread_id`, `calendar_id`, `event_id`, `message_sent_at`(카카오톡 공유 시각 — 텔레그램 발송 이력과 무관하므로 미이관) |
| 9 | `duplicate_group` | *(이관 제외)* | 신규 시스템은 백오피스 중복 관리 기능을 두지 않고 고객당 방문 예정 활성 예약 1건 제한(`409 ACTIVE_RESERVATION_EXISTS`)으로 예약 단계에서만 중복을 막으므로 이관하지 않는다 | 전체 |
| 10 | `activity_log` | `activity_logs` | `id`→`id`, `timestamp`→`created_at`, `actor_type = 'ADMIN'`(이메일 부재 시 `'SYSTEM'`), `actor_email`, `actor_name`, `ip`, `action`, `target_type`, `target_id`, `target`→`target_summary`, `changes_json = '{}'`, `details`, `status`는 `'완료'`/`'SUCCESS'`→`'SUCCESS'`, `'실패'`/`'FAILURE'`→`'FAILURE'`로 매핑 (텍스트 컬럼 선행 `'` 제거). 이관된 `activity_logs`는 원본 `action`·`target_type` 이름을 변환 없이 그대로 유지하므로, 신규 서비스 오픈일 이전 행은 레거시 기록이며 표준 목록에 없는 이름을 사용할 수 있다 | - |

### 8.2 상태값 변환 매핑 (`reservation`)

#### 예약 상태 (`status`)

| 원본 `status` | 신규 `reservations.status` | 비고 |
|---|---|---|
| `confirm` | `CONFIRMED` | 확정 예약 승계 (`pending_expires_at = NULL`) |
| `pending` | `CONFIRMED` | 레거시 `pending`은 결제 대기가 아니라 "카카오톡으로 직원에게 아직 공유하지 않음" 상태이므로 인원·예약금과 무관하게 확정 예약으로 승계 (`pending_expires_at = NULL`) |
| `cancel` | `CANCELLED` | 취소 예약 승계 |

> 이관 예약에는 `EXPIRED`·`NO_SHOW` 상태가 생기지 않는다. 레거시 노쇼는 직원 메모(`notes`·`internal_notes`)에만 남아 있으므로 메모는 그대로 이관하되 노쇼 상태·위약금(승인) 데이터는 생성하지 않는다.

#### 예약금 상태 (`deposit_status`) 및 과거 결제 레코드 생성

레거시 `deposit_status` 의 `confirm` 은 Squarespace 로 예약금을 받고 **아직 환불하지 않은** 상태, `refund` 는 환불을 마친 상태다. 방문일이 이관 실행일(KST) 이후인 `confirm` 은 예약금이 아직 잡혀 있으므로 `CAPTURED` 로 이관하고, 방문 후 직원이 Squarespace 에서 직접 환불한 뒤 콘솔에서 `[레거시 환불 완료]`(`POST /admin/reservations/:id/deposit/legacy-refunded`, `ADMIN`, [reservation-api.md](../api/reservation-api.md) 6.9절)로 `REFUNDED` 를 기록한다. 이미 방문한 `confirm` 과 `refund` 는 방문 때 환불된 것으로 보고 `VOIDED`(해제 완료)로 이관한다. 원본 `deposit_paid_at`·`deposit_refund_at`은 실제로 기록된 적이 없으므로 원본의 승인·환불 시각은 이관하지 않는다.

| 원본 `deposit_status` | 방문일(`reserved_date`, KST) | 신규 `reservations.deposit_status` | `reservation_payments` 이관 |
|---|---|---|---|
| `n/a` (또는 공백) | - | `NA` | 생성 안 함 |
| `pending` | - | 9인 이상 확정 예약은 `DEPOSIT_PENDING`(아래 규칙), 그 밖은 `NA` | 생성 안 함 (실제 결제가 이루어진 적 없음) |
| `confirm` | 실행일 당일 또는 이후 | `CAPTURED` | `provider = 'legacy_squarespace'`, `payment_kind = 'INITIAL'`, `status = 'CAPTURED'`, `authorized_amount = captured_amount = deposit_amount`(파싱 값, 원화 의심 건은 8.3절 환산 USD), `captured_at` = 예약 접수 시각(`created_at`), `refunded_amount`·`provider_fee`·`net_amount` = `NULL`, `penalty_rate = 0` 레코드 1건 생성 (PG 식별자 `NULL`) |
| `confirm` | 실행일 이전 | `VOIDED` | 위와 같되 `status = 'VOIDED'`, `captured_amount`·`captured_at` = `NULL` |
| `refund` | - | `VOIDED` | 실행일 이전 `confirm` 과 동일 레코드 1건 생성 |

- **이미 이관된 예약의 예약금 정정 (재업로드):** 이 규칙 이전의 이관은 `confirm` 을 모두 `VOIDED` 로 적재했다. 같은 CSV 를 다시 올리면(`preview` 후 `apply`) 다음을 **모두** 만족하는 행만 고친다: ① 예약이 이미 있음(레거시 `id` = `reservations.id`), ② DB 의 방문일(`reserved_date`)이 실행일(KST) 당일 또는 이후, ③ CSV `deposit_status = confirm`, ④ 예약 `deposit_status = 'VOIDED'` 이고 `legacy_squarespace` 결제 건이 `VOIDED`. 결제 건은 `status = 'CAPTURED'`, `captured_amount = authorized_amount`, `captured_at` = 예약 접수 시각, 예약은 `deposit_status = 'CAPTURED'`(`updated_at` 갱신)만 바꾸고 이관 뒤 콘솔에서 고친 이름·인원·메모·상태·`version` 은 건드리지 않는다. 결과는 `depositCorrections`(예약 ID·예약번호·지점·방문일·금액)와 정보용 `pastVisitDepositConfirm`(방문일이 지난 `confirm` 건수, 변경 없음)으로 보고한다(API 8.6절).
- **이관 표시 (`private_notes`):** 이관된 모든 예약은 비공개 메모 첫 줄이 `[이관] 레거시 예약` 이다(문자열은 `migrate-legacy-lib.ts` `LEGACY_PRIVATE_NOTE_MARKER` 한 곳). 신규 적재는 원문 `private_notes` 가 비어 있으면 표시 줄만, 있으면 표시 줄 + 줄바꿈 + 원문을 쓴다. 같은 CSV 재업로드 시 이미 있는 예약(레거시 `id` = `reservations.id`) 중 현재 `private_notes` 에 표시 줄과 똑같은 줄이 없는 행만 표시 줄을 맨 앞에 붙이고(이관 뒤 콘솔에서 고친 메모 포함, 기존 내용 유지), `private_notes`·`updated_at` 외 컬럼과 `version` 은 건드리지 않는다. 이미 표시된 행은 그대로라 다시 올려도 추가되지 않는다. 결과는 `privateNoteMarkers`(예약 ID·예약번호)로 보고한다(API 8.6절).
- **예약금 미결제 레거시 예약 (`DEPOSIT_PENDING`, v0.16.0 — v1.3.0 에 `LEGACY_PENDING` 에서 이름 변경, 직원 생성 9인 이상 예약도 같은 상태를 씀):** 레거시 `deposit_status = pending` 은 고객이 Squarespace 예약금을 내지 않은 예약이다. 새 규칙으로 예약금이 필요한 인원(9인 이상, `calcDepositUsd(pax) > 0`)이고 예약 상태가 `CONFIRMED` 인 행은 `N/A`(예약금 불필요)로 두지 않고 `deposit_status = 'DEPOSIT_PENDING'`(v1.2.0 까지 `LEGACY_PENDING`·콘솔 `레거시 대기`, v1.3.0 부터 콘솔 `결제 대기`, 필터 `대기` 묶음), `deposit_amount = calcDepositUsd(pax)`, `deposit_due_at` = 방문 2일 전 00:00 KST 로 바꾼다. 신규 적재 행과 이미 이관된 행 모두 같은 규칙이며, 같은 CSV 재업로드(`preview` 후 `apply`)로 다음을 **모두** 만족하는 행만 고친다: ① CSV `deposit_status = pending`, ② 예약 `CONFIRMED` 이고 `deposit_status = 'NA'`, ③ `private_notes` 에 이관 표시 줄(같은 실행에서 표시 줄이 먼저 붙음), ④ 결제 건(`reservation_payments`)이 하나도 없음, ⑤ DB 의 현재 인원(콘솔 수정 포함)이 9인 이상. `deposit_status`·`deposit_amount`·`updated_at` 만 바꾸고 `version` 은 그대로이며, 바뀐 행은 더 이상 `NA` 가 아니라 다시 올려도 바뀌거나 메일이 다시 가지 않는다.
  - **결제 기한 전 + 이메일 있음:** 고객에게 `DEPOSIT_REQUESTED` 결제 링크 메일 1통(outbox `request_key = legacy-deposit-pending:<예약 ID>`, 텔레그램 없음). 고객은 관리 화면에서 `AUTH_FAILED` 와 같은 재결제 흐름(`DEPOSIT_RETRY`)으로 예약금을 낸 뒤 신규 예약과 같이 `AUTHORIZED`/`CARD_SAVED` 로 진행한다. 결제 기한(`deposit_due_at`, 방문 2일 전 00:00 KST) 전날 10:00 KST 부터 리마인더 1통, 기한까지 결제가 없으면 `hold-saved-cards` 가 자동 취소(`cancel_reason = 'DEPOSIT_UNPAID'`) — [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절. 결과 `legacyDepositPending`(예약 ID·예약번호·지점·방문일·예약금·`existing`).
  - **결제 기한이 지남(방문 3일 이내) · 방문일이 지남 · 이메일 없음:** `DEPOSIT_PENDING` 으로만 표시하고 메일을 보내지 않는다. 자동 취소는 결제 링크 메일을 보낸 예약만 대상이라 이 행들은 취소되지 않고, 기한이 지나면 관리 화면에 결제 버튼 대신 매장 문의 안내가 나온다 — 직원이 전화로 처리한다. 결과 `legacyDepositManual`(사유 `PAST_VISIT`·`DEADLINE_PASSED`·`NO_EMAIL`).
  - **이전 Squarespace 링크로 결제한 경우 (v0.20.0):** 고객이 새 사이트 대신 이전 결제 링크로 예약금을 냈으면 `ADMIN` 이 `POST /admin/reservations/:id/deposit/legacy-paid`(받은 금액 `amountUsd`)로 기록한다. 예약 `CONFIRMED`·`DEPOSIT_PENDING` 이고 `private_notes` 에 이관 표시가 있으며(v1.3.0) 미만료 `CREATED`·`AUTHORIZED`·`CARD_SAVED` 결제 건이 없을 때만, 한 트랜잭션에서 이관 적재와 같은 모양의 결제 건(`provider = 'legacy_squarespace'`, `payment_kind = 'INITIAL'`, `status = 'CAPTURED'`, `authorized_amount = captured_amount = amountUsd`, `captured_at = NOW()`, `penalty_rate = 0`, `currency = 'USD'`)을 넣고 예약 `deposit_status = 'CAPTURED'`·`deposit_amount = amountUsd`·`version + 1`. 아직 `PENDING` 인 결제 링크(`legacy-deposit-pending:<예약 ID>`)·리마인더(`legacy-deposit-reminder:<예약 ID>:<방문일>`) 메일 outbox 작업은 `DONE`(`last_error` 에 취소 사유)으로 닫아 발송하지 않는다. 이후 `DEPOSIT_PENDING` 이 아니므로 리마인더·자동 취소·시스템 알림 대상이 아니고, 위 `confirm` 이관 건과 같이 `legacy-refunded` 로 환불을 기록한다. 감사 로그 `PAYMENT_LEGACY_PAID`.
  - 8인 이하 `pending`, 취소(`cancel`) 예약의 `pending` 은 종전대로 `NA`. 메일 발송이 필요해 콘솔 업로드에서만 적용되고 CLI(`migrate-legacy.ts`)는 `NA` 로 적재한다(이후 콘솔 재업로드로 보정). 감사 로그 `LEGACY_RESERVATION_IMPORT` 에 `legacyDepositPending`·`legacyDepositManual` 건수와 ID.
- **PG·배치·알림 제외:** 이관 결제 건은 PG 식별자(`order_id`·`authorization_id`·`capture_id`·`refund_id`)가 없고 `AUTHORIZED`·`CARD_SAVED`·`AUTH_FAILED`·`CREATED` 가 되지 않으므로 자동 해제·저장 카드 가승인·결제 대기 만료 배치와 PayPal·Stripe 웹훅 대상이 아니다. PG 환불(`deposit/refund`)은 `409 LEGACY_REFUND_MANUAL` 로 거부하고, `legacy-refunded` 는 PG 호출·고객 메일·텔레그램 없이 기록만 한다(환불 안내 메일은 직원이 `send-template` 으로 직접 발송).

> 통계(`/analytics`) 예약금 승인·정산 집계(`captured_amount`·`net_amount` 기준)는 `provider = 'legacy_squarespace'` 건을 명시적으로 제외한다([reservation-api.md](../api/reservation-api.md) 8.5절). 이관 결제 건은 실제 결제일·수수료가 없는 기록이라 통계 집계에 넣지 않는다. 레거시의 실제 결제·수수료는 `legacy_reservation_payments`(3.2절)에 따로 두고 정산 조회(API 8.5.1절)에만 포함한다.

### 8.3 멱등성 및 정제·검증 원칙

- **재실행 안전성:** UUID 기반 테이블은 기존 UUID를 유지하며 `INSERT ... ON CONFLICT (id) DO NOTHING`(마스터·시드 병합 및 자연키·복합 PK 테이블은 해당 PK 기준 `ON CONFLICT ... DO UPDATE`)으로 작성해 중복 적재를 원천 차단한다.
- **데이터 정제 필수 항목:**
  1. **Google Sheets 1899 LMT 32분 드리프트 방어:** Sheets 내부 시리얼 Date의 `1899-12-30` 기준 서울 LMT(`+08:27:52`) 오프셋으로 인해 32분 오차가 발생하는 문제를 막기 위해 시간 컬럼은 반드시 표시 문자열(`HH:mm`) 기준으로 파싱한다.
  2. **선행 작은따옴표(`'`) 일괄 제거:** 기존 GAS `safeCell`이 수식 오인식을 막기 위해 `phone_number`, `notes`, `activity_log` 텍스트 앞에 붙였던 선행 `'`를 제거한다.
  3. **이상치 격리 리포트:** `pax <= 0` 또는 `pax > 100` 등 스키마 제약 위반 행은 사전 드라이런 리포트에 출력하고 별도 확인 후 정제한다. 단, `pax`에 **전화번호 형식 값** (정수 1~100이 아니고 `+`·숫자·공백·`()`·`.`·`-`만으로 숫자 7자리 이상, 예: 실제 614행 `9064206576`)이 든 행은 칸 혼동으로 보고 거부하지 않는다. 콘솔 업로드는 이 행을 `paxNeedsInput`(`row`·`id`·`value`)으로 보고하고 적재를 보류하며, 담당자가 `paxOverrides[id]`(정수 1~100)로 인원을 입력해야 적재한다(미입력 상태의 `apply`는 `400 LEGACY_PAX_INPUT_REQUIRED`). 적재 시 `pax = 입력값`, 원본 값은 `phone_number`가 비어 있으면 `guest_phone`으로 옮기고(전화번호 정규화 동일) 있으면 기존 번호를 유지하며, `internal_notes`에 `[이관] 원본 인원 칸의 전화번호 형식 값(…)을 전화번호로 옮김, 인원 N명은 이관 시 입력`(또는 `…이 있어 메모로 보존(기존 전화번호 유지), 인원 N명은 이관 시 입력`) 줄을 덧붙인다. 인원 입력은 콘솔 전용이며 CLI는 이 행을 종전대로 `pax out of range`로 거부한다.
  4. **예약금 원화 환산:** `deposit_amount >= 1000`(기준값은 `migrate-legacy-lib.ts` `KRW_SUSPECT_MIN` 한 곳)은 과거 원화로 받은 예약금으로 보고 USD로 환산해 적재한다. 환율은 **이관 실행일 기준 원/USD 1개** 를 담당자가 직접 입력한다(콘솔 `krwPerUsd`, CLI `--krw-per-usd <n>`, 외부 환율 API 미사용). `usd = round(krw / krwPerUsd, 2)`를 `reservations.deposit_amount`와 이관 `VOIDED` 결제 `authorized_amount`에 쓰고, `internal_notes`에 `[이관] 예약금 원화 ₩150,000 수령 (2026-12-06 기준 환율 ₩1,400/USD → $107.14)` 줄을 덧붙인다(날짜는 실행 시점 서버 KST, 기존 메모가 있으면 다음 줄). 환율 없이 드라이런·미리보기하면 원화 의심 건(`krwSuspects`)을 원문 금액으로 보여주고 `krwRateRequired: true`로 표시만 하며, 환율 없는 `apply`는 원화 의심 건이 있으면 전체 거부한다(콘솔 `400 LEGACY_KRW_RATE_REQUIRED`, CLI 오류 종료). 메모 줄은 신규 적재 행에만 쓰므로 재실행해도 중복되지 않는다.
- **드라이런 대조 리포트 (`Responses` ↔ `reservation`):** 드라이런 단계에서 Elfsight 원본 `Responses` 시트와 `reservation` 시트를 대조해 `reservation`으로 한 번도 가공·적재되지 않은 행(예: `Group Reservation` 응답 행, 지점명이 매칭되지 않은 행)을 리포트로 출력한다. 출력 전용이며 자동 이관하지 않고, 추가 여부는 운영자가 이후 판단한다. → 추가 이관 없음(2026.12.18 결정): `reservation` 시트만 콘솔 업로드로 이관(4,224건), 대조 리포트·그 외 시트 CLI 이관은 실행하지 않는다.
- **이관 검증:** 이관 직후 ① 테이블별 총 건수 대조, ② 상태별·지점별 집계 및 결제 합계 대조, ③ 트리거 기반 `reserved_at` 및 `search_text` 생성 정합성 확인을 완료한다. 기존 전환기 예약이 모두 소화되면 Google Sheets 및 GAS를 최종 아카이브한다.

### 8.4 이관 스크립트 (`src/scripts/migrate-legacy.ts`) 및 콘솔 업로드

- **입력:** 레거시 스프레드시트의 시트별 CSV(파일 → 다운로드 → CSV) `branch.csv`·`user.csv`·`user_branch_permission.csv`·`mail_template.csv`·`reservation.csv`·`activity_log.csv`·`Responses.csv`를 한 디렉터리(`LEGACY_CSV_DIR`, 기본 `seed/legacy/`, gitignore 대상)에 둔다. 헤더는 `MigrationService.SCHEMA` 컬럼명 그대로이며 없는 파일은 `"file": "missing"`으로 보고하고 건너뛴다. `Responses.csv`는 `ReservationBatch.js`와 같은 **위치 기반** 컬럼(A 지점명, B 시작 시각, L Response ID)으로 읽는다.
- **실행:** 로컬 `pnpm migrate:legacy --dry-run|--apply [--krw-per-usd <n>]`, `prod`는 `docker compose run --rm migration --dry-run|--apply [--krw-per-usd <n>]`(인프라 4.4절 `migration` 서비스, `seed/`를 읽기 전용 마운트). 두 모드는 같은 코드로 하나의 트랜잭션 안에서 모든 INSERT를 수행하며 `--dry-run`은 끝에서 롤백한다(DB 제약 위반까지 드라이런에서 드러남). 시작 시 6장 시드(`seedDatabase`, 누락 행만 추가)를 같은 트랜잭션에서 실행해 레거시 지점 ID를 보장한다.
- **리포트(JSON, 표준 출력):** 시트별 `rows`·`inserted`(이번 실행에 새로 적재)·`existing`(이미 있어 건너뜀)·`rejected`(시트 행 번호·ID·사유), 예약의 지점(slug)별·신규 상태별 건수, 레거시 `status`·`deposit_status` 분포, `deposit_amount` 분포(건수·최소·최대·합계·값별 건수)(환산 후 USD 기준)와 `>= 1000` 원화 의심 건(`krwSuspects`, 환율을 주면 변환값 `usd`)·`krwRateRequired`·`krwConverted`, 인원 입력 필요 건(`paxNeedsInput`, 콘솔 전용 — CLI는 항상 빈 배열), 전화번호 파싱 실패 건수, 시각 보정 건(`corrected`), 생성된 과거 결제 레코드 수, 예약금 정정 건(`depositCorrections`)·지난 방문 `confirm` 건수(`pastVisitDepositConfirm`)·이관 표시를 붙인 기존 예약(`privateNoteMarkers`)(8.2절), `Responses` 미적재 행(`GROUP_RESERVATION`·`BRANCH_NOT_MATCHED`·`NOT_PROCESSED`(Response ID 없음)·`MISSING_IN_RESERVATION`). 고객 이름·연락처는 리포트에 넣지 않는다.
- **콘솔 업로드(예약 시트 전용):** 슈퍼 관리자(`ADMIN` + `is_super_admin = true`)는 콘솔 **마이그레이션** 메뉴에서 `reservation` 시트 CSV를 올려 `POST /api/v1/admin/migration/reservations`(`mode: preview|apply`, 원화 환율 `krwPerUsd`, 인원 입력 `paxOverrides`, API 명세 8.6절)로 같은 예약 적재 함수(`importReservations`, `src/scripts/migrate-legacy-lib.ts`)를 실행한다. CLI와 달리 ① 시드를 실행하지 않아 `branches`에 없는 `branch_id` 행은 거부하고, ② 필수 헤더(`id`·`branch_id`·`reservation_date`·`customer_name`·`pax`·`status` + `booking_request_date`/`created_at` 중 1개) 누락 시 파일 전체를 `400 LEGACY_CSV_MISSING_COLUMNS`로 거부하며, ③ `preview`는 같은 INSERT 후 롤백, `apply`는 커밋 + `activity_logs`(`LEGACY_RESERVATION_IMPORT`, 건수와 예약금 정정·이관 표시 예약 ID만)를 남긴다. 이미 이관된 예약의 예약금 정정과 이관 표시(8.2절)도 같은 업로드에서 처리한다. 업로드 CSV는 요청 처리 중 메모리에서만 다루고 디스크·DB·로그에 남기지 않는다(보안 정책 4.5절). 나머지 시트(사용자·템플릿·활동 로그 등)는 CLI로만 이관한다.
- **시각 보정 규칙:** `reservation_date` 시각이 10분 단위가 아니면 거부하지 않고 **해당 시각의 정시** 로 맞춘다(분 → `:00`, 초 버림. 예: `18:08` → `18:00`, `18:15` → `18:00`, `19:58` → `19:00`). 이미 10분 단위인 시각(`18:10`, `18:30` 등)은 초만 버리고 그대로 둔다. 보정 건은 리포트 `corrected`(`row`·`id`·`from`·`to`, `HH:mm`)로 보고한다(CLI·콘솔 공통).
- **거부(이관 제외) 규칙:** UUID가 아닌 `id`, CSV 내 중복 `id`, 시드에 없는 `branch_id`(`branch` 시트의 해당 행도 거부로 표시), 날짜·시각 파싱 불가 또는 시각 없음, `pax` 정수 1~100 밖(전화번호 형식 값은 8.3절 — 콘솔은 인원 입력 대기), 알 수 없는 `status`·`deposit_status`·`role`, 음수·비숫자 `deposit_amount`, `booking_request_date`·`created_at` 모두 파싱 불가, 고객 이름 없음. `user_branch_permission`은 이관되지 않은 사용자·지점을 가리키면 거부한다.
- **정규화 세부:** 날짜·시각은 CSV 표시 문자열을 KST 벽시계로 해석한다(`2025-03-01 18:30:00`, 한국어 로캘 `2025. 3. 1 오후 6:30:00`, 미국 로캘 `3/1/2025 6:30:00 PM` 지원 — 실제 CSV 로캘은 수령 후 드라이런으로 확인). `created_at`은 `booking_request_date`(없으면 `created_at`), `updated_at`은 원본 `updated_at`(없으면 `created_at`). 전화번호는 원문 또는 `+숫자`가 `libphonenumber-js` 유효 번호일 때 E.164·국가 코드, 아니면 숫자만(빈 값 허용)·`UNKNOWN`. 이메일은 소문자, 빈 메모는 `NULL`. `mail_templates.subject`는 레거시에 없으므로 `''`. `admin_users`는 `id` 또는 `email`이 이미 있으면(예: OAuth로 먼저 가입) 기존 행을 유지한다. `activity_log.status` 빈 값은 `SUCCESS`.
- **재실행:** 모든 INSERT는 `ON CONFLICT DO NOTHING`이라 재실행 시 `inserted = 0`이며 기존 예약 코드가 유지된다. `reservation_code` 충돌로 건너뛴 행은 새 코드로 최대 5회 재시도한다. 과거 결제 레코드는 **이번 실행에 새로 적재된 예약에만** 만들어 중복되지 않는다.
- **검증:** `src/scripts/migrate-legacy.test.ts`(CSV·날짜·전화·금액 파서, 시각 보정), `src/scripts/migrate-legacy.int.test.ts`(Testcontainers, 합성 CSV `src/scripts/fixtures/legacy/` — 실제 고객 데이터 없음: 드라이런 무기록·리포트, 적재 값, 재실행 무변경), `src/modules/admin-ops/legacy-import.int.test.ts`(콘솔 업로드: 컬럼 누락 400, 슈퍼 관리자 외 403, preview 무기록, apply·재업로드, `created_at` 대체, DB 오류 시 CSV 비노출), `src/modules/admin-ops/legacy-deposit.int.test.ts`(예약금 매핑·재업로드 정정 4조건·`legacy-refunded`·배치 미대상).

---

## 9. 개인정보 보관·마스킹 정책

- **최소 수집 원칙:** 예약 운영에 필수적인 `guest_name`, `guest_email`, `guest_phone`만 수집한다. 카드번호·CVC 등 민감 결제정보는 PayPal JS SDK(Stripe 는 Stripe.js)가 직접 처리하며 당사 DB에 저장하지 않는다. 결제사가 알려 주는 카드 브랜드와 끝 4자리(`card_brand`·`card_last4`)만 보관한다.
- **토큰 보안:** 비회원 예약 관리 링크 토큰은 DB에 저장하지 않고 `HMAC-SHA256(MANAGE_TOKEN_SECRET, reservation_id:manage_token_version)`으로 필요할 때마다 재계산한다. DB에는 무효화용 정수 `manage_token_version`만 둔다.
- **1년 경과 PII 자동 마스킹 기준 (일일 배치):**
  - **대상 조건:** `reserved_date < (NOW() AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '1 year'` AND `anonymized_at IS NULL` *(DB 세션 타임존이 UTC이므로 `CURRENT_DATE`를 쓰면 KST 00:00~09:00 사이에 전날 날짜가 된다. KST 오늘 날짜는 항상 `(NOW() AT TIME ZONE 'Asia/Seoul')::date`로 계산한다.)*
  - **적용 범위:** 방문 마킹(`VISITED`)을 사용하지 않으므로 상태(`CONFIRMED`, `NO_SHOW`, `CANCELLED`, `EXPIRED`)와 무관하게 방문일로부터 1년이 지난 **모든 예약(이관 과거 데이터 포함)** 을 대상으로 한다.
  - **예약 테이블 처리:** `guest_name = 'MASKED'`, `guest_email = 'masked@deleted.local'`, `guest_phone = ''`, `notes = NULL`, `manage_token_version = manage_token_version + 1`, `anonymized_at = NOW()`로 일괄 갱신한다(`search_text` 생성 컬럼도 자동 갱신; 통계 유지용 `guest_country_code`, `pax`, `branch_id`, `reserved_date`, `status`는 보존).
  - **`activity_logs` / `email_logs` 비식별화:** 같은 배치에서 해당 예약의 `email_logs.recipient_email`을 `masked@deleted.local`로 바꾸고 `subject`에 들어 있는 고객 이름을 `MASKED`로 치환한다. `activity_logs`는 대상이 그 예약인 행(`target_type = 'RESERVATION'`)의 `target_summary` 속 고객 이름을 치환하고, **`changes_json` JSONB 내부의 PII 키(`guest_name`, `guest_email`, `guest_phone`, `notes` 및 camelCase 표기)** 를 재귀적으로 `[MASKED]` 처리한다고객이 직접 한 작업(`actor_type = 'GUEST'`, 대상이 그 예약 또는 그 예약의 결제 건)의 `actor_email`·`actor_name`은 `masked@deleted.local`·`MASKED`로, `ip`는 `NULL`로 바꾼다(직원·시스템 행의 수행자 정보는 유지).
- **결제 증빙 5년 분리 보관:**
  - `reservation_payments`는 `ON DELETE RESTRICT` 외래키로 물리 삭제를 차단하여 전자상거래·세무 증빙 요건(5년)을 준수한다.
  - 승인(`CAPTURED`)·부분 환불(`PARTIALLY_REFUNDED`)·전액 환불(`REFUNDED`) 이력의 거래 식별자(`order_id`, `authorization_id`, `capture_id`, `refund_id`), 금액 및 정산 필드(`authorized_amount`, `captured_amount`, `refunded_amount`, `provider_fee`, `net_amount`), 처리 시각은 5년간 보존하되, 1년 경과 시 `raw_payload` JSONB 내부의 불필요한 고객 개인정보(이메일·이름·주소 등)만 마스킹한다.

---

## 10. 결제사 공통 이름·미사용 열 정리 (api 1.4.0~, Expand-Contract)

오너 결정(2026.12.18): 한 결제사에만 의미가 있는 필드·값(PayPal 주문·캡처 ID, Stripe 전용 ID, PayPal 전용 Webhook 이벤트 등)은 그대로 두고, 여러 결제사가 함께 쓰거나 앞으로 붙을 결제사도 쓸 필드·값(수수료, 예약금 작업 유형, 공통 상태·금액 등)은 결제사 중립 이름으로 바꾸고 마이그레이션한다. 레거시 이관 전용 이름(`legacy_squarespace`, `legacy-paid`, 이관 결제 링크 키 등)도 그대로 둔다. 운영은 구 컨테이너가 도는 중에 마이그레이션을 실행하고 `/health` 실패 시 이전 이미지로 자동 롤백하므로, 릴리스마다 **직전 이미지가 그대로 돌 수 있어야** 한다.

| 대상 | 이전 | 이후 | 비고 |
|---|---|---|---|
| `reservation_payments` 수수료 열 | `paypal_fee` | `provider_fee` | Stripe 수수료도 저장 |
| 관리자 예약 상세 `payments[]` 응답 | `paypalFeeUsd` | `providerFeeUsd` | 1.4.0 은 둘 다(같은 값), 릴리스 2 에서 옛 필드 제거 |
| `outbox_jobs.job_type` 예약금 작업 | `PAYPAL_VOID`·`PAYPAL_CAPTURE`·`PAYPAL_REFUND` | `PAYMENT_VOID`·`PAYMENT_CAPTURE`·`PAYMENT_REFUND` | Stripe 작업도 같은 유형 |
| 관리자 예약 상세 `depositJobs[]` 응답 | `jobType`(`PAYPAL_*`) | `paymentJobType`(`PAYMENT_*`) | 1.4.0 은 둘 다, 릴리스 2 에서 `jobType` 제거 |
| 자동 메일 `mail_templates.system_code` | `LEGACY_DEPOSIT_PENDING` | `DEPOSIT_REQUESTED` | 직원 요청·이관 예약 공통 예약금 결제 요청 메일. 기존 `DEPOSIT_*` 이벤트 이름 규칙 |
| 직원 예약금 요청 메일 outbox 키 | `legacy-deposit-pending:<id>:<기한 ms>` | `deposit-request:<id>:<기한 ms>` | 이관 결제 링크 메일 `legacy-deposit-pending:<id>`·리마인더 `legacy-deposit-reminder:…` 는 이관 전용이라 유지 |
| DEV 채널 알림 이벤트 | `PAYPAL_AUTH_EXPIRED` | `PAYMENT_AUTH_EXPIRED` | Stripe 가승인 만료도 같은 알림 |
| 고객 결제 승인 경로 | `/public/reservations/:code/paypal/authorize`·`/public/manage/:token/paypal/authorize-additional` | `/public/reservations/:code/payment/authorize`·`/public/manage/:token/payment/authorize-additional` | 1.4.0 은 둘 다(옛 경로 deprecated 별칭), 릴리스 2 에서 옛 경로 제거 |
| 결제 승인 Rate Limit 키 | `pub:paypal:authorize:ip` | `pub:payment:authorize:ip` | 메모리 버킷, 마이그레이션 없음 |
| 코드 식별자 | `createPayPalOutboxHandler`·`paypalJobHandler`·포트 `paypalFeeUsd` | `createPaymentOutboxHandler`·`paymentJobHandler`·`providerFeeUsd` | 코드만 |

함께 정리한 것: `branches` 의 미사용 네 열(`booking_cutoff_hours`·`modify_cutoff_minutes`·`cancel_cutoff_minutes`·`max_advance_days`)과 `chk_branches_*` 네 `CHECK`(0.26.0 부터 미사용, 3.2절 `booking_policy`), `admin_users.activity_feed_seen_at`(v0.18.0 부터 미사용), 값 목록 `CHECK` 11개와 `idx_reservation_reads_reservation`(4절).

유지한 것(결제사 전용·이관 전용): `PAYPAL_*` 환경변수, `PAYPAL_MAX_ADVANCE_DAYS`(PayPal 가승인 29일 유지 제약)·`PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED`, `handlePayPalWebhook`·`/webhooks/paypal`·PayPal 이벤트 이름, PayPal 응답 필드 `seller_*_breakdown.paypal_fee`, `provider` 값 `paypal`·`stripe`·`legacy_squarespace`, `LEGACY_PRIVATE_NOTE_MARKER`·`legacy-paid`·`legacy-refunded`·`LEGACY_CHANGE_CONTACT_STORE`·`send-legacy-deposit-reminders`(이관 예약만 리마인더).

오너 결정(2026.12.18, "나눠서 해."): 점검 시간 없이 **두 번의 릴리스** 로 나눈다.

**릴리스 1 — api 1.4.0 + 콘솔 전환 + 예약 사이트 전환 (같은 날, 평소처럼 세 레포 dev → main 병렬 배포). 마이그레이션 `0030_provider_neutral_names`, 추가만:**
- `provider_fee` 열 추가 + `paypal_fee` 복사, `CHECK` 11개(`NOT VALID` 만 — 새로 쓰거나 고치는 행만 검사, 기존 행 검사는 릴리스 2), `idx_reservation_reads_reservation`. 모든 문장은 다시 실행해도 안전하다(`IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` 후 추가, 빈 값만 복사).
- Drizzle 스키마에서 `paypal_fee`·`branches` 네 열·`activity_feed_seen_at` 을 뺐다(DB 열은 남김 → 1.3.0 롤백 가능). 1.4.0 은 `provider_fee` 만 읽고 쓴다. 배포 겹침·1.3.0 롤백 중 1.3.0 이 `paypal_fee` 에만 쓴 수수료는 릴리스 2 가 다시 복사한다(그 사이 콘솔 수수료가 비어 보일 수 있음).
- 예약금 작업은 **아직 `PAYPAL_*` 로 저장** 하고(`paymentJobDbType`), 처리기는 두 이름 모두 실행한다. 1.3.0 처리기는 모르는 작업 유형을 실행 없이 `DONE` 처리하므로, 1.4.0 이 새 이름으로 쓰면 겹침·롤백 중 해제·승인·환불이 사라질 수 있기 때문이다. 1.4.0 처리기는 모르는 유형이면 `DONE` 대신 영구 오류(`DEAD` + DEV 알림)로 남긴다.
- 메일 템플릿 행은 DB 에 옛 코드 그대로 두고, 코드는 `DEPOSIT_REQUESTED` 로 부르며 조회·저장 시 옛 코드도 찾는다(`RENAMED_SYSTEM_CODES`). 시드는 옛 코드 행이 있으면 새 코드 행을 넣지 않는다(중복 방지). 직원 요청 메일은 새 키 `deposit-request:` 로 넣고, 예약금 비대상으로 줄 때 아직 안 나간 요청 메일 취소는 새·옛 접두사를 모두 찾는다. 이미 큐에 있는 메일은 렌더링된 본문을 갖고 있어 코드 변경과 무관하게 한 번만 나간다.
- 고객 결제 승인 경로: 결제사 중립 경로 `POST /public/reservations/:code/payment/authorize`·`POST /public/manage/:token/payment/authorize-additional` 을 추가하고, 옛 `/paypal/authorize`·`/paypal/authorize-additional` 은 같은 처리기·스키마·Rate Limit·멱등 범위(scope)를 쓰는 deprecated 별칭으로 남긴다(OpenAPI `deprecated: true`). 멱등 범위가 같아 같은 `Idempotency-Key` 로 두 경로를 오가도 한 번만 처리된다. 배포 순서와 무관하게 옛 예약 사이트·옛 콘솔도 동작한다.
- API 는 `providerFeeUsd`+`paypalFeeUsd`, `paymentJobType`+`jobType` 을 함께 내려 옛 콘솔도 그대로 동작한다. 응답의 `systemTemplateCode`·자동 메일 목록 `code` 는 새 코드로 정규화한다.
- 같은 릴리스의 콘솔은 `providerFeeUsd`·`paymentJobType`(`PAYMENT_*`)을 읽고, 예약 사이트는 결제 승인 호출을 `/payment/authorize`·`/payment/authorize-additional` 로 바꾼다(각자 API 타입 재생성).

**릴리스 2 — api 1.4.1, 마이그레이션 `0032_provider_neutral_contract` (릴리스 1 은 `0030`·`0031_mail_signature` 두 개). 진행 2026.12.18:** 운영·dev 사전 확인에서 11개 `CHECK` 열 모두 목록 밖 값이 없었다(운영 남은 옛 값: `PAYPAL_*` 작업 3건(모두 `DONE`), `LEGACY_DEPOSIT_PENDING` 메일 행 1·메일 로그 1, 옛 직원 요청 키 0, `paypal_fee` 만 있는 수수료 0, `PAYPAL_AUTH_EXPIRED` 0). 콘솔·예약 사이트의 `schema.d.ts` 는 다음 PR 에서 api:check 가 옛 경로·필드 차이를 잡으므로 재생성한다(런타임 영향 없음 — 둘 다 이미 새 경로·필드만 씀).
- 사전 확인(운영, 읽기 전용 집계 — 개인정보 없음): `CHECK` 가 걸린 열마다 `SELECT <열>, count(*) FROM <테이블> GROUP BY 1` 로 목록 밖 값이 없는지 본다(`reservation_payments` provider·payment_kind·status·capture_reason, `outbox_jobs` job_type·status, `email_logs.status`, `telegram_logs` target_type·status, `webhook_events` provider·status). 목록 밖 값이 있으면 그 행 정리를 0031 에 먼저 넣는다.
- 마이그레이션: `provider_fee` 재복사 후 `paypal_fee` DROP, `branches` 네 열·`CHECK`·`admin_users.activity_feed_seen_at` DROP, 남은 `PAYPAL_*` 작업·옛 직원 요청 키·`LEGACY_DEPOSIT_PENDING`(메일 행·`email_logs`)·`PAYPAL_AUTH_EXPIRED`(`telegram_logs`) UPDATE, `chk_outbox_jobs_job_type` 을 `PAYMENT_*` 만으로 좁힘, `CHECK` 11개 `VALIDATE`. 모든 문장은 다시 실행해도 안전하다.
- 코드: 예약금 작업을 `PAYMENT_*` 로 저장(`paymentJobDbType`·`LEGACY_PAYMENT_JOB_TYPES` 제거), 옛 메일 코드·옛 키 접두사 조회(`RENAMED_SYSTEM_CODES`) 제거, 응답의 `paypalFeeUsd`·`jobType` 제거, 옛 결제 승인 경로 `/paypal/authorize`·`/paypal/authorize-additional` 제거, 시드 JSON 은 이미 새 코드.
- **받아들인 위험:** 릴리스 2 뒤 `/health` 실패로 릴리스 1 이미지로 롤백되면, 1.4.0 이 `PAYPAL_*` 작업을 넣다가 좁혀진 `CHECK` 에 막혀 예약금 해제·승인·환불 요청이 실패한다(트랜잭션이 되돌려져 데이터는 남음). 이때는 수동으로 `chk_outbox_jobs_job_type` 에 `PAYPAL_*` 를 다시 허용해야 (`ALTER TABLE outbox_jobs DROP CONSTRAINT chk_outbox_jobs_job_type; ALTER TABLE outbox_jobs ADD CONSTRAINT chk_outbox_jobs_job_type CHECK (job_type IN ('PAYMENT_VOID','PAYMENT_CAPTURE','PAYMENT_REFUND','PAYPAL_VOID','PAYPAL_CAPTURE','PAYPAL_REFUND','EMAIL_SEND','TELEGRAM_SEND')) NOT VALID;`) 한다. 배포 중 잠깐 함께 도는 릴리스 1 컨테이너도 같은 이유로 그 사이 예약금 버튼 요청이 실패할 수 있다(직원이 다시 누르면 됨). 나머지(DROP 한 열, 바뀐 메일 코드·키)는 1.4.0 이 읽지 않거나 두 쪽을 모두 읽어 롤백해도 안전하다.
- SQL: `src/infra/db/migrations/0032_provider_neutral_contract.sql`(초안 그대로, 머리말만 1.4.1 로). 검증: 통합 테스트 `migrations.0032.int.test.ts`(릴리스 1 상태로 되돌린 DB 에서 2회 실행 → 옛 값 변환·열 삭제·`CHECK` 11개 검증·`PAYPAL_VOID` 삽입 거부), 로컬 DB 사본 2회 실행.
