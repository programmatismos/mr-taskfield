const P = {
  layers: '<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.5-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4.6a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4Z"/>',
  zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>',
  dollar: '<path d="M12 2.5v19"/><path d="M17 6.8c0-1.7-2.2-2.8-5-2.8s-5 1.1-5 2.8c0 4 10 2.4 10 6.4 0 1.7-2.2 2.8-5 2.8s-5-1.1-5-2.8"/>',
  speaker: '<path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z"/><path d="M15.6 8.8a4.4 4.4 0 0 1 0 6.4"/>',
  heart: '<path d="M20.8 5.6a5 5 0 0 0-7.1 0L12 7.3l-1.7-1.7a5 5 0 0 0-7.1 7.1L12 21.6l8.8-8.9a5 5 0 0 0 0-7.1Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 11h18"/>',
  bell: '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  pencil: '<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3Z"/><path d="m14 6 3 3"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7v13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7"/><path d="M10 11v6M14 11v6"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>',
  filter: '<path d="M4 5h16l-6 7v6l-4 2v-8L4 5Z"/>',
  sort: '<path d="M7 4v16"/><path d="m3 8 4-4 4 4"/><path d="M17 20V4"/><path d="m13 16 4 4 4-4"/>',
  command: '<path d="M9 3a3 3 0 1 1 3 3v12a3 3 0 1 1-3-3h6a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9a3 3 0 1 1 3-3"/>',
  corner: '<path d="M6 4v9a3 3 0 0 0 3 3h9"/><path d="m15 13 3 3-3 3"/>',
  steps: '<path d="M4 20h4v-4h4v-4h4V8h4"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 9 15"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  inbox: '<path d="M4 13h4l2 3h4l2-3h4"/><path d="M4 13V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v8"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M17.7 6.3l-2.8 2.8M9.1 14.9l-2.8 2.8"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
};

export function icon(name, size = 15, stroke = 1.7) {
  const body = P[name] || P.layers;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const ATTRS = [
  { key: 'urgency', label: 'Urgency', icon: 'zap', blurb: 'Urgency · 1–10' },
  { key: 'value', label: 'Value', icon: 'dollar', blurb: 'Value · 1–10' },
  { key: 'interest', label: 'Interest', icon: 'heart', blurb: 'Interest · 1–10' },
  { key: 'influence', label: 'Influence', icon: 'speaker', blurb: 'Influence · 1–10' },
];

/**
 * One small bar per score, shaped like the strip cells: the fill runs left to
 * right as the score rises, so four of them show the shape of a task at a glance.
 * The icon names the score; the number is in the tooltip.
 */
export function scoreBars(attrKey, value, { size = 12 } = {}) {
  const attr = ATTRS.find((a) => a.key === attrKey);
  if (value === null || value === undefined) {
    return `<span class="score-bar blank" role="img" aria-label="${attr.label} not set" data-attr="${attrKey}" data-tip="${attr.label} not set">–</span>`;
  }
  const level = Math.max(0, Math.min(10, value));
  return `<span class="score-bar energy-${attrKey}" role="img" aria-label="${attr.label} ${value} of 10" data-attr="${attrKey}" data-value="${value}"
    data-tip="${attr.blurb.replace('1–10', String(value))}" style="--level:${level}"
    ><span class="score-bar-icon">${icon(attr.icon, size)}</span></span>`;
}
