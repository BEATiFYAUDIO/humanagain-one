# Human Again

Human Again has a static customer/host/admin frontend and a Cloudflare Worker API backed by D1 and R2. The API is under active implementation. **Checkout is disabled in every environment by default. Live Stripe keys and live events are rejected in code.** The existing public site must not be pointed at this Worker until the remaining end-to-end checks are complete.

## Local development

Use Node 22.19 or newer and run `npm ci`, `npm run db:local`, `npm run dev`, and `npm test`. Serve the static files from `http://localhost:8000` for browser testing. `.dev.vars.development` must provide a random `SESSION_SECRET` of at least 32 characters; it is gitignored. The current static scripts target `https://api.humanagain.one`, so local browser testing also requires a local API URL override or staging frontend configuration.

## Staging resources

The new Human Again Cloudflare account has a `humanagain-staging` D1 database with migrations 0001–0003 applied, and one Standard-class R2 bucket, `humanagain-staging-images`, for host and experience photos. The staging Worker is deployed at `https://humanagain-api-staging.humanagain-one.workers.dev` with checkout disabled and a unique session secret. A sandbox Connect webhook endpoint (`we_1UnAZEHOv5rK1KHnWHRibWo9`) points to `/api/stripe/webhook`; its signing secret is stored as a Cloudflare staging secret. Staging cron jobs are disabled until end-to-end testing needs them. No frontend staging domain has been configured, and no production DNS records changed. The production D1 identifier is intentionally a placeholder.

Set a Stripe **sandbox-only** secret key and Connect webhook signing secret with `wrangler secret put STRIPE_SECRET_KEY --env staging` and `wrangler secret put STRIPE_CONNECT_WEBHOOK_SECRET --env staging`. Set Resend secrets only after a sending domain is verified. Never put secrets in this repository or in chat. Keep `PAYMENTS_ENABLED=false` until sandbox checkout, webhook, refunds, and ticket delivery have been tested end to end.

Stripe Connect uses Accounts v2, Stripe-hosted onboarding, direct charges on connected accounts, and a 15% application fee. The connected account is configured as the fee and loss collector. Webhook events are signature verified and deduplicated. Paid tickets are issued only after Checkout and PaymentIntent verification. Free bookings issue tickets without Stripe. Tickets have opaque single-use check-in tokens. R2 stores photos only, with 5 MB per upload, eight photos per experience, a 20-upload-per-hour IP limit, and long-lived browser caching. The separate 22 GB outreach dataset is not stored here.

## Current limits

This is a reviewable staging implementation, not a production launch. Paid Checkout cannot yet be exercised without a sandbox key, an onboarded test host, and a webhook endpoint. Stripe and Resend staging secrets, a frontend staging origin, end-to-end payment/refund tests, operational reconciliation for uncertain Checkout creation, cancellation/reminder emails, and fuller admin reporting remain. The production site and live payments stay unchanged.
