// src/lib/utils/workoutLogic.ts
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatRange, parseRepRange, planDeload, planProgression, toLoggedSets, type RepRange, type Session } from './progression';

// 1. Database Helper: past completed sessions of each exercise, newest first
export async function getExerciseHistory(
    supabase: SupabaseClient,
    names: string[],
    workout: { id: string; completed_at?: string | null }
): Promise<Record<string, Session[]>> {
    if (names.length === 0) return {};
    const { data } = await supabase
        .from('workout_exercises')
        .select(`exercise_name, set_results, config, workouts!inner ( completed_at, mesocycle_id )`)
        .in('exercise_name', names)
        .neq('workout_id', workout.id)
        .not('workouts.completed_at', 'is', null)
        .order('id', { ascending: false });

    const history: Record<string, Session[]> = {};
    for (const row of (data ?? []) as any[]) {
        const { completed_at, mesocycle_id } = row.workouts;
        // Reopening an old workout: ignore anything done after it
        if (workout.completed_at && completed_at >= workout.completed_at) continue;
        const sets = toLoggedSets(row.set_results);
        if (!sets.length) continue;
        (history[row.exercise_name] ??= []).push({
            sets,
            completedAt: completed_at,
            mesoId: mesocycle_id ?? null,
            repRange: row.config?.rep_range ?? null,
            isDeload: !!row.config?.deload
        });
    }
    for (const sessions of Object.values(history)) {
        sessions.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    }
    return history;
}

// 3. Database Helper: Get Notes
export async function getMesocycleNotes(supabase: SupabaseClient, names: string[], mesoId: string, currentWorkoutId: string) {
    if (!names.length || !mesoId) return {};
    
    const { data: workoutsInMeso } = await supabase
        .from('workouts')
        .select('id, week_number')
        .eq('mesocycle_id', mesoId)
        .order('week_number', { ascending: true });
    
    if (!workoutsInMeso) return {};
    
    const workoutIdMap = new Map(workoutsInMeso.map(w => [w.id, w.week_number]));
    const ids = workoutsInMeso.map(w => w.id);
    
    const { data: noteRows } = await supabase
        .from('workout_exercises')
        .select('exercise_name, notes, workout_id')
        .in('exercise_name', names)
        .in('workout_id', ids)
        .not('notes', 'is', null);

    const map: Record<string, any[]> = {};
    noteRows?.forEach((row: any) => {
        if (!map[row.exercise_name]) map[row.exercise_name] = [];
        let noteText = "";
        let noteDate = "";
        if (row.notes && typeof row.notes === 'object') {
            noteText = row.notes.text;
            noteDate = row.notes.date;
        }
        if (noteText && row.workout_id !== currentWorkoutId) { 
             map[row.exercise_name].push({
                week: workoutIdMap.get(row.workout_id),
                text: noteText,
                date: noteDate
             });
        }
    });
    
    for (const key in map) { 
        map[key].sort((a, b) => (a.date || 0) - (b.date || 0)); 
    }
    return map;
}

function formatRangeLabel(repRange: string | null, progression: { range: RepRange } | null) {
    const range = parseRepRange(repRange) ?? progression?.range;
    return range ? formatRange(range) : null;
}

// 4. Main Function: Orchestrate Data Loading
// With smartTargets off, sets show last time's numbers for reference instead of a target.
// Deload weeks keep their targets either way, because those come from the plan.
export async function getWorkoutData(supabase: SupabaseClient, workoutId: string, smartTargets = true) {
    // A. Fetch Basic Workout Info
    const { data: wData } = await supabase.from('workouts').select('*, mesocycles ( days_per_week )').eq('id', workoutId).single();
    if (!wData) return null;
    const workout = wData;

    // B. Start Workout if needed
    if (!workout.started_at) {
        await supabase.from('workouts').update({ started_at: new Date().toISOString() }).eq('id', workoutId);
    }

    // C. Fetch Exercises for CURRENT Workout
    const { data: exData } = await supabase
        .from('workout_exercises')
        .select('*')
        .eq('workout_id', workoutId)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true });

    let exercises = [];

    if (exData) {
        const exerciseNames = exData.map((e: any) => e.exercise_name || "");
        
        // D. Fetch History (Previous Workouts)
        const [historyMap, mesoNotesMap] = await Promise.all([
            getExerciseHistory(supabase, exerciseNames, workout),
            getMesocycleNotes(supabase, exerciseNames, workout.mesocycle_id, workoutId)
        ]);

        // E. Process Exercises
        exercises = exData.map(ex => {
            let currentResults = ex.set_results ? [...ex.set_results] : []; 
            const targetCount = ex.target_sets || 0;

            while (currentResults.length < targetCount) {
                currentResults.push({ weight: null, reps: null, dropsets: [] });
            }

            const history = historyMap[ex.exercise_name] ?? [];
            const repRange = ex.config?.rep_range ?? null;
            const deload = ex.config?.deload;
            const progression = deload
                ? planDeload(history, currentResults.length, deload.reduceWeightPercent, deload.reduceRepsPercent, repRange)
                : !smartTargets ? null
                : planProgression(history, currentResults.length, workout.mesocycle_id ?? null, repRange);

            const useTargets = smartTargets || !!deload;
            const lastSets = useTargets ? [] : history.find(s => !s.isDeload)?.sets ?? [];

            // Extract notes purely for display
            let currentNoteText = "";
            if (ex.notes && typeof ex.notes === 'object') {
                currentNoteText = ex.notes.text || "";
            }

            // The plan already filled in this session's starting numbers, so those are the target
            const prefilled = currentResults.some((s: any) => s.weight !== null && !s.target_weight && !s.target_reps);
            const showTargets = !!progression && !(progression.action === 'start' && prefilled);

            currentResults = currentResults.map((item: any, idx: number) => {
                if (!useTargets) {
                    const last = lastSets[Math.min(idx, lastSets.length - 1)];
                    return { ...item, lastWeight: last?.weight || null, lastReps: last?.reps ?? null };
                }
                const logged = item.weight !== null || item.reps !== null;
                if (logged && (item.target_weight || item.target_reps)) {
                    // Keep the target the set was done against
                    return { ...item, suggestedWeight: item.target_weight, suggestedReps: item.target_reps };
                }
                if (!showTargets) return item;
                const target = progression.targets[idx];
                return { ...item, suggestedWeight: target.weight, suggestedReps: target.reps };
            });

            return { 
              ...ex, 
              progression: showTargets ? { action: progression.action, reason: progression.reason } : null,
              showingLast: lastSets.length > 0,
              repRangeLabel: formatRangeLabel(repRange, showTargets ? progression : null),
              set_results: currentResults, 
              currentNote: currentNoteText,
              noteHistory: mesoNotesMap[ex.exercise_name] || [],
              showNotes: !!currentNoteText
            };
        });
    }

    return { workout, exercises };
}

export async function updateExerciseSets(supabase: SupabaseClient, exercise: any) {
    // 1. Clean the results (same as before)
    const cleanResults = exercise.set_results.map((s: any) => {
        const hitWeight = (s.weight !== null && s.suggestedWeight != null) 
            ? (s.weight >= s.suggestedWeight) 
            : false;
            
        const hitReps = (s.reps !== null && s.suggestedReps != null) 
            ? (s.reps >= s.suggestedReps) 
            : false;

        return {
            weight: s.weight,
            reps: s.reps,
            rir: s.rir ?? null,
            dropsets: s.dropsets,
            target_weight: s.suggestedWeight || null,
            target_reps: s.suggestedReps || null,
            hit_weight: hitWeight,
            hit_reps: hitReps
        };
    });

    // 2. Perform the update
    // 👇 CRITICAL FIX: We must update 'target_sets' to match the new length!
    return await supabase
        .from('workout_exercises')
        .update({ 
            set_results: cleanResults,
            target_sets: cleanResults.length 
        })
        .eq('id', exercise.id);
}

export async function addExerciseToFuture(
    supabase: SupabaseClient, 
    mesoId: string, 
    dayNumber: number, 
    currentWeek: number, 
    exerciseName: string, 
    targetSets: number
) {
    // Find future workouts of same type (e.g. Day 1)
    const { data: futureWorkouts } = await supabase
        .from('workouts')
        .select('id')
        .eq('mesocycle_id', mesoId)
        .eq('day_number', dayNumber)
        .gt('week_number', currentWeek);

    if (futureWorkouts?.length) {
        const initialSets = Array(targetSets).fill({ weight: null, reps: null, dropsets: [] });
        
        const payloads = futureWorkouts.map(w => ({
            workout_id: w.id,
            exercise_name: exerciseName,
            target_sets: targetSets,
            set_results: initialSets,
            sort_order: 99 // Append to end
        }));

        await supabase.from('workout_exercises').insert(payloads);
    }
}