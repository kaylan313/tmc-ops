# Handoff: card payments (CardPointe through Sprocket)

Branch `hannah-cardpointe-payments`. Built 2026-12-10 by Hannah. Needs Kaylan to deploy (Firebase CLI).
Checked in preview mode only (`index.html?preview`). It has **not** run against CardPointe yet, because we don't have test credentials.

## What it does
Each client's **Payment Setup** section gets a Card on file area. Admin and the Docs & Billing Lead (Heidi) can:
- **Add / Replace card.** The card is typed into CardPointe's own secure form (an iframe). CardPointe runs a $0 check and saves the card as a profile. TMC Ops keeps only the brand, last 4 and expiry.
- **Charge card.** Pick an amount, type (recurring or one-time) and description. Approved and declined charges are both logged in the client's payment list. On an approved charge, the client also gets a plain-text receipt by email (from support@themodernconcierge.co, via the same shared Gmail connection used elsewhere in the app) — added Dec 2026.
- **Remove card.** The card is deleted at CardPointe. Payment history stays.

Every card action asks for the **billing PIN**.

## Why a billing PIN
The app still signs every visitor in anonymously, and `settings/access` (with the access codes) can be read from any session. So the server can't trust who's calling. The PIN is a server-only secret; tell it only to admin and Heidi. After 5 wrong tries from one connection, or 15 in an hour overall, card actions lock for 15 minutes. When the per-role login project is done, replace the PIN with a role check.

## Setup (Kaylan)
**Never commit these values. The repo and this folder are public.**

1. Ask Sprocket for **test (UAT) credentials** first: Merchant ID, API username, API password and site (usually `fts-uat`).
2. In `functions/.env.modern-co-dashboard`, add:
   ```
   CARDPOINTE_MERCHANT_ID=...
   CARDPOINTE_SITE=fts-uat
   ```
3. Set the secrets:
   ```
   firebase functions:secrets:set CARDPOINTE_API_USER
   firebase functions:secrets:set CARDPOINTE_API_PASSWORD
   firebase functions:secrets:set BILLING_PIN        # 6+ characters
   ```
   If you need to deploy before Sprocket sends anything, set the two CardPointe secrets to `not-set-yet`. The app will show "Not connected yet."
4. Deploy with `firebase deploy --only functions,firestore:rules`.
5. In Cloud Run, grant `allUsers` the **Cloud Run Invoker** role on `getcardpointestatus`, `savecardonfile`, `chargeclientcard` and `removecardonfile`, the same as the other callables. These functions check the PIN themselves.
6. Ask Sprocket to allow our site address (themodernco.netlify.app) to use the **iFrame tokenizer**, if CardPointe requires that.
7. Test with CardPointe test cards: add a card, charge $1.00, charge a declining amount, then remove the card. Check that each one appears in the CardPointe dashboard.
8. Go live: change `CARDPOINTE_SITE` to the live site, set the live Merchant ID and secrets, then redeploy. Cards saved in test mode refuse to charge on live, so re-add them.

## Notes
- Double charges are blocked. Each charge window has a one-time id, so clicking twice or retrying can't charge twice. If CardPointe doesn't give a clear answer, the server asks CardPointe about that order before giving up and marks it **"Check CardPointe."**
- The CardPointe profile ids live in `cardProfiles/{clientId}`. The database rules block browsers from reading or writing it, so nobody can swap which card gets charged.
- The client gets an emailed receipt automatically on an approved charge, but nothing is created in QuickBooks itself yet — still mark the sales receipt by hand there for the accounting record.
- Still to do: an automatic monthly charge on the renewal date, a link clients can use to enter their own card, refunds, ACH/bank-account support (cards only right now), and creating the actual sales receipt record in QuickBooks (not just emailing the client).
- **The payment-link + cash-discount/ACH feature is a separate integration, not an extension of this one.** Sprocket confirmed (Dec 2026) that CardPointe no longer supports cash discounting at the gateway — it now requires a certified partner, **Biller Genie Connect ("BG Connect")**, which Sprocket provides at no charge. BG Connect is what adds the 4% to the card total and offers ACH at the original price on the same screen; it needs its own API keys from Sprocket/Biller Genie, separate from the CardPointe credentials above. Kaylan has a contact (Wes) who can get the BG Connect keys and docs. Don't build the payment-link/surcharge feature against CardPointe's API — wait for real BG Connect documentation.
