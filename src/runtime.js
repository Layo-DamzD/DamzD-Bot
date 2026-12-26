import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestWaWebVersion,
  useMultiFileAuthState
} from "baileys";
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import pino from "pino";
import QRCode from "qrcode";

import { createContext } from "./context.js";
import { resolveCommandInput } from "./loader.js";
import { askAI, hasAIBrain } from "./ai.js";
import { downloadContentFromMessage } from "baileys";
import { detectPlatform, resolveAllInOne, mediaKind, cleanTitle } from "./downloads.js";
import { messageText, mentionedJids, quotedParticipant, numberFromJid, normalizeJid, sleep, botImageMedia, unwrapMessage } from "./utils.js";
import { config as appConfig, isOwnerNumber, addRuntimeOwner } from "./config.js";
import { WELCOME_ON, GOODBYE_ON, ANTILINK_ON } from "./store.js";
import { registerCallHook, runSideEffects, recordActivity } from "./hooks.js";
import { HARD_PAUSED, PAUSE_NOTE, PAIRING_QR_DEFAULT } from "./flags.js";
import { resolveJidNumber } from "./lidmap.js";
import { getCached, cacheMessage } from "./cache.js";
import { stashViewOnce, stashRememberMedia, stashWithheldStub, findCachedViewOnce, findViewOnceCarrier, readCachedMedia, onCapturedMedia, recentStashIds } from "./viewonce.js";
import { connectNote } from "../commands/general.js";
import { writeCompanionClass } from "./session-backup.js";

const MAX_PROCESSED_IDS = 2000;

// Restarts wipe the in-memory processed set, and WhatsApp replays messages
// that were never acknowledged — after a redeploy the same command could run
// twice (the double "GGs!" and the double song failure line). A small
// store-backed ring of recent message ids, saved on a timer, blocks those
// replays across restarts without writing the store on every single message.
const RECENT_ID_TTL_MS = 30 * 60 * 1000;
const RECENT_ID_MAX = 1000;
let recentIds = null;
let recentIdsStore = null;
let recentIdsTimer = null;

function loadRecentIds(store) {
  if (recentIds && recentIdsStore === store) return;
  recentIdsStore = store;
  recentIds = new Map(Object.entries(store.get("recentMsgIds", {})));
}

function sawRecentId(store, id) {
  loadRecentIds(store);
  const at = recentIds.get(id);
  return Boolean(at && Date.now() - at < RECENT_ID_TTL_MS);
}

function noteRecentId(store, id) {
  loadRecentIds(store);
  const now = Date.now();
  recentIds.set(id, now);
  for (const [key, at] of recentIds) if (now - at > RECENT_ID_TTL_MS) recentIds.delete(key);
  while (recentIds.size > RECENT_ID_MAX) recentIds.delete(recentIds.keys().next().value);
}

function scheduleRecentIdSave(store) {
  if (recentIdsTimer) return;
  recentIdsTimer = setInterval(() => {
    try {
      if (recentIds && recentIds.size) store.set("recentMsgIds", Object.fromEntries(recentIds));
    } catch { /* the next tick retries */ }
  }, 45000);
  if (recentIdsTimer.unref) recentIdsTimer.unref();
}
const AI_COOLDOWN_MS = 2500;

// Bare words — command words that read like requests work with NO dot at all.
// In group chats only the media and recovery words listen (so "song darlene"
// in a GC fetches the song and replying "ggs" to a view-once recovers it, for
// everyone in public mode); in DMs the info words join them. The list maps
// straight onto the command lookup, and .prefix never touches these — the dot
// and the bare words are two doors to the same commands.
const BARE_GROUP_WORDS = ["song", "play", "music", "video", "ytmp4", "ggs", "gg", "save"];
const BARE_DM_WORDS = ["menu", "help", "ping", "sections"];
// Commands anyone may run — banned users aside (they were shown out long
// before this set is consulted). These are the media and recovery doors: a
// friend typing "song pink venom" in a group chat or their own DM gets the
// audio in that same chat. That demo is what sells the bot, and the old
// self-mode wall in front of it is exactly why buyers saw silence in their
// own chats and groups while it worked in the owner's DM. Menus, the AI
// brain, owner tools and group admin stay behind the access gate.
const MEDIA_COMMANDS = new Set([
  "song", "play", "music", "yt", "video", "ytmp3", "ytmp4", "ytsearch",
  "aio", "tiktok", "tiktok2", "fb", "insta", "twitter", "lyrics",
  "ggs", "gg", "save", "sendvv", "vvinfo", "sticker"
]);
const REACTION_MEDIA_KINDS = [
  ["imageMessage", "image"],
  ["videoMessage", "video"],
  ["stickerMessage", "sticker"],
  ["audioMessage", "audio"]
];
export function resolveBareCommand(text, isGroup) {
  const value = String(text || "").trim();
  if (!value || value.startsWith(appConfig.prefix)) return null;
  const parts = value.split(/\s+/);
  const word = parts[0].toLowerCase();
  const words = isGroup ? BARE_GROUP_WORDS : BARE_GROUP_WORDS.concat(BARE_DM_WORDS);
  if (!words.includes(word)) return null;
  // "save dp" / "save profile picture" is really the profile-picture command
  if (word === "save" && /^\s*(dp|profile|pic|picture|photo)\b/i.test(value.slice(word.length))) {
    return { name: "pp", args: "" };
  }
  return { name: word, args: parts.slice(1).join(" ") };
}

// ── Receptionist mode ────────────────────────────────────────────────────────
// She used to hold full AI conversations with anyone who messaged — even with
// the same person the owner was texting himself, because his own outgoing
// messages arrive here too (linked device). That made her an amebo: you type
// to a friend and she chats over you. Now she works like a receptionist:
//   · greetings get a warm one-liner that says the owner will reply soon
//   · questions get "the owner will attend once he is free"
//   · everything else gets silence
// Only the owner's deliberate chat with the bot (the "Message yourself" chat)
// and explicit commands still reach the AI brain.
const OWNER_ACTIVE_WINDOW_MS = 10 * 60 * 1000;

function ownerRecentlyActive(deps, jid) {
  const at = deps.ownerActivity?.get(jid) || 0;
  return Boolean(at) && Date.now() - at < OWNER_ACTIVE_WINDOW_MS;
}

// The bot's own account chat ("Message yourself") — the one conversation
// where texting the bot is deliberate.
function isSelfChat(sock, jid) {
  const ids = [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(String);
  return ids.includes(jid);
}

const GREETING_PATTERN = /^(good\s*(morning|afternoon|evening|night)|how\s*far+|howfar|hfa|how\s*na+h?|wetin\s*dey(\s*happen)?|how\s*are\s*you|how\s*you\s*dey|how\s*u\s*dey|how\s*body|what'?s?\s*up|was+up|was+ap|wa+sup|hi+|hey+|hel+o+|hallo|yo+|gm|ga|ge|gn|morning|afternoon|evening|good\s*am)\b/;

function isGreetingText(raw) {
  const cleaned = String(raw || "").toLowerCase().replace(/[^a-z'\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.split(" ").length > 6) return false;
  return GREETING_PATTERN.test(cleaned);
}

function isQuestionText(raw) {
  const cleaned = String(raw || "").toLowerCase().replace(/[^a-z'\s?]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;
  if (cleaned.includes("?")) return true;
  return /^(who|what|where|when|why|which|whose|how|can|could|would|will|shall|should|do|does|did|is|are|am|was|were|wetin|shey|abi|abeg)\b/.test(cleaned);
}

function pickReply(list) {
  return list[Math.floor(Math.random() * list.length)];
}

const GREETING_REPLIES = [
  "Hello! 👋 DamzD will attend to you when he is free.",
  "Hey! 😊 He is tied up at the moment — he will reply you shortly.",
  "Hi there! DamzD will get back to you once he is free.",
  "Hello! Noted — he will reach you when he is less busy."
];
const QUESTION_REPLIES = [
  "DamzD will attend once he is free. 🙏",
  "He is busy right now — he will answer you as soon as he is free.",
  "Noted. DamzD will attend to you once he is free. 👍",
  "DamzD will get back to you on this once he is free."
];

async function sendReceptionistReply(deps, ctx, rawText) {
  // Somebody pinged the bot while the owner is present in this chat: stay out
  // of it — that conversation belongs to him.
  if (ownerRecentlyActive(deps, ctx.jid)) return;
  // Same per-chat pacing as the AI brain so a burst of messages gets one reply.
  if (!canUseAI(ctx.jid)) return;
  let reply = null;
  if (isGreetingText(rawText)) reply = pickReply(GREETING_REPLIES);
  else if (isQuestionText(rawText)) reply = pickReply(QUESTION_REPLIES);
  if (!reply) return; // not a greeting, not a question — say nothing
  markAIUsed(ctx.jid);
  await ctx.typing(Math.min(2200, 500 + reply.length * 10));
  await ctx.reply(reply);
}
// Pairing codes expire in roughly a minute, and every new request kills the
// previous one. A fixed code string hid that rotation — the dashboard always
// showed the same 8 characters, so a person could keep typing a code that was
// already dead and get "check if the code is correct". Every request now
// returns a fresh random 8-digit code (WhatsApp's own format), so a changed
// code is always visible. PAIRING_CODE env still forces a fixed string.
const PAIRING_CODE = String(process.env.PAIRING_CODE || "").trim().toUpperCase();
const CUSTOM_PAIRING = /^[A-Z0-9]{8}$/.test(PAIRING_CODE) ? PAIRING_CODE : null;

// A number typed in local format (e.g. Nigeria 0708...) used to be sent to
// WhatsApp as-is, producing a pairing request for a nonsense international
// number (+070...). The code then could never match the phone that typed it —
// every login showed "Logging in…" and cancelled. Convert local formats to
// international using the owner's country code as the default.
const DEFAULT_COUNTRY_CODE = (() => {
  const owner = String(appConfig.ownerNumbers[0] || "").replace(/\D/g, "");
  return owner && !owner.startsWith("0") ? owner.slice(0, 3) : "234";
})();

export function normalizePairingNumber(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length >= 10 && digits.length <= 12) {
    digits = DEFAULT_COUNTRY_CODE + digits.slice(1);
  }
  // A common paste keeps the local 0 INSIDE the country code ("2340708…" —
  // country code + 11 digits). The extra 0 binds the code to a number that
  // does not exist, and the phone rejects it with "check if the code is
  // correct". Drop it before it can do damage.
  if (digits.startsWith(DEFAULT_COUNTRY_CODE + "0") && digits.length === DEFAULT_COUNTRY_CODE.length + 11) {
    digits = DEFAULT_COUNTRY_CODE + digits.slice(DEFAULT_COUNTRY_CODE.length + 1);
  }
  return digits;
}

// Version markers exposed on /status — they prove which build (and which
// Baileys fork) is actually running, which matters when debugging remotes.
const here = path.dirname(fileURLToPath(import.meta.url));
const APP_VERSION = (() => {
  try { return String(JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8")).version); }
  catch { return "dev"; }
})();
const LIB_VERSION = (() => {
  try { return String(JSON.parse(fs.readFileSync(path.join(here, "../node_modules/baileys/package.json"), "utf8")).version); }
  catch { return "unknown"; }
})();
const lastAIByChat = new Map();
let aiQueue = Promise.resolve();

function canUseAI(jid) {
  const last = lastAIByChat.get(jid) || 0;
  return Date.now() - last >= AI_COOLDOWN_MS;
}

function markAIUsed(jid) {
  lastAIByChat.set(jid, Date.now());
}

function enqueueAI(task) {
  const run = aiQueue.then(task, task);
  aiQueue = run.catch(() => {});
  return run;
}

function allowedSender(ctx) {
  if (ctx.isOwner) return true;
  if (appConfig.accessMode === "self") return false;
  return true;
}

export function isBotMention(ctx, msg) { // exported so tests can cover the mention forms
  const ownJid = ctx.sock?.user?.id;
  const ownLid = ctx.sock?.user?.lid;
  const mentions = mentionedJids(msg.message);
  if (ownJid && mentions.includes(String(ownJid).split(":")[0].split("@")[0] + "@s.whatsapp.net")) return true;
  if (ownJid && mentions.includes(ownJid)) return true;
  if (ownLid && mentions.includes(String(ownLid).split(":")[0].split("@")[0] + "@lid")) return true;
  const quoted = quotedParticipant(msg.message);
  if (ownJid && quoted && String(ownJid).includes(quoted.split("@")[0])) return true;
  if (ownLid && quoted && String(ownLid).includes(quoted.split("@")[0])) return true;
  return false;
}

function formatAIError(error) {
  const message = String(error?.message || "Something went wrong.");
  if (message.includes("No AI key")) return message;
  return "Sorry, my mind went blank for a second — " + message.charAt(0).toLowerCase() + message.slice(1);
}

async function sendAIReply(ctx, userText, { silentOnCooldown = false } = {}) {
  if (!hasAIBrain()) {
    await ctx.reply(
      "I can chat properly once my owner adds an AI key to my settings. " +
      "Meanwhile, " + ctx.config.prefix + "menu shows what I can still do."
    );
    return;
  }
  if (!canUseAI(ctx.jid)) {
    // In groups a cooldown nudge would be noise — stay quiet there.
    if (!silentOnCooldown) await ctx.reply("Give me a second to catch up first. 😊");
    return;
  }
  markAIUsed(ctx.jid);
  ctx.memory.remember(ctx.jid, "user", userText);
  const history = ctx.memory.history(ctx.jid).map(item => ({
    role: item.role === "bot" ? "assistant" : item.role,
    content: item.content
  }));
  const thinking = ctx.typing(Math.min(3000, 600 + userText.length * 15));
  const answer = await enqueueAI(() => askAI({ messages: history, ownerName: appConfig.ownerName }));
  await thinking;
  await ctx.typing(Math.min(2500, 400 + (answer?.length || 0)));
  await ctx.reply(answer);
  ctx.memory.remember(ctx.jid, "assistant", answer);
}

async function autoDownload(ctx, sourceUrl, platform) {
  await ctx.typing(900);
  const resolved = await resolveAllInOne(sourceUrl);
  const info = mediaKind(resolved.item, resolved.url);
  const kind = info?.kind || "video";
  const extension = info?.extension || "mp4";
  const fileName = cleanTitle(resolved.title) + "." + extension;
  try {
    if (kind === "audio") {
      await ctx.send({ audio: { url: resolved.url }, mimetype: "audio/mpeg", fileName, ptt: false });
    } else if (kind === "image") {
      await ctx.send({ image: { url: resolved.url }, caption: "Here you go. 📎" });
    } else if (kind === "video") {
      await ctx.send({ video: { url: resolved.url }, mimetype: "video/mp4", caption: "Here you go. 📎" });
    } else {
      await ctx.send({ document: { url: resolved.url }, fileName, mimetype: "application/octet-stream" });
    }
  } catch {
    await ctx.reply("I could not attach the file directly, so here is the direct link:\n" + resolved.url);
  }
  ctx.memory.remember(ctx.jid, "user", "sent a " + platform + " link");
  ctx.memory.remember(ctx.jid, "assistant", "sent the downloaded " + kind);
}

function matchLink(text) {
  const candidates = String(text || "").match(/https?:\/\/\S+/g) || [];
  for (const candidate of candidates) {
    const detected = detectPlatform(candidate);
    if (detected) return detected;
  }
  return null;
}

async function handleLink(ctx, text) {
  const detected = matchLink(text);
  if (!detected) return false;
  try {
    await autoDownload(ctx, detected.url, detected.platform);
    return true;
  } catch (error) {
    await ctx.reply("That link gave me trouble — " + String(error?.message || "please try again."));
    return true;
  }
}

// The instant a view-once is stashed, the owner gets one quiet line in their
// own chat: the feature is now observable. The note fires only for messages
// that genuinely reached this run (after the replay guard), so a duplicate
// delivery never double-notes.
function noteViewOnceCapture(sock, msg) {
  try {
    const own = numberFromJid(String(sock?.user?.id || ""));
    if (!own) return;
    const chat = String(msg.key.remoteJid || "");
    // A LID-mode DM is a 12-digit privacy id, not a phone number — never
    // dress it up as one. Say "a contact" instead.
    const who = chat.endsWith("@g.us")
      ? "a group chat"
      : (chat.endsWith("@lid") ? "a contact" : "+" + (numberFromJid(chat) || "unknown chat"));
    // The tail of the stanza id goes in the note so the owner can match it
    // against the id in a "never reached me" note — same id = the stash has
    // it, react/Ggs will recover; no 🔒 note at all = the bot never received
    // the media.
    const idTail = String(msg.key?.id || "").slice(-10);
    const idPart = idTail ? " (id …" + idTail + ")" : "";
    sock.sendMessage(own + "@s.whatsapp.net", {
      text: "🔒 View-once remembered from " + who + idPart + " — the bytes did not land within seconds, so there is no saved copy yet. React ❤️ or reply Ggs to that message to pull it in; if it was opened or expired, only a resend from the sender helps."
    }).catch(() => {});
  } catch { /* a note must never break processing */ }
}

// Reaction-save: any reaction to a remembered view-once pulls that media
// straight back into the same chat — no reply needed, the reaction IS the
// trigger. Access follows the command gate: self mode answers the owner
// only, public mode lets anyone pull it. The stash fills on arrival
// server-side (stashViewOnce runs before every gate), so the media is
// remembered whether the owner is online or not, and the anti-delete
// snapshot keeps running on its own on top of this.
async function handleReactionSave(deps, sock, msg) {
  let owner = false;
  try {
    const reaction = unwrapMessage(msg.message)?.reactionMessage;
    const target = reaction?.key;
    // An empty reaction text is a removal — never a trigger.
    if (!target?.id || !String(reaction.text || "").trim()) return false;
    const chat = String(msg.key.remoteJid || "");
    let cached = findCachedViewOnce(target.remoteJid || chat, target.id);
    let kind = cached?.kind;
    let node = cached?.node;
    // Not in the stash (restart, TTL, wrapper shape)? The anti-delete
    // snapshot still holds the last 600 arrivals — the fallback fires when
    // that snapshot really was a view-once. Plain media the bot saw is
    // remembered too now, so a reaction to it recovers as well; only ids
    // that truly never arrived end at the owner note below.
    let carrierMatched = false;
    if (!cached) {
      const carrier = findViewOnceCarrier(getCached(target.id)?.node);
      if (carrier) {
        carrierMatched = true;
        const inner = unwrapMessage(carrier);
        for (const [nodeKey, kd] of REACTION_MEDIA_KINDS) {
          if (inner[nodeKey]) { node = inner[nodeKey]; kind = kd; break; }
        }
      }
    }
    if (!node || !kind) {
      // A known non-view-once message (text, plain photo) is a deliberate
      // no-op — owners react to those all day. But an id the bot NEVER
      // received used to vanish silently, which cost hours of blind
      // debugging: tell the owner, once, in their own chat.
      const snap = getCached(target.id);
      if (snap && !snap.node) {
        // The message DID arrive without content. Restricted-chat stubs
        // (sender_drop) never re-serve — the sender's phone never encrypts
        // for linked devices at all — so no request goes out for them.
        // Everything else gets one forced ask; the reaction is a fresh,
        // explicit request.
        const restrictedStub = snap.restricted === true;
        if (!restrictedStub) {
          await requestWithheldContent(sock, target, "reaction", { force: true });
          scheduleWithheldRetries(sock, target, "reaction");
        }
        if (msg.key.fromMe || isOwnerNumber(numberFromJid(String(msg.key.participant || chat)))) {
          const own = numberFromJid(String(sock?.user?.id || ""));
          if (own) {
            sock.sendMessage(own + "@s.whatsapp.net", {
              text: restrictedStub
                ? "🔒 That message reached me as a notification only — the sender's chat has Restricted chat (advanced privacy) on, so its content never travels to linked devices at all. Nothing can pull it: ask them to resend as normal media or turn the setting off. (id …" + String(target.id).slice(-10) + ")"
                : "👀 That message reached me, but WhatsApp withheld its content — linked-device view-once withholding, and the phone almost never re-serves view-onces. I asked once more; if it stays quiet, ask the sender to resend it now. (id …" + String(target.id).slice(-10) + ")"
            }).catch(() => {});
          }
        }
        return false;
      }
      const neverSeen = !snap;
      if (neverSeen && (msg.key.fromMe || isOwnerNumber(numberFromJid(String(msg.key.participant || chat))))) {
        const own = numberFromJid(String(sock?.user?.id || ""));
        if (own) {
          sock.sendMessage(own + "@s.whatsapp.net", {
            text: "👀 Reaction noted, but that message never reached me — WhatsApp does not re-deliver media I missed (restart, re-pairing, or the network dropped it), so there is nothing to pull. Ask the sender to resend it now, then react fast. (id " + target.id + " · recent ids: " + (recentStashIds(3).map(x => "…" + x).join("  ") || "none") + ")"
          }).catch(() => {});
        }
      }
      return false;
    }

    const senderJid = String(msg.key.participant || chat);
    const senderNumber = numberFromJid(senderJid);
    owner = Boolean(msg.key.fromMe) || isOwnerNumber(senderNumber);
    const banned = deps.store.get("banned", []).map(entry => String(entry).replace(/\D/g, ""));
    // The view-once pull is the feature people buy: anyone may react a
    // view-once back into their own chat (banned users excepted). The old
    // self-mode wall here is what made buyers think the feature was broken —
    // their reaction simply did nothing.
    if (!owner && banned.includes(senderNumber)) return false;

    // v1.4.56: reactions pull VIEW-ONCES only. WhatsApp view-once is a
    // photo/video thing — a voice note or sticker can never be one, and
    // re-sending one on a casual ❤️ looked like the bot "forwarding" it
    // into the chat (the 25 Dec field report). Plain-media reactions are
    // a plain no-op again: the pull fires only for a genuine view-once
    // (the stash's wasViewOnce flag, the node's own viewOnce flag, or the
    // carrier fallback above).
    if (!["image", "video"].includes(kind)) return false;
    if (!(cached?.wasViewOnce === true || node.viewOnce === true || carrierMatched)) return false;
    const pull = async (targetNode = node) => {
      const stream = await downloadContentFromMessage(targetNode, kind === "sticker" ? "sticker" : kind);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    const { refreshMediaLocation, officialRetryDownload } = await import("./utils.js");
    const selfIds = [sock?.user?.id, sock?.user?.lid].map(id => normalizeJid(String(id || ""))).filter(Boolean);
    const retryKey = () => ({
      remoteJid: target.remoteJid || chat,
      id: target.id,
      fromMe: Boolean(target.fromMe) || (cached?.sender ? selfIds.includes(cached.sender) : false),
      ...(cached?.sender ? { participant: cached.sender } : {})
    });
    let buffer = readCachedMedia(cached);
    if (buffer) {
      // Captured on arrival — the bytes never depend on WhatsApp's
      // one-serving policy or an expired CDN URL, so an opened view-once
      // still recovers perfectly.
    } else try {
      buffer = await pull();
    } catch {
      // Stripped or expired media location — the media-retry protocol returns
      // a FRESH node, and only downloading THAT can succeed (re-pulling the
      // stale copy ignores a retry that actually worked). Baileys' own
      // reupload protocol is the final rung.
      const fresh = await refreshMediaLocation(sock, retryKey(), node);
      buffer = fresh ? await pull(fresh).catch(() => null) : null;
      if (!buffer) {
        buffer = await officialRetryDownload(sock, retryKey(), node);
      }
      if (!buffer) {
        await sleep(1500);
        const fresh2 = await refreshMediaLocation(sock, retryKey(), node);
        buffer = fresh2 ? await pull(fresh2).catch(() => null) : null;
      }
      if (!buffer) {
        // nabeestech rung 0 (ported from their decoded lib/downloadMedia.js):
        // Baileys' high-level downloader — the only entry their whole bot
        // relies on. It picks the media type itself, so it can succeed where
        // our explicit kind mapping fails.
        try {
          if (typeof sock?.downloadMediaMessage === "function") {
            const raw = await sock.downloadMediaMessage({ message: { [kind === "sticker" ? "stickerMessage" : kind + "Message"]: node } });
            buffer = raw?.length ? (Buffer.isBuffer(raw) ? raw : Buffer.from(raw)) : null;
          }
        } catch { /* ladder ends below */ }
      }
      if (!buffer) throw new Error("media retry not possible");
    }
    if (!buffer.length) throw new Error("empty media");

    // v1.4.62: nabeestech-style delivery — the recovered view-once lands in
    // the DM, NEVER back into the chat it came from. The old code forwarded
    // into the source chat (a group would have seen everything). Same shape
    // the other bots show: media first, then a plain "View-once saved"
    // receipt naming the chat and the sender.
    const ownNumber = numberFromJid(String(sock?.user?.id || ""));
    const dmJid = ownNumber ? ownNumber + "@s.whatsapp.net" : chat;
    if (kind === "image") {
      await sock.sendMessage(dmJid, { image: buffer, caption: node.caption || undefined });
    } else if (kind === "video") {
      await sock.sendMessage(dmJid, { video: buffer, mimetype: node.mimetype || "video/mp4", caption: node.caption || undefined });
    } else if (kind === "audio") {
      await sock.sendMessage(dmJid, { audio: buffer, mimetype: node.mimetype || "audio/mpeg", ptt: node.ptt === true });
    } else {
      await sock.sendMessage(dmJid, { sticker: buffer });
    }
    const senderRaw = String(cached?.sender || "");
    await sock.sendMessage(dmJid, {
      text: "🔓 View-once saved\n💬 Chat: " + (numberFromJid(chat) || chat.split("@")[0] || "unknown") +
        "\n👤 Sender: " + (senderRaw ? (numberFromJid(senderRaw) || senderRaw.split("@")[0]) : "unknown") +
        "\n🕒 " + new Date().toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
    }).catch(() => {});
    return true;
  } catch {
    // A failed pull never speaks in the chat — silence keeps the skin.
    // Only the owner's own reaction earns a quiet note in their own chat.
    // v1.4.57: the ladder failed but a human asked — the phone may still
    // hold the bytes (the sender's device, or the owner's own send). Ask it
    // again, now and on the retry clock; a late re-serve lands as a plain
    // upgrade in the stash and the next reaction or late check finds it.
    try {
      const pullKey = {
        remoteJid: target.remoteJid || chat,
        id: target.id,
        fromMe: Boolean(target.fromMe),
        ...(cached?.sender ? { participant: cached.sender } : {})
      };
      await requestWithheldContent(sock, pullKey, "pull-fail", { force: true });
      scheduleWithheldRetries(sock, pullKey, "pull-fail");
    } catch { /* never break message processing */ }
    try {
      const ownerJid = String(appConfig.ownerNumbers[0] || "").replace(/\D/g, "");
      if (owner && ownerJid) {
        await sock.sendMessage(ownerJid + "@s.whatsapp.net", { text: "That view-once could not be pulled back — the bytes never reached this device and the phone does not re-serve view-onces. Ask the sender to send it again; I will catch a fresh one." });
      }
    } catch { /* never break message processing */ }
    return true; // consumed: a known target that failed must not fall through
  }
}

// Content-withheld arrivals: WhatsApp hands linked devices (companions) some
// messages — most famously view-onces since its Nov 2026 protocol change —
// as an id WITHOUT any content, the "unavailable fanout". The old flow
// dropped them everywhere: recordActivity and processMessage both bail on
// the missing `message` field, so nothing was cached and a later reaction
// honestly said "never reached me" for a message that DID arrive (Render
// logs of 22 Nov prove it: an upsert line for the id, no media line, then
// "never reached me"). WhatsApp Web's own answer is the placeholder resend —
// ask the phone to re-serve the content. For ordinary unavailable messages
// the phone complies; for view-onces it almost never does (Baileys issue
// #2930 — the real cure is the phone-class companion above, which gets the
// content delivered directly and never lands in this path). The phone still
// decides, so privacy is preserved at the source either way.
// v1.4.49: the owner's Atlas cluster URI as a built-in fallback. The Render
// env panel became unreachable (account access lost), and without a URI the
// session backup silently no-ops — every deploy would re-pair and eventually
// burn through WhatsApp's new-device limit. MONGODB_URI / MONGO_URL still win
// whenever they are set again.
const BUILTIN_MONGO_URI = "mongodb+srv://oluwalayomi2011_db_user:GCMs9F5XnFFGO4ri@cluster0.imyhbqy.mongodb.net/damzd";

// v1.4.67: THE companion-class switch — the actual fix for "the phone never
// re-serves my view-onces". WhatsApp's Nov 2026 protocol change (Baileys
// issue #2930) withholds view-once content from every companion that
// registered as a WEB-class device — and this bot paired as
// Browsers.ubuntu("Chrome"), the classic web class. The arrival is then just
// the view_once_unavailable_fanout stub (an id, no content), and the primary
// phone refuses the placeholder-resend for view-onces exactly like it
// refuses it for WhatsApp Web — no ladder on this side of the protocol can
// ever win. The one path that works, confirmed in the issue by sessions
// running an Android-phone browser: register the companion as a PHONE-class
// device. In Baileys that is any browser triplet whose SECOND element is
// "Android" (validate-connection maps it to PlatformType.ANDROID_PHONE).
// WhatsApp then serves view-once media to the bot the way it serves it to a
// second phone, and the whole withheld-stub dance becomes the rare fallback
// it should have been. This costs ONE deliberate re-pair — the session
// backup's class gate wipes any old-class session so the switch is clean —
// and COMPANION_CLASS=web rolls everything back.
// Known caveats (issue #2782): WhatsApp BUSINESS accounts reject phone-class
// linking ("you can only link to another WhatsApp Business app"); personal
// accounts are unaffected.
// v1.4.72: that switch is what broke pairing. The companion_hello iq inside
// requestPairingCode derived its identity (companion_platform_id /
// companion_platform_display) from the SAME browser array: under the android
// triplet it advertised id 9 (OTHER_WEB_CLIENT) and the display
// "Android (Chrome)" — and WhatsApp refuses those pairing sessions at code
// entry with "Couldn't link device / check the phone number" (WhiskeySockets
// #3210; OpenWA #1666 for the device-name variant). The vendored Baileys now
// carries getPairingCodePlatform: the pairing hello ALWAYS presents a
// standard desktop Chrome ("Chrome (Mac OS)"), while the registration node
// keeps the android class — the two messages are independent, and the
// registration is what decides view-once serving. Pairing works again and
// the view-once win is kept.
const COMPANION_CLASS = String(process.env.COMPANION_CLASS || "android").trim().toLowerCase() === "web"
  ? "web"
  : "android";

const withheldRequested = new Map(); // id -> ts: one resend request per id
const withheldNoted = new Map();     // chat -> ts: owner notes, one per 3 min
let withheldBudget = 40;             // total requests per boot: bounded
let withheldLastSent = 0;            // global spacing between requests

function withheldWho(jid) {
  const chat = String(jid || "");
  return chat.endsWith("@g.us")
    ? "a group chat"
    : (chat.endsWith("@lid") ? "a contact" : "+" + (numberFromJid(chat) || "unknown chat"));
}

async function requestWithheldContent(sock, key, reason, opts = {}) {
  if (!key?.id || withheldBudget <= 0) return false;
  const id = String(key.id);
  const now = Date.now();
  // v1.4.57: force=true is for the follow-up asks (a reaction, a .ggs, a
  // scheduled retry) — a human or the retry ladder explicitly wants the
  // phone asked again, so the one-per-10-minutes dedup steps aside.
  if (!opts.force && now - (withheldRequested.get(id) || 0) < 10 * 60 * 1000) return false;
  if (now - withheldLastSent < 3000) return false; // pace the protocol traffic
  try {
    if (typeof sock?.requestPlaceholderResend !== "function") return false;
    await sock.requestPlaceholderResend({
      remoteJid: String(key.remoteJid || ""),
      id: key.id,
      fromMe: Boolean(key.fromMe),
      participant: key.participant ? String(key.participant) : undefined
    });
    withheldBudget -= 1;
    withheldRequested.set(id, now);
    withheldLastSent = now;
    console.log("[" + appConfig.name + "] content withheld for id=…" + id.slice(-10) + " — placeholder resend requested (" + reason + ")");
    return true;
  } catch { return false; }
}

// v1.4.57: one ask loses to a busy phone. WhatsApp Web's own placeholder flow
// asks several times while the bubble is open — mirror that: re-ask at +8s,
// +20s and +45s, stopping the moment real content lands (the marker upgrade
// in the stash proves the phone answered). Every ask stays inside the boot
// budget and the 3-second pacing in requestWithheldContent.
function scheduleWithheldRetries(sock, key, reason) {
  if (!key?.id) return;
  const idStr = String(key.id);
  const chat = String(key.remoteJid || "");
  for (const delayMs of [8000, 20000, 45000]) {
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const fresh = findCachedViewOnce(chat, idStr);
          if (fresh?.node) return; // served — the bytes are home, stop asking
          await requestWithheldContent(sock, key, reason + "+retry", { force: true });
        } catch { /* a retry must never break processing */ }
      })();
    }, delayMs);
    if (timer.unref) timer.unref();
  }
}

// ---- v1.4.46: auto-save — how FEI XMD / Batman MD / Mad Bot do it ----
// The captured bytes of every real view-once go straight to the owner's own
// chat. No reaction, no notes, nothing asked. Since WhatsApp's Nov 2026
// protocol change (Baileys issue #2930) linked devices receive many
// view-onces WITHOUT content — every bot does — so the auto-save only fires
// when the bytes actually landed (arrival capture or a late re-serve). When
// they did not, ONE short line replaces the old wall of text, and
// reactions/Ggs keep working exactly as before.
let activeSock = null;            // refreshed on every processed message
const autoSavedIds = new Set();   // stanza ids already auto-sent this boot
let autoSaveBudget = 60;          // hard cap: a wild group cannot spam the owner's chat
const AUTO_SAVE_WAIT_MS = 3000;   // how long an arrival waits for its capture
const pendingArrivalNotes = new Map(); // id -> timer of the fallback note

function initAutoSave() {
  onCapturedMedia(async (key, entry, buffer) => {
    try {
      const [chat, id] = String(key).split("|");
      if (!chat || !id || autoSavedIds.has(id) || autoSaveBudget <= 0) return;
      if (entry.fromMe) return; // the owner's own sends need no relay
      if (entry.kind === "unknown" || !entry.node) return; // a stub marker, not real media
      // v1.4.56: auto-save is a view-once feature. The rememberMedia stash
      // feeds this hook with EVERY plain media arrival too — without this
      // gate every voice note and photo a friend sent landed in the owner's
      // DM labelled "view-once" (the 25 Dec field report). Re-served
      // view-onces carry wasViewOnce via the marker upgrade, so they pass.
      if (!entry.wasViewOnce) return;
      await deliverAutoSave(chat, id, entry, buffer);
    } catch { /* auto-save must never break capture */ }
  });
}

async function deliverAutoSave(chat, id, entry, buffer) {
  if (!buffer || buffer.length < 1024) return;
  const own = numberFromJid(String(activeSock?.user?.id || ""));
  if (!own) return;
  const ownerJid = own + "@s.whatsapp.net";
  if (chat === ownerJid) return; // it already lives in the owner's own chat
  autoSavedIds.add(id);
  if (autoSavedIds.size > 600) autoSavedIds.clear();
  autoSaveBudget -= 1;
  const caption = "🔒 view-once from " + withheldWho(chat) + " (id …" + id.slice(-10) + ")" +
    (entry.node?.caption ? "\n\n" + String(entry.node.caption).slice(0, 400) : "");
  const payload = entry.kind === "image" ? { image: buffer, caption }
    : entry.kind === "video" ? { video: buffer, mimetype: entry.node?.mimetype || "video/mp4", caption }
    : entry.kind === "audio" ? { audio: buffer, mimetype: entry.node?.mimetype || "audio/mpeg", ptt: entry.node?.ptt === true }
    : { sticker: buffer };
  await activeSock.sendMessage(ownerJid, payload);
  console.log("[" + appConfig.name + "] view-once auto-saved id=…" + id.slice(-10) + " from " + chat.slice(0, 24));
}

// Every real view-once arrival arms ONE fallback note. If the capture lands
// within the window, the media speaks for itself and the note is cancelled —
// silence is the success signal. If it does not (withheld and never
// re-served), the owner gets a single short line instead of the old essay.
function scheduleViewOnceArrival(sock, msg) {
  try {
    const chat = String(msg?.key?.remoteJid || "");
    const id = String(msg?.key?.id || "");
    if (!chat || !id || msg.key.fromMe || pendingArrivalNotes.has(id)) return;
    if (pendingArrivalNotes.size > 200) {
      const oldest = pendingArrivalNotes.keys().next().value;
      clearTimeout(pendingArrivalNotes.get(oldest));
      pendingArrivalNotes.delete(oldest);
    }
    const timer = setTimeout(() => {
      pendingArrivalNotes.delete(id);
      if (autoSavedIds.has(id)) return; // the media already landed — no note
      noteViewOnceCapture(sock, msg);
    }, AUTO_SAVE_WAIT_MS);
    if (timer.unref) timer.unref();
    pendingArrivalNotes.set(id, timer);
  } catch { /* notes must never break processing */ }
}

initAutoSave();

// Test hook: kill every armed fallback note at once. The smoke suite calls
// this between checks so a timer from one scenario never leaks its note into
// the next scenario's send-count assertions.
export function cancelPendingArrivalNotes() {
  for (const timer of pendingArrivalNotes.values()) clearTimeout(timer);
  pendingArrivalNotes.clear();
}

async function handleWithheldArrival(sock, msg) {
  // Detection: an arrival with no content at all, or an explicit stub
  // ("No message found"). Real messages always carry `message`.
  const key = msg?.key;
  const stubParams = String(msg?.messageStubParameters?.[0] || "");
  // The patched Baileys rides the unavailable type in stubParameters[1]
  // (sender_drop / view_once_unavailable_fanout) — the two reasons content
  // can be absent behave completely differently, so they must not be
  // conflated anymore.
  const stubType = String(msg?.messageStubParameters?.[1] || "");
  const isStub = (!msg?.message && Boolean(key?.id)) || stubParams.includes("No message found");
  if (!isStub) return false;
  const jid = String(key?.remoteJid || "");
  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter")) return false;
  const id = String(key.id);
  // Restricted chat (Advanced chat privacy) — issue #3121: the SENDER's
  // phone never encrypts for linked devices at all, the primary phone acks
  // the resend request but never answers it, and WhatsApp Web / whatsmeow /
  // mautrix all refuse to ask. No request, no retries, no view-once stash
  // marker — just the cached stub and one honest note.
  const restricted = stubType === "sender_drop";
  // Cache the stub so reactions and Ggs see "arrived, content withheld"
  // instead of "never reached me". A later re-serve with the same id
  // overwrites this record with the real content.
  try {
    cacheMessage(id, {
      jid,
      sender: key.participant ? String(key.participant) : jid,
      text: restricted ? "[content withheld — sender's chat is phone-only (Restricted chat)]" : "[content withheld by WhatsApp — re-requested from the phone]",
      node: null,
      restricted
    });
  } catch { /* caching must never break processing */ }
  let requested = false;
  if (restricted) {
    console.log("[" + appConfig.name + "] content withheld for id=…" + id.slice(-10) + " — sender_drop (Restricted chat): no request sent");
  } else {
    // The view-once stash also records the marker, so a .ggs during the
    // re-serve window reports "bytes expected" instead of "dead end".
    try { stashWithheldStub(msg); } catch { /* passive tracking */ }
    requested = await requestWithheldContent(sock, key, "arrival");
    if (requested) scheduleWithheldRetries(sock, key, "arrival");
  }
  const now = Date.now();
  if (requested && now - (withheldNoted.get(jid) || 0) > 3 * 60 * 1000) {
    withheldNoted.set(jid, now);
    try {
      const own = numberFromJid(String(sock?.user?.id || ""));
      if (own) {
        sock.sendMessage(own + "@s.whatsapp.net", {
          text: "👀 A view-once from " + withheldWho(jid) + " arrived without content — WhatsApp now withholds view-onces from linked devices, and the phone almost never re-serves them. I asked once anyway; if nothing lands in the next minute, ask the sender to resend it now. (id …" + id.slice(-10) + ")"
        }).catch(() => {});
      }
    } catch { /* notes must never break processing */ }
  }
  if (restricted && now - (withheldNoted.get("r:" + jid) || 0) > 3 * 60 * 1000) {
    withheldNoted.set("r:" + jid, now);
    try {
      const own = numberFromJid(String(sock?.user?.id || ""));
      if (own) {
        sock.sendMessage(own + "@s.whatsapp.net", {
          text: "🔒 A message from " + withheldWho(jid) + " reached me as a notification only — that chat has Restricted chat (advanced privacy) on, so its content never travels to linked devices at all, view-once or not. Nothing can pull it: ask the sender to resend it as normal media or turn that setting off for your chat. (id …" + id.slice(-10) + ")"
        }).catch(() => {});
      }
    } catch { /* notes must never break processing */ }
  }
  return true;
}

export async function processMessage(deps, sock, msg) {
  // The auto-save hook sends through whichever socket processed the latest
  // message — always current, even across reconnects and child sessions.
  activeSock = sock;
  // Rescue content-withheld arrivals BEFORE the message-less early return
  // below — these used to vanish, taking the view-once with them.
  if (await handleWithheldArrival(sock, msg)) return;
  if (!msg?.message || !msg?.key?.remoteJid) return;
  const jid = String(msg.key.remoteJid);
  if (jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  // Remember every view-once the bot can legitimately see (its own chats and
  // the groups it is in) — the recovery command matches quoted copies back to
  // these by stanza id, because quotes arrive with the media metadata stripped.
  // Every other media arrival is remembered too: a reaction is explicit
  // intent, and the stash now catches media in ANY wrapper shape.
  const stashed = stashViewOnce(msg);
  const remembered = stashRememberMedia(msg);
  if (stashed || remembered) {
    // One quiet line per media arrival, so the service logs answer "did the
    // bot see it?" without ambiguity: the id, the chat, the kind, and whether
    // it landed as a real view-once or plain media.
    const tail = String(msg.key?.id || "").slice(-10);
    try {
      console.log("[" + appConfig.name + "] media arrived: id=…" + tail + " chat=" + String(msg.key.remoteJid || "").slice(0, 24) + (stashed ? " kind=view-once" : " kind=media"));
    } catch { /* logging must never break processing */ }
  }

  const id = String(msg.key.id || "");
  if (id) {
    if (deps.processed.has(id)) return;
    // Replay guard across restarts: an id the store still remembers (last
    // 30 minutes) was already handled by a previous run — never run it again.
    if (sawRecentId(deps.store, id)) {
      deps.processed.add(id);
      return;
    }
    noteRecentId(deps.store, id);
    scheduleRecentIdSave(deps.store);
    deps.processed.add(id);
    if (deps.processed.size > MAX_PROCESSED_IDS) {
      const oldest = deps.processed.values().next().value;
      deps.processed.delete(oldest);
    }
  }

  // v1.4.46: the capture arms ONE fallback note. If the auto-save lands the
  // media in the owner's chat within seconds, the note is cancelled — silence
  // is the success signal. Reactions and Ggs keep working on top either way.
  if (stashed) scheduleViewOnceArrival(sock, msg);

  // Reaction-save first: reactions carry no text, so they would otherwise
  // die silently at the text gate below.
  if (await handleReactionSave(deps, sock, msg)) return;

  const text = messageText(msg.message);
  if (!text) return;

  const ctx = createContext({ sock, msg, config: appConfig, store: deps.store, memory: deps.memory, sessions: deps.sessions || null });
  ctx.commands = deps.commands || [];
  if (!ctx.isOwner && deps.store.get("banned", []).includes(ctx.senderNumber)) return;

  // The owner's own outgoing texts mark him as ACTIVE in this chat. While he
  // is around, the receptionist stays completely silent — no answering his
  // friends on his behalf while he is right there typing.
  if (msg.key.fromMe && deps.ownerActivity) {
    deps.ownerActivity.set(jid, Date.now());
    if (deps.ownerActivity.size > 400) {
      deps.ownerActivity.delete(deps.ownerActivity.keys().next().value);
    }
  }

  // Pause gate. The hard pause (flags.js) never even starts the socket, so
  // this branch handles the soft pause: she stays connected but ignores
  // everything except the owner asking her to resume.
  if (deps.store.get("pausedOn", false)) {
    const parsedEarly = resolveCommandInput(text, appConfig.prefix);
    const wantsResume = ctx.isOwner && parsedEarly && ["resume", "unpause"].includes(parsedEarly.name);
    if (!wantsResume) return;
  }

  const restricted = !allowedSender(ctx);

  if (ctx.isGroup) {
    const antilink = deps.store.get(ANTILINK_ON + ":" + jid, false);
    if (antilink && matchLink(text) && !ctx.isOwner && !(await ctx.isAdmin())) {
      const deleted = await ctx.deleteMessage();
      const warnings = deps.store.get("warns:" + jid, {});
      const list = warnings[ctx.senderNumber] || [];
      list.push({ at: Date.now(), reason: "posted a link" });
      warnings[ctx.senderNumber] = list;
      deps.store.set("warns:" + jid, warnings);
      const count = list.length;
      await ctx.reply(
        (deleted ? "Removed that message — " : "") +
        ctx.pushName + ", links are not allowed here. That is warning " + count + " of 3." +
        (count >= 3 ? "\nThat is enough — next step is a removal." : "")
      );
      if (count >= 3 && (await ctx.isBotAdmin())) {
        try {
          await ctx.sock.groupParticipantsUpdate(ctx.jid, [ctx.sender], "remove");
          deps.store.set("warns:" + jid, {});
        } catch {
          /* removal requires the bot to be admin */
        }
      }
      return;
    }
  }

  // Bare words first (no dot), then the dotted form — either door runs the
  // same command.
  const parsed = resolveCommandInput(text, appConfig.prefix) ||
    resolveBareCommand(text, ctx.isGroup);
  // The access gate now applies only to everything OUTSIDE the media set —
  // see MEDIA_COMMANDS above for why.
  if (restricted && (!parsed || !MEDIA_COMMANDS.has(parsed.name.toLowerCase()))) return;
  if (parsed) {
    const command = deps.lookup.get(parsed.name);
    if (command) {
      ctx.commandName = command.name;
      ctx.args = parsed.args;
      await ctx.react("⚡"); // quick visible ack that the command was received
      try {
        await command.run(ctx);
      } catch (error) {
        const message = String(error?.message || "Something went wrong.");
        await ctx.reply("Hmm, that did not work — " + message.charAt(0).toLowerCase() + message.slice(1));
      }
      return;
    }
    if (!ctx.isGroup) {
      // The "unknown command" hint is for the owner's own chat with the bot.
      // A "..." or ".5k" typed to a friend is conversation, not a command
      // session — she used to answer that into the friend's chat.
      if (msg.key.fromMe && !isSelfChat(sock, jid)) return;
      await ctx.reply(
        "I do not know that command yet. " + appConfig.prefix + "menu shows everything I understand."
      );
      return;
    }
    return;
  }

  if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) {
    if (await handleLink(ctx, text)) return;
    // The amebo fix: the owner's outgoing texts to other people used to be
    // treated as prompts and she would chat over him. Only the deliberate
    // "Message yourself" chat with the bot still gets the full assistant.
    if (msg.key.fromMe && !isSelfChat(sock, jid)) return;
    if (ctx.isOwner) {
      await sendAIReply(ctx, text);
      return;
    }
    // Everyone else gets the receptionist, not a conversation.
    await sendReceptionistReply(deps, ctx, text);
    return;
  }

  if (ctx.isGroup) {
    // The owner's own links are fetched even when she would not chat here.
    if (ctx.isOwner && matchLink(text)) {
      const handled = await handleLink(ctx, text);
      if (handled) return;
    }
    // Groups: she speaks only when mentioned. The owner's ordinary group chat
    // is never treated as a prompt — that is how she used to talk over him.
    if (isBotMention(ctx, msg)) {
      if (!ctx.isOwner) {
        // .accessmode private (the default) keeps the receptionist between
        // group members and the AI. .accessmode public opens the AI itself:
        // a group member's mention gets answered by the same Puter flagships
        // the owner uses, and the boxed .menu/.help list is theirs to pull.
        if (deps.store.get("accessmode", "private") !== "public") {
          await sendReceptionistReply(deps, ctx, text.replace(/@\S+/g, " ").trim() || "Hello!");
          return;
        }
      }
      const cleaned = text.replace(/@\S+/g, " ").replace(appConfig.prefix + "\\S+", "").trim() || "Hello!";
      const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
      const quotedContent = quoted ? messageText(quoted) : "";
      const composed = quotedContent ? quotedContent + "\n\n" + cleaned : cleaned;
      await sendAIReply(ctx, composed.slice(0, 3000), { silentOnCooldown: true });
      return;
    }
  }
}

export class DamzDBot {
  constructor({ commands, lookup, memory, store, sessions = null }) {
    this.commands = commands;
    this.lookup = lookup;
    this.memory = memory;
    this.store = store;
    this.sessions = sessions;
    this.processed = new Set();
    this.ownerActivity = new Map(); // chat jid -> last time the owner texted there
    this.sock = null;
    this.connected = false;
    this.pairingCode = null;
    this.pairingCodeAt = null;
    this.pairingSock = null;
    this.pairingCodeTarget = null;
    this.pendingPairing = null;   // a human asked for a code and the request was cut short — the next QR delivers it, once
    this.lastHandshakeAt = null;  // last time WhatsApp completed the handshake (a QR arrived) — visible proof the throttle lifted
    this.autoPairingDone = false; // child sessions ask for their first code on the first QR, exactly once per boot
    this.startedAt = Date.now();
    this.stopped = false;
    this.introSentAt = null;   // last connect-note time — the note repeats on every reconnect, throttled to one a minute
    this.pairingWasFresh = false;
    this.pairingTarget = null;   // the number the current code is for (manual input can change it)
    this.qrString = null;
    this.qrDataUrl = null;
    this.qrAt = null;
    this.lastManualPairingAt = 0;
    this.qrMode = PAIRING_QR_DEFAULT; // "scan the QR" mode pauses background pairing codes
    this.resetting = false;   // a full reset from the dashboard is in progress
    this.authState = null;    // saved so mode switches can re-trigger pairing
    this.sessionBackup = null; // MongoDB session backup (created in start())
    this.backupTimer = null;
    this.pairingLog = [];
    this.pairingHeartbeatTimer = null; // announces "handshake accepted" to the dashboard log once WhatsApp answers again
    this.socketWatchdogTimer = null; // restarts the socket when the retry chain dies silently — v1.4.54
    this.resting = false;     // v1.4.55: stopped knocking on purpose — only a human tap wakes her
    this.graceTimer = null;   // v1.4.55: the 30-min "nobody paired" window after a handshake
    this.lastSocketAttemptAt = null; // last time start() actually knocked on WhatsApp's door
    // v1.4.71: the socket whose handshake WhatsApp actually accepted (a QR
    // arrived on it). A pairing code requested on a socket BEFORE its QR is
    // born dead — the v1.4.53 field note proved it ("requesting earlier than
    // the QR yields codes WhatsApp rejects with 'check if the code is
    // correct'") — but only the AUTO path waited; the manual Get code / New
    // code buttons fired into whatever socket object existed, mid-handshake
    // or mid-recycle, and handed the owner a corpse displayed as fresh.
    this.handshakeSock = null;
    // v1.4.71: timestamps of genuinely NEW code requests. Three in ten
    // minutes without a successful pairing is the rapid-attempt pattern
    // WhatsApp answers with more dead codes — the bot now rests on the
    // owner's behalf instead of burning the daily new-device quota.
    this.pairingIssueTimes = [];
    // v1.4.73: the one-time number/QR guidance (see issueCode) — reset when a
    // pairing actually lands so a future failure streak says it again.
    this.pairingHelpLogged = false;
    this.logger = pino({ level: appConfig.logLevel });
  }

  // Rolling diagnostics window shown on the dashboard — the owner sees exactly
  // what WhatsApp answered (code issued, refused, socket cycled) without logs.
  // v1.4.51: a 405 refusal loop used to flood all eight slots with the same
  // line every few seconds, pushing every useful entry out — identical events
  // inside one minute collapse into the newest one.
  logPairing(event) {
    const text = String(event).slice(0, 140);
    const last = this.pairingLog[this.pairingLog.length - 1];
    if (last && last.event === text && Date.now() - last.at < 60000) {
      last.at = Date.now();
      return;
    }
    this.pairingLog.push({ at: Date.now(), event: text });
    if (this.pairingLog.length > 8) this.pairingLog.shift();
  }

  // v1.4.68: the backup's save outcomes surface in the pairing log. The owner
  // spent weeks re-pairing on every deploy without ever seeing WHY — the
  // Mongo writes failed silently and nothing on the dashboard ever said so.
  // One line per state change (first success of this boot, first failure, and
  // recovery after a failure), never a line per save.
  noteBackupSave(event) {
    if (event?.ok) {
      if (this.backupSaveLogged) return;
      this.backupSaveLogged = true;
      this.logPairing("session saved to MongoDB (" + Math.round((event.bytes || 0) / 1024) + " KB) — deploys reconnect now, no re-scan");
    } else if (!this.backupFailLogged) {
      this.backupFailLogged = true;
      this.backupSaveLogged = false; // a later recovery may log again
      this.logPairing("session save FAILED: " + String(event?.reason || "unknown").slice(0, 90) + " — deploys will re-pair while saves fail (Atlas network access / MONGODB_URI)");
    }
  }

  // One canonical way to ask WhatsApp for a pairing code: the fixed env code
  // when configured, otherwise the stock random 8-digit one. Every caller goes
  // through here so the dashboard state (code, age, log) updates in one place.
  // v1.4.71: options.force — an explicit human tap (Get code / New code)
  // after WhatsApp already refused the old code. The v1.4.50 latch exists to
  // protect a registration the phone is TYPING against from background
  // re-requests; a code the phone REJECTED is already dead server-side, and
  // re-serving it as "fresh" for another two minutes is exactly the
  // 'check if the code is correct' loop the owner was stuck in. Forced taps
  // now get a genuinely NEW code (with a 12s anti-double-tap guard), while
  // the auto path keeps the full latch.
  async issueCode(sock, number, options = {}) {
    const force = !!options.force;
    // Single choke point: whatever number comes in — env fallback, dashboard
    // box, refresh button — it goes out international, never local format.
    const target = normalizePairingNumber(number);
    const now = Date.now();
    // v1.4.71: the rapid-attempt rest. WhatsApp answers hammered pairing
    // with more dead codes, and every extra attempt digs the hole deeper
    // (the daily new-device quota burns too). Three fresh codes in ten
    // minutes without a successful link = the bot stops asking for ten
    // quiet minutes and says so honestly. Cleared the moment a pairing
    // actually lands (connection open).
    this.pairingIssueTimes = this.pairingIssueTimes.filter(at => now - at < 600000);
    if (this.pairingIssueTimes.length >= 3) {
      const restMs = 600000 - (now - this.pairingIssueTimes[0]);
      const restMin = Math.max(1, Math.ceil(restMs / 60000));
      const message = "pairing rest — " + this.pairingIssueTimes.length + " codes in 10 minutes, WhatsApp needs quiet before the next one. Wait ~" + restMin + " minute(s), then tap Get code ONCE and type it within 30 seconds";
      this.logPairing(message);
      const cooldownError = new Error(message);
      cooldownError.cooldown = true;
      throw cooldownError;
    }
    const liveAge = now - (this.pairingCodeAt || 0);
    // THE V1.4.50 FIX — one live code per socket for the AUTO path. Every new
    // requestPairingCode call kills the pending registration the phone is
    // showing (the field note from the old refresh loop proved it: "a
    // re-request fired while the phone was showing 'Logging in…' kills the
    // pending registration"). The QR recycles every ~20s and the auto-trigger
    // re-requested on each cycle — every 15s right after a manual request —
    // so a freshly delivered code was dead before the user finished typing
    // it, and the phone answered "check if the code is correct". The latch
    // stays for that background path; forced human taps bypass it.
    if (!force && this.pairingCode && this.pairingSock === sock && this.pairingCodeTarget === target && liveAge < 150000) {
      this.logPairing("code still live (" + Math.floor(liveAge / 1000) + "s) — re-served, NOT re-requested");
      return this.pairingCode;
    }
    // Even a forced tap waits out 12s — a double-tap is still a re-request
    // into a registration the phone may be typing against right now.
    if (force && this.pairingCode && this.pairingSock === sock && this.pairingCodeTarget === target && liveAge < 12000) {
      this.logPairing("code just issued (" + Math.floor(liveAge / 1000) + "s old) — still on screen, not re-requested");
      return this.pairingCode;
    }
    const ask = async () => {
      if (CUSTOM_PAIRING) {
        try {
          const custom = await sock.requestPairingCode(target, CUSTOM_PAIRING);
          if (custom) return custom;
        } catch { /* some servers refuse custom codes — fall back */ }
      }
      return sock.requestPairingCode(target);
    };
    // A dying socket sometimes never answers — never leave the dashboard
    // button hanging on "Asking…" longer than 20 seconds.
    const code = await Promise.race([
      ask(),
      sleep(20000).then(() => { throw new Error("WhatsApp did not answer in time — try again"); })
    ]);
    this.pairingCode = code;
    this.pairingCodeAt = Date.now();
    this.pairingSock = sock;
    this.pairingCodeTarget = target;
    this.lastPairingIssueAt = Date.now();
    this.pairingIssueTimes.push(Date.now());
    this.logPairing("code " + code + " issued for +" + target + (CUSTOM_PAIRING ? " (fixed)" : ""));
    // v1.4.73: two fresh codes in a row that the phone refuses at entry is
    // NOT a freshness problem anymore — the server accepts the hello (it
    // would surface here otherwise) and the code is seconds old. What refuses
    // then is the phone-side check: the number the code is bound to is not
    // the WhatsApp account on that phone, or its linked-devices list is full
    // (4 companions max — weeks of re-pairings can leave stale entries), or
    // the account is pairing-throttled from earlier attempts. Say it ONCE,
    // concretely, before the owner burns the third code on the same loop.
    if (this.pairingIssueTimes.length >= 2 && !this.pairingHelpLogged && !this.connected) {
      this.pairingHelpLogged = true;
      this.logPairing("2 codes refused — is +" + target + " the account on the phone (Settings→profile)? Linked devices full (4 max)? Or scan the QR instead");
    }
    return code;
  }

  // v1.4.71: wait until the CURRENT socket has completed its handshake (a QR
  // arrived on it). Codes requested earlier are born dead — the auto path has
  // respected this since v1.4.53; the manual buttons now do too.
  async waitForHandshake(ms) {
    const deadline = Date.now() + (ms || 15000);
    while (Date.now() < deadline && !this.stopped && !this.connected) {
      if (this.handshakeSock && this.handshakeSock === this.sock) return true;
      await sleep(400);
    }
    return this.connected || Boolean(this.handshakeSock && this.handshakeSock === this.sock);
  }

  status() {
    return {
      name: appConfig.name,
      ownerName: appConfig.ownerName,
      connected: this.connected,
      // v1.4.53: a code older than the real validity window is DEAD — serving
      // it as "the pairing code" made the owner type a corpse and hear "check
      // if the code is correct". v1.4.71: WhatsApp codes are truly live about
      // a minute, so the dashboard serves them for 75s — not the 150s latch
      // (which stays only to stop BACKGROUND re-requests from killing a
      // registration mid-typing). The big box can only ever show a code that
      // is actually live.
      pairingCode: (this.pairingCode && Date.now() - (this.pairingCodeAt || 0) < 75000) ? this.pairingCode : null,
      pairingCodeExpired: !!this.pairingCode && Date.now() - (this.pairingCodeAt || 0) >= 75000,
      pairingCodeAgeSeconds: this.pairingCode ? Math.floor((Date.now() - (this.pairingCodeAt || Date.now())) / 1000) : null,
      // Seconds since WhatsApp last completed the handshake (a QR arrived).
      // Fresh value while unpaired = the 405 new-device throttle has lifted.
      handshakeSecondsAgo: this.lastHandshakeAt ? Math.floor((Date.now() - this.lastHandshakeAt) / 1000) : null,
      // Seconds since the bot last knocked on WhatsApp's door. Large while
      // unpaired = the retry chain died; the v1.4.54 watchdog recycles it
      // within ten minutes.
      lastAttemptSecondsAgo: this.lastSocketAttemptAt ? Math.floor((Date.now() - this.lastSocketAttemptAt) / 1000) : null,
      // v1.4.55: true = deliberately silent after an unattended handshake;
      // only a dashboard tap (Get code / New code / Start over) wakes her.
      resting: !!this.resting,
      pairingNumber: this.connected ? null : (this.pairingTarget || appConfig.ownerNumbers[0] || null),
      number: this.connected ? numberFromJid(this.sock?.user?.id || "") || null : null,
      qr: (!this.connected && this.qrDataUrl && this.qrAt && Date.now() - this.qrAt <= 65000) ? this.qrDataUrl : null,
      qrAgeSeconds: (!this.connected && this.qrAt) ? Math.floor((Date.now() - this.qrAt) / 1000) : null,
      qrMode: !!this.qrMode,
      resetting: !!this.resetting,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      bootedAt: this.startedAt,
      commands: this.commands.length,
      accessMode: appConfig.accessMode,
      aiBrain: hasAIBrain(),
      paused: Boolean(HARD_PAUSED || this.store?.get?.("pausedOn", false)),
      pauseNote: HARD_PAUSED ? PAUSE_NOTE : (this.store?.get?.("pausedOn", false) ? "Paused with .pause — .resume wakes me up." : null),
      appVersion: APP_VERSION,
      lib: "baileys " + LIB_VERSION,
      pairingLog: this.pairingLog
    };
  }

  async start() {
    // Hard pause from the repo: keep the web dashboard alive but never touch
    // WhatsApp. This is how the owner silences her without Render access.
    if (HARD_PAUSED) {
      this.logPairing("hard pause — WhatsApp stays offline (switch in src/flags.js)");
      console.log("[" + appConfig.name + "] hard-paused from the code — not connecting to WhatsApp. Flip HARD_PAUSED in src/flags.js to bring her back.");
      return null;
    }
    // v1.4.55: rest mode — a deliberate stop after an unattended handshake.
    // Only a human action (Get code, New code, the scan switch, Start over)
    // clears resting, so nothing here may reconnect on its own.
    if (this.resting) {
      console.log("[" + appConfig.name + "] resting — the socket stays down until the dashboard asks for a code");
      return null;
    }
    // v1.4.54: mark that the bot knocked on WhatsApp's door right now — the
    // watchdog below reads this to notice a dead retry chain.
    this.lastSocketAttemptAt = Date.now();
    // v1.4.53 heartbeat: the daily-watch job (and the owner) reads the
    // pairing log — but once the bot stops hammering WhatsApp there is
    // nothing left to push the old "socket recycled (405)" lines out of it.
    // While unpaired and WhatsApp is actually answering again (QRs cycling),
    // say so in the log every few minutes: the newest entry stops being a
    // refusal and both the watch and the site show real recovery.
    if (!this.pairingHeartbeatTimer) {
      this.pairingHeartbeatTimer = setInterval(() => {
        if (this.stopped || this.connected || this.qrMode || this.resetting) return;
        const freshHandshake = this.lastHandshakeAt && Date.now() - this.lastHandshakeAt < 900000;
        const last = this.pairingLog[this.pairingLog.length - 1];
        const staleNews = !last || String(last.event || "").includes("405") || Date.now() - last.at >= 900000;
        if (freshHandshake && staleNews) {
          this.logPairing("handshake accepted — WhatsApp is answering again; tap Get code on the dashboard to pair");
        }
      }, 300000);
      if (this.pairingHeartbeatTimer.unref) this.pairingHeartbeatTimer.unref();
    }
    // v1.4.54 watchdog: the close-handler retry chain dies silently if a
    // start() ever hangs before the socket's handlers are registered —
    // exactly the 24 Dec stall (last knock 18:00 UTC, then three hours of
    // nothing while the dashboard looked alive). Every 60s make sure the
    // bot really knocked recently; if not, recycle the socket the way
    // fullReset does and knock again.
    if (!this.socketWatchdogTimer) {
      this.socketWatchdogTimer = setInterval(() => {
        if (HARD_PAUSED || this.stopped || this.connected || this.resetting || this.resting) return;
        const since = Date.now() - (this.lastSocketAttemptAt || 0);
        if (since <= 600000) return;
        const minutes = Math.round(since / 60000);
        this.logPairing("watchdog: no attempt for " + minutes + " min — recycling the stuck socket");
        console.log("[" + appConfig.name + "] watchdog: no attempt for " + minutes + " min — recycling the stuck socket");
        this.resetting = true; // the dead socket's close handler must not schedule a second restart
        try { this.sock?.end(new Error("watchdog recycled a stuck socket")); } catch { /* already gone */ }
        setTimeout(() => {
          this.resetting = false;
          if (!this.stopped) this.start().catch(error => console.error(error?.message));
        }, 3000);
      }, 60000);
      if (this.socketWatchdogTimer.unref) this.socketWatchdogTimer.unref();
    }
    const sessionDirectory = path.resolve(appConfig.sessionDirectory);
    // Session backup (MongoDB via MONGODB_URI — Atlas M0 is free forever):
    // deploys reconnect instead of forcing a fresh pairing on Render's
    // ephemeral disk, which is exactly what kept wiping the login after
    // every push. No URI → clean no-op, the boot is never blocked.
    //
    // v1.4.49: the owner lost access to the Render env panel, so the Atlas
    // URI now ships as a BUILT-IN FALLBACK — the session backup works with
    // no configuration at all. The env var still wins whenever it is set
    // again (MONGODB_URI first, then MONGO_URL), so nothing is lost.
    if (!this.sessionBackup) {
      try {
        const { createSessionBackup } = await import("./session-backup.js");
        this.sessionBackup = createSessionBackup({
          sessionDirectory,
          mongoUri: String(process.env.MONGODB_URI || process.env.MONGO_URL || BUILTIN_MONGO_URI),
          companionClass: COMPANION_CLASS,
          onSave: event => this.noteBackupSave(event),
          logger: this.logger
        });
      } catch { // backup must never block a boot
        this.sessionBackup = { enabled: false, restoreIfMissing: async () => {}, scheduleSave() {}, flush: async () => {} };
      }
    }
    // Restore the backed-up session BEFORE Baileys touches the directory —
    // useMultiFileAuthState writes a fresh creds.json that would otherwise
    // mask the backup.
    if (this.sessionBackup.enabled) {
      try {
        const outcome = await this.sessionBackup.restoreIfMissing();
        // v1.4.58: the pairing log is the owner's only window into boot —
        // Render's console is invisible to them. Say what the restore did:
        // "no-backup-in-mongo" means the save never ran or the cluster is
        // unreachable from Render (Atlas network access), "restored" means
        // the pairing survives this boot without a scan.
        this.logPairing("session restore: " + String(outcome || "skipped"));
      } catch (error) {
        this.logPairing("session restore failed: " + String(error?.message || error).slice(0, 120));
      }
    }
    const { state, saveCreds } = await useMultiFileAuthState(sessionDirectory);
    let version;
    try {
      // fetchLatestWaWebVersion is known to hang on some networks — never let
      // it block the boot for more than a few seconds.
      const fetched = await Promise.race([
        fetchLatestWaWebVersion().catch(() => null),
        sleep(6000).then(() => null)
      ]);
      if (Array.isArray(fetched?.version)) version = fetched.version;
    } catch {
      version = undefined;
    }

    const sock = makeWASocket({
      version,
      auth: state,
      // v1.4.67: android = phone-class companion (browser[1] === "Android" maps
      // to PlatformType.ANDROID_PHONE at registration) — the class WhatsApp
      // serves view-once content to. COMPANION_CLASS=web restores the old
      // ubuntu/web behavior for rollback.
      // v1.4.72: the same triplet used to leak "Android (Chrome)" + platform
      // id 9 into the pairing-code hello and WhatsApp refused every code; the
      // vendored patch now presents a standard desktop Chrome identity in
      // companion_hello (getPairingCodePlatform) while this class still rules
      // the registration — so pairing and view-once no longer fight.
      browser: COMPANION_CLASS === "web" ? Browsers.ubuntu("Chrome") : Browsers.android("Chrome"),
      logger: this.logger,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });
    this.sock = sock;
    this.authState = state;

    // The bot is a linked device on the owner's own account, so WhatsApp
    // re-delivers every message the account sends — including this bot's own
    // replies. Register everything we send as already-processed so an AI
    // reply can never trigger another reply (self-loop protection).
    const rawSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options) => {
      const sent = await rawSend(jid, content, options);
      const sentId = String(sent?.key?.id || "");
      if (sentId) this.processed.add(sentId);
      return sent;
    };

    sock.ev.on("creds.update", () => {
      saveCreds();
      // Every credentials change re-lands the session in MongoDB (debounced
      // inside the backup), and a 5-minute autosave covers a quiet session —
      // a crash or deploy can then never lose the pairing.
      this.sessionBackup?.scheduleSave();
    });
    if (this.sessionBackup?.enabled) {
      clearInterval(this.backupTimer);
      this.backupTimer = setInterval(() => {
        void this.sessionBackup.flush().catch(() => {});
      }, 300000);
      if (this.backupTimer.unref) this.backupTimer.unref();
    }
    registerCallHook(sock, this.store);

    sock.ev.on("connection.update", update => {
      const { connection, lastDisconnect } = update;
      // Keep the latest QR for the dashboard's scan-to-link fallback — that is
      // the pairing path the patched library's fix was confirmed for.
      if (update.qr) {
        this.connectRefusals = 0; // the handshake went through — throttle lifted
        this.qrString = String(update.qr);
        this.qrAt = Date.now();
        // v1.4.71: THIS socket's handshake is now WhatsApp-accepted — codes
        // requested on it are alive. Manual requests wait for this marker.
        this.handshakeSock = sock;
        QRCode.toDataURL(this.qrString, { margin: 2, width: 320 })
          .then(url => { if (this.qrString === String(update.qr)) this.qrDataUrl = url; })
          .catch(() => {});
      }
      // WhatsApp issues a fresh QR every ~20s while unregistered. A QR is the
      // one safe moment a pairing code can be requested: the handshake is
      // complete then. Requesting earlier (right after socket start) yields
      // codes that WhatsApp rejects with "check if the code is correct".
      //
      // v1.4.53 — THE AUTOMATIC CODE DELIVERY IS GONE. The old trigger asked
      // for a code on every QR cycle around the clock: codes were born and
      // died while nobody was looking, and the owner who opened the site ten
      // minutes later found a dead code she never saw — then had to wait for
      // the next surprise delivery. Now a code exists only while a human is
      // actually pairing: a dashboard button or a friend's Connect click sets
      // pendingPairing, and the next QR completes exactly that one request.
      // Nothing else fires here, ever.
      if (update.qr && !state.creds?.registered && !this.qrMode) {
        this.lastHandshakeAt = Date.now();
        this.armPairingGrace();
        // The latch in issueCode keeps one code per socket alive — while it
        // is young, skip everything so the socket stays completely alone
        // while the phone types the code in.
        if (this.pairingCode && this.pairingSock === sock && Date.now() - (this.pairingCodeAt || 0) < 150000) return;
        // Child sessions (friend WhatsApps spawned from the dashboard) may ask
        // for their first code on the first QR — the friend just tapped
        // Connect, so a human is watching. Exactly once per boot.
        const autoFirst = process.env.PAIRING_AUTO_FIRST === "1" && !this.autoPairingDone;
        if (this.pendingPairing || autoFirst) {
          this.pendingPairing = null;
          this.autoPairingDone = true;
          this.lastPairingIssueAt = Date.now();
          this.pairingGeneration = (this.pairingGeneration || 0) + 1;
          const generation = this.pairingGeneration;
          // Fire and forget: a newer QR or socket supersedes stale requests
          // through the generation check, so retries never pile up.
          this.requestPairing(state, sock, generation).catch(() => {});
        }
      }
      if (connection === "open") {
        this.connected = true;
        this.disarmPairingGrace(); // v1.4.55: paired — the rest window is moot
        this.pairingCode = null;
        this.pairingCodeAt = null;
        this.pairingSock = null;
        this.pairingCodeTarget = null;
        this.pendingPairing = null;
        this.pairingTarget = null;
        // v1.4.71: the pairing landed — the rapid-attempt rest window is over.
        this.pairingIssueTimes = [];
        this.pairingHelpLogged = false; // v1.4.73: guidance can fire again next time it is true
        this.handshakeSock = null;
        this.qrString = null;
        this.qrDataUrl = null;
        this.qrAt = null;
        const ownNumber = numberFromJid(sock.user?.id || "");
        if (ownNumber) addRuntimeOwner(ownNumber);
        // Stamp the companion class into the session directory: the backup
        // tars it along, and future boots read it to decide whether a stored
        // session may be restored (the class gate in session-backup.js).
        try { writeCompanionClass(sessionDirectory, COMPANION_CLASS); } catch { /* best-effort */ }
        this.logPairing("companion class: " + COMPANION_CLASS +
          (COMPANION_CLASS === "android" ? " (phone-class — view-onces arrive with content)" : " (web-class — view-onces withheld)"));
        // v1.4.68: the pairing must land in MongoDB within seconds, not on
        // the 30s debounce or the 5-minute autosave — a deploy or crash
        // inside that window used to eat a fresh pairing and force another
        // scan, and WhatsApp caps new-device linkings per day. creds.json is
        // written by saveCreds on creds.update; six seconds is safely after.
        setTimeout(() => {
          void this.sessionBackup?.flush?.();
        }, 6000);
        console.log("[" + appConfig.name + "] connected as " + (sock.user?.id || "unknown"));
        // Every stable connection announces: the picture goes first, then the
        // connect note as ONE unbroken message, straight to the owner's own
        // chat — on every reconnect, not just the first start. A short
        // cooldown keeps a rapid socket-recycle loop from flooding the chat:
        // at most one note a minute, and the first connect always announces.
        const nowMs = Date.now();
        if (ownNumber && (!this.introSentAt || nowMs - this.introSentAt >= 60000)) {
          this.introSentAt = nowMs;
          // One message: the picture with the greeting as its caption — the
          // split text-then-image send read like two different bots. The
          // picture must never hold the note hostage, and neither may a
          // scoping slip: v1.4.32 shipped this block referencing an ownJid
          // that did not exist in this scope, so every greeting since has
          // died in a swallowed ReferenceError and the owner simply stopped
          // hearing the bot come online. The target is now computed here,
          // the picture races an 8s timer with a text-only fallback, the
          // send retries once, and every outcome lands in the service logs.
          const note = connectNote(appConfig);
          const ownChatJid = ownNumber + "@s.whatsapp.net";
          const sendNote = async () => {
            const picture = await Promise.race([
              botImageMedia(appConfig),
              new Promise(resolve => setTimeout(() => resolve(null), 8000))
            ]);
            return picture
              ? sock.sendMessage(ownChatJid, { ...picture, caption: note })
              : sock.sendMessage(ownChatJid, { text: note });
          };
          sendNote()
            .then(() => console.log("[" + appConfig.name + "] connect note delivered to the owner's chat"))
            .catch(() => sleep(2500).then(() => sendNote())
              .then(() => console.log("[" + appConfig.name + "] connect note delivered on retry"))
              .catch(async error => {
                console.error("[" + appConfig.name + "] connect note failed twice (" + (error?.message || error) + ") — trying text-only...");
                try {
                  await sock.sendMessage(ownChatJid, { text: note });
                  console.log("[" + appConfig.name + "] connect note delivered text-only (the picture was the problem)");
                } catch (error2) {
                  console.error("[" + appConfig.name + "] connect note failed text-only too:", error2?.message || error2);
                }
              }));
        } else if (ownNumber) {
          console.log("[" + appConfig.name + "] connect note skipped (cooldown)");
        }
      } else if (connection === "close") {
        this.connected = false;
        // A closed socket invalidates the QR shown on the dashboard — never
        // let the owner scan a dead one. Its handshake marker dies with it:
        // the next manual code request must wait for the fresh QR (v1.4.71).
        this.qrString = null;
        this.qrDataUrl = null;
        this.qrAt = null;
        if (this.handshakeSock === sock) this.handshakeSock = null;
        const code = Number(
          lastDisconnect?.error?.output?.statusCode ||
          lastDisconnect?.error?.data?.statusCode ||
          0
        );
        // The raw message is included because it is how WhatsApp says things
        // like "rate-limit exceeded" — visible in the pairing log.
        const raw = String(lastDisconnect?.error?.message || "").slice(0, 60);
        // 428/515 recycles are normal while pairing — do not scare the owner.
        this.logPairing(
          code === DisconnectReason.loggedOut || code === 401
            ? "session rejected (" + code + ") " + raw
            : "socket recycled (" + code + ") " + raw
        );
        if (this.stopped || this.resetting || this.resting) return;
        if (code === DisconnectReason.loggedOut || code === 401) {
          // Usually an expired pairing code was used — wipe and re-pair cleanly.
          this.pairRecoveries = (this.pairRecoveries || 0) + 1;
          if (this.pairRecoveries <= 5) {
            console.error("[" + appConfig.name + "] session was rejected (expired code?). Wiping it and issuing a fresh pairing code...");
            this.logPairing("session rejected — wiped, starting a clean pairing");
            try { fs.rmSync(path.resolve(appConfig.sessionDirectory), { recursive: true, force: true }); } catch { /* nothing to wipe */ }
            setTimeout(() => {
              if (!this.stopped) this.start().catch(error => console.error(error?.message));
            }, 4000);
          } else {
            console.error("[" + appConfig.name + "] too many rejected pairings — auto-pairing paused. The dashboard's 'Start completely over' button restarts it safely.");
            this.logPairing("auto-pairing paused after repeated rejections — tap Start completely over");
          }
          return;
        }
        // v1.4.51: when WhatsApp refuses the handshake itself — the 405
        // Connection Failure seen on 23 Dec after the pairing storm burned
        // the daily new-device quota — retrying every few seconds keeps the
        // throttle hot and the pairing log flooded. Back off instead: 20s,
        // then ×1.5 per consecutive refusal, capped at 5 minutes. Any
        // progress (a QR arriving or connection open) resets the counter.
        const refused = code === 405;
        // v1.4.53: a refused handshake also cancels any pending button
        // request — retrying it forever while nobody watches is exactly the
        // throttle-feeding loop this release removes. The owner taps again.
        if (refused && this.pendingPairing) {
          this.pendingPairing = null;
          this.logPairing("WhatsApp refused the handshake — tap Get code again in a minute");
        }
        this.connectRefusals = refused ? (this.connectRefusals || 0) + 1 : 0;
        const delay = refused
          ? Math.min(300000, Math.round(20000 * Math.pow(1.5, Math.min(this.connectRefusals - 1, 12))))
          : Math.min(30000, 2000 * (1 + Math.random() * 2));
        console.log("[" + appConfig.name + "] reconnecting in " + Math.round(delay / 1000) + "s...");
        setTimeout(() => {
          if (!this.stopped) this.start().catch(error => console.error(error?.message));
        }, delay);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      // "notify" = live traffic. "append" = history WhatsApp replays on
      // reconnect — messages that arrived while the bot was offline. Those
      // replays used to be dropped outright, so the view-once stash never
      // learned them and a later reaction said "I never received that
      // message". The replay must fill the passive caches (view-once stash,
      // anti-delete snapshot) but never speak: no replies, no commands, no
      // side effects.
      const live = type === "notify";
      if (!live && type !== "append") return;
      // One line per upsert event so the logs answer "did the bot even see
      // traffic?" — after the Baileys view-once-resend patch, a re-served
      // view-once lands here as a normal notify and this line proves it.
      try {
        const first = messages?.[0]?.key?.id ? " …" + String(messages[0].key.id).slice(-8) : "";
        console.log("[" + appConfig.name + "] upsert type=" + type + " count=" + (messages?.length || 0) + first);
      } catch { /* never break processing */ }
      const softPaused = this.store.get("pausedOn", false);
      for (const msg of messages) {
        try {
          if (!live) {
            // History replays carry content-withheld stubs too — messages
            // that arrived while the bot was unpaired. Rescue them the same
            // way (cache + bounded resend request), still never speaking.
            if (await handleWithheldArrival(sock, msg)) continue;
            stashViewOnce(msg);
            stashRememberMedia(msg);
            await recordActivity(sock, msg);
            continue;
          }
          if (softPaused) {
            // While paused: keep the statistics alive silently (no reactions,
            // no auto-typing, no anti-delete pings) and let processMessage's
            // pause gate decide whether the owner's .resume gets through.
            await recordActivity(sock, msg);
          } else {
            await runSideEffects(sock, { store: this.store }, msg);
          }
          await processMessage({
            processed: this.processed,
            ownerActivity: this.ownerActivity,
            store: this.store,
            memory: this.memory,
            lookup: this.lookup,
            commands: this.commands,
            sessions: this.sessions
          }, sock, msg);
        } catch (error) {
          console.error("[" + appConfig.name + "] message error:", error?.message);
        }
      }
    });

    sock.ev.on("group-participants.update", async ({ id, action, participants }) => {
      try {
        const jid = String(id || "");
        if (!jid.endsWith("@g.us")) return;
        // Members can arrive as privacy LIDs — greet them by their real number
        // when WhatsApp's mapping knows it, never by raw LID digits.
        const names = [];
        const mentions = [];
        for (const participant of participants) {
          const jidEntry = typeof participant === "string" ? participant : String(participant?.id || "");
          const resolved = await resolveJidNumber(sock, jidEntry);
          if (resolved) {
            names.push("@" + resolved.number);
            mentions.push(resolved.jid);
          }
        }
        const greet = names.length ? names.join(" ") : "everyone";
        const extra = names.length ? { mentions } : {};
        if (action === "add" && this.store.get(WELCOME_ON + ":" + jid, false)) {
          await sock.sendMessage(jid, { text: "Welcome " + greet + ". Glad to have you here. 😊", ...extra });
        } else if (action === "remove" && this.store.get(GOODBYE_ON + ":" + jid, false)) {
          await sock.sendMessage(jid, { text: "Take care, " + greet + ". 👋", ...extra });
        }
      } catch (error) {
        console.error("[" + appConfig.name + "] greeting error:", error?.message);
      }
    });

    this.pairingWasFresh = !state.creds?.registered;
    return sock;
  }

  async requestPairing(state, sock, generation) {
    const fallbackNumber = appConfig.ownerNumbers[0] || "";
    const target = () => this.pairingTarget || fallbackNumber;
    if (!target()) {
      console.error("[" + appConfig.name + "] no OWNER_NUMBER set — type a number in the dashboard's number box to pair that phone.");
      return;
    }
    const alive = () => !this.stopped && !this.connected && !state.creds?.registered && this.pairingGeneration === generation && this.sock === sock;
    await sleep(1200);
    if (!alive()) return;
    try {
      await this.issueCode(sock, target());
    } catch (error) {
      this.logPairing("code request refused: " + String(error?.message || error).slice(0, 90));
      console.error("[" + appConfig.name + "] pairing request failed:", error?.message);
      // One retry rides the next QR (pendingPairing). If WhatsApp refused the
      // handshake itself (405), the close handler drops the pending request —
      // a nobody-home retry loop must never feed the throttle.
      // v1.4.71: a cooldown refusal must NOT ride the next QR — the whole
      // point is quiet. The human taps again after the rest.
      if (!error?.cooldown && !this.connected && !this.stopped && !this.qrMode) {
        this.pendingPairing = { target: target() };
        this.logPairing("the request was cut short — one retry rides the next QR");
      }
      return; // no silent background re-fires anymore — the human taps again
    }
    if (!alive()) return;
    console.log("┌─────────────────────────────┐");
    console.log("│  Pair this code in WhatsApp │");
    console.log("│                             │");
    console.log("│        " + this.pairingCode + "          │");
    console.log("│                             │");
    console.log("│  WhatsApp → Linked devices  │");
    console.log("│  → Link with phone number   │");
    console.log("└─────────────────────────────┘");
    // Deliberately NO background re-requests here — and since v1.4.53 no
    // background re-requests anywhere: when this code dies, the next one is
    // born only when a human taps Get code / New code. The code is valid for
    // about a minute. A refresh loop used to live here and it was actively
    // harmful: a re-request fired while the phone was showing "Logging in…"
    // kills the pending registration, so the phone gives up and cancels the
    // login. After issuing a code this coroutine simply ends — the socket is
    // left completely alone so the phone can finish linking.
  }

  // v1.4.55 rest mode. An accepted handshake nobody uses still burns the
  // new-device quota — the QR keeps cycling all night while the owner
  // sleeps. So: when a QR arrives and no pairing happens within 30
  // minutes, stop knocking entirely and rest until a human acts. The
  // dashboard is the alarm clock — Get code, New code, the scan-QR switch
  // and Start completely over all wake her.
  armPairingGrace() {
    if (this.resting || this.connected || this.graceTimer) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.stopped || this.connected || this.resting) return;
      // A code in flight or freshly issued means a human IS pairing —
      // never kill a registration the phone is typing against. Extend instead.
      const codeFresh = this.pairingCode && Date.now() - (this.pairingCodeAt || 0) < 300000;
      if (codeFresh || this.pendingPairing) {
        this.armPairingGrace();
        return;
      }
      this.resting = true;
      this.logPairing("nobody paired — I stopped knocking so the quota rests with me. Tap Get code when you're back.");
      console.log("[" + appConfig.name + "] nobody paired within the window — resting until the dashboard asks for a code");
      this.resetting = true; // the dying socket's close handler must not schedule a restart
      try { this.sock?.end(new Error("resting — nobody paired")); } catch { /* already closed */ }
      setTimeout(() => { this.resetting = false; }, 3000);
    }, 30 * 60000);
    if (this.graceTimer.unref) this.graceTimer.unref();
  }

  disarmPairingGrace() {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  // The alarm clock: a resting socket comes back only when a human taps.
  // Bring the socket up and wait for the handshake (a QR) so a code request
  // lands on a live registration instead of a dead socket.
  async wakeForPairing() {
    if (!this.resting) return true;
    this.resting = false;
    this.logPairing("you're back — waking the socket for your pairing request");
    const wakeAt = Date.now();
    await this.start().catch(() => {});
    const deadline = wakeAt + 45000;
    while (Date.now() < deadline && !this.stopped) {
      if (this.connected) return true;
      if (this.lastHandshakeAt && this.lastHandshakeAt >= wakeAt) return true;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
  }

  // Dashboard number box: generate a pairing code for ANY phone number the
  // owner types. Private deploy — and a pairing code is useless to a stranger
  // without physical access to that phone, so no auth is needed here.
  async requestPairingForNumber(number) {
    const raw = String(number || "").replace(/\D/g, "");
    if (this.connected || this.stopped) return { ok: false, error: "already connected — no pairing needed" };
    const digits = normalizePairingNumber(raw);
    if (digits.length < 8 || digits.length > 15) return { ok: false, error: "type the full number, e.g. 2347087299884 (or local 07087299884)" };
    if (digits !== raw) this.logPairing("local number " + raw + " read as +" + digits);
    const now = Date.now();
    if (now - (this.lastManualPairingAt || 0) < 5000) return { ok: false, error: "one moment — try again in a few seconds" };
    this.lastManualPairingAt = now;
    if (this.qrMode) this.setQrMode(false, false); // asking for a code means code mode
    if (!(await this.wakeForPairing())) {
      this.pendingPairing = { target: digits };
      return { ok: false, pending: true, error: "waking up from rest — if no code appears within a minute, tap Get code once more." };
    }
    const sock = this.sock;
    if (!sock) return { ok: false, error: "still starting up — try again in a few seconds" };
    // Same number and the code was JUST issued (12s anti-double-tap)? Hand it
    // back instead of requesting again — an extra request kills the
    // registration the phone is typing against. Anything older is NOT handed
    // back anymore (v1.4.71): a code the phone already refused is dead, and
    // re-serving it as fresh was the 'check if the code is correct' loop.
    if (digits === (this.pairingTarget || appConfig.ownerNumbers[0] || "") && this.pairingCode) {
      const age = Date.now() - (this.pairingCodeAt || 0);
      if (age < 12000) return { ok: true, code: this.pairingCode, number: digits, age: Math.floor(age / 1000) };
    }
    // v1.4.71: the v1.4.53 field note — a code requested before the socket's
    // handshake completes is born dead ("check if the code is correct"). The
    // auto path has waited for the QR ever since; the manual path fired into
    // mid-handshake sockets instead. Wait up to 15s for the handshake; if it
    // never lands, ride the next QR like every other cut-short request.
    if (!(await this.waitForHandshake(15000))) {
      this.pendingPairing = { target: digits };
      return { ok: false, pending: true, error: "the handshake is still settling — your code lands with the next QR in a few seconds. If not, tap Get code once more." };
    }
    this.pairingTarget = digits;
    this.logPairing("dashboard asked for a code for +" + digits);
    try {
      const code = await this.issueCode(sock, digits, { force: true });
      console.log("[" + appConfig.name + "] pairing code for +" + digits + ": " + code);
      return { ok: true, code, number: digits };
    } catch (error) {
      if (error?.cooldown) {
        return { ok: false, error: error.message };
      }
      // Unpaired sockets recycle about once a minute; a request landing late
      // in that window gets "Connection Closed". One retry rides the next QR
      // (pendingPairing) — but never an endless background loop: a 405
      // refusal drops the request in the close handler, and the owner just
      // taps the button again while she is looking at the page.
      this.pendingPairing = { target: digits };
      this.logPairing("socket recycled mid-request — one retry rides the next QR");
      console.error("[" + appConfig.name + "] manual pairing request failed:", error?.message);
      try { sock.end(); } catch { /* already closing */ }
      return {
        ok: false,
        pending: true,
        error: "the socket was recycling — your code lands with the next QR in a few seconds. If the log below shows a refusal, tap Get code once more."
      };
    }
  }

  // Used by the dashboard's "New code" button: forces an immediate fresh
  // code on the live pairing socket instead of waiting for the next cycle.
  // v1.4.71: "fresh" now means FRESH. The old behavior re-served the current
  // code for 150s — so after WhatsApp refused a code with "check if the code
  // is correct", the owner tapped New code, got the SAME corpse back with a
  // reset countdown, typed it again, heard the same refusal. An explicit tap
  // is a human saying the code is dead: issue a genuinely new one (12s
  // anti-double-tap guard, cooldown rest, handshake wait included).
  async refreshPairingCode() {
    if (this.connected || this.stopped) return { ok: false, error: "already connected — no pairing needed" };
    if (this.qrMode) this.setQrMode(false, false);
    const phoneNumber = this.pairingTarget || appConfig.ownerNumbers[0] || "";
    if (!(await this.wakeForPairing())) {
      this.pendingPairing = { target: phoneNumber };
      return { ok: false, pending: true, error: "waking up from rest — a fresh code appears with the next QR. If not, tap New code again." };
    }
    const sock = this.sock;
    if (!sock || !phoneNumber) return { ok: false, error: "no active pairing socket" };
    // A code JUST issued (12s) is still the best one — re-requesting kills
    // the pending registration mid-typing. Hand it back with its real age.
    if (this.pairingCode && Date.now() - (this.pairingCodeAt || 0) < 12000) {
      return { ok: true, code: this.pairingCode, age: Math.floor((Date.now() - this.pairingCodeAt) / 1000) };
    }
    // v1.4.71: same handshake discipline as Get code — never ask on a socket
    // whose handshake WhatsApp has not accepted yet (dead code, every time).
    if (!(await this.waitForHandshake(15000))) {
      this.pendingPairing = { target: phoneNumber };
      return { ok: false, pending: true, error: "the handshake is still settling — a fresh code lands with the next QR in a few seconds. If not, tap New code once more." };
    }
    try {
      const code = await this.issueCode(sock, phoneNumber, { force: true });
      console.log("[" + appConfig.name + "] manual pairing code refresh: " + code);
      return { ok: true, code };
    } catch (error) {
      if (error?.cooldown) {
        return { ok: false, error: error.message };
      }
      this.pendingPairing = { target: phoneNumber };
      this.logPairing("socket recycled mid-refresh — one retry rides the next QR");
      try { sock.end(); } catch { /* already closing */ }
      return { ok: false, pending: true, error: "the socket was recycling — a fresh code appears with the next QR. If not, tap New code again." };
    }
  }

  // Dashboard switch: pause background pairing codes so a QR stays valid
  // long enough to be scanned. Switching back re-arms the code flow.
  setQrMode(on, trigger = true) {
    this.qrMode = !!on;
    if (this.resting) this.wakeForPairing().catch(() => {}); // v1.4.55: the switch is a human action — wake her
    if (this.qrMode) {
      this.logPairing("QR scan mode on — background codes paused, the QR stays valid");
      return { ok: true, qrMode: true };
    }
    this.logPairing("back to code mode — a fresh code comes with the next QR");
    if (trigger && !this.connected && !this.stopped && !this.resetting) {
      // Make the very next QR carry a fresh code immediately.
      this.lastPairingIssueAt = 0;
      this.lastManualPairingAt = Date.now();
      this.pairingGeneration = (this.pairingGeneration || 0) + 1;
      const generation = this.pairingGeneration;
      if (this.sock && this.authState) {
        this.requestPairing(this.authState, this.sock, generation).catch(() => {});
      }
    }
    return { ok: true, qrMode: false };
  }

  // Nuclear option from the dashboard: wipe the half-registered session that
  // repeated cancelled logins leave behind, reset the pairing machinery, and
  // come back with a genuinely fresh QR. This is the way out of the
  // "auto-pairing paused" lockdown without touching the server.
  async fullReset() {
    if (this.resetting) return { ok: false, error: "already resetting — give it a few seconds" };
    this.resetting = true;
    this.resting = false; // v1.4.55: a human tapped — the rest is over
    this.disarmPairingGrace();
    this.logPairing("full reset — wiping the session and starting over");
    this.pairRecoveries = 0;
    this.pairingCode = null;
    this.pairingCodeAt = null;
    this.pairingTarget = null;
    this.pendingPairing = null;
    this.autoPairingDone = false;
    this.qrString = null;
    this.qrDataUrl = null;
    this.qrAt = null;
    this.qrMode = false;
    try { fs.rmSync(path.resolve(appConfig.sessionDirectory), { recursive: true, force: true }); } catch { /* nothing to wipe */ }
    try { this.sock?.end(new Error("manual full reset")); } catch { /* already closed */ }
    setTimeout(() => {
      this.resetting = false;
      if (!this.stopped) this.start().catch(error => console.error(error?.message));
    }, 3000);
    return { ok: true };
  }

  stop() {
    this.stopped = true;
    try {
      this.sock?.end();
    } catch {
      /* already closed */
    }
  }
}

export { isOwnerNumber };
