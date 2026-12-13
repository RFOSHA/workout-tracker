<script lang="ts">
  import { onMount, tick, createEventDispatcher } from "svelte";
  import { supabase } from "$lib/supabaseClient";
  import { goto } from "$app/navigation";
  import { createMesocyclePlan, ensureLibraryExercises } from "$lib/actions/generateMesocycle";
  import { fetchCompletedMesoStructure, buildStartingSuggestions, weeklySets, type ReconstructedMeso } from "$lib/utils/mesoStructure";
  import { fetchPastMesoSummaries, formatPastMesos, type PastMesoSummary } from "$lib/utils/mesoHistory";
  import { sanitizePlan } from "$lib/utils/planValidation";
  import {
    Sparkles, CheckCircle, ArrowLeft, RefreshCw, Calendar, Dumbbell, ChevronDown, ChevronUp,
    Send, Shuffle, Trash2, AlertTriangle, Wrench, Undo2, RotateCcw, Info
  } from "lucide-svelte";

  export let recapData: any;
  export let completedMeso: any;
  export let exerciseLibrary: { name: string; muscle_group: string }[] = [];

  const dispatch = createEventDispatcher();

  type ApiMsg = { role: string; content: any };
  type ChatMsg = { role: "user" | "assistant"; text: string };
  type Snapshot = { plan: any; apiHistory: ApiMsg[]; chatMessages: ChatMsg[]; warnings: string[] };

  const REQUEST_TIMEOUT_MS = 180_000;
  const BASELINE_TOOL_ID = "toolu_baseline_prior_plan";

  const QUICK_PROMPTS = [
    "Swap any exercises that stalled last block for similar ones — keep everything else the same",
    "Add 1 set to the final weeks of my main compound lifts",
    "Remove the deload week",
    "Make each session shorter — max 5 exercises",
  ];

  // ── State ─────────────────────────────────────────────────────────────
  let loading = true;           // initial load of the baseline
  let loadError = "";
  let generating = false;       // "build from scratch" fallback
  let creating = false;

  let priorStructure: ReconstructedMeso | null = null;
  let pastMesos: PastMesoSummary[] = [];
  let baseline: { plan: any; apiHistory: ApiMsg[] } | null = null;

  let proposedPlan: any = null;
  let warnings: string[] = [];
  let expandedDay: number | null = null;

  let apiHistory: ApiMsg[] = [];
  let chatMessages: ChatMsg[] = [];
  let versions: Snapshot[] = [];  // undo stack
  let revising = false;
  let revisionInput = "";
  let revisionError = "";
  let chatEl: HTMLDivElement;
  let revisionInputEl: HTMLTextAreaElement;

  $: isBaseline = versions.length === 0;
  $: totalWeeks = proposedPlan
    ? proposedPlan.config.totalCycles + (proposedPlan.deloadConfig?.enabled ? proposedPlan.deloadConfig.duration : 0)
    : 0;
  $: liftDays = proposedPlan ? proposedPlan.schedule.filter((d: any) => d.type === "lift").length : 0;
  $: splitCount = proposedPlan ? Object.keys(proposedPlan.exercisesPerType).length : 0;
  $: deloadDay = proposedPlan?.deloadConfig?.enabled ? proposedPlan.deloadConfig.weeks?.[0]?.[0] : null;

  // ── Deterministic diff vs. the last plan ──────────────────────────────
  const lc = (s: string) => s.trim().toLowerCase();
  $: priorByWorkout = (priorStructure?.exercisesPerType ?? {}) as Record<string, any[]>;
  $: priorAll = Object.values(priorByWorkout).flat();
  $: priorNames = new Set(priorAll.map(e => lc(e.name)));
  $: proposedAll = proposedPlan ? (Object.values(proposedPlan.exercisesPerType).flat() as any[]) : [];
  $: proposedNames = new Set(proposedAll.map(e => lc(e.name)));
  $: addedExercises = [...new Set(proposedAll.filter(e => !priorNames.has(lc(e.name))).map(e => e.name))];
  $: removedExercises = [...new Set(priorAll.filter(e => !proposedNames.has(lc(e.name))).map(e => e.name))];

  function priorMatch(workout: string, name: string) {
    return (priorByWorkout[workout] ?? []).find(e => lc(e.name) === lc(name))
      ?? priorAll.find(e => lc(e.name) === lc(name));
  }
  function removedFromWorkout(workout: string, exs: any[]): string[] {
    const prior = priorByWorkout[workout];
    if (!prior) return [];
    const names = new Set(exs.map(e => lc(e.name)));
    return prior.filter(e => !names.has(lc(e.name))).map(e => e.name);
  }
  const setsLabel = (sets: number[]) => sets.join(" · ");

  // ── Baseline: last plan, carried forward exactly ──────────────────────
  function nextBlockName(name: string | undefined) {
    const base = name?.trim() || "Training Plan";
    const m = base.match(/^(.*?)\s*[—-]\s*Block\s+(\d+)$/i);
    return m ? `${m[1]} — Block ${Number(m[2]) + 1}` : `${base} — Block 2`;
  }

  function buildBaselinePlan(s: ReconstructedMeso) {
    const suggestions = buildStartingSuggestions(recapData?.progress ?? []);
    const exercisesPerType: Record<string, any[]> = {};
    for (const [type, exs] of Object.entries(s.exercisesPerType)) {
      exercisesPerType[type] = exs.map(ex => {
        const sug = suggestions[ex.name];
        // Spell out every week's sets explicitly so AI edits like "+1 set in weeks 5-6"
        // operate on the real numbers instead of re-deriving the linear formula.
        const sets = weeklySets(ex, s.config.totalCycles);
        return {
          ...ex,
          progressionType: "manual",
          manualSets: sets,
          ...(sug ? { startWeight: sug.weight, startReps: sug.reps } : {})
        };
      });
    }
    return sanitizePlan({
      summary: `Your previous plan, carried forward unchanged: same split, exercises, order and week-by-week sets. Week 1 weights are pre-filled from your best sets last block.`,
      changes: [],
      config: { mesoName: nextBlockName(completedMeso?.name), ...s.config },
      schedule: s.schedule,
      exercisesPerType,
      deloadConfig: s.deloadConfig
    });
  }

  function buildPerformanceText(): string {
    const r = recapData ?? {};
    const topMuscles = (r.muscleStats ?? []).slice(0, 6).map((m: any) => `${m.name} (${m.count} sets)`).join(", ") || "n/a";
    const lifts = (r.progress ?? []).map((p: any) => {
      const stalled = p.deltaWeight <= 0 && p.deltaReps <= 0;
      return `  • ${p.name}: ${p.start.weight}x${p.start.reps} → best ${p.end.weight}x${p.end.reps}${stalled ? " (STALLED)" : ""}`;
    });
    return `PERFORMANCE LAST BLOCK ("${completedMeso?.name ?? "my plan"}"):
- Total volume: ${((r.totalVolume ?? 0) / 1000).toFixed(0)}k lbs
- Most-trained muscles: ${topMuscles}
- Lift progression (first week → best set):
${lifts.length ? lifts.join("\n") : "  • no tracked lifts"}${formatPastMesos(pastMesos)}`;
  }

  function buildBaselineHistory(plan: any): ApiMsg[] {
    const intro = `I just finished a training block and want my next block to START as an exact copy of it. Your propose_mesocycle call below is that copy (my previous plan carried forward). I'll review it and ask for specific changes — apply ONLY what I ask for and keep everything else identical (exercise names, order, sets per week, supersets, deload, weights).

Context you can use when I ask for suggestions:
${buildPerformanceText()}`;
    const { id: _id, ...input } = plan;
    return [
      { role: "user", content: intro },
      { role: "assistant", content: [{ type: "tool_use", id: BASELINE_TOOL_ID, name: "propose_mesocycle", input }] },
      ackMessage(BASELINE_TOOL_ID)
    ];
  }

  onMount(load);

  async function load() {
    loading = true;
    loadError = "";
    const [structure, past] = await Promise.allSettled([
      fetchCompletedMesoStructure(supabase, completedMeso.id),
      fetchPastMesoSummaries(supabase, completedMeso.id)
    ]);
    if (past.status === "fulfilled") pastMesos = past.value;
    else console.warn("Failed to load older plans", past.reason);

    try {
      if (structure.status === "rejected") throw structure.reason;
      if (!structure.value) throw new Error("No workouts found in your last plan.");
      priorStructure = structure.value;
      const plan = buildBaselinePlan(priorStructure);
      baseline = { plan, apiHistory: buildBaselineHistory(plan) };
      resetToBaseline();
    } catch (e: any) {
      console.error("Failed to load prior plan", e);
      loadError = "Couldn't load your last plan to use as a starting point.";
    } finally {
      loading = false;
    }
  }

  function resetToBaseline() {
    if (!baseline) return;
    proposedPlan = structuredClone(baseline.plan);
    apiHistory = [...baseline.apiHistory];
    chatMessages = [];
    versions = [];
    warnings = [];
    revisionError = "";
    expandedDay = null;
  }

  function undo() {
    const prev = versions[versions.length - 1];
    if (!prev || revising) return;
    versions = versions.slice(0, -1);
    proposedPlan = prev.plan;
    apiHistory = prev.apiHistory;
    chatMessages = prev.chatMessages;
    warnings = prev.warnings;
    revisionError = "";
  }

  // ── Networking ────────────────────────────────────────────────────────
  async function callGenerateApi(body: Record<string, unknown>) {
    let token: string | undefined;
    try {
      const { data } = await supabase.auth.getSession();
      token = data.session?.access_token;
    } catch {
      throw new Error("Couldn't verify your login with Supabase — check your internet connection and try again.");
    }
    if (!token) throw new Error("You're signed out — please log in again.");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch("/api/generate-meso", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...body, exerciseLibrary }),
        signal: controller.signal
      });
    } catch (e: any) {
      if (e?.name === "AbortError") throw new Error("The AI took too long to respond. Try again.");
      throw new Error("Couldn't reach the app server. If you're running locally, make sure the dev server (npm run dev) is still running, then try again.");
    } finally {
      clearTimeout(timer);
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`The server returned an unexpected response (HTTP ${res.status}). Check the dev server terminal for errors.`);
    }
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    if (!data?.proposedPlan) throw new Error("Couldn't apply that — try rephrasing.");
    return data;
  }

  function ackMessage(toolUseId: string): ApiMsg {
    return {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Plan received. Showing preview to user for review." }]
    };
  }

  // Fallback when the last plan can't be loaded: have the AI design one from performance data
  async function generateFromScratch() {
    generating = true;
    loadError = "";
    const msg = `${buildPerformanceText()}\n\nBuild my next training block. Keep a similar split and exercise selection to what my lift list suggests, and suggest Week 1 startWeight/startReps for every exercise.`;
    try {
      const data = await callGenerateApi({ messages: [{ role: "user", content: msg }] });
      proposedPlan = data.proposedPlan;
      warnings = data.warnings ?? [];
      apiHistory = [{ role: "user", content: msg }, { role: "assistant", content: data.content }, ackMessage(data.proposedPlan.id)];
      chatMessages = [];
      versions = [];
    } catch (e: any) {
      loadError = e.message ?? "Something went wrong";
    } finally {
      generating = false;
    }
  }

  function prefill(text: string) {
    revisionInput = text;
    tick().then(() => {
      revisionInputEl?.focus();
      revisionInputEl?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  function handleRevisionKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendRevision();
    }
  }

  async function sendRevision() {
    const text = revisionInput.trim();
    if (!text || revising || !proposedPlan) return;

    const snapshot: Snapshot = { plan: proposedPlan, apiHistory, chatMessages, warnings };
    revisionInput = "";
    revising = true;
    revisionError = "";
    chatMessages = [...chatMessages, { role: "user", text }];
    await tick();
    chatEl?.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });

    const nextHistory: ApiMsg[] = [...apiHistory, { role: "user", content: text }];

    try {
      const data = await callGenerateApi({ messages: nextHistory });
      const changes: string[] = data.proposedPlan.changes ?? [];
      versions = [...versions, snapshot];
      proposedPlan = data.proposedPlan;
      warnings = data.warnings ?? [];
      apiHistory = [...nextHistory, { role: "assistant", content: data.content }, ackMessage(data.proposedPlan.id)];
      chatMessages = [...chatMessages, {
        role: "assistant",
        text: changes.length ? changes.join(" • ") : "Updated your plan based on that."
      }];
      await tick();
      chatEl?.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });
      revisionInputEl?.focus();
    } catch (e: any) {
      revisionError = e.message ?? "Something went wrong";
      revisionInput = text;
      chatMessages = snapshot.chatMessages;
    } finally {
      revising = false;
    }
  }

  // Map AI exercise names onto the library's exact casing so recap stats line up
  function canonicalizeExercises(raw: Record<string, any[]>) {
    const byLc = new Map(exerciseLibrary.map(e => [lc(e.name), e.name]));
    const out: Record<string, any[]> = {};
    for (const [type, exs] of Object.entries(raw)) {
      out[type] = exs.map(ex => ({ ...ex, name: byLc.get(lc(ex.name)) ?? ex.name }));
    }
    return out;
  }

  function finalPlan() {
    const clean = sanitizePlan(proposedPlan);
    return { ...clean, exercisesPerType: canonicalizeExercises(clean.exercisesPerType) };
  }

  function editManually() {
    if (!proposedPlan) return;
    dispatch("editManually", { plan: finalPlan() });
  }

  async function acceptPlan() {
    if (!proposedPlan || creating) return;
    creating = true;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");

      const plan = finalPlan();
      await ensureLibraryExercises(supabase, user.id, plan.exercisesPerType, exerciseLibrary.map(e => e.name));
      await createMesocyclePlan(
        supabase,
        user.id,
        { ...plan.config, startDate: new Date().toISOString().split("T")[0] },
        plan.schedule,
        plan.deloadConfig,
        plan.exercisesPerType
      );
      goto("/");
    } catch (e: any) {
      alert("Error creating plan: " + (e.message ?? e));
      creating = false;
    }
  }
</script>

<!-- Full-screen overlay -->
<div class="fixed inset-0 z-50 bg-gray-900 flex flex-col">

  <!-- Header -->
  <div class="bg-gray-800 border-b border-gray-700 px-4 py-4 flex items-center gap-3 shrink-0">
    <button on:click={() => dispatch("back")} class="text-gray-400 hover:text-white transition-colors p-1 -ml-1" aria-label="Back">
      <ArrowLeft size={22} />
    </button>
    <div class="flex items-center gap-2">
      <Sparkles size={18} class="text-purple-400" />
      <h1 class="text-lg font-bold text-white">Your Next Workout Plan</h1>
    </div>
  </div>

  <!-- Content -->
  <div class="flex-1 overflow-y-auto px-4 py-6 max-w-lg mx-auto w-full">

    {#if loading || generating}
      <div class="space-y-4">
        <div class="bg-gray-800 rounded-2xl border border-gray-700 p-6 flex items-center gap-3">
          <div class="bg-purple-900/40 p-2.5 rounded-xl"><Sparkles size={20} class="text-purple-400" /></div>
          <div>
            <p class="text-sm font-bold text-white">{generating ? "Building a plan from your stats…" : "Loading your last plan…"}</p>
            <p class="text-xs text-gray-500">{generating ? "Usually 20–60 seconds" : "Copying its exercises and weekly sets"}</p>
          </div>
        </div>
        <div class="space-y-2">
          {#each [1, 2, 3, 4] as _}
            <div class="h-10 bg-gray-800/50 rounded-xl animate-pulse"></div>
          {/each}
        </div>
      </div>

    {:else if loadError && !proposedPlan}
      <div class="bg-red-900/20 border border-red-800/50 rounded-2xl p-6 text-center space-y-4">
        <p class="text-red-400 text-sm">{loadError}</p>
        <div class="flex gap-3 justify-center flex-wrap">
          <button on:click={load} class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors">
            <RefreshCw size={14} /> Try Again
          </button>
          <button on:click={generateFromScratch} class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-600 text-sm font-bold text-white transition-colors">
            <Sparkles size={14} /> Let AI Build One
          </button>
          <button on:click={() => dispatch("back")} class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors">
            Back
          </button>
        </div>
      </div>

    {:else if proposedPlan}
      <!-- Status banner -->
      {#if isBaseline && baseline}
        <div class="mb-4 bg-blue-900/10 border border-blue-500/20 p-3 rounded-xl flex gap-2 text-xs text-blue-200">
          <Info size={16} class="text-blue-400 shrink-0 mt-0.5" />
          <span>This is <strong>{completedMeso?.name ?? "your last plan"}</strong>, copied exactly — same exercises, order and sets each week. Review it, then ask the AI below for any changes.</span>
        </div>
      {/if}

      <div class="bg-gradient-to-br from-gray-800 to-gray-800/60 border border-purple-700/40 rounded-2xl overflow-hidden shadow-lg">
        <div class="bg-purple-900/30 border-b border-purple-700/30 px-4 py-3 flex items-center justify-between gap-2">
          <span class="font-bold text-purple-300 text-sm flex items-center gap-2">
            <Sparkles size={16} class="text-purple-400" />
            {isBaseline ? "Starting Point: Last Plan" : `Revised Plan · v${versions.length + 1}`}
          </span>
          {#if !isBaseline}
            <div class="flex gap-1.5">
              <button on:click={undo} disabled={revising} class="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold text-gray-300 bg-gray-800/80 hover:bg-gray-700 disabled:opacity-50">
                <Undo2 size={12} /> Undo
              </button>
              {#if baseline}
                <button on:click={resetToBaseline} disabled={revising} class="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold text-gray-300 bg-gray-800/80 hover:bg-gray-700 disabled:opacity-50">
                  <RotateCcw size={12} /> Reset
                </button>
              {/if}
            </div>
          {/if}
        </div>

        <div class="p-4 space-y-4">
          <div>
            <h3 class="text-lg font-black text-white mb-1">{proposedPlan.config.mesoName}</h3>
            <p class="text-sm text-gray-400 leading-relaxed">{proposedPlan.summary}</p>
          </div>

          {#if warnings.length}
            <div class="bg-amber-900/20 border border-amber-600/40 rounded-xl p-3 text-xs text-amber-200 space-y-1">
              <p class="font-bold flex items-center gap-1.5"><AlertTriangle size={13} /> Some requests weren't fully met:</p>
              {#each warnings as w}<p>• {w}</p>{/each}
            </div>
          {/if}

          <!-- What changed vs. last plan (computed, not AI-reported) -->
          {#if !isBaseline && priorStructure}
            <div class="bg-gray-900/60 rounded-xl border border-gray-700/50 p-3 space-y-2">
              <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest">Changed vs. Last Plan</p>
              {#if addedExercises.length || removedExercises.length}
                <div class="flex flex-wrap gap-1.5">
                  {#each addedExercises as n}
                    <span class="text-[10px] px-2 py-0.5 rounded-md bg-green-900/40 text-green-300 border border-green-700/40">+ {n}</span>
                  {/each}
                  {#each removedExercises as n}
                    <span class="text-[10px] px-2 py-0.5 rounded-md bg-red-900/30 text-red-300 border border-red-700/40 line-through">{n}</span>
                  {/each}
                </div>
              {:else}
                <p class="text-xs text-gray-500">Same exercises — see highlighted set changes below.</p>
              {/if}
            </div>
          {/if}

          <!-- Stats row -->
          <div class="grid grid-cols-3 gap-2">
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <Calendar size={14} class="text-blue-400 mx-auto mb-1" />
              <div class="text-xl font-black text-white">{totalWeeks}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Weeks</div>
            </div>
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <Dumbbell size={14} class="text-purple-400 mx-auto mb-1" />
              <div class="text-xl font-black text-white">{liftDays}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Days/Wk</div>
            </div>
            <div class="bg-gray-900/60 rounded-xl p-3 text-center">
              <div class="text-xl font-black text-white">{splitCount}</div>
              <div class="text-[10px] text-gray-500 uppercase font-bold">Splits</div>
            </div>
          </div>

          <!-- Schedule accordion -->
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
              Weekly Schedule <span class="normal-case text-gray-600 font-normal">(sets shown week by week)</span>
            </p>
            <div class="space-y-1.5">
              {#each proposedPlan.schedule as day}
                {#if day.type === "lift" && day.workoutName}
                  {@const exercises = (proposedPlan.exercisesPerType[day.workoutName] ?? []) as any[]}
                  {@const isOpen = expandedDay === day.dayIndex}
                  {@const removed = isBaseline ? [] : removedFromWorkout(day.workoutName, exercises)}
                  <div>
                    <button
                      on:click={() => expandedDay = isOpen ? null : day.dayIndex}
                      class="w-full flex items-center justify-between bg-gray-900/60 rounded-xl px-3 py-2.5 border transition-colors
                             {isOpen ? 'border-purple-600/60 bg-purple-950/20' : 'border-gray-700/50 hover:border-purple-700/40'}"
                    >
                      <div class="flex items-center gap-2.5">
                        <span class="text-[10px] text-gray-500 font-mono shrink-0 w-9 text-left">Day {day.dayIndex}</span>
                        <span class="text-sm font-bold text-white">{day.workoutName}</span>
                        <span class="text-[10px] text-gray-600">{exercises.length} exercises</span>
                      </div>
                      {#if isOpen}
                        <ChevronUp size={14} class="text-purple-400 shrink-0" />
                      {:else}
                        <ChevronDown size={14} class="text-gray-500 shrink-0" />
                      {/if}
                    </button>
                    {#if isOpen}
                      <div class="mt-1 ml-3 bg-gray-900/50 rounded-xl border border-gray-800/60 overflow-hidden">
                        {#each exercises as ex, i}
                          {@const sets = weeklySets(ex, proposedPlan.config.totalCycles)}
                          {@const prior = priorStructure ? priorMatch(day.workoutName, ex.name) : null}
                          {@const priorSets = prior && priorStructure ? weeklySets(prior, priorStructure.config.totalCycles) : null}
                          {@const setsChanged = !isBaseline && priorSets && setsLabel(priorSets) !== setsLabel(sets)}
                          <div class="px-3 py-2 {i < exercises.length - 1 ? 'border-b border-gray-800/50' : ''}">
                            <div class="flex items-start justify-between gap-2">
                              <div class="min-w-0">
                                <div class="text-sm text-gray-200 flex items-center gap-1.5 flex-wrap">
                                  {ex.name}
                                  {#if !isBaseline && priorStructure && !prior}
                                    <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-green-900/50 text-green-300">NEW</span>
                                  {/if}
                                  {#if ex.supersetGroup}
                                    <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-blue-900/40 text-blue-300">SS{ex.supersetGroup}</span>
                                  {/if}
                                  {#if ex.isDropset}
                                    <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-orange-900/40 text-orange-300">DROP</span>
                                  {/if}
                                </div>
                                <p class="text-[10px] font-mono mt-0.5 {setsChanged ? 'text-amber-300' : 'text-gray-500'}">
                                  Sets: {setsLabel(sets)}
                                  {#if setsChanged}<span class="text-gray-500"> (was {setsLabel(priorSets ?? [])})</span>{/if}
                                </p>
                                {#if ex.startWeight}
                                  <p class="text-[10px] text-purple-300/80">Wk 1: {ex.startWeight} lbs × {ex.startReps ?? "?"} reps</p>
                                {/if}
                              </div>
                              <div class="flex gap-1 shrink-0">
                                <button
                                  on:click={() => prefill(`On ${day.workoutName}, swap ${ex.name} for a similar exercise that trains the same muscle. Keep everything else the same.`)}
                                  title="Ask AI to swap this"
                                  class="p-1.5 rounded-lg border border-gray-700 text-gray-500 hover:text-blue-300 hover:border-blue-500/60 transition-colors"
                                ><Shuffle size={13} /></button>
                                <button
                                  on:click={() => prefill(`Remove ${ex.name} from ${day.workoutName}. Keep everything else the same.`)}
                                  title="Ask AI to remove this"
                                  class="p-1.5 rounded-lg border border-gray-700 text-gray-500 hover:text-red-300 hover:border-red-500/60 transition-colors"
                                ><Trash2 size={13} /></button>
                              </div>
                            </div>
                          </div>
                        {/each}
                        {#if removed.length}
                          <div class="px-3 py-2 border-t border-gray-800/50 text-[10px] text-red-300/80">
                            Removed: {removed.join(", ")}
                          </div>
                        {/if}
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
              {#if deloadDay}
                <div class="flex items-center justify-between bg-amber-900/10 rounded-xl px-3 py-2 border border-amber-700/30">
                  <span class="text-xs font-bold text-amber-300">Deload · {proposedPlan.deloadConfig.duration} wk</span>
                  <span class="text-[10px] text-amber-200/70">
                    {deloadDay.reduceSets ? `sets −${deloadDay.reduceSets}%` : "start-week sets"}{deloadDay.reduceWeight ? ` · weight −${deloadDay.reduceWeight}%` : ""}{deloadDay.reduceReps ? ` · reps −${deloadDay.reduceReps}%` : ""}
                  </span>
                </div>
              {/if}
            </div>
          </div>

          <!-- Chat -->
          <div class="pt-1">
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
              {isBaseline ? "Want changes? Ask the AI" : "Ask for more changes"}
            </p>
            {#if chatMessages.length > 0}
              <div bind:this={chatEl} class="max-h-48 overflow-y-auto space-y-2 mb-2 pr-1">
                {#each chatMessages as msg}
                  {#if msg.role === "user"}
                    <div class="flex justify-end">
                      <div class="bg-purple-600 text-white rounded-xl rounded-br-sm px-3 py-2 text-xs max-w-[85%] leading-relaxed">{msg.text}</div>
                    </div>
                  {:else}
                    <div class="flex justify-start">
                      <div class="bg-gray-900/60 border border-gray-700/50 rounded-xl rounded-tl-sm px-3 py-2 text-xs text-gray-300 max-w-[85%] leading-relaxed">{msg.text}</div>
                    </div>
                  {/if}
                {/each}
                {#if revising}
                  <div class="flex justify-start">
                    <div class="bg-gray-900/60 border border-gray-700/50 rounded-xl rounded-tl-sm px-3 py-2">
                      <div class="flex gap-1 items-center h-3">
                        <span class="w-1.5 h-1.5 bg-purple-400 rounded-full animate-bounce" style="animation-delay:0ms"></span>
                        <span class="w-1.5 h-1.5 bg-purple-400 rounded-full animate-bounce" style="animation-delay:150ms"></span>
                        <span class="w-1.5 h-1.5 bg-purple-400 rounded-full animate-bounce" style="animation-delay:300ms"></span>
                      </div>
                    </div>
                  </div>
                {/if}
              </div>
            {/if}

            {#if isBaseline && !revising}
              <div class="flex flex-wrap gap-1.5 mb-2">
                {#each QUICK_PROMPTS as q}
                  <button
                    on:click={() => prefill(q)}
                    class="text-[11px] text-left px-2.5 py-1.5 rounded-lg border border-gray-700 bg-gray-900/40 text-gray-400 hover:text-white hover:border-purple-500/60 transition-colors"
                  >{q}</button>
                {/each}
              </div>
            {/if}

            {#if revisionError}
              <p class="text-xs text-red-400 mb-2">{revisionError}</p>
            {/if}
            <div class="flex gap-2 items-end">
              <textarea
                bind:this={revisionInputEl}
                bind:value={revisionInput}
                on:keydown={handleRevisionKeydown}
                placeholder="e.g. swap leg extensions for lunges and add a 4th set to bench in weeks 5-6"
                rows="2"
                disabled={revising}
                class="flex-1 resize-none bg-gray-900/60 border border-gray-700 rounded-xl px-3 py-2.5 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-purple-500 transition-colors disabled:opacity-50"
              ></textarea>
              <button
                on:click={sendRevision}
                disabled={revising || !revisionInput.trim()}
                class="shrink-0 bg-purple-600 hover:bg-purple-500 disabled:bg-gray-700 disabled:text-gray-500 text-white p-2.5 rounded-xl transition-colors"
                aria-label="Send"
              >
                <Send size={16} />
              </button>
            </div>
            {#if revising}
              <p class="text-[10px] text-gray-500 mt-1.5">Updating your plan — usually 20–60 seconds…</p>
            {/if}
          </div>

          <!-- Actions -->
          <button
            on:click={acceptPlan}
            disabled={creating || revising}
            class="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-60 text-white text-sm font-bold transition-colors"
          >
            {#if creating}
              Creating...
            {:else}
              <CheckCircle size={15} /> Start This Plan
            {/if}
          </button>

          <button
            on:click={editManually}
            disabled={revising || creating}
            class="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl border border-gray-700 hover:border-gray-500 text-xs font-bold text-gray-300 transition-colors disabled:opacity-50"
          >
            <Wrench size={13} /> Edit by hand instead (sets, weights, exercises)
          </button>
        </div>
      </div>
    {/if}

  </div>
</div>
