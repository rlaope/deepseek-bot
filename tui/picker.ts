/**
 * A list to pick one row from, shown in the input box's place: /model's models, /sessions'
 * conversations. Pure, so its rules are tested without a screen.
 *
 * ↑↓ (and the wheel) move, a digit jumps to that row, ↵ (or a click) picks, esc closes. Typing filters
 * the rows: a row stays when every word typed is in its label or detail, in any case; after a letter,
 * digits are typed too. A row that lists efforts has one of its own, stepped with ←→; it starts at the
 * effort the row was given, or at none (the model's default), from which → takes the first and ← the last.
 */

import { graphemes } from './render/width.js'

export interface PickerRow {
  label: string
  detail?: string
  /** Optional hidden search keywords (e.g. multilingual skill triggers) matched during filtering without cluttering `detail`. */
  keywords?: string
  /** What the conversation is on now: marked, and where the highlight starts. */
  current?: boolean
  /** The efforts the row's model takes; [] for none. Absent: not a model, or not known. */
  efforts?: string[]
  effort?: string | null
}

export interface PickerSpec {
  title: string
  rows: PickerRow[]
  /** Optional initial filter query applied immediately when the picker opens (e.g. `/sessions <keyword>`). */
  initialQuery?: string
  /** When true (e.g. Command Palette), picker owns keyboard/paste even if the editor already holds draft text. */
  modal?: boolean
  /** The row picked, with the effort chosen for it (null: none, the model's default). */
  onPick(index: number, effort: string | null): void
}

export class Picker {
  readonly spec: PickerSpec
  cursor: number
  /** What was typed to filter the rows. */
  query = ''
  private readonly efforts: Array<string | null>
  /** The rows the filter leaves, by their index in the list. */
  private matches: number[]

  constructor(spec: PickerSpec) {
    this.spec = spec
    this.cursor = Math.max(0, spec.rows.findIndex((r) => r.current === true))
    this.efforts = spec.rows.map((r) => (r.effort != null && (r.efforts ?? []).includes(r.effort) ? r.effort : null))
    this.matches = spec.rows.map((_, i) => i)
    if (typeof spec.initialQuery === 'string' && spec.initialQuery.trim() !== '') {
      this.query = spec.initialQuery.trim()
      this.refilter()
    }
  }

  /** The rows shown, by their index in the list. */
  get shown(): readonly number[] {
    return this.matches
  }

  /** Where the highlight is among the rows shown, from 1; 0 when none is. */
  get position(): number {
    return this.matches.indexOf(this.cursor) + 1
  }

  /** Typed into the filter. The highlight stays on its row while the row matches, or goes to the first that does. */
  type(text: string): void {
    this.query += text
    this.refilter()
  }

  /** Backspace in the filter: false when there was nothing typed to take back. */
  erase(): boolean {
    if (this.query === '') return false
    this.query = graphemes(this.query).slice(0, -1).join('')
    this.refilter()
    return true
  }

  private refilter(): void {
    const q = this.query.trim().toLowerCase()
    const words = q.split(/\s+/).filter((w) => w !== '')
    if (words.length === 0) {
      this.matches = this.spec.rows.map((_, i) => i)
      return
    }
    const scored: Array<{ i: number; tier: number }> = []
    for (let i = 0; i < this.spec.rows.length; i++) {
      const r = this.spec.rows[i]
      const label = r.label.toLowerCase()
      const text = `${label} ${r.detail ?? ''} ${r.keywords ?? ''}`.toLowerCase()
      if (!words.every((w) => text.includes(w))) continue
      const cleanLabel = label.replace(/^(?:\/|★\s+)/, '')
      const bare = cleanLabel.split(/\s+/)[0] ?? cleanLabel
      const tier = bare === q || cleanLabel === q || label === q
        ? 0
        : bare.startsWith(q) || cleanLabel.startsWith(q) || label.startsWith(q)
          ? 1
          : words.every((w) => label.includes(w))
            ? 2
            : 3
      scored.push({ i, tier })
    }
    scored.sort((a, b) => a.tier - b.tier || a.i - b.i)
    this.matches = scored.map((s) => s.i)
    if (scored.length > 0) {
      const cur = scored.find((s) => s.i === this.cursor)
      if (cur === undefined || cur.tier > scored[0].tier) this.cursor = scored[0].i
    }
  }

  get rows(): PickerRow[] {
    return this.spec.rows
  }

  /** Whether the highlighted row can have an effort line: a row with efforts, or one that takes none. */
  get hasEffortLine(): boolean {
    return this.spec.rows.some((r) => r.efforts !== undefined)
  }

  /** Whether any row has efforts to step: the hint names ←→ only then. */
  get hasEfforts(): boolean {
    return this.spec.rows.some((r) => (r.efforts ?? []).length > 0)
  }

  effortAt(i: number): string | null {
    return this.efforts[i] ?? null
  }

  move(delta: number): void {
    const n = this.matches.length
    if (n === 0) return
    const at = Math.max(0, this.matches.indexOf(this.cursor))
    this.cursor = this.matches[(at + delta + n) % n]
  }

  /** A digit with nothing typed: row n (1-based), when there is one. */
  jump(n: number): boolean {
    if (this.query !== '' || n < 1 || n > this.spec.rows.length) return false
    this.cursor = n - 1
    return true
  }

  /** ←→: the highlighted row's effort, through the ones it takes, round. */
  stepEffort(delta: number): boolean {
    // Nothing matching: no row is shown, and none's effort is stepped unseen.
    if (this.position === 0) return false
    const values = this.spec.rows[this.cursor]?.efforts ?? []
    if (values.length === 0) return false
    const at = values.indexOf(this.efforts[this.cursor] ?? '')
    const next = at === -1 ? (delta > 0 ? 0 : values.length - 1) : (at + delta + values.length) % values.length
    this.efforts[this.cursor] = values[next]
    return true
  }

  pick(): void {
    if (!this.matches.includes(this.cursor)) return
    this.spec.onPick(this.cursor, this.effortAt(this.cursor))
  }

  /**
   * At most `max` lines around the highlight: its rows (positions among the rows shown), and a line
   * counting the rows above the window and one counting those below, each only when there are some.
   */
  window(max: number): { first: number; count: number; above: number; below: number } {
    const n = this.matches.length
    if (n <= max) return { first: 0, count: n, above: 0, below: 0 }
    const at = Math.max(0, this.position - 1)
    const place = (count: number) => Math.max(0, Math.min(at - count + 1, n - count))
    // Too little room for the counts: rows only.
    if (max < 3) { const count = Math.max(1, max); return { first: place(count), count, above: 0, below: 0 } }
    let count = Math.max(1, max - 1)
    let first = place(count)
    // Rows hidden at both ends: a line for each.
    if (first > 0 && first + count < n) { count = Math.max(1, max - 2); first = place(count) }
    return { first, count, above: first, below: n - first - count }
  }
}
