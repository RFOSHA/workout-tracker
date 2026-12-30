// Browser side of /api/generate-meso, shared by the AI Builder and the next-block wizard.
import { supabase } from '$lib/supabaseClient';
import type { CoachQuestion, TrainingProfile } from './trainingProfile';

export type CoachStage = 'thinking' | 'writing' | 'fixing';

export interface CoachMessage {
    role: 'user' | 'assistant';
    text: string;
    /** True on assistant messages that asked questions. */
    asked?: boolean;
}

export interface CoachReply {
    message: string;
    questions: CoachQuestion[];
    proposedPlan: any | null;
    profile: TrainingProfile;
    warnings: string[];
}

export interface CoachRequestBody {
    messages: CoachMessage[];
    currentPlan?: any;
    profile?: TrainingProfile | null;
    trainingHistory?: string;
    exerciseLibrary: { name: string; muscle_group: string }[];
    skipQuestions?: boolean;
}

// The server gives up first (280s); this only catches a connection that has gone quiet
const SILENCE_TIMEOUT_MS = 45_000;

export const STAGE_LABELS: Record<CoachStage, string> = {
    thinking: 'Thinking it through…',
    writing: 'Writing your plan…',
    fixing: 'Checking it against your equipment and schedule…'
};

/** What the assistant said, including its questions, as plain text for the conversation history. */
export function replyAsText(reply: CoachReply): string {
    return [reply.message, ...reply.questions.map(q => `- ${q.question}${q.options.length ? ` (${q.options.join(' / ')})` : ''}`)].filter(Boolean).join('\n') || 'Done.';
}

export async function askCoach(
    body: CoachRequestBody,
    onStage: (stage: CoachStage) => void = () => {},
    signal?: AbortSignal
): Promise<CoachReply> {
    let token: string | undefined;
    try {
        const { data } = await supabase.auth.getSession();
        token = data.session?.access_token;
    } catch {
        throw new Error("Couldn't verify your login — check your internet connection and try again.");
    }
    if (!token) throw new Error("You're signed out — please log in again.");

    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) cancel();
    let timer: ReturnType<typeof setTimeout>;
    const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(cancel, SILENCE_TIMEOUT_MS);
    };

    try {
        resetTimer();
        const res = await fetch('/api/generate-meso', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
            signal: controller.signal
        });
        if (!res.ok || !res.body) {
            const data = await res.json().catch(() => null);
            throw new CoachReplyError(data?.error ?? `The server returned an unexpected response (HTTP ${res.status}).`);
        }

        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            resetTimer();
            buffer += value;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (!line) continue;
                const event = JSON.parse(line);
                if (event.type === 'status') onStage(event.stage);
                else if (event.type === 'error') throw new CoachReplyError(event.error);
                else if (event.type === 'result') return event as CoachReply;
            }
        }
        throw new CoachReplyError('The connection closed before the AI finished. Try again.');
    } catch (e: any) {
        if (e instanceof CoachReplyError) throw e;
        if (e?.name === 'AbortError') {
            throw new Error(signal?.aborted ? 'Cancelled.' : 'The AI stopped responding. Try again.');
        }
        throw new Error("Lost the connection to the server. Check your internet and try again.");
    } finally {
        clearTimeout(timer!);
        signal?.removeEventListener('abort', cancel);
    }
}

class CoachReplyError extends Error {}
