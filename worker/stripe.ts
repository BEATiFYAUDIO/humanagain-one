import Stripe from 'stripe';
import type { Env } from './types';

export function stripe(env: Env): Stripe {
  if (!env.STRIPE_SECRET_KEY || !/^(sk_test_|rk_test_|rkcs_test_)/.test(env.STRIPE_SECRET_KEY)) {
    throw new Error('Sandbox Stripe key required');
  }
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
}
export function assertSandbox(env: Env): void {
  if (env.PAYMENTS_ENABLED !== 'true') throw new Error('Sandbox checkout disabled');
  stripe(env);
}
