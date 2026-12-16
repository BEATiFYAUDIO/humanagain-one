# Human Again

Human Again has a static customer/host/admin frontend and a Cloudflare Worker API backed by D1 and R2. The API is under active implementation. **Checkout is disabled in every environment by default. Live Stripe keys and live events are rejected in code.** The existing public site must not be pointed at this Worker until the remaining end-to-end checks are complete.

## Local development

Use Node 22.19 or newer and run `npm ci`, `npm run db:local`, `npm run dev`, and `npm test`. Serve the static files from `http://localhost:8000` for browser testing. `.dev.vars.development` must provide a random `SESSION_SECRET` of at least 32 characters; it is gitignored. The current static scripts target `https://api.humanagain.one`, so local browser testing also requires a local API URL override or staging frontend configuration.

## Staging resources

The new Human Again Cloudflare account has a `humanagain-staging` D1 database with migrations 0001–0003 applied. `wrangler.toml` points the staging binding to it. The staging R2 bucket is pending account-level R2 activation. No staging Worker has been deployed. The production D1 identifier is intentionally a placeholder. There are no DNS changes.

Once R2 is enabled, create `humanagain-staging-images` with Wrangler. Generate a unique staging `SESSION_SECRET` and set it with `wrangler secret put SESSION_SECRET --env staging`. Set a Stripe **sandbox-only** secret key and Connect webhook signing secret with `wrangler secret put STRIPE_SECRET_KEY --env staging` and `wrangler secret put STRIPE_CONNECT_WEBHOOK_SECRET --env staging`. Set Resend secrets only after a sending domain is verified. Never put secrets in this repository or in chat. Keep `PAYMENTS_ENABLED=false` until sandbox checkout, webhook, refunds, and ticket delivery have been tested end to end.

Stripe Connect uses Accounts v2, Stripe-hosted onboarding, direct charges on connected accounts, and a 15% application fee. The connected account is configured as the fee and loss collector. Webhook events are signature verified and deduplicated. Paid tickets are issued only after Checkout and PaymentIntent verification. Free bookings issue tickets without Stripe. Tickets have opaque single-use check-in tokens.

## Current limits

This is a reviewable staging implementation, not a production launch. Paid Checkout cannot yet be exercised without a sandbox key, an onboarded test host, a webhook endpoint, and the staging Worker. R2 activation, staging secrets, Resend domain/API key, frontend staging origin, end-to-end payment/refund tests, operational reconciliation for uncertain Checkout creation, cancellation/reminder emails, and fuller admin reporting remain. The production site and live payments stay unchanged.
