// Minimal valid env for tests and offline OpenAPI export (no real secrets).
export const fixtureEnvSource: NodeJS.ProcessEnv = {
  APP_ENV: 'local',
  APP_SECRET: 'x'.repeat(32),
  MANAGE_TOKEN_SECRET: 'y'.repeat(32),
  API_BASE_URL: 'http://localhost:3000',
  BOOKING_ORIGIN: 'http://localhost:5174',
  CONSOLE_ORIGIN: 'http://localhost:5173',
  COOKIE_DOMAIN: 'localhost',
  SESSION_COOKIE_NAME: 'wbj_local_sid',
  DATABASE_URL: 'postgresql://unused',
  EMAIL_FROM: 'noreply@example.com',
  EMAIL_REPLY_TO: 'reply@example.com',
};
