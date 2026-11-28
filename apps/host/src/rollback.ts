import { describeError } from "./cli";

/**
 * Undo steps for setup, run newest first. A failing undo is reported and the rest still run. An
 * undo that resolves to `false` found nothing to undo and is not listed as undone.
 */
export class Rollback {
  private steps: { name: string; undo: () => Promise<void | boolean> }[] = [];

  add(name: string, undo: () => Promise<void | boolean>): void {
    this.steps.push({ name, undo });
  }

  /** Returns the names that were undone, newest first. */
  async run(report: (msg: string) => void): Promise<string[]> {
    const undone: string[] = [];
    for (const s of [...this.steps].reverse()) {
      try {
        if ((await s.undo()) !== false) undone.push(s.name);
      } catch (e) {
        report(`could not undo ${s.name}: ${describeError(e)}`);
      }
    }
    this.steps = [];
    return undone;
  }
}
