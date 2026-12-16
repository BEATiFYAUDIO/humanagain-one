export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  APP_ENV: 'development' | 'staging' | 'production';
  FRONTEND_ORIGIN: string;
  PAYMENTS_ENABLED: string;
  SETTLEMENTS_ENABLED?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PUBLISHABLE_KEY?: string;
  STRIPE_CONNECT_WEBHOOK_SECRET?: string;
  STRIPE_PLATFORM_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  SESSION_SECRET?: string;
}
export type Variables = { user: { id: string; role: string; hostId?: string } };
