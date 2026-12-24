/** ARIA role names, used to tell `button:Publicar` from a label that contains a colon. */
const ARIA_ROLES = new Set(
  `alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox
  complementary contentinfo definition deletion dialog directory document emphasis feed figure form grid gridcell group
  heading img insertion link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox
  menuitemradio meter navigation note option paragraph progressbar radio radiogroup region row rowgroup rowheader
  scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist
  tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem`.split(/\s+/),
);

export function isAriaRole(value: string): boolean {
  return ARIA_ROLES.has(value);
}

/** Chrome's own names for a few roles. */
const CHROME_ROLES: Record<string, string> = {
  image: 'img',
  RootWebArea: 'document',
  MenuListPopup: 'listbox',
  ListBoxOption: 'option',
  Section: 'generic',
};

export function fromChrome(role: string): string {
  return CHROME_ROLES[role] ?? role;
}

export const EDITABLE = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
export const CHECKABLE = new Set(['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio']);
/** Controls that belong to a normal form and are prepared before anything is submitted. */
export const FORM_CONTROLS = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox', 'option', 'checkbox', 'switch', 'radio', 'slider']);
/** Roles that react to a click by themselves. */
export const ACTIONABLE = new Set([
  ...FORM_CONTROLS,
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'gridcell',
  'LabelText',
  'DisclosureTriangle',
  'ColorWell',
  'Date',
  'DateTime',
  'InputTime',
]);
/** Text and structure without a meaning of their own: a label alone never refers to them. */
export const TEXTUAL = new Set(['StaticText', 'InlineTextBox', 'LabelText', 'Legend', 'generic', 'none', 'paragraph', 'LineBreak', 'ListMarker', 'document']);
