// Single source of truth for Trako's legal documents. Both the public HTML
// pages (LegalController - used for the app-store data-safety / policy URLs) and
// the in-app document viewer (SettingsService.legalDocument) render from here so
// they can never drift.
//
// This is product/legal copy for a preview build; counsel should review before a
// production store submission. It is written to be NDPR-aware (Nigeria Data
// Protection Act 2023) and to satisfy the Play/App Store location-disclosure
// requirement, since drivers share live location during active deliveries.

export const LEGAL_COMPANY_NAME = 'Trako Logistics';
// Owner's choice (15 October): the one monitored support inbox.
export const LEGAL_SUPPORT_EMAIL = 'adetolaelemide517@gmail.com';
export const LEGAL_LAST_UPDATED = 'December 16, 2026';

export type LegalSection = { heading: string; body: string };

export type LegalDocument = {
  id: string;
  title: string;
  updated: string;
  /** Short one-line route name used by the public HTML controller. */
  slug: string;
  summary: string;
  sections: LegalSection[];
};

export const LEGAL_DOCUMENTS: LegalDocument[] = [
  {
    id: 'privacy-policy',
    slug: 'privacy',
    title: 'Privacy Policy',
    updated: LEGAL_LAST_UPDATED,
    summary: 'What Trako collects, why, how long it is kept, and your rights.',
    sections: [
      {
        heading: 'Who we are',
        body: `Trako is a logistics platform for Nigeria. In this policy, "Trako", "we" and "us" mean the Trako service and the team that runs it. Trako decides why and how personal data in the service is processed and is the data controller for the purposes of the Nigeria Data Protection Act, 2023. The Trako team has two roles: development, which builds, maintains and secures the app and website; and administration and support, which verifies accounts, oversees shipments and payments, and answers support requests. Team members may access personal data only as their role requires, must keep it confidential, and may not use it for any other purpose. Contact: ${LEGAL_SUPPORT_EMAIL}.`,
      },
      {
        heading: 'Overview',
        body: `${LEGAL_COMPANY_NAME} collects only the data needed to create accounts, price and manage shipments, match drivers and trucks, hold and release escrow, support communication between parties, prevent fraud, and provide customer support. We do not sell personal data.`,
      },
      {
        heading: 'Data we collect',
        body: 'Account and contact details (name, email, phone, role); identity-verification data you submit for KYC (government ID type and number, optional BVN, driver licence, vehicle documents) and the document images; shipment details (pickup and destination addresses and coordinates, cargo description, weight, photos); payment metadata from our payment processor (never full card numbers); in-app messages, voice notes and their transcripts; support requests; device push tokens; and security and audit logs.',
      },
      {
        heading: 'Location data',
        body: 'When a driver has an active accepted trip, the app shares the device location with Trako so the customer, the truck owner and dispatch can follow the shipment and so we can confirm pickup and delivery. Location is collected only during an active accepted trip, and Trako asks only for permission to use location while the app is in use. During an active delivery, sharing continues while the app is in the background or the screen is locked, with a persistent notification (Android) or the blue location indicator (iPhone) showing while it runs. Sharing stops when the delivery ends, and if the driver closes the app completely. If the phone has no signal, recent location points are held on the device and sent when it reconnects. Customers and dispatch see the driver location only for shipments they are party to. A driver can stop sharing by ending or declining trips and by revoking the location permission in the device settings; doing so prevents accepting new trips. Location points for a completed or cancelled shipment are deleted automatically after the retention period Trako configures (30 days by default); points for a shipment under an open dispute are kept until the dispute is resolved.',
      },
      {
        heading: 'How data is used',
        body: 'To operate the Trako logistics service, verify users, price quotes, assign and track shipments, move funds through escrow, translate messages into a recipient\'s preferred language, process support and disputes, secure accounts, and meet legal, tax or regulatory obligations. Automated matching ranks eligible drivers by capacity, rating, proximity and availability; a dispatcher or admin can always override it.',
      },
      {
        heading: 'Sharing',
        body: 'Shipment and contact details are shared between the customer, the assigned driver, the truck owner and Trako operations for that shipment only. We use third-party processors for payments (Paystack), identity verification (Smile ID), email delivery (Resend), maps and geocoding (Google Maps), database and uploaded-media storage (Supabase), push delivery and, where enabled, speech-to-text and translation (Google Cloud). For an automated Smile ID check, we send the name, email or phone number, Nigerian ID type and number, and BVN when supplied; Smile ID returns verification status and reference data. Identity document images remain available to authorised Trako reviewers through our protected storage workflow. Processors receive only what they need for their function and may process data in countries where they or their infrastructure operate, subject to contractual and legal safeguards. We may disclose data where required by law or to protect safety and prevent fraud.',
      },
      {
        heading: 'Voice notes and uploaded evidence',
        body: 'Microphone and camera access require your device permission. Recording and uploading a voice note sends audio for storage and, where transcription is enabled, speech processing. Original transcripts and English translations may be shown to authorised participants in the shipment conversation. Transcription and translation can be inaccurate, especially with accents, background noise or specialised cargo terms; confirm important addresses, prices and delivery instructions in writing. Uploaded cargo photos and delivery evidence are linked to the shipment and available to its authorised participants and Trako operations.',
      },
      {
        heading: 'Retention and deletion',
        body: 'You can request account deletion in the app (Account → Legal & policies → Request account deletion) or by email. On approval we delete or anonymize personal account data and revoke active sessions. Operational records - shipment, escrow, payout, dispute, KYC decision and audit logs - may be retained where required for safety, fraud prevention, dispute resolution, accounting, tax or legal compliance, for as long as that purpose requires.',
      },
      {
        heading: 'Your rights',
        body: 'Subject to applicable law (including the Nigeria Data Protection Act, 2023), you may request access to, correction of, or deletion of your personal data, and may object to or restrict certain processing. Contact us to exercise these rights; we may need to verify your identity first.',
      },
      {
        heading: 'Contact',
        body: `Questions or requests about your data: Trako support, ${LEGAL_SUPPORT_EMAIL}. We aim to reply within 7 days and to complete rights requests within 30 days.`,
      },
    ],
  },
  {
    id: 'terms-of-service',
    slug: 'terms',
    title: 'Terms of Service',
    updated: LEGAL_LAST_UPDATED,
    summary: 'The rules for using the Trako platform.',
    sections: [
      {
        heading: 'The service',
        body: 'Trako is a logistics coordination platform connecting customers, drivers, truck owners, dispatchers and administrators. Trako facilitates matching, tracking, communication and escrow; the transport itself is performed by independent drivers and truck owners.',
      },
      {
        heading: 'Eligibility and accounts',
        body: 'You must provide accurate account, shipment, vehicle, driver and contact information and keep it current. Customer, driver and truck-owner accounts self-register with email verification; dispatcher and administrator accounts are created by Trako. You are responsible for activity under your account and for keeping your credentials secure.',
      },
      {
        heading: 'Verification (KYC)',
        body: 'Customers must complete identity verification before creating a shipment or funding escrow. Drivers and truck owners must additionally verify a driver licence and vehicle documents before accepting or being assigned loads. Trako may pause or reject verification and may re-review it at any time.',
      },
      {
        heading: 'Shipments, prices and payment',
        body: 'Trako calculates each quote from the route\'s distance, the truck type and the space the load needs; a part load pays for a minimum share of the truck (currently half). Traffic and night driving do not change the price, and loading and offloading by the driver are included. Quotes are valid for a limited window. The customer pays through the in-app Paystack checkout before a shipment is dispatched. Trako holds that payment in its own Paystack balance and records it against the shipment until it is released (shown as "escrow" in the app); this is a hold kept by Trako, not a regulated escrow or trust account held by a third party. Payment is released to the driver or truck owner only after proof of delivery, and then once the customer confirms delivery, a dispute is resolved, or the release window set by Trako (currently 3 days after delivery) passes with no dispute. Drivers and truck owners withdraw released earnings to their own bank account; Trako approves each withdrawal before it is paid. Features labelled preview or demo are not production financial services.',
      },
      {
        heading: 'Cancellations and refunds',
        body: 'A customer can cancel a shipment until the cargo is picked up. A paid shipment cancelled before pickup is refunded in full, with no fee, to the original payment method through Paystack; how soon the refund appears depends on the customer\'s bank. After pickup, refunds are made only through the dispute process. A payment that has already been released cannot be refunded or disputed.',
      },
      {
        heading: 'Conduct and content',
        body: 'You are responsible for the messages, voice notes, documents and photos you upload. Do not upload unlawful, abusive, misleading, infringing or unsafe content, and do not misuse the platform (spoofing location, circumventing escrow, harassment). Trako may restrict content, shipments or accounts that break these rules or platform safety policies.',
      },
      {
        heading: 'Disclaimers and liability',
        body: 'The service is provided on an "as is" basis. Trako is not the carrier and does not guarantee the acts of independent drivers or truck owners. To the extent permitted by law, Trako is not liable for indirect or consequential loss; nothing limits liability that cannot be limited by law.',
      },
      {
        heading: 'Changes and contact',
        body: `Trako may update these terms; material changes will be notified in the app. Continued use after an update means you accept it. Contact: ${LEGAL_SUPPORT_EMAIL}.`,
      },
    ],
  },
  {
    id: 'account-deletion',
    slug: 'account-deletion',
    title: 'Account Deletion',
    updated: LEGAL_LAST_UPDATED,
    summary: 'How to delete your Trako account and what happens to your data.',
    sections: [
      {
        heading: 'How to request',
        body: `In the app: Account → Legal & policies → Request account deletion. By email: message ${LEGAL_SUPPORT_EMAIL} with the subject "Delete my Trako account". Include your registered email, phone number and account role so we can locate the account.`,
      },
      {
        heading: 'What happens next',
        body: 'We verify account ownership, then delete or anonymize your personal account data (profile, contact details, saved addresses, payout account, device tokens) and revoke all active sessions. We confirm when this is complete.',
      },
      {
        heading: 'What may be retained',
        body: 'Records tied to completed logistics and money movement - shipment history, escrow and payout ledgers, dispute outcomes, KYC decisions and audit logs - may be retained in de-identified or restricted form where required for safety, fraud prevention, dispute resolution, accounting, tax or legal compliance.',
      },
      {
        heading: 'Open requests and balances',
        body: 'An account with an in-progress shipment, an unreleased escrow balance or an open dispute cannot be fully deleted until those are resolved. We will tell you what is blocking the request.',
      },
    ],
  },
];

export function findLegalDocument(idOrSlug: string): LegalDocument | undefined {
  return LEGAL_DOCUMENTS.find((document) => document.id === idOrSlug || document.slug === idOrSlug);
}

