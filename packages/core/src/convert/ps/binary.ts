// The system name table of the PostScript Language Reference (Appendix F): what each number stands for, where a binary token or
// sequence names something by number. 226 to 255 are not assigned. Ghostscript has the same table, without errordict and handleerror.
import { MARK, PsArray, PsError, PsName, PsReal, PsString, PsValue } from './values';

const TABLE = `
abs add aload anchorsearch and arc arcn arct arcto array ashow astore awidthshow begin bind bitshift ceiling
charpath clear cleartomark clip clippath closepath concat concatmatrix copy count counttomark currentcmykcolor
currentdash currentdict currentfile currentfont currentgray currentgstate currenthsbcolor currentlinecap
currentlinejoin currentlinewidth currentmatrix currentpoint currentrgbcolor currentshared curveto cvi cvlit
cvn cvr cvrs cvs cvx def defineusername dict div dtransform dup end eoclip eofill eoviewclip eq exch exec exit
file fill findfont flattenpath floor flush flushfile for forall ge get getinterval grestore gsave gstate gt
identmatrix idiv idtransform if ifelse image imagemask index ineofill infill initviewclip inueofill inufill
invertmatrix itransform known le length lineto load loop lt makefont matrix maxlength mod moveto mul ne neg
newpath not null or pathbbox pathforall pop print printobject put putinterval rcurveto read readhexstring
readline readstring rectclip rectfill rectstroke rectviewclip repeat restore rlineto rmoveto roll rotate round
save scale scalefont search selectfont setbbox setcachedevice setcachedevice2 setcharwidth setcmykcolor
setdash setfont setgray setgstate sethsbcolor setlinecap setlinejoin setlinewidth setmatrix setrgbcolor
setshared shareddict show showpage stop stopped store string stringwidth stroke strokepath sub systemdict
token transform translate truncate type uappend ucache ueofill ufill undef upath userdict ustroke viewclip
viewclippath where widthshow write writehexstring writeobject writestring wtranslation xor xshow xyshow yshow
FontDirectory SharedFontDirectory Courier Courier-Bold Courier-BoldOblique Courier-Oblique Helvetica
Helvetica-Bold Helvetica-BoldOblique Helvetica-Oblique Symbol Times-Bold Times-BoldItalic Times-Italic
Times-Roman execuserobject currentcolor currentcolorspace currentglobal execform filter findresource
globaldict makepattern setcolor setcolorspace setglobal setpagedevice setpattern . . . . . . . . . . . . . . . . . . . . . . . . . . . . . .
= == ISOLatin1Encoding StandardEncoding [ ] atan banddevice bytesavailable cachestatus closefile colorimage
condition copypage cos countdictstack countexecstack cshow currentblackgeneration currentcacheparams
currentcolorscreen currentcolortransfer currentcontext currentflat currenthalftone currenthalftonephase
currentmiterlimit currentobjectformat currentpacking currentscreen currentstrokeadjust currenttransfer
currentundercolorremoval defaultmatrix definefont deletefile detach deviceinfo dictstack echo erasepage
errordict execstack executeonly exp false filenameforall fileposition fork framedevice grestoreall handleerror
initclip initgraphics initmatrix instroke inustroke join kshow ln lock log mark monitor noaccess notify
nulldevice packedarray quit rand rcheck readonly realtime renamefile renderbands resetfile reversepath
rootfont rrand run scheck setblackgeneration setcachelimit setcacheparams setcolorscreen setcolortransfer
setfileposition setflat sethalftone sethalftonephase setmiterlimit setobjectformat setpacking setscreen
setstrokeadjust settransfer setucacheparams setundercolorremoval sin sqrt srand stack status statusdict true
ucachestatus undefinefont usertime ustrokepath version vmreclaim vmstatus wait wcheck xcheck yield
defineuserobject undefineuserobject UserObjects cleardictstack A B C D E F G H I J K L M N O P Q R S T U V W X
Y Z a b c d e f g h i j k l m n o p q r s t u v w x y z setvmthreshold << >> currentcolorrendering
currentdevparams currentoverprint currentpagedevice currentsystemparams currentuserparams defineresource
findencoding gcheck glyphshow languagelevel product pstack resourceforall resourcestatus revision serialnumber
setcolorrendering setdevparams setoverprint setsystemparams setuserparams startjob undefineresource
GlobalFontDirectory ASCII85Decode ASCII85Encode ASCIIHexDecode ASCIIHexEncode CCITTFaxDecode CCITTFaxEncode
DCTDecode DCTEncode LZWDecode LZWEncode NullEncode RunLengthDecode RunLengthEncode SubFileDecode CIEBasedA
CIEBasedABC DeviceCMYK DeviceGray DeviceRGB Indexed Pattern Separation CIEBasedDEF CIEBasedDEFG DeviceN
`;

export const SYSTEM_NAMES: readonly string[] = TABLE.trim().split(/\s+/).map((n) => (n === '.' ? '' : n));

/** A binary object sequence, read as part of a program: it runs at once, where a procedure in braces would wait. */
export class BinarySequence extends PsArray {}

const TYPE = { null: 0, integer: 1, real: 2, name: 3, boolean: 4, string: 5, immediate: 6, array: 9, mark: 10 } as const;

/**
 * Writes an object as a binary object sequence, as printobject and writeobject do: one object at the top, with the tag in it, the
 * contents of arrays after, a level at a time, and the text of strings and names at the end. Formats 1 and 3 put the high byte first,
 * and 2 and 4 the low byte. Reals are IEEE in each, which is what a machine's own form is now.
 */
export function writeSequence(obj: PsValue, tag: number, format: number): Uint8Array {
  if (format < 1 || format > 4) throw new PsError('undefined');
  if (!Number.isInteger(tag) || tag < 0 || tag > 255) throw new PsError('rangecheck');
  const little = format === 2 || format === 4;
  const slots: Array<{ type: number; tag: number; length: number; value: number; real?: number; text?: Uint8Array; items?: PsValue[] }> = [];
  const queue: Array<{ at: number; v: PsValue }> = [];
  const place = (items: PsValue[]): number => {
    const start = slots.length;
    for (const v of items) {
      queue.push({ at: slots.length, v });
      slots.push({ type: 0, tag: 0, length: 0, value: 0 });
    }
    return start;
  };
  place([obj]);
  const texts: Array<{ slot: number; bytes: Uint8Array }> = [];
  while (queue.length) {
    const { at, v } = queue.shift()!;
    const s = slots[at];
    if (v === null) s.type = TYPE.null;
    else if (v === MARK) s.type = TYPE.mark;
    else if (typeof v === 'number' && Number.isInteger(v)) {
      s.type = TYPE.integer;
      s.value = v;
    } else if (typeof v === 'number') {
      s.type = TYPE.real;
      s.real = v;
    } else if (v instanceof PsReal) {
      s.type = TYPE.real;
      s.real = v.value;
    } else if (typeof v === 'boolean') {
      s.type = TYPE.boolean;
      s.value = v ? 1 : 0;
    } else if (v instanceof PsName) {
      s.type = TYPE.name | (v.exec ? 128 : 0);
      const bytes = Uint8Array.from(v.name, (c) => c.charCodeAt(0) & 255);
      s.length = bytes.length;
      texts.push({ slot: at, bytes });
    } else if (v instanceof PsString) {
      s.type = TYPE.string | (v.exec ? 128 : 0);
      s.length = v.bytes.length;
      texts.push({ slot: at, bytes: v.bytes });
    } else if (v instanceof PsArray) {
      if (slots.length + v.length > 0xffff) throw new PsError('limitcheck');
      s.type = TYPE.array | (v.exec ? 128 : 0);
      s.length = v.length;
      s.value = v.length ? place(v.items()) * 8 : 0;
    } else throw new PsError('typecheck');
  }
  slots[0].tag = tag;
  let pos = slots.length * 8;
  for (const t of texts) {
    slots[t.slot].value = pos;
    pos += t.bytes.length;
  }
  const extended = pos + 4 > 0xffff;
  const head = extended ? 8 : 4;
  const out = new Uint8Array(head + pos);
  const view = new DataView(out.buffer);
  out[0] = 127 + format;
  if (extended) {
    view.setUint16(2, 1, little);
    view.setUint32(4, out.length, little);
  } else {
    out[1] = 1;
    view.setUint16(2, out.length, little);
  }
  slots.forEach((s, i) => {
    const at = head + i * 8;
    out[at] = s.type;
    out[at + 1] = s.tag;
    view.setUint16(at + 2, s.length, little);
    if (s.real !== undefined) view.setFloat32(at + 4, s.real, little);
    else view.setInt32(at + 4, s.value | 0, little);
  });
  for (const t of texts) out.set(t.bytes, head + slots[t.slot].value);
  return out;
}

/** The kind of object that a binary sequence's own number says, for what reads one. */
export const SEQUENCE_TYPE = TYPE;
