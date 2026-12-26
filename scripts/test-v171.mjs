// v1.4.71 regression harness — the "check if the code is correct" loop.
//
// What the owner hit on 26 Dec: WhatsApp refused the pairing code, they tap
// New code ↻, and refreshPairingCode() re-served the SAME dead code for 150s
// with a reset countdown — so every "new" code was the corpse. On top of
// that, manual requests fired into sockets whose handshake WhatsApp had not
// accepted yet (the v1.4.53 field note: such codes are born dead), and no
// cooldown existed for rapid attempts. This harness drives the real
// DamzDBot pairing machinery with a fake socket and asserts:
//   1. the auto path still latches (background re-requests stay harmless)
//   2. a forced tap inside 12s re-serves (double-tap guard)
//   3. a forced tap after 12s gets a GENUINELY NEW code
//   4. a 4th fresh code inside 10 minutes is refused with a cooldown rest
//   5. waitForHandshake gates on the current socket's accepted handshake
//   6. status() withholds codes older than the real ~75s validity window
//   7. Get code after a refused code returns a genuinely new code
//
// Run: node scripts/test-v171.mjs   (exit 0 = all checks pass)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DamzDBot } from "../src/runtime.js";
import { ChatMemory } from "../src/memory.js";
import { JsonStore } from "../src/store.js";

let passed = 0;
const ok = name => { passed += 1; console.log("  ok " + passed + " — " + name); };

function makeBot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v171-"));
  return new DamzDBot({
    commands: [],
    lookup: new Map(),
    memory: new ChatMemory(tmp),
    store: new JsonStore(tmp, "settings.json")
  });
}

function makeSock() {
  let calls = 0;
  return {
    get calls() { return calls; },
    requestPairingCode: async () => { calls += 1; return String(calls).padStart(8, "9"); }
  };
}

const backdate = (bot, seconds) => { bot.pairingCodeAt = Date.now() - seconds * 1000; };

// ---- 1. the auto path still latches -------------------------------------

{
  const bot = makeBot();
  const sock = makeSock();
  const first = await bot.issueCode(sock, "2348012345678");
  const second = await bot.issueCode(sock, "2348012345678"); // no force
  assert.equal(sock.calls, 1, "auto path requested WhatsApp exactly once");
  assert.equal(second, first, "auto path re-served the live code");
  ok("auto path keeps the v1.4.50 latch — background re-requests stay harmless");
}

// ---- 2. forced tap inside the 12s double-tap guard ----------------------

{
  const bot = makeBot();
  const sock = makeSock();
  const first = await bot.issueCode(sock, "2348012345678");
  const second = await bot.issueCode(sock, "2348012345678", { force: true }); // 0s old
  assert.equal(sock.calls, 1, "forced double-tap inside 12s did not hit WhatsApp");
  assert.equal(second, first, "forced double-tap re-served the code on screen");
  ok("forced tap inside 12s re-serves — a double-tap cannot kill a registration mid-typing");
}

// ---- 3. forced tap after the guard gets a genuinely NEW code ------------

{
  const bot = makeBot();
  const sock = makeSock();
  const dead = await bot.issueCode(sock, "2348012345678");
  backdate(bot, 30); // the phone already refused it — 30s old
  const fresh = await bot.issueCode(sock, "2348012345678", { force: true });
  assert.notEqual(fresh, dead, "forced tap after the guard issued a new code");
  assert.equal(sock.calls, 2, "WhatsApp was asked again");
  assert.equal(bot.status().pairingCodeAgeSeconds < 5, true, "the fresh code starts at age ~0");
  ok("New code after a refused code issues a GENUINELY new code (the corpse loop is gone)");
}

// ---- 4. the rapid-attempt cooldown ---------------------------------------

{
  const bot = makeBot();
  const sock = makeSock();
  for (let i = 0; i < 3; i++) {
    await bot.issueCode(sock, "2348012345678", { force: true });
    backdate(bot, 30); // each one "old" so the next forced tap re-requests
  }
  assert.equal(sock.calls, 3, "three fresh codes were requested");
  await assert.rejects(
    () => bot.issueCode(sock, "2348012345678", { force: true }),
    error => {
      assert.equal(error.cooldown, true, "the refusal is marked as a cooldown");
      assert.match(error.message, /pairing rest/, "the message says the bot is resting");
      return true;
    }
  );
  assert.equal(sock.calls, 3, "the cooldown refused to hit WhatsApp a 4th time");
  // a successful pairing clears the window
  bot.pairingIssueTimes = [];
  const fifth = await bot.issueCode(sock, "2348012345678", { force: true });
  assert.ok(fifth, "the window clears for a genuinely fresh pairing session");
  ok("rapid-attempt rest: 3 codes in 10 minutes then an honest refusal, cleared on success");
}

// ---- 5. waitForHandshake gates on the current socket ---------------------

{
  const bot = makeBot();
  const sockA = makeSock();
  bot.sock = sockA;
  const early = await bot.waitForHandshake(900); // no QR yet
  assert.equal(early, false, "no handshake yet — the wait refuses to pass");
  bot.handshakeSock = sockA; // a QR arrived on THIS socket
  const ready = await bot.waitForHandshake(900);
  assert.equal(ready, true, "handshake accepted on the current socket — the wait passes");
  const sockB = makeSock();
  bot.sock = sockB; // the socket recycled; the new one has no QR yet
  const recycled = await bot.waitForHandshake(900);
  assert.equal(recycled, false, "a recycled socket resets the handshake gate");
  ok("manual code requests wait for the CURRENT socket's accepted handshake (the v1.4.53 dead-code rule)");
}

// ---- 6. status() stops serving corpses at the real validity window -------

{
  const bot = makeBot();
  const sock = makeSock();
  await bot.issueCode(sock, "2348012345678");
  backdate(bot, 10);
  assert.equal(bot.status().pairingCode, bot.pairingCode, "a 10s-old code is served");
  assert.equal(bot.status().pairingCodeExpired, false, "a 10s-old code is not flagged expired");
  backdate(bot, 80);
  assert.equal(bot.status().pairingCode, null, "an 80s-old code is withheld (dead on WhatsApp's side)");
  assert.equal(bot.status().pairingCodeExpired, true, "an 80s-old code is flagged expired");
  ok("status() serves codes for the real ~75s validity, then honestly says expired");
}

// ---- 7. the dashboard's Get code path end to end -------------------------

{
  const bot = makeBot();
  const sock = makeSock();
  bot.sock = sock;
  bot.handshakeSock = sock; // handshake already accepted
  const refused = await bot.issueCode(sock, "2348012345678", { force: true });
  backdate(bot, 40); // the phone refused it
  const result = await bot.requestPairingForNumber("08012345678"); // local format
  assert.equal(result.ok, true, "Get code succeeded");
  assert.equal(result.number, "2348012345678", "local 0801 234 5678 normalized to +234 801 234 5678");
  assert.notEqual(result.code, refused, "Get code after a refusal returns a genuinely NEW code");
  ok("Get code (local 0801 234 5678) after a refused code returns a genuinely new code");
}

console.log("[v1.4.71] all " + passed + " checks passed — the dead-code loop is broken");
process.exit(0);
