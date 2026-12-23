// v1.4.49 checks — the canvas module .couplepp always needed, plus the
// built-in MongoDB fallback for the session backup.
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

console.log("v1.4.49 — canvas module + mongo fallback");

import fsSync from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = path.resolve(import.meta.dirname, "..");

// ---- 1. the import site resolves (the exact failure from Render) ----
// commands/tools.js does import("../src/canvas.js") — resolve it the same way
// from the commands directory and confirm the file is there now.
const fromCommands = pathToFileURL(path.join(root, "commands", "tools.js"));
const resolved = new URL("../src/canvas.js", fromCommands);
ok("the ../src/canvas.js import from commands/tools.js resolves to a real file", fsSync.existsSync(resolved));
const { renderFfGirl } = await import(resolved.href);

// ---- 2. valid PNGs, deterministic, distinct per name ----
function checkPng(buffer, label) {
  const sigOk = buffer.length > 100 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  ok(label + ": PNG signature + size", sigOk);
  const w = buffer.readUInt32BE(16), h = buffer.readUInt32BE(20);
  ok(label + ": 720x720 IHDR", w === 720 && h === 720);
  ok(label + ": IDAT present", buffer.indexOf(Buffer.from("IDAT")) > 0);
}
const her = renderFfGirl({ name: "Aurora" });
const him = renderFfGirl({ name: "Leo" });
checkPng(her, "Aurora render");
checkPng(him, "Leo render");
ok("the two halves of the set are different pictures", Buffer.compare(her, him) !== 0);
ok("same name renders the same bytes (deterministic)", Buffer.compare(renderFfGirl({ name: "Aurora" }), her) === 0);
ok("long names do not crash", renderFfGirl({ name: "MoonlightBae" }).length > 100);
ok("missing name falls back instead of crashing", renderFfGirl({}).length > 100);

// ---- 3. the built-in MongoDB fallback is wired into the boot ----
const runtime = fsSync.readFileSync(path.join(root, "src", "runtime.js"), "utf8");
ok("BUILTIN_MONGO_URI is defined", runtime.includes("const BUILTIN_MONGO_URI = \"mongodb+srv://"));
ok("the session backup call site uses the built-in fallback", /process\.env\.MONGODB_URI \|\| process\.env\.MONGO_URL \|\| BUILTIN_MONGO_URI/.test(runtime));
ok("env vars still win over the built-in URI", runtime.indexOf("process.env.MONGODB_URI") < runtime.indexOf("BUILTIN_MONGO_URI)") && runtime.indexOf("BUILTIN_MONGO_URI") < runtime.indexOf("BUILTIN_MONGO_URI)"));

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
