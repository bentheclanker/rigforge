/** Snapshot undo stack: each entry is a serialised scene (textures by reference). */
export class History {
  private undoStack: { label: string; state: string }[] = [];
  private redoStack: { label: string; state: string }[] = [];
  private pending: string | null = null;
  constructor(private capture: () => string, private restore: (s: string) => void, private limit = 60) {}

  /** Call before a change. */
  begin() {
    if (this.pending === null) this.pending = this.capture();
  }
  /** Call after a change; records the state captured by begin(). */
  commit(label: string) {
    if (this.pending === null) return;
    const before = this.pending;
    this.pending = null;
    if (before === this.capture()) return;
    this.undoStack.push({ label, state: before });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
  }
  cancel() {
    this.pending = null;
  }
  /** Convenience: wraps a synchronous change. */
  run<T>(label: string, fn: () => T): T {
    this.begin();
    try {
      return fn();
    } finally {
      this.commit(label);
    }
  }
  undo(): string | null {
    const e = this.undoStack.pop();
    if (!e) return null;
    this.redoStack.push({ label: e.label, state: this.capture() });
    this.restore(e.state);
    return e.label;
  }
  redo(): string | null {
    const e = this.redoStack.pop();
    if (!e) return null;
    this.undoStack.push({ label: e.label, state: this.capture() });
    this.restore(e.state);
    return e.label;
  }
  clear() {
    this.undoStack = [];
    this.redoStack = [];
    this.pending = null;
  }
  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
}
