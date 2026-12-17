// The script environment: Acrobat's scripting objects, written in plain JavaScript and run inside
// the sandbox. Everything that touches the document goes through the single __host bridge.
export const PRELUDE = String.raw`
var __call = function (m, a) {
  var r = JSON.parse(__host(m, JSON.stringify(a || [])));
  if (r && r.__error) throw new Error(r.__error);
  return r ? r.v : undefined;
};
var console = {
  println: function (s) { __call('console', [String(s)]); },
  log: function () { __call('console', [Array.prototype.map.call(arguments, String).join(' ')]); },
  show: function () {}, hide: function () {},
  clear: function () { __call('consoleClear'); }
};
var color = {
  transparent: ['T'], black: ['G', 0], white: ['G', 1], red: ['RGB', 1, 0, 0], green: ['RGB', 0, 1, 0], blue: ['RGB', 0, 0, 1],
  cyan: ['CMYK', 1, 0, 0, 0], magenta: ['CMYK', 0, 1, 0, 0], yellow: ['CMYK', 0, 0, 1, 0], dkGray: ['G', 0.25], gray: ['G', 0.5], ltGray: ['G', 0.75],
  equal: function (a, b) { return JSON.stringify(a) === JSON.stringify(b); }
};
var display = { visible: 0, hidden: 1, noPrint: 2, noView: 3 };
var border = { s: 'solid', b: 'beveled', d: 'dashed', i: 'inset', u: 'underline' };
var style = { ch: 'check', cr: 'cross', di: 'diamond', ci: 'circle', st: 'star', sq: 'square' };
var font = { Times: 'Times-Roman', TimesB: 'Times-Bold', TimesI: 'Times-Italic', TimesBI: 'Times-BoldItalic', Helv: 'Helvetica', HelvB: 'Helvetica-Bold', HelvI: 'Helvetica-Oblique', HelvBI: 'Helvetica-BoldOblique', Cour: 'Courier', CourB: 'Courier-Bold', CourI: 'Courier-Oblique', CourBI: 'Courier-BoldOblique', Symbol: 'Symbol', ZapfD: 'ZapfDingbats' };
var app = {
  viewerType: 'Folio', viewerVariation: 'Full', viewerVersion: 1, platform: 'FOLIO', language: 'ENU', formsVersion: 1, runtimeHighlight: false,
  alert: function (m) { __call('alert', [String(typeof m === 'object' && m ? m.cMsg : m)]); return 1; },
  beep: function () {},
  response: function (m) { return typeof m === 'object' && m ? (m.cDefault === undefined ? null : m.cDefault) : null; },
  calculateNow: function () { __recalc(); },
  trustedFunction: function (f) { return f; },
  beginPriv: function () {}, endPriv: function () {},
  setTimeOut: function () { return {}; }, clearTimeOut: function () {}, setInterval: function () { return {}; }, clearInterval: function () {},
  execMenuItem: function () { throw new Error('Menu commands are not available to scripts'); },
  launchURL: function () { throw new Error('Scripts may not open URLs'); },
  openDoc: function () { throw new Error('Scripts may not open other documents'); },
  newDoc: function () { throw new Error('Scripts may not create documents'); },
  get activeDocs() { return [__doc]; },
  get fs() { return { isFullScreen: false }; },
  addMenuItem: function () {}, addSubMenu: function () {}, addToolButton: function () {}
};

var __pad = function (n, w) { n = String(n); while (n.length < w) n = '0' + n; return n; };
var __MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
var __DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var __FMT = /yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|HH|H|hh|h|MM|M|ss|s|tt|t/g;
var util = {
  printd: function (f, d) {
    if (f === 0) f = 'D:yyyymmddHHMMss';
    else if (f === 1) f = 'yyyy.mm.dd HH:MM:ss';
    else if (f === 2) f = 'm/d/yy h:MM:ss tt';
    var h = d.getHours(), h12 = h % 12 || 12;
    return String(f).replace(__FMT, function (t) {
      switch (t) {
        case 'yyyy': return d.getFullYear();
        case 'yy': return __pad(d.getFullYear() % 100, 2);
        case 'mmmm': return __MONTHS[d.getMonth()];
        case 'mmm': return __MONTHS[d.getMonth()].slice(0, 3);
        case 'mm': return __pad(d.getMonth() + 1, 2);
        case 'm': return d.getMonth() + 1;
        case 'dddd': return __DAYS[d.getDay()];
        case 'ddd': return __DAYS[d.getDay()].slice(0, 3);
        case 'dd': return __pad(d.getDate(), 2);
        case 'd': return d.getDate();
        case 'HH': return __pad(h, 2);
        case 'H': return h;
        case 'hh': return __pad(h12, 2);
        case 'h': return h12;
        case 'MM': return __pad(d.getMinutes(), 2);
        case 'M': return d.getMinutes();
        case 'ss': return __pad(d.getSeconds(), 2);
        case 's': return d.getSeconds();
        case 'tt': return h < 12 ? 'am' : 'pm';
        case 't': return h < 12 ? 'a' : 'p';
      }
      return t;
    });
  },
  scand: function (f, s) {
    if (f === 0) f = 'D:yyyymmddHHMMss';
    else if (f === 1) f = 'yyyy.mm.dd HH:MM:ss';
    else if (f === 2) f = 'm/d/yy h:MM:ss tt';
    var order = [];
    var source = String(f).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&').replace(__FMT, function (t) {
      order.push(t);
      if (t === 'mmmm' || t === 'mmm' || t === 'dddd' || t === 'ddd') return '([A-Za-z]+)';
      if (t === 'tt' || t === 't') return '([AaPp][Mm]?)';
      if (t === 'yyyy') return '(\\d{4})';
      return t.length === 2 ? '(\\d{1,2})' : '(\\d{1,2})';
    });
    var m = new RegExp('^\\s*' + source + '\\s*$').exec(String(s));
    if (!m) return null;
    var now = new Date(), y = now.getFullYear(), mo = 0, da = 1, h = 0, mi = 0, se = 0, pm = null;
    for (var i = 0; i < order.length; i++) {
      var v = m[i + 1], n = Number(v);
      switch (order[i]) {
        case 'yyyy': y = n; break;
        case 'yy': y = n < 50 ? 2000 + n : 1900 + n; break;
        case 'mmmm': case 'mmm':
          mo = -1;
          for (var k = 0; k < 12; k++) if (__MONTHS[k].toLowerCase().indexOf(v.toLowerCase().slice(0, 3)) === 0) mo = k;
          if (mo < 0) return null;
          break;
        case 'mm': case 'm': mo = n - 1; break;
        case 'dd': case 'd': da = n; break;
        case 'HH': case 'H': case 'hh': case 'h': h = n; break;
        case 'MM': case 'M': mi = n; break;
        case 'ss': case 's': se = n; break;
        case 'tt': case 't': pm = /^p/i.test(v); break;
      }
    }
    if (pm === true && h < 12) h += 12;
    if (pm === false && h === 12) h = 0;
    if (mo < 0 || mo > 11 || da < 1 || da > 31 || h > 23 || mi > 59 || se > 59) return null;
    var d = new Date(y, mo, da, h, mi, se);
    if (d.getMonth() !== mo) return null;
    return d;
  },
  printf: function (f) {
    var args = arguments, ai = 1;
    return String(f).replace(/%(,\d)?([-+ 0#]*)(\d+)?(?:\.(\d+))?([dfsx%])/g, function (all, sep, flags, width, prec, type) {
      if (type === '%') return '%';
      var v = args[ai++], out;
      if (type === 's') out = String(v);
      else if (type === 'x') out = (Number(v) >>> 0).toString(16).toUpperCase();
      else {
        var n = Number(v);
        out = type === 'd' ? String(Math.trunc(n)) : n.toFixed(prec === undefined ? 6 : Number(prec));
        if (sep) out = __groupDigits(out, Number(sep.charAt(1)));
        if (flags.indexOf('+') >= 0 && n >= 0) out = '+' + out;
      }
      if (width) {
        var w = Number(width), pad = flags.indexOf('0') >= 0 ? '0' : ' ';
        while (out.length < w) out = flags.indexOf('-') >= 0 ? out + ' ' : pad + out;
      }
      return out;
    });
  },
  printx: function (mask, s) {
    s = String(s);
    var out = '', j = 0, mode = 0;
    var take = function (test) {
      while (j < s.length && !test(s.charAt(j))) j++;
      if (j >= s.length) return null;
      var c = s.charAt(j++);
      return mode === 1 ? c.toUpperCase() : mode === -1 ? c.toLowerCase() : c;
    };
    for (var i = 0; i < mask.length; i++) {
      var m = mask.charAt(i), c = null;
      if (m === '\\') { out += mask.charAt(++i); continue; }
      if (m === '>') { mode = 1; continue; }
      if (m === '<') { mode = -1; continue; }
      if (m === '=') { mode = 0; continue; }
      if (m === '*') { out += s.slice(j); j = s.length; continue; }
      if (m === '?') c = take(function () { return true; });
      else if (m === 'X') c = take(function (x) { return /[A-Za-z0-9]/.test(x); });
      else if (m === 'A') c = take(function (x) { return /[A-Za-z]/.test(x); });
      else if (m === '9') c = take(function (x) { return /[0-9]/.test(x); });
      else { out += m; continue; }
      if (c === null) break;
      out += c;
    }
    return out;
  },
  byteToChar: function (n) { return String.fromCharCode(n); }
};
var __groupDigits = function (s, style) {
  var neg = s.charAt(0) === '-';
  if (neg) s = s.slice(1);
  var parts = s.split('.'), whole = parts[0], frac = parts[1];
  var thousands = style === 0 ? ',' : style === 2 ? '.' : '';
  var decimal = style === 2 || style === 3 ? ',' : '.';
  if (thousands) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, thousands);
  return (neg ? '-' : '') + whole + (frac !== undefined ? decimal + frac : '');
};

// -- Fields
function Field(name) { this.__n = name; }
var __fieldProp = function (js, prop) {
  Object.defineProperty(Field.prototype, js, {
    get: function () { return __call('fieldGet', [this.__n, prop || js]); },
    set: function (v) { __call('fieldSet', [this.__n, prop || js, v]); },
    enumerable: true
  });
};
['type', 'readonly', 'required', 'hidden', 'display', 'rect', 'page', 'userName', 'charLimit', 'multiline', 'password', 'comb', 'numItems', 'textSize', 'textFont', 'textColor', 'fillColor', 'strokeColor', 'borderColor', 'borderStyle', 'lineWidth', 'alignment', 'defaultValue', 'exportValues', 'calcOrderIndex', 'submitName'].forEach(function (p) { __fieldProp(p); });
Object.defineProperty(Field.prototype, 'name', { get: function () { return this.__n; }, enumerable: true });
Object.defineProperty(Field.prototype, 'doc', { get: function () { return __doc; } });
Object.defineProperty(Field.prototype, 'value', {
  get: function () {
    var v = __call('fieldGet', [this.__n, 'value']);
    if (typeof v === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) return Number(v);
    return v;
  },
  set: function (v) { __call('fieldSet', [this.__n, 'value', v === null || v === undefined ? '' : Array.isArray(v) ? v : String(v)]); },
  enumerable: true
});
Object.defineProperty(Field.prototype, 'valueAsString', {
  get: function () { var v = __call('fieldGet', [this.__n, 'value']); return Array.isArray(v) ? v.join(',') : String(v === null || v === undefined ? '' : v); }
});
Field.prototype.getItemAt = function (i, exportValue) { return __call('fieldItem', [this.__n, i, exportValue !== false]); };
Field.prototype.setItems = function (items) { __call('fieldSet', [this.__n, 'items', items]); };
Field.prototype.clearItems = function () { __call('fieldSet', [this.__n, 'items', []]); };
Field.prototype.insertItemAt = function (label, exportValue, at) { __call('fieldInsertItem', [this.__n, label, exportValue, at]); };
Field.prototype.deleteItemAt = function (at) { __call('fieldDeleteItem', [this.__n, at]); };
Field.prototype.isBoxChecked = function () { var v = this.value; return v !== 'Off' && v !== '' && v !== null; };
Field.prototype.checkThisBox = function (i, b) { this.value = b === false ? 'Off' : (__call('fieldGet', [this.__n, 'exportValues']) || ['Yes'])[i || 0]; };
Field.prototype.setAction = function (trigger, code) { __call('fieldAction', [this.__n, trigger, code]); };
Field.prototype.setFocus = function () {};
Field.prototype.getArray = function () {
  var name = this.__n, out = [];
  __call('fieldNames').forEach(function (n) { if (n === name || n.indexOf(name + '.') === 0) out.push(new Field(n)); });
  return out;
};

// -- The document
var __doc = {
  get numPages() { return __call('docGet', ['numPages']); },
  get numFields() { return __call('fieldNames').length; },
  get pageNum() { return 0; }, set pageNum(v) {},
  get documentFileName() { return __call('docGet', ['fileName']); },
  get path() { return '/' + __call('docGet', ['fileName']); },
  get dirty() { return __call('docGet', ['modified']); },
  get info() { return __call('docGet', ['info']); },
  get title() { return __call('docGet', ['info']).Title; }, set title(v) { __call('docInfo', ['Title', v]); },
  get author() { return __call('docGet', ['info']).Author; }, set author(v) { __call('docInfo', ['Author', v]); },
  get subject() { return __call('docGet', ['info']).Subject; }, set subject(v) { __call('docInfo', ['Subject', v]); },
  get keywords() { return __call('docGet', ['info']).Keywords; }, set keywords(v) { __call('docInfo', ['Keywords', v]); },
  get creator() { return __call('docGet', ['info']).Creator; },
  get producer() { return __call('docGet', ['info']).Producer; },
  getField: function (n) {
    var names = __call('fieldNames'), s = String(n);
    for (var i = 0; i < names.length; i++) if (names[i] === s || names[i].indexOf(s + '.') === 0) return new Field(names[i] === s ? s : s);
    return null;
  },
  getNthFieldName: function (i) { return __call('fieldNames')[i]; },
  addField: function (n, t, p, r) {
    if (typeof n === 'object') { t = n.cFieldType; p = n.nPageNum; r = n.oCoords; n = n.cName; }
    __call('fieldAdd', [n, t, p, r]);
    return new Field(n);
  },
  removeField: function (n) { __call('fieldRemove', [n]); },
  resetForm: function (names) { __call('resetForm', [names || null]); },
  calculateNow: function () { __recalc(); },
  getAnnots: function (o) { return __call('annots', [o && o.nPage !== undefined ? o.nPage : typeof o === 'number' ? o : null]); },
  addAnnot: function (spec) { return __call('addAnnot', [spec]); },
  getPageNumWords: function (p) { return __call('pageWords', [p === undefined ? 0 : p]).length; },
  getPageNthWord: function (p, i, strip) {
    var w = __call('pageWords', [p === undefined ? 0 : p])[i === undefined ? 0 : i];
    if (w === undefined) throw new Error('Word index out of range');
    return strip === false ? w : w.replace(/^[^\w]+|[^\w]+$/g, '');
  },
  getPageBox: function (box, p) { return __call('pageBox', [box || 'Crop', p === undefined ? 0 : p]); },
  getPageRotation: function (p) { return __call('pageRotation', [p === undefined ? 0 : p]); },
  setPageRotations: function (a, b, r) {
    if (typeof a === 'object' && a) { b = a.nEnd; r = a.nRotate; a = a.nStart; }
    __call('setRotations', [a === undefined ? 0 : a, b === undefined ? a : b, r || 0]);
  },
  deletePages: function (a, b) {
    if (typeof a === 'object' && a) { b = a.nEnd; a = a.nStart; }
    __call('deletePages', [a === undefined ? 0 : a, b === undefined ? a : b]);
  },
  newPage: function (at, w, h) {
    if (typeof at === 'object' && at) { h = at.nHeight; w = at.nWidth; at = at.nPage; }
    __call('newPage', [at === undefined ? -1 : at, w || 612, h || 792]);
  },
  addWatermarkFromText: function (o) { __call('watermark', [typeof o === 'string' ? { cText: o } : o]); },
  addScript: function (n, c) { __call('addScript', [n, c]); },
  removeScript: function (n) { __call('removeScript', [n]); },
  get bookmarkRoot() { return { children: __call('bookmarks'), createChild: function (n, e, i) { __call('addBookmark', [n, e, i]); } }; },
  saveAs: function () { throw new Error('Scripts may not write files'); },
  submitForm: function () { throw new Error('Scripts may not send form data'); },
  mailDoc: function () { throw new Error('Scripts may not send mail'); },
  mailForm: function () { throw new Error('Scripts may not send mail'); },
  print: function () { throw new Error('Scripts may not print'); },
  importDataObject: function () { throw new Error('Scripts may not read files'); },
  exportDataObject: function () { throw new Error('Scripts may not write files'); }
};
['getField', 'getNthFieldName', 'addField', 'removeField', 'resetForm', 'getAnnots', 'addAnnot', 'getPageNumWords', 'getPageNthWord', 'getPageBox', 'getPageRotation', 'setPageRotations', 'deletePages', 'newPage', 'addWatermarkFromText', 'addScript', 'removeScript', 'calculateNow'].forEach(function (k) {
  globalThis[k] = function () { return __doc[k].apply(__doc, arguments); };
});
['numPages', 'numFields', 'documentFileName', 'info', 'title', 'author', 'subject', 'keywords', 'creator', 'producer', 'path', 'dirty'].forEach(function (k) {
  Object.defineProperty(globalThis, k, { get: function () { return __doc[k]; }, set: function (v) { __doc[k] = v; } });
});

// -- Standard form helpers (the AF functions that calculated forms call)
var event = { rc: true, value: '', change: '', changeEx: '', selStart: 0, selEnd: 0, willCommit: true, modifier: false, shift: false, type: 'Doc', name: 'Exec', target: __doc, source: null, targetName: '' };
function AFMakeNumber(v) {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined) return null;
  var s = String(v).replace(/[^\d.,\-()]/g, '');
  if (s === '') return null;
  var neg = /^\(.*\)$/.test(s) || s.indexOf('-') >= 0;
  s = s.replace(/[()\-]/g, '');
  if (s.indexOf(',') > s.indexOf('.') && s.lastIndexOf(',') === s.length - 3) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  var n = parseFloat(s);
  return isNaN(n) ? null : neg ? -n : n;
}
function AFExtractNums(s) { return String(s).match(/\d+/g); }
function AFMergeChange(e) {
  var v = String(e.value);
  if (e.willCommit) return v;
  return v.slice(0, e.selStart < 0 ? 0 : e.selStart) + e.change + v.slice(e.selEnd < 0 ? v.length : e.selEnd);
}
function AFNumber_Format(nDec, sepStyle, negStyle, currStyle, strCurrency, bPrepend) {
  if (event.value === '' || event.value === null || event.value === undefined) { event.value = ''; return; }
  var n = AFMakeNumber(event.value);
  if (n === null) { event.value = ''; return; }
  var neg = n < 0;
  var body = __groupDigits(Math.abs(n).toFixed(nDec), sepStyle);
  if (strCurrency) body = bPrepend ? strCurrency + body : body + strCurrency;
  if (neg) {
    if (negStyle === 2 || negStyle === 3) body = '(' + body + ')';
    else if (negStyle === 0) body = '-' + body;
    if ((negStyle === 1 || negStyle === 3) && event.target && event.target.__n) event.__negativeRed = true;
  }
  event.value = body;
}
function AFNumber_Keystroke(nDec, sepStyle) {
  var v = AFMergeChange(event);
  if (!event.willCommit) {
    var decimal = sepStyle > 1 ? ',' : '.';
    event.rc = new RegExp('^[-+]?[\\d' + (sepStyle > 1 ? '.' : ',') + ']*\\' + decimal + '?\\d*$').test(v);
    return;
  }
  if (v === '') return;
  if (AFMakeNumber(v) === null) { event.rc = false; app.alert('The value entered does not match the format of the field.'); }
}
function AFPercent_Format(nDec, sepStyle, bPrepend) {
  if (event.value === '' || event.value === null) { event.value = ''; return; }
  var n = AFMakeNumber(event.value);
  if (n === null) { event.value = ''; return; }
  var body = __groupDigits((n * 100).toFixed(nDec), sepStyle);
  event.value = bPrepend ? '%' + body : body + '%';
}
function AFPercent_Keystroke(nDec, sepStyle) { AFNumber_Keystroke(nDec, sepStyle); }
var __DATE_FORMATS = ['m/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM'];
var __TIME_FORMATS = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'];
function AFParseDateEx(s, f) {
  var d = util.scand(f, s);
  if (d) return d;
  var nums = AFExtractNums(s);
  if (!nums || nums.length < 2) return null;
  var order = [];
  String(f).replace(/yy+|m+|d+/g, function (t) { order.push(t.charAt(0)); return t; });
  // People type dates in the usual orders whatever the display format is.
  if (nums.length >= 3 && nums[0].length === 4) order = ['y', 'm', 'd'];
  else if (nums.length >= 3 && nums[2].length === 4) order = String(f).search(/d/) < String(f).search(/m/) ? ['d', 'm', 'y'] : ['m', 'd', 'y'];
  var now = new Date(), y = now.getFullYear(), mo = now.getMonth(), da = 1;
  for (var i = 0; i < order.length && i < nums.length; i++) {
    var n = Number(nums[i]);
    if (order[i] === 'y') y = n < 100 ? (n < 50 ? 2000 + n : 1900 + n) : n;
    else if (order[i] === 'm') mo = n - 1;
    else da = n;
  }
  d = new Date(y, mo, da);
  return d.getMonth() === mo ? d : null;
}
function AFDate_FormatEx(f) {
  if (!event.value) return;
  var d = AFParseDateEx(String(event.value), f);
  event.value = d ? util.printd(f, d) : '';
}
function AFDate_Format(i) { AFDate_FormatEx(__DATE_FORMATS[i]); }
function AFDate_KeystrokeEx(f) {
  if (!event.willCommit || !event.value) return;
  if (!AFParseDateEx(String(event.value), f)) { event.rc = false; app.alert('Invalid date/time: please ensure that the date/time exists. Field [ ' + event.targetName + ' ] should match format ' + f); }
}
function AFDate_Keystroke(i) { AFDate_KeystrokeEx(__DATE_FORMATS[i]); }
function AFTime_FormatEx(f) { AFDate_FormatEx(f); }
function AFTime_Format(i) { AFDate_FormatEx(__TIME_FORMATS[i]); }
function AFTime_KeystrokeEx(f) { AFDate_KeystrokeEx(f); }
function AFTime_Keystroke(i) { AFDate_KeystrokeEx(__TIME_FORMATS[i]); }
var __SPECIAL = ['99999', '99999-9999', null, '999-99-9999'];
function AFSpecial_Format(i) {
  var v = String(event.value === null || event.value === undefined ? '' : event.value);
  if (i === 2) {
    var digits = v.replace(/\D/g, '');
    event.value = util.printx(digits.length >= 10 ? '(999) 999-9999' : '999-9999', digits);
  } else event.value = util.printx(__SPECIAL[i], v);
}
function AFSpecial_KeystrokeEx(mask) {
  if (!event.willCommit) return;
  var v = String(AFMergeChange(event));
  if (v && util.printx(mask, v).length !== mask.replace(/\\/g, '').length) { event.rc = false; app.alert('The value entered does not match the format of the field.'); }
}
function AFSpecial_Keystroke(i) { AFSpecial_KeystrokeEx(i === 2 ? (String(event.value).replace(/\D/g, '').length > 7 ? '(999) 999-9999' : '999-9999') : __SPECIAL[i]); }
function AFRange_Validate(bGT, nGT, bLT, nLT) {
  if (event.value === '' || event.value === null) return;
  var n = AFMakeNumber(event.value);
  if (n === null) return;
  var low = bGT && n < nGT, high = bLT && n > nLT;
  if (low || high) {
    event.rc = false;
    var why = bGT && bLT ? 'greater than or equal to ' + nGT + ' and less than or equal to ' + nLT : bGT ? 'greater than or equal to ' + nGT : 'less than or equal to ' + nLT;
    app.alert('Invalid value: must be ' + why + '.');
  }
}
function AFSimple(fn, a, b) {
  switch (fn) {
    case 'AVG': case 'SUM': return a + b;
    case 'PRD': return a * b;
    case 'MIN': return Math.min(a, b);
    case 'MAX': return Math.max(a, b);
  }
  return 0;
}
function AFSimple_Calculate(fn, fields) {
  if (typeof fields === 'string') fields = fields.split(/\s*,\s*/);
  var values = [];
  for (var i = 0; i < fields.length; i++) {
    var f = __doc.getField(fields[i]);
    if (!f) continue;
    f.getArray().forEach(function (g) {
      var v = AFMakeNumber(g.value);
      if (v !== null) values.push(v);
    });
  }
  if (!values.length) { event.value = fn === 'PRD' ? 1 : 0; return; }
  var r = values[0];
  for (var j = 1; j < values.length; j++) r = AFSimple(fn, r, values[j]);
  event.value = fn === 'AVG' ? r / values.length : r;
}
var AFParseTime = function (s, f) { return AFParseDateEx(s, f); };
var AFDefined = function (v) { return v !== undefined && v !== null; };

// -- Running field scripts
var __runScript = function (script) {
  return (function (__src) { return eval(__src); }).call(__doc, script);
};
var __fieldEvent = function (name, kind, value, extra) {
  event = { rc: true, value: value, change: '', changeEx: '', selStart: 0, selEnd: 0, willCommit: true, modifier: false, shift: false, type: 'Field', name: kind, target: new Field(name), source: null, targetName: name };
  if (extra) for (var k in extra) event[k] = extra[k];
  return event;
};
var __runFieldScript = function (name, kind, script, value, extra) {
  var e = __fieldEvent(name, kind, value, extra);
  __runScript(script);
  return { rc: e.rc !== false, value: e.value === undefined || e.value === null ? '' : e.value };
};
var __display = function (name, script, value) {
  var r = __runFieldScript(name, 'Format', script, value);
  __call('fieldDisplay', [name, String(r.value)]);
};
var __recalc = function () {
  var order = __call('calcOrder');
  var changed = [];
  order.forEach(function (f) {
    var before = new Field(f.name).valueAsString;
    var r = __runFieldScript(f.name, 'Calculate', f.calculate, before);
    if (r.rc) {
      var after = String(r.value);
      if (after !== before) {
        __call('fieldSet', [f.name, 'value', after]);
        changed.push(f.name);
      }
      if (f.format) __display(f.name, f.format, after);
    }
  });
  return changed;
};
var __commit = function (name, value, scripts) {
  var field = new Field(name);
  var previous = field.valueAsString;
  if (scripts.keystroke) {
    var k = __runFieldScript(name, 'Keystroke', scripts.keystroke, value, { willCommit: true });
    if (!k.rc) return { ok: false, previous: previous };
    value = k.value;
  }
  if (scripts.validate) {
    var v = __runFieldScript(name, 'Validate', scripts.validate, value);
    if (!v.rc) return { ok: false, previous: previous };
    value = v.value;
  }
  __call('fieldSet', [name, 'value', Array.isArray(value) ? value : String(value)]);
  if (scripts.format) __display(name, scripts.format, String(value));
  return { ok: true };
};
`;

/** XFA's object model inside the sandbox, by way of the bridge functions. */
export const XFA_PRELUDE = `
var __nodes = new Map();
var __datas = new Map();
function __wrap(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') return raw;
  if (raw.n !== undefined) return __node(raw.n);
  if (raw.d !== undefined) return __node(raw.d);
  if (raw.list) return __list(raw.list.map(__wrap));
  if (raw.script !== undefined) return __scriptObject(raw.script, raw.code);
  if (raw.method) {
    var on = raw.on, method = raw.method;
    return function () { return __wrap(JSON.parse(__xcall(String(on), method, JSON.stringify(Array.prototype.map.call(arguments, __plain))))); };
  }
  return raw;
}
var __scripts = new Map();
function __scriptObject(id, code) {
  var made = __scripts.get(id);
  if (made) return made;
  made = {};
  __scripts.set(id, made);
  var names = [];
  var found = /^[ \\t]*(?:function[ \\t]+([\\w$]+)|var[ \\t]+([\\w$]+))/gm;
  var m;
  while ((m = found.exec(code))) names.push(m[1] || m[2]);
  var body = 'with (__scope_) {' + code + '\\n; return {' + names.map(function (n) { return JSON.stringify(n) + ':typeof ' + n + ' === "undefined" ? undefined : ' + n; }).join(',') + '}; }';
  try {
    var values = new Function('__scope_', body)(__scope(__roots.self));
    for (var k in values) made[k] = values[k];
  } catch (e) {
    /* A script object that does not run offers nothing, and what uses it says so. */
  }
  return made;
}
function __plain(v) {
  if (v && typeof v === 'object' && v.__id !== undefined) return { __node: v.__id };
  return v === undefined ? null : v;
}
function __list(items) {
  items.item = function (i) { return items[i] === undefined ? null : items[i]; };
  items.append = function () { return null; };
  items.remove = function () { return null; };
  items.insert = function () { return null; };
  items.namedItem = function (n) { for (var i = 0; i < items.length; i++) if (items[i].name === n) return items[i]; return null; };
  return items;
}
function __node(id) {
  var p = __nodes.get(id);
  if (p) return p;
  p = new Proxy({}, {
    get: function (t, k) {
      if (k === '__id') return id;
      if (typeof k !== 'string') return undefined;
      if (k === 'toString' || k === 'valueOf') return function () { var v = __wrap(JSON.parse(__xget(String(id), 'rawValue'))); return v === null ? '' : v; };
      if (k === 'then') return undefined;
      return __wrap(JSON.parse(__xget(String(id), k)));
    },
    set: function (t, k, v) {
      __xset(String(id), String(k), JSON.stringify(__plain(v) === undefined ? null : __plain(v)));
      return true;
    },
    has: function () { return true; },
  });
  __nodes.set(id, p);
  return p;
}
function __scope(self) {
  return new Proxy({}, {
    has: function (t, k) {
      if (typeof k !== 'string') return false;
      if (k === 'xfa' || k === 'event') return true;
      if (k in globalThis) return false;
      return !!__xhas(String(self), k);
    },
    get: function (t, k) {
      if (k === Symbol.unscopables) return undefined;
      if (k === 'xfa') return __node(__roots.xfa);
      if (k === 'event') return __node(__roots.event);
      return __wrap(JSON.parse(__xcall(String(self), 'resolveNode', JSON.stringify([String(k)]))));
    },
    set: function (t, k, v) {
      var target = __node(self).resolveNode(String(k));
      if (target) target.rawValue = v;
      return true;
    },
  });
}
var __roots = { xfa: 0, event: 0, self: 0 };
var console = { println: function () {}, show: function () {}, hide: function () {}, clear: function () {}, log: function () {} };
var __compiled = new Map();
function __xrun(code, self, xfaId, eventId) {
  __roots.xfa = xfaId;
  __roots.event = eventId;
  __roots.self = self;
  var fn = __compiled.get(code);
  if (!fn) {
    // A script's value is that of its last statement, which only eval gives, and with makes its bare names find the form.
    fn = new Function('__scope_', 'with (__scope_) { return eval(' + JSON.stringify(code) + '); }');
    if (__compiled.size > 3000) __compiled.clear();
    __compiled.set(code, fn);
  }
  var value = fn.call(__node(self), __scope(self));
  if (value && typeof value === 'object') return 'undefined';
  return value === undefined ? 'undefined' : JSON.stringify(value);
}
`;
