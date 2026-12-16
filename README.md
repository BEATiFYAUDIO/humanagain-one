# Human Again

Human Again is a marketplace for in-person experiences. This repository contains the customer, host and admin frontend and a Cloudflare Worker API backed by D1 and R2. The validated staging baseline uses Stripe sandbox separate charges and transfers: Human Again collects ticket payments, issues tickets after verified payment, and releases host earnings only after event completion, attendance and dispute review. The default marketplace commission is 15%.

**Live payments are disabled.** `PAYMENTS_ENABLED=false` and `SETTLEMENTS_ENABLED=false` are the committed defaults. Staging checkout was enabled only for the sandbox lifecycle exercise and is disabled again. Never copy sandbox data or credentials into production.

## Local development

Use Node 22.19 or newer. Run `npm ci`, `npm run db:local`, `npm run dev` and `npm test`. Serve static files from `http://localhost:8000` for browser testing. `.dev.vars.development` needs a random `SESSION_SECRET` of at least 32 characters; it is gitignored. `npm run build:staging` copies public assets to `dist-staging` and points them to the same-origin staging Worker. `npm run deploy:staging` builds and deploys it.

## Staging baseline

Staging runs at [humanagain-api-staging.humanagain-one.workers.dev](https://humanagain-api-staging.humanagain-one.workers.dev), with `humanagain-staging` D1, `humanagain-staging-images` R2, Resend sandbox mail, and Stripe sandbox Connect webhooks. The Northwood Experiences account is Sarah's existing **test host**, approved and payout-ready. The Analog Afternoon was used to validate paid bookings, ticket delivery, attendance, cancellation, refunds, a dispute, and a CAD 34 host transfer. The transfer is **not** a verified bank payout; no amount is labelled paid to bank. Results and pending checks are in [staging validation](docs/staging-validation.md) and [marketplace readiness](docs/stripe-intermediary-readiness.md).

Hosts have 30-day, secure, HttpOnly, SameSite=Lax sessions. Viewing masked payout details uses the existing session; changing bank details requires a session-bound, short-lived email code. Public host profiles supply the website URL Stripe requests. Sensitive bank and identity details are collected by Stripe's embedded component, not D1. Host/admin/booking/ticket API responses use private, no-store cache headers.

The launch worklist is in [customer and host experience audit](docs/launch-audit.md). The outreach dataset is separate from this repository.
