<script lang="ts">
  import { createEventDispatcher, onDestroy, onMount, tick } from "svelte";
  import { Bot, Send, CheckCircle, RotateCcw, Dumbbell, Calendar, ChevronDown, ChevronUp, Sparkles, AlertTriangle, Check } from "lucide-svelte";
  import { supabase } from "$lib/supabaseClient";
  import { askCoach, replyAsText, STAGE_LABELS, type CoachMessage, type CoachStage } from "$lib/utils/mesoCoachClient";
  import { fetchPastMesoSummaries, formatPastMesos } from "$lib/utils/mesoHistory";
  import { EQUIPMENT } from "$lib/utils/equipment";
  import { weeklySets } from "$lib/utils/mesoStructure";
  import type { CoachQuestion, TrainingProfile } from "$lib/utils/trainingProfile";

  export let exerciseLibrary: { name: string; muscle_group: string }[] = [];

  const dispatch = createEventDispatcher();

  const NO_MESO_ID = "00000000-0000-0000-0000-000000000000";
  const STARTERS = [
    "6-week push/pull/legs for hypertrophy, 6 days a week, commercial gym",
    "Get stronger training at home, 3 days a week",
    "I'm new to lifting and not sure where to start"
  ];

  // ─── State ───────────────────────────────────────────────────────────────
  // `text` is what the AI reads; `display` overrides what's shown in the bubble
  type ChatMsg = CoachMessage & { display?: string };
  let messages: ChatMsg[] = [];
  let profile: TrainingProfile | null = null;
  let trainingHistory = "";

  let input = "";
  let loading = false;
  let stage: CoachStage = "thinking";
  let errorMsg = "";
  let proposedPlan: any = null;
  let warnings: string[] = [];

  // Questions waiting for an answer, with the options picked so far
  let questions: CoachQuestion[] = [];
  let picked: string[][] = [];

  // Which day's exercise list is currently open (null = all collapsed)
  let expandedDay: number | null = null;

  let chatEl: HTMLDivElement;
  let inputEl: HTMLTextAreaElement;
  let request: AbortController | null = null;
  let historyLoaded: Promise<void> = Promise.resolve();

  onMount(() => {
    // Past blocks let the coach suggest real starting weights and skip questions they answer
    historyLoaded = fetchPastMesoSummaries(supabase, NO_MESO_ID)
      .then(past => { trainingHistory = formatPastMesos(past).trim().slice(0, 20_000); })
      .catch(e => console.warn("Couldn't load training history for the AI", e));
  });
  onDestroy(() => request?.abort());

  // ─── Helpers ─────────────────────────────────────────────────────────────
  async function scrollToBottom() {
    await tick();
    chatEl?.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });
  }

  // Start of the latest reply, so long questions and plans are read from the top
  async function scrollToReply() {
    await tick();
    const replies = chatEl?.querySelectorAll<HTMLElement>("[data-reply]");
    const last = replies?.[replies.length - 1];
    if (last) chatEl.scrollBy({ top: last.getBoundingClientRect().top - chatEl.getBoundingClientRect().top, behavior: "smooth" });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  function togglePick(i: number, option: string) {
    const current = picked[i];
    if (current.includes(option)) picked[i] = current.filter(o => o !== option);
    else picked[i] = questions[i].multiSelect ? [...current, option] : [option];
  }

  $: hasPicks = picked.some(p => p.length > 0);
  $: canSend = !loading && (input.trim().length > 0 || hasPicks);

  // ─── Send message ────────────────────────────────────────────────────────
  async function send(options: { skipQuestions?: boolean } = {}) {
    if (loading) return;
    const typed = input.trim();
    const answers = questions
      .map((q, i) => ({ question: q.question, answer: picked[i].join(", ") }))
      .filter(a => a.answer);

    const parts = answers.map(a => `${a.question} ${a.answer}`);
    if (typed) parts.push(typed);
    if (options.skipQuestions) parts.push("Use your best judgment for anything I haven't answered and build the plan now.");
    if (!parts.length) return;

    const shown = [...answers.map(a => a.answer), ...(typed ? [typed] : []), ...(options.skipQuestions ? ["Just build it"] : [])];
    // Kept so a failed request can be retried without retyping anything
    const before = { messages, questions, picked, input };

    messages = [...messages, { role: "user", text: parts.join("\n"), display: shown.join("\n") }];
    input = "";
    questions = [];
    picked = [];
    errorMsg = "";
    stage = "thinking";
    loading = true;
    request = new AbortController();
    scrollToBottom();

    try {
      await historyLoaded;
      const reply = await askCoach(
        {
          messages: messages.map(({ role, text, asked }) => ({ role, text, asked })),
          currentPlan: proposedPlan ?? undefined,
          profile,
          trainingHistory,
          exerciseLibrary,
          skipQuestions: options.skipQuestions
        },
        s => (stage = s),
        request.signal
      );

      profile = reply.profile;
      messages = [...messages, {
        role: "assistant",
        text: replyAsText(reply),
        display: reply.message || "A few quick questions:",
        asked: reply.questions.length > 0
      }];

      if (reply.proposedPlan) {
        proposedPlan = reply.proposedPlan;
        warnings = reply.warnings;
        expandedDay = null;
      } else {
        questions = reply.questions;
        picked = questions.map(() => []);
      }
    } catch (e: any) {
      errorMsg = e.message ?? "Something went wrong. Please try again.";
      ({ messages, questions, picked, input } = before);
    } finally {
      loading = false;
      request = null;
      await tick();
      inputEl?.focus({ preventScroll: true });
      await (errorMsg ? scrollToBottom() : scrollToReply());
    }
  }

  // "8-12" → "8-12 reps", but leave "30-45 sec" alone
  const repsLabel = (range: string) => (/\d$/.test(range) ? `${range} reps` : range);

  // ─── Accept plan ─────────────────────────────────────────────────────────
  function acceptPlan() {
    if (!proposedPlan) return;
    dispatch("accept", {
      config: { ...proposedPlan.config, startDate: new Date().toISOString().split("T")[0] },
      schedule: proposedPlan.schedule,
      deloadConfig: proposedPlan.deloadConfig,
      exercisesPerType: proposedPlan.exercisesPerType
    });
  }

  function startOver() {
    messages = [];
    profile = null;
    proposedPlan = null;
    warnings = [];
    questions = [];
    picked = [];
    errorMsg = "";
    input = "";
  }

  // ─── Computed plan stats ─────────────────────────────────────────────────
  $: totalWeeks = proposedPlan
    ? proposedPlan.config.totalCycles + (proposedPlan.deloadConfig?.enabled ? proposedPlan.deloadConfig.duration : 0)
    : 0;

  $: liftDays = proposedPlan
    ? proposedPlan.schedule.filter((d: any) => d.type === "lift").length
    : 0;

  $: splitCount = proposedPlan
    ? Object.keys(proposedPlan.exercisesPerType).length
    : 0;

  // What the plan was checked against, so a misunderstanding is easy to spot and correct
  $: equipmentLabel = describeEquipment(profile);
  function describeEquipment(p: TrainingProfile | null): string {
    const eq = p?.equipment;
    if (!eq || eq.access === "unknown") return "";
    const names = (ids: (keyof typeof EQUIPMENT)[]) => ids.map(id => EQUIPMENT[id]).join(", ");
    const limits = eq.limits.map(l => `${EQUIPMENT[l.equipment]} up to ${l.maxLb} lb`).join(", ");
    const base = eq.access === "full_gym"
      ? `Full gym${eq.unavailable.length ? ` without: ${names(eq.unavailable)}` : ""}`
      : eq.access === "bodyweight_only" || !eq.available.length ? "Bodyweight only" : names(eq.available);
    return limits ? `${base} (${limits})` : base;
  }
</script>

<!-- ── Layout ─────────────────────────────────────────────────────────────── -->
<div class="flex flex-col h-full">

  <!-- ── Chat thread ──────────────────────────────────────────────────────── -->
  <div bind:this={chatEl} class="flex-1 overflow-y-auto space-y-4 pr-1 pb-4">

    <!-- Greeting bubble -->
    {#if messages.length === 0}
      <div class="flex items-start gap-3">
        <div class="bg-blue-900/40 border border-blue-700/50 p-2 rounded-xl shrink-0">
          <Bot size={20} class="text-blue-400" />
        </div>
        <div class="bg-gray-800 border border-gray-700 rounded-2xl rounded-tl-sm px-4 py-3 text-sm text-gray-200 leading-relaxed max-w-[85%]">
          Hey! I'm your AI training coach. Tell me your goal, how many days you can train, and what
          equipment you have. I'll ask if I need anything else, then design the whole block for you.
        </div>
      </div>
      {#if !loading}
        <div class="flex flex-wrap gap-2 pl-12">
          {#each STARTERS as starter}
            <button
              on:click={() => { input = starter; inputEl?.focus(); }}
              class="text-xs text-left px-3 py-2 rounded-lg border border-gray-700 bg-gray-800/60 text-gray-400 hover:text-white hover:border-blue-500/60 transition-colors"
            >{starter}</button>
          {/each}
        </div>
      {/if}
    {/if}

    <!-- Messages -->
    {#each messages as msg}
      {#if msg.role === "user"}
        <div class="flex justify-end">
          <div class="bg-blue-600 text-white rounded-2xl rounded-br-sm px-4 py-3 text-sm max-w-[80%] leading-relaxed whitespace-pre-wrap">{msg.display ?? msg.text}</div>
        </div>
      {:else}
        <div class="flex items-start gap-3" data-reply>
          <div class="bg-blue-900/40 border border-blue-700/50 p-2 rounded-xl shrink-0">
            <Bot size={20} class="text-blue-400" />
          </div>
          <div class="bg-gray-800 border border-gray-700 rounded-2xl rounded-tl-sm px-4 py-3 text-sm text-gray-200 leading-relaxed max-w-[85%] whitespace-pre-wrap">{msg.display ?? msg.text}</div>
        </div>
      {/if}
    {/each}

    <!-- Loading indicator -->
    {#if loading}
      <div class="flex items-start gap-3">
        <div class="bg-blue-900/40 border border-blue-700/50 p-2 rounded-xl shrink-0">
          <Bot size={20} class="text-blue-400" />
        </div>
        <div class="bg-gray-800 border border-gray-700 rounded-2xl rounded-tl-sm px-4 py-3">
          <div class="flex gap-1.5 items-center h-5">
            <span class="w-2 h-2 bg-blue-400 rounded-full animate-bounce" style="animation-delay:0ms"></span>
            <span class="w-2 h-2 bg-blue-400 rounded-full animate-bounce" style="animation-delay:150ms"></span>
            <span class="w-2 h-2 bg-blue-400 rounded-full animate-bounce" style="animation-delay:300ms"></span>
            <span class="text-xs text-gray-400 ml-1.5" aria-live="polite">{STAGE_LABELS[stage]}</span>
          </div>
          {#if stage !== "thinking"}
            <p class="text-[10px] text-gray-500 mt-1">This can take a minute or two.</p>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Questions from the coach -->
    {#if questions.length && !loading}
      <div class="ml-12 space-y-4 bg-gray-800/60 border border-blue-800/50 rounded-2xl p-4">
        {#each questions as q, i}
          <fieldset>
            <legend class="text-sm font-bold text-white mb-2">
              {q.question}
              {#if q.multiSelect}<span class="text-[10px] text-gray-500 font-normal ml-1">pick any</span>{/if}
            </legend>
            <div class="flex flex-wrap gap-2">
              {#each q.options as option}
                {@const selected = picked[i].includes(option)}
                <button
                  on:click={() => togglePick(i, option)}
                  aria-pressed={selected}
                  class="flex items-center gap-1 text-xs px-3 py-2 rounded-lg border transition-colors
                         {selected ? 'bg-blue-600 border-blue-500 text-white' : 'bg-gray-900/60 border-gray-700 text-gray-300 hover:border-blue-600/60'}"
                >
                  {#if selected}<Check size={12} />{/if}{option}
                </button>
              {/each}
            </div>
          </fieldset>
        {/each}
        <div class="flex gap-2">
          <button
            on:click={() => send()}
            disabled={!canSend}
            class="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-500 text-white text-sm font-bold transition-colors"
          >Send answers</button>
          {#if !proposedPlan}
            <button
              on:click={() => send({ skipQuestions: true })}
              class="px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm font-bold transition-colors"
            >Just build it</button>
          {/if}
        </div>
        <p class="text-[10px] text-gray-500">Something else to add? Type it below. It's sent along with your picks.</p>
      </div>
    {/if}

    <!-- Error -->
    {#if errorMsg}
      <div class="text-center text-xs text-red-400 bg-red-900/20 border border-red-800/40 rounded-lg p-3">
        {errorMsg}
      </div>
    {/if}

    <!-- ── Plan Preview Card ─────────────────────────────────────────────── -->
    {#if proposedPlan}
      <div class="bg-gradient-to-br from-gray-800 to-gray-800/60 border border-green-700/50 rounded-2xl overflow-hidden shadow-lg">

        <!-- Card header -->
        <div class="bg-green-900/30 border-b border-green-700/30 px-4 py-3 flex items-center gap-2">
          <Sparkles size={18} class="text-green-400" />
          <span class="font-bold text-green-300 text-sm">Plan Ready</span>
        </div>

        <div class="p-4 space-y-4">
          <!-- Name + summary -->
          <div>
            <h3 class="text-lg font-black text-white mb-1">{proposedPlan.config.mesoName}</h3>
            <p class="text-sm text-gray-400 leading-relaxed">{proposedPlan.summary}</p>
          </div>

          {#if warnings.length}
            <div class="flex gap-2 bg-yellow-900/20 border border-yellow-700/40 rounded-xl p-3 text-xs text-yellow-200">
              <AlertTriangle size={14} class="shrink-0 mt-0.5" />
              <div class="space-y-1">
                <p class="font-bold">Worth checking before you accept:</p>
                {#each warnings as w}<p>• {w}</p>{/each}
              </div>
            </div>
          {/if}

          {#if proposedPlan.changes?.length}
            <div class="bg-blue-900/20 border border-blue-800/40 rounded-xl p-3 text-xs text-blue-200 space-y-1">
              <p class="font-bold">What changed</p>
              {#each proposedPlan.changes as c}<p>• {c}</p>{/each}
            </div>
          {/if}

          {#if equipmentLabel || proposedPlan.assumptions?.length}
            <div class="bg-gray-900/60 rounded-xl p-3 text-xs text-gray-400 space-y-1">
              {#if equipmentLabel}
                <p><span class="font-bold text-gray-300">Built for:</span> {equipmentLabel}</p>
              {/if}
              {#if proposedPlan.assumptions?.length}
                <p class="font-bold text-gray-300">I assumed</p>
                {#each proposedPlan.assumptions as a}<p>• {a}</p>{/each}
              {/if}
              <p class="text-gray-500">Anything wrong? Tell me below and I'll fix the plan.</p>
            </div>
          {/if}

          <!-- Stats row -->
          <div class="grid grid-cols-3 gap-2">
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <Calendar size={15} class="text-blue-400 mx-auto mb-1" />
              <div class="text-xl font-black text-white">{totalWeeks}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Weeks</div>
            </div>
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <Dumbbell size={15} class="text-purple-400 mx-auto mb-1" />
              <div class="text-xl font-black text-white">{liftDays}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Days/Wk</div>
            </div>
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <div class="text-xl font-black text-white">{splitCount}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Splits</div>
            </div>
          </div>

          <!-- Weekly schedule — tap any lift day to see its exercises -->
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
              Weekly Schedule <span class="normal-case text-gray-600 font-normal">(tap a day to inspect)</span>
            </p>
            <div class="space-y-1.5">
              {#each proposedPlan.schedule as day}
                {#if day.type === "lift" && day.workoutName}
                  {@const exercises = (proposedPlan.exercisesPerType[day.workoutName] ?? []) as any[]}
                  {@const isOpen = expandedDay === day.dayIndex}
                  <div>
                    <button
                      on:click={() => expandedDay = isOpen ? null : day.dayIndex}
                      class="w-full flex items-center justify-between bg-gray-900/60 rounded-xl px-3 py-2.5
                             border transition-colors
                             {isOpen ? 'border-blue-600/60 bg-blue-950/20' : 'border-gray-700/50 hover:border-blue-700/40'}"
                    >
                      <div class="flex items-center gap-2.5">
                        <span class="text-[10px] text-gray-500 font-mono shrink-0 w-9 text-left">Day {day.dayIndex}</span>
                        <span class="text-sm font-bold text-white">{day.workoutName}</span>
                        <span class="text-[10px] text-gray-600">{exercises.length} exercises</span>
                      </div>
                      {#if isOpen}
                        <ChevronUp size={14} class="text-blue-400 shrink-0" />
                      {:else}
                        <ChevronDown size={14} class="text-gray-500 shrink-0" />
                      {/if}
                    </button>

                    {#if isOpen}
                      <div class="mt-1 ml-3 bg-gray-900/50 rounded-xl border border-gray-800/60 overflow-hidden">
                        {#each exercises as ex, i}
                          <div class="flex items-center justify-between px-3 py-2
                                      {i < exercises.length - 1 ? 'border-b border-gray-800/50' : ''}">
                            <div class="min-w-0">
                              <span class="text-sm text-gray-200">{ex.name}</span>
                              {#if ex.supersetGroup}<span class="text-[10px] text-purple-300 ml-1">superset {ex.supersetGroup}</span>{/if}
                              <p class="text-[10px] text-gray-500">
                                {#if ex.repRange}{repsLabel(ex.repRange)}{/if}
                                {#if ex.startWeight}· start {ex.startWeight} lb{ex.startReps ? ` × ${ex.startReps}` : ""}{/if}
                              </p>
                            </div>
                            <span class="text-xs text-gray-500 font-mono shrink-0 ml-2 text-right" title="Sets in each training week">
                              {ex.progressionType === "manual"
                                ? weeklySets(ex, proposedPlan.config.totalCycles).join("·")
                                : `${ex.startSets}→${ex.endSets}`} sets
                            </span>
                          </div>
                        {/each}
                      </div>
                    {/if}
                  </div>
                {:else}
                  <div class="flex items-center justify-between bg-gray-900/20 rounded-xl px-3 py-2 border border-gray-800/30">
                    <span class="text-[10px] text-gray-600 font-mono w-9">Day {day.dayIndex}</span>
                    <span class="text-xs text-gray-700 italic">Rest</span>
                  </div>
                {/if}
              {/each}
            </div>
          </div>

          <!-- Action buttons -->
          <div class="flex gap-3 pt-1">
            <button
              on:click={() => inputEl?.focus()}
              disabled={loading}
              class="flex-1 disabled:opacity-50 flex items-center justify-center gap-2 py-3 rounded-xl
                     bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm font-bold transition-colors"
            >
              <RotateCcw size={16} /> Change it
            </button>
            <button
              on:click={acceptPlan}
              disabled={loading}
              class="flex-1 disabled:opacity-50 flex items-center justify-center gap-2 py-3 rounded-xl
                     bg-green-600 hover:bg-green-500 text-white text-sm font-bold transition-colors"
            >
              <CheckCircle size={16} /> Accept Plan
            </button>
          </div>
        </div>
      </div>
    {/if}
  </div>

  <!-- ── Input row ─────────────────────────────────────────────────────────── -->
  <div class="shrink-0 pt-3 border-t border-gray-700">
    <div class="flex gap-2 items-end">
      <textarea
        bind:this={inputEl}
        bind:value={input}
        on:keydown={handleKeydown}
        placeholder={proposedPlan ? "Ask for a change, e.g. swap lunges for step-ups" : questions.length ? "Add anything else…" : "Goal, days per week, equipment…"}
        rows="2"
        disabled={loading}
        class="flex-1 resize-none bg-gray-800 border border-gray-600 rounded-xl px-4 py-3 text-sm text-white
               placeholder-gray-500 focus:outline-none focus:border-blue-500 transition-colors disabled:opacity-50"
      ></textarea>
      <button
        on:click={() => send()}
        disabled={!canSend}
        class="shrink-0 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-500
               text-white p-3 rounded-xl transition-colors"
        aria-label="Send"
      >
        <Send size={18} />
      </button>
    </div>
    <p class="text-[10px] text-gray-600 mt-1.5 text-center">
      Enter to send · Shift+Enter for newline
      {#if messages.length && !loading}· <button on:click={startOver} class="underline hover:text-gray-400">Start over</button>{/if}
    </p>
  </div>
</div>
