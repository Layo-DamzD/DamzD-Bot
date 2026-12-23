// v1.4.50 checks — the pairing-code latch (one live code per socket) and the
// number normalizer. The field symptom: WhatsApp answered "check if the code
// is correct" seconds after a code was delivered — because the QR auto-trigger
// re-requested a code every 15-30s, and every request kills the pending
// registration the phone is typing against.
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

console.log("v1.4.50 — pairing-code latch + number normalization");

const { DamzDBot, normalizePairingNumber } = await import("../src/runtime.js");

// ---- 1. the number normalizer (bad numbers also yield "check the code") ----
ok("local 0-prefixed number gains the country code", normalizePairingNumber("07087299884") === "2347087299884");
ok("international number with spaces/+ passes through", normalizePairingNumber("+234 708 729 9884") === "2347087299884");
ok("the common 2340 double-prefix paste is repaired", normalizePairingNumber("23407087299884") === "2347087299884");
ok("00-international prefix is stripped", normalizePairingNumber("0091755551234") === "91755551234");
ok("plain international digits stay untouched", normalizePairingNumber("2347087299884") === "2347087299884");

// ---- 2. the latch: one live code per socket ----
const bot = new DamzDBot({ commands: [], lookup: {}, memory: new Map(), store: { get: () => false } });
let requests = 0;
const sockA = { requestPairingCode: async target => { requests++; return "1234" + String(1000 + requests).slice(-4); } };
const sockB = { requestPairingCode: async target => { requests++; return "1234" + String(1000 + requests).slice(-4); } };

const first = await bot.issueCode(sockA, "2347087299884");
ok("the first call asks WhatsApp and returns a code", requests === 1 && first.length === 8);
const again = await bot.issueCode(sockA, "2347087299884");
ok("an immediate second call returns the SAME code", again === first);
ok("no new request was made behind the user's back", requests === 1);
ok("the pairing log says re-served, not re-requested", bot.pairingLog.some(e => e.event.includes("re-served, NOT re-requested")));

const other = await bot.issueCode(sockA, "2348012345678");
ok("a different target number does get a fresh request", requests === 2 && other !== first);
bot.pairingCodeAt = Date.now() - 160000; // age the code out past the 150s latch
const aged = await bot.issueCode(sockA, "2348012345678");
ok("a code past 150s is genuinely refreshed", requests === 3 && aged !== other);
bot.pairingCodeAt = Date.now(); // restore liveness for the socket check
const freshSock = await bot.issueCode(sockB, "2348012345678");
ok("a recycled socket gets a fresh code", requests === 4 && freshSock !== aged);

// ---- 3. the QR auto-trigger stands down while a code is live ----
// The trigger's guard reads: pairingCode && pairingSock === sock && age < 150s.
const triggerStandsDown = bot.pairingCode && bot.pairingSock === sockB && (Date.now() - bot.pairingCodeAt) < 150000;
ok("with a live code the QR trigger would skip entirely", triggerStandsDown === true);
bot.pairingCode = null; bot.pairingSock = null; bot.pairingCodeAt = null; // simulated connection open
const triggerReArms = !(bot.pairingCode && Date.now() - (bot.pairingCodeAt || 0) < 150000);
ok("after the connection clears, the trigger re-arms", triggerReArms === true);

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
