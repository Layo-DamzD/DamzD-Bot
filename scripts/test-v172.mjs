// v1.4.72 regression harness — the pairing identity the phone refused.
//
// What the owner hit on 26 Dec: even a code typed seconds after it appeared
// was refused with "Couldn't link device — check the phone number is correct
// on your device, or get a new code". v1.4.71 had already killed the dead-code
// loop (fresh codes, handshake gate, cooldown) and the failure SURVIVED it —
// so the code itself was fresh and still refused. Root cause: the
// companion_hello iq inside requestPairingCode derived its identity from the
// browser array, and the v1.4.67 android-class switch (needed for view-onces,
// issue #2930) made it advertise companion_platform_id 9 (OTHER_WEB_CLIENT)
// and the display "Android (Chrome)" — WhatsApp refuses those pairing
// sessions at code entry (WhiskeySockets #3210; OpenWA #1666 is the same
// refusal for a non-standard device name). The vendored Baileys now carries
// getPairingCodePlatform: the pairing hello always presents a standard
// desktop Chrome, while the registration node keeps the android class. This
// harness asserts that split end to end:
//   1. the android triplet maps to a standard desktop identity (id 1)
//   2. the ubuntu triplet maps to the same standard identity
//   3. the QR path still advertises the class identity (unchanged)
//   4. requestPairingCode waits for WhatsApp's answer (query, not sendNode)
//   5. the hello carries pairingPlatform.id / .display, never the old string
//   6. registration still maps "Android" -> PlatformType.ANDROID_PHONE
//   7. the shipped vendor tarball is exactly what package-lock pins
//
// Run: node scripts/test-v172.mjs   (exit 0 = all checks pass)

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Browsers } from "baileys";
import { buildPairingQRData, getCompanionPlatformId, getPairingCodePlatform } from "baileys/lib/Utils/companion-reg-client-utils.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

let passed = 0;
const ok = name => { passed += 1; console.log("  ok " + passed + " — " + name); };

// ---- 1. the android triplet pairs as a standard desktop Chrome -----------

{
  const identity = getPairingCodePlatform(Browsers.android("Chrome"));
  assert.equal(identity.id, "1", "android-class pairing hello advertises web-client id 1 (Chrome), never 9");
  assert.equal(identity.display, "Chrome (Mac OS)", "android-class pairing display is a standard desktop name");
  ok("Browsers.android('Chrome') pairing hello presents as desktop Chrome (id 1) — not OTHER_WEB_CLIENT");
}

// ---- 2. the ubuntu triplet presents the same standard identity ------------

{
  const identity = getPairingCodePlatform(Browsers.ubuntu("Chrome"));
  assert.equal(identity.id, "1");
  assert.equal(identity.display, "Chrome (Ubuntu)");
  ok("Browsers.ubuntu('Chrome') pairing hello presents as desktop Chrome on Ubuntu");
}

// ---- 3. the QR data path still carries the class identity ----------------

{
  const qr = buildPairingQRData("REF", "noise", "ident", "adv", Browsers.android("Chrome"));
  assert.ok(qr.startsWith("https://wa.me/settings/linked_devices#"), "QR payload format unchanged");
  assert.ok(qr.endsWith(",9"), "QR still advertises getCompanionPlatformId (class identity) — QR path untouched");
  assert.equal(getCompanionPlatformId(Browsers.ubuntu("Chrome")), "1");
  ok("buildPairingQRData unchanged — only the pairing-CODE hello was re-identified");
}

// ---- 4. requestPairingCode waits for WhatsApp's answer --------------------

{
  const sockSrc = fs.readFileSync(path.join(root, "node_modules/baileys/lib/Socket/socket.js"), "utf8");
  const fnStart = sockSrc.indexOf("const requestPairingCode = async (phoneNumber, customPairingCode) => {");
  assert.ok(fnStart > 0, "requestPairingCode found in the shipped socket.js");
  const fnEnd = sockSrc.indexOf("async function generatePairingKey()", fnStart);
  const body = sockSrc.slice(fnStart, fnEnd);
  assert.ok(body.includes("await query({"), "companion_hello is sent through query() — refusals reject the promise");
  assert.ok(!body.includes("await sendNode({"), "the fire-and-forget sendNode is gone from requestPairingCode");
  ok("requestPairingCode awaits the iq answer — WhatsApp refusals surface instead of dead codes");
}

// ---- 5. the hello carries the standard identity fields --------------------

{
  const sockSrc = fs.readFileSync(path.join(root, "node_modules/baileys/lib/Socket/socket.js"), "utf8");
  const fnStart = sockSrc.indexOf("const requestPairingCode = async (phoneNumber, customPairingCode) => {");
  const fnEnd = sockSrc.indexOf("async function generatePairingKey()", fnStart);
  const body = sockSrc.slice(fnStart, fnEnd);
  assert.ok(body.includes("content: pairingPlatform.id"), "companion_platform_id comes from getPairingCodePlatform");
  assert.ok(body.includes("content: pairingPlatform.display"), "companion_platform_display comes from getPairingCodePlatform");
  assert.ok(!body.includes("content: getCompanionPlatformId(browser)"), "the class-derived id is gone from the hello");
  assert.ok(!body.includes("browser[1]} (${browser[0]}"), "the raw 'Android (Chrome)' display is gone");
  ok("the pairing hello carries pairingPlatform.id / .display — 'Android (Chrome)' can never be sent again");
}

// ---- 6. registration keeps the android (phone) class ----------------------

{
  const regSrc = fs.readFileSync(path.join(root, "node_modules/baileys/lib/Utils/validate-connection.js"), "utf8");
  assert.ok(regSrc.includes("proto.DeviceProps.PlatformType.ANDROID_PHONE"), "registration maps Android -> ANDROID_PHONE");
  assert.ok(regSrc.includes("platformType: getPlatformType(config.browser[1])"), "registration still derives the class from the browser triplet");
  ok("generateRegistrationNode untouched — the session still registers phone-class (view-onces keep arriving)");
}

// ---- 7. the shipped tarball is what the lockfile pins ---------------------

{
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const pinned = lock.packages["node_modules/baileys"].integrity;
  const tarball = fs.readFileSync(path.join(root, "vendor/baileys-7.0.0-rc14.tgz"));
  const actual = "sha512-" + crypto.createHash("sha512").update(tarball).digest("base64");
  assert.equal(actual, pinned, "vendor tarball matches the lockfile integrity");
  const patch = fs.readFileSync(path.join(root, "patches/baileys+7.0.0-rc14.patch"), "utf8");
  assert.ok(patch.includes("getPairingCodePlatform"), "the patch archive documents the v1.4.72 change");
  ok("vendor tarball == lockfile integrity; patch archive carries the new hunks");
}

console.log("\nv1.4.72: " + passed + "/" + passed + " checks passed");
