# WhatsApp dispatch hardening

The dashboard can pause sends handled by its customer dispatch service. The
pause takes effect at the next sender check. Requests that have passed the check
may still reach Meta. An independent Meta credential, WhatsApp Business app
session, or integration operated by another provider can continue to send.
Review and remove those grants in Meta where appropriate. A local disconnect
records that the remote grant needs review and does not revoke it.

An account owner can call `POST /api/whatsapp/account/{id}/outbound-pause` with
`{"paused":true,"scope":"phone"}`. Use `"scope":"customer"` for the account's
customer and `"paused":false` to resume. The customer-wide action requires the
provisioning owner for an organization or the account owner for a legacy
owner-scoped customer. Resume requires an audit entry. Review and explicitly
recreate held work using the current connection and recipient data. Jobs that
may have reached Meta need reconciliation before anyone recreates them.

## Migration and rollout

1. Test in an isolated environment with fixture accounts and mocked Meta
   responses. Confirm that every application replica and worker serving the
   tenant is on the new revision before reopening customer traffic. Drain
   in-flight calls before cutover. Older workers can still dispatch jobs that
   this version would hold.
2. Create the `whatsappsendquotas` collection and a TTL index on
   `{ expiresAt: 1 }` with `expireAfterSeconds: 0`. Production disables
   Mongoose auto-indexing. Confirm the built-in unique `_id` index and majority
   writes. The quota has customer limits of 60 per UTC minute and 1,000 per UTC
   day, and sender limits of 20 per UTC minute and 250 per UTC day. API
   keys have a separate allowance of 15 per UTC minute and 200 per UTC day
   within the customer. Template creation is capped at ten per customer and
   five per sender per UTC day. Broadcasts are capped at 50 recipients. Unused reservations are intentionally not
   released after errors.
3. Inventory existing WhatsApp account rows, including `numberClaimed`, the
   Phone Number ID, WABA, credentials, and owner or organization. Verify these
   against trusted Meta records before correcting a mapping. Check legacy
   customer data for global or owner-only Contact uniqueness before widening
   contact support to multiple senders. Preserve ambiguous rows for review.
4. Inventory existing scheduled campaigns, send jobs, and inbound webhook
   journal rows. Existing campaigns and queued sends without the new binding
   require review. Existing inbound rows without verified provenance are
   preserved and excluded from replay. Avoid filling in binding or signature
   fields on historical rows. Use independently verified source records to
   recover any work that must be recreated. After an ambiguous outbound
   attempt, inspect the durable reservation and Meta delivery evidence before
   authorizing a replacement.
5. Verify customer webhook destinations use public IPv4 DNS and HTTPS on port
   443, with no redirects. Verify trusted Meta media hosts in staging and
   confirm inbound Coexistence delivery includes the phone and WABA mapping.
   Watch held jobs, quota denials, signature rejections, and media mirror
   failures during rollout. Keep the queues paused during any rollback to a
   version without these controls.

## Remaining coverage

- Add recent authentication, second-person approval, and approvals bound to
  immutable template versions, recipient sets, schedules, and budgets.
- Add limits for other high-impact actions, template change approvals, spend accounting,
  request idempotency for direct sends, and automated Meta reconciliation.
  The current suppression check recognizes inbound STOP and UNSUBSCRIBE for
  the sender. Explicit consent evidence and verified re-subscription still
  need a workflow.
- Complete the audit of support privileges, tenant and attachment reads, imports,
  exports, media uploads, OAuth and onboarding asset validation, Meta app/grant
  ownership, session revocation, and API key lifecycle. Confirm the separately
  implemented platform OTP path has a dedicated sender and appropriate limits.
- Add read-only customer dashboards, alerting, tamper-resistant audit storage,
  and a persistent record of requests in flight across all dispatch paths.
  Queue reservations provide evidence for queued attempts. The remote grant
  review flag requires an operator to verify and resolve the grant in Meta.

[Meta Webhooks documentation](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/) ·
[Meta media download reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/media/media-download-api/)
