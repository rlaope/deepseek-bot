/**
 * Colour and text attributes for the terminal in front of us.
 *
 * Three modes: 24-bit when the terminal says it has it (`COLORTERM`), the 256-colour cube
 * otherwise, and nothing at all under `NO_COLOR`. A style is reduced to its SGR string when a block
 * is laid out (again when the palette changes), and that string doubles as the cell's style key, so
 * the diff compares styles as strings.
 */

export type ColorMode = 'truecolor' | '256' | 'none'

export type Rgb = readonly [number, number, number]

export interface Style {
  fg?: Rgb
  bg?: Rgb
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strike?: boolean
}

export function detectColorMode(env: Record<string, string | undefined>): ColorMode {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none'
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 'truecolor'
  return '256'
}

/** Nearest entry in the xterm 6×6×6 cube or the grey ramp. */
export function rgbTo256([r, g, b]: Rgb): number {
  const level = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)))
  const steps = [0, 95, 135, 175, 215, 255]
  const [lr, lg, lb] = [level(r), level(g), level(b)]
  const cube = 16 + 36 * lr + 6 * lg + lb
  const cubeDist = (steps[lr] - r) ** 2 + (steps[lg] - g) ** 2 + (steps[lb] - b) ** 2
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)))
  const greyValue = 8 + grey * 10
  const greyDist = (greyValue - r) ** 2 + (greyValue - g) ** 2 + (greyValue - b) ** 2
  return greyDist < cubeDist ? 232 + grey : cube
}

/**
 * The SGR sequence for a style, always starting from a reset so a cell never inherits
 * attributes from whatever was drawn before it. `''` means "default", which is the key the
 * screen's empty cells carry.
 */
export function sgr(style: Style | undefined, mode: ColorMode): string {
  if (style === undefined) return ''
  const codes: string[] = []
  if (style.bold) codes.push('1')
  if (style.dim) codes.push('2')
  if (style.italic) codes.push('3')
  if (style.underline) codes.push('4')
  if (style.inverse) codes.push('7')
  if (style.strike) codes.push('9')
  if (mode !== 'none') {
    if (style.fg) codes.push(mode === 'truecolor' ? `38;2;${style.fg.join(';')}` : `38;5;${rgbTo256(style.fg)}`)
    if (style.bg) codes.push(mode === 'truecolor' ? `48;2;${style.bg.join(';')}` : `48;5;${rgbTo256(style.bg)}`)
  }
  return codes.length === 0 ? '' : `\x1b[0;${codes.join(';')}m`
}

/** Linear blend from `a` to `b`, `t` in [0, 1]. */
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t))
  return [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * k)) as unknown as Rgb
}

/** The palette of docs/logo.svg, for a dark background. */
const DARK = {
  primary: [0x2e, 0x7b, 0xff] as Rgb,
  deep: [0x0b, 0x3f, 0xa8] as Rgb,
  accent: [0x1e, 0x6f, 0xff] as Rgb,
  light: [0x5b, 0x9b, 0xff] as Rgb,
  muted: [0x8a, 0x93, 0xa6] as Rgb,
  text: [0xe6, 0xe9, 0xef] as Rgb,
  warn: [0xf2, 0xb0, 0x3d] as Rgb,
  danger: [0xf0, 0x5a, 0x5a] as Rgb,
  ok: [0x4c, 0xc3, 0x8a] as Rgb,
  /** Thinking and reasoning: a sky blue apart from the brand's, so the model's reasoning never reads as its answer. */
  sky: [0x7d, 0xd3, 0xfc] as Rgb,
  skyDim: [0x5b, 0xa4, 0xc8] as Rgb,
  /** The light that sweeps across a label while the bot works. */
  glint: [0xff, 0xff, 0xff] as Rgb,
  /** The band behind what the person said. */
  band: [0x26, 0x2c, 0x38] as Rgb,
  /** Behind an edit's added and removed lines. Cube colours (22 and 52 in 256 colours), so green and red
   * survive a terminal without true colour. */
  added: [0, 95, 0] as Rgb,
  removed: [95, 0, 0] as Rgb,
  /** Ctrl+F in-transcript match highlight backgrounds (other matches vs active match). */
  matchBg: [0x4a, 0x3f, 0x16] as Rgb,
  matchCurrentBg: [0xd9, 0x9b, 0x26] as Rgb,
  matchCurrentFg: [0x11, 0x13, 0x18] as Rgb,
}

/** The same roles on a light background: darker colours for text and marks, light ones behind. */
const LIGHT: typeof DARK = {
  primary: [0x1a, 0x5f, 0xd6],
  deep: [0x0b, 0x3f, 0xa8],
  accent: [0x1a, 0x5f, 0xd6],
  light: [0x2a, 0x6c, 0xd8],
  muted: [0x5f, 0x66, 0x73],
  text: [0x1f, 0x23, 0x28],
  warn: [0xa3, 0x5f, 0x00],
  danger: [0xc4, 0x2b, 0x2b],
  ok: [0x1a, 0x7f, 0x4b],
  sky: [0x02, 0x6a, 0xa7],
  skyDim: [0x3b, 0x6e, 0x8f],
  glint: [0x0b, 0x3f, 0xa8],
  band: [0xe9, 0xee, 0xf5],
  added: [0xd2, 0xf4, 0xd8],
  removed: [0xfb, 0xd9, 0xd9],
  matchBg: [0xfd, 0xf0, 0xb2],
  matchCurrentBg: [0xd9, 0x77, 0x06],
  matchCurrentFg: [0xff, 0xff, 0xff],
}

/** Obsidian & indigo/violet — high-contrast dark palette with crisp cyan reasoning accents. */
const MIDNIGHT: typeof DARK = {
  primary: [0x81, 0x8c, 0xf8],
  deep: [0x43, 0x38, 0xca],
  accent: [0x7c, 0x6c, 0xff],
  light: [0xa5, 0xb4, 0xfc],
  muted: [0x8f, 0x94, 0xae],
  text: [0xea, 0xec, 0xf7],
  warn: [0xfb, 0xbf, 0x24],
  danger: [0xf8, 0x71, 0x71],
  ok: [0x34, 0xd3, 0x99],
  sky: [0x67, 0xe8, 0xf9],
  skyDim: [0x4d, 0xb5, 0xc9],
  glint: [0xff, 0xff, 0xff],
  band: [0x23, 0x25, 0x38],
  added: [0, 95, 0],
  removed: [95, 0, 0],
  matchBg: [0x3d, 0x32, 0x66],
  matchCurrentBg: [0xc0, 0x84, 0xfc],
  matchCurrentFg: [0x12, 0x10, 0x22],
}

/** Forest slate & emerald/teal — calm low-glare coding palette. */
const EMERALD: typeof DARK = {
  primary: [0x10, 0xb9, 0x81],
  deep: [0x06, 0x5f, 0x46],
  accent: [0x14, 0xb8, 0xa6],
  light: [0x6e, 0xe7, 0xb7],
  muted: [0x86, 0x9c, 0x96],
  text: [0xe6, 0xf2, 0xee],
  warn: [0xfa, 0xcc, 0x15],
  danger: [0xfb, 0x71, 0x85],
  ok: [0x4a, 0xde, 0x80],
  sky: [0x5e, 0xea, 0xd4],
  skyDim: [0x44, 0xa8, 0x9c],
  glint: [0xff, 0xff, 0xff],
  band: [0x1c, 0x2c, 0x28],
  added: [0, 95, 0],
  removed: [95, 0, 0],
  matchBg: [0x1d, 0x47, 0x3a],
  matchCurrentBg: [0x34, 0xd3, 0x99],
  matchCurrentFg: [0x0b, 0x1c, 0x17],
}

/** Warm charcoal & copper/amber — low-blue-light late-night palette. */
const AMBER: typeof DARK = {
  primary: [0xf5, 0x9e, 0x0b],
  deep: [0x92, 0x40, 0x0e],
  accent: [0xf9, 0x73, 0x16],
  light: [0xfc, 0xd3, 0x4d],
  muted: [0xa3, 0x97, 0x89],
  text: [0xf3, 0xec, 0xe2],
  warn: [0xfb, 0x92, 0x3c],
  danger: [0xf8, 0x71, 0x71],
  ok: [0x86, 0xef, 0xac],
  sky: [0xfd, 0xba, 0x74],
  skyDim: [0xc9, 0x90, 0x57],
  glint: [0xff, 0xf7, 0xed],
  band: [0x2d, 0x26, 0x1f],
  added: [0, 95, 0],
  removed: [95, 0, 0],
  matchBg: [0x54, 0x39, 0x16],
  matchCurrentBg: [0xf5, 0x9e, 0x0b],
  matchCurrentFg: [0x1a, 0x14, 0x0d],
}

export const THEME_NAMES = ['deepseek', 'midnight', 'emerald', 'amber', 'light'] as const
export type ThemeName = (typeof THEME_NAMES)[number]

export const THEME_LIST: ReadonlyArray<{ id: ThemeName; label: string; description: string }> = [
  { id: 'deepseek', label: 'deepseek', description: 'Cobalt blue (auto dark/light)' },
  { id: 'midnight', label: 'midnight', description: 'Obsidian & electric indigo' },
  { id: 'emerald', label: 'emerald', description: 'Forest slate & mint teal' },
  { id: 'amber', label: 'amber', description: 'Warm charcoal & copper amber' },
  { id: 'light', label: 'light', description: 'Crisp daylight high-contrast' },
]

export function isThemeName(name: string): name is ThemeName {
  return (THEME_NAMES as readonly string[]).includes(name)
}

/** The colours in use: the dark palette unless the terminal's background is light (useBackground) or a preset is active. */
export const palette = { ...DARK }

function themeOf(p: typeof DARK) {
  return {
    text: {} as Style,
    muted: { fg: p.muted } as Style,
    dim: { dim: true } as Style,
    user: { fg: p.light, bold: true } as Style,
    userBand: { fg: p.text, bg: p.band } as Style,
    userMark: { fg: p.light, bg: p.band, bold: true } as Style,
    answerMark: { fg: p.text } as Style,
    thinking: { fg: p.sky } as Style,
    thinkingBody: { fg: p.skyDim, italic: true } as Style,
    assistant: {} as Style,
    tool: { fg: p.muted } as Style,
    toolMark: { fg: p.primary } as Style,
    brand: { fg: p.primary, bold: true } as Style,
    border: { fg: p.deep } as Style,
    borderFocus: { fg: p.primary } as Style,
    status: { fg: p.muted } as Style,
    accent: { fg: p.primary } as Style,
    warn: { fg: p.warn } as Style,
    danger: { fg: p.danger } as Style,
    // An edit's lines, the colour behind the text as Claude Code and pi draw them.
    diffAdded: { fg: p.text, bg: p.added } as Style,
    diffRemoved: { fg: p.text, bg: p.removed } as Style,
    ok: { fg: p.ok } as Style,
    selected: { inverse: true } as Style,
    match: { fg: p.text, bg: p.matchBg } as Style,
    matchCurrent: { fg: p.matchCurrentFg, bg: p.matchCurrentBg, bold: true } as Style,
    bold: { bold: true } as Style,
    italic: { italic: true } as Style,
    code: { fg: p.light } as Style,
    heading: { fg: p.primary, bold: true } as Style,
    heading2: { fg: p.light, bold: true } as Style,
    heading3: { fg: p.sky, bold: true } as Style,
    quote: { fg: p.muted, italic: true } as Style,
    quoteBar: { fg: p.primary } as Style,
    codeBlock: { fg: p.text } as Style,
    codeBar: { fg: p.deep } as Style,
    cardBorder: { fg: p.deep } as Style,
    cardTitle: { fg: p.light, bold: true } as Style,
    link: { fg: p.light, underline: true } as Style,
    codeKeyword: { fg: p.primary, bold: true } as Style,
    codeString: { fg: p.ok } as Style,
    codeComment: { fg: p.muted, italic: true } as Style,
    codeNumber: { fg: p.warn } as Style,
  }
}

/** Named styles the views use, so a view never spells a colour. */
export const theme = themeOf(palette)

/**
 * The terminal's background as COLORFGBG says it (`fg;bg` or `fg;default;bg`, as rxvt and others set
 * it): light for colour 7 or 9–15, dark for 0–6 or 8, unknown otherwise.
 */
export function backgroundOf(env: Record<string, string | undefined>): 'light' | 'dark' | null {
  const fields = (env.COLORFGBG ?? '').split(';')
  if (fields.length < 2) return null
  const bg = Number(fields[fields.length - 1])
  if (!Number.isInteger(bg) || fields[fields.length - 1].trim() === '') return null
  return bg === 7 || (bg >= 9 && bg <= 15) ? 'light' : bg >= 0 && bg <= 8 ? 'dark' : null
}

let generation = 0
/** Bumped when the palette changes: a layout made before it is drawn again. */
export function themeGeneration(): number {
  return generation
}

let currentBg: 'light' | 'dark' = 'dark'
let activeTheme: ThemeName = 'deepseek'

function applyPalette(next: typeof DARK): void {
  Object.assign(palette, next)
  Object.assign(theme, themeOf(palette))
  generation++
}

function paletteFor(name: ThemeName, bg: 'light' | 'dark'): typeof DARK {
  if (name === 'light') return LIGHT
  if (name === 'midnight') return MIDNIGHT
  if (name === 'emerald') return EMERALD
  if (name === 'amber') return AMBER
  return bg === 'light' ? LIGHT : DARK
}

/** Currently active TUI theme preset name. */
export function currentTheme(): ThemeName {
  return activeTheme
}

/** Switch to a named theme preset and bump the layout generation so every block repaints. */
export function useTheme(name: ThemeName): boolean {
  if (!isThemeName(name)) return false
  const prev = activeTheme
  activeTheme = name
  const target = paletteFor(name, currentBg)
  if (prev === name && palette.primary[0] === target.primary[0] && palette.primary[1] === target.primary[1] && palette.primary[2] === target.primary[2] && palette.band[0] === target.band[0]) {
    return true
  }
  applyPalette(target)
  return true
}

/** Light or dark colours from now on; what is on screen is drawn again in them, when they changed. */
export function useBackground(kind: 'light' | 'dark'): void {
  if (kind === currentBg) return
  currentBg = kind
  if (activeTheme !== 'deepseek') return
  applyPalette(kind === 'light' ? LIGHT : DARK)
}
