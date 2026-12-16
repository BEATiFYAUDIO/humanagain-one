# Customer and host experience audit — 2026-12-16

This is a source and staging-flow audit of the current product, not a production launch sign-off. Priorities are based on the customer and host tasks needed to complete a real booking safely.

## Essential launch blockers

| Priority | Area | Finding and acceptance target |
| --- | --- | --- |
| P0 | Commerce approval | Stripe's Canadian marketplace configuration and funds-retention/payout controls need written approval; complete the outstanding bank payout and failed recovery tests in [readiness](stripe-intermediary-readiness.md). Keep live checkout disabled until done. |
| P0 | Terms and privacy | Customer/host agreements, cancellation/refund/no-show rules, dispute process, tax treatment and privacy/data-retention notices need owner and legal review. The experience form currently allows an empty cancellation policy, so customers may see no event-specific rule. |
| P0 | Customer support | Provide a visible path from booking/ticket pages to report a problem, request an eligible refund, and contact support. The ticket API supports complaints, but the booking page only says to check email and lacks a clear self-service resolution route. |
| P1 | Experience detail | The listing opens a modal rather than a shareable experience URL. Add a public detail page with host link, photos, exact date/time zone, meeting location guidance, accessibility, included items, cancellation terms, capacity and price before checkout. |
| P1 | Host profile conversion | Public host profiles list plain titles and descriptions but do not link to a bookable experience. Link approved published experiences to their detail pages and show upcoming dates. |
| P1 | Discovery | The landing page filters only by category while location is a static “Ontario, Canada” label. Add location, date, price and availability filters; keep sold-out dates visible with clear status. |
| P1 | Mobile completion | Test actual 320–430 px devices across listing, detail, booking, ticket, host dashboard, admin exception handling and embedded payout setup. The landing page has a 760 px breakpoint, but the checkout form is built inside a modal and needs keyboard, scroll and focus testing on mobile. |
| P1 | Accessibility | Perform keyboard/screen-reader and contrast testing. The listing's modal and dynamically generated booking form need explicit label associations, focus return and error focus; current JavaScript builds visual labels without `for`/`id` connections. |
| P1 | Operational readiness | Add monitored runbooks for webhook retry, failed transfer/payout, refund after transfer, open disputes, Resend delivery and settlement reconciliation. Confirm admin and host sessions in separate browser profiles. |

## Future enhancements

| Area | Opportunity |
| --- | --- |
| Discovery | Search suggestions, map view, saved experiences and personalized recommendations after core filters and detail pages ship. |
| Host creation | Preview experience before submission, image reordering, reusable venue templates and calendar imports. |
| Customer account | Optional account for ticket history and repeat booking, while retaining guest checkout. |
| Host analytics | Booking trends, conversion, cancellation reasons and performance reports beyond the validated earnings states. |
| Mobile | Native app or installable offline ticket wallet after responsive web workflows are reliable. |

Current strengths to preserve: dollar-formatted CAD ticket price with integer cents internally; free experiences; draft-first host creation; responsive landing-page layout; booking capacity reservation; Stripe-hosted customer Checkout; post-payment ticket issuance; verified bank summary and inline step-up for changes; customer complaint and admin exception records.
