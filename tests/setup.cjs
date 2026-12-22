require("./environment.cjs");
const { execFileSync } = require("child_process");
for (const script of ["server/src/db/migrate.js", "server/src/db/seeds/run.js"])
  execFileSync(process.execPath, [script], {
    stdio: "inherit",
    env: process.env,
  });
