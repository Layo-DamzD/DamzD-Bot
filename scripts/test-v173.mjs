// v1.4.73 regression harness — the phone-side pairing refusal diagnosis.
//
// What the owner hit on 26 Dec (15:33, v1.4.72 live): WhatsApp ACCEPTED every
// pairing hello server-side (query() surfaced no refusal — "code issued for
// +2347038764410" landed in the pairing log) yet the phone still answered
// "Couldn't link device — check the phone number is correct on your device".
// At that point the remaining refusers are on the phone side: the number the
// code is bound to is not the account on that phone, or its linked-devices
// list is full (4 companions max), or the account is pairing-throttled.
// This harness asserts the diagnosis is VISIBLE on the dashboard:
//   1. readStoredSessionIdentity reads the number a stored session paired under
//   2. ...and returns null safely for missing/malformed/unpaired creds
//   3. the restore outcomes carry "last paired as +<number>" (Mongo paths)
//   4. the restore class-switch outcome stays EXACT (smoke suite asserts it)
//   5. a second refused code logs the number/linked-devices/QR guidance once
//   6. the guidance never repeats within a streak, and still allows a 3rd code
//   7. the connection-open reset re-arms the guidance; dashboard hint shipped
//
// Run: node scripts/test-v173.mjs   (exit 0 = all checks pass)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DamzDBot } from "../src/runtime.js";
import { ChatMemory } from "../src/memory.js";
import { JsonStore } from "../src/store.js";
import { createSessionBackup, readStoredSessionIdentity } from "../src/session-backup.js";

let passed = 0;
const ok = name => { passed += 1; console.log("  ok " + passed + " — " + name); };

function makeBot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v173-"));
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

const runtimeSource = fs.readFileSync(fileURLToPath(new URL("../src/runtime.js", import.meta.url)), "utf8");
const backupSource = fs.readFileSync(fileURLToPath(new URL("../src/session-backup.js", import.meta.url)), "utf8");
const healthSource = fs.readFileSync(fileURLToPath(new URL("../src/health.js", import.meta.url)), "utf8");
const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));

// ---- 1. readStoredSessionIdentity reads a stored pairing identity ---------

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v173-id-"));
  fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({
    me: { id: "2348012345678@s.whatsapp.net", name: "Layo" },
    registered: true,
    platform: "ANDROID_PHONE"
  }));
  const identity = readStoredSessionIdentity(dir);
  assert.equal(identity.number, "2348012345678", "the stored jid digits are the paired number");
  assert.equal(identity.platform, "ANDROID_PHONE", "the stored platform rides along");
  assert.equal(identity.registered, true, "registered flag rides along");
  ok("readStoredSessionIdentity reads the number a stored session paired under");
}

// ---- 2. safe nulls: missing / malformed / unpaired creds ------------------

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v173-null-"));
  assert.equal(readStoredSessionIdentity(dir), null, "no creds.json → null");
  fs.writeFileSync(path.join(dir, "creds.json"), "{not json");
  assert.equal(readStoredSessionIdentity(dir), null, "malformed creds.json → null");
  fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ noiseKey: { public: "x" } }));
  assert.equal(readStoredSessionIdentity(dir), null, "creds without me → null");
  ok("missing, malformed and me-less creds.json all report nothing (never throw)");
}

// ---- 3. Mongo-path restore outcomes carry the stored identity -------------

{
  assert.match(
    backupSource,
    /return "class-switch:" \+ \(restoredClass \|\| "unknown"\) \+ "->" \+ wantedClass \+ ":restored" \+ storedIdentity;/,
    "the Mongo class-switch outcome appends the stored identity"
  );
  assert.match(
    backupSource,
    /return "restored" \+ storedIdentity;/,
    "the healthy-restore outcome appends the stored identity"
  );
  assert.match(
    backupSource,
    /const storedIdentity = outcomeWithStoredIdentity\(sessionDirectory, ""\);/,
    "the identity is captured BEFORE the class wipe deletes the directory"
  );
  ok("restore outcomes surface 'last paired as +<number>' on the dashboard log");
}

// ---- 4. the disk-path class-switch outcome stays exact (smoke asserts it) --

{
  assert.match(backupSource, /return "class-switch:" \+ \(diskClass \|\| "unknown"\) \+ "->" \+ wantedClass;/,
    "the disk-path outcome is unchanged");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v173-disk-"));
  fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({
    me: { id: "2347087299884@s.whatsapp.net" }, registered: true, encKeyPrivate: "x"
  }));
  const backup = createSessionBackup({
    sessionDirectory: dir,
    mongoUri: "",
    companionClass: "android",
    logger: { warn() {}, info() {}, error() {} }
  });
  const outcome = await backup.restoreIfMissing();
  assert.match(outcome, /^class-switch:unknown->android$/, "the disk-path outcome stays exact for the smoke suite");
  ok("disk-path class-switch outcome untouched (smoke suite keeps its exact assert)");
}

// ---- 5. the second refused code logs the number/QR guidance once ----------

{
  const bot = makeBot();
  const sock = makeSock();
  await bot.issueCode(sock, "2348012345678");           // first fresh code
  await bot.issueCode(sock, "2347087299884", { force: true }); // second code, different number
  const line = bot.pairingLog.find(e => e.event.includes("2 codes refused"));
  assert.ok(line, "the guidance line appears after the second issue");
  assert.ok(line.event.includes("+2347087299884"), "the guidance names the number the code is bound to");
  assert.ok(/Linked devices full \(4 max\)/.test(line.event), "the guidance names the linked-devices cap");
  assert.ok(line.event.includes("scan the QR"), "the guidance points at the QR fallback");
  ok("second refused code logs the number / linked-devices / QR guidance");
}

// ---- 6. the guidance never repeats, and a 3rd code still issues -----------

{
  const bot = makeBot();
  const sock = makeSock();
  await bot.issueCode(sock, "2348012345678");
  await bot.issueCode(sock, "2347087299884", { force: true });
  const guidanceCount = () => bot.pairingLog.filter(e => e.event.includes("2 codes refused")).length;
  assert.equal(guidanceCount(), 1, "guidance logged exactly once");
  const third = await bot.issueCode(sock, "234805551234", { force: true }); // cooldown fires at 3, this is the 3rd ISSUE — allowed
  assert.ok(third, "a third code still issues (cooldown begins after)");
  assert.equal(guidanceCount(), 1, "no repeat on the third code");
  ok("guidance fires once per streak; the third code still issues");
}

// ---- 7. the reset wiring + the dashboard hint shipped ----------------------

{
  assert.match(runtimeSource, /this\.pairingHelpLogged = false;\s*\n\s*this\.logger = pino/, "the constructor initialises the guidance flag");
  assert.match(runtimeSource, /this\.pairingHelpLogged = false; \/\/ v1\.4\.73: guidance can fire again/, "connection open re-arms the guidance");
  assert.match(healthSource, /not the WhatsApp account on that phone/, "the dashboard hint names the number check");
  assert.match(healthSource, /Linked devices list is full/, "the dashboard hint names the 4-slot cap");
  assert.match(healthSource, /4 slots max/, "the dashboard hint says how to fix it");
  assert.equal(pkg.version, "1.4.73", "package.json is v1.4.73");
  ok("reset wiring present; dashboard pairing hint shipped; version 1.4.73");
}

console.log("\nv1.4.73: " + passed + "/7 checks passed");
process.exit(0);
