# Staging marketplace validation — 2026-12-16

All names, bookings, cards, connected accounts and transfers below are **sandbox test data**. Northwood Experiences is Sarah's existing test host. No production data or live payments were used. This record separates a Stripe transfer to a connected balance from a bank payout.

## Passed

| Area | Evidence and result |
| --- | --- |
| Host approval and payouts | Northwood Experiences was approved in staging; its dashboard showed the approved status and verified, masked Canadian bank summary. Repeated setup requests reused the same connected account. |
| Experience and customer flow | The Analog Afternoon, Create, Georgetown, CAD 20.00, 120 minutes, capacity 10, displayed dollar pricing; sandbox Checkout confirmed bookings, issued tickets and email, and reduced available capacity. Duplicate booking/oversell controls were exercised. |
| Delivery | Host reconfirmation, guest check-in, duplicate check-in rejection, no-show report, completion submission, admin review and 24-hour review-window gate were exercised. No transfer occurred at purchase or solely on elapsed time. |
| Refunds and disputes | A three-ticket CAD 60 booking retained CAD 34 host entitlement after one CAD 20 ticket refund, then reached zero after the remaining refunds. A separate CAD 20 host-cancelled booking was refunded. A CAD 20 card-disputed booking has a CAD 17 blocked obligation, no transfer, and an open customer host-no-show report. |
| Transfer and idempotency | A completed CAD 40 booking produced one CAD 34 transfer, `tr_3UnMnMHOv5rK1KHn1ywfA7QW`; repeat release returned the same ID. D1 records one attempt and state `bank_payout_pending`. |
| Webhook ordering | An actual Stripe dispute event arrived before the payment row. The handler was corrected to return retryable failure rather than silently marking it processed. Replaying the event recorded the dispute and blocked the obligation; D1 shows the event processed on attempt 2. |
| Bank-change step-up | Valid, invalid, expired, reused and unauthorized-session code paths were exercised in staging. Codes are bound to the host session, expire after 15 minutes, are single-use, and grant a 10-minute authorization. Request and confirmation limits remain in force. Sarah's verified bank account was not replaced. |
| Sessions | Host session remained authenticated after browser reload; server session and secure HttpOnly cookie have 30-day expiry. Logging in an admin in the same browser profile replaces that profile's host cookie, so separate profiles are required for concurrent host/admin browser work. |

## Pending or unverified

| Area | Status and required follow-up |
| --- | --- |
| Bank payout | **Pending.** D1 has no connected payout record and the CAD 34 obligation remains `bank_payout_pending`; do not claim it was paid. Stripe CLI authorization could not be completed on 2026-12-16, so Stripe's latest connected balance/payout status was not independently rechecked. Recheck the connected account's sandbox payout and match its balance transactions to the transfer before changing the obligation to paid. |
| Failed bank payout and recovery | **Not end-to-end verified.** No safe isolated failed-payout fixture was available without Stripe API authorization; do not alter Sarah's verified bank account. Exercise `payout.failed` and a subsequent successful payout on an isolated sandbox recipient, assert the obligation returns to failed/pending as appropriate and that the original host transfer remains singular. |
| Bank account replacement | **Not performed.** Step-up authorization behavior passed, but actual replacement was intentionally left untested to preserve Sarah's verified sandbox details. Use an isolated sandbox recipient to verify Stripe's mandatory embedded verification and webhook updates. |
| Webhook replay | **Partial.** The dispute race and transfer duplicate prevention passed. Replay duplicate Checkout, refund, dispute and payout events against staging and verify ticket, refund, transfer and allocation counts remain unchanged. |
| Separate browser profiles | **Pending browser proof.** The Human host profile was used; a distinct admin profile should be used for simultaneous browser testing without cycling the host session. |
| Financial reconciliation | **Partial.** The CAD 40 booking snapshots CAD 6 commission, CAD 34 host entitlement and CAD 1.78 Stripe processing cost. D1 records CAD 6.38 total processing costs across four test charges. Connect payout fees and actual bank disbursement cannot be reconciled until a payout exists. |

At the final D1 check: four host obligations were present: CAD 34 bank payout pending, CAD 17 blocked by dispute, and two refunded obligations at zero. Fourteen webhook events were processed; none remained failed. There were zero connected payout rows. `PAYMENTS_ENABLED=false` and `SETTLEMENTS_ENABLED=false` remain the staging and committed defaults. Live commerce is disabled.
