// WhatsApp session backup — the fix for Render's ephemeral disk. Every
// deploy wipes ./auth, which forced a fresh pairing after each push;
// WhatsApp caps NEW-DEVICE linkings per number per day, so repeated deploys
// eventually leave the dashboard unable to issue a code at all.
//
// MongoDB (MONGODB_URI / MONGO_URL — the owner already runs an Atlas
// cluster): the paired auth directory is tarred into one blob and restored
// before Baileys touches the disk, so a deploy reconnects instead of
// re-pairing. No URI → clean no-op; the boot is never blocked.
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const runFile = promisify(execFile);
const SAVE_DEBOUNCE_MS = 30000;
const MAX_BACKUP_BUFFER = 64 * 1024 * 1024;
const MONGO_COLLECTION = "session_backups";
const BACKUP_KEY = "damzd_session";
// v1.4.67: the companion class rides INSIDE the backup tar. The class is
// decided by the platform the session registered with (WhatsApp's Nov 2026
// change serves view-once content only to phone-class companions — Baileys
// issue #2930), so a backup taken under the old class must never resurrect
// a web-class registration after the switch. The file is one word, tars for
// free with the session, and old backups simply lack it.
const CLASS_MARKER_FILE = "companion-class.txt";

export function readCompanionClass(sessionDirectory) {
  try {
    return fsSync.readFileSync(path.join(sessionDirectory, CLASS_MARKER_FILE), "utf8").trim();
  } catch {
    return "";
  }
}

export function writeCompanionClass(sessionDirectory, companionClass) {
  fsSync.mkdirSync(sessionDirectory, { recursive: true });
  fsSync.writeFileSync(path.join(sessionDirectory, CLASS_MARKER_FILE), String(companionClass || "") + "\n");
}

// v1.4.73: WHO a stored session belonged to. The phone-side pairing refusal
// ("check the phone number is correct on your device") fires when the code is
// bound to a number the phone's WhatsApp account does not carry — and the
// number a code binds to is whatever sits in the dashboard's Get-code box.
// The stored backup records the number the bot last PAIRED under, so the
// restore surfaces it in the pairing log and a stale/wrong number becomes
// visible on the dashboard instead of living only inside Atlas. Reads only;
// never throws — a backup without creds.json simply reports nothing.
export function readStoredSessionIdentity(sessionDirectory) {
  try {
    const creds = JSON.parse(fsSync.readFileSync(path.join(sessionDirectory, "creds.json"), "utf8"));
    const jid = String(creds?.me?.id || "");
    const digits = jid.split("@")[0].replace(/\D/g, "");
    if (!digits) return null;
    return {
      number: digits,
      platform: String(creds?.platform || "") || null,
      registered: creds?.registered === true
    };
  } catch {
    return null;
  }
}

// Appends " (last paired as +<digits>)" to a restore outcome when the session
// directory currently holds a paired creds.json. The dashboard pairing log
// already prints every outcome verbatim, so this is how the old number gets
// in front of the owner. No identity → the outcome passes through untouched.
function outcomeWithStoredIdentity(sessionDirectory, outcome) {
  const identity = readStoredSessionIdentity(sessionDirectory);
  if (!identity) return outcome;
  return outcome + " (last paired as +" + identity.number + ")";
}

function silentLogger() {
  return { warn() {}, info() {}, error() {} };
}

// Only a PAIRED session is worth backing up — an unpaired creds.json (Baileys
// writes one on first touch) must never overwrite a good backup.
export function isPairedCredsFile(credsPath) {
  try {
    const creds = JSON.parse(fsSync.readFileSync(credsPath, "utf8"));
    return creds?.registered === true || Boolean(creds?.encKeyPrivate);
  } catch {
    return false;
  }
}

async function tarDirectory(sessionDirectory) {
  const parent = path.dirname(sessionDirectory);
  const name = path.basename(sessionDirectory);
  // v1.4.66: THE re-pair killer, found. execFile decodes stdout as UTF-8 text
  // by default, and tar's output is binary gzip — every non-UTF-8 byte came
  // back as U+FFFD, so gzip's 1f 8b magic was stored as 1f ef-bf-bd and the
  // blob was dead on arrival. v1.4.61's round-trip never saw it because both
  // legs of the trip were equally mangled. "buffer" keeps stdout raw bytes.
  const { stdout } = await runFile("tar", ["czf", "-", "-C", parent, name], {
    encoding: "buffer",
    maxBuffer: MAX_BACKUP_BUFFER,
    timeout: 60000
  });
  return stdout;
}

// v1.4.70: THE BOOT CRASH KILLER, found. The restore pipes the Mongo blob
// into tar through the child's stdin — and child stdin is a Socket. Two ways
// for tar to die MID-STREAM with bytes still queued on stdin:
//   1. The saved blob is gzip but the flag was "xf": GNU tar refuses to
//      auto-detect compression on a PIPE ("tar: Archive is compressed. Use
//      -z option") and exits before reading a single data byte — so this
//      fired on every boot whose backup exceeded the 64KB pipe buffer, even
//      when the backup itself was perfectly healthy. (v1.4.59's "xf accepts
//      gzip" is true for files, false for stdin — restores only ever worked
//      by accident, through the gunzip fallback below.)
//   2. A genuinely corrupt / truncated body: the decompressor dies partway.
// Either way the pending stdin writes fail with EPIPE on that socket, and
// without a listener there Node throws "Unhandled 'error' event on Socket"
// and the whole bot dies ~2 seconds after the dashboard comes up: the Render
// restart loop of 26 Dec. (v1.4.69 guarded stdout/stderr, but this EPIPE
// lived on the tar pipe.) A failed pipe into a dead tar is a FAILED RESTORE,
// never a fatal event: swallow it here and let the execFile callback deliver
// the real error to the fallback ladder in restoreSessionDirectory.
function extractTar(parent, blob, shape) {
  return new Promise((resolve, reject) => {
    // Match the flag to the blob's magic — never rely on stdin auto-detect.
    const args = shape === "gzip" ? ["xzf", "-", "-C", parent] : ["xf", "-", "-C", parent];
    const child = execFile("tar", args, { maxBuffer: MAX_BACKUP_BUFFER, timeout: 60000 }, error => {
      if (error) reject(error); else resolve();
    });
    child.stdin?.on?.("error", () => {});
    child.stdin?.end?.(blob);
  });
}

// The shapes GNU tar's plain "xf" can decompress on its own (it reads the
// magic to pick the decompressor). Anything else never reaches tar at all —
// tar would die mid-stream on it and a restore attempt is pointless anyway.
const COMPRESSION_MAGICS = [
  { bytes: [0x1f, 0x8b], name: "gzip" },
  { bytes: [0x42, 0x5a, 0x68], name: "bzip2" },             // "BZh"
  { bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], name: "xz" },
  { bytes: [0x28, 0xb5, 0x2f, 0xfd], name: "zstd" }
];

function detectArchiveShape(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return "empty";
  if (looksLikeTar(buffer)) return "tar";
  for (const magic of COMPRESSION_MAGICS) {
    if (buffer.length >= magic.bytes.length && magic.bytes.every((byte, index) => buffer[index] === byte)) {
      return magic.name;
    }
  }
  return "unknown";
}

async function untarDirectory(sessionDirectory, buffer) {
  const parent = path.dirname(sessionDirectory);
  await fs.mkdir(sessionDirectory, { recursive: true });
  // v1.4.59: auto-detect the compression ("x?" matching the magic, never a
  // bare "xzf"). The stored blob predates the gzip save format — "xzf" died
  // with "not in gzip format" on every boot, the restore never succeeded,
  // and every deploy re-paired.
  // v1.4.70: the flag now comes from the blob's own magic (extractTar) —
  // GNU tar does NOT auto-detect compression on a pipe, so "xf" on the
  // gzip save died instantly ("Use -z option") with stdin still full: the
  // EPIPE boot crash. And a blob that is neither tar nor a compression tar
  // understands is rejected HERE, before any tar is spawned — the mangled
  // 25-Dec doc (gzip magic beaten into U+FFFD) can never come near the
  // pipe again.
  const shape = detectArchiveShape(buffer);
  if (shape === "empty" || shape === "unknown") {
    throw new Error("backup blob is neither tar nor a compression tar reads (" + shape +
      ", first bytes " + buffer.slice(0, 4).toString("hex") + ", " + buffer.length + " bytes)");
  }
  await extractTar(parent, buffer, shape);
}

function looksLikeTar(buffer) {
  // Plain tar carries the "ustar" magic at offset 257.
  return Buffer.isBuffer(buffer) && buffer.length > 262 && buffer.slice(257, 262).toString("latin1") === "ustar";
}

// v1.4.59: the blob in Atlas predates the tar format entirely, so the restore
// walks the older shapes before giving up: tar (any compression) → gunzipped
// tar → a single creds.json (the only file reconnection truly needs — the
// rest of the auth directory regenerates). If nothing fits, the error names
// the blob's first bytes and size, so the pairing log says exactly what is
// stored instead of a bare tar complaint.
// v1.4.70: exported for the regression harness (scripts/test-v170.mjs) —
// the crash of 26 Dec lived inside this ladder and nothing could reach it
// from outside. Exporting keeps the exact boot path testable.
export async function restoreSessionDirectory(sessionDirectory, data) {
  try {
    await untarDirectory(sessionDirectory, data);
    return;
  } catch { /* try the older shapes below */ }
  let raw = null;
  try { raw = zlib.gunzipSync(data); } catch { raw = null; }
  const blob = raw && raw.length ? raw : data;
  if (looksLikeTar(blob)) {
    const parent = path.dirname(sessionDirectory);
    await fs.mkdir(sessionDirectory, { recursive: true });
    // v1.4.70: same stdin discipline as the primary path — a gunzipped tar
    // that dies mid-extraction must end the restore, not the process. The
    // shape here is always plain tar (post-gunzip), so "xf".
    await extractTar(parent, blob, "tar");
    return;
  }
  if (blob.length && blob[0] === 0x7b) {
    const creds = JSON.parse(blob.toString("utf8")); // throws if not really JSON
    if (!creds || (creds.registered !== true && !creds.encKeyPrivate)) {
      throw new Error("stored creds.json is not a paired session");
    }
    await fs.mkdir(sessionDirectory, { recursive: true });
    await fs.writeFile(path.join(sessionDirectory, "creds.json"), blob);
    return;
  }
  throw new Error("unrecognized backup shape — first bytes " + data.slice(0, 4).toString("hex") + ", " + data.length + " bytes");
}

export function createSessionBackup({ sessionDirectory, mongoUri, logger, companionClass = "android", onSave } = {}) {
  const log = logger || silentLogger();
  const credsPath = path.join(sessionDirectory, "creds.json");
  const enabled = Boolean(String(mongoUri || "").trim());
  // The class this boot registers a NEW pairing under. Anything stored —
  // disk or Mongo — that paired under a different class is wiped rather
  // than restored: WhatsApp classifies the companion at REGISTRATION time,
  // so a web-class registration stays web-class no matter what browser
  // string later boots advertise.
  const wantedClass = String(companionClass || "android") === "web" ? "web" : "android";
  let client = null;
  let saveTimer = null;
  let saveChain = Promise.resolve();
  let dirty = false;
  let warned = false;
  let retriesLeft = 8;
  let retryTimer = null;
  let lastBytes = 0;
  // v1.4.68: the owner spent weeks re-pairing on every deploy without ever
  // seeing WHY — the Mongo writes failed silently (wrong UTF-8 layer, then
  // whatever else) and nothing on the dashboard ever said so. onSave reports
  // STATE CHANGES only: the first success per boot, the first failure, and
  // the recovery after a failure. The runtime pipes it into the pairing log.
  let reported = null; // null | true | false
  function report(ok, payload = {}) {
    if (reported === ok) return;
    reported = ok;
    try { onSave?.({ ok, bytes: payload.bytes ?? lastBytes, reason: payload.reason || "" }); } catch { /* reporting must never break a save */ }
  }

  async function collection() {
    if (!client) {
      const { MongoClient } = await import("mongodb");
      client = new MongoClient(String(mongoUri).trim(), { serverSelectionTimeoutMS: 10000 });
      await client.connect();
    }
    return client.db().collection(MONGO_COLLECTION);
  }

  // The session dir on disk is the source of truth while it holds a PAIRED
  // creds.json; a fresh/missing one must not mask a good backup.
  function diskIsPaired() {
    try {
      return isPairedCredsFile(credsPath);
    } catch {
      return false;
    }
  }

  // v1.4.58: returns a readable OUTCOME, not a boolean — "restored", or one
  // of the reasons a fresh pairing is needed. The runtime pipes it into the
  // dashboard's pairing log, because Render's console is invisible to the
  // owner and every deploy-then-re-pair loop was undiagnosable from outside.
  async function restoreIfMissing() {
    // Class gate FIRST — it applies whether or not Mongo is configured. A
    // paired session that registered under a different class (a pre-marker
    // backup reads as "") is deleted, never restored: restoring it would
    // reconnect as the old class and the view-once withholding would
    // continue forever. The wipe happens exactly once — the fresh pairing
    // writes the new marker, the backup saves, and every later boot
    // restores normally.
    const diskClass = readCompanionClass(sessionDirectory);
    if (diskIsPaired() && diskClass !== wantedClass) {
      // v1.4.73: the identity is logged to the console before the wipe — the
      // outcome string itself stays exact (the smoke suite asserts it).
      const diskIdentity = readStoredSessionIdentity(sessionDirectory);
      if (diskIdentity) log.warn?.("[session-backup] the wiped " + diskClass + "-class session was paired as +" + diskIdentity.number);
      await fs.rm(sessionDirectory, { recursive: true, force: true });
      log.warn?.("[session-backup] class switch: stored session paired as '" + (diskClass || "unknown") + "' — wiped, pairing fresh as " + wantedClass);
      return "class-switch:" + (diskClass || "unknown") + "->" + wantedClass;
    }
    if (!enabled) return "disabled";
    if (diskIsPaired()) return "disk-already-paired"; // the disk already holds the live session
    try {
      const col = await collection();
      const doc = await col.findOne({ key: BACKUP_KEY });
      const data = doc?.data?.buffer ? Buffer.from(doc.data.buffer) : null;
      if (!data || !data.length) {
        log.warn?.("[session-backup] no stored session yet — pairing fresh");
        return "no-backup-in-mongo";
      }
      await restoreSessionDirectory(sessionDirectory, data);
      if (!diskIsPaired()) {
        log.warn?.("[session-backup] restored backup still reads unpaired — pairing fresh");
        return "backup-was-unpaired";
      }
      const restoredClass = readCompanionClass(sessionDirectory);
      // v1.4.73: read WHO the restored session belongs to BEFORE any wipe —
      // once the directory is gone the number is unrecoverable without Atlas.
      const storedIdentity = outcomeWithStoredIdentity(sessionDirectory, "");
      if (restoredClass !== wantedClass) {
        await fs.rm(sessionDirectory, { recursive: true, force: true });
        log.warn?.("[session-backup] restored backup is a '" + (restoredClass || "unknown") + "'-class session — wiped, pairing fresh as " + wantedClass);
        return "class-switch:" + (restoredClass || "unknown") + "->" + wantedClass + ":restored" + storedIdentity;
      }
      log.info?.("[session-backup] session restored from MongoDB — reconnecting, not re-pairing");
      return "restored" + storedIdentity;
    } catch (error) {
      if (!warned) {
        warned = true;
        log.warn?.("[session-backup] restore skipped: " + String(error?.message || error).slice(0, 160));
      }
      return "error: " + String(error?.message || error).slice(0, 100);
    }
  }

  // v1.4.68: every save funnels through ONE serialized chain. The debounced
  // scheduleSave, the 5-minute autosave and the SIGTERM flush can never
  // collide anymore — the old `saving` flag silently DROPPED any flush that
  // arrived mid-save (exactly the save that mattered on a deploy) — and
  // flush() stays awaitable for the shutdown path.
  function flush() {
    if (!enabled) return Promise.resolve(false);
    const run = saveChain.then(() => saveOnce()).catch(() => false);
    saveChain = run.then(() => {}, () => {});
    return run;
  }

  async function saveOnce() {
    if (!diskIsPaired()) return false; // never overwrite a good backup with an unpaired dir
    try {
      const data = await tarDirectory(sessionDirectory);
      if (!data.length || data.length > MAX_BACKUP_BUFFER) {
        // v1.4.59: this skip used to be SILENT — an over-cap session meant
        // the Mongo doc stayed stale forever and nobody could see why.
        log.warn?.("[session-backup] save skipped: " + data.length + " bytes (empty or over the cap)");
        report(false, { reason: "tar is empty or over the cap (" + data.length + " bytes)" });
        return false;
      }
      // v1.4.66: a gzip tar always starts 1f 8b. If it does not, something
      // mangled the bytes between tar and here — refuse to store a blob the
      // next boot can never read, whatever the mangler turns out to be.
      if (!(data[0] === 0x1f && data[1] === 0x8b)) {
        log.warn?.("[session-backup] save refused: blob does not start with gzip magic (" +
          data.slice(0, 4).toString("hex") + ") — the next restore could never read this");
        report(false, { reason: "blob lost its gzip magic — bytes were mangled" });
        return false;
      }
      const col = await collection();
      await col.updateOne(
        { key: BACKUP_KEY },
        { $set: { key: BACKUP_KEY, data, bytes: data.length, savedAt: new Date() } },
        { upsert: true }
      );
      // v1.4.61: verify the round trip. The doc found on 25 Dec was binary
      // that an old save had pushed through a UTF-8 text layer (gzip's 1f 8b
      // magic came back as 1f ef-bf-bd — replacement characters), so every
      // restore died and every deploy re-paired. This refuses to trust a
      // store that mangles bytes: if what came back is not what went in,
      // the save screams instead of silently poisoning the next boot.
      const back = await col.findOne({ key: BACKUP_KEY });
      const stored = back?.data?.buffer ? Buffer.from(back.data.buffer) : null;
      if (!stored || !stored.equals(data)) {
        log.warn?.("[session-backup] save VERIFICATION FAILED — stored bytes differ (" +
          (stored ? stored.length : 0) + " vs " + data.length + "); the next restore will not trust this doc");
        report(false, { reason: "round trip verification failed — stored bytes differ" });
        return false;
      }
      dirty = false;
      retriesLeft = 8;
      lastBytes = data.length;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      report(true, { bytes: data.length });
      return true;
    } catch (error) {
      const message = String(error?.message || error).slice(0, 160);
      if (!warned) {
        warned = true;
        log.warn?.("[session-backup] save failed: " + message);
      }
      // v1.4.68: a failed save used to sit idle until the next 5-minute
      // autosave — and a deploy landing inside that window ate the pairing
      // and forced another scan. Retry with room to breathe; the cap keeps
      // an unreachable Atlas (network access, wrong URI) from hammering
      // forever. A later creds.update re-arms everything anyway.
      if (dirty && retriesLeft > 0) {
        retriesLeft -= 1;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void flush().catch(() => {});
        }, 20000);
        if (retryTimer.unref) retryTimer.unref();
      }
      report(false, { reason: message });
      return false;
    }
  }

  function scheduleSave() {
    if (!enabled) return;
    dirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (dirty) void flush().catch(() => {});
    }, SAVE_DEBOUNCE_MS);
    if (saveTimer.unref) saveTimer.unref();
  }

  return { enabled, restoreIfMissing, scheduleSave, flush };
}
