// Shared 24px stroke grid. Text remains the accessible name on icon controls.
const paths = {
  fold: "M3 4h18v16H3zM9 4v16",
  overview: "M3 3h7v11H3zM14 3h7v6h-7zM14 13h7v8h-7zM3 18h7v3H3z",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  team: "M14 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M8 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Zm7 0a3.5 3.5 0 0 1 0 7m2 3a5 5 0 0 1 5 5v2",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  back: "M20 12H4m7-7-7 7 7 7",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  switch: "m8 9 4-4 4 4m-8 6 4 4 4-4",
  server: "M3 4h18v6H3zm0 10h18v6H3zM7 7h1m-1 10h1",
  runs: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 3V7a3 3 0 0 1 3-3ZM8 10h8M8 14h5",
  applications: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  history: "M3 5v5h5M3.5 10A9 9 0 1 1 5 18M12 7v5l4 2",
  agents:
    "M12 3v4M10 3h4M6 7h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM9 12v3m6-3v3M2 12v3m20-3v3",
  discover:
    "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0Zm-5.4-4.1-2.5 5.7-5.7 2.5 2.5-5.7z",
  resources: "M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5",
  connections:
    "M10 14a5 5 0 0 1 0-7l3-3a5 5 0 0 1 7 7l-2 2M14 10a5 5 0 0 1 0 7l-3 3a5 5 0 0 1-7-7l2-2",
  access: "M8 3v6m8-6v6M4 9h16M6 9v3a6 6 0 0 0 12 0V9m-6 9v4",
  settings:
    "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  plus: "M5 12h14M12 5v14",
  refresh:
    "M20 4v6h-6M4 20v-6h6M20 10a8.3 8.3 0 0 0-15-3M4 14a8.3 8.3 0 0 0 15 3",
  menu: "M3 6h18M3 12h18M3 18h18",
  logout: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
  external: "M7 17 18 6M8 6h10v10",
  review: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8.5 11.5l2.5 2.6 4.8-5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 2",
  archive: "M3 4h18v5H3zM5 9v11h14V9m-9 4h4",
  key: "M14 13a6 6 0 1 0-3-3l-8 8v3h4v-3h3zM17 7h.1",
  send: "M12 20V4M5 11l7-7 7 7",
  check: "M4 12l5 5L20 6",
  close: "M6 6l12 12M18 6 6 18",
  file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4",
  code: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  edit: "m4 16 13-13 4 4-13 13-5 1zM14 6l4 4",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 5.5 5 5",
  person: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0",
};
export type GlyphName = keyof typeof paths;
export function Glyph({ name, size = 18 }: { name: GlyphName; size?: number }) {
  return (
    <svg
      className="glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function Mark() {
  return (
    <svg
      className="brand-mark"
      width="34"
      height="34"
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        d="M18 1 33 9.5 26 13.5 18 9 9.5 14v9L18 28l8.5-5v-3H18v-6h15v13L18 35 3 26.5v-17Z"
      />
    </svg>
  );
}

export function IdentityMark({
  id,
  app = false,
}: {
  id: string;
  app?: boolean;
}) {
  // Stable mirrored pixels distinguish instances without relying on colour.
  const code = Array.from(id).reduce(
    (n, ch) => (Math.imul(n, 31) + ch.charCodeAt(0)) >>> 0,
    0,
  );
  return (
    <span className={`identity-mark tone-${code % 5}`} aria-hidden="true">
      {app ? (
        <Glyph name="applications" />
      ) : (
        <svg width="18" height="18" fill="currentColor" viewBox="0 0 15 15">
          {Array.from({ length: 25 }, (_, i) => {
            const x = i % 5,
              y = Math.floor(i / 5);
            const bit = 3 * y + Math.min(x, 4 - x);
            return i === 12 || (code & (1 << bit)) !== 0 ? (
              <rect
                key={i}
                x={3 * x}
                y={3 * y}
                width="2.85"
                height="2.85"
                rx=".45"
              />
            ) : null;
          })}
        </svg>
      )}
    </span>
  );
}

// A single folded line repeated in perspective, shared by sign-in and the gateway.
export function SignalArt() {
  return (
    <svg
      className="signal-art"
      viewBox="0 0 340 220"
      fill="none"
      aria-hidden="true"
    >
      {Array.from({ length: 29 }, (_, i) => (
        <path
          key={i}
          stroke="currentColor"
          strokeWidth="1.4"
          transform={`translate(${i * 3.2} ${i * 1.65})`}
          d="M-98 124H0c39 0 48-100 88-100s51 136 91 136 48-80 87-80h100"
        />
      ))}
    </svg>
  );
}
