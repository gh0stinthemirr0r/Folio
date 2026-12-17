// Dynamic XFA forms: their data binding, calculations, validations and events, in FormCalc and JavaScript.
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDict, PdfDocument, Str, escapeXml, newStream, pagesOf, readXfaFields, readXfaPacket, runXfaForm, saveDocument } from '@folio/core';
import { HostCapabilities, getCommand } from '../src/index';
import { createNodeHost } from '../../cli/src/host';

let host: HostCapabilities;
beforeAll(async () => {
  host = await createNodeHost();
});

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

function form(template: string, data = '<data><form1/></data>'): PdfDocument {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  const templateXml = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.0/">${template}</template>`;
  const datasets = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">${data.replace(/^<data>/, '<xfa:data>').replace(/<\/data>$/, '</xfa:data>')}</xfa:datasets>`;
  const xfa = [Str('template'), d.alloc(newStream(encode(templateXml))), Str('datasets'), d.alloc(newStream(encode(datasets)))];
  d.catalog.set('AcroForm', new PdfDict({ Fields: [], XFA: xfa }));
  return d;
}

const field = (name: string, inner = '', type = 'text', value = ''): string => `<field name="${name}"><ui><textEdit/></ui><value><${type}>${value}</${type}></value>${inner}</field>`;
const calc = (code: string, language = 'application/x-formcalc'): string => `<calculate><script contentType="${language}">${escapeXml(code)}</script></calculate>`;
const event = (activity: string, code: string, language = 'application/x-javascript'): string => `<event activity="${activity}"><script contentType="${language}">${escapeXml(code)}</script></event>`;
const js = (d: PdfDocument, options: Record<string, unknown> = {}): ReturnType<typeof runXfaForm> => host.script!.xfa!(d, options) as ReturnType<typeof runXfaForm>;

describe('binding data to a design', () => {
  it('finds values by name, down through subforms', () => {
    const d = form(`<subform name="form1"><subform name="person">${field('first')}${field('last', '', 'text', 'Default')}</subform>${field('age', '', 'integer')}</subform>`, '<data><form1><person><first>Ann</first></person><age>41</age></form1></data>');
    expect(readXfaFields(d)).toEqual({ 'form1.person.first': 'Ann', 'form1.person.last': 'Default', 'form1.age': 41 });
  });

  it('repeats a subform for each record, and a field by its reference', () => {
    const d = form(`<subform name="form1"><subform name="row"><occur min="0" max="-1"/>${field('amount', '', 'decimal')}</subform>${field('other', '<bind match="dataRef" ref="$.elsewhere.deep"/>')}${field('nothing', '<bind match="none"/>', 'text', 'Own')}</subform>`, '<data><form1><row><amount>1</amount></row><row><amount>2.5</amount></row><row><amount>4</amount></row><elsewhere><deep>Found</deep></elsewhere></form1></data>');
    const f = readXfaFields(d);
    expect(f['form1.row.amount']).toBe(1);
    expect(f['form1.row[1].amount']).toBe(2.5);
    expect(f['form1.row[2].amount']).toBe(4);
    expect(f['form1.other']).toBe('Found');
    expect(f['form1.nothing']).toBe('Own');
  });

  it('reads the button that is on from a group', () => {
    const button = (name: string, on: string): string => `<field name="${name}"><ui><checkButton/></ui><items><text>${on}</text></items></field>`;
    const d = form(`<subform name="form1"><exclGroup name="choice">${button('a', 'one')}${button('b', 'two')}</exclGroup>${field('out', calc('choice'))}</subform>`, '<data><form1><choice>two</choice></form1></data>');
    const r = runXfaForm(d);
    expect(r.changed['form1.out']).toBe('two');
    expect(readXfaFields(d)['form1.choice']).toBe('two');
  });
});

describe('FormCalc', () => {
  const value = (code: string, more = ''): unknown => {
    const d = form(`<subform name="form1">${more}${field('out', calc(code))}</subform>`);
    runXfaForm(d);
    return readXfaFields(d)['form1.out'];
  };

  it('does arithmetic, and leaves nothing as nothing', () => {
    expect(value('2 + 3 * 4')).toBe('14');
    expect(value('(2 + 3) * 4 / 5')).toBe('4');
    expect(value('-3 + 1')).toBe('-2');
    expect(value('null + null')).toBe(null);
    expect(value('null + 2')).toBe('2');
    expect(value('10 > 3 and 2 == 2')).toBe('1');
    expect(value('not (1 eq 1)')).toBe('0');
    expect(value('"abc" == "abc"')).toBe('1');
    expect(value('"b" > "a"')).toBe('1');
  });

  it('has its functions, in any case', () => {
    expect(value('Sum(1, 2, 3)')).toBe('6');
    expect(value('AVG(2, 4)')).toBe('3');
    expect(value('count(1, null, 3)')).toBe('2');
    expect(value('Max(1, 9, 3) + Min(4, 2)')).toBe('11');
    expect(value('Round(3.14159, 2)')).toBe('3.14');
    expect(value('Floor(2.9) + Ceil(2.1) + Abs(-1)')).toBe('6');
    expect(value('Mod(7, 3)')).toBe('1');
    expect(value('Concat("a", 1, "b")')).toBe('a1b');
    expect(value('Left("hello", 2)')).toBe('he');
    expect(value('Right("hello", 2)')).toBe('lo');
    expect(value('Substr("hello", 2, 3)')).toBe('ell');
    expect(value('Upper("a") + 0')).toBe('0');
    expect(value('Lower("AB")')).toBe('ab');
    expect(value('Len("four")')).toBe('4');
    expect(value('At("hello", "l")')).toBe('3');
    expect(value('Replace("a-b-c", "-", "+")')).toBe('a+b+c');
    expect(value('HasValue(" ")')).toBe('0');
    expect(value('Oneof(2, 1, 2, 3)')).toBe('1');
    expect(value('Within(5, 1, 10)')).toBe('1');
    expect(value('Choose(2, "a", "b")')).toBe('b');
    expect(value('Date2Num("2024-03-01", "YYYY-MM-DD") - Date2Num("2024-02-01", "YYYY-MM-DD")')).toBe('29');
    expect(value('Num2Date(Date2Num("2024-03-01", "YYYY-MM-DD"), "DD/MM/YYYY")')).toBe('01/03/2024');
    expect(Number(value('Pmt(1000, 0.01, 12)'))).toBeCloseTo(88.85, 2);
  });

  it('has statements and variables of its own', () => {
    expect(value('var total = 0\nfor i = 1 upto 4 do\n  total = total + i\nendfor\ntotal')).toBe('10');
    expect(value('var x = 5\nif (x > 3) then\n  "big"\nelseif (x > 1) then\n  "mid"\nelse\n  "small"\nendif')).toBe('big');
    expect(value('var n = 0\nwhile (n < 3) do\n  n = n + 1\nendwhile\nn')).toBe('3');
    expect(value('var s = ""\nforeach v in (1, 2, 3) do\n  s = Concat(s, v)\nendfor\ns')).toBe('123');
    expect(value('func twice(a) do\n  a * 2\nendfunc\ntwice(21)')).toBe('42');
    expect(value('var n = 0\nfor i = 1 upto 9 do\n if (i == 4) then\n break\n endif\n n = i\nendfor\nn')).toBe('3');
    expect(value('; a comment\n// and another\n1 + 1')).toBe('2');
  });

  it('reaches other fields, relative and absolute, and all the repeats of one', () => {
    const rows = '<subform name="row"><occur min="0" max="-1"/><field name="amount"><value><decimal/></value></field></subform>';
    const d = form(`<subform name="form1">${rows}${field('total', calc('Sum(row[*].amount)'), 'decimal')}${field('second', calc('row[1].amount'), 'decimal')}${field('half', calc('$.parent.total / 2'), 'decimal')}${field('self', calc('$form.form1.total + 1'), 'decimal')}</subform>`, '<data><form1><row><amount>10</amount></row><row><amount>20</amount></row><row><amount>30</amount></row></form1></data>');
    runXfaForm(d);
    const f = readXfaFields(d);
    expect(f['form1.total']).toBe(60);
    expect(f['form1.second']).toBe(20);
    expect(f['form1.half']).toBe(30);
    expect(f['form1.self']).toBe(61);
  });

  it('works calculations out in whatever order they depend on each other', () => {
    const d = form(`<subform name="form1">${field('c', calc('b * 2'), 'decimal')}${field('b', calc('a + 1'), 'decimal')}${field('a', '', 'decimal', '1')}</subform>`);
    runXfaForm(d);
    expect(readXfaFields(d)['form1.c']).toBe(4);
  });

  it('stops a script that would run forever, and goes on with the rest', () => {
    const d = form(`<subform name="form1">${field('bad', calc('while (1) do\n1\nendwhile'))}${field('good', calc('1 + 1'))}</subform>`);
    const r = runXfaForm(d);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].field).toBe('form1.bad');
    expect(readXfaFields(d)['form1.good']).toBe('2');
  });
});

describe('JavaScript in forms', () => {
  it('sets values through the object model', () => {
    const d = form(`<subform name="form1">${field('a', '', 'decimal', '6')}${field('b', '', 'decimal', '7')}${field('sum', event('calculate', 'this.rawValue = a.rawValue * b.rawValue;'), 'decimal')}${field('val', calc('a.rawValue + 1;', 'application/x-javascript'), 'decimal')}</subform>`);
    const r = js(d);
    expect(r.errors).toEqual([]);
    expect(r.ran.javascript).toBeGreaterThan(0);
    const f = readXfaFields(d);
    expect(f['form1.val']).toBe(7);
  });

  it('finds things by reference, works with repeats, and talks to the host', () => {
    const rows = '<subform name="row"><occur min="1" max="5"/><field name="amount"><value><decimal/></value></field></subform>';
    const d = form(`<subform name="form1">${rows}${field('n', event('initialize', `
      var list = xfa.resolveNodes("row[*]");
      this.rawValue = list.length;
      row.instanceManager.addInstance(true);
      xfa.resolveNode("form1.other").rawValue = xfa.host.numPages;
      xfa.host.messageBox("Hello");
    `))}${field('other')}${field('count', event('docReady', 'this.rawValue = row.instanceManager.count;'))}</subform>`, '<data><form1><row><amount>1</amount></row><row><amount>2</amount></row></form1></data>');
    const r = js(d, { opening: true });
    expect(r.errors).toEqual([]);
    expect(r.alerts).toEqual(['Hello']);
    const f = readXfaFields(d);
    expect(f['form1.n']).toBe('2');
    expect(f['form1.other']).toBe('1');
    expect(f['form1.count']).toBe('3');
  });

  it('reaches into the data and the design', () => {
    const d = form(`<subform name="form1">${field('a', `<caption><value><text>Label</text></value></caption>${event('initialize', 'this.rawValue = xfa.datasets.data.form1.extra.value + "/" + this.caption.value.text.value;')}`)}</subform>`, '<data><form1><extra>From data</extra></form1></data>');
    const r = js(d, { opening: true });
    expect(r.errors).toEqual([]);
    expect(readXfaFields(d)['form1.a']).toBe('From data/Label');
  });

  it('hides things, and the design remembers', () => {
    const d = form(`<subform name="form1"><subform name="part">${field('x')}</subform>${field('a', event('initialize', 'part.presence = "hidden";'))}</subform>`);
    js(d, { opening: true });
    expect(readXfaPacket(d, 'template')).toMatch(/<subform name="part"[^>]*presence="hidden"/);
  });

  it('keeps one script from holding up the rest, and shows no more than the form', () => {
    const d = form(`<subform name="form1">${field('stuck', event('initialize', 'while (true) {}'))}${field('throws', event('initialize', 'nothingHere.rawValue;'))}${field('fine', event('initialize', 'this.rawValue = typeof process + "/" + typeof require + "/" + typeof fetch;'))}</subform>`);
    const r = js(d, { opening: true });
    expect(r.errors.map((e) => e.field).sort()).toEqual(['form1.stuck', 'form1.throws']);
    expect(readXfaFields(d)['form1.fine']).toBe('undefined/undefined/undefined');
  });
});

describe('validating and saving', () => {
  it('reports what fails, with the form\'s own message', () => {
    const d = form(`<subform name="form1">${field('age', '<validate><script contentType="application/x-formcalc">$ ge 18</script><message><text>You must be an adult</text></message></validate>', 'integer', '12')}${field('must', '<validate nullTest="error"><message><text>Fill this in</text></message></validate>')}${field('fine', '<validate nullTest="error"/>', 'text', 'x')}</subform>`);
    const r = runXfaForm(d);
    expect(r.invalid).toEqual([{ field: 'form1.age', message: 'You must be an adult' }, { field: 'form1.must', message: 'Fill this in' }]);
  });

  it('enters values, runs what follows from them, and keeps it all in the data', async () => {
    const d = form(`<subform name="form1">${field('q', '', 'integer')}${field('p', '', 'decimal', '2.5')}${field('total', calc('q * p'), 'decimal')}</subform>`);
    const r = runXfaForm(d, { values: { q: 4 } });
    expect(r.changed['form1.q']).toBe(4);
    expect(r.changed['form1.total']).toBe(10);
    const again = PdfDocument.load(saveDocument(d));
    expect(readXfaPacket(again, 'datasets')).toMatch(/<total>10<\/total>/);
    expect(readXfaFields(again)['form1.total']).toBe(10);
    const made = await getCommand('forms.xfaRun')!.run({ bytes: saveDocument(d), params: { values: { q: 2 } }, ctx: { fileName: 'a.pdf', host } as never });
    expect(readXfaFields(PdfDocument.load(made.bytes!))['form1.total']).toBe(5);
  });
});

describe('a real form', () => {
  const file = process.env.FOLIO_XFA_SAMPLE ?? join(process.env.FOLIO_PDF_CORPUS ?? '', 'xfa_filled_imm1344e.pdf');

  it.skipIf(!existsSync(file))('runs thousands of scripts without bringing anything down, and keeps what was filled in', () => {
    const d = PdfDocument.load(new Uint8Array(readFileSync(file)));
    const before = readXfaFields(d);
    const r = js(d, { opening: true });
    console.log(`Form scripts: ${JSON.stringify(r.ran)}, ${r.fields} fields, ${Object.keys(r.changed).length} changed, ${r.errors.length} errors, first ${r.errors[0]?.error}`);
    expect(r.fields).toBeGreaterThan(100);
    expect(r.ran.javascript).toBeGreaterThan(100);
    const after = readXfaFields(d);
    const named = Object.keys(before).filter((k) => before[k] !== null && after[k] === before[k]);
    expect(named.length).toBeGreaterThan(10);
  }, 300000);
});
