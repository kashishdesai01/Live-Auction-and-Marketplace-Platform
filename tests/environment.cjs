const values = {
  NODE_ENV: "test",
  DATABASE_URL:
    "postgresql://auction:auction_test@localhost:55439/auction_test",
  REDIS_URL: "redis://localhost:56389",
  JWT_SECRET: "local-test-access-only",
  JWT_REFRESH_SECRET: "local-test-refresh-only",
  PORT: "55119",
  API_PUBLIC_URL: "http://localhost:55119",
  CORS_ORIGIN: "http://localhost:53119",
  PAYMENT_PROVIDER: "demo",
  STRIPE_WEBHOOK_SECRET: "whsec_local_test_only",
  DISABLE_JOBS: "true",
  UPLOAD_PROVIDER: "local",
  UPLOAD_DIR: require("path").resolve(__dirname, "../.test-uploads"),
  NEXT_PUBLIC_API_URL: "http://localhost:55119/api",
  NEXT_PUBLIC_WS_URL: "http://localhost:55119",
};
for (const [key, value] of Object.entries(values)) process.env[key] ??= value;
if (!new URL(process.env.DATABASE_URL).pathname.endsWith("_test"))
  throw new Error("Tests require a database name ending in _test");
module.exports = process.env;
