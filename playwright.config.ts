import { defineConfig } from "@playwright/test";
require("./tests/environment.cjs");
export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  fullyParallel: false,
  timeout: 60000,
  use: {
    baseURL: "http://localhost:53119",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  reporter: [["list"], ["html", { open: "never" }]],
  webServer: [
    {
      command: "node server/src/app.js",
      url: "http://localhost:55119/health",
      reuseExistingServer: false,
      env: { ...process.env } as Record<string, string>,
    },
    {
      command:
        process.env.E2E_PRODUCTION === "true"
          ? "npm run build --workspace=client && npm run start --workspace=client -- --port 53119"
          : "npm run dev --workspace=client -- --port 53119",
      url: "http://localhost:53119",
      reuseExistingServer: false,
      timeout: 180000,
      env: {
        ...process.env,
        NODE_ENV:
          process.env.E2E_PRODUCTION === "true" ? "production" : "development",
      } as Record<string, string>,
    },
  ],
});
