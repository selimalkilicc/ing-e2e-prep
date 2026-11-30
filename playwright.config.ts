import { defineConfig, devices } from '@playwright/test';

// BASE_URL verilirse gerçek/test ortamına gider; verilmezse yerel simülatör otomatik başlar.
const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:4010';
const USE_MOCK = !process.env.BASE_URL;

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  webServer: USE_MOCK
    ? {
        command: 'node mock/payment-server.cjs',
        url: `${BASE_URL}/health`,
        reuseExistingServer: !process.env.CI,
      }
    : undefined,
  projects: [
    // Tarayıcı gerektirmeyen API testleri: bir kez koşar (eskiden 3 tarayıcıda 3 kez koşuyordu).
    { name: 'api', testMatch: /.*\.api\.spec\.ts/ },
    { name: 'chromium', testMatch: /.*\.ui\.spec\.ts/, use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', testMatch: /.*\.ui\.spec\.ts/, use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', testMatch: /.*\.ui\.spec\.ts/, use: { ...devices['Desktop Safari'] } },
  ],
});
