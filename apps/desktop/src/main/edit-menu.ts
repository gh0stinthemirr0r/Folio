// What a right click offers. Kept apart from Electron's menu itself, so that what goes in it can be checked.

export interface EditMenuInput {
  misspelledWord: string;
  dictionarySuggestions: string[];
  isEditable: boolean;
  selectionText: string;
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean };
}

export type EditMenuItem =
  | { label: string; word: string }
  | { label: string; addWord: string }
  | { label: string; disabled: true }
  | { role: 'cut' | 'copy' | 'paste' | 'selectAll'; enabled?: boolean }
  | { separator: true };

/** Corrections when the word is misspelled, then the usual edits for what can be typed in, or copying for what cannot. */
export function editMenuItems(p: EditMenuInput): EditMenuItem[] {
  const items: EditMenuItem[] = [];
  if (p.misspelledWord) {
    for (const word of p.dictionarySuggestions.slice(0, 6)) items.push({ label: word, word });
    if (!p.dictionarySuggestions.length) items.push({ label: 'No suggestions', disabled: true });
    items.push({ label: 'Add to dictionary', addWord: p.misspelledWord }, { separator: true });
  }
  if (p.isEditable) items.push({ role: 'cut', enabled: p.editFlags.canCut }, { role: 'copy', enabled: p.editFlags.canCopy }, { role: 'paste', enabled: p.editFlags.canPaste }, { separator: true }, { role: 'selectAll' });
  else if (p.selectionText) items.push({ role: 'copy' });
  return items;
}
