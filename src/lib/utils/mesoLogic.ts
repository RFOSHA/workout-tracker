import type { SupabaseClient } from '@supabase/supabase-js';

// An "extra" workout is one added on top of the planned schedule for a week (e.g. a bonus
// arm day in a PPL meso). It lives in its week with a day_number past the meso's days_per_week,
// so it never collides with a planned slot and needs no extra column.
export function isExtraWorkout(w: { day_number: number }, daysPerWeek: number) {
    return w.day_number > daysPerWeek;
}

// Convert flat workout list to 2D Calendar Grid (planned slots only)
export function buildCalendarGrid(workouts: any[], durationWeeks: number, daysPerWeek: number) {
    const grid = Array.from({ length: durationWeeks }, () => Array(daysPerWeek).fill(null));
    workouts.forEach(w => {
        if (isExtraWorkout(w, daysPerWeek)) return;
        const wIndex = w.week_number - 1;
        const dIndex = w.day_number - 1;
        if (grid[wIndex]) grid[wIndex][dIndex] = w;
    });
    return grid;
}

// Extra workouts grouped by week index (0-based), in the order they were added
export function buildExtraWorkouts(workouts: any[], durationWeeks: number, daysPerWeek: number) {
    const extras: any[][] = Array.from({ length: durationWeeks }, () => []);
    workouts
        .filter(w => isExtraWorkout(w, daysPerWeek))
        .sort((a, b) => a.day_number - b.day_number)
        .forEach(w => extras[w.week_number - 1]?.push(w));
    return extras;
}

// Adds an empty workout to a week of the meso. Exercises get added while training.
export async function addExtraWorkout(
    supabase: SupabaseClient,
    meso: { id: string; user_id?: string; start_date: string; days_per_week: number },
    weekNumber: number,
    name: string
) {
    const { data: weekWorkouts, error: fetchError } = await supabase
        .from('workouts')
        .select('day_number')
        .eq('mesocycle_id', meso.id)
        .eq('week_number', weekNumber);
    if (fetchError) throw fetchError;

    const maxDay = Math.max(meso.days_per_week, ...(weekWorkouts ?? []).map(w => w.day_number));

    // Schedule it for today if today falls in this week, otherwise the week's first day
    const weekStart = new Date(meso.start_date + 'T00:00:00');
    weekStart.setDate(weekStart.getDate() + (weekNumber - 1) * meso.days_per_week);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + meso.days_per_week - 1);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const scheduled = today >= weekStart && today <= weekEnd ? today : weekStart;
    const pad = (n: number) => String(n).padStart(2, '0');
    const scheduledDate = `${scheduled.getFullYear()}-${pad(scheduled.getMonth() + 1)}-${pad(scheduled.getDate())}`;

    let userId = meso.user_id;
    if (!userId) {
        const { data: { user } } = await supabase.auth.getUser();
        userId = user?.id;
    }

    const { data, error } = await supabase
        .from('workouts')
        .insert({
            mesocycle_id: meso.id,
            user_id: userId,
            name,
            scheduled_date: scheduledDate,
            week_number: weekNumber,
            day_number: maxDay + 1,
            completed: false
        })
        .select()
        .single();
    if (error) throw error;
    return data;
}

export async function deleteWorkout(supabase: SupabaseClient, workoutId: string) {
    const { error: exError } = await supabase.from('workout_exercises').delete().eq('workout_id', workoutId);
    if (exError) throw exError;
    const { error } = await supabase.from('workouts').delete().eq('id', workoutId);
    if (error) throw error;
}

// Complex logic to update future workouts from the template
// export async function updateFutureWorkouts(
//     supabase: SupabaseClient, 
//     mesoId: string, 
//     templates: Record<string, any[]>
// ) {
//     // 1. Find all future incomplete workouts
//     const { data: workouts } = await supabase
//         .from('workouts')
//         .select('id, name')
//         .eq('mesocycle_id', mesoId)
//         .eq('completed', false);

//     if (!workouts?.length) return;

//     // 2. Iterate templates (e.g., "Push", "Pull")
//     for (const [typeName, exercises] of Object.entries(templates)) {
//         const targetIds = workouts.filter(w => w.name === typeName).map(w => w.id);
        
//         if (targetIds.length > 0) {
//             // Delete existing exercises for these days
//             await supabase.from('workout_exercises').delete().in('workout_id', targetIds);

//             // Prepare bulk insert
//             const payloads: any[] = [];
//             targetIds.forEach(wid => {
//                 exercises.forEach((ex, i) => {
//                     const setResults = Array(ex.startSets).fill({ 
//                         weight: null, reps: null, 
//                         dropsets: ex.isDropset ? [{ weight: null, reps: null }] : [] 
//                     });

//                     payloads.push({
//                         workout_id: wid,
//                         exercise_name: ex.name,
//                         target_sets: ex.startSets,
//                         set_results: setResults,
//                         sort_order: i
//                     });
//                 });
//             });

//             if (payloads.length > 0) {
//                 await supabase.from('workout_exercises').insert(payloads);
//             }
//         }
//     }
// }

export async function updateFutureWorkouts(
    supabase: SupabaseClient, 
    mesoId: string, 
    templates: Record<string, { remainingWorkouts: any[], exercises: any[] }>
) {
    // 1. Find all future incomplete workouts (extra workouts aren't part of the plan, leave them alone)
    const [{ data: meso }, { data: allIncomplete }] = await Promise.all([
        supabase.from('mesocycles').select('days_per_week').eq('id', mesoId).single(),
        supabase.from('workouts').select('id, day_number').eq('mesocycle_id', mesoId).eq('completed', false)
    ]);
    const workouts = meso
        ? (allIncomplete ?? []).filter(w => !isExtraWorkout(w, meso.days_per_week))
        : allIncomplete;

    if (!workouts?.length) return;

    // 2. Delete ALL future exercises so we can cleanly replace them
    const allTargetIds = workouts.map(w => w.id);
    await supabase.from('workout_exercises').delete().in('workout_id', allTargetIds);

    const payloads: any[] = [];
    
    // 3. Rebuild exactly what the user laid out
    for (const [typeName, template] of Object.entries(templates)) {
        
        // Loop over the remaining workouts for this specific template type
        template.remainingWorkouts.forEach((rw: any, wIdx: number) => {
            
            // Safety check: ensure this workout id is actually in our incomplete list
            if (allTargetIds.includes(rw.id)) {
                
                template.exercises.forEach((ex: any, i: number) => {
                    // Pull the exact sets the user typed in for THIS specific week
                    const targetSets = ex.manualSets[wIdx] || 3; 
                    
                    const setResults = Array(targetSets).fill({ 
                        weight: null, reps: null, 
                        dropsets: ex.isDropset ? [{ weight: null, reps: null }] : [] 
                    });

                    payloads.push({
                        workout_id: rw.id,
                        exercise_name: ex.name,
                        target_sets: targetSets,
                        set_results: setResults,
                        sort_order: i
                    });
                });
            }
        });
    }

    if (payloads.length > 0) {
        await supabase.from('workout_exercises').insert(payloads);
    }
}