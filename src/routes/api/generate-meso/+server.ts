import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { env } from '$env/dynamic/private';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { sanitizePlan, findConstraintViolations, type PlanConstraints } from '$lib/utils/planValidation';
import { MUSCLE_GROUPS } from '$lib/constants';

const MODEL = 'claude-sonnet-4-6';
const MAX_MESSAGES = 40;        // max turns in a single meso conversation
const MAX_MSG_CHARS = 20_000;   // max characters per user message (rejected, never silently truncated)

const SYSTEM_PROMPT = `You are an expert strength and conditioning coach specializing in hypertrophy mesocycle programming. Help users design effective 4-12 week training blocks.

Always call propose_mesocycle immediately to generate the plan — never ask clarifying questions first. If information is missing or ambiguous, make a reasonable assumption based on training best practices and proceed.

USER CONSTRAINTS ARE HARD RULES: When the user's message contains a "HARD CONSTRAINTS" section, every item in it must be satisfied exactly (exercises to keep must appear, exercises to drop/swap must not appear, day counts and week counts must match). Preferences in other sections are soft guidance.

REVISIONS ARE EDITS, NOT REWRITES: If the conversation already contains a previous propose_mesocycle call (yours) and the user is now asking for a change, treat their message as a request to edit that exact plan — not a chance to redesign it. Copy every field of the previous tool call verbatim (same mesoName, schedule, exercise names, sets, startWeight/startReps, supersetGroup, deload settings, everything) and only change what the user specifically asked for. If they say "keep everything else the same," that is a hard constraint: touch nothing but the requested change. Do not rename workouts, swap exercises, adjust sets/weights, or restructure the schedule unless the user's request requires it.

CHANGE LOG: Always fill "changes" with short bullet-style strings describing exactly what differs from the user's previous plan (first generation) or from your previous proposal (revisions). Be concrete ("Swapped Leg Extension → Bulgarian Split Squat on Legs", "Bench Press 3→5 sets became 4→6 sets"). If nothing changed in an area, don't mention it.

EXERCISE NAMING: Use standard gym exercise names (e.g., "Barbell Squat", "Bench Press", "Lat Pulldown", "Romanian Deadlift", "Incline Dumbbell Press", "Cable Row", "Leg Press", "Tricep Pushdown", "Bicep Curls", "Lateral Raises", "Face Pulls", "Leg Curls", "Calf Raises"). When the user's previous plan used an exercise, reuse its exact name.

PROGRAMMING RULES:
- microcycleDays = liftingDays + restDays (usually 7)
- schedule must have exactly microcycleDays entries with dayIndex 1 through microcycleDays
- workoutTypes = count of unique workout names (PPL = 3, Upper/Lower = 2, Full Body = 1 or 2)
- exercisesPerType keys must exactly match workoutName values in schedule
- Compound lifts first, isolation second. 4-6 exercises per session unless the user sets a different limit.
- startSets 3-4, endSets 4-6 for progressive overload across the mesocycle
- Weekly set counts: with progressionType "manual", week N uses manualSets[N-1] exactly (manualSets must have totalCycles entries). With "linear", week N uses round(startSets + (endSets - startSets) * (N-1)/(totalCycles-1)). When asked to change sets in specific weeks, start from the CURRENT week-by-week numbers, change only the weeks requested, and use manual progression. If you change totalCycles on a manual exercise, extend/shorten manualSets to match while keeping the progression shape.
- Supersets: exercises sharing the same positive supersetGroup number within a workout are performed back to back. Preserve existing supersets unless asked to change them.
- Default totalCycles = 6 unless specified. Include deload at end (reduceSets: 50, reduceWeight: 10, reduceReps: 0) unless told otherwise.
- For each exercise, suggest a realistic Week 1 startWeight (lbs) and startReps. If the user's message gives you their best set for that exact exercise (or a close variant, e.g. Barbell Squat -> Front Squat), base the suggestion on that — typically ~85-90% of the best weight at slightly higher reps, since Week 1 should leave room to progress. Otherwise estimate conservatively from related lifts and typical loading ratios (isolation < compound). Omit startWeight/startReps only if you truly have no basis to estimate.`;

const PROPOSE_TOOL: Anthropic.Tool = {
    name: 'propose_mesocycle',
    description: 'Generate and propose a complete mesocycle plan.',
    input_schema: {
        type: 'object',
        required: ['summary', 'changes', 'config', 'schedule', 'exercisesPerType', 'deloadConfig'],
        properties: {
            summary: {
                type: 'string',
                description: '2-3 sentence plain-English summary of the plan (split type, duration, training philosophy).'
            },
            changes: {
                type: 'array',
                items: { type: 'string' },
                description: 'Concrete list of what changed vs. the previous plan / previous proposal.'
            },
            config: {
                type: 'object',
                required: ['mesoName', 'microcycleDays', 'liftingDays', 'restDays', 'workoutTypes', 'totalCycles'],
                properties: {
                    mesoName: { type: 'string' },
                    microcycleDays: { type: 'integer', minimum: 4, maximum: 10 },
                    liftingDays: { type: 'integer', minimum: 1, maximum: 7 },
                    restDays: { type: 'integer', minimum: 0, maximum: 6 },
                    workoutTypes: { type: 'integer', minimum: 1, maximum: 7 },
                    totalCycles: { type: 'integer', minimum: 3, maximum: 12 }
                }
            },
            schedule: {
                type: 'array',
                description: 'Exactly microcycleDays entries, dayIndex 1-N',
                items: {
                    type: 'object',
                    required: ['dayIndex', 'type'],
                    properties: {
                        dayIndex: { type: 'integer' },
                        type: { type: 'string', enum: ['rest', 'lift'] },
                        workoutName: { type: 'string' }
                    }
                }
            },
            exercisesPerType: {
                type: 'object',
                description: 'Keys are workout names matching schedule, values are exercise arrays',
                additionalProperties: {
                    type: 'array',
                    items: {
                        type: 'object',
                        required: ['name', 'startSets', 'endSets'],
                        properties: {
                            name: { type: 'string' },
                            startSets: { type: 'integer', minimum: 1, maximum: 8 },
                            endSets: { type: 'integer', minimum: 1, maximum: 10 },
                            isDropset: { type: 'boolean' },
                            progressionType: { type: 'string', enum: ['linear', 'manual'] },
                            manualSets: { type: 'array', items: { type: 'integer' } },
                            supersetGroup: { type: 'integer', description: 'Exercises in the same workout sharing this number are a superset' },
                            muscleGroup: { type: 'string', enum: MUSCLE_GROUPS, description: 'Primary muscle trained' },
                            startWeight: { type: 'number', description: 'Suggested Week 1 working weight in lbs' },
                            startReps: { type: 'integer', description: 'Suggested Week 1 reps per set' }
                        }
                    }
                }
            },
            deloadConfig: {
                type: 'object',
                required: ['enabled', 'duration', 'weeks'],
                properties: {
                    enabled: { type: 'boolean' },
                    duration: { type: 'integer', minimum: 1, maximum: 2 },
                    weeks: {
                        type: 'array',
                        items: {
                            type: 'array',
                            items: {
                                type: 'object',
                                required: ['dayIndex', 'workoutName', 'reduceSets', 'reduceWeight', 'reduceReps'],
                                properties: {
                                    dayIndex: { type: 'integer' },
                                    workoutName: { type: 'string' },
                                    reduceSets: { type: 'integer', minimum: 0, maximum: 100 },
                                    reduceWeight: { type: 'integer', minimum: 0, maximum: 50 },
                                    reduceReps: { type: 'integer', minimum: 0, maximum: 50 }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
};

/** Build the exercise library section of the system prompt, grouped by muscle. */
function buildLibraryPrompt(library: { name: string; muscle_group: string }[]): string {
    if (!library.length) return '';

    const byMuscle: Record<string, string[]> = {};
    for (const ex of library) {
        const group = ex.muscle_group || 'Other';
        if (!byMuscle[group]) byMuscle[group] = [];
        byMuscle[group].push(ex.name);
    }

    const lines = Object.entries(byMuscle)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([group, names]) => `  ${group}: ${names.join(', ')}`);

    return `\nEXERCISE LIBRARY (prefer exercises from this list; only use a name outside it if the user explicitly asks for that exercise):\n${lines.join('\n')}`;
}

async function callModel(client: Anthropic, system: string, messages: Anthropic.MessageParam[]) {
    // Streaming + finalMessage avoids HTTP idle timeouts on long plan generations.
    return client.messages
        .stream({
            model: MODEL,
            max_tokens: 16000,
            system,
            tools: [PROPOSE_TOOL],
            tool_choice: { type: 'tool', name: 'propose_mesocycle' },
            messages
        })
        .finalMessage();
}

function extractPlan(response: Anthropic.Message) {
    const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (!toolUse) return { toolUse: null, plan: null, error: 'No plan was returned.' };
    if (response.stop_reason === 'max_tokens') {
        return { toolUse, plan: null, error: 'The plan was cut off before it finished.' };
    }
    try {
        return { toolUse, plan: { id: toolUse.id, ...sanitizePlan(toolUse.input) }, error: null };
    } catch (e: any) {
        return { toolUse, plan: null, error: e.message ?? 'The plan was malformed.' };
    }
}

export const POST: RequestHandler = async ({ request }) => {
    // ── Auth check ────────────────────────────────────────────────────────
    const authHeader = request.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
        return json({ error: 'You are signed out — please log in again.' }, { status: 401 });
    }
    if (!env.ANTHROPIC_API_KEY) {
        console.error('generate-meso: ANTHROPIC_API_KEY is not set');
        return json({ error: 'AI is not configured on the server (missing ANTHROPIC_API_KEY).' }, { status: 500 });
    }

    const sb = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY);
    const { data: { user }, error: authError } = await sb.auth.getUser(authHeader.slice(7));
    if (authError || !user) {
        return json({ error: 'Your session expired — please log in again.' }, { status: 401 });
    }

    // ── Parse & validate body ─────────────────────────────────────────────
    let body: {
        messages: Anthropic.MessageParam[];
        exerciseLibrary?: { name: string; muscle_group: string }[];
        constraints?: PlanConstraints;
    };
    try {
        body = await request.json();
    } catch {
        return json({ error: 'Invalid request body' }, { status: 400 });
    }
    const { messages, exerciseLibrary = [], constraints } = body;

    if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
        return json({ error: 'This conversation is too long — regenerate to start fresh.' }, { status: 400 });
    }
    if (messages.some(m => typeof m.content === 'string' && m.content.length > MAX_MSG_CHARS)) {
        return json({ error: 'That message is too long — try shortening your instructions.' }, { status: 413 });
    }

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const system = SYSTEM_PROMPT + buildLibraryPrompt(exerciseLibrary);

    try {
        let response = await callModel(client, system, messages);
        let { toolUse, plan, error } = extractPlan(response);
        let violations = plan ? findConstraintViolations(plan, constraints) : [];

        // ── One automatic repair turn if the plan is malformed or breaks a hard constraint ──
        if (toolUse && (error || violations.length)) {
            const problems = error ? [error] : violations;
            console.warn('generate-meso: repairing plan', problems);
            const repairMessages: Anthropic.MessageParam[] = [
                ...messages,
                { role: 'assistant', content: response.content },
                {
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: toolUse.id,
                        is_error: true,
                        content: `Plan rejected. Fix ONLY these problems and call propose_mesocycle again, keeping everything else identical:\n- ${problems.join('\n- ')}`
                    }]
                }
            ];
            const repaired = await callModel(client, system, repairMessages);
            const second = extractPlan(repaired);
            if (second.plan) {
                response = repaired;
                ({ toolUse, plan, error } = second);
                violations = findConstraintViolations(plan, constraints);
            }
        }

        if (!plan) {
            const text = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
            console.error('generate-meso: no usable plan', { stopReason: response.stop_reason, error, text });
            return json({ error: `Couldn't build a plan (${error ?? 'unknown reason'}). Try again.` }, { status: 502 });
        }

        return json({
            // Final assistant turn only — the client appends this to its history
            content: response.content,
            proposedPlan: plan,
            warnings: violations
        });
    } catch (err) {
        console.error('generate-meso: Claude API error', err);
        if (err instanceof Anthropic.RateLimitError) {
            return json({ error: 'The AI is busy right now — wait a few seconds and try again.' }, { status: 429 });
        }
        if (err instanceof Anthropic.AuthenticationError) {
            return json({ error: 'The server\'s Anthropic API key was rejected — check ANTHROPIC_API_KEY.' }, { status: 500 });
        }
        if (err instanceof Anthropic.APIConnectionError) {
            return json({ error: 'The server couldn\'t reach the AI service — check your internet connection.' }, { status: 502 });
        }
        if (err instanceof Anthropic.APIError) {
            return json({ error: `AI service error (${err.status}): ${err.message}` }, { status: 502 });
        }
        return json({ error: (err as Error)?.message ?? 'Unknown error' }, { status: 500 });
    }
};
