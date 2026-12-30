// What the AI coach knows about the user, and the checks that hold a plan to it.
import { EQUIPMENT_IDS, findEquipmentProblems, type EquipmentId, type EquipmentProfile } from './equipment';
import { weeklySets } from './mesoStructure';

export interface TrainingProfile {
    goal: string;
    experience: 'unknown' | 'beginner' | 'intermediate' | 'advanced';
    /** 0 = not stated, for all three numbers. */
    daysPerWeek: number;
    sessionMinutes: number;
    trainingWeeks: number;
    deload: 'unspecified' | 'wanted' | 'not_wanted';
    equipment: EquipmentProfile;
    injuries: string[];
    avoidExercises: string[];
}

export interface CoachQuestion {
    question: string;
    options: string[];
    multiSelect: boolean;
}

const strings = (v: any): string[] =>
    (Array.isArray(v) ? v : []).filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, 200)).slice(0, 30);
const oneOf = <T extends string>(v: any, allowed: readonly T[], fallback: T): T => (allowed.includes(v) ? v : fallback);
const count = (v: any, max: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
};
const equipmentIds = (v: any): EquipmentId[] =>
    [...new Set((Array.isArray(v) ? v : []).filter((id: any) => EQUIPMENT_IDS.includes(id)))] as EquipmentId[];

/** Coerce a profile from the model or the browser into a known-good shape. */
export function sanitizeProfile(raw: any): TrainingProfile {
    const eq = raw?.equipment ?? {};
    return {
        goal: typeof raw?.goal === 'string' ? raw.goal.trim().slice(0, 200) : '',
        experience: oneOf(raw?.experience, ['unknown', 'beginner', 'intermediate', 'advanced'], 'unknown'),
        daysPerWeek: count(raw?.daysPerWeek, 7),
        sessionMinutes: count(raw?.sessionMinutes, 300),
        trainingWeeks: count(raw?.trainingWeeks, 12),
        deload: oneOf(raw?.deload, ['unspecified', 'wanted', 'not_wanted'], 'unspecified'),
        equipment: {
            access: oneOf(eq.access, ['unknown', 'full_gym', 'limited', 'bodyweight_only'], 'unknown'),
            available: equipmentIds(eq.available),
            unavailable: equipmentIds(eq.unavailable),
            limits: (Array.isArray(eq.limits) ? eq.limits : [])
                .filter((l: any) => EQUIPMENT_IDS.includes(l?.equipment) && Number(l?.maxLb) > 0)
                .map((l: any) => ({ equipment: l.equipment, maxLb: Number(l.maxLb) }))
        },
        injuries: strings(raw?.injuries),
        avoidExercises: strings(raw?.avoidExercises)
    };
}

const MINUTES_PER_SET = 2.5;
const MINUTES_PER_SUPERSET_SET = 1.75;
const WARMUP_MINUTES = 5;

/** Rough length of a session in a given week (0-based), including rest and a warm-up. */
export function estimateSessionMinutes(exercises: any[], weekIndex: number, totalCycles: number): number {
    const groupSizes = new Map<number, number>();
    for (const ex of exercises) if (ex.supersetGroup) groupSizes.set(ex.supersetGroup, (groupSizes.get(ex.supersetGroup) ?? 0) + 1);
    const work = exercises.reduce((sum, ex) => {
        const paired = (groupSizes.get(ex.supersetGroup) ?? 0) > 1;
        return sum + (weeklySets(ex, totalCycles)[weekIndex] ?? 0) * (paired ? MINUTES_PER_SUPERSET_SET : MINUTES_PER_SET);
    }, 0);
    return Math.round(WARMUP_MINUTES + work);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/([^s])s$/, '$1');

/** Things the user told us that the plan breaks. These always have to be fixed. */
export function findProfileViolations(plan: any, profile: TrainingProfile): string[] {
    const out = findEquipmentProblems(plan.exercisesPerType, profile.equipment).map(p => `${p.message}.`);

    const { liftingDays, microcycleDays, totalCycles } = plan.config;
    // "Days per week" only maps directly onto a 7-day cycle
    if (profile.daysPerWeek && microcycleDays === 7 && liftingDays !== profile.daysPerWeek) {
        out.push(`The user trains ${profile.daysPerWeek} days a week but the plan has ${liftingDays} lifting days.`);
    }
    if (profile.trainingWeeks && totalCycles !== profile.trainingWeeks) {
        out.push(`The user asked for ${profile.trainingWeeks} training weeks (not counting any deload) but totalCycles is ${totalCycles}.`);
    }
    if (profile.deload === 'not_wanted' && plan.deloadConfig.enabled) out.push('The user does not want a deload.');
    if (profile.deload === 'wanted' && !plan.deloadConfig.enabled) out.push('The user wants a deload but the plan has none.');

    const names = [...new Set((Object.values(plan.exercisesPerType) as any[][]).flat().map(ex => ex.name as string))];
    for (const avoid of profile.avoidExercises) {
        const hit = names.find(n => norm(n) === norm(avoid));
        if (hit) out.push(`${hit} is on the user's avoid list.`);
    }
    return out;
}

/** Programming problems worth one more pass on a brand-new plan. Not applied to edits of an existing plan. */
export function findQualityIssues(plan: any, profile: TrainingProfile): string[] {
    const out: string[] = [];
    const { totalCycles } = plan.config;
    const weeklyByMuscle: Record<string, number[]> = {};

    for (const [workout, exs] of Object.entries(plan.exercisesPerType) as [string, any[]][]) {
        const seen = new Set<string>();
        for (const ex of exs) {
            if (seen.has(norm(ex.name))) out.push(`${workout} lists ${ex.name} twice.`);
            seen.add(norm(ex.name));
        }
        if (profile.sessionMinutes) {
            const peak = estimateSessionMinutes(exs, totalCycles - 1, totalCycles);
            if (peak > profile.sessionMinutes * 1.15) {
                out.push(`${workout} takes about ${peak} minutes in the last training week, over the user's ${profile.sessionMinutes}. Use fewer sets, fewer exercises, or supersets.`);
            }
        }
        const timesPerWeek = plan.schedule.filter((d: any) => d.workoutName === workout).length;
        for (const ex of exs) {
            if (!ex.muscleGroup) continue;
            const totals = (weeklyByMuscle[ex.muscleGroup] ??= Array(totalCycles).fill(0));
            weeklySets(ex, totalCycles).forEach((s, w) => (totals[w] += s * timesPerWeek));
        }
    }

    const totals = Array.from({ length: totalCycles }, (_, w) =>
        Object.values(weeklyByMuscle).reduce((sum, weeks) => sum + weeks[w], 0));
    const jump = totals.findIndex((t, w) => w > 0 && t > totals[w - 1] * 1.2);
    if (jump > 0) {
        out.push(`Total sets jump from ${totals[jump - 1]} in week ${jump} to ${totals[jump]} in week ${jump + 1}. Use manualSets to spread the increases across weeks.`);
    }

    const cap = profile.experience === 'beginner' ? 16 : 24;
    for (const [muscle, weeks] of Object.entries(weeklyByMuscle)) {
        const peak = Math.max(...weeks);
        if (peak > cap) out.push(`${muscle} peaks at ${peak} direct sets a week; keep it at ${cap} or fewer.`);
    }
    if (totalCycles >= 5 && !plan.deloadConfig.enabled && profile.deload === 'unspecified') {
        out.push('A block of 5 or more training weeks should end with a deload unless the user declined one.');
    }
    return out;
}
