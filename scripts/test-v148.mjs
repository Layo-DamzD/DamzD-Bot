// v1.4.48 checks — the view-once killer fix: a withheld stub's MARKER must
// never block the real re-served copy. Before this fix, the re-served bytes
// (same stanza id, usually without the view-once wrapper) were refused at
// stashRememberMedia's has() guard, so .save/.ggs/.vvinfo reported
// "withheld" forever — exactly the owner's field report of 23 Dec.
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

console.log("v1.4.48 — marker upgrade + recovery plumbing");

const {
  stashWithheldStub,
  stashRememberMedia,
  stashViewOnce,
  findCachedViewOnce
} = await import("../src/viewonce.js");

const chat = "2348000000042@s.whatsapp.net";
const id = "V148-MARKER-1";
const stub = { key: { remoteJid: chat, id, fromMe: false, participant: "2348000000043@s.whatsapp.net" } };

// ---- 1. the stub records a marker ----
ok("the withheld stub records a marker", stashWithheldStub(stub) === true);
const marker = findCachedViewOnce(chat, id);
ok("the marker holds no bytes and no node", Boolean(marker) && marker.marker === true && !marker.node);

// ---- 2. THE REGRESSION: the re-served plain-media copy overwrites it ----
const realServe = {
  key: { remoteJid: chat, id, fromMe: false, participant: "2348000000043@s.whatsapp.net" },
  message: { imageMessage: { url: "https://mmg.example.invalid/orig.jpg", mimetype: "image/jpeg", caption: "the real one" } }
};
ok("the re-served plain-media copy is accepted (was refused before the fix)", stashRememberMedia(realServe) === true);
const real = findCachedViewOnce(chat, id);
ok("the stash now holds the real node", Boolean(real) && Boolean(real.node) && real.marker !== true);
ok("the marker's wasViewOnce truth is carried into the real entry", real?.wasViewOnce === true);

// ---- 3. a wrapped re-serve (view-once wrapper) upgrades the same slot ----
const wrappedServe = {
  key: { remoteJid: chat, id: "V148-MARKER-2", fromMe: false, participant: "2348000000043@s.whatsapp.net" }
};
stashWithheldStub(wrappedServe);
const wrappedReal = {
  key: { remoteJid: chat, id: "V148-MARKER-2", fromMe: false, participant: "2348000000043@s.whatsapp.net" },
  message: { viewOnceMessageV2: { message: { videoMessage: { url: "https://mmg.example.invalid/orig.mp4", mimetype: "video/mp4" } } } }
};
ok("the wrapped re-served copy is stashed", stashViewOnce(wrappedReal) === true);
const upgraded = findCachedViewOnce(chat, "V148-MARKER-2");
ok("the wrapped entry replaced the marker with a video node", Boolean(upgraded?.node) && upgraded?.kind === "video");

// ---- 4. ordinary dedupe still stands: a real entry is never downgraded ----
const duplicate = {
  key: { remoteJid: chat, id, fromMe: false, participant: "2348000000043@s.whatsapp.net" },
  message: { videoMessage: { url: "https://mmg.example.invalid/other.mp4", mimetype: "video/mp4" } }
};
ok("a second arrival for a REAL entry is still deduped away", stashRememberMedia(duplicate) === false);
const still = findCachedViewOnce(chat, id);
ok("the original real entry survived the duplicate", still?.node?.url === "https://mmg.example.invalid/orig.jpg");

// ---- 5. a marker never overwrites real bytes ----
ok("a late stub cannot downgrade real bytes to a marker", stashWithheldStub(realServe) === false);
ok("the real entry is still real", findCachedViewOnce(chat, id)?.node?.url === "https://mmg.example.invalid/orig.jpg");

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
