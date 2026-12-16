# Human Again marketplace payment readiness

## Validated architecture

Human Again is the intermediary. Customer Checkout charges the Human Again platform account. The platform pays Stripe processing costs, refunds and chargebacks. Each paid booking snapshots a 15% platform commission and the host's entitlement. A verified payment issues tickets immediately; a separate Connect transfer is permitted only after host reconfirmation, attendance, submitted and approved completion, a configurable 24-hour review window, and no unresolved customer or card dispute. A Stripe transfer to the connected account is recorded separately from a bank payout. This is **not escrow**. No architectural redesign is planned for this milestone.

Hosts can create draft experiences before payout setup. Paid bookings require host approval and a payout-ready recipient. Embedded Stripe onboarding inside the Human Again dashboard collects identity, banking, consent and required verification; D1 stores no raw bank or identity details. Human Again supplies the public host profile URL and activity description where Stripe accepts them. Viewing masked payout details needs only the 30-day Human Again session; changing the bank account requires a single-use, session-bound, eight-digit email code. Stripe's required verification still applies. The legacy Express test account was not migrated into the recipient configuration. Sarah's Northwood Experiences test account and its experiences are preserved.

Staging validation results, including the CAD 34 transfer awaiting bank payout, are in [staging validation](staging-validation.md). Staging and production checkout and automatic settlement are disabled by default. Do not enable live payments without explicit production approval.

## Production gates

1. Obtain written confirmation from Stripe that this Canadian platform may use its selected Accounts v2 `dashboard:none` recipient configuration, full service agreement, embedded onboarding, `stripe_transfers` capability, and separate charges and transfers. Confirm business-of-record presentation, platform responsibility for fees/losses, reserve/negative-balance rules, cross-border scope, and any additional review or approval. An active sandbox capability is not production approval. [Accounts v2 configuration](https://docs.stripe.com/connect/accounts-v2/connected-account-configuration), [service agreements](https://docs.stripe.com/connect/service-agreement-types), [separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers).
2. Confirm Canadian timing and permitted funds-retention limits with Stripe and counsel. Validate that manual platform payouts or reserves prevent the platform bank account from consuming outstanding host obligations. A `transfer_group` is a reference, not a reserve. Establish liquidity for refunds and disputes after transfers. [Payout schedules](https://docs.stripe.com/connect/manage-payout-schedule).
3. Finish the pending sandbox bank-payout, failed-payout recovery, duplicate/out-of-order payout webhook and replacement-bank tests on an isolated recipient. Reconcile source charge, processing fees, commission, transfer, connected payout and any reversal. Do not mark a host paid merely because a transfer exists or a payout is expected to arrive. [Stripe payout event types](https://docs.stripe.com/api/events/types).
4. Have Canadian counsel and a privacy lead review customer and host agreements, cancellation/no-show and refund terms, dispute evidence workflow, host identity and consent notices, retention/deletion, tax/GST/HST treatment, and platform/host responsibilities. Record ownership and effective versions before launch. These are open reviews, not claims of legal compliance.
5. Complete accessibility, mobile and customer/host flow work in the [launch audit](launch-audit.md), security review, operational runbooks and release monitoring. Approve production checkout and live keys only in a separate controlled change.

## Cost model to confirm against the actual Stripe contract

| Cost | Public Canadian reference | Accounting treatment |
| --- | --- | --- |
| Domestic card processing | 2.9% + CA$0.30 per successful charge | Platform cost, separate from the 15% commission and host entitlement. Actual sandbox CAD 40 charge recorded CA$1.78. |
| Connect platform pricing | CA$2 per monthly active account, plus 0.25% + CA$0.25 per payout sent | Record when billed; a transfer into a connected balance is not a bank payout. |
| Refunds | Processing fee treatment and any refund fees depend on payment method and contract | Do not assume the original processing fee is returned; reconcile the actual Stripe balance transactions. |
| Disputes | Dispute fee and possible reversal depend on contract, region and outcome | Platform bears chargeback exposure; use actual Stripe fee records for accounting. |
| Other | International cards, FX, cross-border or instant payouts may add charges | Out of scope until supported markets and methods are approved. |

Sources: [Stripe Canada payments pricing](https://stripe.com/en-ca/pricing), [Stripe Canada Connect pricing](https://stripe.com/en-ca/connect/pricing), [Stripe refunds](https://docs.stripe.com/refunds), [Stripe disputes](https://docs.stripe.com/disputes). These are published reference prices; confirm account-specific terms before live use.
