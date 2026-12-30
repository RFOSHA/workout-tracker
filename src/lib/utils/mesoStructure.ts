import type { SupabaseClient } from '@supabase/supabase-js';

export interface ReconstructedExercise {
    name: string;
    startSets: number;
    endSets: number;
    isDropset: boolean;
    progressionType: 'linear' | 'manual';
    manualSets: number[];
    supersetGroup?: number;
    repRange?: string;
    startWeight?: number;
    startReps?: number;
}

export interface DeloadDaySettings {
    dayIndex: number;
    workoutName: string;
    reduceSets: number;
    reduceWeight: number;
    reduceReps: number;
}

export interface ReconstructedMeso {
    config: {
        microcycleDays: number;
        liftingDays: number;
        restDays: number;
        workoutTypes: number;
        totalCycles: number;
    };
    schedule: { dayIndex: number; type: 'rest' | 'lift'; workoutName?: string }[];
    exercisesPerType: Record<string, ReconstructedExercise[]>;
    hadDeload: boolean;
    deloadConfig: { enabled: boolean; duration: number; weeks: DeloadDaySettings[][] };
}

const DELOAD_RE = /\s*\(Deload\)\s*$/;
const stripDeload = (name: string) => name.replace(DELOAD_RE, '');
const isDeloadName = (name: string) => DELOAD_RE.test(name);
// Most common values first, so ties (several values giving identical sets) resolve to the usual setting
const REDUCE_SETS_CANDIDATES = [50, 0, 40, 30, 60, 25, 20, 33, 70, 75, 10, 80, 90, 100, 15, 35, 45, 55, 65, 85, 95, 5];

/** Same per-week set math createMesocyclePlan uses for linear progression. */
export function linearSets(startSets: number, endSets: number, week: number, totalCycles: number) {
    const progress = (week - 1) / Math.max(totalCycles - 1, 1);
    return Math.round(startSets + (endSets - startSets) * progress);
}

/** Week-by-week set counts for an exercise, exactly as createMesocyclePlan would write them. */
export function weeklySets(ex: { startSets: number; endSets: number; progressionType?: string; manualSets?: number[] }, totalCycles: number): number[] {
    const out: number[] = [];
    for (let w = 1; w <= totalCycles; w++) {
        if (ex.progressionType === 'manual' && ex.manualSets?.length) {
            out.push(ex.manualSets[w - 1] ?? ex.manualSets[ex.manualSets.length - 1] ?? ex.startSets);
        } else {
            out.push(linearSets(ex.startSets, ex.endSets, w, totalCycles));
        }
    }
    return out;
}

// Rebuilds a wizard-shaped plan (config/schedule/exercisesPerType/deloadConfig) from a
// completed mesocycle's actual workouts, so re-creating it reproduces the same exercises,
// order, supersets and week-by-week set counts. If the weekly sets follow the app's linear
// formula they're stored as linear; otherwise as a manual per-week progression.
export async function fetchCompletedMesoStructure(
    supabase: SupabaseClient,
    mesoId: string
): Promise<ReconstructedMeso | null> {
    const { data: meso } = await supabase
        .from('mesocycles')
        .select('days_per_week')
        .eq('id', mesoId)
        .single();
    if (!meso) return null;

    const { data: workouts } = await supabase
        .from('workouts')
        .select('id, week_number, day_number, name')
        .eq('mesocycle_id', mesoId);
    if (!workouts?.length) return null;

    const { data: exercises } = await supabase
        .from('workout_exercises')
        .select('id, exercise_name, target_sets, workout_id, config, set_results, sort_order')
        .in('workout_id', workouts.map(w => w.id))
        .order('sort_order', { ascending: true, nullsFirst: false })
        .order('id', { ascending: true });

    const exByWorkout = new Map<string, any[]>();
    for (const e of exercises ?? []) {
        if (!exByWorkout.has(e.workout_id)) exByWorkout.set(e.workout_id, []);
        exByWorkout.get(e.workout_id)!.push(e);
    }

    const microcycleDays = meso.days_per_week;
    // Extra workouts added on top of the plan aren't part of the template
    const planned = workouts.filter(w => w.day_number <= microcycleDays);
    const nonDeload = planned.filter(w => !isDeloadName(w.name));
    const deloadWorkouts = planned.filter(w => isDeloadName(w.name));
    if (!nonDeload.length) return null;

    const totalCycles = Math.max(...nonDeload.map(w => w.week_number));

    // Schedule from week 1
    const week1ByDay = new Map(nonDeload.filter(w => w.week_number === 1).map(w => [w.day_number, w]));
    const schedule: ReconstructedMeso['schedule'] = [];
    for (let d = 1; d <= microcycleDays; d++) {
        const w = week1ByDay.get(d);
        schedule.push(w ? { dayIndex: d, type: 'lift', workoutName: stripDeload(w.name) } : { dayIndex: d, type: 'rest' });
    }
    const liftDays = schedule.filter(d => d.type === 'lift');
    const workoutTypeNames = [...new Set(liftDays.map(d => d.workoutName as string))];

    // First workout of each type in each week (a type can repeat within a week; it shares one template)
    const workoutFor = (typeName: string, week: number) =>
        nonDeload
            .filter(w => w.week_number === week && stripDeload(w.name) === typeName)
            .sort((a, b) => a.day_number - b.day_number)[0];

    const exercisesPerType: Record<string, ReconstructedExercise[]> = {};

    for (const typeName of workoutTypeNames) {
        const firstWorkout = workoutFor(typeName, 1);
        const firstExs = firstWorkout ? exByWorkout.get(firstWorkout.id) ?? [] : [];

        // target_sets per exercise per week
        const perWeek: Map<string, number>[] = [];
        for (let w = 1; w <= totalCycles; w++) {
            const wk = workoutFor(typeName, w);
            perWeek.push(new Map((wk ? exByWorkout.get(wk.id) ?? [] : []).map(e => [e.exercise_name, e.target_sets])));
        }

        exercisesPerType[typeName] = firstExs.map(e => {
            const cfg = (e.config ?? {}) as any;
            const isDropset = Array.isArray(e.set_results) &&
                e.set_results.some((s: any) => Array.isArray(s?.dropsets) && s.dropsets.length > 0);

            // Fill weeks where the exercise is missing with the previous week's value
            const sets: number[] = [];
            for (let w = 0; w < totalCycles; w++) {
                const v = perWeek[w].get(e.exercise_name);
                sets.push(typeof v === 'number' && v > 0 ? v : (sets[w - 1] ?? e.target_sets ?? 3));
            }
            const startSets = sets[0];
            const endSets = sets[sets.length - 1];
            const isLinear = endSets >= startSets &&
                sets.every((s, i) => s === linearSets(startSets, endSets, i + 1, totalCycles));

            return {
                name: e.exercise_name,
                startSets,
                endSets: Math.max(startSets, endSets),
                isDropset,
                progressionType: isLinear ? 'linear' : 'manual',
                manualSets: isLinear ? [] : sets,
                ...(cfg.superset_group ? { supersetGroup: cfg.superset_group } : {}),
                ...(cfg.rep_range ? { repRange: cfg.rep_range } : {})
            } as ReconstructedExercise;
        });
    }

    // ── Deload: reproduce duration and per-day reductions ──
    const deloadWeeks = [...new Set(deloadWorkouts.map(w => w.week_number))].sort((a, b) => a - b);
    const weeks: DeloadDaySettings[][] = deloadWeeks.map(weekNum =>
        liftDays.map(day => {
            const dw = deloadWorkouts.find(w => w.week_number === weekNum && w.day_number === day.dayIndex);
            const dExs = dw ? exByWorkout.get(dw.id) ?? [] : [];
            const template = exercisesPerType[day.workoutName!] ?? [];
            const d = (dExs[0]?.config as any)?.deload ?? {};

            // Infer reduceSets by finding the percentage that reproduces the most deload set counts
            // under createMesocyclePlan's exact rounding (ratios alone are skewed by rounding).
            const pairs = dExs
                .map(de => ({ de, t: template.find(x => x.name === de.exercise_name) }))
                .filter(p => p.t && p.de.target_sets > 0);
            const deloadSetsFor = (t: ReconstructedExercise, r: number) => {
                if (r === 0) return t.startSets;
                const base = t.progressionType === 'manual' && t.manualSets.length ? t.manualSets[t.manualSets.length - 1] : t.endSets;
                return Math.max(1, Math.round(base * (100 - r) / 100));
            };
            let reduceSets = 50, bestMatches = -1;
            for (const r of REDUCE_SETS_CANDIDATES) {
                const matches = pairs.filter(p => deloadSetsFor(p.t!, r) === p.de.target_sets).length;
                if (matches > bestMatches) { bestMatches = matches; reduceSets = r; }
            }

            return {
                dayIndex: day.dayIndex,
                workoutName: day.workoutName!,
                reduceSets,
                reduceWeight: Number(d.reduceWeightPercent) || 0,
                reduceReps: Number(d.reduceRepsPercent) || 0
            };
        })
    );

    return {
        config: {
            microcycleDays,
            liftingDays: liftDays.length,
            restDays: microcycleDays - liftDays.length,
            workoutTypes: workoutTypeNames.length,
            totalCycles
        },
        schedule,
        exercisesPerType,
        hadDeload: deloadWeeks.length > 0,
        deloadConfig: deloadWeeks.length
            ? { enabled: true, duration: Math.min(2, deloadWeeks.length), weeks: weeks.slice(0, 2) }
            : { enabled: false, duration: 1, weeks: [] }
    };
}

// Suggested week-1 starting weight/reps per exercise, based on the heaviest set
// achieved anywhere in the completed meso (recapData.progress[].end).
export function buildStartingSuggestions(
    progress: { name: string; end: { weight: number; reps: number } }[]
): Record<string, { weight: number; reps: number }> {
    const out: Record<string, { weight: number; reps: number }> = {};
    for (const p of progress ?? []) {
        if (p.end?.weight > 0) out[p.name] = { weight: p.end.weight, reps: p.end.reps };
    }
    return out;
}
