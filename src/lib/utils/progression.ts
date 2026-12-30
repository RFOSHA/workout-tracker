// Decides the weight and rep targets for each set, from how recent sessions actually went.
//
// The method is double progression steered by RIR (reps in reserve): add reps until every
// set reaches the top of the rep range, then add weight and let the reps come back down.
// Checked in this order, first match wins:
//   1. start     First time this block: repeat last block's numbers (or convert them to the new rep range).
//   2. increase  Every set reached the top of the range, or it was far too easy (RIR 4+).
//   3. lighten   Below the bottom of the range two sessions running at the same weight: 5% lighter.
//   4. reset     No progress over three sessions at the same weight: 10% lighter, then rebuild.
//   5. hold      Below the range once, or every set went to failure: same again.
//   6. reps      Otherwise: same weight, one more rep (two if RIR 3+; none on sets taken to failure).

export interface RepRange {
    min: number;
    max: number;
    unit: 'reps' | 'sec';
}

export interface LoggedSet {
    weight: number;     // 0 = bodyweight
    reps: number;
    rir: number | null; // null = not logged
}

/** One past session of an exercise. Only sets that were actually done. */
export interface Session {
    sets: LoggedSet[];
    completedAt: string;
    mesoId: string | null;
    repRange: string | null;
    isDeload: boolean;
}

export type ProgressionAction = 'start' | 'increase' | 'lighten' | 'reset' | 'hold' | 'reps' | 'deload';

export interface Progression {
    action: ProgressionAction;
    /** One line for the lifter: what to do and why. */
    reason: string;
    range: RepRange;
    targets: { weight: number | null; reps: number }[];
}

const TOO_EASY_RIR = 4;
const EASY_RIR = 3;

export function parseRepRange(text: string | null | undefined): RepRange | null {
    const m = text?.match(/(\d+)(?:\s*(?:-|–|—|to)\s*(\d+))?/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (!a || !b) return null;
    return { min: Math.min(a, b), max: Math.max(a, b), unit: /sec|\ds\b/i.test(text!) ? 'sec' : 'reps' };
}

export const formatRange = (r: RepRange) => `${r.min === r.max ? r.min : `${r.min}-${r.max}`} ${r.unit}`;

/** Plans without a stored rep range get one from the reps the lifter was already doing. */
function inferRange(session: Session): RepRange {
    const reps = average(session.sets.map(s => s.reps));
    const [min, max] = reps < 5.5 ? [3, 6] : reps < 7.5 ? [5, 8] : reps < 12.5 ? [8, 12] : [12, 20];
    return { min, max, unit: 'reps' };
}

export function toLoggedSets(setResults: any): LoggedSet[] {
    return (Array.isArray(setResults) ? setResults : [])
        .filter(s => Number(s?.reps) > 0)
        .map(s => ({ weight: Math.max(0, Number(s.weight) || 0), reps: Number(s.reps), rir: s.rir ?? null }));
}

const average = (ns: number[]) => ns.reduce((a, b) => a + b, 0) / ns.length;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const stepFor = (weight: number) => (weight < 50 ? 2.5 : 5);
const lb = (n: number) => `${Math.round(n * 10) / 10} lb`;

/** About 2.5% heavier, and always at least one plate step (2.5 lb under 50 lb, otherwise 5 lb). */
export function heavier(weight: number): number {
    const step = stepFor(weight);
    const next = Math.round((weight + Math.max(step, weight * 0.025)) / step) * step;
    return next > weight ? next : next + step;
}

/** Lighter by a fraction, rounded to a plate step, and always at least one step down. */
export function lighter(weight: number, fraction: number): number {
    const step = stepFor(weight);
    const next = Math.round((weight * (1 - fraction)) / step) * step;
    return Math.max(Math.min(next, weight - step), step);
}

// Epley: a set of `reps` at `weight` predicts a one-rep max of weight × (1 + reps / 30)
const oneRepMax = (s: LoggedSet) => s.weight * (1 + s.reps / 30);
const repsAt = (max: number, weight: number) => Math.floor(30 * (max / weight - 1) + 1e-9);

const topWeight = (s: Session) => Math.max(...s.sets.map(x => x.weight));
const avgReps = (s: Session) => average(s.sets.map(x => x.reps));
const avgRir = (s: Session): number | null => {
    const logged = s.sets.map(x => x.rir).filter((r): r is number => r !== null);
    return logged.length ? average(logged) : null;
};
const sameWeight = (a: Session, b: Session) => topWeight(a) === topWeight(b);

/**
 * Whether `latest` shows no improvement on `earlier`. Compares only the sets both have, since
 * planned sets rise week to week. More reps counts as progress, and so do the same reps
 * with more left in reserve.
 */
function noBetterThan(latest: Session, earlier: Session): boolean {
    let reps = 0;
    let rir = 0;
    for (let i = 0; i < Math.min(latest.sets.length, earlier.sets.length); i++) {
        const a = latest.sets[i];
        const b = earlier.sets[i];
        reps += a.reps - b.reps;
        if (a.rir !== null && b.rir !== null) rir += a.rir - b.rir;
    }
    return reps <= 0 && reps + rir <= 0;
}

/**
 * Targets for the next session of an exercise, or null when there's nothing to go on.
 * `history` is newest first.
 */
export function planProgression(
    history: Session[],
    setCount: number,
    mesoId: string | null,
    repRange: string | null
): Progression | null {
    const past = history.filter(s => s.sets.length && !s.isDeload);
    if (!past.length || setCount < 1) return null;

    // Heavy and light days of the same lift progress separately
    const planned = parseRepRange(repRange);
    const comparable = planned ? past.filter(s => s.repRange === repRange) : past;
    const thisBlock = comparable.filter(s => s.mesoId === mesoId);

    const last = thisBlock[0] ?? comparable[0] ?? past[0];
    // Fixed by the first session of the block, so the range doesn't drift as reps go up
    const range = planned ?? inferRange(thisBlock.at(-1) ?? last);
    const { min, max, unit } = range;
    const one = unit === 'sec' ? 5 : 1;
    const word = unit === 'sec' ? 'seconds' : 'reps';

    const build = (action: ProgressionAction, reason: string, next: (s: LoggedSet) => { weight: number; reps: number }): Progression => ({
        action,
        reason,
        range,
        targets: Array.from({ length: setCount }, (_, i) => {
            // Sets beyond last time's count copy the last one
            const t = next(last.sets[Math.min(i, last.sets.length - 1)]);
            return { weight: t.weight || null, reps: t.reps };
        })
    });

    // 1. First time in this block (or at this rep range)
    if (!thisBlock.length) {
        const reps = avgReps(last);
        if (reps >= min && reps <= max) {
            return build('start', 'New block: match last time and leave 2-3 reps in reserve.', s => ({ weight: s.weight, reps: clamp(s.reps, min, max) }));
        }
        const target = Math.round((min + max) / 2);
        return build('start', `New rep range: this weight is estimated from your last ${lb(topWeight(last))} session.`, s => {
            // The weight for `target` reps with 2 left in the tank
            const raw = oneRepMax(s) / (1 + (target + 2) / 30);
            const step = stepFor(raw);
            return { weight: s.weight ? Math.max(step, Math.floor(raw / step) * step) : 0, reps: target };
        });
    }

    const [, previous, beforeThat] = thisBlock;
    const rir = avgRir(last);
    const reps = avgReps(last);
    const weighted = last.sets.every(s => s.weight > 0);
    const up = (s: LoggedSet) => {
        const weight = heavier(s.weight);
        return { weight, reps: clamp(repsAt(oneRepMax(s), weight), min, max) };
    };

    // 2. Earned more weight
    if (last.sets.every(s => s.reps >= max)) {
        if (!weighted) {
            return build('increase', `You hit ${max}+ ${word} on every set. Add a little weight or try a harder variation, or beat your ${word}.`, s => ({ weight: s.weight, reps: s.reps + one }));
        }
        return build('increase', `You hit ${max} ${word} on every set, so go up in weight. Fewer ${word} is expected.`, up);
    }
    if (weighted && rir !== null && rir >= TOO_EASY_RIR && reps >= min) {
        return build('increase', `Last time was easy (about ${Math.round(rir)} reps in reserve), so go up in weight.`, up);
    }

    const hard = rir === null || rir <= 1;

    // 3 & 5. Below the range
    if (reps < min) {
        if (weighted && hard && previous && sameWeight(last, previous) && avgReps(previous) < min) {
            return build('lighten', `Under ${min} ${word} two sessions in a row, so drop about 5% and get back in range.`, s => ({ weight: lighter(s.weight, 0.05), reps: min }));
        }
        return build('hold', `You averaged under ${min} ${word}, so stay at this weight and aim for ${min}.`, s => ({ weight: s.weight, reps: clamp(s.reps, min, max) }));
    }

    // 4. Stalled
    if (weighted && hard && previous && beforeThat && sameWeight(last, previous) && sameWeight(last, beforeThat)
        && noBetterThan(last, beforeThat) && noBetterThan(last, previous)) {
        return build('reset', 'No progress in three sessions. Go about 10% lighter to recover, then build back up. If it stalls again, swap the exercise.', s => ({ weight: lighter(s.weight, 0.1), reps: clamp(s.reps, min, max) }));
    }

    // 5. Everything to failure
    if (last.sets.every(s => s.rir === 0)) {
        return build('hold', 'Every set went to failure, so match it and try to finish with a rep in reserve.', s => ({ weight: s.weight, reps: clamp(s.reps, min, max) }));
    }

    // 6. Add reps
    const easy = rir !== null && rir >= EASY_RIR;
    return build('reps', easy
        ? `You had reps to spare, so keep the weight and add up to 2 ${word === 'reps' ? 'reps' : 'steps'} per set.`
        : `Same weight, a little more per set. Go up in weight once every set hits ${max}.`,
        s => {
            const add = s.rir === 0 ? 0 : s.rir !== null && s.rir >= EASY_RIR ? 2 : 1;
            return { weight: s.weight, reps: clamp(s.reps + add * one, min, Math.max(max, s.reps)) };
        });
}

/** Deload targets: a planned percentage off the last normal session. */
export function planDeload(
    history: Session[],
    setCount: number,
    reduceWeightPercent: number,
    reduceRepsPercent: number,
    repRange: string | null
): Progression | null {
    const past = history.filter(s => s.sets.length && !s.isDeload);
    const last = past.find(s => repRange && s.repRange === repRange) ?? past[0];
    if (!last || setCount < 1) return null;
    return {
        action: 'deload',
        reason: 'Deload: keep it light and stop well short of failure.',
        range: parseRepRange(repRange) ?? inferRange(last),
        targets: Array.from({ length: setCount }, (_, i) => {
            const s = last.sets[Math.min(i, last.sets.length - 1)];
            return {
                weight: s.weight ? (reduceWeightPercent > 0 ? lighter(s.weight, reduceWeightPercent / 100) : s.weight) : null,
                reps: Math.max(1, Math.floor(s.reps * (1 - (reduceRepsPercent || 0) / 100)))
            };
        })
    };
}
