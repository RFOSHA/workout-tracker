// --- CREATION ACTIONS ---
import type { SupabaseClient } from '@supabase/supabase-js';

export function addDays(dateStr: string, days: number) {
    const result = new Date(dateStr);
    result.setDate(result.getDate() + days);
    return result.toISOString().split('T')[0];
}

/**
 * Adds any exercise used in the plan that isn't in the user's library yet, so recap
 * muscle-group stats work for it. Uses ex.muscleGroup when known (AI plans supply it).
 */
export async function ensureLibraryExercises(
    supabase: SupabaseClient,
    userId: string,
    exercisesPerType: Record<string, any[]>,
    knownNames: Iterable<string>
) {
    const known = new Set([...knownNames].map(n => n.toLowerCase()));
    const missing = new Map<string, string>();
    for (const exs of Object.values(exercisesPerType)) {
        for (const ex of exs) {
            if (!ex?.name || known.has(ex.name.toLowerCase()) || missing.has(ex.name)) continue;
            missing.set(ex.name, ex.muscleGroup || 'Other');
        }
    }
    if (missing.size === 0) return;
    const { error } = await supabase
        .from('exercise_library')
        .insert([...missing].map(([name, muscle_group]) => ({ name, muscle_group, user_id: userId })));
    if (error) console.warn('Could not add new exercises to library', error);
}

export async function createMesocyclePlan(
    supabase: SupabaseClient,
    userId: string,
    config: any,
    schedule: any[],
    deloadConfig: any,
    exercisesPerType: Record<string, any[]>
) {
    const totalWeeks = config.totalCycles + (deloadConfig.enabled ? deloadConfig.duration : 0);

    // 1. Create Mesocycle
    const { data: mesoData, error: mesoError } = await supabase
        .from('mesocycles')
        .insert({
            user_id: userId,
            name: config.mesoName,
            start_date: config.startDate,
            end_date: addDays(config.startDate, (config.microcycleDays * totalWeeks) - 1),
            days_per_week: config.microcycleDays,
            total_weeks: totalWeeks,
            duration_weeks: totalWeeks
        })
        .select()
        .single();

    if (mesoError) throw mesoError;
    const mesoId = mesoData.id;

    let workoutsPayload = [];
    let workoutMeta: any[] = [];
    let runningDate = new Date(config.startDate);

    // 2. Build Workouts (Standard Cycles)
    for (let cycle = 1; cycle <= config.totalCycles; cycle++) {
        const totalSteps = Math.max(config.totalCycles - 1, 1);
        const progress = (cycle - 1) / totalSteps; 

        for (let day = 0; day < config.microcycleDays; day++) {
            const dayPlan = schedule[day];
            if (dayPlan?.type === 'lift' && dayPlan.workoutName) {
                workoutsPayload.push({
                    mesocycle_id: mesoId,
                    user_id: userId,
                    name: dayPlan.workoutName,
                    scheduled_date: runningDate.toISOString().split('T')[0],
                    week_number: cycle,
                    day_number: day + 1,
                    completed: false,
                });
                workoutMeta.push({
                    templateName: dayPlan.workoutName,
                    progress: progress,
                    isDeload: false,
                    weekNumber: cycle
                });
            }
            runningDate.setDate(runningDate.getDate() + 1);
        }
    }

    // 3. Build Workouts (Deload Cycles)
    if (deloadConfig.enabled) {
        for (let d = 0; d < deloadConfig.duration; d++) {
            const currentWeek = config.totalCycles + d + 1;
            // Fall back to the first deload week's settings (or defaults) if this week wasn't configured
            const weekSettings: any[] = deloadConfig.weeks?.[d] ?? deloadConfig.weeks?.[0] ?? [];

            for (let day = 0; day < config.microcycleDays; day++) {
                const dayPlan = schedule[day];
                if (dayPlan?.type === 'lift' && dayPlan.workoutName) {
                    const daySettings = weekSettings.find((s: any) => s.dayIndex === dayPlan.dayIndex)
                        ?? { reduceSets: 50, reduceWeight: 10, reduceReps: 0 };
                    workoutsPayload.push({
                        mesocycle_id: mesoId,
                        user_id: userId,
                        name: dayPlan.workoutName + " (Deload)",
                        scheduled_date: runningDate.toISOString().split('T')[0],
                        week_number: currentWeek,
                        day_number: day + 1,
                        completed: false,
                    });
                    workoutMeta.push({
                        templateName: dayPlan.workoutName,
                        progress: 0, 
                        isDeload: true,
                        deloadSettings: daySettings,
                        weekNumber: currentWeek
                    });
                }
                runningDate.setDate(runningDate.getDate() + 1);
            }
        }
    }

    const { data: createdWorkouts, error: workoutError } = await supabase.from('workouts').insert(workoutsPayload).select('id');
    if (workoutError) throw workoutError;

    let allExercisesToInsert: any[] = [];

    // 4. Build Exercises
    createdWorkouts.forEach((workout: any, index: number) => {
        const meta = workoutMeta[index];
        const template = exercisesPerType[meta.templateName];

        if (template && template.length > 0) {
            template.forEach((ex: any, exIndex: number) => {
                let calculatedSets;
                let noteData = null;
                let configData = {};

                if (meta.isDeload && meta.deloadSettings) {
                    const s = meta.deloadSettings;
                    let baseSets = ex.endSets;
                    if (ex.progressionType === 'manual' && ex.manualSets && ex.manualSets.length > 0) {
                        // If manual, base the deload off their final lifting week
                        baseSets = ex.manualSets[ex.manualSets.length - 1];
                    }

                    if (s.reduceSets > 0) {
                        const reductionMultiplier = (100 - s.reduceSets) / 100;
                        calculatedSets = Math.max(1, Math.round(baseSets * reductionMultiplier));
                    } else {
                        calculatedSets = ex.startSets;
                    }

                    let noteParts = [];
                    if (s.reduceWeight > 0) noteParts.push(`Weight -${s.reduceWeight}%`);
                    if (s.reduceReps > 0) noteParts.push(`Reps -${s.reduceReps}%`);
                    if (noteParts.length > 0) {
                        noteData = { text: `📉 DELOAD TARGETS:\n• ${noteParts.join('\n• ')}`, date: Date.now() };
                    }
                    configData = { deload: { reduceWeightPercent: s.reduceWeight, reduceRepsPercent: s.reduceReps } };

                } else {
                    if (ex.progressionType === 'manual' && ex.manualSets) {
                        // Manual Mode: Pull directly from their array (adjust for 0-index)
                        calculatedSets = ex.manualSets[meta.weekNumber - 1] ?? ex.manualSets[ex.manualSets.length - 1] ?? ex.startSets;
                    } else {
                        // Auto Linear Mode
                        const setDiff = ex.endSets - ex.startSets;
                        calculatedSets = Math.round(ex.startSets + (setDiff * meta.progress));
                    }
                }

                // Carry superset group into DB config so the workout page can group visually
                if (ex.supersetGroup) {
                    configData = { ...configData, superset_group: ex.supersetGroup };
                }

                // The workout page uses the rep range to decide when to add weight
                if (ex.repRange) configData = { ...configData, rep_range: ex.repRange };

                const initialDropsets = ex.isDropset ? [{ weight: null, reps: null }] : [];

                // Pre-fill Week 1's suggested starting weight/reps, if provided (AI or manual "next plan" flows).
                const useStartingStats = meta.weekNumber === 1 && !meta.isDeload && ex.startWeight > 0;
                const initialSet = useStartingStats
                    ? { weight: ex.startWeight, reps: ex.startReps ?? null, dropsets: initialDropsets }
                    : { weight: null, reps: null, dropsets: initialDropsets };

                allExercisesToInsert.push({
                    workout_id: workout.id,
                    exercise_name: ex.name,
                    sort_order: exIndex,
                    target_sets: calculatedSets,
                    notes: noteData,
                    config: configData,
                    set_results: Array(calculatedSets).fill(initialSet)
                });
            });
        }
    });

    if (allExercisesToInsert.length > 0) {
        const { error: exError } = await supabase.from('workout_exercises').insert(allExercisesToInsert);
        if (exError) throw exError;
    }
}