# Webhook setup

## Registering the webhook URL with Meta

In your Meta App's WhatsApp product configuration:

- **Callback URL**: `https://<your-domain>/webhook` (also reachable at
  `/api/whatsapp/webhook` — both are mounted to the same handler in
  `backend/src/app.js`).
- **Verify token**: any string you choose — set it as
  `WHATSAPP_WEBHOOK_VERIFY_TOKEN` in the backend's environment
  (`nextjs/.env.example`) and enter the exact same value in the Meta App
  dashboard.
- **Subscribe to**: at minimum the `messages` field. This app also parses
  message `statuses` (delivered/read/failed) from the same field.
  If you offer Coexistence, also subscribe to `history`,
  `smb_message_echoes` and `smb_app_state_sync` — without them a
  coexistence number onboards successfully and then never delivers chat
  history, WhatsApp-Business-app messages, or contacts. See
  `COEXISTENCE.md`.

## The verification handshake (`GET /webhook`)

Meta sends `GET /webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...`
once when you save the callback URL. `verifyWebhook` in
`backend/src/controllers/whatsappController.js` checks the verify token
against `WHATSAPP_WEBHOOK_VERIFY_TOKEN` (via
`nextjs/lib/config/graphApi.ts`'s `getWebhookVerifyToken()`, which also
accepts the legacy `WHATSAPP_VERIFY_TOKEN`/`VERIFY_TOKEN` names) and
echoes back `hub.challenge` on success.

## Per-WABA subscription (not just the App-level callback)

Registering the callback URL at the App level isn't enough on its own —
each WABA also needs the app subscribed to it specifically. This app
handles that automatically: `subscribeAppToWaba({wabaId, accessToken})`
calls `POST /{waba-id}/subscribed_apps` at the end of both the Embedded
Signup and manual connect flows, so a newly connected number starts
receiving webhooks with no manual step.

## Signature verification (`POST /webhook`)

Every inbound webhook delivery is HMAC-SHA256 verified before anything
else runs:

```
X-Hub-Signature-256: sha256=<hex-hmac-of-raw-body-using-META_APP_SECRET>
```

The Next.js handler computes the HMAC over the unmodified request bytes and
compares it in constant time. Missing secrets and missing or invalid
signatures return 403. Both WhatsApp webhook routes enforce this check.

## Multi-product webhook URLs

If the same Meta App is also subscribed to other products (Page,
Instagram) sharing this URL, `receiveWebhook` checks the payload's
top-level `object` field and acknowledges-but-ignores anything that isn't
`whatsapp_business_account`, rather than attempting to parse a
differently-shaped payload as WhatsApp data.

## Fast-ack pattern

Meta expects a fast `200` and will retry deliveries that don't get one
promptly — and eventually disables a subscription that keeps timing out.
The receiver verifies the signature and journals the verified envelope in
MongoDB before acknowledging it. The BullMQ worker loads that journal
record before processing messages, downloads, and automation. If Redis is
unavailable, the replay scheduler requeues verified envelopes from MongoDB.
If MongoDB cannot persist the envelope, the endpoint returns 503 so Meta
can retry. A phone-bearing event must match the claimed Phone Number ID
and the WABA ID from the signed event.

A queue with no consumer is the other half of this: if every replica runs
with `RUN_BACKGROUND_JOBS=false`, deliveries are accepted, acknowledged
`200`, and never processed. See the diagnostics below.

## Coexistence fields

`history`, `smb_message_echoes` and `smb_app_state_sync` arrive on this
same endpoint, distinguished by `entry[].changes[].field`, and are handled
by `nextjs/lib/services/coexistenceService.ts`. They are parsed up front,
before the fast ack above, and processed history-first, so backfilled
messages land before live traffic. Full detail — including why
echoes never trigger Auto Reply and never reopen the 24-hour window — is
in `COEXISTENCE.md`.

## Idempotency

Duplicate deliveries (Meta's own retries) are de-duplicated before
triggering side effects like auto-replies — look for the `isDuplicate`
check in `receiveWebhook` if extending this logic.

## Diagnosing "configured, but nothing arrives"

A verified subscription proves the GET handshake passed, which needs only
the verify token. It says nothing about the app secret, the WABA
subscription, the queue worker, or whether a stored message has an owner —
each of which fails silently and independently.

`GET /api/whatsapp/webhook-diagnostics` (admin) walks all five stages in
delivery order and names the first broken one; the same report is rendered
at Administration → Meta configuration → "Inbound message delivery".
Stage-by-stage explanations of each verdict are in `TROUBLESHOOTING.md`
under "Webhook not receiving messages".

Two of its inputs are worth knowing about on their own:

- **Delivery counters** (`lib/whatsapp/webhookTelemetry.ts`) record what
  reached the endpoint and what was done with it. They are what separates
  "Meta has never called us" from "Meta calls us and we return 403" — the
  same symptom with opposite fixes. Best-effort and Redis-backed; an
  unreachable Redis makes them unavailable, not wrong.
- **Rejection logs.** Every 403 is logged with its reason. Previously a
  refused delivery was silent on both sides: Meta keeps the response body
  to itself, and nothing here said a word.
