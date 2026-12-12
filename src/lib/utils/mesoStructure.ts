import type { SupabaseClient } from '@supabase/supabase-js';

export interface ReconstructedExercise {
    name: string;
    startSets: number;
    endSets: number;
    isDropset: boolean;
    progressionType: 'linear';
    manualSets: number[];
    supersetGroup?: number;
    startWeight?: number;
    startReps?: number;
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
}

function stripDeload(name: string): string {
    return name.replace(/\s*\(Deload\)\s*$/, '');
}

// Rebuilds a wizard-shaped plan (config/schedule/exercisesPerType) from a completed
// mesocycle's actual workouts, so the user has a real starting point to tweak instead
// of building from scratch. Set counts are derived from week 1 (start) vs. the last
// non-deload week (end); deload weeks themselves are excluded from the template.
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
        .select('exercise_name, target_sets, workout_id, config, set_results')
        .in('workout_id', workouts.map(w => w.id));

    const microcycleDays = meso.days_per_week;
    const hadDeload = workouts.some(w => w.name.includes('(Deload)'));
    const nonDeloadWorkouts = workouts.filter(w => !w.name.includes('(Deload)'));
    if (!nonDeloadWorkouts.length) return null;

    const lastLiftWeek = Math.max(...nonDeloadWorkouts.map(w => w.week_number));
    const week1ByDay = new Map(
        nonDeloadWorkouts.filter(w => w.week_number === 1).map(w => [w.day_number, w])
    );

    const schedule: { dayIndex: number; type: 'rest' | 'lift'; workoutName?: string }[] = [];
    for (let d = 1; d <= microcycleDays; d++) {
        const w = week1ByDay.get(d);
        schedule.push(w
            ? { dayIndex: d, type: 'lift', workoutName: stripDeload(w.name) }
            : { dayIndex: d, type: 'rest' });
    }

    const liftDays = schedule.filter(d => d.type === 'lift');
    const workoutTypeNames = [...new Set(liftDays.map(d => d.workoutName as string))];

    const exercisesPerType: Record<string, ReconstructedExercise[]> = {};

    for (const typeName of workoutTypeNames) {
        const typeWorkouts = nonDeloadWorkouts.filter(w => stripDeload(w.name) === typeName);
        const firstWeekWorkout = typeWorkouts.find(w => w.week_number === 1);
        const lastWeekWorkout = typeWorkouts.find(w => w.week_number === lastLiftWeek) ?? firstWeekWorkout;

        const firstExs = exercises?.filter(e => e.workout_id === firstWeekWorkout?.id) ?? [];
        const lastExs = exercises?.filter(e => e.workout_id === lastWeekWorkout?.id) ?? [];
        const lastByName = new Map(lastExs.map(e => [e.exercise_name, e]));

        exercisesPerType[typeName] = firstExs.map(e => {
            const last = lastByName.get(e.exercise_name);
            const cfg = (e.config ?? {}) as any;
            const isDropset = Array.isArray(e.set_results) &&
                e.set_results.some((s: any) => Array.isArray(s.dropsets) && s.dropsets.length > 0);

            return {
                name: e.exercise_name,
                startSets: e.target_sets ?? 3,
                endSets: last?.target_sets ?? e.target_sets ?? 5,
                isDropset,
                progressionType: 'linear',
                manualSets: [],
                supersetGroup: cfg.superset_group
            };
        });
    }

    return {
        config: {
            microcycleDays,
            liftingDays: liftDays.length,
            restDays: microcycleDays - liftDays.length,
            workoutTypes: workoutTypeNames.length,
            totalCycles: lastLiftWeek
        },
        schedule,
        exercisesPerType,
        hadDeload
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
