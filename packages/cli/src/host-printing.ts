// The printing a host offers commands, for the command line and the desktop app's main process alike.
import type { HostCapabilities } from '@folio/commands';
import { listPrinters, openPrinterPreferences, printerCapabilities, printPdfCups, printXps, type PrintJobOptions } from './printing';

/** Printing straight to drivers: XPS with a print ticket on Windows, the PDF itself through CUPS elsewhere. */
export function printingHost(): NonNullable<HostCapabilities['printing']> {
  const windows = process.platform === 'win32';
  return {
    format: windows ? 'xps' : 'pdf',
    printers: () => listPrinters(),
    capabilities: async (printer) => {
      // The whole capabilities document is for the job itself; what a person chooses from is drawn out of it.
      const { xml: _xml, ...caps } = await printerCapabilities(printer);
      void _xml;
      return caps;
    },
    print: async (data, job) => {
      const o = job as unknown as PrintJobOptions;
      if (windows) return printXps(data, o, await printerCapabilities(o.printer));
      return printPdfCups(data, o);
    },
    preferences: (printer) => openPrinterPreferences(printer),
  };
}
