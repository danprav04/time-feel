const svg = (paths: string, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const icons = {
  play: (size = 16) => svg('<polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none"/>', size),
  pause: (size = 16) =>
    svg(
      '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
      size
    ),
  reset: (size = 16) =>
    svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>', size),
  bell: (size = 16) =>
    svg(
      '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
      size
    ),
  bellOff: (size = 16) =>
    svg(
      '<path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><line x1="2" y1="2" x2="22" y2="22"/>',
      size
    ),
  volume: (size = 16) =>
    svg(
      '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
      size
    ),
  volumeMute: (size = 16) =>
    svg(
      '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>',
      size
    ),
  download: (size = 15) =>
    svg(
      '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
      size
    ),
  upload: (size = 14) =>
    svg(
      '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
      size
    ),
  plus: (size = 14) => svg('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>', size),
  trash: (size = 14) =>
    svg(
      '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
      size
    ),
  x: (size = 13) => svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', size),
  spark: (size = 15) =>
    svg(
      '<path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3z"/>',
      size
    ),
  sliders: (size = 15) =>
    svg(
      '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
      size
    ),
  clock: (size = 15) =>
    svg('<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>', size),
  soundWave: (size = 15) =>
    svg(
      '<line x1="3" y1="10" x2="3" y2="14"/><line x1="7" y1="6" x2="7" y2="18"/><line x1="11" y1="3" x2="11" y2="21"/><line x1="15" y1="8" x2="15" y2="16"/><line x1="19" y1="10" x2="19" y2="14"/>',
      size
    ),
  chevronDown: (size = 14) => svg('<polyline points="6 9 12 15 18 9"/>', size),
  check: (size = 14) => svg('<polyline points="20 6 9 17 4 12"/>', size),
  brandMark: () => `
    <svg width="24" height="24" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#12141B"/>
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="rgba(255,255,255,0.12)"/>
      <circle cx="16" cy="16" r="10.5" stroke="var(--accent)" stroke-opacity="0.28" stroke-width="1.5"/>
      <path d="M16 7.5 A8.5 8.5 0 1 1 8.64 20.25" stroke="var(--accent-bright)" stroke-width="1.8" stroke-linecap="round"/>
      <circle cx="16" cy="16" r="2.2" fill="#EEF2FF"/>
      <circle cx="16" cy="7.5" r="1.6" fill="var(--accent-bright)"/>
    </svg>`,
};
