import type { SupabaseClient } from '@supabase/supabase-js';

export interface PastMesoSummary {
    name: string;
    weeks: number;
    daysPerWeek: number;
    splits: string[];
    /** Best set per exercise across the whole block (heaviest weight, then reps). */
    bestSets: { name: string; weight: number; reps: number }[];
}

// Compact summaries of the user's older training blocks (excluding the one just
// completed), so the AI can see long-term trends — what's been run repeatedly,
// which lifts keep climbing, which have stalled — instead of only the last block.
export async function fetchPastMesoSummaries(
    supabase: SupabaseClient,
    excludeMesoId: string,
    limit = 3
): Promise<PastMesoSummary[]> {
    const { data: mesos } = await supabase
        .from('mesocycles')
        .select('id, name, duration_weeks, days_per_week, start_date')
        .neq('id', excludeMesoId)
        .order('start_date', { ascending: false })
        .limit(limit);
    if (!mesos?.length) return [];

    const summaries = await Promise.all(mesos.map(async (m): Promise<PastMesoSummary | null> => {
        const { data: workouts } = await supabase
            .from('workouts')
            .select('id, name, completed')
            .eq('mesocycle_id', m.id);
        if (!workouts?.length) return null;
        // Skip blocks the user never actually trained
        if (!workouts.some(w => w.completed)) return null;

        const { data: exercises } = await supabase
            .from('workout_exercises')
            .select('exercise_name, set_results')
            .in('workout_id', workouts.map(w => w.id));

        const best = new Map<string, { weight: number; reps: number }>();
        for (const ex of exercises ?? []) {
            if (!Array.isArray(ex.set_results)) continue;
            for (const s of ex.set_results as any[]) {
                const w = Number(s?.weight), r = Number(s?.reps);
                if (!(w > 0 && r > 0)) continue;
                const cur = best.get(ex.exercise_name);
                if (!cur || w > cur.weight || (w === cur.weight && r > cur.reps)) {
                    best.set(ex.exercise_name, { weight: w, reps: r });
                }
            }
        }

        const splits = [...new Set(
            workouts.map(w => w.name.replace(/\s*\(Deload\)\s*$/, '')).filter(Boolean)
        )];

        return {
            name: m.name,
            weeks: m.duration_weeks,
            daysPerWeek: m.days_per_week,
            splits,
            bestSets: [...best.entries()]
                .map(([name, s]) => ({ name, ...s }))
                .sort((a, b) => b.weight - a.weight)
                .slice(0, 12)
        };
    }));

    return summaries.filter((s): s is PastMesoSummary => s !== null);
}

export function formatPastMesos(past: PastMesoSummary[]): string {
    if (!past.length) return '';
    const blocks = past.map((p, i) => {
        const lifts = p.bestSets.map(b => `${b.name} ${b.weight}x${b.reps}`).join(', ') || 'no logged sets';
        return `${i + 1}. "${p.name}" — ${p.weeks} wks, ${p.daysPerWeek}-day cycle, splits: ${p.splits.join(' / ')}\n   Best sets: ${lifts}`;
    });
    return `\n\nOLDER TRAINING BLOCKS (most recent first — use these to spot long-term trends, stalled lifts, and exercises I've been running for a long time):\n${blocks.join('\n')}`;
}
