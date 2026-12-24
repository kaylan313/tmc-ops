// QuickBooks Payments — ACH bank-account-on-file + charging, through the
// same Intuit connection already used for the Scorecard P&L sync. Built
// Dec 2026, alongside CardPointe (cards) — see cardpointe.js's own
// comment block for the parallel card-side flow; this file is ACH's
// equivalent, reusing the same BILLING_PIN, the same client.payments[]
// log, and the same payment-receipt email.
//
// How money moves:
//   1. Every TMC client is matched to their existing QuickBooks Customer
//      record first (findQuickBooksCustomer) — Heidi's clients are
//      already QuickBooks Customers today, so this reuses that record
//      instead of creating a duplicate one. The match (a QuickBooks
//      Customer id) is stored on the client as qbCustomerId once Heidi
//      confirms it, since name matching alone can be ambiguous.
//   2. saveAchOnFile sends the bank account straight to QuickBooks
//      Payments, which stores it against that Customer id and returns a
//      bank account id. Unlike CardPointe's card iframe, there's no
//      hosted tokenizer for bank accounts here — ACH account/routing
//      numbers aren't under the same PCI card-network scope, so a direct
//      server-side call is normal practice for ACH. The raw numbers pass
//      through this function only in transit; only the returned id and a
//      masked display copy (QuickBooks itself masks the account number
//      in its response) ever get written to Firestore.
//   3. chargeClientAch debits that stored account (an eCheck) and logs
//      the result on the client's payments list — the exact same array
//      CardPointe charges already use, just with provider:"quickbooks-ach"
//      instead of "cardpointe". On an approved charge only, emails a
//      receipt through the same shared Gmail connection
//      (support@themodernconcierge.co).
//   4. removeAchOnFile deletes the stored bank account at QuickBooks and
//      clears it here.
//
// WHY A BILLING PIN: same reasoning as cardpointe.js — see that file's own
// comment block. Reuses the exact same BILLING_PIN secret, so Heidi and
// admin use one PIN for both cards and ACH.
//
// Settings: reuses the QuickBooks params/secrets already set for the
// Scorecard sync (QB_CLIENT_ID, QB_CLIENT_SECRET, QB_ENVIRONMENT,
// QB_TOKEN_ENCRYPTION_KEY) and the existing BILLING_PIN secret from
// CardPointe — nothing new to configure beyond reconnecting QuickBooks
// with the added com.intuit.quickbooks.payment scope (see
// connectQuickBooks in index.html). Firebase params/secrets are shared
// project-wide by name, so defining them again here isn't a second copy.
//
// NOTE ON TESTING: QuickBooks Payments' own sandbox returned a
// consistent, undocumented 401 on the eCheck-create endpoint during
// development (bank-account creation worked fine against the same
// sandbox company). Production QuickBooks Payments is already fully
// active for bank transfers (confirmed in Settings → Payments), so this
// is believed to be a sandbox-only limitation — but the first real charge
// should be a small, controlled test amount before trusting this for a
// real client's subscription.
const crypto = require("crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineString, defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { google } = require("googleapis");

const QB_CLIENT_ID = defineString("QB_CLIENT_ID", { default: "" });
const QB_CLIENT_SECRET = defineString("QB_CLIENT_SECRET", { default: "" });
const QB_ENVIRONMENT = defineString("QB_ENVIRONMENT", { default: "sandbox" });
const QB_TOKEN_ENCRYPTION_KEY = defineString("QB_TOKEN_ENCRYPTION_KEY", { default: "" });
const BILLING_PIN = defineSecret("BILLING_PIN");
const GMAIL_CLIENT_ID = defineString("GMAIL_CLIENT_ID", { default: "" });
const GMAIL_CLIENT_SECRET = defineString("GMAIL_CLIENT_SECRET", { default: "" });
const GMAIL_REDIRECT_URI = defineString("GMAIL_REDIRECT_URI", { default: "https://us-central1-modern-co-dashboard.cloudfunctions.net/gmailOAuthCallback" });
const SECRETS = [BILLING_PIN];

// ---- Duplicated from functions/index.js (QuickBooks OAuth token refresh)
// and cardpointe.js (Gmail receipt sending) rather than imported — index.js
// already requires cardpointe.js, and will require this file too, so
// requiring index.js back from here would be circular. Same self-contained
// style cardpointe.js already established for its own Gmail duplication.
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
function qbAccountingApiBase() {
  return QB_ENVIRONMENT.value() === "production"
    ? "https://quickbooks.api.intuit.com"
    : "https://sandbox-quickbooks.api.intuit.com";
}
// QuickBooks Payments uses a DIFFERENT host than the Accounting API above
// (api.intuit.com, not quickbooks.api.intuit.com) — same OAuth token works
// against both, Intuit just splits the two products onto separate hosts.
function qbPaymentsApiBase() {
  return QB_ENVIRONMENT.value() === "production"
    ? "https://api.intuit.com"
    : "https://sandbox.api.intuit.com";
}
let _qbDiscoveryCache = null;
async function qbDiscoveryDocument() {
  if (_qbDiscoveryCache) return _qbDiscoveryCache;
  const url = QB_ENVIRONMENT.value() === "production"
    ? "https://developer.api.intuit.com/.well-known/openid_configuration"
    : "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration";
  const res = await fetch(url);
  if (!res.ok) {
    console.warn(`QuickBooks discovery document fetch failed (${res.status}) — falling back to hardcoded token endpoint.`);
    return { token_endpoint: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer" };
  }
  _qbDiscoveryCache = await res.json();
  return _qbDiscoveryCache;
}
function isQuickBooksAuthError(err) {
  return err && err.qbAuthError === true;
}
async function qbTokenRequest(params) {
  const { token_endpoint } = await qbDiscoveryDocument();
  const basicAuth = Buffer.from(`${QB_CLIENT_ID.value()}:${QB_CLIENT_SECRET.value()}`).toString("base64");
  const res = await fetch(token_endpoint, {
    method: "POST",
    headers: { Authorization: `Basic ${basicAuth}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json();
  if (!res.ok) {
    const intuitTid = res.headers.get("intuit_tid");
    const err = new Error(`QuickBooks token request failed: ${res.status} intuit_tid=${intuitTid} ${JSON.stringify(data)}`);
    if ((res.status === 400 || res.status === 401) && data && data.error) err.qbAuthError = true;
    throw err;
  }
  return data;
}
async function refreshQuickBooksTokenIfNeeded(tokenDoc) {
  const data = tokenDoc.data();
  if (data.accessTokenExpiresAt > Date.now() + 5 * 60 * 1000) {
    return { ...data, accessToken: decryptSecret(data.accessToken), refreshToken: decryptSecret(data.refreshToken) };
  }
  let tokenData;
  try {
    tokenData = await qbTokenRequest({ grant_type: "refresh_token", refresh_token: decryptSecret(data.refreshToken) });
  } catch (err) {
    if (isQuickBooksAuthError(err)) {
      console.warn("QuickBooks refresh token is no longer valid — clearing stored connection so the app prompts to reconnect.");
      await tokenDoc.ref.delete();
    }
    throw err;
  }
  const now = Date.now();
  const updated = {
    ...data,
    accessToken: encryptSecret(tokenData.access_token),
    refreshToken: encryptSecret(tokenData.refresh_token),
    accessTokenExpiresAt: now + tokenData.expires_in * 1000,
    refreshTokenExpiresAt: now + tokenData.x_refresh_token_expires_in * 1000,
  };
  await tokenDoc.ref.set(updated);
  return { ...updated, accessToken: tokenData.access_token, refreshToken: tokenData.refresh_token };
}
async function withOneRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (isQuickBooksAuthError(err)) throw err;
    console.warn("QuickBooks request failed, retrying once:", err.message);
    return await fn();
  }
}
// Loads the current, valid access token + realm, or throws a clear,
// client-facing error if QuickBooks was never connected / needs reconnect.
async function getQuickBooksAuth() {
  const tokenRef = admin.firestore().collection("qbTokens").doc("main");
  const tokenDoc = await tokenRef.get();
  if (!tokenDoc.exists) {
    throw new HttpsError("failed-precondition", "QuickBooks isn't connected. Connect it from the Scorecard tab first.");
  }
  try {
    return await withOneRetry(() => refreshQuickBooksTokenIfNeeded(tokenDoc));
  } catch (err) {
    if (isQuickBooksAuthError(err)) {
      await tokenRef.delete().catch(() => {});
      throw new HttpsError("failed-precondition", "QuickBooks needs to be reconnected (Scorecard tab) — the connection expired or was revoked.");
    }
    throw new HttpsError("unavailable", "Couldn't reach QuickBooks — try again shortly.");
  }
}

// ---- Gmail receipt sending — duplicated from cardpointe.js, same reasoning ----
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
async function sendEmailViaGmail(to, subject, bodyText) {
  if (!to) return false;
  let oauth2Client;
  try {
    oauth2Client = await getValidGmailOAuth2Client();
  } catch (err) {
    console.error("quickbookspayments sendEmailViaGmail: couldn't load Gmail credentials:", err);
    return false;
  }
  if (!oauth2Client) return false;
  try {
    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    await gmail.users.messages.send({ userId: "me", requestBody: { raw: buildRawEmail(to, subject, bodyText) } });
    return true;
  } catch (err) {
    console.error("quickbookspayments sendEmailViaGmail failed for", to, err);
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
  console.log(`sendPaymentReceipt (ACH): ${client.name || client.email} -> ${sent ? "sent" : "not sent"}`);
}

// ---- Billing PIN check, with lockout — identical to cardpointe.js's own,
// duplicated for the same circular-require reason; shares the exact same
// BILLING_PIN secret value and the exact same billingPinAttempts
// collection, so a lockout triggered from a card action also blocks ACH
// actions and vice versa (one shared lockout, not two independent ones). ----
const PIN_MAX_PER_IP = 5;
const PIN_MAX_GLOBAL = 15;
const PIN_WINDOW_MS = 60 * 60 * 1000;
const PIN_LOCK_MS = 15 * 60 * 1000;
const NOT_SET = ["", "not-set-yet", "none", "placeholder"];
function secretValue(s) {
  try { return (s.value() || "").trim(); } catch (e) { return ""; }
}
function isSet(s) { return !NOT_SET.includes(secretValue(s).toLowerCase()); }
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
      throw new HttpsError("resource-exhausted", "Too many wrong billing PINs. Card/ACH actions are locked for a few minutes. Ask Kaylan if you've forgotten the PIN.");
    }
  }
  const realPin = secretValue(BILLING_PIN);
  if (pin && isSet(BILLING_PIN) && realPin.length >= 6 && sameText(pin, realPin)) {
    return { by: String(by || "Staff").slice(0, 60) };
  }
  await db.runTransaction(async (tx) => {
    for (const [ref, max] of [[ipRef, PIN_MAX_PER_IP], [allRef, PIN_MAX_GLOBAL]]) {
      const d = (await tx.get(ref)).data() || {};
      const fresh = !d.windowStart || now - d.windowStart > PIN_WINDOW_MS;
      const fails = fresh ? 1 : (d.fails || 0) + 1;
      tx.set(ref, { fails, windowStart: fresh ? now : d.windowStart, lockedUntil: fails >= max ? now + PIN_LOCK_MS : (d.lockedUntil || 0) });
    }
  });
  console.warn("Wrong billing PIN (ACH)", { by: by || "", ip: ip.slice(0, 7) + "…" });
  throw new HttpsError("permission-denied", "That billing PIN isn't right.");
}

// One call to the QuickBooks Payments REST API. Returns the parsed JSON body.
async function paymentsApi(method, path, body, requestId) {
  const auth = await getQuickBooksAuth();
  const res = await fetch(`${qbPaymentsApiBase()}/quickbooks/v4/payments/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${auth.accessToken}`,
      "request-Id": requestId || crypto.randomUUID(),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (e) {
    console.error("QuickBooks Payments non-JSON reply", path, text.slice(0, 300));
    throw new HttpsError("unavailable", "QuickBooks sent back something unexpected. Check the QuickBooks dashboard before trying again.");
  }
  if (!res.ok) {
    console.error("QuickBooks Payments HTTP", res.status, path, JSON.stringify(data).slice(0, 400));
    const firstError = data.response && data.response.errors && data.response.errors[0];
    const detail = firstError ? `${firstError.message} (${firstError.moreInfo || firstError.detail || ""})` : (data.message || `HTTP ${res.status}`);
    throw new HttpsError(res.status === 401 ? "failed-precondition" : "unavailable", `QuickBooks Payments error: ${detail}`);
  }
  return data;
}
// Customer "bank-accounts" endpoints live under /quickbooks/v4 like the
// rest of Payments, but nested under /customers/{id} rather than
// /payments/{entity} — a separate helper rather than overloading
// paymentsApi above, since the path shape genuinely differs.
async function customerBankAccountsApi(method, qbCustomerId, subpath, body, requestId) {
  const auth = await getQuickBooksAuth();
  const path = `/quickbooks/v4/customers/${encodeURIComponent(qbCustomerId)}/bank-accounts${subpath || ""}`;
  const res = await fetch(`${qbPaymentsApiBase()}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${auth.accessToken}`,
      "request-Id": requestId || crypto.randomUUID(),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (e) {
    console.error("QuickBooks bank-accounts non-JSON reply", path, text.slice(0, 300));
    throw new HttpsError("unavailable", "QuickBooks sent back something unexpected. Check the QuickBooks dashboard before trying again.");
  }
  if (!res.ok) {
    console.error("QuickBooks bank-accounts HTTP", res.status, path, JSON.stringify(data).slice(0, 400));
    const firstError = data.response && data.response.errors && data.response.errors[0];
    const detail = firstError ? `${firstError.message} (${firstError.moreInfo || firstError.detail || ""})` : (data.message || `HTTP ${res.status}`);
    throw new HttpsError(res.status === 401 ? "failed-precondition" : "unavailable", `QuickBooks error: ${detail}`);
  }
  return data;
}
// Accounting API query — used only to search/match a TMC client against
// their existing QuickBooks Customer record by name. Read-only.
async function qbAccountingQuery(query) {
  const auth = await getQuickBooksAuth();
  const url = `${qbAccountingApiBase()}/v3/company/${auth.realmId}/query?query=${encodeURIComponent(query)}&minorversion=65`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" } });
  const data = await res.json();
  if (!res.ok) {
    console.error("QuickBooks Accounting query failed", res.status, JSON.stringify(data).slice(0, 400));
    throw new HttpsError("unavailable", "Couldn't search QuickBooks customers — try again shortly.");
  }
  return data;
}

function quickBooksPaymentsConfigured() {
  return isSet(BILLING_PIN) && secretValue(BILLING_PIN).length >= 6;
}

// What the app needs to show the ACH setup UI. No secrets.
exports.getQuickBooksPaymentsStatus = onCall({ secrets: SECRETS }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const tokenDoc = await admin.firestore().collection("qbTokens").doc("main").get();
  return {
    quickBooksConnected: tokenDoc.exists,
    pinConfigured: quickBooksPaymentsConfigured(),
    testMode: QB_ENVIRONMENT.value() !== "production",
  };
});

// Searches QuickBooks Customers by display name — a starting point for
// Heidi to confirm the right match, not an automatic/silent link. Escapes
// single quotes per QuickBooks' query-language rules (doubling them, the
// same escaping SQL-like query languages use) since this name is
// user-entered, not a trusted literal.
exports.findQuickBooksCustomer = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { name } = request.data || {};
  if (!name || !String(name).trim()) throw new HttpsError("invalid-argument", "Missing a name to search for.");
  const escaped = String(name).trim().replace(/'/g, "''");
  const data = await qbAccountingQuery(`select Id, DisplayName, PrimaryEmailAddr from Customer where DisplayName like '%${escaped}%' maxresults 10`);
  const customers = ((data.QueryResponse && data.QueryResponse.Customer) || []).map((c) => ({
    id: c.Id,
    name: c.DisplayName,
    email: (c.PrimaryEmailAddr && c.PrimaryEmailAddr.Address) || "",
  }));
  console.log("findQuickBooksCustomer", { by: who.by, searched: name, found: customers.length });
  return { customers };
});

// Links a TMC client to a QuickBooks Customer record Heidi confirmed —
// stored on the client doc so every later ACH action already knows which
// QuickBooks Customer to store/charge against, without re-searching.
exports.linkQuickBooksCustomer = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId, qbCustomerId, qbCustomerName } = request.data || {};
  if (!clientId || !qbCustomerId) throw new HttpsError("invalid-argument", "Missing client or QuickBooks customer.");
  await admin.firestore().collection("clients").doc(clientId).update({
    qbCustomerId: String(qbCustomerId),
    qbCustomerName: String(qbCustomerName || "").slice(0, 120),
    qbCustomerLinkedAt: new Date().toISOString(),
    qbCustomerLinkedBy: who.by,
  });
  return { ok: true };
});

// Read-only: what's already stored in QuickBooks Payments for this
// client's linked Customer, if anything — lets Heidi see an existing bank
// account on file (from before this app existed) instead of assuming one
// needs to be entered from scratch. Masked by QuickBooks itself; nothing
// sensitive ever reaches this app.
exports.checkExistingAchOnFile = onCall({ secrets: SECRETS }, async (request) => {
  await requireBillingPin(request);
  const { qbCustomerId } = request.data || {};
  if (!qbCustomerId) throw new HttpsError("invalid-argument", "Missing QuickBooks customer.");
  let accounts;
  try {
    accounts = await customerBankAccountsApi("GET", qbCustomerId, "");
  } catch (err) {
    // No bank accounts on file reads as a 400/empty list from Intuit in
    // some cases rather than a clean empty array — treat any failure here
    // as "nothing found" rather than surfacing a scary error for what's
    // actually just an empty result.
    return { accounts: [] };
  }
  const list = Array.isArray(accounts) ? accounts : [accounts].filter(Boolean);
  return {
    accounts: list.map((a) => ({
      id: a.id,
      name: a.name,
      last4: String(a.accountNumber || "").replace(/\D/g, "").slice(-4) || String(a.accountNumber || "").slice(-4),
      accountType: a.accountType,
      default: !!a.default,
    })),
  };
});

exports.saveAchOnFile = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId, qbCustomerId, name, accountNumber, routingNumber, accountType, phone } = request.data || {};
  if (!clientId || !qbCustomerId) throw new HttpsError("invalid-argument", "Missing client or QuickBooks customer — link this client to a QuickBooks customer first.");
  if (!name || !/^\d{4,17}$/.test(String(accountNumber || "")) || !/^\d{9}$/.test(String(routingNumber || ""))) {
    throw new HttpsError("invalid-argument", "Missing or invalid bank account details — routing number must be 9 digits, account number 4-17 digits.");
  }
  const validTypes = ["PERSONAL_CHECKING", "PERSONAL_SAVINGS", "BUSINESS_CHECKING", "BUSINESS_SAVINGS"];
  if (!validTypes.includes(accountType)) throw new HttpsError("invalid-argument", "Missing or invalid account type.");
  const digitsPhone = String(phone || "").replace(/\D/g, "");
  if (digitsPhone.length !== 10) throw new HttpsError("invalid-argument", "Phone number must be 10 digits.");

  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const profileRef = db.collection("achProfiles").doc(clientId);
  const [clientSnap, oldSnap] = await Promise.all([clientRef.get(), profileRef.get()]);
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");

  const created = await customerBankAccountsApi("POST", qbCustomerId, "", {
    name: String(name).slice(0, 64),
    accountNumber: String(accountNumber),
    routingNumber: String(routingNumber),
    accountType,
    phone: digitsPhone,
  });
  if (!created || !created.id) {
    throw new HttpsError("failed-precondition", "QuickBooks didn't accept this bank account. Nothing was saved.");
  }

  const now = new Date().toISOString();
  const last4 = String(accountNumber).slice(-4);
  await profileRef.set({
    bankAccountId: String(created.id),
    qbCustomerId: String(qbCustomerId),
    last4,
    accountType,
    testMode: QB_ENVIRONMENT.value() !== "production",
    addedAt: now,
    addedBy: who.by,
  });
  await clientRef.update({
    achOnFile: {
      provider: "quickbooks",
      last4,
      accountType,
      bankName: String(name).slice(0, 60),
      testMode: QB_ENVIRONMENT.value() !== "production",
      addedAt: now,
      addedBy: who.by,
    },
  });
  // Replacing a bank account: drop the old one so it can't be charged by
  // mistake, same reasoning as saveCardOnFile in cardpointe.js.
  const old = oldSnap.data();
  if (old && old.bankAccountId && old.bankAccountId !== String(created.id)) {
    await customerBankAccountsApi("DELETE", old.qbCustomerId || qbCustomerId, `/${old.bankAccountId}`).catch((e) => console.warn("saveAchOnFile: old bank account delete failed", e.message));
  }
  return { ok: true, last4 };
});

// Many TMC clients already have a bank account on file in QuickBooks from
// before this app existed — this links one of those (found via
// checkExistingAchOnFile) to the client WITHOUT creating a new one in
// QuickBooks, so Heidi never has to retype a number that's already there.
// Re-fetches the account from QuickBooks itself rather than trusting
// whatever the browser round-tripped back, same reasoning as everywhere
// else in this file that only ever stores what QuickBooks confirms.
exports.adoptExistingAchOnFile = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId, qbCustomerId, bankAccountId } = request.data || {};
  if (!clientId || !qbCustomerId || !bankAccountId) throw new HttpsError("invalid-argument", "Missing client, QuickBooks customer, or bank account.");
  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const clientSnap = await clientRef.get();
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");
  const account = await customerBankAccountsApi("GET", qbCustomerId, `/${bankAccountId}`);
  if (!account || !account.id) throw new HttpsError("not-found", "QuickBooks didn't recognize this bank account.");
  const now = new Date().toISOString();
  const last4 = String(account.accountNumber || "").replace(/\D/g, "").slice(-4);
  await db.collection("achProfiles").doc(clientId).set({
    bankAccountId: String(account.id),
    qbCustomerId: String(qbCustomerId),
    last4,
    accountType: account.accountType,
    testMode: QB_ENVIRONMENT.value() !== "production",
    addedAt: now,
    addedBy: who.by,
    adopted: true,
  });
  await clientRef.update({
    achOnFile: {
      provider: "quickbooks",
      last4,
      accountType: account.accountType,
      bankName: String(account.name || "").slice(0, 60),
      testMode: QB_ENVIRONMENT.value() !== "production",
      addedAt: now,
      addedBy: who.by,
      adopted: true,
    },
  });
  return { ok: true, last4 };
});

exports.chargeClientAch = onCall({ secrets: SECRETS, timeoutSeconds: 120 }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId, amount, type, description, requestId } = request.data || {};
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!clientId || !(amt > 0)) throw new HttpsError("invalid-argument", "Missing client, or amount must be greater than $0.");
  if (amt > 25000) throw new HttpsError("invalid-argument", "That's over $25,000. Charge amounts that large directly in QuickBooks.");
  if (!/^[A-Za-z0-9]{8,19}$/.test(String(requestId || ""))) throw new HttpsError("invalid-argument", "Missing charge id. Reload the page and try again.");

  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const [clientSnap, profSnap] = await Promise.all([clientRef.get(), db.collection("achProfiles").doc(clientId).get()]);
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");
  const bank = profSnap.data();
  if (!bank || !bank.bankAccountId) throw new HttpsError("failed-precondition", "No bank account on file for this client yet.");
  const liveNow = QB_ENVIRONMENT.value() === "production";
  if (!!bank.testMode === liveNow) {
    throw new HttpsError("failed-precondition", "This bank account was saved in test mode. Remove it and add the client's bank account again now that live processing is on.");
  }

  // Same double-charge guard CardPointe charges use — one shared
  // paymentAttempts collection, keyed by a globally-unique requestId, so
  // a double-click or retry can't charge twice regardless of which
  // processor it's against.
  const attemptRef = db.collection("paymentAttempts").doc(String(requestId));
  try {
    await attemptRef.create({ clientId, amount: amt, status: "pending", by: who.by, at: new Date().toISOString(), provider: "quickbooks-ach" });
  } catch (e) {
    throw new HttpsError("already-exists", "This charge was already sent. Check the payment list before charging again.");
  }

  const base = {
    id: String(requestId),
    amount: amt,
    type: type === "one-time" ? "one-time" : "recurring",
    description: String(description || "").slice(0, 200),
    provider: "quickbooks-ach",
    card: `Bank account ending ${bank.last4}`,
    testMode: !liveNow,
    processedAt: new Date().toISOString(),
    processedBy: who.by,
  };

  let r;
  try {
    r = await paymentsApi("POST", "echecks", {
      bankAccountOnFile: bank.bankAccountId,
      paymentMode: "WEB",
      amount: amt.toFixed(2),
      description: base.description || "Payment",
    }, String(requestId));
  } catch (err) {
    const payment = { ...base, status: "check", note: "No clear answer from QuickBooks. Check the QuickBooks dashboard before charging again." };
    await clientRef.update({ payments: admin.firestore.FieldValue.arrayUnion(payment) });
    await attemptRef.update({ status: "check", error: String(err.message || err).slice(0, 300) });
    throw err instanceof HttpsError ? err : new HttpsError("unavailable", "QuickBooks didn't answer clearly, so we don't know if this went through. It's marked \"check\" on the payment list.");
  }

  // eCheck status starts PENDING and settles over days (unlike a card
  // charge's immediate approve/decline) — "succeeded" here means
  // QuickBooks accepted the debit request, not that it's already cleared.
  const accepted = r.status === "SUCCEEDED" || r.status === "PENDING";
  const payment = {
    ...base,
    status: accepted ? "succeeded" : "declined",
    providerTxnId: String(r.id || ""),
    achStatus: r.status || "",
    note: accepted ? "" : "Declined by QuickBooks.",
  };
  await clientRef.update({
    payments: admin.firestore.FieldValue.arrayUnion(payment),
    ...(accepted ? { "achOnFile.lastChargedAt": payment.processedAt } : {}),
  });
  await attemptRef.update({ status: payment.status, providerTxnId: payment.providerTxnId });
  if (accepted) await sendPaymentReceipt(clientSnap.data(), payment);
  return { ok: accepted, payment };
});

exports.removeAchOnFile = onCall({ secrets: SECRETS }, async (request) => {
  const who = await requireBillingPin(request);
  const { clientId } = request.data || {};
  if (!clientId) throw new HttpsError("invalid-argument", "Missing client.");
  const db = admin.firestore();
  const profileRef = db.collection("achProfiles").doc(clientId);
  const bank = (await profileRef.get()).data();
  if (bank && bank.bankAccountId && bank.qbCustomerId) {
    await customerBankAccountsApi("DELETE", bank.qbCustomerId, `/${bank.bankAccountId}`).catch((e) => console.warn("removeAchOnFile: QuickBooks delete failed", e.message));
  }
  await profileRef.delete();
  await db.collection("clients").doc(clientId).update({ achOnFile: admin.firestore.FieldValue.delete() });
  console.log("ACH bank account removed", { clientId, by: who.by });
  return { ok: true };
});
