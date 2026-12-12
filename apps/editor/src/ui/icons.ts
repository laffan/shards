/**
 * Inline SVG icons: 24×24, stroked in currentColor, sized by CSS (`svg.ico`).
 * Many are shared with conspiracy so the two apps read as one family.
 */

const svg = (body: string) =>
  `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  sidebar: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9 4.5v15"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  more: svg('<circle cx="6" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="18" cy="12" r="1.2" fill="currentColor"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>'),
  eye: svg('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  commit: svg('<circle cx="12" cy="12" r="3.5"/><path d="M3.5 12h5M15.5 12h5"/>'),
  upload: svg('<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 19.5h14"/>'),
  branch: svg('<circle cx="7" cy="6" r="2"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 8v8M17 10c0 4.5-10 2.5-10 6"/>'),
  settings: svg('<path d="M10.3 3.5h3.4l.5 2.4 1.6.9 2.3-.8 1.7 2.9-1.8 1.6v1.9l1.8 1.6-1.7 2.9-2.3-.8-1.6.9-.5 2.4h-3.4l-.5-2.4-1.6-.9-2.3.8-1.7-2.9 1.8-1.6v-1.9L4.2 8.9l1.7-2.9 2.3.8 1.6-.9z"/><circle cx="12" cy="12" r="2.8"/>'),
  terminal: svg('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M7.5 10l3 2-3 2M12.5 14.5h4"/>'),
  trash: svg('<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10.5 11v5M13.5 11v5"/>'),
  edit: svg('<path d="M14.5 5.5l4 4L8 20H4v-4z"/>'),
  folder: svg('<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>'),
  network: svg('<circle cx="5.5" cy="7.5" r="2"/><circle cx="18" cy="5.5" r="2"/><circle cx="13" cy="18" r="2"/><path d="M7.5 7.2l8.5-1.4M6.7 9.2l5.1 7M17.2 7.4l-3.4 8.7"/>'),
  export: svg('<path d="M12 14.5V4M7.8 8.2L12 4l4.2 4.2"/><path d="M5 13v5a2 2 0 002 2h10a2 2 0 002-2v-5"/>'),
  download: svg('<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>'),
  palette: svg('<path d="M12 3.5a8.5 8.5 0 100 17c1.2 0 1.7-.8 1.4-1.8-.3-1 .2-2.2 1.6-2.2h1.7a3.8 3.8 0 003.8-3.8c0-5.2-3.8-9.2-8.5-9.2z"/><circle cx="7.5" cy="12" r="1.2" fill="currentColor"/><circle cx="10" cy="7.8" r="1.2" fill="currentColor"/><circle cx="14.5" cy="7.8" r="1.2" fill="currentColor"/>'),
  sparkle: svg('<path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z"/><path d="M18.5 16l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  arrowLeft: svg('<path d="M19 12H5M11 6l-6 6 6 6"/>'),
  arrowUp: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'),
  arrowRight: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  orbit: svg('<ellipse cx="12" cy="12" rx="9" ry="4.2"/><circle cx="12" cy="12" r="2.2"/><path d="M17.5 6.6l3.1 1.6-1.9 2.9"/>'),
  reload: svg('<path d="M19.5 12a7.5 7.5 0 11-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>'),
  external: svg('<path d="M13.5 5.5H18.5V10.5M18.5 5.5L11 13M16.5 13.5v4a1.5 1.5 0 01-1.5 1.5H7a1.5 1.5 0 01-1.5-1.5V9.5A1.5 1.5 0 017 8h4"/>'),
  layout: svg('<path d="M5 18.5l3.5-6 3 3.5 2.5-4.5 5 7"/><circle cx="8" cy="7.5" r="2"/>'),
  dice: svg('<rect x="4.5" y="4.5" width="15" height="15" rx="3"/><circle cx="9" cy="9" r="1" fill="currentColor"/><circle cx="15" cy="15" r="1" fill="currentColor"/><circle cx="15" cy="9" r="1" fill="currentColor"/><circle cx="9" cy="15" r="1" fill="currentColor"/>'),
  star: svg('<path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.4L12 16l-4.9 2.7 1.1-5.4-4-3.7 5.4-.6z"/>'),
  key: svg('<circle cx="8" cy="15" r="3.5"/><path d="M10.5 12.5L19 4M16 7l2.5 2.5M13.5 9.5l2 2"/>'),
  user: svg('<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>'),
  link: svg('<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>'),
  eyeOff: svg('<path d="M4 4l16 16"/><path d="M9.9 5.8A9.6 9.6 0 0112 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 01-2.9 3.6M6.4 7.4A15.6 15.6 0 002.5 12S6 18.5 12 18.5a9 9 0 004.3-1.1"/><path d="M10 10a2.8 2.8 0 004 4"/>'),
  layers: svg('<path d="M12 4l8.5 4.5L12 13 3.5 8.5z"/><path d="M3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5"/>'),
  target: svg('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2"/><path d="M12 2.5V5M12 19v2.5M2.5 12H5M19 12h2.5"/>'),
  zoomOut: svg('<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5M7.8 10.5h5.4"/>'),
  lit: svg('<circle cx="12" cy="12" r="7.5"/><path d="M8.2 8.8a4.6 4.6 0 013.3-2.2" stroke-width="2.2"/><path d="M12 19.5a7.5 7.5 0 01-5.4-2.3" opacity="0.45"/>'),
  solid: svg('<circle cx="12" cy="12" r="7.5"/><path d="M12 4.5v15M4.5 12h15" opacity="0.45"/>'),
  sound: svg('<path d="M4.5 9.5h3l4-3.5v12l-4-3.5h-3z"/><path d="M15 9a4 4 0 010 6M17.5 6.5a7.5 7.5 0 010 11"/>'),
  soundOff: svg('<path d="M4.5 9.5h3l4-3.5v12l-4-3.5h-3z"/><path d="M15.5 9.5l5 5M20.5 9.5l-5 5"/>'),
  // Media kinds.
  text: svg('<path d="M5.5 6.5h13M12 6.5V19M9.5 19h5"/>'),
  photo: svg('<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M20.5 16l-5-4.5-8 7.5"/>'),
  video: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M10.5 9.5l4 2.5-4 2.5z"/>'),
  audio: svg('<path d="M4 12h1M7.5 9v6M11 6v12M14.5 8.5v7M18 10.5v3M20.5 12h-.5"/>'),
  model: svg('<path d="M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7z"/><path d="M4.5 7.7L12 12l7.5-4.3M12 12v8.5"/>'),
  // The shard mark: thorns of uneven length round an empty core.
  shard: svg('<circle cx="12" cy="12" r="2.4"/><path d="M12 2.8v5.4M12 15.6v5.8M3.2 12h5.2M15.4 12h5.6M5.2 5.4l4 4M14.9 14.9l3.6 3.6M18.6 5.6l-3.8 3.6M9.3 14.8l-4.6 4.4"/>'),
} as const;

export type IconName = keyof typeof ICONS;

const cache = new Map<IconName, SVGElement>();

/** A fresh SVG element for `name`. */
export function icon(name: IconName): SVGElement {
  let proto = cache.get(name);
  if (!proto) {
    const t = document.createElement('template');
    t.innerHTML = ICONS[name];
    proto = t.content.firstElementChild as SVGElement;
    cache.set(name, proto);
  }
  return proto.cloneNode(true) as SVGElement;
}

/** Adds icons to static markup: `<button data-icon="undo">` gets the icon before its content. */
export function hydrateIcons(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-icon]')) {
    if (el.querySelector(':scope > svg.ico')) continue;
    el.prepend(icon(el.dataset.icon as IconName));
  }
}
