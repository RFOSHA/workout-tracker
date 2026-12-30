// Shared sanitizing/validation for AI-proposed mesocycle plans. Used by the
// /api/generate-meso endpoint (to auto-repair plans that break user constraints)
// and by the client right before the plan is written to the database, so a
// slightly malformed AI response can never crash createMesocyclePlan.

export interface PlanConstraints {
    /** Exercises the user explicitly wants kept (must appear somewhere in the plan). */
    keepExercises?: string[];
    /** Exercises the user explicitly wants removed (must not appear). */
    dropExercises?: string[];
    /** Exercises the user wants swapped for something else (must not appear). */
    swapExercises?: string[];
    /** Required number of lifting days per microcycle. */
    liftingDays?: number;
    /** Required number of non-deload weeks. */
    totalCycles?: number;
    /** Whether a deload week is required (true) or forbidden (false). */
    deload?: boolean;
    /** Max exercises allowed in any single session. */
    maxExercisesPerSession?: number;
}

const clampInt = (v: any, min: number, max: number, fallback: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Coerce an AI-proposed plan into a shape createMesocyclePlan can always handle:
 * - schedule has exactly microcycleDays entries, dayIndex 1..N
 * - config counts are derived from the schedule (never trusted from the model)
 * - every lift day's workoutName has an exercise list, and vice versa
 * - set counts are clamped, manualSets padded, deload weeks filled in
 */
export function sanitizePlan(raw: any) {
    const plan = structuredClone(raw ?? {});
    plan.config = plan.config ?? {};
    plan.exercisesPerType = plan.exercisesPerType ?? {};

    // ── Schedule ────────────────────────────────────────────────
    const rawDays: any[] = (Array.isArray(plan.schedule) ? plan.schedule : []).filter(Boolean);
    if (rawDays.length === 0) throw new Error('The suggested plan had no schedule.');

    // Microcycle length: honor the declared length / highest dayIndex, padding gaps with rest days
    const maxIdx = Math.max(0, ...rawDays.map(d => Number(d.dayIndex) || 0));
    const length = Math.min(10, Math.max(rawDays.length, maxIdx, clampInt(plan.config.microcycleDays, 1, 10, 0)));
    const slots: any[] = Array(length).fill(null);
    const overflow: any[] = [];
    for (const d of rawDays) {
        const idx = Math.round(Number(d.dayIndex)) - 1;
        if (idx >= 0 && idx < length && !slots[idx]) slots[idx] = d;
        else overflow.push(d);
    }
    for (const d of overflow) {
        const free = slots.findIndex(s => !s);
        if (free === -1) break;
        slots[free] = d;
    }
    let schedule: any[] = slots.map((d, i) => {
        const name = typeof d?.workoutName === 'string' ? d.workoutName.trim() : '';
        return d?.type === 'lift' && name
            ? { dayIndex: i + 1, type: 'lift', workoutName: name }
            : { dayIndex: i + 1, type: 'rest' };
    });

    // Exercise lists keyed by trimmed workout name
    const exercisesPerType: Record<string, any[]> = {};
    for (const [key, exs] of Object.entries(plan.exercisesPerType)) {
        if (!Array.isArray(exs)) continue;
        exercisesPerType[key.trim()] = exs;
    }

    // Lift days pointing at a workout with no exercises become rest days
    schedule = schedule.map(d =>
        d.type === 'lift' && !(exercisesPerType[d.workoutName]?.length)
            ? { dayIndex: d.dayIndex, type: 'rest' }
            : d
    );
    const liftNames = new Set(schedule.filter(d => d.type === 'lift').map(d => d.workoutName));
    if (liftNames.size === 0) throw new Error('The suggested plan had no lifting days.');

    // Drop exercise lists that no day uses
    for (const key of Object.keys(exercisesPerType)) {
        if (!liftNames.has(key)) delete exercisesPerType[key];
    }

    const totalCycles = clampInt(plan.config.totalCycles, 1, 12, 6);

    // ── Exercises ───────────────────────────────────────────────
    for (const [key, exs] of Object.entries(exercisesPerType)) {
        exercisesPerType[key] = exs
            .filter(ex => ex && typeof ex.name === 'string' && ex.name.trim())
            .map(ex => {
                let startSets = clampInt(ex.startSets, 1, 10, 3);
                let endSets = Math.max(startSets, clampInt(ex.endSets, 1, 10, startSets));
                let progressionType = ex.progressionType === 'manual' ? 'manual' : 'linear';
                let manualSets: number[] = [];
                if (progressionType === 'manual') {
                    const src = Array.isArray(ex.manualSets) ? ex.manualSets : [];
                    if (src.length === 0) {
                        progressionType = 'linear';
                    } else {
                        // Pad/truncate to totalCycles, carrying the last value forward
                        for (let w = 0; w < totalCycles; w++) {
                            manualSets.push(clampInt(src[Math.min(w, src.length - 1)], 1, 10, startSets));
                        }
                        // Keep start/end consistent with the explicit weekly sets (used for display)
                        startSets = manualSets[0];
                        endSets = Math.max(startSets, manualSets[manualSets.length - 1]);
                    }
                }
                const startWeight = Number(ex.startWeight);
                const startReps = Number(ex.startReps);
                const supersetGroup = Number(ex.supersetGroup);
                return {
                    name: ex.name.trim(),
                    startSets,
                    endSets,
                    isDropset: !!ex.isDropset,
                    progressionType,
                    manualSets,
                    ...(startWeight > 0 ? { startWeight: Math.round(startWeight * 2) / 2 } : {}),
                    ...(startWeight > 0 && startReps > 0 ? { startReps: Math.round(startReps) } : {}),
                    ...(supersetGroup > 0 ? { supersetGroup: Math.round(supersetGroup) } : {}),
                    ...(typeof ex.muscleGroup === 'string' && ex.muscleGroup ? { muscleGroup: ex.muscleGroup } : {}),
                    ...(typeof ex.repRange === 'string' && ex.repRange ? { repRange: ex.repRange } : {}),
                    ...(Array.isArray(ex.equipment) ? { equipment: ex.equipment } : {})
                };
            });
    }

    // ── Config (derived, not trusted) ───────────────────────────
    const liftingDays = schedule.filter(d => d.type === 'lift').length;
    plan.config = {
        ...plan.config,
        mesoName: (typeof plan.config.mesoName === 'string' && plan.config.mesoName.trim()) || 'Next Block',
        microcycleDays: schedule.length,
        liftingDays,
        restDays: schedule.length - liftingDays,
        workoutTypes: liftNames.size,
        totalCycles
    };

    // ── Deload ──────────────────────────────────────────────────
    const dc = plan.deloadConfig ?? {};
    const enabled = !!dc.enabled;
    const duration = clampInt(dc.duration, 1, 2, 1);
    const weeks: any[][] = [];
    if (enabled) {
        for (let w = 0; w < duration; w++) {
            const src: any[] = Array.isArray(dc.weeks?.[w]) ? dc.weeks[w] : (Array.isArray(dc.weeks?.[0]) ? dc.weeks[0] : []);
            weeks.push(schedule.filter(d => d.type === 'lift').map(d => {
                const match = src.find(s => s?.dayIndex === d.dayIndex) ?? src.find(s => s?.workoutName === d.workoutName) ?? {};
                return {
                    dayIndex: d.dayIndex,
                    workoutName: d.workoutName,
                    reduceSets: clampInt(match.reduceSets, 0, 100, 50),
                    reduceWeight: clampInt(match.reduceWeight, 0, 50, 10),
                    reduceReps: clampInt(match.reduceReps, 0, 50, 0)
                };
            }));
        }
    }
    plan.deloadConfig = { enabled, duration, weeks };

    plan.schedule = schedule;
    plan.exercisesPerType = exercisesPerType;
    return plan;
}

/** Returns human-readable descriptions of every constraint the plan breaks (empty = OK). */
export function findConstraintViolations(plan: any, c: PlanConstraints | undefined | null): string[] {
    if (!c) return [];
    const out: string[] = [];
    const allNames = new Set<string>();
    for (const exs of Object.values(plan.exercisesPerType ?? {}) as any[][]) {
        for (const ex of exs) allNames.add(norm(ex.name));
    }

    const missingKeeps = (c.keepExercises ?? []).filter(n => !allNames.has(norm(n)));
    if (missingKeeps.length) out.push(`These exercises must stay in the plan but are missing: ${missingKeeps.join(', ')}.`);

    const presentDrops = (c.dropExercises ?? []).filter(n => allNames.has(norm(n)));
    if (presentDrops.length) out.push(`These exercises must be removed but are still in the plan: ${presentDrops.join(', ')}.`);

    const presentSwaps = (c.swapExercises ?? []).filter(n => allNames.has(norm(n)));
    if (presentSwaps.length) out.push(`These exercises must be replaced with a different exercise for the same muscle, but are still in the plan: ${presentSwaps.join(', ')}.`);

    if (c.liftingDays != null && plan.config?.liftingDays !== c.liftingDays) {
        out.push(`The plan must have exactly ${c.liftingDays} lifting days per week (it has ${plan.config?.liftingDays}).`);
    }
    if (c.totalCycles != null && plan.config?.totalCycles !== c.totalCycles) {
        out.push(`The plan must have exactly ${c.totalCycles} training weeks before any deload (totalCycles is ${plan.config?.totalCycles}).`);
    }
    if (c.deload != null && !!plan.deloadConfig?.enabled !== c.deload) {
        out.push(c.deload ? 'The plan must include a deload week.' : 'The plan must NOT include a deload week.');
    }
    if (c.maxExercisesPerSession != null) {
        const over = Object.entries(plan.exercisesPerType ?? {})
            .filter(([, exs]) => (exs as any[]).length > c.maxExercisesPerSession!)
            .map(([k, exs]) => `${k} (${(exs as any[]).length})`);
        if (over.length) out.push(`No session may have more than ${c.maxExercisesPerSession} exercises; too many in: ${over.join(', ')}.`);
    }
    return out;
}
