// Documents to start from, written for Folio. Each is Markdown with blanks, which become form fields, and places to sign,
// which become either blanks or e-sign tags.

export interface DocumentTemplate {
  id: string;
  label: string;
  kind: 'General' | 'Business';
  body: (title: string) => string;
}

const BLANK = '______________________';
const LONG = '____________________________________________';

export const DOCUMENT_TEMPLATES: DocumentTemplate[] = [
  // ---------------------------------------------------------------- everyday
  { id: 'letter', label: 'Letter', kind: 'General', body: (t) => `# ${t}\n\nDate: ${BLANK}\n\nTo: ${BLANK}\n\nFrom: ${BLANK}\n\nDear ${BLANK},\n\nWrite your letter here.\n\nYours sincerely,\n\nName: ${BLANK}\n` },
  { id: 'form', label: 'Contact form', kind: 'General', body: (t) => `# ${t}\n\nName: ${BLANK}\n\nEmail: ${BLANK}\n\nPhone: ${BLANK}\n\nAddress: ${BLANK}\n\nSignature: ${BLANK}\n` },
  { id: 'meeting-notes', label: 'Meeting notes', kind: 'General', body: (t) => `# ${t}\n\nDate: ${BLANK}\n\nAttendees: ${BLANK}\n\n## Agenda\n\n- \n- \n\n## Decisions\n\n- \n\n## Actions\n\n| Who | What | By when |\n|---|---|---|\n|  |  |  |\n|  |  |  |\n` },
  { id: 'memo', label: 'Memo', kind: 'General', body: (t) => `# ${t}\n\nTo: ${BLANK}\n\nFrom: ${BLANK}\n\nDate: ${BLANK}\n\nSubject: ${LONG}\n\n## Summary\n\nSay what this is about and what you need, in a sentence or two.\n\n## Details\n\nGive the background.\n\n## Next steps\n\n- \n- \n` },
  { id: 'fax-cover', label: 'Fax cover sheet', kind: 'General', body: (t) => `# ${t}\n\nTo: ${BLANK}\n\nFax: ${BLANK}\n\nFrom: ${BLANK}\n\nPhone: ${BLANK}\n\nDate: ${BLANK}\n\nPages, including this one: ${BLANK}\n\nSubject: ${LONG}\n\n## Message\n\nWrite your message here.\n\n*This fax may hold confidential information meant only for the person named above. If it reached you by mistake, please call the sender and destroy it.*\n` },
  { id: 'resume', label: 'Resume', kind: 'General', body: (t) => `# ${t}\n\nEmail: ${BLANK}\n\nPhone: ${BLANK}\n\nLocation: ${BLANK}\n\n## Summary\n\nTwo or three lines on what you do and what you are looking for.\n\n## Experience\n\n### Job title, employer, dates\n\n- What you did, and what came of it\n- \n\n### Job title, employer, dates\n\n- \n- \n\n## Education\n\n- Qualification, school, year\n\n## Skills\n\n- \n` },
  { id: 'sign-in-sheet', label: 'Sign-in sheet', kind: 'General', body: (t) => `# ${t}\n\nEvent: ${BLANK}\n\nDate: ${BLANK}\n\n| Name | Organization | Email | Time in |\n|---|---|---|---|\n${'|  |  |  |  |\n'.repeat(14)}` },
  { id: 'press-release', label: 'Press release', kind: 'General', body: (t) => `# ${t}\n\n**For immediate release**\n\nDate: ${BLANK}\n\nContact: ${BLANK}\n\n**City, date.** Open with the news in one sentence: who did what, and why it matters.\n\nGive the details in the next paragraph.\n\n"Add a quote from someone who can speak for it," said Name, Title.\n\n## About the organization\n\nA few lines on who you are.\n` },
  // ---------------------------------------------------------------- business
  { id: 'invoice', label: 'Invoice', kind: 'Business', body: (t) => `# ${t}\n\nInvoice number: ${BLANK}\n\nDate: ${BLANK}\n\nBill to: ${BLANK}\n\n| Item | Quantity | Price | Total |\n|---|---|---|---|\n|  |  |  |  |\n|  |  |  |  |\n|  |  |  |  |\n\nAmount due: ${BLANK}\n\nPayment terms: ${BLANK}\n` },
  { id: 'quote', label: 'Quotation', kind: 'Business', body: (t) => `# ${t}\n\nQuote number: ${BLANK}\n\nDate: ${BLANK}\n\nGood until: ${BLANK}\n\nFor: ${BLANK}\n\n| Item | Quantity | Price | Total |\n|---|---|---|---|\n|  |  |  |  |\n|  |  |  |  |\n|  |  |  |  |\n\nTotal: ${BLANK}\n\nTerms: ${LONG}\n\nAccepted by: <<sign:1>>\n\nDate: <<date:1>>\n` },
  { id: 'purchase-order', label: 'Purchase order', kind: 'Business', body: (t) => `# ${t}\n\nOrder number: ${BLANK}\n\nDate: ${BLANK}\n\nSupplier: ${BLANK}\n\nShip to: ${BLANK}\n\nDeliver by: ${BLANK}\n\n| Item | Quantity | Unit price | Total |\n|---|---|---|---|\n|  |  |  |  |\n|  |  |  |  |\n|  |  |  |  |\n\nOrder total: ${BLANK}\n\nAuthorized by: <<sign:1>>\n` },
  { id: 'receipt', label: 'Receipt', kind: 'Business', body: (t) => `# ${t}\n\nReceipt number: ${BLANK}\n\nDate: ${BLANK}\n\nReceived from: ${BLANK}\n\nAmount: ${BLANK}\n\nFor: ${LONG}\n\nPaid by: ${BLANK}\n\nReceived by: <<sign:1>>\n` },
  { id: 'expense-report', label: 'Expense report', kind: 'Business', body: (t) => `# ${t}\n\nName: ${BLANK}\n\nDepartment: ${BLANK}\n\nPeriod: ${BLANK}\n\n| Date | What for | Category | Amount |\n|---|---|---|---|\n${'|  |  |  |  |\n'.repeat(8)}\nTotal: ${BLANK}\n\nSubmitted by: <<sign:1>>\n\nDate: <<date:1>>\n\nApproved by: <<sign:2>>\n\nDate: <<date:2>>\n` },
  { id: 'timesheet', label: 'Timesheet', kind: 'Business', body: (t) => `# ${t}\n\nName: ${BLANK}\n\nWeek starting: ${BLANK}\n\n| Day | Start | End | Break | Hours |\n|---|---|---|---|---|\n| Monday |  |  |  |  |\n| Tuesday |  |  |  |  |\n| Wednesday |  |  |  |  |\n| Thursday |  |  |  |  |\n| Friday |  |  |  |  |\n| Saturday |  |  |  |  |\n| Sunday |  |  |  |  |\n\nTotal hours: ${BLANK}\n\nEmployee: <<sign:1>>\n\nSupervisor: <<sign:2>>\n` },
  { id: 'project-brief', label: 'Project brief', kind: 'Business', body: (t) => `# ${t}\n\nOwner: ${BLANK}\n\nDate: ${BLANK}\n\n## The problem\n\nWhat needs solving, and for whom.\n\n## Goals\n\n- \n- \n\n## Out of scope\n\n- \n\n## Milestones\n\n| What | Who | When |\n|---|---|---|\n|  |  |  |\n|  |  |  |\n\n## Risks\n\n- \n` },
];

/** Writes out a template, with its places to sign as blanks, or as tags for sending it out to sign. */
export function templateMarkdown(id: string, title: string, forSigning: boolean): string | null {
  const template = DOCUMENT_TEMPLATES.find((t) => t.id === id);
  if (!template) return null;
  return template
    .body(title)
    .replace(/<<sign:(\d+)>>/g, (_m, n: string) => (forSigning ? `{{Sig_es_:signer${n}:signature}}` : BLANK))
    .replace(/<<date:(\d+)>>/g, (_m, n: string) => (forSigning ? `{{Dte_es_:signer${n}:date}}` : BLANK));
}
