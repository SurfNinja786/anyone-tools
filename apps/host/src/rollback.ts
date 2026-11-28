import { describeError } from "./cli";

/** Undo steps for setup, run newest first. A failing undo is reported and the rest still run. */
export class Rollback {
  private steps: { name: string; undo: () => Promise<void> }[] = [];

  add(name: string, undo: () => Promise<void>): void {
    this.steps.push({ name, undo });
  }

  /** Returns the names that were undone, newest first. */
  async run(report: (msg: string) => void): Promise<string[]> {
    const undone: string[] = [];
    for (const s of [...this.steps].reverse()) {
      try {
        await s.undo();
        undone.push(s.name);
      } catch (e) {
        report(`could not undo ${s.name}: ${describeError(e)}`);
      }
    }
    this.steps = [];
    return undone;
  }
}
