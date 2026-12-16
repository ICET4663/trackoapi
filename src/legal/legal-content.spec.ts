import { findLegalDocument, LEGAL_DOCUMENTS } from './legal-content';

describe('privacy processor and media disclosures', () => {
  const privacy = findLegalDocument('privacy')!;
  const text = privacy.sections.map(section => section.body).join(' ');
  it.each(['Paystack', 'Smile ID', 'Resend', 'Google Maps', 'Google Cloud', 'Supabase'])
    ('names the %s processor used by configured integrations', name => {
      expect(text).toContain(name);
    });
  it('explains permission and processing for voice and photos', () => {
    expect(text).toContain('Microphone and camera access require your device permission');
    expect(text).toContain('sends audio for storage');
    expect(text).toContain('Original transcripts and English translations');
  });
  it('does not promise accurate transcription', () => {
    expect(text).toContain('Transcription and translation can be inaccurate');
    expect(text).toContain('confirm important addresses, prices and delivery instructions in writing');
  });
  it('says who the controller is and what each team role does', () => {
    expect(privacy.sections[0].heading).toBe('Who we are');
    expect(text).toContain('Trako decides why and how personal data in the service is processed and is the data controller');
    expect(text).toContain('development, which builds, maintains and secures the app and website');
    expect(text).toContain('administration and support, which verifies accounts');
    expect(text).not.toMatch(/Zango|Elemide|owner's behalf|on behalf of/);
  });
  it('preserves public legal route identifiers', () => {
    expect(LEGAL_DOCUMENTS.map(document => document.slug)).toEqual(['privacy', 'terms', 'account-deletion']);
    expect(findLegalDocument('privacy-policy')).toBe(privacy);
  });
});

describe('terms match the payment rules the API enforces', () => {
  const terms = findLegalDocument('terms')!;
  const text = terms.sections.map(section => section.body).join(' ');
  it('says the hold is Trako\'s own, not a regulated escrow account', () => {
    expect(text).toContain('Trako holds that payment in its own Paystack balance');
    expect(text).toContain('not a regulated escrow or trust account');
  });
  it('describes release after proof of delivery and the release window', () => {
    expect(text).toContain('only after proof of delivery');
    expect(text).toContain('currently 3 days after delivery');
  });
  it('states the full refund on cancellation before pickup', () => {
    const cancel = terms.sections.find(section => section.heading === 'Cancellations and refunds')!;
    expect(cancel.body).toContain('cancelled before pickup is refunded in full, with no fee');
    expect(cancel.body).toContain('After pickup, refunds are made only through the dispute process');
  });
  it('prices by distance and space, never by traffic', () => {
    expect(text).toContain('Traffic and night driving do not change the price');
    expect(text).not.toMatch(/vehicle class and load/);
  });
});
