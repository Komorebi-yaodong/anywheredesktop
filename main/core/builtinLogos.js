const svgDataUrl = (svg) =>
  `data:image/svg+xml;base64,${Buffer.from(svg.trim()).toString('base64')}`

const ICONS = {
  builtin_time: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2563eb"/>
      <stop offset="1" stop-color="#0ea5e9"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#bg)"/>
  <circle cx="32" cy="32" r="18" fill="none" stroke="#fff" stroke-width="3.8"/>
  <path d="M32 21v12l8 5" fill="none" stroke="#fff" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M32 10v3M32 51v3M10 32h3M51 32h3" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/>
</svg>`,
  builtin_memory: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#7c3aed"/>
      <stop offset="1" stop-color="#d946ef"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#bg)"/>
  <path d="M30 18c-5-4-12-2-14 4-5 1-7 7-4 11-3 5 1 11 7 11 2 4 7 6 11 3V18Z" fill="none" stroke="#fff" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M34 18c5-4 12-2 14 4 5 1 7 7 4 11 3 5-1 11-7 11-2 4-7 6-11 3V18Z" fill="none" stroke="#fff" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M32 21v24M23 27c3 1 5 3 5 6M41 27c-3 1-5 3-5 6M22 40c3-1 6 0 8 3M42 40c-3-1-6 0-8 3" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round"/>
</svg>`,
  builtin_betterwork: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ea580c"/>
      <stop offset="1" stop-color="#f59e0b"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#bg)"/>
  <rect x="18" y="16" width="28" height="36" rx="5" fill="none" stroke="#fff" stroke-width="3.4"/>
  <rect x="25" y="10" width="14" height="9" rx="3" fill="#fff"/>
  <path d="M24 28l3 3 6-6M36 29h4M24 39l3 3 6-6M36 40h4" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`,
  builtin_computer_use: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0f766e"/>
      <stop offset="1" stop-color="#06b6d4"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#bg)"/>
  <rect x="11" y="14" width="42" height="27" rx="5" fill="none" stroke="#fff" stroke-width="3.4"/>
  <path d="M24 49h16M32 41v8" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/>
  <path d="M32 22l11 7-5.5 1.8 3 5.2-3 1.6-3-5.2-4.5 4.6Z" fill="#fff"/>
</svg>`
}

export const BUILTIN_LOGOS = Object.fromEntries(
  Object.entries(ICONS).map(([id, svg]) => [id, svgDataUrl(svg)])
)
