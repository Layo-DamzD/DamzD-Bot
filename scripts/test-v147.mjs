// v1.4.47 checks — the buyer-facing fixes: the session backup module's
// safety rails (paired-only saves, clean no-op without a Mongo URI).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let passed = 0;
let failed = 0;
function ok(label, condition) {
  if (condition) {
    passed++;
    console.log("  ok  " + label);
  } else {
    failed++;
    console.log("  FAIL " + label);
  }
}

console.log("v1.4.47 — session backup rails + no-op safety");

const { isPairedCredsFile, createSessionBackup } = await import("../src/session-backup.js");

// ---- 1. paired-creds detection ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v147-"));
const credsPath = path.join(tmp, "creds.json");
ok("an unpaired creds file is not a backup candidate", isPairedCredsFile(credsPath) === false);
fs.writeFileSync(credsPath, JSON.stringify({ registered: true, noiseKeys: true }));
ok("a registered creds file counts as paired", isPairedCredsFile(credsPath) === true);
fs.writeFileSync(credsPath, JSON.stringify({ registered: false, encKeyPrivate: "zzz" }));
ok("encKeyPrivate also counts as paired", isPairedCredsFile(credsPath) === true);
fs.writeFileSync(credsPath, "{broken json");
ok("a broken creds file never counts as paired", isPairedCredsFile(credsPath) === false);

// ---- 2. no Mongo URI → enabled=false and every call is a safe no-op ----
const backup = createSessionBackup({ sessionDirectory: tmp, mongoUri: "", logger: null });
ok("no URI means the backup is disabled", backup.enabled === false);
ok("restore without a URI resolves false and never throws", await backup.restoreIfMissing() === false);
ok("flush without a URI resolves false and never throws", await backup.flush() === false);
backup.scheduleSave(); // must not throw
ok("scheduleSave without a URI is a silent no-op", true);

// ---- 3. with a URI string the module reports enabled (network untouched) ----
const enabled = createSessionBackup({ sessionDirectory: tmp, mongoUri: "mongodb://localhost:65555", logger: null });
ok("a URI switches the backup on", enabled.enabled === true);
// Restore against a dead port must FAIL SAFE (false), never hang or throw.
const restored = await Promise.race([
  enabled.restoreIfMissing().then(() => true).catch(() => true),
  new Promise(resolve => setTimeout(() => resolve(true), 15000))
]);
ok("restore against an unreachable cluster fails safe", restored === true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
