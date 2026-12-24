// Small stroke icons on a 24 x 24 grid.
import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  cursor: <path d="M5 3l14 7-6 2-2 6z" />,
  wire: (
    <>
      <path d="M4 18h8V6h8" />
      <circle cx="4" cy="18" r="1.6" fill="currentColor" />
      <circle cx="20" cy="6" r="1.6" fill="currentColor" />
    </>
  ),
  label: <path d="M3 8h11l5 4-5 4H3z" />,
  noconnect: <path d="M6 6l12 12M18 6L6 18" />,
  junction: (
    <>
      <path d="M3 12h18M12 3v18" />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </>
  ),
  text: <path d="M5 5h14M12 5v14" />,
  frame: (
    <>
      <path d="M4 8h16v12H4z" strokeDasharray="3 2" />
      <path d="M4 4.5h8" />
    </>
  ),
  rotate: <path d="M19 12a7 7 0 1 1-2.5-5.4M19 4v4h-4" />,
  mirror: <path d="M12 3v18M9 7l-5 5 5 5zM15 7l5 5-5 5z" />,
  flip: <path d="M3 12h18M7 9l5-5 5 5zM7 15l5 5 5-5z" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />,
  fit: <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />,
  undo: <path d="M8 5L4 9l4 4M4 9h10a5 5 0 0 1 0 10h-3" />,
  redo: <path d="M16 5l4 4-4 4M20 9H10a5 5 0 0 0 0 10h3" />,
  route: (
    <>
      <path d="M5 18l6-6h5" />
      <circle cx="5" cy="18" r="2" />
      <circle cx="18" cy="12" r="2" />
    </>
  ),
  autoplace: (
    <>
      <rect x="4" y="4" width="8" height="8" rx="1" />
      <rect x="15" y="5" width="5" height="3" rx="0.8" />
      <rect x="15" y="11" width="5" height="3" rx="0.8" />
      <rect x="4" y="16" width="5" height="4" rx="0.8" />
      <rect x="12" y="17" width="8" height="3" rx="0.8" />
    </>
  ),
  via: (
    <>
      <circle cx="12" cy="12" r="7" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  follow: (
    <>
      <rect x="13" y="3" width="8" height="6" rx="1" />
      <path d="M3 20h6l8-8V9M17 14l4 4-4 4M13 18h8" />
    </>
  ),
  outline: <path d="M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z" />,
  zone: <path d="M4 5h16v14H4zM4 11l6-6M4 17L16 5M8 19L20 7M14 19l6-6" />,
  measure: <path d="M3 16L16 3l5 5L8 21zM7 12l2 2M10 9l2 2M13 6l2 2" />,
  sync: <path d="M20 8a8 8 0 0 0-14.5-2M4 4v4h4M4 16a8 8 0 0 0 14.5 2M20 20v-4h-4" />,
  check: <path d="M4 12l5 5L20 6" />,
  warn: <path d="M12 3l10 18H2zM12 10v5M12 18v.5" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  download: <path d="M12 3v12M7 10l5 5 5-5M4 20h16" />,
  folder: <path d="M3 6h7l2 3h9v10H3z" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  edit: <path d="M4 20l1-5L16 4l4 4L9 19zM14 6l4 4" />,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  chip: <path d="M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4" />,
  cube: <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5" />,
  send: <path d="M4 12l16-8-6 16-3-7z" />,
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeoff: <path d="M3 3l18 18M10.6 5.2A9.6 9.6 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.5 6.6A17 17 0 0 0 2 12s4 7 10 7c1.6 0 3-.4 4.300-1.100" />,
  schematic: <path d="M3 12h4l2-4 3 8 3-8 2 4h4" />,
  board: <path d="M4 5h16v14H4zM8 9h3v3H8zM14 13h3M14 16h3M8 15v2" />,
  factory: <path d="M3 21V10l6 4v-4l6 4V5h4v16zM7 17h2M12 17h2M17 17h1" />,
  bot: <path d="M12 4v3M6 7h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM9 12v2M15 12v2" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.5M4 12h.5M4 18h.5" />,
  parts: <path d="M4 7l8-4 8 4-8 4zM4 7v10l8 4 8-4V7M12 11v10" />,
  layers: <path d="M12 3l9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5" />,
  play: <path d="M7 4l12 8-12 8z" />,
  print: <path d="M7 8V3h10v5M7 17H4V8h16v9h-3M7 14h10v7H7z" />,
  wave: <path d="M3 12h3l2-7 4 14 3-10 2 3h4" />,
  save: <path d="M5 3h11l3 3v15H5zM8 3v6h7V3M8 21v-7h8v7" />,
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {P[name] ?? <circle cx="12" cy="12" r="8" />}
    </svg>
  );
}
