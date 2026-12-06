import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/fe",
  fullyParallel: true,
  use: {
    baseURL: "http://localhost:3211",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev -- -p 3211",
    url: "http://localhost:3211",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
