// The phases of a workflow plan. The planner names them (Audit, Implement, Test, ...); orc adds
// its own Plan before them and Verify after them. Kept apart from engine.js so the launch
// dialog can use it too.

export const DEFAULT_PHASE = { title: 'Execute', detail: 'each step goes to the agent best suited for it' };

// The phases of a plan, in order. A plan without them (an older saved run, a direct turn) has one.
export const phasesOf = (plan) => (plan?.phases?.length ? plan.phases : [DEFAULT_PHASE]);

// The phase a step belongs to; a step that names none (or one that is not in the plan) is in the first.
export const phaseOf = (plan, s) => {
  const ph = phasesOf(plan);
  return ph.some((p) => p.title === s.phase) ? s.phase : ph[0].title;
};
