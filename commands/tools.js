import { downloadContentFromMessage } from "baileys";
import { numberFromJid } from "../src/utils.js";
import { fetchBuffer, tiktokStalk, lyricsFor, bibleVerse, wikipediaRandom, nasaToday, pokemonInfo, shortenUrl } from "../src/apis.js";
import { toStickerWebp } from "../src/mediautil.js";
import { getCached } from "../src/cache.js";

function pickReply(list) {
  return list[Math.floor(Math.random() * list.length)];
}

const MEDIA_PATHS = {
  image: "/mms/image",
  video: "/mms/video",
  audio: "/mms/audio",
  sticker: "/mms/image",
  document: "/mms/document"
};

function synthesizedDirectPath(node, kind) {
  // WhatsApp strips url and directPath from quoted copies of view-once media,
  // but the encrypted-file hash and the mediaKey survive the strip — and the
  // CDN path is just /mms/<type>/<hash>, the exact shape Baileys' own uploader
  // builds. With the mediaKey that is enough to fetch and decrypt the
  // original, even when the bot never saw the view-once itself.
  const hash = node?.fileEncSha256;
  if (!hash || !node?.mediaKey) return null;
  const path = MEDIA_PATHS[kind];
  if (!path) return null;
  const b64 = Buffer.isBuffer(hash) || hash instanceof Uint8Array
    ? Buffer.from(hash).toString("base64")
    : String(hash);
  const encoded = encodeURIComponent(b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  return path + "/" + encoded;
}

async function downloadVia(node, kind) {
  const stream = await downloadContentFromMessage(node, kind === "sticker" ? "sticker" : kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function downloadNode(node, kind) {
  try {
    return await downloadVia(node, kind);
  } catch (error) {
    const directPath = synthesizedDirectPath(node, kind);
    if (!directPath) throw error;
    return await downloadVia({ ...node, directPath, url: undefined }, kind);
  }
}

// Last resort for a quoted view-once: the anti-delete snapshot holds the last
// 600 arrivals with their FULL media metadata. When the view-once stash lost
// the original (restart, TTL, wrapper shape), the quote's stanza id can still
// be matched back to the cached arrival — but only when that arrival really
// was a view-once, so plain media never gets re-sent by accident.
async function cachedFromSnapshot(stanzaId) {
  try {
    const { getCached } = await import("../src/cache.js");
    const { findViewOnceCarrier } = await import("../src/viewonce.js");
    const carrier = findViewOnceCarrier(getCached(stanzaId)?.node);
    if (!carrier) return null;
    const { unwrapMessage } = await import("../src/utils.js");
    const inner = unwrapMessage(carrier);
    const kinds = [
      ["imageMessage", "image"],
      ["videoMessage", "video"],
      ["stickerMessage", "sticker"],
      ["audioMessage", "audio"]
    ];
    for (const [key, kind] of kinds) {
      if (inner[key]) return { node: inner[key], kind };
    }
    return null;
  } catch {
    return null;
  }
}

async function quotedMedia(ctx, { allowDocument = true } = {}) {
  const info = ctx.msg.message?.extendedTextMessage?.contextInfo;
  const quoted = info?.quotedMessage;
  if (!quoted) throw new Error("reply to the message with the media");
  const { unwrapMessage } = await import("../src/utils.js");
  const { findCachedViewOnce, readCachedMedia } = await import("../src/viewonce.js");
  const inner = unwrapMessage(quoted);
  const kinds = [
    ["imageMessage", "image"],
    ["videoMessage", "video"],
    ["stickerMessage", "sticker"],
    ["audioMessage", "audio"],
    ...(allowDocument ? [["documentMessage", "document"]] : [])
  ];
  // The media-retry protocol validates the key against the ORIGINAL sender,
  // so fromMe must reflect who sent that message — comparing the quote's
  // participant against the bot's own ids (phone and LID forms) is the only
  // reliable way in LID-mode chats. A wrong fromMe makes WhatsApp refuse the
  // retry even when the sender's phone is online and ready to re-serve.
  const { normalizeJid, refreshMediaLocation, officialRetryDownload, mediaNodeKeyOf } = await import("../src/utils.js");
  const participant = normalizeJid(String(info?.participant || ""));
  const selfIds = [ctx.sock?.user?.id, ctx.sock?.user?.lid].map(normalizeJid).filter(Boolean);
  const retryKey = {
    remoteJid: ctx.jid,
    id: info?.stanzaId,
    fromMe: participant ? selfIds.includes(participant) : Boolean(ctx.msg.key?.fromMe),
    ...(participant ? { participant } : {})
  };
  const tryRefresh = async node => refreshMediaLocation(ctx.sock, retryKey, node);
  const tryOfficial = async node => officialRetryDownload(ctx.sock, retryKey, node);
  for (const [key, kind] of kinds) {
    const node = inner[key];
    if (!node) continue;
    try {
      return { buffer: await downloadNode(node, kind), kind, node };
    } catch (error) {
      // nabeestech rung 0 (ported from their decoded lib/downloadMedia.js):
      // Baileys' own high-level downloader — the one entry their whole bot
      // relies on. It derives the media type itself, so it can succeed where
      // our explicit kind mapping misses (ptt audio, sticker-as-image quirks).
      try {
        if (typeof ctx.sock?.downloadMediaMessage === "function") {
          const raw = await ctx.sock.downloadMediaMessage.call(ctx.sock, { message: quoted });
          if (raw?.length) return { buffer: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), kind, node };
        }
      } catch { /* rung failed — the ladder continues */ }
      // Quotes of a view-once arrive with the media URL and directPath
      // stripped by WhatsApp, so the direct download can only fail. The
      // ladder, in order: bytes captured on arrival → the cached
      // full-metadata node → a media-retry refresh (download the FRESH node
      // it returns) → Baileys' own reupload protocol.
      const cached = await findCachedViewOnce(ctx.jid, info?.stanzaId) || await cachedFromSnapshot(info?.stanzaId);
      if (cached) {
        const captured = readCachedMedia(cached);
        if (captured) return { buffer: captured, kind: cached.kind, node: cached.node };
        try {
          return { buffer: await downloadNode(cached.node, cached.kind), kind: cached.kind, node: cached.node };
        } catch { /* the stashed location is stale too — refresh below */ }
        const fresh = await tryRefresh(cached.node);
        const target = fresh || cached.node;
        try {
          return { buffer: await downloadNode(target, cached.kind), kind: cached.kind, node: target };
        } catch { /* the retry's own protocol is next */ }
        const official = await tryOfficial(target);
        if (official) return { buffer: official, kind: cached.kind, node: target };
      }
      // No cache (or the cache failed): the quote itself still carries the
      // mediaKey, which is exactly what the retry protocol needs.
      const fresh = await tryRefresh(node);
      const target = fresh || node;
      try {
        return { buffer: await downloadNode(target, kind), kind, node: target };
      } catch { /* last protocol below */ }
      const official = await tryOfficial(target);
      if (official) return { buffer: official, kind, node: target };
      // nabeestech rung 0 again, on the freshest node we hold — the only
      // downloader their bot has, ours is the safety net at the bottom.
      try {
        if (typeof ctx.sock?.downloadMediaMessage === "function") {
          const raw = await ctx.sock.downloadMediaMessage.call(ctx.sock, { message: target });
          if (raw?.length) return { buffer: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), kind, node: target };
        }
      } catch { /* exhausted — report below */ }
      // Nothing recovered. If the bot never received this message at all (no
      // stash, no snapshot), relaying Baileys' raw "No valid media URL or
      // directPath" error is baffling — the reaction path already explains
      // this wall honestly, so Ggs must match it.
      const { getCached } = await import("../src/cache.js");
      const { recentStashIds } = await import("../src/viewonce.js");
      const snapEntry = getCached(info?.stanzaId);
      if (!snapEntry) {
        throw new Error("that message never reached me — WhatsApp does not re-deliver missed media, whether I was restarting, re-pairing, or the network never handed it over, so there is no snapshot to pull. Ask the sender to resend it now; watch for my 🔒 note in your own chat, then react or reply Ggs. (Recent ids remembered: " + (recentStashIds(3).map(x => "…" + x).join("  ") || "none") + ".)");
      }
      if (!snapEntry.node) {
        // The message DID arrive but arrived content-less. Two different
        // walls, two honest answers: a Restricted-chat stub (sender_drop)
        // never carries content to linked devices at all, while the
        // view-once withholding reaches phone-class companions directly —
        // on this session this path is the rare fallback, and the phone
        // does not re-serve view-onces.
        if (snapEntry.restricted === true) {
          throw new Error("that chat has Restricted chat (advanced privacy) on — its content never travels to linked devices at all, so there is nothing for me to pull. Ask the sender to resend it as normal media or turn that setting off.");
        }
        throw new Error("that message reached me, but WhatsApp withheld its content — the linked-device view-once limitation, and the phone does not re-serve view-onces. Ask the sender to resend it now; watch for my 🔒 note, then react or reply Ggs.");
      }
      throw error;
    }
  }
  // A stripped quote can lose the media node entirely — try the cache first.
  const cached = await findCachedViewOnce(ctx.jid, info?.stanzaId) || await cachedFromSnapshot(info?.stanzaId);
  if (cached) {
    const captured = readCachedMedia(cached);
    if (captured) return { buffer: captured, kind: cached.kind, node: cached.node };
    try {
      return { buffer: await downloadNode(cached.node, cached.kind), kind: cached.kind, node: cached.node };
    } catch { /* refresh ladder below */ }
    const fresh = await tryRefresh(cached.node);
    const target = fresh || cached.node;
    try {
      return { buffer: await downloadNode(target, cached.kind), kind: cached.kind, node: target };
    } catch { /* official protocol below */ }
    const official = await tryOfficial(target);
    if (official) return { buffer: official, kind: cached.kind, node: target };
  }
  throw new Error("I could not find any image, video or sticker in that message");
}

// The delivery pics from the DamzD repo (assets/delivery-sticker.webp): a
// branded sticker lands in the owner's chat next to every recovered
// view-once, so a save is unmistakable — this is the "delivered ✅" mark the
// buyers were promised.
let deliverySticker = null;
async function sendDeliverySticker(ctx, target) {
  try {
    if (!deliverySticker) {
      const fs = await import("node:fs");
      const path = await import("node:path");
      deliverySticker = fs.readFileSync(path.resolve(process.cwd(), "assets", "delivery-sticker.webp"));
    }
    await ctx.sock.sendMessage(target, { sticker: deliverySticker });
  } catch { /* the sticker is garnish — never break a delivery */ }
}

// Shared delivery shape for the immediate path and the late one.
async function deliverRecovered(ctx, target, source, buffer, node, kind) {
  const origin = "From: " + source;
  const caption = "👀 Recovered view-once\n" + origin + (node?.caption ? "\n\n" + String(node.caption) : "");
  if (kind === "image") {
    await ctx.sock.sendMessage(target, { image: buffer, caption });
  } else if (kind === "video") {
    await ctx.sock.sendMessage(target, { video: buffer, mimetype: node?.mimetype || "video/mp4", caption });
  } else if (kind === "audio") {
    await ctx.sock.sendMessage(target, { audio: buffer, mimetype: node?.mimetype || "audio/mpeg", ptt: node?.ptt === true });
    await ctx.sock.sendMessage(target, { text: "👀 Recovered voice note\n" + origin });
  } else if (kind === "sticker") {
    await ctx.sock.sendMessage(target, { sticker: buffer });
    await ctx.sock.sendMessage(target, { text: "👀 Recovered sticker\n" + origin });
  } else {
    await ctx.sock.sendMessage(target, { document: buffer, fileName: node?.fileName || "file", mimetype: node?.mimetype || "application/octet-stream" });
    await ctx.sock.sendMessage(target, { text: "👀 Recovered file\n" + origin });
  }
}

// The re-serve race: WhatsApp sometimes hands the bytes over seconds AFTER
// the command already answered. Timers re-read the arrival stash at 4s, 10s
// and 25s — the moment the copy lands, it is delivered automatically
// (ported from the v2.7.4 DamzD repo).
const lateArmed = new Set();
function scheduleLateRecovery(ctx, quotedKey, deliver, delays = [4000, 10000, 25000]) {
  const chat = String(quotedKey?.remoteJid || ctx.jid || "");
  const id = String(quotedKey?.id || "");
  if (!id || lateArmed.has(chat + "|" + id)) return;
  const stamp = chat + "|" + id;
  lateArmed.add(stamp);
  if (lateArmed.size > 100) {
    for (const key of lateArmed) { lateArmed.delete(key); if (lateArmed.size <= 60) break; }
  }
  let done = false;
  for (const delayMs of delays) {
    const last = delayMs >= Math.max(...delays);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (!done) {
            const { findCachedViewOnce, readCachedMedia } = await import("../src/viewonce.js");
            const fresh = findCachedViewOnce(chat, id);
            if (fresh && (fresh.node || fresh.file)) {
              const kind = fresh.kind === "unknown" ? "image" : fresh.kind;
              const buffer = readCachedMedia(fresh) || await downloadNode(fresh.node, kind).catch(() => null);
              if (buffer && buffer.length > 1024) {
                done = true;
                await deliver(buffer, fresh.node, kind);
              }
            }
          }
        } catch { /* a late check never breaks anything */ }
        if (last) lateArmed.delete(stamp);
      })();
    }, delayMs);
    if (timer.unref) timer.unref();
  }
}

function ownNumberJid(ctx) {
  const number = String(ctx.sock?.user?.id || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  return number ? number + "@s.whatsapp.net" : null;
}

// The shared view-once pull behind bare `ggs` and .ggs (v1.4.64): one ladder,
// one name — the .vv handle was scrubbed because it is too well known; the
// stealth skin is the thumbs-up and silence, never the command word.
async function pullViewOnce(ctx) {
  const info = ctx.msg.message?.extendedTextMessage?.contextInfo;
  const hasQuoted = Boolean(info?.quotedMessage);
  if (!hasQuoted) {
    await ctx.reply(pickReply([
      "GGs! 🔥 legendary play.",
      "GGs! that was clean. 😎",
      "GGs! better luck next round. 🎮"
    ]) + "\n\nReply it to a view-once photo/video and I save it to your DM — 👍 on the save means it landed.");
    return;
  }
  const target = ownNumberJid(ctx);
  if (!target) throw new Error("I could not resolve your own chat");
  // A LID-mode DM renders as a 12-digit privacy id, not a phone number —
  // never pretend it is one (the old "+" + digits produced nonsense like
  // +251814620463268). Say "a contact" instead.
  const jid = String(ctx.jid || "");
  const source = ctx.isGroup ? "a group" : (jid.endsWith("@lid") ? "a contact" : "+" + numberFromJid(jid));
  const selfIds = [ctx.sock?.user?.id, ctx.sock?.user?.lid].map(x => String(x || "").split("@")[0]).filter(Boolean);
  const participantNum = String(info?.participant || "").split("@")[0];
  const quotedKey = {
    remoteJid: jid,
    id: String(info?.stanzaId || ""),
    fromMe: Boolean(participantNum && selfIds.includes(participantNum)),
    ...(info?.participant ? { participant: String(info.participant) } : {})
  };
  // Stealth rule: NOTHING in the source chat may expose that a view-once
  // is being worked on — no hunt marker, no failure flag.
  try {
    const media = await quotedMedia(ctx, { allowDocument: true });
    await deliverRecovered(ctx, target, source, media.buffer, media.node, media.kind);
    await sendDeliverySticker(ctx, target);
    // One thumbs up on the quoted view-once — reads as the owner liking
    // the message, says nothing about what just happened to it.
    if (quotedKey.id) {
      await ctx.sock.sendMessage(jid, { react: { text: "👍", key: quotedKey } }).catch(() => {});
    }
  } catch (error) {
    // No reaction on failure — the chat stays untouched; the owner's
    // note happens in their own DM only.
    scheduleLateRecovery(ctx, quotedKey, async (buffer, node, kind) => {
      await deliverRecovered(ctx, target, source, buffer, node, kind);
      await sendDeliverySticker(ctx, target);
      if (quotedKey.id) {
        await ctx.sock.sendMessage(jid, { react: { text: "👍", key: quotedKey } }).catch(() => {});
      }
    });
    // Even failures stay out of the original chat — only the owner gets
    // the note, and it promises the late delivery rather than a dead end.
    if (ctx.isOwner) {
      await ctx.sock.sendMessage(target, { text: "I could not recover that one (from " + source + ") — " + String(error?.message || "it may have expired.") + " If WhatsApp hands the bytes over within seconds, it lands here automatically." });
    }
  }
}

export default [
  {
    name: "sticker",
    aliases: ["s"],
    category: "Tools",
    description: "turn an image or short video into a sticker (reply to it)",
    run: async ctx => {
      await ctx.typing(1200);
      const media = await quotedMedia(ctx);
      const webp = await toStickerWebp(media.buffer, { isVideo: media.kind === "video" });
      await ctx.send({ sticker: webp });
    }
  },
  {
    // Stealth skin kept: the menu shows a harmless gaming command, and typing
    // it casually answers "GGs!" — with a view-once quoted it recovers the
    // media. The v1.4.47 lifecycle reactions (🔍 hunt, ❌ fail) are GONE per
    // the owner's field order: nothing in the source chat may expose that a
    // view-once is being pulled — a working save shows as ONE plain 👍 on
    // the quoted message (sent by the owner's own account, because the bot
    // runs on it), a failed one shows nothing at all. The delivery sticker
    // still lands in the owner's chat, where proof belongs.
    name: "Ggs",
    aliases: ["gg"],
    category: "Tools",
    description: "say good game to the squad 🎮",
    run: pullViewOnce
  },
  {
    name: "sendvv",
    category: "Tools",
    description: "resend a photo/video as view-once",
    run: async ctx => {
      await ctx.typing(1000);
      const media = await quotedMedia(ctx, { allowDocument: false });
      // v1.4.56: the fork's send path wraps view-once itself — the supported
      // shape is { image, viewOnce: true }. A hand-built viewOnceMessage
      // envelope has no media key at the top level, so prepareWAMessageMedia
      // threw Boom('Invalid media type') and .sendvv died before WhatsApp
      // ever saw the message.
      if (media.kind === "image") {
        await ctx.send({ image: media.buffer, viewOnce: true, caption: media.node?.caption || undefined });
      } else if (media.kind === "video") {
        await ctx.send({ video: media.buffer, viewOnce: true, mimetype: media.node?.mimetype || "video/mp4", caption: media.node?.caption || undefined });
      } else {
        throw new Error("only photos and videos can be sent as view-once");
      }
    }
  },
  {
    name: "vvinfo",
    category: "Tools",
    description: "show metadata for a replied-to message",
    run: async ctx => {
      const info = ctx.msg.message?.extendedTextMessage?.contextInfo;
      const quoted = info?.quotedMessage;
      if (!quoted) throw new Error("reply to a message to inspect it");
      const { unwrapMessage, messageText } = await import("../src/utils.js");
      const { getCached } = await import("../src/cache.js");
      const { findViewOnceCarrier } = await import("../src/viewonce.js");
      const inner = unwrapMessage(quoted);
      const type = Object.keys(inner).find(key => key.endsWith("Message")) || "unknown";
      const mediaTypes = ["imageMessage", "videoMessage", "audioMessage", "stickerMessage", "documentMessage"];
      const mediaNode = mediaTypes.map(key => inner[key]).find(Boolean);
      // WhatsApp strips the view-once wrapper from quoted copies, so a REAL
      // view-once always shows "false" when inspected through the quote.
      // The snapshot of the original arrival is the truth.
      const cached = info?.stanzaId ? getCached(String(info.stanzaId)) : null;
      const original = cached?.node ? findViewOnceCarrier(cached.node) : null;
      let viewOnceLine = "";
      if (original) viewOnceLine = "View-once: true (on the original arrival)";
      else if (cached && !cached.node) viewOnceLine = "View-once: original arrived WITHOUT content (linked-device withholding)";
      else if (mediaNode) viewOnceLine = "View-once: " + Boolean(quoted.viewOnceMessage || quoted.viewOnceMessageV2) + " (from the quote — quotes always arrive unwrapped)";
      const lines = [
        "Type: *" + type + "*",
        mediaNode?.mimetype ? "MIME: " + mediaNode.mimetype : "",
        mediaNode?.fileLength ? "Size: " + Number(mediaNode.fileLength).toLocaleString() + " bytes" : "",
        mediaNode?.seconds ? "Duration: " + mediaNode.seconds + "s" : "",
        viewOnceLine,
        info?.stanzaId ? "Arrival id: …" + String(info.stanzaId).slice(-10) : "",
        messageText(quoted) ? "Text: " + messageText(quoted).slice(0, 200) : ""
      ].filter(Boolean);
      await ctx.reply(lines.join("\n"));
    }
  },
  {
    name: "save",
    category: "Tools",
    description: "save a replied-to status or media to your own DM",
    run: async ctx => {
      await ctx.typing(1000);
      const target = ownNumberJid(ctx);
      if (!target) throw new Error("I could not resolve your own chat");
      const info = ctx.msg.message?.extendedTextMessage?.contextInfo;
      const quoted = info?.quotedMessage;
      if (!quoted) throw new Error("reply to the status or media to save — or say save dp for a profile picture");
      const { unwrapMessage } = await import("../src/utils.js");
      const inner = unwrapMessage(quoted);
      try {
        if (inner.imageMessage) {
          const stream = await downloadContentFromMessage(inner.imageMessage, "image");
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          await ctx.sock.sendMessage(target, { image: Buffer.concat(chunks), caption: inner.imageMessage.caption || "Saved." });
        } else if (inner.videoMessage) {
          const stream = await downloadContentFromMessage(inner.videoMessage, "video");
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          await ctx.sock.sendMessage(target, { video: Buffer.concat(chunks), caption: inner.videoMessage.caption || "Saved." });
        } else if (inner.audioMessage) {
          const stream = await downloadContentFromMessage(inner.audioMessage, "audio");
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          await ctx.sock.sendMessage(target, { audio: Buffer.concat(chunks), mimetype: "audio/mpeg" });
        } else {
          const { messageText } = await import("../src/utils.js");
          await ctx.sock.sendMessage(target, { text: messageText(quoted) || "Saved." });
        }
        await ctx.react("📥");
      } catch {
        throw new Error("I could not save that one — it may have expired");
      }
    }
  },
  {
    name: "tiktokstalk",
    category: "Tools",
    description: "look up a TikTok profile",
    run: async ctx => {
      const user = String(ctx.args || "").trim();
      if (!user) throw new Error("give me the username, e.g. " + ctx.config.prefix + "tiktokstalk @damzd");
      await ctx.typing(1200);
      const profile = await tiktokStalk(user);
      const lines = [
        "🎵 *" + profile.nickname + "* (@" + profile.username + ")",
        profile.followers !== "" ? "Followers: " + Number(profile.followers).toLocaleString() : "",
        profile.following !== "" ? "Following: " + Number(profile.following).toLocaleString() : "",
        profile.likes !== "" ? "Likes: " + Number(profile.likes).toLocaleString() : "",
        profile.videos !== "" ? "Videos: " + profile.videos : ""
      ].filter(Boolean);
      if (profile.avatar) {
        try {
          const buffer = await fetchBuffer(profile.avatar, { timeoutMs: 45000, label: "avatar service" });
          await ctx.send({ image: buffer, caption: lines.join("\n") });
          return;
        } catch {
          /* fall through to text */
        }
      }
      await ctx.reply(lines.join("\n"));
    }
  },
  {
    name: "lyrics",
    category: "Tools",
    description: "find a song's lyrics",
    run: async ctx => {
      const query = String(ctx.args || "").trim();
      if (!query) throw new Error("tell me the song, e.g. " + ctx.config.prefix + "lyrics asake lifestyle");
      await ctx.typing(1500);
      const result = await lyricsFor(query);
      await ctx.reply(
        "🎶 *" + result.track + "* — " + result.artist + "\n\n" + result.lyrics
      );
    }
  },
  {
    name: "bible",
    category: "Tools",
    description: "look up a Bible verse",
    run: async ctx => {
      const reference = String(ctx.args || "").trim();
      await ctx.typing(900);
      await ctx.reply(await bibleVerse(reference));
    }
  },
  {
    name: "wiki",
    category: "Tools",
    description: "a random Wikipedia article",
    run: async ctx => {
      await ctx.typing(1200);
      const page = await wikipediaRandom();
      await ctx.reply(
        "📚 *" + page.title + "*\n\n" + (page.extract || "no summary available") +
        (page.url ? "\n\n" + page.url : "")
      );
    }
  },
  {
    name: "nasa",
    category: "Tools",
    description: "NASA's picture of the day",
    run: async ctx => {
      await ctx.typing(1500);
      const photo = await nasaToday();
      const buffer = await fetchBuffer(photo.url, { timeoutMs: 60000, label: "NASA" });
      await ctx.send({ image: buffer, caption: "🚀 *" + photo.title + "*\n\n" + photo.explanation });
    }
  },
  {
    name: "pokemon",
    category: "Tools",
    description: "a random (or named) Pokémon",
    run: async ctx => {
      await ctx.typing(1200);
      const info = await pokemonInfo(ctx.args);
      const caption = (
        "⚡ *" + info.name + "* (#" + info.id + ")\n" +
        (info.types ? "Type: " + info.types + "\n" : "") +
        (info.abilities ? "Abilities: " + info.abilities + "\n" : "") +
        (info.height ? "Height: " + info.height + "\n" : "") +
        (info.weight ? "Weight: " + info.weight : "")
      ).trim();
      if (info.sprite) {
        const buffer = await fetchBuffer(info.sprite, { timeoutMs: 30000, label: "Pokédex" });
        await ctx.send({ image: buffer, caption });
        return;
      }
      await ctx.reply(caption);
    }
  },
  {
    name: "couplepp",
    category: "Tools",
    description: "matching couple profile pictures",
    run: async ctx => {
      await ctx.typing(1200);
      const { renderFfGirl } = await import("../src/canvas.js");
      const seeds = ["Aurora", "Leo"];
      const first = await renderFfGirl({ name: seeds[0] });
      await ctx.send({ image: first, caption: "His & hers — part 1 💙" });
      const second = await renderFfGirl({ name: seeds[1] });
      await ctx.send({ image: second, caption: "Part 2 💞 Matching set." });
    }
  },
  {
    name: "pp",
    category: "Tools",
    description: "show profile picture of you or a replied-to user",
    run: async ctx => {
      const info = ctx.msg.message?.extendedTextMessage?.contextInfo;
      const participant = info?.participant;
      const { resolveJidNumber } = await import("../src/lidmap.js");
      // In LID-mode chats the participant is a privacy LID, not a phone
      // number — profilePictureUrl with "LID@s.whatsapp.net" fails for users
      // who clearly DO have a picture. Resolve the real phone JID first.
      const isGroup = String(ctx.jid).endsWith("@g.us");
      const resolved = await resolveJidNumber(ctx.sock, participant || (isGroup ? "" : ctx.jid));
      const candidates = [];
      if (resolved?.jid) candidates.push(resolved.jid);
      if (participant) candidates.push(String(participant));
      // The SUBJECT of the picture — the person it belongs to — is the
      // replied-to participant in groups, otherwise the other party of the
      // chat. NEVER the sender: the owner's field report was the caption
      // showing their own number for somebody else's dp.
      const subjectDigits = resolved?.number ||
        (participant ? numberFromJid(String(participant)) : numberFromJid(ctx.jid));
      if (subjectDigits) candidates.push(String(subjectDigits).replace(/\D/g, "") + "@s.whatsapp.net");
      await ctx.typing(900);
      let url = null;
      for (const jid of [...new Set(candidates.filter(Boolean))]) {
        try {
          url = await ctx.sock.profilePictureUrl(jid, "image");
          break;
        } catch { /* try the next identity form */ }
      }
      if (!url) throw new Error("that user has no visible profile picture");
      const buffer = await fetchBuffer(url, { timeoutMs: 45000, label: "profile picture" });
      const who = "+" + String(subjectDigits || "").replace(/\D/g, "");
      // The picture lands in the owner's own chat, not the conversation the
      // command was typed in — a dp pull must never become a spectacle.
      const target = ownNumberJid(ctx) || ctx.jid;
      await ctx.sock.sendMessage(target, { image: buffer, caption: "*" + who + "*'s profile picture" });
    }
  },
  {
    name: "shortenurl",
    aliases: ["shorturl", "tinyurl", "urlshort"],
    category: "Tools",
    description: "shorten a link",
    run: async ctx => {
      const url = String(ctx.args || "").trim();
      if (!url) throw new Error("send the link to shorten");
      await ctx.typing(800);
      const short = await shortenUrl(url);
      await ctx.reply("🔗 " + short);
    }
  },
  {
    name: "removebg",
    category: "Tools",
    description: "remove an image background (needs an API key)",
    run: async ctx => {
      const key = String(process.env.PHOTOROOM_API_KEY || "").trim();
      if (!key) {
        await ctx.reply(
          "Background removal needs a PhotoRoom API key (they have a free tier).\n" +
          "Add PHOTOROOM_API_KEY to my .env and this command will come alive."
        );
        return;
      }
      await ctx.typing(1500);
      const media = await quotedMedia(ctx, { allowDocument: false });
      let response;
      try {
        response = await fetch("https://image.photoroom.com/api/v1/removeBackground", {
          method: "POST",
          headers: { "x-api-key": key, "content-type": "image/jpeg", accept: "image/png" },
          body: media.buffer,
          signal: AbortSignal.timeout(90000)
        });
      } catch {
        throw new Error("the background service could not be reached");
      }
      if (!response.ok) throw new Error("the background service refused the request (" + response.status + ")");
      const buffer = Buffer.from(await response.arrayBuffer());
      await ctx.send({ image: buffer, caption: "Background removed. ✂️" });
    }
  }
];
