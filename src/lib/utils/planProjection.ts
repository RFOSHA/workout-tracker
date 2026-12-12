export interface ProjectedWeek {
    week: number;
    isDeload: boolean;
    total: number;
    muscles: Record<string, number>;
    volume: number;
    muscleVolumes: Record<string, number>;
}

export interface PlanProjection {
    weeklyBreakdown: ProjectedWeek[];
    muscleStats: { name: string; count: number }[];
    totalVolume: number;
}

interface ProjectionConfig {
    microcycleDays: number;
    totalCycles: number;
}

interface ScheduleDay {
    dayIndex: number;
    type: 'rest' | 'lift';
    workoutName?: string;
}

interface DeloadDaySettings {
    dayIndex: number;
    workoutName: string;
    reduceSets: number;
    reduceWeight: number;
    reduceReps: number;
}

interface DeloadConfig {
    enabled: boolean;
    duration: number;
    weeks: DeloadDaySettings[][];
}

// Anticipated sets/volume per week, broken down by muscle group, computed with the
// exact same progression math as createMesocyclePlan (generateMesocycle.ts) so this
// preview matches what will actually be created. Volume is an estimate: it holds
// weight/reps at each exercise's suggested Week 1 startWeight/startReps (scaled by
// the deload's weight/rep reduction % during deload weeks) since future performance
// isn't known in advance — exercises with no startWeight contribute 0 volume but
// still count toward sets.
export function projectPlanVolume(
    config: ProjectionConfig,
    schedule: ScheduleDay[],
    exercisesPerType: Record<string, any[]>,
    deloadConfig: DeloadConfig,
    exerciseLibrary: { name: string; muscle_group: string }[]
): PlanProjection {
    const muscleMap = new Map(exerciseLibrary.map(e => [e.name, e.muscle_group || 'Other']));
    const totalWeeks = config.totalCycles + (deloadConfig.enabled ? deloadConfig.duration : 0);

    const weeklyDataMap: Record<number, ProjectedWeek> = {};
    for (let w = 1; w <= totalWeeks; w++) {
        weeklyDataMap[w] = { week: w, isDeload: false, total: 0, muscles: {}, volume: 0, muscleVolumes: {} };
    }

    const liftDays = schedule.filter(d => d.type === 'lift' && d.workoutName);

    function addSet(week: number, exerciseName: string, sets: number, weight: number, reps: number) {
        if (sets <= 0 || !weeklyDataMap[week]) return;
        const muscle = muscleMap.get(exerciseName) || 'Other';
        const vol = sets * weight * reps;
        const w = weeklyDataMap[week];
        w.total += sets;
        w.muscles[muscle] = (w.muscles[muscle] || 0) + sets;
        w.volume += vol;
        w.muscleVolumes[muscle] = (w.muscleVolumes[muscle] || 0) + vol;
    }

    // Standard cycles — mirrors createMesocyclePlan's linear/manual set progression.
    const totalSteps = Math.max(config.totalCycles - 1, 1);
    for (let cycle = 1; cycle <= config.totalCycles; cycle++) {
        const progress = (cycle - 1) / totalSteps;
        for (const day of liftDays) {
            const exs = exercisesPerType[day.workoutName!] ?? [];
            for (const ex of exs) {
                if (!ex.name) continue;
                let sets: number;
                if (ex.progressionType === 'manual' && ex.manualSets?.length > 0) {
                    sets = ex.manualSets[cycle - 1] ?? 0;
                } else {
                    sets = Math.round(ex.startSets + (ex.endSets - ex.startSets) * progress);
                }
                addSet(cycle, ex.name, sets, ex.startWeight || 0, ex.startReps || 0);
            }
        }
    }

    // Deload cycles — mirrors createMesocyclePlan's reduceSets math, and applies
    // reduceWeight/reduceReps to the volume estimate (those targets aren't baked
    // into set_results, but they are the plan's stated intent for deload weeks).
    if (deloadConfig.enabled) {
        for (let d = 0; d < deloadConfig.duration; d++) {
            const currentWeek = config.totalCycles + d + 1;
            if (weeklyDataMap[currentWeek]) weeklyDataMap[currentWeek].isDeload = true;
            const weekSettings = deloadConfig.weeks[d] ?? [];

            for (const day of liftDays) {
                const exs = exercisesPerType[day.workoutName!] ?? [];
                const daySettings = weekSettings.find(s => s.dayIndex === day.dayIndex);

                for (const ex of exs) {
                    if (!ex.name) continue;
                    const sets = daySettings && daySettings.reduceSets > 0
                        ? Math.max(1, Math.round(
                            ((ex.progressionType === 'manual' && ex.manualSets?.length > 0)
                                ? ex.manualSets[ex.manualSets.length - 1]
                                : ex.endSets) * (100 - daySettings.reduceSets) / 100))
                        : ex.startSets;

                    const weightMult = daySettings ? (100 - (daySettings.reduceWeight || 0)) / 100 : 1;
                    const repsMult = daySettings ? (100 - (daySettings.reduceReps || 0)) / 100 : 1;
                    addSet(currentWeek, ex.name, sets, (ex.startWeight || 0) * weightMult, (ex.startReps || 0) * repsMult);
                }
            }
        }
    }

    const weeklyBreakdown = Object.values(weeklyDataMap).sort((a, b) => a.week - b.week);

    const muscleTotals: Record<string, number> = {};
    let totalVolume = 0;
    for (const w of weeklyBreakdown) {
        totalVolume += w.volume;
        for (const [m, c] of Object.entries(w.muscles)) {
            muscleTotals[m] = (muscleTotals[m] || 0) + c;
        }
    }
    const muscleStats = Object.entries(muscleTotals)
        .sort(([, a], [, b]) => b - a)
        .map(([name, count]) => ({ name, count }));

    return { weeklyBreakdown, muscleStats, totalVolume };
}
