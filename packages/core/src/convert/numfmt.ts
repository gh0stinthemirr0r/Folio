/**
 * Spreadsheet number formats. Checked against what Excel itself shows, for each format and value in
 * packages/render/test/data/excel-number-formats.json.
 */

export interface ShownValue {
  /** All of it, as text, with fills and padding as single spaces. */
  text: string;
  /** With a fill in the format, what sits at the cell's left edge, and what at its right. */
  left?: string;
  right?: string;
  /** From a color in the format, such as [Red]. */
  color?: [number, number, number];
  /** Too large or negative to show as a date: Excel fills the cell with hashes. */
  hashes?: boolean;
  /** Shown by General, which gives up digits to fit its column. */
  general?: boolean;
}

type Token =
  | { k: 'lit'; s: string }
  | { k: 'space' }
  | { k: 'fill' }
  | { k: 'ph'; c: string }
  | { k: 'dot' }
  | { k: 'comma' }
  | { k: 'pct' }
  | { k: 'exp'; plus: boolean }
  | { k: 'slash' }
  | { k: 'general' }
  | { k: 'at' }
  | { k: 'date'; s: string };

interface Section {
  tokens: Token[];
  condition?: { op: string; value: number };
  color?: [number, number, number];
  isDate: boolean;
}

const NAMED_COLORS: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  blue: [0, 0, 1],
  cyan: [0, 1, 1],
  green: [0, 1, 0],
  magenta: [1, 0, 1],
  red: [1, 0, 0],
  white: [1, 1, 1],
  yellow: [1, 1, 0],
};

/** The first eight of the 56 are the named ones, again. These are the rest. */
const COLOR_INDEX = '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'.split(' ');

function splitSections(code: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let bracket = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (!quoted && !bracket && c === '\\') {
      current += c + (code[++i] ?? '');
      continue;
    }
    if (!bracket && c === '"') quoted = !quoted;
    else if (!quoted && c === '[') bracket = true;
    else if (!quoted && c === ']') bracket = false;
    if (!quoted && !bracket && c === ';') {
      out.push(current);
      current = '';
    } else current += c;
  }
  out.push(current);
  return out;
}

function parseSection(written: string): Section {
  // These two ask for the system's long date and long time, whatever follows them.
  const src = /^\[\$-F800\]/i.test(written) ? 'dddd, mmmm d, yyyy' : /^\[\$-F400\]/i.test(written) ? 'h:mm:ss AM/PM' : written;
  const tokens: Token[] = [];
  const out: Section = { tokens, isDate: false };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      const end = src.indexOf('"', i + 1);
      tokens.push({ k: 'lit', s: src.slice(i + 1, end < 0 ? src.length : end) });
      i = end < 0 ? src.length : end + 1;
    } else if (c === '\\') {
      tokens.push({ k: 'lit', s: src[i + 1] ?? '' });
      i += 2;
    } else if (c === '_') {
      tokens.push({ k: 'space' });
      i += 2;
    } else if (c === '*') {
      tokens.push({ k: 'fill' });
      i += 2;
    } else if (c === '[') {
      const end = src.indexOf(']', i);
      const inner = end < 0 ? src.slice(i + 1) : src.slice(i + 1, end);
      i = end < 0 ? src.length : end + 1;
      const compare = /^(<=|>=|<>|<|>|=)\s*(-?\d*\.?\d+)$/.exec(inner);
      const indexed = /^color\s*(\d+)$/i.exec(inner);
      if (compare) out.condition = { op: compare[1], value: Number(compare[2]) };
      else if (NAMED_COLORS[inner.toLowerCase()]) out.color = NAMED_COLORS[inner.toLowerCase()];
      else if (indexed) {
        const hex = COLOR_INDEX[Number(indexed[1]) - 1];
        if (hex) out.color = [parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255];
      } else if (/^h+$|^m+$|^s+$/i.test(inner)) tokens.push({ k: 'date', s: `[${inner.toLowerCase()}]` });
      else if (inner[0] === '$') {
        // A currency symbol before the dash, and a locale after it, which says nothing about how to show this.
        const symbol = /^\$([^-]*)/.exec(inner)?.[1] ?? '';
        if (symbol) tokens.push({ k: 'lit', s: symbol });
      }
    } else if (/^general/i.test(src.slice(i))) {
      tokens.push({ k: 'general' });
      i += 7;
    } else if (/^am\/pm/i.test(src.slice(i))) {
      tokens.push({ k: 'date', s: 'am/pm' });
      i += 5;
    } else if (/^a\/p/i.test(src.slice(i))) {
      tokens.push({ k: 'date', s: 'a/p' });
      i += 3;
    } else if (/[ymdhs]/i.test(c)) {
      let j = i;
      while (src[j]?.toLowerCase() === c.toLowerCase()) j++;
      tokens.push({ k: 'date', s: src.slice(i, j).toLowerCase() });
      i = j;
    } else if (c === 'E' || c === 'e') {
      const m = /^[eE]([+-])(?=[0#?])/.exec(src.slice(i));
      if (m) {
        tokens.push({ k: 'exp', plus: m[1] === '+' });
        i += 2;
      } else {
        tokens.push({ k: 'lit', s: c });
        i++;
      }
    } else if (c === '0' || c === '#' || c === '?') {
      tokens.push({ k: 'ph', c });
      i++;
    } else if (c === '.') {
      tokens.push({ k: 'dot' });
      i++;
    } else if (c === ',') {
      tokens.push({ k: 'comma' });
      i++;
    } else if (c === '%') {
      tokens.push({ k: 'pct' });
      i++;
    } else if (c === '/') {
      tokens.push({ k: 'slash' });
      i++;
    } else if (c === '@') {
      tokens.push({ k: 'at' });
      i++;
    } else {
      tokens.push({ k: 'lit', s: c });
      i++;
    }
  }
  out.isDate = tokens.some((t) => t.k === 'date');
  return out;
}

const passes = (c: { op: string; value: number }, v: number): boolean => (c.op === '<' ? v < c.value : c.op === '<=' ? v <= c.value : c.op === '>' ? v > c.value : c.op === '>=' ? v >= c.value : c.op === '=' ? v === c.value : v !== c.value);

/** Which section shows a number, and whether a minus goes in front of what that section shows. */
function chooseSection(sections: Section[], v: number): { section: Section; minus: boolean } {
  const numeric = sections.filter((s, i) => i < 3 && !(s.tokens.some((t) => t.k === 'at') && i === sections.length - 1 && i > 0));
  const list = numeric.length ? numeric : sections.slice(0, 1);
  const negative = v < 0;
  if (list.some((s) => s.condition)) {
    if (list[0].condition && passes(list[0].condition, v)) return { section: list[0], minus: negative && !onlyNegative(list[0].condition) };
    if (list[1]?.condition) {
      if (passes(list[1].condition, v)) return { section: list[1], minus: negative && !onlyNegative(list[1].condition) };
      if (list[2]) return { section: list[2], minus: negative };
      return { section: { tokens: [{ k: 'general' }], isDate: false }, minus: false };
    }
    const rest = list[1] ?? list[0];
    return { section: rest, minus: negative };
  }
  if (list.length === 1) return { section: list[0], minus: negative };
  if (list.length === 2) return { section: negative ? list[1] : list[0], minus: false };
  return { section: v > 0 ? list[0] : negative ? list[1] : list[2], minus: false };
}

const onlyNegative = (c: { op: string; value: number }): boolean => (c.op === '<' || c.op === '<=') && c.value <= 0;

// ------------------------------------------------------------------ digits

/** A number's digits as decimal text, to fifteen places of accuracy as Excel keeps them, rounded half up. */
function roundedDigits(abs: number, decimals: number): [string, string] {
  if (abs === 0) return ['0', '0'.repeat(decimals)];
  const [mantissa, e] = abs.toExponential(14).split('e');
  const power = Number(e);
  const digits = mantissa.replace('.', '');
  // Where the decimal point falls in those digits, counted from the first.
  const point = power + 1;
  const whole = point <= 0 ? '' : point >= digits.length ? digits + '0'.repeat(point - digits.length) : digits.slice(0, point);
  let frac = point < 0 ? '0'.repeat(-point) + digits : point >= digits.length ? '' : digits.slice(Math.max(0, point));
  frac = frac.padEnd(decimals + 1, '0');
  const roundUp = frac[decimals] >= '5';
  const all = (whole + frac.slice(0, decimals)).split('');
  if (roundUp) {
    let i = all.length - 1;
    while (i >= 0 && all[i] === '9') all[i--] = '0';
    if (i >= 0) all[i] = String(Number(all[i]) + 1);
    else all.unshift('1');
  }
  const text = all.join('');
  const split = text.length - decimals;
  return [text.slice(0, split).replace(/^0+(?=\d)/, '') || '0', text.slice(split)];
}

const significant = (digits: string): number => digits.replace(/^0+/, '').replace(/0+$/, '').length;

/** General, in at most this many characters not counting a minus. Eleven is what a wide column gets. */
export function generalNumber(v: number, chars = 11): string {
  if (v === 0) return '0';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  const trim = (s: string): string => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
  const fixed = (decimals: number): string => {
    const [w, f] = roundedDigits(abs, decimals);
    return trim(f ? `${w}.${f}` : w);
  };
  const sci = (): string | null => {
    if (chars < 5) return null;
    const decimals = Math.min(5, Math.max(0, chars - 6));
    const power = Math.floor(Math.log10(abs));
    let [w, f] = roundedDigits(abs / 10 ** power, decimals);
    let e = power;
    if (w.length > 1) {
      [w, f] = roundedDigits(abs / 10 ** (power + 1), decimals);
      e = power + 1;
    }
    return `${trim(f ? `${w}.${f}` : w)}E${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  };
  if (abs >= 1) {
    const whole = roundedDigits(abs, 0)[0];
    if (whole.length <= chars) {
      const decimals = Math.max(0, chars - whole.length - 1);
      const shown = fixed(decimals);
      // Rounding up can make the whole part longer.
      if (shown.replace('.', '').length <= chars) return sign + shown;
    }
    const s = sci();
    return s === null ? '' : sign + s;
  }
  const decimals = Math.max(0, chars - 2);
  const [, f] = roundedDigits(abs, decimals);
  const retained = significant(f);
  const exact = significant(roundedDigits(abs / 10 ** Math.floor(Math.log10(abs)), 14).join(''));
  const scientific = chars >= 5 ? Math.min(exact, Math.max(1, Math.min(6, chars - 5))) : 0;
  if (retained >= scientific && (retained > 0 || chars < 5)) return sign + fixed(decimals);
  const s = sci();
  return s === null ? sign + fixed(decimals) : sign + s;
}

// ------------------------------------------------------------------ numbers

/** Best fraction for a value between 0 and 1, with its denominator up to the largest given. */
function bestFraction(x: number, largest: number): [number, number] {
  let [an, ad, bn, bd] = [0, 1, 1, 1];
  // Walking fractions one by one could take as many steps as the denominator is large, with a format
  // of many digits and a value near a simple fraction. So each stretch in one direction is taken at once.
  while (ad + bd <= largest) {
    const lowGap = x * ad - an;
    const highGap = bn - x * bd;
    const roomUp = Math.floor((largest - ad) / bd);
    const stepsUp = highGap > 0 ? Math.min(roomUp, Math.floor(lowGap / highGap)) : roomUp;
    if (stepsUp >= 1) {
      const [mn, md] = [an + stepsUp * bn, ad + stepsUp * bd];
      if (x * md === mn) return [mn, md];
      [an, ad] = [mn, md];
      continue;
    }
    const roomDown = Math.floor((largest - bd) / ad);
    const stepsDown = lowGap > 0 ? Math.min(roomDown, Math.ceil(highGap / lowGap) - 1) : roomDown;
    if (stepsDown >= 1) {
      const [mn, md] = [bn + stepsDown * an, bd + stepsDown * ad];
      if (x * md === mn) return [mn, md];
      [bn, bd] = [mn, md];
      continue;
    }
    // Rounding can leave neither stretch with a whole step in it, and then the next fraction decides.
    const [mn, md] = [an + bn, ad + bd];
    if (x * md === mn) return [mn, md];
    if (x * md > mn) [an, ad] = [mn, md];
    else [bn, bd] = [mn, md];
  }
  return x - an / ad <= bn / bd - x ? [an, ad] : [bn, bd];
}

function placeInteger(digits: string, count: number, placeholders: string[], grouped: boolean): string[] {
  // One entry for each placeholder, left to right. The first takes any digits there is no room for.
  const out: string[] = [];
  const group = (text: string, position: number): string => (grouped && position > 0 && position % 3 === 0 && /\d/.test(text) ? `${text},` : text);
  for (let i = 0; i < count; i++) {
    const fromRight = count - 1 - i;
    let piece = '';
    if (i === 0) {
      for (let j = digits.length - 1; j > fromRight; j--) piece += group(digits[digits.length - 1 - j], j);
    }
    const here = fromRight < digits.length ? digits[digits.length - 1 - fromRight] : placeholders[i] === '0' ? '0' : placeholders[i] === '?' ? ' ' : '';
    out.push(piece + group(here, fromRight));
  }
  return out;
}

function showNumber(tokens: Token[], value: number, seen: { scaledAway?: boolean }): string[] {
  const abs = Math.abs(value);
  const percent = tokens.filter((t) => t.k === 'pct').length;
  let n = abs * 100 ** percent;
  const expAt = tokens.findIndex((t) => t.k === 'exp');
  const slashAt = tokens.findIndex((t) => t.k === 'slash');
  if (slashAt >= 0 && tokens.some((t) => t.k === 'ph')) return showFraction(tokens, slashAt, n);
  const dotAt = tokens.findIndex((t) => t.k === 'dot');
  const end = expAt >= 0 ? expAt : tokens.length;
  const placeholderAt = (from: number, to: number): number[] => {
    const out: number[] = [];
    for (let i = from; i < to; i++) if (tokens[i].k === 'ph') out.push(i);
    return out;
  };
  const intEnd = dotAt >= 0 && dotAt < end ? dotAt : end;
  const intSlots = placeholderAt(0, intEnd);
  const fracSlots = dotAt >= 0 && dotAt < end ? placeholderAt(dotAt + 1, end) : [];
  // Commas right after the last placeholder divide by a thousand each. Commas among them group digits.
  const scaling = new Set<number>();
  const lastSlot = fracSlots.length ? fracSlots[fracSlots.length - 1] : intSlots[intSlots.length - 1];
  for (let i = (lastSlot ?? -1) + 1; i < tokens.length && tokens[i].k === 'comma'; i++) scaling.add(i);
  if (dotAt > 0) for (let i = dotAt - 1; i >= 0 && tokens[i].k === 'comma'; i--) scaling.add(i);
  n /= 1000 ** scaling.size;
  let grouped = false;
  for (let i = (intSlots[0] ?? 0) + 1; i < intEnd; i++) if (tokens[i].k === 'comma' && !scaling.has(i)) grouped = true;
  const decimals = fracSlots.length;
  let digits: string;
  let frac: string;
  let exponent = '';
  if (expAt >= 0) {
    const width = Math.max(1, intSlots.length);
    let power = n === 0 ? 0 : Math.floor(Math.log10(n));
    power = Math.floor(power / width) * width;
    let [w, f] = roundedDigits(n / 10 ** power, decimals);
    if (w.length > width) {
      power += width;
      [w, f] = roundedDigits(n / 10 ** power, decimals);
    }
    digits = n === 0 ? '0'.repeat(width) : w;
    frac = f;
    const expSlots = placeholderAt(expAt + 1, tokens.length).length;
    const plus = (tokens[expAt] as { plus: boolean }).plus;
    exponent = `E${power < 0 ? '-' : plus ? '+' : ''}${String(Math.abs(power)).padStart(expSlots, '0')}`;
  } else {
    [digits, frac] = roundedDigits(n, decimals);
    // Dividing by thousands can leave nothing, and Excel does not show a minus on that.
    seen.scaledAway = scaling.size > 0 && /^0*$/.test(digits + frac);
    if (digits === '0') digits = '';
  }
  const placed = placeInteger(digits, intSlots.length, intSlots.map((i) => (tokens[i] as { c: string }).c), grouped);
  const out: string[] = [];
  let pendingLead = intSlots.length === 0 ? digits : '';
  let intIndex = 0;
  let fracIndex = 0;
  tokens.forEach((t, i) => {
    if (t.k === 'ph') {
      if (expAt >= 0 && i > expAt) return;
      if (i < intEnd) out.push(placed[intIndex++]);
      else {
        const k = fracIndex++;
        const allZero = /^0*$/.test(frac.slice(k));
        out.push(t.c === '0' || !allZero ? frac[k] : t.c === '?' ? ' ' : '');
      }
    } else if (t.k === 'dot') {
      if (i === dotAt) {
        out.push(`${pendingLead}.`);
        pendingLead = '';
      } else out.push('.');
    } else if (t.k === 'exp') out.push(exponent);
    else if (t.k === 'pct') out.push('%');
    else if (t.k === 'lit') out.push(t.s);
    else if (t.k === 'space') out.push(' ');
    else if (t.k === 'fill') out.push('\0');
    else if (t.k === 'at' || t.k === 'general') out.push(generalNumber(abs));
    else if (t.k === 'slash') out.push('/');
  });
  if (pendingLead) out.unshift(pendingLead);
  return out;
}

function showFraction(tokens: Token[], slashAt: number, n: number): string[] {
  const before: number[] = [];
  for (let i = 0; i < slashAt; i++) if (tokens[i].k === 'ph') before.push(i);
  // The numerator is the last run of placeholders before the slash, and anything earlier is the whole part.
  let numStart = before.length - 1;
  while (numStart > 0 && before[numStart - 1] === before[numStart] - 1) numStart--;
  const numSlots = before.slice(numStart);
  const wholeSlots = before.slice(0, numStart);
  const denSlots: number[] = [];
  let fixedDen = '';
  let afterDen = slashAt + 1;
  for (; afterDen < tokens.length; afterDen++) {
    const t = tokens[afterDen];
    if (t.k === 'ph' && (t.c !== '0' || fixedDen === '')) denSlots.push(afterDen);
    else if (t.k === 'lit' && /^\d$/.test(t.s)) fixedDen += t.s;
    else if (!(t.k === 'ph')) break;
  }
  // A denominator written out, as in # ?/8, is a literal to the tokenizer only when it is not 0, # or ?.
  const literalDen = fixedDen ? Number(fixedDen) : 0;
  const hasWhole = wholeSlots.length > 0;
  let whole = hasWhole ? Math.floor(n) : 0;
  const x = hasWhole ? n - whole : n;
  let num: number;
  let den: number;
  if (literalDen) {
    den = literalDen;
    num = Math.round(x * den);
  } else {
    [num, den] = bestFraction(hasWhole ? x : x % 1, 10 ** denSlots.length - 1);
    if (!hasWhole) num += Math.floor(x) * den;
  }
  if (hasWhole && num === den) {
    whole++;
    num = 0;
  }
  const out: string[] = [];
  const blank = hasWhole && num === 0;
  const wholeText = hasWhole ? (whole === 0 && !blank ? '' : String(whole)) : '';
  const wholePlaced = placeInteger(wholeText, wholeSlots.length, wholeSlots.map((i) => (tokens[i] as { c: string }).c), false);
  const numText = String(num);
  const denText = String(den);
  let wholeIndex = 0;
  let numIndex = 0;
  let denIndex = 0;
  tokens.forEach((t, i) => {
    if (t.k === 'ph' && i < slashAt && wholeSlots.includes(i)) {
      const piece = wholePlaced[wholeIndex++];
      out.push(piece);
    } else if (t.k === 'ph' && i < slashAt) {
      const fromRight = numSlots.length - 1 - numIndex++;
      if (blank) out.push(' ');
      else if (fromRight === numSlots.length - 1 && numText.length > numSlots.length) out.push(numText.slice(0, numText.length - fromRight));
      else out.push(fromRight < numText.length ? numText[numText.length - 1 - fromRight] : t.c === '0' ? '0' : ' ');
    } else if (t.k === 'slash') out.push(blank ? ' ' : '/');
    else if (i > slashAt && i < afterDen) {
      if (t.k === 'ph') {
        const k = denIndex++;
        if (blank) out.push(' ');
        else if (k === denSlots.length - 1 && denText.length > denSlots.length) out.push(denText.slice(k));
        else out.push(k < denText.length ? denText[k] : ' ');
      } else if (t.k === 'lit') out.push(blank ? ' ' : t.s);
    } else if (t.k === 'lit') out.push(t.s);
    else if (t.k === 'space') out.push(' ');
    else if (t.k === 'fill') out.push('\0');
    else if (t.k === 'pct') out.push('%');
  });
  return out;
}

// ------------------------------------------------------------------ dates

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

function showDate(tokens: Token[], serial: number, date1904: boolean): string[] | null {
  // A decimal point right after seconds shows fractions of them.
  let places = 0;
  const shaped: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.k === 'dot' && tokens[i + 1]?.k === 'ph') {
      let j = i + 1;
      while (tokens[j]?.k === 'ph') j++;
      places = j - i - 1;
      shaped.push({ k: 'date', s: `.${'0'.repeat(places)}` });
      i = j - 1;
    } else shaped.push(t);
  }
  const scale = 10 ** places;
  const elapsed = Math.round(serial * 86400 * scale) / scale;
  const days = Math.floor(elapsed / 86400);
  if (days > 2958465 || serial < 0) return null;
  const rest = elapsed - days * 86400;
  const hour = Math.floor(rest / 3600);
  const minute = Math.floor((rest - hour * 3600) / 60);
  const second = Math.floor(rest - hour * 3600 - minute * 60);
  const fraction = rest - Math.floor(rest);
  let year: number;
  let month: number;
  let day: number;
  let weekday: number;
  if (date1904) {
    const d = new Date(Date.UTC(1904, 0, 1) + days * 86400000);
    [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
    weekday = (days + 6) % 7;
  } else {
    // Excel's calendar has a January 0, 1900, and a February 29 that never was.
    weekday = days % 7;
    if (days === 0) [year, month, day] = [1900, 0, 0];
    else if (days === 60) [year, month, day] = [1900, 1, 29];
    else {
      const d = new Date(Date.UTC(1899, 11, days < 60 ? 31 : 30) + days * 86400000);
      [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
    }
  }
  const twelve = shaped.some((t) => t.k === 'date' && (t.s === 'am/pm' || t.s === 'a/p'));
  const pad = (n: number, w: number): string => String(n).padStart(w, '0');
  const isDateToken = (t: Token | undefined): t is { k: 'date'; s: string } => t?.k === 'date' && !/^\./.test(t.s) && t.s !== 'am/pm' && t.s !== 'a/p';
  const out: string[] = [];
  shaped.forEach((t, i) => {
    if (t.k === 'lit') out.push(t.s);
    else if (t.k === 'space') out.push(' ');
    else if (t.k === 'fill') out.push('\0');
    else if (t.k === 'at' || t.k === 'general') out.push(generalNumber(serial));
    else if (t.k === 'ph') out.push(t.c === '0' ? '0' : '');
    else if (t.k === 'slash') out.push('/');
    else if (t.k === 'comma') out.push(',');
    else if (t.k === 'dot') out.push('.');
    else if (t.k === 'pct') out.push('%');
    else if (t.k === 'date') {
      const s = t.s;
      if (s === '[h]' || /^\[h+\]$/.test(s)) out.push(pad(days * 24 + hour, s.length - 2));
      else if (/^\[m+\]$/.test(s)) out.push(pad((days * 24 + hour) * 60 + minute, s.length - 2));
      else if (/^\[s+\]$/.test(s)) out.push(pad(Math.floor(elapsed), s.length - 2));
      else if (s[0] === 'y') out.push(s.length > 2 ? String(year) : pad(year % 100, 2));
      else if (s[0] === 'd') out.push(s.length === 1 ? String(day) : s.length === 2 ? pad(day, 2) : s.length === 3 ? WEEKDAYS[weekday].slice(0, 3) : WEEKDAYS[weekday]);
      else if (s[0] === 'h') out.push(pad(twelve ? hour % 12 || 12 : hour, s.length > 1 ? 2 : 1));
      else if (s[0] === 's') out.push(pad(second, s.length > 1 ? 2 : 1));
      else if (s === 'am/pm') out.push(hour < 12 ? 'AM' : 'PM');
      else if (s === 'a/p') out.push(hour < 12 ? 'A' : 'P');
      else if (s[0] === '.') out.push(fraction.toFixed(places).slice(1));
      else if (s[0] === 'm') {
        let before: Token | undefined;
        for (let k = i - 1; k >= 0 && !before; k--) if (isDateToken(shaped[k])) before = shaped[k];
        let after: Token | undefined;
        for (let k = i + 1; k < shaped.length && !after; k++) if (isDateToken(shaped[k])) after = shaped[k];
        const follows = before?.k === 'date' && /^(h|\[h)/.test(before.s);
        const leads = after?.k === 'date' && /^(s|\[s)/.test(after.s);
        if (s.length <= 2 && (follows || leads)) out.push(pad(minute, s.length));
        else if (s.length <= 2) out.push(pad(month + 1, s.length));
        else out.push(s.length === 3 ? MONTHS[month].slice(0, 3) : s.length === 5 ? MONTHS[month][0] : MONTHS[month]);
      }
    }
  });
  return out;
}

// ------------------------------------------------------------------ the whole of it

const cache = new Map<string, Section[]>();

function sectionsOf(code: string): Section[] {
  let s = cache.get(code);
  if (!s) {
    s = splitSections(code).map(parseSection);
    if (cache.size > 2000) cache.clear();
    cache.set(code, s);
  }
  return s;
}

function finish(pieces: string[], minus: boolean, color: ShownValue['color']): ShownValue {
  const sign = minus ? '-' : '';
  const at = pieces.indexOf('\0');
  if (at < 0) return { text: sign + pieces.join(''), color };
  const left = sign + pieces.slice(0, at).join('');
  const right = pieces.slice(at + 1).join('');
  return { text: `${left} ${right}`, left, right, color };
}

/** Shows a value the way a spreadsheet's format code asks. */
export function formatCellValue(value: number | string, code: string | undefined, date1904 = false): ShownValue {
  const clean = code && !/^general$/i.test(code.trim()) ? code : '';
  if (typeof value === 'string') {
    if (!clean) return { text: value };
    const sections = sectionsOf(clean);
    let section: Section | undefined;
    if (sections.length >= 4) section = sections[3];
    else if (sections[sections.length - 1].tokens.some((t) => t.k === 'at')) section = sections[sections.length - 1];
    if (!section) return { text: value };
    const pieces = section.tokens.map((t) => (t.k === 'at' ? value : t.k === 'lit' ? t.s : t.k === 'space' ? ' ' : t.k === 'fill' ? '\0' : ''));
    return finish(pieces, false, section.color);
  }
  if (!clean || clean === '@') return { text: generalNumber(value), general: true };
  const sections = sectionsOf(clean);
  const { section, minus } = chooseSection(sections, value);
  if (section.isDate) {
    const pieces = showDate(section.tokens, value, date1904);
    if (!pieces) return { text: '', hashes: true };
    return finish(pieces, false, section.color);
  }
  if (section.tokens.length === 0) return { text: '' };
  if (section.tokens.every((t) => t.k === 'general' || t.k === 'at')) return { text: generalNumber(minus ? value : Math.abs(value)), general: true, color: section.color };
  if (!section.tokens.some((t) => t.k === 'ph' || t.k === 'general' || t.k === 'at')) {
    const pieces = section.tokens.map((t) => (t.k === 'lit' ? t.s : t.k === 'space' ? ' ' : t.k === 'fill' ? '\0' : t.k === 'pct' ? '%' : t.k === 'dot' ? '.' : t.k === 'comma' ? ',' : t.k === 'slash' ? '/' : ''));
    return finish(pieces, false, section.color);
  }
  // A fraction with no whole part only has so many digits to give.
  if (section.tokens.some((t) => t.k === 'slash') && !section.tokens.some((t, i) => t.k === 'lit' && t.s === ' ' && i > 0) && Math.abs(value) >= 1e10) return { text: '', hashes: true };
  const seen: { scaledAway?: boolean } = {};
  const pieces = showNumber(section.tokens, value, seen);
  return finish(pieces, minus && !seen.scaledAway, section.color);
}
