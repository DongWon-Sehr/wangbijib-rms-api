import type { I18nText } from '../../infra/db/schema/index.js';

export interface SeedHours {
  dayOfWeek: number;
  openTime: string;
  closeTime: string;
  breakStartTime?: string;
  breakEndTime?: string;
}

export interface SeedBranch {
  id: string;
  slug: string;
  displayOrder: number;
  nameI18n: I18nText;
  address: string;
  googleMapLink: string | null;
  maxPax: number;
  bookingMode: 'ONLINE' | 'WALK_IN_ONLY' | 'HIDDEN';
  isNew: boolean;
  promoTextI18n: { en: string } | null;
  holidayUsesSundayHours: boolean;
  hours: SeedHours[];
}

const allDays = (h: Omit<SeedHours, 'dayOfWeek'>): SeedHours[] =>
  [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, ...h }));

const standard = allDays({ openTime: '11:30:00', closeTime: '21:00:00' });
const cheesePromo = { en: '🧀 Free Grilling Cheese on BBQ meat orders' };

// data-model.md 6.1. id/ko name/address/map link come from the legacy `branch` sheet (ids are kept for the data migration).
const base = (
  displayOrder: number,
  slug: string,
  legacy: { id: string; en: string; ko: string; address: string; googleMapLink: string },
  maxPax: number,
  extra: Partial<SeedBranch> = {},
): SeedBranch => ({
  id: legacy.id,
  slug,
  displayOrder,
  nameI18n: { en: legacy.en, ko: legacy.ko },
  address: legacy.address,
  googleMapLink: legacy.googleMapLink,
  maxPax,
  bookingMode: 'ONLINE',
  isNew: false,
  promoTextI18n: null,
  holidayUsesSundayHours: false,
  hours: standard,
  ...extra,
});

export const seedBranches: SeedBranch[] = [
  base(1, 'myeongdong-central', { id: 'f70acea1-b633-485e-9c88-182686743861', en: 'Wangbijib Myeongdong Central Branch', ko: '왕비집 명동중앙점', address: '2nd Floor, 45 Myeongdong 8na-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/mHMJkjX94VVM2hBV6' }, 38, { promoTextI18n: cheesePromo }),
  base(2, 'hansik-central', { id: '72ea69fb-bacd-4c02-ac99-38ca087cdad1', en: 'Hansik Wangbijib Central Branch', ko: '한식왕비집 중앙점', address: 'B1 Floor, 45 Myeongdong 8na-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/UY2uPTyH5hYCEfvA9' }, 46, { isNew: true, promoTextI18n: cheesePromo }),
  base(3, 'myeongdong-yukho', { id: '300ef8a4-401d-483a-b451-58d9a4116e54', en: 'Wangbijib Myeongdong Yukho Branch', ko: '왕비집 육호점', address: '64 Namdaemun-ro, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/R8JQ4NnMccSAPaUBA' }, 50),
  base(4, 'hansik-euljiro', { id: '92ac4949-be59-4dab-a34c-2fdfb8c63f84', en: 'Hansik Wangbijib Euljiro Branch', ko: '한식왕비집 을지로점', address: '21 Myeongdong 7-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/WqvmgHYLK3oDV7588' }, 60),
  base(5, 'jongno', { id: 'f6a0f993-6641-4753-b5f9-25af364ce1ed', en: 'Wangbijib Jongno Branch', ko: '왕비집 종로점', address: '24 Samil-daero 15-gil, Jongno District, Seoul', googleMapLink: 'https://maps.app.goo.gl/k7Vx6rKGqGvbUEvo9' }, 64, {
    holidayUsesSundayHours: true,
    hours: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) =>
      dayOfWeek === 0 || dayOfWeek === 6
        ? { dayOfWeek, openTime: '17:00:00', closeTime: '21:00:00' }
        : { dayOfWeek, openTime: '11:30:00', closeTime: '21:00:00', breakStartTime: '14:00:00', breakEndTime: '17:00:00' },
    ),
  }),
  base(6, 'city-hall', { id: '9deef66f-9ad6-4695-8234-748ee5af0fce', en: 'Wangbijib City Hall Branch', ko: '왕비집 시청무교점', address: '45 Mugyo-dong, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/TymXzGQChFEGtRyGA' }, 75, {
    hours: allDays({ openTime: '11:30:00', closeTime: '21:00:00', breakStartTime: '14:00:00', breakEndTime: '17:00:00' }),
  }),
  base(7, 'myeongdong-2nd', { id: '1e8fd3b0-cd2c-482a-a349-d109aba9a55a', en: 'Wangbijib Myeongdong 2nd Branch', ko: '왕비집 명동2호점', address: '13 Myeongdong 9-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/ZcGAMDWPsUfL9D6i6' }, 40),
  base(8, 'hansik-myeongdong', { id: '50662285-f97b-44fa-97b2-c03fa1c856bc', en: 'Hansik Wangbijib Myeongdong Branch', ko: '한식왕비집 명동점', address: '15 Myeongdong 6-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/CggrR9iZtsH6mWCs6' }, 20),
  base(9, 'myeongdong-main', { id: 'b1492bb5-f015-4ad2-97f9-bea82ac074f2', en: 'Wangbijib Myeongdong Main Store Branch', ko: '왕비집 명동본점', address: '26 Myeongdong 8ga-gil, Jung District, Seoul', googleMapLink: 'https://maps.app.goo.gl/tKjSAbz5y92jPDwv7' }, 0, { bookingMode: 'WALK_IN_ONLY' }),
];
