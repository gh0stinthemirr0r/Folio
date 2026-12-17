import { describe, it, expect, beforeAll } from 'vitest';
import { PdfDocument, saveDocument, pagesOf, stampText, addField, getField, listFields, updateFieldProperties, setDocumentScript, readInfo, listAnnotations, setCalculationOrder } from '@folio/core';
import { openPdf, pageText, renderPage, imageDifference } from '@folio/render';
import { ScriptEngine } from '../src/index';

let engine: ScriptEngine;
beforeAll(async () => {
  engine = await ScriptEngine.create();
});

const rect = (y: number) => ({ x0: 72, y0: y, x1: 272, y1: y + 24 });

function form(): PdfDocument {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  addField(d, { name: 'price', type: 'text', pageIndex: 0, rect: rect(700), value: '10' });
  addField(d, { name: 'qty', type: 'text', pageIndex: 0, rect: rect(660), value: '3' });
  addField(d, { name: 'subtotal', type: 'text', pageIndex: 0, rect: rect(620) });
  addField(d, { name: 'tax', type: 'text', pageIndex: 0, rect: rect(580) });
  addField(d, { name: 'total', type: 'text', pageIndex: 0, rect: rect(540) });
  updateFieldProperties(d, 'subtotal', { calculate: 'event.value = this.getField("price").value * this.getField("qty").value;' });
  updateFieldProperties(d, 'tax', { calculate: 'event.value = getField("subtotal").value * 0.1;' });
  updateFieldProperties(d, 'total', { calculate: 'AFSimple_Calculate("SUM", ["subtotal", "tax"]);', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' });
  setCalculationOrder(d, ['subtotal', 'tax', 'total']);
  return d;
}

describe('sandboxed scripts', () => {
  it('reads and changes the document through the Acrobat object model', () => {
    const d = form();
    stampText(d, 0, { text: 'Hello brave new world', fontSize: 12 });
    const r = engine.run(d, `
      console.println('pages ' + this.numPages);
      this.title = 'Scripted';
      var f = this.getField('price');
      f.value = 42;
      console.println(f.type + ' ' + f.valueAsString + ' ' + (f.value + 1));
      this.addField('extra', 'text', 0, [72, 500, 272, 476]);
      this.addAnnot({ type: 'Text', page: 0, rect: [10, 10, 30, 30], contents: 'from script' });
      this.newPage();
      this.setPageRotations(1, 1, 90);
      var words = [];
      for (var i = 0; i < this.getPageNumWords(0); i++) words.push(this.getPageNthWord(0, i));
      words.join(' ');
    `);
    expect(r.ok, r.error).toBe(true);
    expect(r.value).toBe('Hello brave new world');
    expect(r.console).toEqual(['pages 1', 'text 42 43']);
    expect(r.modified).toBe(true);
    expect(readInfo(d).title).toBe('Scripted');
    expect(getField(d, 'price')!.value).toBe('42');
    expect(getField(d, 'extra')).toBeTruthy();
    expect(listAnnotations(d).find((a) => a.contents === 'from script')).toBeTruthy();
    expect(pagesOf(d).count).toBe(2);
    expect(pagesOf(d).rotation(pagesOf(d).page(1).dict)).toBe(90);
  });

  it('keeps scripts away from the machine', () => {
    const d = form();
    for (const code of ['require("fs")', 'process.exit(1)', 'fetch("http://example.com")', 'new XMLHttpRequest()', 'import("fs")']) {
      const r = engine.run(d, code);
      expect(r.ok, code).toBe(false);
    }
    for (const code of ['this.saveAs("/tmp/x.pdf")', 'app.launchURL("http://example.com")', 'app.openDoc("x.pdf")', 'this.submitForm("http://example.com")', 'this.mailDoc()', 'this.print()']) {
      const r = engine.run(d, code);
      expect(r.ok, code).toBe(false);
      expect(r.error).toMatch(/may not/);
    }
    expect(engine.run(d, 'typeof globalThis.std + typeof globalThis.os + typeof globalThis.Buffer').value).toBe('undefinedundefinedundefined');
  });

  it('stops runaway and greedy scripts', () => {
    const d = form();
    const started = Date.now();
    const spin = engine.run(d, 'while (true) {}', { timeoutMs: 200 });
    expect(spin.ok).toBe(false);
    expect(spin.error).toMatch(/too long/);
    expect(Date.now() - started).toBeLessThan(5000);
    const greedy = engine.run(d, 'var a = []; while (true) a.push(new Array(1000).join("x") + a.length);', { memoryLimit: 8 * 1024 * 1024, timeoutMs: 5000 });
    expect(greedy.ok).toBe(false);
    expect(engine.run(d, '1 + 1').value).toBe(2);
  });

  it('honours read-only mode', () => {
    const d = form();
    const r = engine.run(d, 'this.getField("price").value = 1;', { readOnly: true });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/read-only/);
    expect(getField(d, 'price')!.value).toBe('10');
    expect(engine.run(d, 'this.getField("price").value', { readOnly: true }).value).toBe(10);
  });

  it('captures alerts and supports util formatting', () => {
    const d = form();
    const r = engine.run(d, `
      app.alert('careful');
      var out = [];
      var when = new Date(2024, 0, 5, 14, 7, 9);
      out.push(util.printd('yyyy-mm-dd HH:MM:ss', when));
      out.push(util.printd('mmmm d, yyyy h:MM tt', when));
      out.push(util.printf('%,0.2f|%05d|%s|%x|%,2.1f', 1234.5, 42, 'ok', 255, 9876.5));
      out.push(util.printx('(999) 999-9999', '4155551212'));
      out.push(util.printx('>AAA', 'abc1'));
      var parsed = util.scand('mm/dd/yyyy', '03/15/2023');
      out.push(parsed.getFullYear() + '-' + (parsed.getMonth() + 1) + '-' + parsed.getDate());
      out.push(String(util.scand('mm/dd/yyyy', '13/45/2023')));
      out.join(';');
    `);
    expect(r.ok, r.error).toBe(true);
    expect(r.alerts).toEqual(['careful']);
    expect(String(r.value).split(';')).toEqual(['2024-01-05 14:07:09', 'January 5, 2024 2:07 pm', '1,234.50|00042|ok|FF|9.876,5', '(415) 555-1212', 'ABC', '2023-3-15', 'null']);
  });
});

describe('form scripts', () => {
  it('recalculates in order and shows formatted values', async () => {
    const d = form();
    const r = engine.recalculate(d);
    expect(r.ok, r.error).toBe(true);
    expect(r.changed).toEqual(['subtotal', 'tax', 'total']);
    expect(getField(d, 'subtotal')!.value).toBe('30');
    expect(getField(d, 'tax')!.value).toBe('3');
    expect(getField(d, 'total')!.value).toBe('33');
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    expect(getField(re, 'total')!.value).toBe('33');
    const o = await openPdf(b);
    const page = await o.doc.getPage(1);
    const list = await page.getOperatorList();
    expect(list.fnArray.length).toBeGreaterThan(5);
    const glyphs: string[] = [];
    (list.argsArray as unknown[][]).forEach((a) => {
      if (Array.isArray(a?.[0])) for (const g of a[0] as Array<{ unicode?: string }>) if (g?.unicode) glyphs.push(g.unicode);
    });
    expect(glyphs.join('')).toContain('$33.00');
    await o.close();
    expect(typeof pageText).toBe('function');
    expect(typeof renderPage).toBe('function');
    expect(typeof imageDifference).toBe('function');
  });

  it('fills like a person: validates, formats, recalculates', () => {
    const d = form();
    updateFieldProperties(d, 'qty', { validate: 'AFRange_Validate(true, 1, true, 100);', keystroke: 'AFNumber_Keystroke(0, 0);' });
    updateFieldProperties(d, 'price', { format: 'AFNumber_Format(2, 0, 0, 0, "", false);' });
    const ok = engine.fill(d, { price: '12.5', qty: '4' });
    expect(ok.rejected).toEqual([]);
    expect(ok.accepted).toEqual(['price', 'qty']);
    expect(getField(d, 'total')!.value).toBe('55');
    const bad = engine.fill(d, { qty: '500', price: 'free', nosuch: 'x' });
    expect(bad.ok).toBe(false);
    expect(bad.rejected.map((x) => x.name).sort()).toEqual(['nosuch', 'qty']);
    expect(bad.rejected.find((x) => x.name === 'qty')!.reason).toMatch(/less than or equal to 100/);
    expect(getField(d, 'qty')!.value).toBe('4');
  });

  it('implements the standard AF helpers', () => {
    const d = form();
    const fmt = (setup: string, value: string): unknown => engine.run(d, `event.value = ${JSON.stringify(value)}; event.target = this.getField('price'); ${setup}; event.value;`).value;
    expect(fmt('AFNumber_Format(2, 0, 0, 0, "$", true)', '1234.5')).toBe('$1,234.50');
    expect(fmt('AFNumber_Format(2, 2, 0, 0, " EUR", false)', '1234.5')).toBe('1.234,50 EUR');
    expect(fmt('AFNumber_Format(0, 1, 2, 0, "", true)', '-99.5')).toBe('(100)');
    expect(fmt('AFNumber_Format(1, 0, 0, 0, "", true)', '-5')).toBe('-5.0');
    expect(fmt('AFNumber_Format(2, 0, 0, 0, "$", true)', '')).toBe('');
    expect(fmt('AFPercent_Format(1, 0)', '0.256')).toBe('25.6%');
    expect(fmt('AFSpecial_Format(0)', '941051234')).toBe('94105');
    expect(fmt('AFSpecial_Format(1)', '941051234')).toBe('94105-1234');
    expect(fmt('AFSpecial_Format(2)', '4155551212')).toBe('(415) 555-1212');
    expect(fmt('AFSpecial_Format(3)', '123456789')).toBe('123-45-6789');
    expect(fmt('AFDate_FormatEx("yyyy-mm-dd")', '3/15/2023')).toBe('2023-03-15');
    expect(fmt('AFDate_Format(10)', 'Mar 15, 2023')).toBe('Mar 15, 2023');
    expect(fmt('AFTime_Format(1)', '2:07 pm')).toBe('2:07 pm');
    const calc = (fn: string): unknown => engine.run(d, `event.target = null; AFSimple_Calculate('${fn}', 'price, qty'); event.value;`).value;
    expect(calc('SUM')).toBe(13);
    expect(calc('AVG')).toBe(6.5);
    expect(calc('PRD')).toBe(30);
    expect(calc('MIN')).toBe(3);
    expect(calc('MAX')).toBe(10);
    expect(engine.run(d, 'AFMakeNumber("$1,234.50")').value).toBe(1234.5);
    expect(engine.run(d, 'AFMakeNumber("(12)")').value).toBe(-12);
    expect(engine.run(d, 'AFMakeNumber("abc")').value).toBeNull();
  });

  it('runs document scripts first, so calculations can call them', () => {
    const d = form();
    setDocumentScript(d, 'lib', 'function doubled(v) { return v * 2; }');
    updateFieldProperties(d, 'tax', { calculate: 'event.value = doubled(this.getField("qty").value);' });
    const r = engine.recalculate(d);
    expect(r.ok, r.error).toBe(true);
    expect(getField(d, 'tax')!.value).toBe('6');
    expect(listFields(d).length).toBe(5);
  });
});
