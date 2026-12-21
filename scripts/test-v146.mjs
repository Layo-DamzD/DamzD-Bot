// v1.4.46 checks — the FEI-style auto-save: withheld stub markers, the
// capture hook that lands media in the owner's chat, and marker overwrite
// when the real copy re-serves late.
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

console.log("v1.4.46 — view-once auto-save (stub markers + capture hook)");

const viewonce = await import("../src/viewonce.js");
const { unwrapMessage } = await import("../src/utils.js");

// Fresh store in a temp dir so the suite never reads a real stash.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "damzd-v146-"));
viewonce.initViewOnceStore(tmp);

// ---- 1. the withheld stub registers a marker ----
const stub = { key: { remoteJid: "2348000000042@s.whatsapp.net", id: "STUB-1", fromMe: false, participant: "2348000000042@s.whatsapp.net" } };
ok("a withheld arrival registers a marker", viewonce.stashWithheldStub(stub) === true);
ok("a second stub for the same id does not overwrite", viewonce.stashWithheldStub(stub) === false);

const marked = viewonce.findCachedViewOnce("2348000000042@s.whatsapp.net", "STUB-1");
ok("the marker reports marker: true", marked?.marker === true);
ok("the marker carries no node (nothing to download yet)", !marked?.node);
ok("the marker remembers fromMe for the auto-save guard", marked?.fromMe === false);

// ---- 2. the real copy overwrites the marker ----
const real = {
  key: { remoteJid: "2348000000042@s.whatsapp.net", id: "STUB-1", fromMe: false, participant: "2348000000042@s.whatsapp.net" },
  message: { viewOnceMessageV2: { message: { imageMessage: {
    url: "https://mmg.whatsapp.net/v/t62.7118-24/late.jpg", directPath: "/mms/image/late",
    mimetype: "image/jpeg", caption: "still un-opened"
  } } } }
};
viewonce.stashViewOnce(real);
const live = viewonce.findCachedViewOnce("2348000000042@s.whatsapp.net", "STUB-1");
ok("the late re-serve replaces the marker", live?.marker === false);
ok("the late re-serve carries a real node", Boolean(live?.node));
ok("the kind survives the overwrite", live?.kind === "image");

// ---- 3. the capture hook fires with the bytes ----
let hookCall = null;
viewonce.onCapturedMedia((key, entry, buffer) => { hookCall = { key, entry, buffer }; });
ok("testSeedCapture writes through the hook", viewonce.testSeedCapture("2348000000042@s.whatsapp.net", "STUB-1", Buffer.alloc(2048, 7)) === true);
ok("the hook received the chat|id key", hookCall?.key === "2348000000042@s.whatsapp.net|STUB-1");
ok("the hook received the bytes", Buffer.isBuffer(hookCall?.buffer) && hookCall.buffer.length === 2048);
ok("the entry now carries the captured file", Boolean(viewonce.findCachedViewOnce("2348000000042@s.whatsapp.net", "STUB-1")?.file));

// ---- 4. the wrapper walker still sees every shape ----
const ephemeral = { ephemeralMessage: { message: { viewOnceMessageV2: { message: { videoMessage: { mimetype: "video/mp4" } } } } } };
ok("the ephemeral-wrapped view-once is found", Boolean(viewonce.findViewOnceCarrier(ephemeral)));

viewonce.onCapturedMedia(null);
fs.rmSync(tmp, { recursive: true, force: true });

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
