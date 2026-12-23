// v1.4.51 checks — the 405 backoff (stop hammering WhatsApp while it refuses
// the handshake) and the pairing-log dedupe (a refusal loop used to flood all
// eight dashboard slots with the same line).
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

console.log("v1.4.51 — 405 backoff + pairing-log dedupe");

import fsSync from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const { DamzDBot } = await import("../src/runtime.js");
const { PAIRING_QR_DEFAULT } = await import("../src/flags.js");

// ---- 1. the backoff is wired: 405 refusal -> growing delay, capped ----
const runtime = fsSync.readFileSync(path.join(root, "src", "runtime.js"), "utf8");
ok("405 is detected as a refusal", runtime.includes("const refused = code === 405"));
ok("the refusal delay grows ×1.5 per consecutive refusal", runtime.includes("Math.pow(1.5, Math.min(this.connectRefusals - 1, 12))"));
ok("the delay is capped at 5 minutes", runtime.includes("Math.min(300000,"));
ok("a QR arrival resets the refusal counter", /if \(update\.qr\) \{\s*\n\s*this\.connectRefusals = 0;/.test(runtime));

// ---- 2. the boot default is the pairing-code flow (the owner has ONE phone) ----
ok("PAIRING_QR_DEFAULT is false — pairing code, not QR scan", PAIRING_QR_DEFAULT === false);
const bot = new DamzDBot({ commands: [], lookup: {}, memory: new Map(), store: { get: () => false } });
ok("a fresh boot starts in pairing-code mode", bot.qrMode === false);

// ---- 3. the pairing log no longer floods with identical lines ----
bot.logPairing("socket recycled (405) Connection Failure");
bot.logPairing("socket recycled (405) Connection Failure");
bot.logPairing("socket recycled (405) Connection Failure");
ok("three identical refusals within a minute collapse into one entry",
  bot.pairingLog.length === 1 && bot.pairingLog[0].event === "socket recycled (405) Connection Failure");
bot.logPairing("code 12345678 issued for +2349074790619");
ok("a different event still gets its own entry", bot.pairingLog.length === 2);
bot.pairingLog[0].at = Date.now() - 120000; // age the first one out of the collapse window
bot.logPairing("socket recycled (405) Connection Failure");
ok("the same line after the window keeps its own entry", bot.pairingLog.length === 3);

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
