// The hard pause switch. Flipping this in the repo deploys to Render via
// GitHub, so the bot can be silenced WITHOUT any access to the Render
// dashboard — exactly what the owner needs when he is away from it.
//
//   true  = the WhatsApp socket never starts; she is fully offline and the
//           dashboard explains why. Nothing is read, nothing is sent.
//   false = normal boot; she connects and pairs as usual.
//
// The soft pause (.pause / .resume in WhatsApp) works on top of this when
// she is running: it keeps the socket alive but ignores everyone.

export const HARD_PAUSED = false;

// v1.4.52: REVERTED back to the pairing-code default. v1.4.51 tried making
// scan-the-QR the boot default while WhatsApp's daily new-device throttle
// cools off — but the owner has ONE phone: the QR must be displayed on a
// second screen to scan it, and there isn't one. The pairing-code flow is
// the one-phone flow: the 8 digits show in the dashboard and are typed into
// WhatsApp's "Link with phone number instead". The 405 backoff (v1.4.51)
// stays — that, not the QR switch, is what lets the throttle cool. The
// dashboard button still toggles QR mode live for whoever wants it.
export const PAIRING_QR_DEFAULT = false;

export const PAUSE_NOTE =
  "I am switched off for a moment — I am not reading or answering anything right now. " +
  "Back online soon.";
