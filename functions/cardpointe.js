// CardPointe (CardConnect) card-on-file charging — scaffolded ahead of the
// actual API credentials from our new payment-processing partner. Nothing
// here talks to CardPointe yet: CARDPOINTE_MERCHANT_ID/API_KEY/SITE are
// empty until the partner hands those over, and chargeClientCard throws a
// clear "not connected yet" error in that case rather than pretending to
// succeed. Card numbers must never pass through this app or get stored in
// Firestore — once connected, cards are collected client-side via
// CardPointe's hosted tokenizer (CardSecure), which hands back only a
// token; saveCardOnFile only ever accepts that token, never a raw PAN.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineString } = require("firebase-functions/params");
const admin = require("firebase-admin");

const CARDPOINTE_MERCHANT_ID = defineString("CARDPOINTE_MERCHANT_ID", { default: "" });
const CARDPOINTE_API_KEY = defineString("CARDPOINTE_API_KEY", { default: "" });
const CARDPOINTE_SITE = defineString("CARDPOINTE_SITE", { default: "" }); // e.g. "fts" -> https://fts.cardpointe.com

function requireStaff(request) {
  const role = request.auth && request.auth.token && request.auth.token.role;
  if (role !== "admin" && role !== "team") {
    throw new HttpsError("permission-denied", "Sign in as staff to do this.");
  }
  return role;
}

function cardpointeConfigured() {
  return !!(CARDPOINTE_MERCHANT_ID.value() && CARDPOINTE_API_KEY.value() && CARDPOINTE_SITE.value());
}

exports.saveCardOnFile = onCall(async (request) => {
  const role = requireStaff(request);
  const { clientId, token, last4, brand, expMonth, expYear, nameOnCard } = request.data || {};
  if (!clientId || !token || !last4) {
    throw new HttpsError(
      "invalid-argument",
      "Missing client or card token — card details must come from the hosted tokenizer, never typed directly into this app."
    );
  }
  await admin.firestore().collection("clients").doc(clientId).update({
    cardOnFile: {
      token,
      last4,
      brand: brand || "",
      expMonth: expMonth || "",
      expYear: expYear || "",
      nameOnCard: nameOnCard || "",
      addedAt: new Date().toISOString(),
      addedBy: role === "admin" ? "Admin" : request.auth.token.assistantId || "",
    },
  });
  return { ok: true };
});

exports.chargeClientCard = onCall(async (request) => {
  const role = requireStaff(request);
  const { clientId, amount, type, description } = request.data || {};
  if (!clientId || !(Number(amount) > 0)) {
    throw new HttpsError("invalid-argument", "Missing client, or amount must be greater than $0.");
  }
  if (!cardpointeConfigured()) {
    throw new HttpsError(
      "failed-precondition",
      "Card processing isn't connected yet — CardPointe credentials haven't been added. Process this one in QuickBooks for now."
    );
  }

  const db = admin.firestore();
  const clientRef = db.collection("clients").doc(clientId);
  const clientSnap = await clientRef.get();
  if (!clientSnap.exists) throw new HttpsError("not-found", "Client not found.");
  const card = (clientSnap.data() || {}).cardOnFile;
  if (!card || !card.token) {
    throw new HttpsError("failed-precondition", "No card on file for this client yet.");
  }

  // --- Real CardPointe call goes here once the partner's docs are in hand.
  // Expected shape to confirm against their actual docs before wiring in
  // (CardPointe REST "authcapture" endpoint):
  //   POST https://{CARDPOINTE_SITE}.cardpointe.com/cardconnect/rest/auth
  //   Basic Auth per the partner's setup; body includes:
  //     { merchid: CARDPOINTE_MERCHANT_ID, account: card.token,
  //       amount: Number(amount).toFixed(2), capture: "y" }
  //   On success, log a payment record:
  //     const payment = { id: db.collection("_").doc().id, amount: Number(amount),
  //       type: type || "recurring", description: description || "",
  //       status: "succeeded", provider: "cardpointe", providerTxnId: result.retref,
  //       processedAt: new Date().toISOString(),
  //       processedBy: role === "admin" ? "Admin" : request.auth.token.assistantId || "" };
  //     await clientRef.update({ payments: admin.firestore.FieldValue.arrayUnion(payment) });
  //     return { ok: true, payment };
  throw new HttpsError(
    "unimplemented",
    "CardPointe credentials are set, but the actual charge call isn't wired up yet — confirm the API shape against the partner's docs, then finish this function."
  );
});
