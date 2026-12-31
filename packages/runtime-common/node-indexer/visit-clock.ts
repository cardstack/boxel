// What a Node index visit waits on or works at. Phases nest: evaluating a
// formula reads linked cards, and reading a linked card looks up its
// definition.
const phases = ['definitions', 'links', 'evaluation'] as const;

export type VisitPhase = (typeof phases)[number];

// Splits the wall time of a visit among its phases, so that no moment is
// counted twice however the work nests or overlaps. A moment in which several
// phases are under way belongs to the first of them in `phases`: the innermost.
export class VisitClock {
  #active: Record<VisitPhase, number> = none();
  #spent: Record<VisitPhase, number> = none();
  #countedTo = performance.now();

  async measure<T>(phase: VisitPhase, work: () => Promise<T>): Promise<T> {
    this.#count();
    this.#active[phase]++;
    try {
      return await work();
    } finally {
      this.#count();
      this.#active[phase]--;
    }
  }

  // The milliseconds spent in each phase since the last call.
  take(): Record<VisitPhase, number> {
    this.#count();
    let spent = this.#spent;
    this.#spent = none();
    return spent;
  }

  #count() {
    let now = performance.now();
    let phase = phases.find((phase) => this.#active[phase] > 0);
    if (phase) {
      this.#spent[phase] += now - this.#countedTo;
    }
    this.#countedTo = now;
  }
}

function none(): Record<VisitPhase, number> {
  return { definitions: 0, links: 0, evaluation: 0 };
}
