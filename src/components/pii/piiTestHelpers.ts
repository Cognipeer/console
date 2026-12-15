/**
 * Pure helpers of the PII test panel: example texts, the colour groups of the
 * "Detected" view and the segmentation of a text around its findings.
 *
 * Community code: no imports from enterprise modules.
 */

/** Colour groups of the highlighted view (same groups as the docs demo). */
export type PiiGroup = 'id' | 'money' | 'contact' | 'name' | 'tech' | 'other';

export const PII_GROUPS: readonly PiiGroup[] = ['id', 'money', 'contact', 'name', 'tech', 'other'];

/**
 * Category ids of BOTH engines: the regex catalog (`categories.ts`) and the
 * cognipeer catalog (`cognipeerCategories.ts`) share most ids; the cognipeer
 * catalog adds the rest. Anything unknown (custom patterns, future ids) is
 * `other`.
 */
const GROUP_IDS: Record<Exclude<PiiGroup, 'other'>, readonly string[]> = {
  id: ['tc_kimlik', 'tr_vkn', 'ssn_us', 'passport_en', 'tr_passport', 'tr_plaka'],
  money: ['iban', 'tr_iban', 'creditCard', 'swift', 'cryptoWallet', 'cardCvv', 'pin'],
  contact: [
    'email',
    'phone',
    'tr_phone',
    'de_phone',
    'address_en',
    'address_tr',
    'url',
    'socialHandle',
    'geoCoordinates',
  ],
  name: ['person', 'organization', 'location', 'username'],
  tech: ['ipAddress', 'macAddress', 'apiKey', 'password', 'birthDate'],
};

const GROUP_OF: Record<string, PiiGroup> = {};
for (const [group, ids] of Object.entries(GROUP_IDS)) {
  for (const id of ids) GROUP_OF[id] = group as PiiGroup;
}

/** Colour group of a category id (either engine); `other` when unknown. */
export function piiGroupOf(category: string): PiiGroup {
  return Object.prototype.hasOwnProperty.call(GROUP_OF, category) ? GROUP_OF[category] : 'other';
}

/** Mantine colour name per group. */
export const PII_GROUP_COLOR: Record<PiiGroup, string> = {
  id: 'orange',
  money: 'teal',
  contact: 'blue',
  name: 'grape',
  tech: 'pink',
  other: 'gray',
};

export interface PiiSpan {
  start: number;
  end: number;
}

export interface PiiSegment<T extends PiiSpan> {
  text: string;
  /** Present when the segment is a finding. */
  finding?: T;
}

/**
 * Non-overlapping segments of `text` for the highlighted view: earliest start
 * first, then the longest; a finding that starts inside an earlier one is
 * skipped. Offsets outside the text are clamped, empty spans are ignored.
 */
export function buildSegments<T extends PiiSpan>(text: string, findings: readonly T[]): PiiSegment<T>[] {
  const sorted = findings
    .filter((f) => f.end > f.start && f.start < text.length)
    .slice()
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out: PiiSegment<T>[] = [];
  let pos = 0;
  for (const f of sorted) {
    if (f.start < pos) continue;
    const end = Math.min(f.end, text.length);
    if (f.start > pos) out.push({ text: text.slice(pos, f.start) });
    out.push({ text: text.slice(f.start, end), finding: f });
    pos = end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

/** Groups present in `findings`, in order of first appearance (the legend). */
export function groupsInUse(findings: readonly { category: string }[]): PiiGroup[] {
  const seen: PiiGroup[] = [];
  for (const f of findings) {
    const g = piiGroupOf(f.category);
    if (!seen.includes(g)) seen.push(g);
  }
  return seen;
}

/** Latency as the docs demo prints it: one decimal under 10 ms, whole ms above. */
export function formatMs(ms: number): string {
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
}

export interface PiiTestExample {
  key: string;
  /** English label; the panel looks `pii.test.examples.<key>` up first. */
  label: string;
  text: string;
}

/**
 * Example texts. Every value is a published test value or invented: TC Kimlik
 * 10000000146 passes the checksum, the IBANs are documentation numbers that
 * pass mod-97, 4111 1111 1111 1111 is the standard test card, e-mail
 * addresses are at example.com, names and phone numbers are made up.
 */
export const PII_TEST_EXAMPLES: readonly PiiTestExample[] = [
  {
    key: 'trCustomer',
    label: 'Turkish customer message',
    text:
      'Merhaba, ben Elif Yılmaz. TC kimlik numaram 10000000146, telefonum 0532 123 45 67. ' +
      'Sipariş için e-postam elif.yilmaz@example.com adresidir. Para iadesi için IBAN: TR33 0006 1005 1978 6457 8413 26.',
  },
  {
    key: 'trSpelled',
    label: 'TC Kimlik spelled out',
    text:
      'Müşteri anlattı: tc kimlik no bir sıfır sıfır sıfır sıfır sıfır sıfır sıfır bir dört altı, ' +
      'kayıt için bunu not al.',
  },
  {
    key: 'trCapsRecord',
    label: 'ALL-CAPS record',
    text:
      'ADI SOYADI: AHMET DEMİRCİ\nTC KİMLİK NO: 10000000146\nTELEFON: 0533 987 65 43\n' +
      'ADRES: ATATÜRK MAH. İNÖNÜ CAD. NO 12 KADIKÖY İSTANBUL',
  },
  {
    key: 'trHomonym',
    label: 'Deniz / deniz, Can / can',
    text:
      'Deniz Kaya dün deniz kenarında Can Özkan ile buluştu. Tatil için deniz manzaralı bir ev baktılar; ' +
      'Can her şeyi can ciğer bir arkadaşı gibi anlattı.',
  },
  {
    key: 'ibanMix',
    label: 'IBANs from several countries',
    text:
      'Ödeme hesapları: TR33 0006 1005 1978 6457 8413 26, DE89 3704 0044 0532 0130 00, ' +
      'GB82-WEST-1234-5698-7654-32, NL91ABNA0417164300, FR1420041010050500013M02606, ' +
      'ES9121000418450200051332, IT60X0542811101000000123456.',
  },
  {
    key: 'enTicket',
    label: 'English support ticket',
    text:
      'Ticket #4821: Customer Sarah Whitfield (sarah.whitfield@example.com, +44 20 7946 0958) says her card ' +
      '4111 1111 1111 1111 was charged twice. The last sign-in was from IP 203.0.113.42 on Monday.',
  },
  {
    key: 'llmPrompt',
    label: 'Prompt to an LLM',
    text:
      'Summarise this complaint and draft a reply: "My name is Mehmet Arslan, TC 10000000146. Please refund ' +
      'my order to TR33 0006 1005 1978 6457 8413 26 or call me on 0544 321 98 76. You can also write to ' +
      'mehmet.arslan@example.com if you need more."',
  },
];
