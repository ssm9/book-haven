// Two- and three-letter codes can describe the same language in different sources.
export const bookLanguages: Readonly<Record<string, readonly string[]>> = {
  ar: ['ara'], zh: ['zho', 'chi'], nl: ['nld', 'dut'], en: ['eng'], fr: ['fra', 'fre'],
  de: ['deu', 'ger'], hi: ['hin'], id: ['ind'], it: ['ita'], ja: ['jpn'], ko: ['kor'],
  pl: ['pol'], pt: ['por'], ru: ['rus'], es: ['spa'], sv: ['swe'], tr: ['tur'], uk: ['ukr'], vi: ['vie']
}
