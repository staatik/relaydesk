import React from 'react';

const PALETTES: Array<[string, string]> = [
  ['#e4e2fa', '#5c51ab'],
  ['#f9e4d8', '#ac633a'],
  ['#dcf0e7', '#3d846e'],
  ['#e0ebfd', '#497ab5'],
];

const FACES = [
  ['00010001000', '00111111100', '01111111110', '11001110011', '11111111111', '00111111100', '00100000100'],
  ['00000100000', '00111111100', '01111111110', '11100100111', '01111111110', '01100000110', '00110001100'],
  ['00000100000', '00001110000', '00111111100', '01100100110', '11111111111', '00110101100', '01100000110'],
  ['00100000100', '00111111100', '01111111110', '11001110011', '01111111110', '00011111000', '00110001100'],
];

export type IconName =
  | 'board'
  | 'inbox'
  | 'handoff'
  | 'bot'
  | 'people'
  | 'map'
  | 'grid'
  | 'list'
  | 'search'
  | 'filter'
  | 'plus'
  | 'msg'
  | 'research'
  | 'build'
  | 'review'
  | 'docs'
  | 'cases'
  | 'chev'
  | 'exit'
  | 'cl'
  | 'key'
  | 'menu'
  | 'pulse'
  | 'shield';

export function Icon({ name }: { name: IconName }) {
  switch (name) {
    case 'board':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M9 4v16m6-16v16" />
        </svg>
      );
    case 'inbox':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="m3 14 3-9h12l3 9v5H3z" />
          <path d="M3 14h5l2 3h4l2-3h5" />
        </svg>
      );
    case 'handoff':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M3 8h14l-3-3m7 11H7l3 3M17 8l-3 3M7 16l3-3" />
        </svg>
      );
    case 'bot':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <rect x="3" y="7" width="18" height="13" rx="3" />
          <path d="M12 7V4m-5 8h1m8 0h1m-7 4h4" />
          <circle cx="12" cy="3" r="1" />
        </svg>
      );
    case 'people':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <circle cx="9" cy="8" r="3" />
          <path d="M3 20v-2a6 6 0 0 1 12 0v2m1-15a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 5" />
        </svg>
      );
    case 'map':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <rect x="9" y="2" width="6" height="5" rx="1" />
          <rect x="2" y="16" width="6" height="5" rx="1" />
          <rect x="16" y="16" width="6" height="5" rx="1" />
          <path d="M12 7v4H5v5m7-5h7v5" />
        </svg>
      );
    case 'grid':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      );
    case 'list':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1" />
        </svg>
      );
    case 'search':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <circle cx="10" cy="10" r="6.5" />
          <path d="m15 15 5 5" />
        </svg>
      );
    case 'filter':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M3 7h7m4 0h7M3 17h3m4 0h11" />
          <circle cx="12" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </svg>
      );
    case 'plus':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'msg':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M20 15a2 2 0 0 1-2 2H9l-5 4v-4H3V5h17z" />
        </svg>
      );
    case 'research':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M4 10h5v7H4zm11 0h5v7h-5zM6 10l2-6h2l1 8m2 0 1-8h2l2 6M9 13h6" />
        </svg>
      );
    case 'build':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16" />
        </svg>
      );
    case 'review':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="m3 12 6 6L21 5" />
        </svg>
      );
    case 'docs':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6" />
        </svg>
      );
    case 'cases':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <rect x="3" y="7" width="18" height="13" rx="2" />
          <path d="M8 7V4h8v3" />
        </svg>
      );
    case 'chev':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case 'exit':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M10 4H4v16h6m-1-8h12m-4-4 4 4-4 4" />
        </svg>
      );
    case 'cl':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="m6 6 12 12m0-12L6 18" />
        </svg>
      );
    case 'key':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <circle cx="8" cy="8" r="5" />
          <path d="m12 12 8 8m-3-3 3-3" />
        </svg>
      );
    case 'menu':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M3 6h18M3 12h18M3 18h18" />
        </svg>
      );
    case 'pulse':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M2 12h5l3-8 4 16 3-8h5" />
        </svg>
      );
    case 'shield':
      return (
        <svg className="ic" aria-hidden="true" viewBox="0 0 24 24">
          <path d="M12 3 4 7v5c0 5 3.4 8.5 8 9 4.6-.5 8-4 8-9V7z" />
        </svg>
      );
  }
}

export function BrandLogo() {
  return (
    <div className="brand">
      <span className="logo">
        <svg viewBox="0 0 28 28" fill="none" aria-hidden="true">
          <path d="M4 11 14 5l10 6-10 6z" fill="white" />
          <path
            d="m4 15 10 6 10-6M4 19l10 6 10-6"
            stroke="white"
            strokeWidth="2.2"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      Relaydesk
    </div>
  );
}

function PixelFace({ index }: { index: number }) {
  const rows = FACES[Math.abs(index) % 4]!;
  return (
    <>
      {rows.map((row, y) =>
        [...row].map((v, x) =>
          v === '1' ? <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" /> : null,
        ),
      )}
    </>
  );
}

export function BotAvatar({ face }: { face: number }) {
  const [bg, fg] = PALETTES[Math.abs(face) % 4]!;
  return (
    <span className="bot" style={{ background: bg, color: fg }}>
      <svg aria-hidden="true" viewBox="-1 -2 13 11" fill="currentColor">
        <PixelFace index={face} />
      </svg>
    </span>
  );
}

export function HeroArtwork() {
  const pads: Array<[number, number, number]> = [
    [65, 76, 0],
    [185, 43, 1],
    [244, 108, 2],
  ];
  return (
    <div className="hero-art" aria-hidden="true">
      <svg viewBox="0 0 330 162">
        <g
          fill="none"
          stroke="#a8a8ce"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray="3 4"
        >
          <path d="m65 89 44 25 77-47m-69 42 57 33 70-39M189 58l62 35m-183-4-60 36" />
        </g>
        {pads.map(([x, y, i]) => (
          <g key={i} transform={`translate(${x} ${y})`}>
            <path d="m-35 6 35-19L35 6v7L0 33l-35-20z" fill="#babeeb" stroke="#8488bf" />
            <path d="m-35 6 35-20L35 6 0 26z" fill="#e6e7fa" stroke="#9295c6" />
            <g
              transform="translate(-24,-25) scale(4.4)"
              fill={PALETTES[i]![1]}
              shapeRendering="crispEdges"
            >
              <PixelFace index={i} />
            </g>
          </g>
        ))}
      </svg>
    </div>
  );
}
