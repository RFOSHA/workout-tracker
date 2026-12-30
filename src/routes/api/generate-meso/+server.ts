import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { env } from '$env/dynamic/private';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { runCoach, CoachError, type CoachRequest } from '$lib/server/mesoCoach';

const MAX_MESSAGES = 60;          // max turns in a single conversation
const MAX_MSG_CHARS = 20_000;     // rejected, never silently truncated
const MAX_BODY_CHARS = 400_000;
const HEARTBEAT_MS = 10_000;

function describeError(err: unknown): string {
    if (err instanceof CoachError) return err.message;
    if (err instanceof Anthropic.RateLimitError) return 'The AI is busy right now — wait a few seconds and try again.';
    if (err instanceof Anthropic.AuthenticationError) return "The server's Anthropic API key was rejected — check ANTHROPIC_API_KEY.";
    if (err instanceof Anthropic.APIConnectionError) return "The server couldn't reach the AI service — check your internet connection.";
    if (err instanceof Anthropic.InternalServerError) return 'The AI service is having trouble right now — try again in a minute.';
    if (err instanceof Anthropic.APIError) return `AI service error (${err.status ?? 'unknown'}). Try again.`;
    return 'Something went wrong while building your plan. Try again.';
}

/** Returns a message for the user if the body isn't usable. */
function validateBody(body: any): string | null {
    const { messages, exerciseLibrary, trainingHistory } = body ?? {};
    if (!Array.isArray(messages) || !messages.length) return 'Invalid request body';
    if (messages.length > MAX_MESSAGES) return 'This conversation is too long — start over to continue.';
    if (messages.some((m: any) => !['user', 'assistant'].includes(m?.role) || typeof m.text !== 'string' || !m.text.trim())) return 'Invalid request body';
    if (messages[0].role !== 'user' || messages.at(-1).role !== 'user') return 'Invalid request body';
    if (messages.some((m: any) => m.text.length > MAX_MSG_CHARS)) return 'That message is too long — try shortening it.';
    if (exerciseLibrary != null && (!Array.isArray(exerciseLibrary) || exerciseLibrary.some((e: any) => typeof e?.name !== 'string'))) return 'Invalid request body';
    if (trainingHistory != null && (typeof trainingHistory !== 'string' || trainingHistory.length > MAX_MSG_CHARS)) return 'Invalid request body';
    return null;
}

/**
 * Runs one turn of the AI coach. Replies with newline-delimited JSON so the browser can show
 * progress and the connection stays alive during long generations:
 *   {type:'status', stage} | {type:'ping'} | {type:'result', ...CoachResult} | {type:'error', error}
 */
export const POST: RequestHandler = async ({ request }) => {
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

    let body: any;
    try {
        const text = await request.text();
        if (text.length > MAX_BODY_CHARS) return json({ error: 'That request is too large.' }, { status: 413 });
        body = JSON.parse(text);
    } catch {
        return json({ error: 'Invalid request body' }, { status: 400 });
    }
    const invalid = validateBody(body);
    if (invalid) return json({ error: invalid }, { status: 400 });

    const coachRequest: CoachRequest = {
        messages: body.messages.map((m: any) => ({ role: m.role, text: m.text, asked: m.asked === true })),
        currentPlan: body.currentPlan ?? undefined,
        profile: body.profile ?? undefined,
        trainingHistory: body.trainingHistory || undefined,
        exerciseLibrary: body.exerciseLibrary ?? [],
        constraints: body.constraints ?? undefined,
        skipQuestions: body.skipQuestions === true
    };

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const abort = new AbortController();
    const encoder = new TextEncoder();
    let heartbeat: ReturnType<typeof setInterval>;

    const stream = new ReadableStream({
        async start(controller) {
            const send = (event: Record<string, unknown>) => {
                if (!abort.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
            };
            heartbeat = setInterval(() => send({ type: 'ping' }), HEARTBEAT_MS);
            try {
                const result = await runCoach(client, coachRequest, stage => send({ type: 'status', stage }), abort.signal);
                send({ type: 'result', ...result });
            } catch (err) {
                if (!abort.signal.aborted) {
                    console.error('generate-meso:', err);
                    send({ type: 'error', error: describeError(err) });
                }
            } finally {
                clearInterval(heartbeat);
                if (!abort.signal.aborted) controller.close();
            }
        },
        cancel() {
            // The user left or cancelled: stop paying for a plan nobody will see
            clearInterval(heartbeat);
            abort.abort();
        }
    });

    return new Response(stream, {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' }
    });
};
