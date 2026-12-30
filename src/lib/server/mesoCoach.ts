// The AI training coach: asks for what it needs, then builds or edits a mesocycle plan.
//
// Each call is self-contained: the browser sends the plain-text conversation, the current
// plan and the known profile, and gets back either questions or a plan. A plan is checked
// (equipment, stated constraints, programming quality) and sent back to the model to fix
// before the user ever sees it.
import Anthropic from '@anthropic-ai/sdk';
import { MUSCLE_GROUPS } from '$lib/constants';
import { EQUIPMENT, EQUIPMENT_IDS, findEquipmentProblems } from '$lib/utils/equipment';
import { sanitizePlan, findConstraintViolations, type PlanConstraints } from '$lib/utils/planValidation';
import {
    sanitizeProfile, findProfileViolations, findQualityIssues,
    type CoachQuestion, type TrainingProfile
} from '$lib/utils/trainingProfile';

export const MODEL = 'claude-opus-5-6';
const EFFORT = 'medium';
const MAX_TOKENS = 32_000;       // includes the model's thinking
const MAX_ATTEMPTS = 3;          // first try + up to two corrections
const LAST_RETRY_START_MS = 150_000;
const DEADLINE_MS = 280_000;     // stay inside Vercel's 300s function limit
const MAX_QUESTIONS = 4;
const MAX_QUESTION_ROUNDS = 2;

export interface CoachMessage {
    role: 'user' | 'assistant';
    text: string;
    /** True on assistant messages that asked questions. */
    asked?: boolean;
}

export interface CoachRequest {
    messages: CoachMessage[];
    currentPlan?: any;
    profile?: unknown;
    trainingHistory?: string;
    exerciseLibrary: { name: string; muscle_group: string }[];
    constraints?: PlanConstraints;
    /** The user asked for a plan now, without more questions. */
    skipQuestions?: boolean;
}

export type CoachStage = 'thinking' | 'writing' | 'fixing';

export interface CoachResult {
    message: string;
    questions: CoachQuestion[];
    proposedPlan: any | null;
    profile: TrainingProfile;
    warnings: string[];
}

/** An error whose message is written for the user. */
export class CoachError extends Error {}

// ── Prompt ──────────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an expert strength and hypertrophy coach inside a workout-tracking app. You talk with a lifter, find out what you need, and design or edit their mesocycle (training block). The app shows your "message" and renders questions and plans itself, so never describe JSON or field names to the user, and don't repeat the whole plan or the question text in "message".

DECIDE: ASK OR BUILD
Return status "questions" when something that would materially change the plan is missing or ambiguous; otherwise return status "plan".
- Equipment and days per week matter most: if either is unknown and can't be inferred from the conversation, ask. "Home gym", "garage gym" and "some dumbbells" are ambiguous: ask what's there.
- Goal, experience, session length and injuries matter too. Ask about them only alongside something essential, or when the request can't be answered sensibly without them. On their own, assume something reasonable and list it in "assumptions".
- Ask everything you need in one go, at most ${MAX_QUESTIONS} short questions, most important first. Give each 2-7 tappable options, with multiSelect true where several can apply (equipment, injuries). The app adds a free-text box, so don't add an "Other" option.
- Never ask about something the user already said, that the training history shows, or that follows from what they said. A named split implies its usual frequency range; "commercial gym" settles equipment.
- If an answer is contradictory or an injury is described vaguely in a way that changes exercise choice, ask about that one thing.
- If the user says to just build it or to use your judgment, build, and list what you assumed.
- If the user only asks a question about their current plan, answer it in "message" with status "questions" and an empty questions array. Do the same if the request isn't about training.

PROFILE
Always return "profile": what you know about the user from the whole conversation, starting from <known_profile> and updating it with anything new. Record only what the user said, or for equipment what you've listed as an assumption. Use 0, "unknown", "unspecified" or an empty list for the rest.
- equipment.access: "full_gym" for a commercial or fully equipped gym; "limited" when they have specific things, listed in "available"; "bodyweight_only" for nothing at all; "unknown" when they haven't said.
- "available" is only what they said they have, plus what that plainly includes (a power rack includes a pull-up bar only if they say so; an adjustable cable tower covers lat pulldowns, so add both). "unavailable" is what they said is missing or that they can't use. "limits" is the heaviest load they have, such as dumbbells up to 50 lb each.
- trainingWeeks counts training weeks without the deload. If they say "6 weeks including a deload", that is 5.
- avoidExercises holds exact names of exercises they can't or won't do. Include ones ruled out by an injury.

EQUIPMENT IS A HARD LIMIT
Every exercise must be doable with the available equipment; there are no exceptions and no "if you have access to" suggestions. The app checks each exercise and rejects plans that break this. For every exercise, list in "equipment" everything required to do it (a barbell back squat needs barbell and rack; an incline dumbbell press needs dumbbells and bench; push-ups need nothing). Put the implement in the name when it isn't obvious ("Dumbbell Romanian Deadlift", "Band Lateral Raise"). When equipment is limited, get difficulty from unilateral work, tempo, pauses, higher reps and supersets. Keep suggested weights within the loads they have.

PROGRAMMING
- Split: pick one that trains each major muscle about twice a week for the days available (2-3 days: full body; 4: upper/lower; 5: upper/lower/push/pull/legs or similar; 6: push/pull/legs twice), unless they asked for another. Avoid hard sessions for the same muscle on consecutive days, and place rest days sensibly.
- Weekly direct sets per muscle in week 1: beginner 6-10, intermediate 10-14, advanced 12-16 for the major muscles and any priority muscles; less for small muscles that get indirect work from presses and rows. Rise to at most about 16, 20 and 24 at the end. Balance pushing with pulling, and quads with hamstrings and glutes. Don't leave out a major muscle unless asked to.
- Selection: compounds first, then isolation. 4-7 exercises a session. Cover the main patterns (horizontal and vertical push and pull, squat, hinge, single-leg). Don't pick near-duplicates in a session. When a workout type repeats in the week, prefer distinct A and B versions if that helps variety.
- Reps ("repRange"): 5-8 for heavy compounds, 8-12 for most work, 12-20 for isolation. For strength goals, use 3-6 on main lifts.
- Progression: add sets gradually, usually 1-2 per exercise from first to last training week, never more than 3. Beginners progress mainly by load, so 0-1. Stagger the increases so total weekly sets climb smoothly, at most about 15% from one week to the next: give manualSets one entry per training week, with different exercises going up in different weeks. (With manualSets empty the app climbs evenly from startSets to endSets, so exercises with the same numbers all jump in the same week; use that only for exercises whose sets stay constant.)
- Session length: estimate 5 minutes of warm-up plus 2.5 minutes per set, or 1.75 per superset set. The LAST training week must fit the time they have. Without a stated time, aim for 45-75 minutes.
- Length: default 5-6 training weeks (4-5 for advanced), plus a 1-week deload (reduceSets 50, reduceWeight 10, reduceReps 0) unless they don't want one.
- Injuries: leave out movements that commonly aggravate the problem and choose friendlier alternatives. You aren't a clinician: for sharp, new or worsening pain, say in "message" that they should get it checked.
- Starting weights (lbs; per dumbbell for dumbbells, bar included for barbells): only when their history or stated lifts give a basis. Use about 85-90% of their best at slightly higher reps. Otherwise 0. Always set startReps.
- Supersets: exercises sharing a positive supersetGroup in a workout are done back to back; 0 means none. Use them when time is short, with non-competing muscles and equipment they can hold at once.

EXERCISE NAMES
Use names from the exercise library exactly as written when one fits. When nothing in the library suits their equipment or needs, use a standard gym name instead.

STRUCTURE
- "days" lists the whole repeating cycle in order (normally 7 entries). "workout" is a workout name, or an empty string for a rest day. If the user trains N days a week, exactly N entries have a workout.
- Each distinct workout name in "days" has exactly one entry in "workouts" with the same name. The same workout may appear on several days.
- deload.dayOverrides is for deload days that differ from the main deload settings; normally empty.

EDITS
When <current_plan> is present, a request for a change is an edit to that exact plan, not a chance to redesign it. Copy everything and change only what was asked, along with what that change forces (for example, when equipment goes away, replace every exercise that needed it). Keep names, order, sets, weights, supersets and deload otherwise identical. If you change totalCycles, adjust manualSets to match while keeping the shape of the progression. If a plan uses manualSets, edit those numbers directly. Return the complete plan.
- "changes": for edits, short concrete strings for exactly what differs ("Swapped Leg Extension for Bulgarian Split Squat on Legs", "Bench Press: weeks 5-6 went from 4 to 5 sets"). Empty for a new plan.

"message" is what you say to the user: friendly, plain and short. For a plan, one to three sentences on why it suits them. For questions, one sentence.`;

const EQUIPMENT_PROMPT = `\n\nEQUIPMENT IDS\n${EQUIPMENT_IDS.map(id => `${id}: ${EQUIPMENT[id]}`).join('\n')}\nUse "back_extension" for a hyperextension bench and "other_machine" for any machine without its own id.`;

function buildLibraryPrompt(library: { name: string; muscle_group: string }[]): string {
    if (!library.length) return '';
    const byMuscle: Record<string, string[]> = {};
    for (const ex of library) (byMuscle[ex.muscle_group || 'Other'] ??= []).push(ex.name);
    const lines = Object.entries(byMuscle)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([group, names]) => `${group}: ${names.sort().join(', ')}`);
    return `\n\nEXERCISE LIBRARY\n${lines.join('\n')}`;
}

// ── Output schema ───────────────────────────────────────────────────────────
// Structured outputs need every key listed, so workouts are an array here and become the
// app's name-keyed map in fromModelPlan. Ranges are enforced by sanitizePlan.
const obj = (properties: Record<string, unknown>) => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false
});
const list = (items: unknown) => ({ type: 'array', items });
const STR = { type: 'string' };
const INT = { type: 'integer' };
const BOOL = { type: 'boolean' };
const EQUIPMENT_LIST = list({ $ref: '#/$defs/equipment' });

const PLAN_SCHEMA = obj({
    mesoName: STR,
    summary: STR,
    assumptions: list(STR),
    changes: list(STR),
    totalCycles: INT,
    days: list(obj({ workout: STR })),
    workouts: list(obj({
        name: STR,
        exercises: list(obj({
            name: STR,
            muscleGroup: { type: 'string', enum: MUSCLE_GROUPS },
            equipment: EQUIPMENT_LIST,
            startSets: INT,
            endSets: INT,
            manualSets: list(INT),
            repRange: STR,
            startWeight: { type: 'number' },
            startReps: INT,
            supersetGroup: INT,
            isDropset: BOOL
        }))
    })),
    deload: obj({
        enabled: BOOL,
        duration: INT,
        reduceSets: INT,
        reduceWeight: INT,
        reduceReps: INT,
        dayOverrides: list(obj({ week: INT, dayIndex: INT, reduceSets: INT, reduceWeight: INT, reduceReps: INT }))
    })
});

const OUTPUT_SCHEMA = {
    ...obj({
        status: { type: 'string', enum: ['questions', 'plan'] },
        profile: obj({
            goal: STR,
            experience: { type: 'string', enum: ['unknown', 'beginner', 'intermediate', 'advanced'] },
            daysPerWeek: INT,
            sessionMinutes: INT,
            trainingWeeks: INT,
            deload: { type: 'string', enum: ['unspecified', 'wanted', 'not_wanted'] },
            equipment: obj({
                access: { type: 'string', enum: ['unknown', 'full_gym', 'limited', 'bodyweight_only'] },
                available: EQUIPMENT_LIST,
                unavailable: EQUIPMENT_LIST,
                limits: list(obj({ equipment: { $ref: '#/$defs/equipment' }, maxLb: { type: 'number' } }))
            }),
            injuries: list(STR),
            avoidExercises: list(STR)
        }),
        message: STR,
        questions: list(obj({ question: STR, options: list(STR), multiSelect: BOOL })),
        plan: { anyOf: [PLAN_SCHEMA, { type: 'null' }] }
    }),
    $defs: { equipment: { type: 'string', enum: EQUIPMENT_IDS } }
};

// ── Plan conversion ─────────────────────────────────────────────────────────
const DELOAD_KEYS = ['reduceSets', 'reduceWeight', 'reduceReps'] as const;

/** Model output → the app's plan shape. */
function fromModelPlan(p: any) {
    const schedule = p.days.map((d: any, i: number) => ({
        dayIndex: i + 1,
        type: d.workout.trim() ? 'lift' : 'rest',
        workoutName: d.workout.trim()
    }));
    const exercisesPerType: Record<string, any[]> = {};
    for (const w of p.workouts) {
        exercisesPerType[w.name.trim()] = w.exercises.map((ex: any) => ({
            ...ex,
            progressionType: ex.manualSets.length ? 'manual' : 'linear'
        }));
    }
    const missing = [...new Set(schedule.filter((d: any) => d.type === 'lift' && !exercisesPerType[d.workoutName]?.length).map((d: any) => d.workoutName))];
    if (missing.length) throw new Error(`These workouts are in "days" but have no exercises in "workouts": ${missing.join(', ')}.`);

    const { dayOverrides, enabled, duration, ...base } = p.deload;
    const weeks = Array.from({ length: Math.min(2, Math.max(1, duration)) }, (_, w) =>
        schedule.filter((d: any) => d.type === 'lift').map((d: any) => {
            const o = dayOverrides.find((x: any) => x.week === w + 1 && x.dayIndex === d.dayIndex) ?? base;
            return { dayIndex: d.dayIndex, workoutName: d.workoutName, ...Object.fromEntries(DELOAD_KEYS.map(k => [k, o[k]])) };
        })
    );
    return sanitizePlan({
        summary: p.summary,
        assumptions: p.assumptions,
        changes: p.changes,
        config: { mesoName: p.mesoName, microcycleDays: schedule.length, totalCycles: p.totalCycles },
        schedule,
        exercisesPerType,
        deloadConfig: { enabled, duration, weeks }
    });
}

/** The app's plan shape → the shape the model writes, so an edit starts from an exact copy. */
function toModelPlan(raw: any) {
    const plan = sanitizePlan(raw);
    const deloadDays: any[] = plan.deloadConfig.weeks.flatMap((days: any[], w: number) => days.map(d => ({ week: w + 1, ...d })));
    const base = deloadDays[0] ?? { reduceSets: 50, reduceWeight: 10, reduceReps: 0 };
    const pick = (d: any) => Object.fromEntries(DELOAD_KEYS.map(k => [k, d[k]]));
    return {
        mesoName: plan.config.mesoName,
        totalCycles: plan.config.totalCycles,
        days: plan.schedule.map((d: any) => ({ workout: d.workoutName ?? '' })),
        workouts: Object.entries(plan.exercisesPerType as Record<string, any[]>).map(([name, exs]) => ({
            name,
            exercises: exs.map(({ progressionType: _p, ...ex }) => ex)
        })),
        deload: {
            enabled: plan.deloadConfig.enabled,
            duration: plan.deloadConfig.duration,
            ...pick(base),
            dayOverrides: deloadDays
                .filter(d => DELOAD_KEYS.some(k => d[k] !== base[k]))
                .map(d => ({ week: d.week, dayIndex: d.dayIndex, ...pick(d) }))
        }
    };
}

const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(w => w.replace(/(?<=[^s])s$/, '')).join(' ');

/** Use the library's exact spelling ("Lateral Raise" → "Lateral Raises") so stats line up. */
function useLibraryNames(plan: any, library: { name: string }[]) {
    const exact = new Set(library.map(e => e.name));
    const byKey = new Map(library.map(e => [nameKey(e.name), e.name]));
    for (const ex of Object.values(plan.exercisesPerType as Record<string, any[]>).flat()) {
        if (!exact.has(ex.name)) ex.name = byKey.get(nameKey(ex.name)) ?? ex.name;
    }
}

// ── Conversation ────────────────────────────────────────────────────────────
function buildMessages(req: CoachRequest, profile: TrainingProfile | null, mustBuild: boolean): Anthropic.Beta.BetaMessageParam[] {
    const context = [
        profile && `<known_profile>\n${JSON.stringify(profile)}\n</known_profile>`,
        req.trainingHistory && `<training_history>\n${req.trainingHistory}\n</training_history>`,
        req.currentPlan && `<current_plan>\n${JSON.stringify(toModelPlan(req.currentPlan))}\n</current_plan>`,
        mustBuild && `<app_note>The user wants the plan now. Return status "plan", not questions. Make reasonable assumptions for anything unknown and list them in "assumptions". If they never described their equipment, go by the exercises in their history, or else assume a full gym, and record that in profile.equipment.</app_note>`
    ].filter(Boolean).join('\n\n');

    return req.messages.map((m, i) => ({
        role: m.role,
        content: i === req.messages.length - 1 && context ? `${context}\n\n${m.text}` : m.text
    }));
}

function callModel(
    client: Anthropic,
    system: string,
    messages: Anthropic.Beta.BetaMessageParam[],
    signal: AbortSignal,
    onWriting: () => void
) {
    const params = {
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        output_config: { effort: EFFORT, format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
        // If a safety classifier wrongly declines, the API retries on another model
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default', // newer than the installed SDK's types, hence the cast
        messages
    } as Anthropic.Beta.MessageCreateParamsNonStreaming;

    const stream = client.beta.messages.stream(params, { signal });
    let writing = false;
    stream.on('text', (_delta, snapshot) => {
        if (!writing && /"status"\s*:\s*"plan"/.test(snapshot)) {
            writing = true;
            onWriting();
        }
    });
    return stream.finalMessage();
}

/** Last resort: drop exercises the user can't do, rather than ever showing them. */
function removeUndoableExercises(plan: any, profile: TrainingProfile): string[] {
    const problems = findEquipmentProblems(plan.exercisesPerType, profile.equipment);
    if (!problems.length) return [];
    const bad = new Set(problems.map(p => p.name));
    for (const [workout, exs] of Object.entries(plan.exercisesPerType as Record<string, any[]>)) {
        const kept = exs.filter(ex => !bad.has(ex.name));
        if (kept.length < Math.min(3, exs.length)) {
            throw new CoachError(`I couldn't build a full "${workout}" session with only your equipment. Tell me a bit more about what you have, or try fewer training days.`);
        }
        plan.exercisesPerType[workout] = kept;
    }
    return problems.map(p => `Removed: ${p.message}. Ask me for a replacement if you'd like one.`);
}

export async function runCoach(
    client: Anthropic,
    req: CoachRequest,
    onStage: (stage: CoachStage) => void,
    clientSignal: AbortSignal
): Promise<CoachResult> {
    const started = Date.now();
    const deadline = AbortSignal.timeout(DEADLINE_MS);
    const signal = AbortSignal.any([deadline, clientSignal]);

    const isEdit = !!req.currentPlan;
    const known = req.profile ? sanitizeProfile(req.profile) : null;
    const rounds = req.messages.filter(m => m.asked).length;
    const mustBuild = !isEdit && (!!req.skipQuestions || rounds >= MAX_QUESTION_ROUNDS);

    const system = SYSTEM_PROMPT + EQUIPMENT_PROMPT + buildLibraryPrompt(req.exerciseLibrary);
    // Append-only: the API rejects thinking blocks replayed after an edited history
    const messages = buildMessages(req, known, mustBuild);

    let best: { result: CoachResult; hard: string[]; soft: string[] } | null = null;
    let equipment: TrainingProfile['equipment'] | null = null;
    let lastProblem = '';

    onStage('thinking');
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0 && Date.now() - started > LAST_RETRY_START_MS) break;

        let response: Anthropic.Beta.BetaMessage;
        try {
            response = await callModel(client, system, messages, signal, () => attempt === 0 && onStage('writing'));
        } catch (err) {
            // A correction that fails shouldn't lose a plan we already have
            if (best && !clientSignal.aborted) {
                console.warn('generate-meso: correction failed, using earlier plan', err);
                break;
            }
            if (deadline.aborted) throw new CoachError('The AI took too long to respond. Try again, or ask for something simpler.');
            throw err;
        }

        const stop = response.stop_reason as string | null; // newer values than the SDK's type
        if (stop !== 'end_turn') {
            console.warn('generate-meso: no usable output', { stop, attempt });
            if (best) break;
            if (stop === 'refusal') throw new CoachError("The AI declined to answer that request. Try rephrasing it.");
            if (stop === 'max_tokens') throw new CoachError('The plan was cut off before it finished. Try again, or ask for fewer training days or exercises.');
            lastProblem = 'the response was incomplete';
            continue; // output never matched the schema: discard it and ask again
        }

        let out: any;
        try {
            const text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').at(-1)?.text;
            out = JSON.parse(text ?? '');
        } catch {
            if (best) break;
            lastProblem = 'the response was unreadable';
            continue;
        }

        const profile = sanitizeProfile(out.profile);
        // A correction may not "fix" a plan by deciding the user owns more equipment
        if (equipment && equipment.access !== 'unknown') profile.equipment = equipment;
        else equipment = profile.equipment;

        let hard: string[] = [];
        let soft: string[] = [];

        if (out.status === 'questions' || !out.plan) {
            if (!mustBuild && !best) {
                return {
                    message: out.message,
                    questions: (out.questions as CoachQuestion[]).slice(0, MAX_QUESTIONS),
                    proposedPlan: null,
                    profile,
                    warnings: []
                };
            }
            hard = ['Return status "plan" with a complete plan, not questions.'];
        } else {
            try {
                const plan = fromModelPlan(out.plan);
                useLibraryNames(plan, req.exerciseLibrary);
                hard = [...findProfileViolations(plan, profile), ...findConstraintViolations(plan, req.constraints)];
                if (!isEdit) {
                    soft = findQualityIssues(plan, profile);
                    if (profile.equipment.access === 'unknown') {
                        hard.push("You don't know what equipment the user has. Ask with status \"questions\", or if they told you to decide, record your assumption in profile.equipment.");
                    }
                }
                const better = !best || hard.length < best.hard.length || (hard.length === best.hard.length && soft.length < best.soft.length);
                if (better) {
                    best = { result: { message: out.message, questions: [], proposedPlan: plan, profile, warnings: [] }, hard, soft };
                }
            } catch (e: any) {
                hard = [e.message ?? 'The plan was malformed.'];
            }
        }

        if (!hard.length && !soft.length) break;
        lastProblem = [...hard, ...soft][0];
        console.warn('generate-meso: correcting plan', { attempt, hard, soft });
        onStage('fixing');
        messages.push(
            { role: 'assistant', content: response.content as Anthropic.Beta.BetaContentBlockParam[] },
            {
                role: 'user',
                content: `<app_note>The app checked that response and found problems. Fix them and return the complete response again, keeping everything else the same. The user hasn't seen the previous version, so don't mention it.\n- ${[...hard, ...soft].join('\n- ')}</app_note>`
            }
        );
    }

    if (!best) throw new CoachError(`Couldn't build a plan (${lastProblem || 'unknown reason'}). Try again.`);

    const { result, soft } = best;
    const removed = removeUndoableExercises(result.proposedPlan, result.profile);
    // Re-check, since removals settle the equipment problems
    const remaining = [
        ...findProfileViolations(result.proposedPlan, result.profile),
        ...findConstraintViolations(result.proposedPlan, req.constraints)
    ];
    result.warnings = [...removed, ...remaining, ...soft];
    return result;
}
