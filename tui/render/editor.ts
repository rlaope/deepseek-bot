/**
 * The input box: multi-line text, a cursor that moves by grapheme, and history.
 *
 * Positions are grapheme indexes into the whole text, so a Hangul syllable or an emoji is one
 * step of the arrow keys and one Backspace, never half a character. The box wraps at the
 * grapheme where a row fills (not at words, unlike messages): that keeps every cursor position
 * mapped to exactly one cell, which is what up/down and the hardware cursor need.
 */
import { graphemes, graphemeWidth } from './width.js'

export interface EditorLayout {
  rows: string[]
  /** Cursor position within the text area. */
  cursor: { x: number; y: number }
}

export class Editor {
  /**
   * Text that is one thing to the cursor and to deleting (a paste chip): ←→ go over it whole, backspace,
   * delete and ctrl+w take it whole, and typing never lands inside it.
   */
  atoms: () => readonly string[] = () => []
  private chars: string[] = []
  private pos = 0
  private history: string[] = []
  private browsing = -1
  private draft = ''
  private undoStack: Array<{ chars: string[]; pos: number }> = []
  private redoStack: Array<{ chars: string[]; pos: number }> = []
  private lastEditKind: 'none' | 'insert' | 'delete' = 'none'

  private snapshot(kind: 'force' | 'insert' | 'delete' = 'force'): void {
    if (kind === 'force' || kind !== this.lastEditKind) {
      const top = this.undoStack[this.undoStack.length - 1]
      const same = top !== undefined && top.pos === this.pos && top.chars.length === this.chars.length
        && top.chars.every((c, i) => c === this.chars[i])
      if (!same) {
        this.undoStack.push({ chars: [...this.chars], pos: this.pos })
        if (this.undoStack.length > 60) this.undoStack.shift()
      }
      this.redoStack = []
    }
    this.lastEditKind = kind === 'force' ? 'none' : kind
  }

  get canUndo(): boolean { return this.undoStack.length > 0 }
  get canRedo(): boolean { return this.redoStack.length > 0 }

  /** Clear edit undo/redo history (called on conversation switches so drafts do not leak across sessions). */
  clearUndo(): void {
    this.undoStack = []
    this.redoStack = []
    this.lastEditKind = 'none'
  }

  /** Restore the previous edit snapshot (Ctrl+_ / Alt+Z). Returns true when restored. */
  undo(): boolean {
    const prev = this.undoStack.pop()
    if (prev === undefined) return false
    this.redoStack.push({ chars: [...this.chars], pos: this.pos })
    if (this.redoStack.length > 60) this.redoStack.shift()
    this.chars = prev.chars
    this.pos = Math.min(prev.pos, this.chars.length)
    this.browsing = -1
    this.lastEditKind = 'none'
    return true
  }

  /** Reapply an undone edit snapshot (Alt+U / Alt+Shift+Z). Returns true when restored. */
  redo(): boolean {
    const next = this.redoStack.pop()
    if (next === undefined) return false
    this.undoStack.push({ chars: [...this.chars], pos: this.pos })
    if (this.undoStack.length > 60) this.undoStack.shift()
    this.chars = next.chars
    this.pos = Math.min(next.pos, this.chars.length)
    this.browsing = -1
    this.lastEditKind = 'none'
    return true
  }

  get text(): string {
    return this.chars.join('')
  }

  get cursor(): number {
    return this.pos
  }

  /** The grapheme just before the cursor, or '' at the start. */
  get before(): string {
    return this.chars[this.pos - 1] ?? ''
  }

  set(text: string): void {
    this.chars = graphemes(text)
    this.pos = this.chars.length
    this.lastEditKind = 'none'
  }

  /** Record an arbitrary prior text snapshot onto the undo stack (e.g. before accepting a Ctrl+R match). */
  recordUndo(priorText: string): void {
    const chars = graphemes(priorText)
    const top = this.undoStack[this.undoStack.length - 1]
    const same = top !== undefined && top.chars.length === chars.length && top.chars.every((c, i) => c === chars[i])
    if (!same) {
      this.undoStack.push({ chars, pos: chars.length })
      if (this.undoStack.length > 60) this.undoStack.shift()
    }
    this.redoStack = []
    this.lastEditKind = 'none'
  }

  /** Clear the box while recording an undo snapshot so an accidental Ctrl+C clear is recoverable. */
  clear(): void {
    if (this.chars.length === 0) return
    this.snapshot('force')
    this.chars = []
    this.pos = 0
    this.browsing = -1
  }

  insert(text: string): void {
    this.outOfAtom()
    const added = text.replace(/\r\n?/g, '\n')
    if (added === '') return
    this.snapshot(added.length > 1 || /\s/.test(added) ? 'force' : 'insert')
    // Segmented with the character on either side: a terminal sends a character made of several code points (a
    // ZWJ family, a flag, a skin tone, e and a combining accent) as one key per code point, and each must join the
    // one before it. A boundary depends on what precedes it, so nothing before these changes; after them, only a
    // run of flags with a lone indicator typed into it would pair up otherwise.
    // Not across a chip's edge: a mark typed after one is its own, and the chip stays the text it is.
    const start = this.pos === 0 || this.atomWhere((_, atomEnd) => atomEnd === this.pos) !== null ? this.pos : this.pos - 1
    const end = this.pos === this.chars.length || this.atomWhere((atomStart) => atomStart === this.pos) !== null ? this.pos : this.pos + 1
    const before = this.chars.slice(start, this.pos).join('')
    const add = graphemes(before + added + this.chars.slice(this.pos, end).join(''))
    // The cursor goes after the character that holds the last thing typed.
    let length = 0, after = 0
    while (after < add.length && length < before.length + added.length) length += add[after++].length
    // Not splice(...add): spreading a large paste into a call overflows the stack.
    this.chars = this.chars.slice(0, start).concat(add, this.chars.slice(end))
    this.pos = start + after
    this.browsing = -1
  }

  /** Replace the text between two cursor positions, leaving the cursor after what was put in. */
  replace(from: number, to: number, text: string): void {
    this.snapshot('force')
    const add = graphemes(text)
    // Held to the text as it is now: positions computed for an earlier text must not leave the
    // cursor past the end, where the layout has no cell for it.
    const start = Math.max(0, Math.min(from, this.chars.length))
    const end = Math.max(start, Math.min(to, this.chars.length))
    this.chars = this.chars.slice(0, start).concat(add, this.chars.slice(end))
    this.pos = start + add.length
    this.browsing = -1
  }

  /** Whether the box shows an earlier entry reached with the arrows, not something being typed. */
  get browsingHistory(): boolean {
    return this.browsing !== -1
  }

  /** What was sent before, oldest first: earlier runs' (loaded) and this one's. */
  get past(): readonly string[] {
    return this.history
  }

  /** Earlier runs' entries, oldest first, placed before this run's. */
  load(entries: readonly string[]): void {
    this.history = [...entries.filter((e) => e.trim() !== ''), ...this.history]
    this.browsing = -1
  }

  // Deleting, like typing, makes a recalled entry text being written again — when it removes something.
  backspace(): void {
    if (this.pos === 0) return
    const atom = this.atomWhere((start, end) => start < this.pos && this.pos <= end)
    this.snapshot(atom !== null ? 'force' : 'delete')
    if (atom !== null) { this.chars.splice(atom.start, atom.end - atom.start); this.pos = atom.start; this.browsing = -1; return }
    this.chars.splice(this.pos - 1, 1)
    this.pos--
    this.browsing = -1
  }

  del(): void {
    const atom = this.atomWhere((start, end) => start <= this.pos && this.pos < end)
    if (atom !== null) {
      this.snapshot('force')
      this.chars.splice(atom.start, atom.end - atom.start)
      this.pos = atom.start
      this.browsing = -1
      return
    }
    if (this.pos < this.chars.length) { this.snapshot('delete'); this.chars.splice(this.pos, 1); this.browsing = -1 }
  }

  left(): void {
    const atom = this.atomWhere((start, end) => start < this.pos && this.pos <= end)
    this.pos = atom !== null ? atom.start : Math.max(0, this.pos - 1)
    this.lastEditKind = 'none'
  }

  right(): void {
    const atom = this.atomWhere((start, end) => start <= this.pos && this.pos < end)
    this.pos = atom !== null ? atom.end : Math.min(this.chars.length, this.pos + 1)
    this.lastEditKind = 'none'
  }

  /** Back to the start of a word (alt+b, alt+←, ctrl+←): words as ctrl+w takes them, a chip one of them. */
  wordLeft(): void {
    this.lastEditKind = 'none'
    while (this.pos > 0 && /\s/.test(this.chars[this.pos - 1])) this.pos--
    const atom = this.atomWhere((_, end) => end === this.pos)
    if (atom !== null) { this.pos = atom.start; return }
    while (this.pos > 0 && !/\s/.test(this.chars[this.pos - 1])) this.pos--
    this.outOfAtom(true)
  }

  /** On to the end of a word (alt+f, alt+→, ctrl+→). */
  wordRight(): void {
    this.lastEditKind = 'none'
    while (this.pos < this.chars.length && /\s/.test(this.chars[this.pos])) this.pos++
    const atom = this.atomWhere((start) => start === this.pos)
    if (atom !== null) { this.pos = atom.end; return }
    while (this.pos < this.chars.length && !/\s/.test(this.chars[this.pos])) this.pos++
    this.outOfAtom()
  }

  /** The first atom in the text, by grapheme positions, whose span passes `test`. */
  private atomWhere(test: (start: number, end: number) => boolean): { start: number; end: number } | null {
    for (const atom of this.atoms()) {
      const g = graphemes(atom)
      if (g.length === 0) continue
      for (let i = 0; i + g.length <= this.chars.length; i++) {
        let k = 0
        while (k < g.length && this.chars[i + k] === g[k]) k++
        if (k === g.length && test(i, i + g.length)) return { start: i, end: i + g.length }
      }
    }
    return null
  }

  /**
   * A cursor inside an atom (put there by a click, or a row up or down) goes to its end, or to its start for
   * `before`: a drag going up must pass it.
   */
  private outOfAtom(before = false): void {
    const atom = this.atomWhere((start, end) => start < this.pos && this.pos < end)
    if (atom !== null) this.pos = before ? atom.start : atom.end
  }

  /** Start of the current line (Ctrl+A / Home). */
  home(): void {
    this.lastEditKind = 'none'
    while (this.pos > 0 && this.chars[this.pos - 1] !== '\n') this.pos--
  }

  /** End of the current line (Ctrl+E / End). */
  end(): void {
    this.lastEditKind = 'none'
    while (this.pos < this.chars.length && this.chars[this.pos] !== '\n') this.pos++
  }

  /** Delete back to the start of the line (Ctrl+U). */
  killLine(): void {
    const end = this.pos
    let start = this.pos
    while (start > 0 && this.chars[start - 1] !== '\n') start--
    if (end > start) {
      this.snapshot('force')
      this.pos = start
      this.browsing = -1
      this.chars.splice(this.pos, end - this.pos)
    }
  }

  /** Delete to the end of the line (Ctrl+K). */
  killToEnd(): void {
    let end = this.pos
    while (end < this.chars.length && this.chars[end] !== '\n') end++
    if (end > this.pos) {
      this.snapshot('force')
      this.browsing = -1
      this.chars.splice(this.pos, end - this.pos)
    }
  }

  /** Delete the word before the cursor (Ctrl+W / Alt+Backspace). */
  killWord(): void {
    const atom = this.atomWhere((start, end) => start < this.pos && this.pos <= end)
    if (atom !== null) {
      this.snapshot('force')
      this.chars.splice(atom.start, atom.end - atom.start)
      this.pos = atom.start
      this.browsing = -1
      return
    }
    const end = this.pos
    let nextPos = this.pos
    while (nextPos > 0 && /\s/.test(this.chars[nextPos - 1])) nextPos--
    // A chip before the spaces is the word: all of it goes, with the spaces.
    const prevAtom = this.atomWhere((_, atomEnd) => atomEnd === nextPos)
    if (prevAtom !== null) {
      this.snapshot('force')
      this.chars.splice(prevAtom.start, end - prevAtom.start)
      this.pos = prevAtom.start
      this.browsing = -1
      return
    }
    while (nextPos > 0 && !/\s/.test(this.chars[nextPos - 1])) nextPos--
    if (end > nextPos) {
      this.snapshot('force')
      this.pos = nextPos
      this.browsing = -1
      this.chars.splice(this.pos, end - this.pos)
    }
  }

  /** Take the text for sending: records history and clears. */
  submit(): string {
    const text = this.text
    if (text.trim() !== '' && this.history[this.history.length - 1] !== text) this.history.push(text)
    this.chars = []
    this.pos = 0
    this.browsing = -1
    this.undoStack = []
    this.redoStack = []
    this.lastEditKind = 'none'
    return text
  }

  /** Up a visual row, or on the first row back through history. Returns whether anything changed. */
  up(width: number): boolean {
    const { cells, cursor } = this.measure(width)
    if (cursor.y > 0) {
      this.pos = this.nearest(cells, cursor.y - 1, cursor.x)
      // Inside an atom going up: to its start, so the next ↑ goes on up (its end may be on the row left).
      const atom = this.atomWhere((start, end) => start < this.pos && this.pos < end)
      if (atom !== null) this.pos = atom.start
      this.lastEditKind = 'none'
      return true
    }
    if (this.history.length === 0) return false
    if (this.browsing === -1) { this.draft = this.text; this.browsing = this.history.length }
    if (this.browsing === 0) return false
    this.browsing--
    this.set(this.history[this.browsing])
    return true
  }

  /** Down a visual row, or forward through history toward the draft. */
  down(width: number): boolean {
    const { cells, cursor, rows } = this.measure(width)
    if (cursor.y < rows.length - 1) { this.pos = this.nearest(cells, cursor.y + 1, cursor.x); this.outOfAtom(); this.lastEditKind = 'none'; return true }
    if (this.browsing === -1) return false
    this.browsing++
    if (this.browsing >= this.history.length) { this.browsing = -1; this.set(this.draft) } else this.set(this.history[this.browsing])
    return true
  }

  /** A click: the position on visual row `row` (the last one when below it) closest to column `x`. */
  place(width: number, row: number, x: number, before = false): void {
    const { cells, rows } = this.measure(width)
    this.pos = this.nearest(cells, Math.max(0, Math.min(row, rows.length - 1)), x)
    this.outOfAtom(before)
    this.lastEditKind = 'none'
  }

  /**
   * Where a selection's end at column `x` of visual row `row` falls, the cursor unmoved: where a click lands, except
   * past the last character of a row that wraps, where it is after that character (the cursor can be there only on
   * the next row).
   */
  positionAt(width: number, row: number, x: number): number {
    const { cells, rows } = this.measure(width)
    const r = Math.max(0, Math.min(row, rows.length - 1))
    const at = this.nearest(cells, r, x)
    const g = this.chars[at]
    return g !== undefined && g !== '\n' && cells[at + 1]?.y === r + 1 && x >= cells[at].x + graphemeWidth(g) ? at + 1 : at
  }

  /** A selection between two positions, widened to take whole any atom it cuts. */
  widen(a: number, b: number): { from: number; to: number } {
    const cut = (p: number) => this.atomWhere((start, end) => start < p && p < end)
    const from = Math.max(0, Math.min(a, b)), to = Math.min(this.chars.length, Math.max(a, b))
    return { from: cut(from)?.start ?? from, to: cut(to)?.end ?? to }
  }

  /** The text between two positions. */
  slice(from: number, to: number): string {
    return this.chars.slice(from, to).join('')
  }

  /** The cells the text between two positions is drawn in: row, column and width of each (a line break has none). */
  spans(width: number, from: number, to: number): Array<{ x: number; y: number; w: number }> {
    const { cells } = this.measure(width)
    const out: Array<{ x: number; y: number; w: number }> = []
    for (let i = from; i < to && i < this.chars.length; i++) {
      if (this.chars[i] !== '\n') out.push({ x: cells[i].x, y: cells[i].y, w: graphemeWidth(this.chars[i]) })
    }
    return out
  }

  layout(width: number): EditorLayout {
    const { rows, cursor } = this.measure(width)
    return { rows, cursor }
  }

  /** Every cursor position's cell, the rows' text, and the cursor. */
  private measure(width: number): { cells: Array<{ x: number; y: number }>; rows: string[]; cursor: { x: number; y: number } } {
    const max = Math.max(1, width)
    const cells: Array<{ x: number; y: number }> = []
    const rows: string[] = ['']
    let x = 0
    let y = 0
    for (const g of this.chars) {
      if (g === '\n') {
        cells.push({ x, y })
        y++; x = 0; rows.push('')
        continue
      }
      const w = graphemeWidth(g)
      if (x + w > max) { y++; x = 0; rows.push('') }
      cells.push({ x, y })
      rows[y] += g
      x += w
    }
    // The position after the last character; a full last row puts it at the start of the next.
    if (x >= max) { y++; x = 0; rows.push('') }
    cells.push({ x, y })
    return { cells, rows, cursor: cells[this.pos] }
  }

  /** The position on `row` closest to column `x` without passing it. */
  private nearest(cells: Array<{ x: number; y: number }>, row: number, x: number): number {
    let best = -1
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].y !== row) continue
      if (best === -1 || cells[i].x <= x) best = i
      if (cells[i].x >= x) break
    }
    return best === -1 ? this.pos : best
  }
}
