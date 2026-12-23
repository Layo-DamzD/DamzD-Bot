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

// v1.4.51: default the dashboard to SCAN-THE-QR mode. On 23 Dec the pairing
// storm (the old every-15s code re-requester) burned through WhatsApp's
// daily new-device quota, and WhatsApp started refusing the connection
// outright (405 Connection Failure loops). Until the throttle cools, the
// gentle path is scanning a QR — it never sends a pairing-code request, the
// thing WhatsApp punishes. The dashboard button still toggles this live;
// the flag only chooses the boot default.
export const PAIRING_QR_DEFAULT = true;

export const PAUSE_NOTE =
  "I am switched off for a moment — I am not reading or answering anything right now. " +
  "Back online soon.";
