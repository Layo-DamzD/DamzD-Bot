// v1.4.70 regression harness — the boot EPIPE crash of 26 Dec.
//
// The crash: restoreIfMissing() -> untarDirectory() piped the Mongo blob
// into `tar xf -` through the child's stdin with NO 'error' listener on that
// socket. tar dying mid-stream (corrupt / truncated backup blob) left bytes
// queued on stdin; the pending writes failed with EPIPE; Node emitted an
// unhandled 'error' event on the Socket and the process died ~2s after the
// dashboard came up — the Render restart loop. This harness drives the REAL
// exported restoreSessionDirectory() through every blob shape and asserts
// the process survives each one with a clean outcome.
//
// Run: node scripts/test-v170.mjs   (exit 0 = all checks pass)

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { restoreSessionDirectory } from "../src/session-backup.js";

const run = promisify(execFile);
let passed = 0;

function ok(name) {
  passed += 1;
  console.log("  ok " + passed + " — " + name);
}

async function freshDir(name) {
  const dir = path.join(os.tmpdir(), "damzd-v170-" + name + "-" + process.pid);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function expectReject(name, dir, blob, messagePart) {
  await assert.rejects(
    async () => {
      try {
        await restoreSessionDirectory(dir, blob);
      } catch (error) {
        console.log("    [debug] rejected as expected:", String(error.message).split("\n")[0].slice(0, 110));
        throw error;
      }
      console.log("    [debug] RESOLVED instead of rejecting — dir now:", fsSync.existsSync(dir) ? fsSync.readdirSync(dir) : "(gone)", "blob head:", blob.slice(0, 4).toString("hex"), "len:", blob.length);
      return undefined;
    },
    error => {
      assert.ok(error instanceof Error, "rejects with a real Error");
      if (messagePart) {
        assert.match(String(error.message), messagePart, "error names the shape: " + error.message);
      }
      return true;
    }
  );
  ok(name);
}

async function expectRestore(name, dir, blob, checkFn) {
  await restoreSessionDirectory(dir, blob);
  assert.ok(checkFn(), "restore produced the expected files");
  ok(name);
}

// ---- build the blobs ----------------------------------------------------

// 1a. valid gzip header, corrupt deflate body, >1MB: tar detects gzip, its
//     decompressor dies mid-stream, tar exits while stdin still holds bytes —
//     THE exact trigger of the 26 Dec crash (pre-fix: unhandled EPIPE death).
const corruptGzipBody = Buffer.concat([
  Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]),
  Buffer.alloc(1024 * 1024, 0x00)
]);

// 1b. a REAL gzip truncated mid-stream: gunzip/tar hit "unexpected end of
//     file" and exit early.
const plainTarBlob = await (async () => {
  const staging = await freshDir("tarsrc");
  await fs.mkdir(path.join(staging, "auth"), { recursive: true });
  await fs.writeFile(path.join(staging, "auth", "creds.json"), JSON.stringify({ registered: true, noiseKey: { private: "k".repeat(128) } }));
  await fs.writeFile(path.join(staging, "auth", "app-state-key.json"), JSON.stringify({ dummy: true }));
  // enough random payload that the gzip is far bigger than the cut below —
  // a REAL mid-stream truncation, not a no-op slice of a 200-byte archive
  await fs.writeFile(path.join(staging, "auth", "app-state-noise.bin"), crypto.randomBytes(128 * 1024));
  const { stdout } = await run("tar", ["cf", "-", "-C", staging, "auth"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  await fs.rm(staging, { recursive: true, force: true });
  return stdout;
})();
// 1b. a REAL gzip truncated mid-stream: gunzip/tar hit "unexpected end of
//     file" and exit early.
const truncatedGzip = zlib.gzipSync(plainTarBlob).slice(0, 512);

// 2. the mangled 25-Dec shape: gzip magic already destroyed into 1f ef bf bd
//    by the old UTF-8 text layer — neither tar nor any compression magic.
const mangledBlob = Buffer.concat([
  Buffer.from([0x1f, 0xef, 0xbf, 0xbd]),
  Buffer.alloc(300 * 1024, 0x41)
]);

// 3. the healthy shape a v1.4.66+ save stores: real gzip of a plain tar.
const healthyGzip = zlib.gzipSync(plainTarBlob);

// 4. a single creds.json blob (the oldest fallback shape).
const credsBlob = Buffer.from(JSON.stringify({ registered: true, encKeyPrivate: "e".repeat(32) }), "utf8");

// ---- the checks ----------------------------------------------------------

console.log("[v1.4.70] boot EPIPE regression — the process must survive every blob shape");

await expectReject("corrupt gzip body (>1MB) rejects cleanly — no EPIPE death", await freshDir("corrupt"), corruptGzipBody, /unrecognized backup shape|unexpected|corrupt/i);
await expectReject("truncated real gzip rejects cleanly", await freshDir("truncated"), truncatedGzip, /unrecognized backup shape|unexpected|corrupt|end/i);
await expectReject("mangled 25-Dec blob never reaches tar", await freshDir("mangled"), mangledBlob, /unrecognized backup shape/);
await expectReject("empty blob rejects", await freshDir("empty"), Buffer.alloc(0), /unrecognized backup shape|empty|neither/);

{
  const parent = await freshDir("gzip");
  const session = path.join(parent, "auth"); // the tar carries auth/... — same as production ./auth
  await expectRestore("healthy gzip tar restores round trip", session, healthyGzip,
    () => fsSync.existsSync(path.join(parent, "auth", "creds.json")) && fsSync.existsSync(path.join(parent, "auth", "app-state-key.json")));
}
{
  const parent = await freshDir("plaintar");
  const session = path.join(parent, "auth");
  await expectRestore("plain tar restores (v1.4.59 auto-detect intact)", session, plainTarBlob,
    () => fsSync.existsSync(path.join(parent, "auth", "creds.json")));
}
{
  const parent = await freshDir("creds");
  await expectRestore("single creds.json blob restores", path.join(parent, "auth"), credsBlob,
    () => fsSync.existsSync(path.join(parent, "auth", "creds.json")));
}

console.log("[v1.4.70] all " + passed + " checks passed — the boot survives every blob shape");
process.exit(0);
