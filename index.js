import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

import { config, setPrefix } from "./src/config.js";
import { ChatMemory } from "./src/memory.js";
import { JsonStore } from "./src/store.js";
import { loadCommands, buildLookup } from "./src/loader.js";
import { DamzDBot } from "./src/runtime.js";
import { startHealthServer } from "./src/health.js";
import { initActivityStore, initMessageStore, flushMessages, flushActivity } from "./src/cache.js";
import { initViewOnceStore } from "./src/viewonce.js";
import { SessionManager } from "./src/sessions.js";

const directory = path.dirname(fileURLToPath(import.meta.url));

// A closed log pipe (a supervisor, `| head`, log rotation) must never kill
// the bot — a failed write to stdout is a lost log line, not a fatal event.
process.stdout?.on?.("error", () => {});
process.stderr?.on?.("error", () => {});

// v1.4.70: the same discipline for every other peer that can vanish
// mid-write — a dead child's stdin (the tar restore of a corrupt backup
// blob: the boot crash loop of 26 Dec), a half-closed socket. Node turns an
// unhandled 'error' event on any Socket into a process death, and one dead
// pipe must never take the whole bot down again. Only the dead-peer error
// family is swallowed — anything else keeps Node's default semantics:
// log the full stack and exit non-zero, exactly like an unguarded crash.
const DEAD_PEER_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
function deadPeerCode(error) {
  return error && typeof error === "object" && DEAD_PEER_CODES.has(error.code) ? error.code : null;
}
process.on("uncaughtException", error => {
  const code = deadPeerCode(error);
  if (code) {
    console.error("[" + config.name + "] survived a dead-peer " + code + " (" + String(error.message || "").slice(0, 80) + ") — carrying on");
    return;
  }
  console.error("Fatal:", error?.stack || String(error));
  process.exit(1);
});
process.on("unhandledRejection", reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  const code = deadPeerCode(error);
  if (code) {
    console.error("[" + config.name + "] survived a dead-peer rejection " + code + " (" + String(error.message || "").slice(0, 80) + ") — carrying on");
    return;
  }
  console.error("Unhandled rejection:", error?.stack || String(error));
  process.exit(1);
});

// Child mode: this process IS one extra connected WhatsApp (spawned by the
// session manager). It runs the exact same bot with its own env — own auth,
// own data, own owner — and reports state through a status file instead of a
// second dashboard server.
const childMode = process.env.DAMZD_CHILD === "1";

async function main() {
  if (!config.ownerNumbers.length) {
    console.log("[" + config.name + "] No OWNER_NUMBER set — the number that pairs first becomes the owner automatically.");
  }

  for (const folder of [config.sessionDirectory, config.dataDirectory]) {
    fs.mkdirSync(path.resolve(folder), { recursive: true });
  }

  // Persistent group-activity store — .ghost/.top/.onlineusers survive restarts.
  initActivityStore(path.resolve(config.dataDirectory));
  // The media snapshot (anti-delete / reaction-save) and the view-once stash
  // too — recovery works across restarts now.
  initMessageStore(path.resolve(config.dataDirectory));
  initViewOnceStore(path.resolve(config.dataDirectory));

  const commands = await loadCommands(path.join(directory, "commands"));
  const lookup = buildLookup(commands);
  const memory = new ChatMemory(path.resolve(config.dataDirectory));
  const store = new JsonStore(path.resolve(config.dataDirectory), "settings.json");
  // The owner's saved command mark (.prefix) wins over the env default.
  const savedPrefix = store.get("prefix", "");
  if (savedPrefix) setPrefix(savedPrefix);

  const bot = new DamzDBot({ commands, lookup, memory, store });

  // v1.4.68: Render stops deploys with SIGTERM. The old handler called
  // process.exit() immediately, so any creds change inside the 30s save
  // debounce died with the process — right after pairing that meant another
  // scan. Flush the session backup and the persistent caches first, with a
  // hard 6s cap so a stuck Mongo connection can never delay the deploy.
  let shuttingDown = false;
  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[" + config.name + "] " + signal + " — flushing session backup before exit...");
    try {
      await Promise.race([
        Promise.allSettled([
          bot.sessionBackup?.flush?.() ?? Promise.resolve(false),
          Promise.resolve().then(() => flushMessages()),
          Promise.resolve().then(() => flushActivity())
        ]),
        new Promise(resolve => setTimeout(resolve, 6000))
      ]);
    } catch { /* never block the exit */ }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));

  if (childMode) {
    const statusFile = process.env.DAMZD_STATUS_FILE;
    const writeStatus = () => {
      try {
        fs.writeFileSync(statusFile, JSON.stringify({
          ...bot.status(),
          sessionNumber: config.ownerNumbers[0] || "",
          writtenAt: Date.now()
        }));
      } catch { /* the parent treats a missing file as "starting" */ }
    };
    writeStatus();
    setInterval(writeStatus, 3000);
    // Children are stopped with SIGTERM by the session manager (stopAll) —
    // they must flush their own Mongo backup before dying too.
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    console.log("[" + config.name + "] child session for +" + (config.ownerNumbers[0] || "?") + " starting with " + commands.length + " commands, access mode: " + config.accessMode);
  } else {
    const sessions = new SessionManager({
      dataDirectory: path.resolve(config.dataDirectory),
      entryPath: path.join(directory, "index.js"),
      maxSessions: Number(process.env.MAX_SESSIONS || 5) || 5
    });
    sessions.load();
    bot.sessions = sessions; // .ban/.unban can stop or revive a connected friend's bot from chat
    startHealthServer(bot, config.port, sessions);
    // Render stops deploys with SIGTERM — children get a moment to flush
    // their own backups, then the parent flushes and exits (shutdown above).
    process.on("SIGTERM", () => {
      sessions.stopAll();
      void shutdown("SIGTERM");
    });
    console.log("[" + config.name + "] starting with " + commands.length + " commands, access mode: " + config.accessMode);
  }

  await bot.start();
}

main().catch(error => {
  console.error("Fatal:", error?.message || error);
  process.exit(1);
});
