// CardPointe (CardConnect) card-on-file charging, through Sprocket Payment
// Solutions (our processing partner). Built Dec 2026.
//
// How money moves:
//   1. A card is typed ONLY into CardPointe's own hosted card form (the
//      "iFrame tokenizer", served from CardPointe's domain inside an iframe).
//      The card number never touches this app, Firestore or these functions:
//      the form hands back a token.
//   2. saveCardOnFile sends that token to CardPointe as a $0 verification
//      with profile:"Y". CardPointe checks the card and stores it as a
//      profile. The profile id lives in cardProfiles/{clientId} (rules-denied,
//      so no browser can read or swap it); the client doc only gets a display
//      copy (brand, last 4, expiry).
//   3. chargeClientCard charges that stored profile (auth + capture in one
//      call) and logs the result on the client's payments list, approved or
//      declined. On an approved charge only, it also emails the client a
//      plain-text receipt (sendPaymentReceipt) through the same shared
//      Gmail connection (support@themodernconcierge.co) functions/index.js
//      uses for its own notifications -- duplicated here rather than
//      shared, see the comment above GMAIL_CLIENT_ID below for why.
//   4. removeCardOnFile deletes the profile at CardPointe and clears it here.
//
// WHY A BILLING PIN: the app still signs every visitor in anonymously (see
// CLAUDE.md, Security → Known remaining gap), and settings/access (admin
// passcode + access codes) is readable by any session. So neither the
// caller's sign-in nor their access code proves anything server-side.
// Every card action instead needs BILLING_PIN, a secret only Kaylan sets and
// only admin + the Docs & Billing Lead are told. 5 wrong tries from one
// connection, or 15 overall in an hour, locks card actions for 15 minutes.
// When the per-role login project lands, swap this for a role check.
//
// Settings (Kaylan sets these; NEVER commit them, this repo is public):
//   Params (not secret; functions/.env.modern-co-dashboard):
//     CARDPOINTE_MERCHANT_ID  merchant id (MID) from Sprocket
//     CARDPOINTE_SITE         gateway site, e.g. "fts-uat" (test) or "fts"
//                             (live) → https://<site>.cardconnect.com.
//                             A full host name also works.
//   Secrets (`firebase functions:secrets:set NAME`):
//     CARDPOINTE_API_USER     gateway API username
//     CARDPOINTE_API_PASSWORD gateway API password
//     BILLING_PIN             6+ characters, shared with admin + Heidi only
//   Until Sprocket's values arrive, set the two CardPointe secrets to
//   "not-set-yet" so other deploys aren't blocked. The app then shows "Not
//   connected yet" and every card action refuses with a clear message.
const crypto = require("crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineString, defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { google } = require("googleapis");

const CARDPOINTE_MERCHANT_ID = defineString("CARDPOINTE_MERCHANT_ID", { default: "" });
const CARDPOINTE_SITE = defineString("CARDPOINTE_SITE", { default: "" });
const CARDPOINTE_API_USER = defineSecret("CARDPOINTE_API_USER");
const CARDPOINTE_API_PASSWORD = defineSecret("CARDPOINTE_API_PASSWORD");
const BILLING_PIN = defineSecret("BILLING_PIN");
const SECRETS = [CARDPOINTE_API_USER, CARDPOINTE_API_PASSWORD, BILLING_PIN];

// Same shared Gmail connection (support@themodernconcierge.co) and the same
// QB_TOKEN_ENCRYPTION_KEY used to decrypt its stored refresh token as
// functions/index.js's sendEmailViaGmail — defineString reads params by
// name project-wide, so this is the exact same value, not a second secret.
// Duplicated rather than imported from index.js to avoid a circular
// require (index.js already requires this file) and to keep this file's
// existing self-contained style (it already defines its own CardPointe
// params rather than sharing a config module).
const GMAIL_CLIENT_ID = defineString("GMAIL_CLIENT_ID", { default: "" });
const GMAIL_CLIENT_SECRET = defineString("GMAIL_CLIENT_SECRET", { default: "" });
const GMAIL_REDIRECT_URI = defineString("GMAIL_REDIRECT_URI", { default: "https://us-central1-modern-co-dashboard.cloudfunctions.net/gmailOAuthCallback" });
const QB_TOKEN_ENCRYPTION_KEY = defineString("QB_TOKEN_ENCRYPTION_KEY", { default: "" });
function encryptSecret(plaintext) {
  const key = Buffer.from(QB_TOKEN_ENCRYPTION_KEY.value(), "base64");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString("base64");
}
function decryptSecret(encoded) {
  const key = Buffer.from(QB_TOKEN_ENCRYPTION_KEY.value(), "base64");
  const data = Buffer.from(encoded, "base64");
  const iv = data.subarray(0, 12);
  const authTag = data.subarray(12, 28);
  const encrypted = data.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}
async function getValidGmailOAuth2Client() {
  const tokenRef = admin.firestore().collection("gmailTokens").doc("main");
  const tokenDoc = await tokenRef.get();
  if (!tokenDoc.exists) return null;
  const data = tokenDoc.data();
  const oauth2Client = new google.auth.OAuth2(GMAIL_CLIENT_ID.value(), GMAIL_CLIENT_SECRET.value(), GMAIL_REDIRECT_URI.value());
  oauth2Client.setCredentials({
    refresh_token: decryptSecret(data.refreshToken),
    access_token: data.accessToken ? decryptSecret(data.accessToken) : undefined,
    expiry_date: data.accessTokenExpiresAt || undefined,
  });
  // Fires whenever the library refreshes the access token -- persist it
  // back so the next receipt doesn't have to hit the refresh endpoint
  // again. Fire-and-forget: a failure here just costs one extra refresh
  // call next time, not a failed send.
  oauth2Client.on("tokens", (tokens) => {
    const update = {};
    if (tokens.access_token) update.accessToken = encryptSecret(tokens.access_token);
    if (tokens.expiry_date) update.accessTokenExpiresAt = tokens.expiry_date;
    if (tokens.refresh_token) update.refreshToken = encryptSecret(tokens.refresh_token);
    if (Object.keys(update).length) {
      tokenRef.set(update, { merge: true }).catch((e) => console.warn("Failed to persist refreshed Gmail token:", e));
    }
  });
  return oauth2Client;
}
function encodeMimeHeader(text) {
  return `=?UTF-8?B?${Buffer.from(String(text || ""), "utf8").toString("base64")}?=`;
}
function buildRawEmail(to, subject, bodyText) {
  const message = [`To: ${to}`, `Subject: ${encodeMimeHeader(subject)}`, "Content-Type: text/plain; charset=utf-8", "", bodyText].join("\r\n");
  return Buffer.from(message).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// Never throws -- a failed/unconfigured email shouldn't break a charge that
// already succeeded. Returns true/false purely for logging.
async function sendEmailViaGmail(to, subject, bodyText) {
  if (!to) return false;
  let oauth2Client;
  try {
    oauth2Client = await getValidGmailOAuth2Client();
  } catch (err) {
    console.error("cardpointe sendEmailViaGmail: couldn't load Gmail credentials:", err);
    return false;
  }
  if (!oauth2Client) return false;
  try {
    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    await gmail.users.messages.send({ userId: "me", requestBody: { raw: buildRawEmail(to, subject, bodyText) } });
    return true;
  } catch (err) {
    console.error("cardpointe sendEmailViaGmail failed for", to, err);
    return false;
  }
}
async function sendPaymentReceipt(client, payment) {
  if (!client || !client.email) return;
  const dateStr = new Date(payment.processedAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const body = [
    `Hi ${client.name || "there"},`,
    "",
    `Thank you for your payment. Here's your receipt:`,
    "",
    `Amount: $${payment.amount.toFixed(2)}`,
    `Date: ${dateStr}`,
    `Description: ${payment.description || "Payment"}`,
    `Payment method: ${payment.card}`,
    "",
    "Questions about this charge? Just reply to this email or reach us at support@themodernconcierge.co.",
    "",
    "Thank you,",
    "The Modern Concierge",
  ].join("\n");
  const sent = await sendEmailViaGmail(client.email, "Payment Receipt — The Modern Concierge", body);
  console.log(`sendPaymentReceipt: ${client.name || client.email} -> ${sent ? "sent" : "not sent"}`);
}

const NOT_SET = ["", "not-set-yet", "none", "placeholder"];
function secretValue(s) {
  try { return (s.value() || "").trim(); } catch (e) { return ""; }
}
function isSet(s) { return !NOT_SET.includes(secretValue(s).toLowerCase()); }
function cardpointeConfigured() {
  return !!(CARDPOINTE_MERCHANT_ID.value() && CARDPOINTE_SITE.value())
    && isSet(CARDPOINTE_API_USER) && isSet(CARDPOINTE_API_PASSWORD)
    && isSet(BILLING_PIN) && secretValue(BILLING_PIN).length >= 6;
}
function gatewayHost() {
  const site = CARDPOINTE_SITE.value().trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return site.includes(".") ? site : `${site}.cardconnect.com`;
}
function isTestSite() {
  return /uat|test|sandbox/i.test(CARDPOINTE_SITE.value());
}
function requireConfigured() {
  if (!cardpointeConfigured()) {
    throw new HttpsError(
      "failed-precondition",
      "Card processing isn't connected yet. The CardPointe credentials from Sprocket haven't been added. Process this one in QuickBooks for now."
    );
  }
}

// ---- Billing PIN check, with lockout ----
const PIN_MAX_PER_IP = 5;
const PIN_MAX_GLOBAL = 15;
const PIN_WINDOW_MS = 60 * 60 * 1000;
const PIN_LOCK_MS = 15 * 60 * 1000;
function sameText(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
async function requireBillingPin(request) {
  const t = (request.auth && request.auth.token) || {};
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (t.role === "client") throw new HttpsError("permission-denied", "Not available.");
  const { pin, by } = request.data || {};
  const ip = (request.rawRequest && request.rawRequest.ip) || "unknown";
  const db = admin.firestore();
  const ipRef = db.collection("billingPinAttempts").doc(crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32));
  const allRef = db.collection("billingPinAttempts").doc("_all");
  const now = Date.now();

  const [ipSnap, allSnap] = await Promise.all([ipRef.get(), allRef.get()]);
  for (const s of [ipSnap, allSnap]) {
    const d = s.data() || {};
    if (d.lockedUntil && d.lockedUntil > now) {
      throw new HttpsError("resource-exhausted", "Too many wrong billing PINs. Card actions are locked for a few minutes. Ask Kaylan if you've forgotten the PIN.");
    }
  }
  const realPin = secretValue(BILLING_PIN);
  if (pin && isSet(BILLING_PIN) && realPin.length >= 6 && sameText(pin, realPin)) {
    return { by: String(by || "Staff").slice(0, 60) };
  }
  // Wrong PIN: count it, lock if over the limit.
  await db.runTransaction(async (tx) => {
    for (const [ref, max] of [[ipRef, PIN_MAX_PER_IP], [allRef, PIN_MAX_GLOBAL]]) {
      const d = (await tx.get(ref)).data() || {};
      const fresh = !d.windowStart || now - d.windowStart > PIN_WINDOW_MS;
      const fails = fresh ? 1 : (d.fails || 0) + 1;
      tx.set(ref, {
        fails,
        windowStart: fresh ? now : d.windowStart,
        lockedUntil: fails >= max ? now + PIN_LOCK_MS : (d.lockedUntil || 0),
      });
    }
  });
  console.warn("Wrong billing PIN", { by: by || "", ip: ip.slice(0, 7) + "…" });
  throw new HttpsError("permission-denied", "That billing PIN isn't right.");
}

// One call to the CardPointe REST gateway. Returns the parsed JSON body.
async function gateway(method, path, body) {
  const auth = Buffer.from(`${secretValue(CARDPOINTE_API_USER)}:${secretValue(CARDPOINTE_API_PASSWORD)}`).toString("base64");
  const res = await fetch(`https://${gatewayHost()}/cardconnect/rest/${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  if (res.status === 401) {
    throw new HttpsError("failed-precondition", "CardPointe refused our API login. Ask Kaylan to check the API username and password from Sprocket.");
  }
  if (!res.ok) {
    console.error("CardPointe HTTP", res.status, path, text.slice(0, 300));
    throw new HttpsError("unavailable", `CardPointe returned an error (HTTP ${res.status}). Try again, or call Sprocket's help desk at 1-877-274-7915.`);
  }
  try { return JSON.parse(text); } catch (e) {
    console.error("CardPointe non-JSON reply", path, text.slice(0, 300));
    throw new HttpsError("unavailable", "CardPointe sent back something unexpected. Check the CardPointe dashboard before trying again.");
  }
}
function deleteProfile(p) {
  return gateway("DELETE", `profile/${p.profileId}/${p.acctId || "1"}/${CARDPOINTE_MERCHANT_ID.value()}`);
}

// The tokenizer gives expiry as YYYYMM (or MMYY); CardPointe accepts both.
function normalizeExpiry(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 6) return { gateway: d, month: d.slice(4, 6), year: d.slice(2, 4) };
  if (d.length === 4) return { gateway: d, month: d.slice(0, 2), year: d.slice(2, 4) };
  return null;
}
// CardSecure tokens start with 9, then the card's first digit, and end with
// the card's last four.
function brandFromToken(token) {
  return ({ 3: "Amex", 4: "Visa", 5: "Mastercard", 6: "Discover" })[String(token).charAt(1)] || "Card";
}

// What the app needs to show the card form. No secrets.
exports.getCardpointeStatus = onCall({ secrets: SECRETS }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const connected = cardpointeConfigured();
  return {
    connected,
    testMode: connected && isTestSite(),
    tokenizerUrl: connected ? `https://${gatewayHost()}/itoke/ajax-tokenizer.html` : null,
  };
});

exports.saveCardOnFile = onCall({ secrets: SECRETS }, async (request) => {
  requireConfigured();
  const who = await requireBillingPin(request);
  const { clientId, token, expiry, cvv, nameOnCard, postal } = request.data || {};
  if (!clientId || !/^9\d{11,18}$/.test(String(token || ""))) {
    throw new HttpsError("invalid-argument", "Missing client or card token. Card details must come from CardPointe's card form, never typed into this app.");
  }
  const exp = normalizeExpiry(expiry);
  if (!exp) throw new HttpsError("invalid-argument", "Card expiration date is missing.");

  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const profileRef = db.collection("cardProfiles").doc(clientId);
  const [clientSnap, oldSnap] = await Promise.all([clientRef.get(), profileRef.get()]);
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");

  // $0 verification that also stores the card as a CardPointe profile.
  const r = await gateway("PUT", "auth", {
    merchid: CARDPOINTE_MERCHANT_ID.value(),
    account: String(token),
    expiry: exp.gateway,
    cvv2: cvv ? String(cvv) : undefined,
    postal: postal ? String(postal).slice(0, 10) : undefined,
    name: nameOnCard ? String(nameOnCard).slice(0, 30) : undefined,
    amount: "0.00",
    currency: "USD",
    capture: "N",
    profile: "Y",
    ecomind: "E",
    cof: "C",          // card stored at the customer's request
    cofscheduled: "Y", // for scheduled (recurring) billing
  });
  if (r.respstat !== "A" || !r.profileid) {
    throw new HttpsError("failed-precondition", `The card wasn't accepted: ${r.resptext || "declined"}. Nothing was saved.`);
  }

  const now = new Date().toISOString();
  const last4 = String(token).slice(-4);
  const brand = brandFromToken(token);
  await profileRef.set({
    profileId: String(r.profileid),
    acctId: String(r.acctid || "1"),
    last4, brand,
    expiry: exp.gateway,
    testMode: isTestSite(),
    addedAt: now,
    addedBy: who.by,
  });
  await clientRef.update({
    cardOnFile: {
      provider: "cardpointe",
      last4, brand,
      expMonth: exp.month,
      expYear: exp.year,
      nameOnCard: nameOnCard ? String(nameOnCard).slice(0, 60) : "",
      testMode: isTestSite(),
      addedAt: now,
      addedBy: who.by,
    },
  });
  // Replacing a card: drop the old profile so it can't be charged by mistake.
  const old = oldSnap.data();
  if (old && old.profileId && old.profileId !== String(r.profileid)) {
    await deleteProfile(old).catch((e) => console.warn("saveCardOnFile: old profile delete failed", e.message));
  }
  return { ok: true, last4, brand };
});

exports.chargeClientCard = onCall({ secrets: SECRETS, timeoutSeconds: 120 }, async (request) => {
  requireConfigured();
  const who = await requireBillingPin(request);
  const { clientId, amount, type, description, requestId } = request.data || {};
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!clientId || !(amt > 0)) throw new HttpsError("invalid-argument", "Missing client, or amount must be greater than $0.");
  if (amt > 25000) throw new HttpsError("invalid-argument", "That's over $25,000. Charge amounts that large in the CardPointe dashboard.");
  if (!/^[A-Za-z0-9]{8,19}$/.test(String(requestId || ""))) throw new HttpsError("invalid-argument", "Missing charge id. Reload the page and try again.");

  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const [clientSnap, profSnap] = await Promise.all([clientRef.get(), db.collection("cardProfiles").doc(clientId).get()]);
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");
  const card = profSnap.data();
  if (!card || !card.profileId) throw new HttpsError("failed-precondition", "No card on file for this client yet.");
  if (!!card.testMode !== isTestSite()) {
    throw new HttpsError("failed-precondition", "This card was saved in test mode. Remove it and add the client's card again now that live processing is on.");
  }

  // Stops a double-click (or a retry after a slow reply) from charging twice:
  // a requestId can only ever be used once.
  const attemptRef = db.collection("paymentAttempts").doc(String(requestId));
  try {
    await attemptRef.create({ clientId, amount: amt, status: "pending", by: who.by, at: new Date().toISOString() });
  } catch (e) {
    throw new HttpsError("already-exists", "This charge was already sent. Check the payment list before charging again.");
  }

  const base = {
    id: String(requestId),
    amount: amt,
    type: type === "one-time" ? "one-time" : "recurring",
    description: String(description || "").slice(0, 200),
    provider: "cardpointe",
    card: `${card.brand || "Card"} ending ${card.last4}`,
    testMode: isTestSite(),
    processedAt: new Date().toISOString(),
    processedBy: who.by,
  };
  const merchid = CARDPOINTE_MERCHANT_ID.value();

  let r;
  try {
    r = await gateway("PUT", "auth", {
      merchid,
      profile: `${card.profileId}/${card.acctId || "1"}`,
      amount: amt.toFixed(2),
      currency: "USD",
      capture: "Y",
      orderid: String(requestId),
      ecomind: "E",
      cof: "M",          // we start the charge, using the stored card
      cofscheduled: base.type === "recurring" ? "Y" : "N",
    });
  } catch (err) {
    // We may not know whether it went through: ask CardPointe by order id.
    try {
      const q = await gateway("GET", `inquireByOrderid/${requestId}/${merchid}`);
      const found = Array.isArray(q) ? q[0] : q;
      if (found && found.retref) r = found;
    } catch (e2) { /* fall through */ }
    if (!r) {
      const payment = { ...base, status: "check", note: "No clear answer from CardPointe. Check the CardPointe dashboard before charging again." };
      await clientRef.update({ payments: admin.firestore.FieldValue.arrayUnion(payment) });
      await attemptRef.update({ status: "check", error: String(err.message || err).slice(0, 300) });
      throw new HttpsError("unavailable", "CardPointe didn't answer clearly, so we don't know if this went through. It's marked \"check\" on the payment list. Look in the CardPointe dashboard before charging again.");
    }
  }

  const approved = r.respstat === "A";
  const payment = {
    ...base,
    status: approved ? "succeeded" : "declined",
    providerTxnId: String(r.retref || ""),
    authCode: String(r.authcode || ""),
    note: approved ? "" : String(r.resptext || "Declined"),
  };
  await clientRef.update({
    payments: admin.firestore.FieldValue.arrayUnion(payment),
    ...(approved ? { "cardOnFile.lastChargedAt": payment.processedAt } : {}),
  });
  await attemptRef.update({ status: payment.status, retref: payment.providerTxnId });
  // Only on an actual approved charge -- a receipt for a declined or
  // undecided ("check") charge would be actively wrong to send.
  if (approved) await sendPaymentReceipt(clientSnap.data(), payment);
  return { ok: approved, payment };
});

exports.removeCardOnFile = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId } = request.data || {};
  if (!clientId) throw new HttpsError("invalid-argument", "Missing client.");
  const db = admin.firestore();
  const profileRef = db.collection("cardProfiles").doc(clientId);
  const prof = (await profileRef.get()).data();
  if (prof && prof.profileId && cardpointeConfigured()) {
    await deleteProfile(prof).catch((e) => console.warn("removeCardOnFile: CardPointe delete failed", e.message));
  }
  await profileRef.delete();
  await db.collection("clients").doc(clientId).update({ cardOnFile: admin.firestore.FieldValue.delete() });
  console.log("Card removed", { clientId, by: who.by });
  return { ok: true };
});
