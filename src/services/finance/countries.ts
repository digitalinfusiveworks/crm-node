/**
 * Country-name normalisation shared by finance code.
 *
 * This is the only place that knows alias spellings. It lives OUTSIDE
 * `finance/tax/` on purpose: the tax engine itself must never mention a
 * country (see tests/taxEngineNoCountryCode.test.ts).
 */
const countryNames = new Map<string, string>();
const countryLabels = new (Intl as typeof Intl & {
  DisplayNames: new (locales: string[], options: { type: 'region'; fallback: 'none' }) => { of(code: string): string | undefined };
}).DisplayNames(['en'], { type: 'region', fallback: 'none' });
for (let first = 65; first <= 90; first++) {
  for (let second = 65; second <= 90; second++) {
    const code = String.fromCharCode(first, second);
    const label = countryLabels.of(code);
    if (label) {
      countryNames.set(label.toUpperCase(), code);
      countryNames.set(code, code);
    }
  }
}
countryNames.set('UK', 'GB');
countryNames.set('USA', 'US');

/** Returns the ISO 3166-1 alpha-2 code for a code or English name, or '' when unknown. */
export function normalizeTaxCountry(value: string) {
  return countryNames.get(value.trim().toUpperCase()) ?? '';
}
