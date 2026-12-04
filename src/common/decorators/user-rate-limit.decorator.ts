import { SetMetadata } from '@nestjs/common';

export const USER_RATE_LIMIT_KEY = 'userRateLimit';

export type UserRateLimitRule = {
  /** Bucket name; routes that share a name share one count per user. */
  name: string;
  limit: number;
  windowMs: number;
  /** Shown to the user as "<label> rate limit reached. Try again later." */
  label: string;
};

/**
 * Caps how often one signed-in user can call a route that costs money or storage
 * (translation, speech, uploads, Paystack, bookings). Applied by UserRateLimitGuard.
 * Never put this on safety routes (emergency alerts, safety incidents) or on trip GPS.
 */
export const UserRateLimit = (rule: UserRateLimitRule) => SetMetadata(USER_RATE_LIMIT_KEY, rule);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Per-user limits (27 November 2026), set well above what one person does by hand. */
export const USER_RATE_LIMITS = {
  chatMessage: { name: 'chat-message', limit: 60, windowMs: 5 * MINUTE, label: 'Message' },
  voiceTranscription: { name: 'voice-transcription', limit: 30, windowMs: 10 * MINUTE, label: 'Voice transcription' },
  mediaUpload: { name: 'media-upload', limit: 60, windowMs: 10 * MINUTE, label: 'Upload' },
  documentUpload: { name: 'document-upload', limit: 30, windowMs: HOUR, label: 'Document upload' },
  kycSubmission: { name: 'kyc-submission', limit: 10, windowMs: HOUR, label: 'Verification' },
  shipmentCreate: { name: 'shipment-create', limit: 20, windowMs: HOUR, label: 'Booking' },
  paymentStart: { name: 'payment-start', limit: 20, windowMs: HOUR, label: 'Payment' },
  // Each check calls Paystack with the platform's key; the app checks on return and on a tap.
  paymentVerify: { name: 'payment-verify', limit: 60, windowMs: 10 * MINUTE, label: 'Payment check' },
  supportRequest: { name: 'support-request', limit: 10, windowMs: HOUR, label: 'Support request' },
  dispute: { name: 'dispute', limit: 10, windowMs: HOUR, label: 'Dispute' },
  jobBoardRequest: { name: 'job-board-request', limit: 60, windowMs: 10 * MINUTE, label: 'Job request' },
  fleetInvite: { name: 'fleet-invite', limit: 30, windowMs: HOUR, label: 'Truck invite' },
} satisfies Record<string, UserRateLimitRule>;
