// The languages the recognizer has data for, where that data can be had, and a check that what arrived really is
// language data. Nothing in here touches the network, or anything a browser lacks.

export const OCR_LANGUAGES: Array<{ code: string; name: string }> = [
  ['afr', 'Afrikaans'], ['amh', 'Amharic'], ['ara', 'Arabic'], ['asm', 'Assamese'], ['aze', 'Azerbaijani'], ['aze_cyrl', 'Azerbaijani, Cyrillic'], ['bel', 'Belarusian'], ['ben', 'Bengali'],
  ['bod', 'Tibetan'], ['bos', 'Bosnian'], ['bre', 'Breton'], ['bul', 'Bulgarian'], ['cat', 'Catalan'], ['ceb', 'Cebuano'], ['ces', 'Czech'], ['chi_sim', 'Chinese, Simplified'],
  ['chi_sim_vert', 'Chinese, Simplified, vertical'], ['chi_tra', 'Chinese, Traditional'], ['chi_tra_vert', 'Chinese, Traditional, vertical'], ['chr', 'Cherokee'], ['cos', 'Corsican'], ['cym', 'Welsh'],
  ['dan', 'Danish'], ['deu', 'German'], ['div', 'Divehi'], ['dzo', 'Dzongkha'], ['ell', 'Greek'], ['eng', 'English'], ['enm', 'Middle English'], ['epo', 'Esperanto'], ['equ', 'Math and equations'],
  ['est', 'Estonian'], ['eus', 'Basque'], ['fao', 'Faroese'], ['fas', 'Persian'], ['fil', 'Filipino'], ['fin', 'Finnish'], ['fra', 'French'], ['frk', 'German, Fraktur'], ['frm', 'Middle French'],
  ['fry', 'Western Frisian'], ['gla', 'Scottish Gaelic'], ['gle', 'Irish'], ['glg', 'Galician'], ['grc', 'Ancient Greek'], ['guj', 'Gujarati'], ['hat', 'Haitian'], ['heb', 'Hebrew'], ['hin', 'Hindi'],
  ['hrv', 'Croatian'], ['hun', 'Hungarian'], ['hye', 'Armenian'], ['iku', 'Inuktitut'], ['ind', 'Indonesian'], ['isl', 'Icelandic'], ['ita', 'Italian'], ['ita_old', 'Italian, old'], ['jav', 'Javanese'],
  ['jpn', 'Japanese'], ['jpn_vert', 'Japanese, vertical'], ['kan', 'Kannada'], ['kat', 'Georgian'], ['kat_old', 'Georgian, old'], ['kaz', 'Kazakh'], ['khm', 'Khmer'], ['kir', 'Kyrgyz'], ['kmr', 'Kurmanji'],
  ['kor', 'Korean'], ['kor_vert', 'Korean, vertical'], ['lao', 'Lao'], ['lat', 'Latin'], ['lav', 'Latvian'], ['lit', 'Lithuanian'], ['ltz', 'Luxembourgish'], ['mal', 'Malayalam'], ['mar', 'Marathi'],
  ['mkd', 'Macedonian'], ['mlt', 'Maltese'], ['mon', 'Mongolian'], ['mri', 'Maori'], ['msa', 'Malay'], ['mya', 'Burmese'], ['nep', 'Nepali'], ['nld', 'Dutch'], ['nor', 'Norwegian'], ['oci', 'Occitan'],
  ['ori', 'Oriya'], ['pan', 'Punjabi'], ['pol', 'Polish'], ['por', 'Portuguese'], ['pus', 'Pashto'], ['que', 'Quechua'], ['ron', 'Romanian'], ['rus', 'Russian'], ['san', 'Sanskrit'], ['sin', 'Sinhala'],
  ['slk', 'Slovak'], ['slv', 'Slovenian'], ['snd', 'Sindhi'], ['spa', 'Spanish'], ['spa_old', 'Spanish, old'], ['sqi', 'Albanian'], ['srp', 'Serbian'], ['srp_latn', 'Serbian, Latin'], ['sun', 'Sundanese'],
  ['swa', 'Swahili'], ['swe', 'Swedish'], ['syr', 'Syriac'], ['tam', 'Tamil'], ['tat', 'Tatar'], ['tel', 'Telugu'], ['tgk', 'Tajik'], ['tha', 'Thai'], ['tir', 'Tigrinya'], ['ton', 'Tongan'], ['tur', 'Turkish'],
  ['uig', 'Uyghur'], ['ukr', 'Ukrainian'], ['urd', 'Urdu'], ['uzb', 'Uzbek'], ['uzb_cyrl', 'Uzbek, Cyrillic'], ['vie', 'Vietnamese'], ['yid', 'Yiddish'], ['yor', 'Yoruba'],
].map(([code, name]) => ({ code, name }));

/** Where language data comes from unless someone says otherwise. {lang} stands for the language's code. */
export const OCR_LANGUAGE_SOURCE = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/{lang}/4.0.0_best_int/{lang}.traineddata.gz';

/** Language codes go into file names and addresses, so nothing else gets through. */
export function isOcrLanguageCode(code: string): boolean {
  return OCR_LANGUAGES.some((l) => l.code === code) || /^[a-z]{3}(_[a-z]{3,4})?$/.test(code);
}

export function ocrLanguageAddress(code: string, source = OCR_LANGUAGE_SOURCE): URL {
  if (!isOcrLanguageCode(code)) throw new Error(`"${code}" is not a language code. Use one such as deu or chi_sim.`);
  const u = new URL(source.replace(/\{lang\}/g, code));
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) throw new Error('Language data has to come over https');
  return u;
}

/**
 * What is wrong with unpacked language data, or null. The file starts with a count of its parts and where each begins,
 * every one inside the file and in order, so a page of error text or a truncated download does not pass.
 */
export function ocrDataProblem(data: Uint8Array): string | null {
  if (data.length < 4) return 'It is too short to be language data.';
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getInt32(0, true);
  if (count < 1 || count > 64 || data.length < 4 + 8 * count) return 'It does not start the way language data does.';
  let last = 4 + 8 * count - 1;
  let used = 0;
  for (let i = 0; i < count; i++) {
    const at = Number(view.getBigInt64(4 + 8 * i, true));
    if (at === -1) continue;
    if (at <= last || at >= data.length) return 'The parts it lists are not all in the file.';
    last = at;
    used++;
  }
  return used ? null : 'It lists no parts at all.';
}
