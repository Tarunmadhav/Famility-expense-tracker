// One consistent icon set, drawn inline so it inherits the current text colour
// and needs no font, sprite request or icon library. Every icon is a 24×24
// stroke path; style.css sizes and strokes it through the `.i` class.

const ICONS = {
  home: '<path d="M3.5 10.4 12 3.6l8.5 6.8"/><path d="M5.8 9.4V20a.9.9 0 0 0 .9.9h10.6a.9.9 0 0 0 .9-.9V9.4"/><path d="M9.7 20.9v-6.1h4.6v6.1"/>',
  chart: '<path d="M4 20V13"/><path d="M10 20V6"/><path d="M16 20v-4.6"/><path d="M21 20H3"/>',
  users:
    '<circle cx="9.4" cy="8.8" r="3.2"/><path d="M3.6 20c0-3.2 2.6-5.2 5.8-5.2s5.8 2 5.8 5.2"/><path d="M16.2 6.2a3 3 0 0 1 0 5.6"/><path d="M17.4 14.4c2.4.4 4 2.2 4 5"/>',
  phone:
    '<path d="M7.2 3.9h-2A1.9 1.9 0 0 0 3.3 6c.3 7.7 6 13.4 13.7 13.7a1.9 1.9 0 0 0 2.1-1.9v-2a1.4 1.4 0 0 0-1.1-1.4l-2.5-.5a1.4 1.4 0 0 0-1.4.5l-.8 1a13.6 13.6 0 0 1-4.7-4.7l1-.8a1.4 1.4 0 0 0 .5-1.4L9.6 5a1.4 1.4 0 0 0-1.4-1.1Z"/>',
  task: '<path d="M4.5 5.5h9"/><path d="M4.5 12h6"/><path d="M4.5 18.5h5"/><path d="m14.5 15.4 2.3 2.3 4-4.6"/>',
  wallet:
    '<path d="M20.4 8.4V6.9A1.9 1.9 0 0 0 18.5 5H5.4A1.9 1.9 0 0 0 3.5 6.9v10.2A1.9 1.9 0 0 0 5.4 19h13.1a1.9 1.9 0 0 0 1.9-1.9v-1.5"/><path d="M21 8.4h-4.6a3 3 0 0 0 0 6H21Z"/>',
  target: '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="4.4"/><circle cx="12" cy="12" r=".9" fill="currentColor" stroke="none"/>',
  receipt:
    '<path d="M5.6 3.6h12.8v16.8l-2.6-1.6-2.6 1.6-2.6-1.6-2.4 1.6z"/><path d="M9 8.4h6"/><path d="M9 12.4h6"/>',
  repeat: '<path d="M4.5 9.4a5.4 5.4 0 0 1 5.4-4.9h6.3"/><path d="m13.9 1.9 2.6 2.6-2.6 2.6"/><path d="M19.5 14.6a5.4 5.4 0 0 1-5.4 4.9H7.8"/><path d="m10.1 22.1-2.6-2.6 2.6-2.6"/>',
  bank: '<path d="M3.6 9.4 12 4l8.4 5.4"/><path d="M5.6 9.9v7.4"/><path d="M10 9.9v7.4"/><path d="M14 9.9v7.4"/><path d="M18.4 9.9v7.4"/><path d="M3.4 20.2h17.2"/>',
  shield: '<path d="M12 3.3 19.2 6v6c0 4-3 7.2-7.2 8.7C7.8 19.2 4.8 16 4.8 12V6Z"/><path d="m9.2 12 2 2 3.6-3.8"/>',
  bell: '<path d="M18 9.3a6 6 0 1 0-12 0c0 5-2 6.3-2 6.3h16s-2-1.3-2-6.3Z"/><path d="M13.8 19.4a2 2 0 0 1-3.6 0"/>',
  settings: '<path d="M4 7.2h9"/><path d="M17.6 7.2H20"/><circle cx="15.4" cy="7.2" r="2.1"/><path d="M4 16.8h3.4"/><path d="M11.6 16.8H20"/><circle cx="9.4" cy="16.8" r="2.1"/>',
  moon: '<path d="M20.2 14.6A8.6 8.6 0 0 1 9.4 3.8a8.6 8.6 0 1 0 10.8 10.8Z"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.4v2.2"/><path d="M12 19.4v2.2"/><path d="M4.4 4.4 6 6"/><path d="M18 18l1.6 1.6"/><path d="M2.4 12h2.2"/><path d="M19.4 12h2.2"/><path d="M4.4 19.6 6 18"/><path d="M18 6l1.6-1.6"/>',
  lock: '<rect x="4.6" y="10.4" width="14.8" height="10.2" rx="2.4"/><path d="M8.4 10.4V7.8a3.6 3.6 0 0 1 7.2 0v2.6"/>',
  logout: '<path d="M14.6 20.4H6.4a1.9 1.9 0 0 1-1.9-1.9V5.5a1.9 1.9 0 0 1 1.9-1.9h8.2"/><path d="M17.4 8.4 21 12l-3.6 3.6"/><path d="M21 12H10.4"/>',
  menu: '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/>',
  search: '<circle cx="10.8" cy="10.8" r="6.4"/><path d="m15.6 15.6 4.4 4.4"/>',
  plus: '<path d="M12 5.4v13.2"/><path d="M5.4 12h13.2"/>',
  more: '<circle cx="5.6" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18.4" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  calendar: '<rect x="3.9" y="5.4" width="16.2" height="15" rx="2.4"/><path d="M3.9 10.2h16.2"/><path d="M8.4 3.4v3.6"/><path d="M15.6 3.4v3.6"/>',
  clip: '<path d="M20 11.4 12.3 19a4.4 4.4 0 0 1-6.2-6.2l7.6-7.6a2.9 2.9 0 0 1 4.2 4.2l-7.6 7.6a1.5 1.5 0 0 1-2.1-2.1l6.9-6.9"/>',
  download: '<path d="M12 3.8v11"/><path d="m7.6 10.6 4.4 4.4 4.4-4.4"/><path d="M4.4 19.6h15.2"/>',
  check: '<path d="m5 12.6 4.4 4.4L19 6.8"/>',
  close: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
  left: '<path d="m14.4 5.6-6.4 6.4 6.4 6.4"/>',
  right: '<path d="m9.6 5.6 6.4 6.4-6.4 6.4"/>',
};

/** Inline icon markup. Unknown names render nothing rather than a broken glyph. */
export function icon(name, cls = '') {
  const body = ICONS[name];
  if (!body) return '';
  return `<svg class="i${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
}
