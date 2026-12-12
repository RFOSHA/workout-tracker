<script lang="ts">
  import { onMount, onDestroy, tick, createEventDispatcher } from "svelte";
  import { supabase } from "$lib/supabaseClient";
  import { goto } from "$app/navigation";
  import { createMesocyclePlan, ensureLibraryExercises } from "$lib/actions/generateMesocycle";
  import { fetchCompletedMesoStructure, type ReconstructedMeso } from "$lib/utils/mesoStructure";
  import { fetchPastMesoSummaries, formatPastMesos, type PastMesoSummary } from "$lib/utils/mesoHistory";
  import { sanitizePlan, type PlanConstraints } from "$lib/utils/planValidation";
  import { MUSCLE_GROUPS } from "$lib/constants";
  import {
    Sparkles, CheckCircle, ArrowLeft, RefreshCw, Calendar, Dumbbell, ChevronDown, ChevronUp,
    Send, Lock, Shuffle, X, AlertTriangle, Wrench, ArrowUp, ArrowDown
  } from "lucide-svelte";

  export let recapData: any;
  export let completedMeso: any;
  export let exerciseLibrary: { name: string; muscle_group: string }[] = [];

  const dispatch = createEventDispatcher();

  type ApiMsg = { role: string; content: any };
  type ChatMsg = { role: "user" | "assistant"; text: string };
  type ExChoice = "keep" | "swap" | "drop";
  type ChangeLevel = "minimal" | "balanced" | "fresh";
  type Goal = "hypertrophy" | "strength" | "maintain";

  const REQUEST_TIMEOUT_MS = 180_000;

  // ── Compose-phase state (user steering) ───────────────────────────────
  let phase: "compose" | "result" = "compose";
  let priorStructure: ReconstructedMeso | null = null;
  let pastMesos: PastMesoSummary[] = [];
  let priorLoading = true;
  let expandedPriorDay: number | null = null;

  let changeLevel: ChangeLevel = "balanced";
  let goal: Goal = "hypertrophy";
  let daysChoice: "same" | number = "same";
  let weeksChoice: "same" | number = "same";
  let deloadChoice: "auto" | "yes" | "no" = "auto";
  let maxExChoice: "any" | number = "any";
  let exChoices: Record<string, ExChoice> = {};
  let musclePriority: Record<string, "up" | "down"> = {};
  let userInstructions = "";

  // ── Result-phase state ────────────────────────────────────────────────
  let loading = true;
  let creating = false;
  let errorMsg = "";
  let proposedPlan: any = null;
  let planChanges: string[] = [];
  let warnings: string[] = [];
  let expandedDay: number | null = null;
  let elapsed = 0;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;

  let apiHistory: ApiMsg[] = [];
  let chatMessages: ChatMsg[] = [];
  let revising = false;
  let revisionInput = "";
  let revisionError = "";
  let chatEl: HTMLDivElement;
  let revisionInputEl: HTMLTextAreaElement;

  // Unknown (null) if the last plan's structure couldn't be loaded — mesocycles.days_per_week is the
  // cycle length (incl. rest days) and duration_weeks includes deload, so neither is a safe fallback.
  $: priorLiftDays = priorStructure?.config.liftingDays ?? null;
  $: priorWeeks = priorStructure?.config.totalCycles ?? null;

  $: totalWeeks = proposedPlan
    ? proposedPlan.config.totalCycles + (proposedPlan.deloadConfig?.enabled ? proposedPlan.deloadConfig.duration : 0)
    : 0;
  $: liftDays = proposedPlan ? proposedPlan.schedule.filter((d: any) => d.type === "lift").length : 0;
  $: splitCount = proposedPlan ? Object.keys(proposedPlan.exercisesPerType).length : 0;

  // ── Deterministic diff vs. the last plan (doesn't rely on the AI's own account) ──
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

  onMount(async () => {
    const [structure, past] = await Promise.allSettled([
      fetchCompletedMesoStructure(supabase, completedMeso.id),
      fetchPastMesoSummaries(supabase, completedMeso.id)
    ]);
    if (structure.status === "fulfilled") priorStructure = structure.value;
    else console.error("Failed to load prior plan structure", structure.reason);
    if (past.status === "fulfilled") pastMesos = past.value;
    else console.warn("Failed to load older plans", past.reason);
    priorLoading = false;
  });

  onDestroy(stopElapsed);

  function startElapsed() {
    stopElapsed();
    elapsed = 0;
    elapsedTimer = setInterval(() => elapsed++, 1000);
  }
  function stopElapsed() {
    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = null;
  }

  function goBack() {
    if (phase === "result" && !revising && !creating) {
      phase = "compose";
    } else if (phase === "compose") {
      dispatch("back");
    }
  }

  function startGeneration() {
    phase = "result";
    fetchSuggestion();
  }

  function cycleExChoice(name: string, choice: ExChoice) {
    if (exChoices[name] === choice) {
      const { [name]: _, ...rest } = exChoices;
      exChoices = rest;
    } else {
      exChoices = { ...exChoices, [name]: choice };
    }
  }

  function cycleMuscle(m: string) {
    const cur = musclePriority[m];
    const { [m]: _, ...rest } = musclePriority;
    musclePriority = cur === undefined ? { ...rest, [m]: "up" } : cur === "up" ? { ...rest, [m]: "down" } : rest;
  }

  // ── Prompt building ───────────────────────────────────────────────────
  function namesWith(choice: ExChoice) {
    return Object.entries(exChoices).filter(([, c]) => c === choice).map(([n]) => n);
  }

  function buildConstraints(): PlanConstraints {
    const c: PlanConstraints = {};
    const keep = namesWith("keep"), drop = namesWith("drop"), swap = namesWith("swap");
    if (keep.length) c.keepExercises = keep;
    if (drop.length) c.dropExercises = drop;
    if (swap.length) c.swapExercises = swap;
    if (daysChoice !== "same") c.liftingDays = daysChoice;
    if (weeksChoice !== "same") c.totalCycles = weeksChoice;
    if (deloadChoice !== "auto") c.deload = deloadChoice === "yes";
    if (maxExChoice !== "any") c.maxExercisesPerSession = maxExChoice;
    return c;
  }

  function buildPriorPlanText(): string {
    if (!priorStructure) return "";
    const lines = priorStructure.schedule.map(day => {
      if (day.type === "lift" && day.workoutName) {
        const exs = priorStructure!.exercisesPerType[day.workoutName] ?? [];
        const exList = exs.map(ex =>
          `${ex.name} (${ex.startSets}→${ex.endSets} sets${ex.isDropset ? ", dropset" : ""}${ex.supersetGroup ? `, superset group ${ex.supersetGroup}` : ""})`
        ).join("; ") || "no exercises recorded";
        return `Day ${day.dayIndex} — ${day.workoutName}: ${exList}`;
      }
      return `Day ${day.dayIndex} — Rest`;
    });
    return `\n\nEXACT STRUCTURE OF MY LAST PLAN (${priorStructure.config.totalCycles} training weeks${priorStructure.hadDeload ? " + deload" : ""}):\n${lines.join("\n")}`;
  }

  function buildContextMessage(constraints: PlanConstraints): string {
    const r = recapData ?? {};
    const topMuscles = (r.muscleStats ?? []).slice(0, 6).map((m: any) => `${m.name} (${m.count} sets)`).join(", ") || "n/a";

    const progress: any[] = r.progress ?? [];
    const lifts = progress.map((p: any) => {
      const stalled = p.deltaWeight <= 0 && p.deltaReps <= 0;
      return `${p.name}: ${p.start.weight}x${p.start.reps} → best ${p.end.weight}x${p.end.reps}${stalled ? " (STALLED)" : ""}`;
    });

    const weekly: any[] = (r.weeklyBreakdown ?? []).filter((w: any) => !w.isDeload);
    const half = Math.ceil(weekly.length / 2);
    const avg = (arr: any[]) => arr.reduce((s, w) => s + w.total, 0) / (arr.length || 1);
    const trend = weekly.length >= 2
      ? (avg(weekly.slice(half)) > avg(weekly.slice(0, half)) * 1.05 ? "volume progressed well" : "volume plateaued toward the end")
      : "not enough data";

    // Hard constraints (verified server-side; violations trigger an automatic repair)
    const hard: string[] = [];
    if (constraints.keepExercises) hard.push(`KEEP these exercises (same names): ${constraints.keepExercises.join(", ")}`);
    if (constraints.dropExercises) hard.push(`REMOVE these exercises entirely: ${constraints.dropExercises.join(", ")}`);
    if (constraints.swapExercises) hard.push(`REPLACE each of these with a different exercise for the same muscle: ${constraints.swapExercises.join(", ")}`);
    if (constraints.liftingDays != null) hard.push(`Exactly ${constraints.liftingDays} lifting days per week`);
    if (constraints.totalCycles != null) hard.push(`Exactly ${constraints.totalCycles} training weeks (totalCycles) before any deload`);
    if (constraints.deload != null) hard.push(constraints.deload ? "Include a deload week at the end" : "Do NOT include a deload week");
    if (constraints.maxExercisesPerSession != null) hard.push(`No more than ${constraints.maxExercisesPerSession} exercises in any session`);

    const prefs: string[] = [];
    prefs.push({
      hypertrophy: "Goal: build muscle (hypertrophy) — moderate reps (6-15), volume progression",
      strength: "Goal: get stronger — prioritize compound lifts, lower reps (3-6) on main lifts, fewer but heavier sets",
      maintain: "Goal: maintain / recover — keep volume moderate (startSets 2-3, endSets 3-4), no aggressive progression"
    }[goal]);
    if (daysChoice === "same") prefs.push(`Keep the same number of lifting days per week${priorLiftDays ? ` (${priorLiftDays})` : ""} unless my notes say otherwise`);
    if (weeksChoice === "same") prefs.push(`Keep the same number of training weeks${priorWeeks ? ` (${priorWeeks})` : ""} unless my notes say otherwise`);
    const up = Object.entries(musclePriority).filter(([, v]) => v === "up").map(([m]) => m);
    const down = Object.entries(musclePriority).filter(([, v]) => v === "down").map(([m]) => m);
    if (up.length) prefs.push(`PRIORITIZE (more weekly sets, train earlier in sessions): ${up.join(", ")}`);
    if (down.length) prefs.push(`DE-EMPHASIZE (maintenance volume only): ${down.join(", ")}`);

    const approach = {
      minimal: "Keep this plan nearly identical to my last one: same split, same days, same exercises and order. Apply only the constraints/preferences/notes below, plus small set progression where lifts progressed.",
      balanced: "Keep my split and core compound lifts. Swap 1-2 accessory exercises per workout that STALLED or that I've been running for multiple blocks (see older blocks), and adjust set ranges based on progression.",
      fresh: "I want a fresh block. You may redesign the split and exercise selection, as long as every hard constraint below is met and it fits my goal."
    }[changeLevel];

    const notes = userInstructions.trim();

    return `I just completed "${completedMeso?.name ?? "my plan"}" (${completedMeso?.duration_weeks ?? "?"} weeks). Build my next training block.

PERFORMANCE LAST BLOCK:
- Total volume: ${((r.totalVolume ?? 0) / 1000).toFixed(0)}k lbs
- Most-trained muscles: ${topMuscles}
- Volume trend: ${trend}
- Lift progression (first week → best set):
${lifts.length ? lifts.map(l => `  • ${l}`).join("\n") : "  • no tracked lifts"}${buildPriorPlanText()}${formatPastMesos(pastMesos)}

APPROACH: ${approach}
${hard.length ? `\nHARD CONSTRAINTS (must all be satisfied):\n${hard.map(h => `- ${h}`).join("\n")}\n` : ""}
PREFERENCES:
${prefs.map(p => `- ${p}`).join("\n")}
${notes ? `\nMY NOTES (follow these; they override the approach and preferences above if they conflict):\n${notes}\n` : ""}
Also suggest a realistic Week 1 startWeight/startReps for every exercise, based on my best sets above where the exercise matches.`;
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
    if (!data?.proposedPlan) throw new Error("Couldn't generate a suggestion — try again or build manually.");
    return data;
  }

  function ackMessage(toolUseId: string): ApiMsg {
    return {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Plan received. Showing preview to user for review." }]
    };
  }

  async function fetchSuggestion() {
    loading = true;
    errorMsg = "";
    proposedPlan = null;
    planChanges = [];
    warnings = [];
    apiHistory = [];
    chatMessages = [];
    revisionError = "";
    expandedDay = null;
    startElapsed();

    const constraints = buildConstraints();
    const contextMessage = buildContextMessage(constraints);

    try {
      const data = await callGenerateApi({ messages: [{ role: "user", content: contextMessage }], constraints });
      proposedPlan = data.proposedPlan;
      planChanges = data.proposedPlan.changes ?? [];
      warnings = data.warnings ?? [];
      apiHistory = [
        { role: "user", content: contextMessage },
        { role: "assistant", content: data.content },
        ackMessage(data.proposedPlan.id)
      ];
    } catch (e: any) {
      errorMsg = e.message ?? "Something went wrong";
    } finally {
      loading = false;
      stopElapsed();
    }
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

    revisionInput = "";
    revising = true;
    revisionError = "";
    chatMessages = [...chatMessages, { role: "user", text }];
    await tick();
    chatEl?.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });

    const nextHistory: ApiMsg[] = [...apiHistory, { role: "user", content: text }];

    try {
      const data = await callGenerateApi({ messages: nextHistory });
      proposedPlan = data.proposedPlan;
      const changes: string[] = data.proposedPlan.changes ?? [];
      warnings = data.warnings ?? [];
      expandedDay = null;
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
      // Put their text back so they don't have to retype it
      revisionInput = text;
      chatMessages = chatMessages.slice(0, -1);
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

  const chip = (active: boolean, tone = "purple") =>
    `px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${active
      ? tone === "purple" ? "bg-purple-600 border-purple-500 text-white" : tone
      : "bg-gray-800/60 border-gray-700 text-gray-400 hover:border-gray-500"}`;
</script>

<!-- Full-screen overlay -->
<div class="fixed inset-0 z-50 bg-gray-900 flex flex-col">

  <!-- Header -->
  <div class="bg-gray-800 border-b border-gray-700 px-4 py-4 flex items-center gap-3 shrink-0">
    <button on:click={goBack} class="text-gray-400 hover:text-white transition-colors p-1 -ml-1" aria-label="Back">
      <ArrowLeft size={22} />
    </button>
    <div class="flex items-center gap-2">
      <Sparkles size={18} class="text-purple-400" />
      <h1 class="text-lg font-bold text-white">Your Next Workout Plan</h1>
    </div>
  </div>

  <!-- Content -->
  <div class="flex-1 overflow-y-auto px-4 py-6 max-w-lg mx-auto w-full">

    <!-- Prior plan context pill -->
    <div class="mb-5 flex items-center gap-2 bg-gray-800/60 border border-gray-700 rounded-xl px-4 py-2.5">
      <CheckCircle size={14} class="text-green-400 shrink-0" />
      <p class="text-xs text-gray-400">
        Based on <span class="text-white font-bold">{completedMeso?.name ?? "your completed plan"}</span>
        {#if pastMesos.length} + {pastMesos.length} older block{pastMesos.length > 1 ? "s" : ""}{/if}
      </p>
    </div>

    {#if phase === "compose"}
      <div class="space-y-6">

        <!-- How much to change -->
        <div>
          <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">How Much Should Change?</p>
          <div class="grid grid-cols-3 gap-2">
            {#each [["minimal", "Minor tweaks", "Same plan, small progressions"], ["balanced", "Refresh", "Swap stalled accessories"], ["fresh", "Fresh start", "Redesign freely"]] as [val, label, sub]}
              <button
                on:click={() => changeLevel = val as ChangeLevel}
                class="rounded-xl border p-2.5 text-left transition-colors {changeLevel === val ? 'bg-purple-900/40 border-purple-500' : 'bg-gray-800/60 border-gray-700 hover:border-gray-500'}"
              >
                <div class="text-xs font-bold text-white">{label}</div>
                <div class="text-[10px] text-gray-500 leading-tight mt-0.5">{sub}</div>
              </button>
            {/each}
          </div>
        </div>

        <!-- Goal -->
        <div>
          <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Goal</p>
          <div class="flex flex-wrap gap-2">
            {#each [["hypertrophy", "Build muscle"], ["strength", "Get stronger"], ["maintain", "Maintain / recover"]] as [val, label]}
              <button on:click={() => goal = val as Goal} class={chip(goal === val)}>{label}</button>
            {/each}
          </div>
        </div>

        <!-- Structure -->
        <div class="grid grid-cols-2 gap-4">
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Lifting Days / Week</p>
            <div class="flex flex-wrap gap-1.5">
              <button on:click={() => daysChoice = "same"} class={chip(daysChoice === "same")}>Same{priorLiftDays ? ` (${priorLiftDays})` : ""}</button>
              {#each [3, 4, 5, 6] as n}
                {#if n !== priorLiftDays}
                  <button on:click={() => daysChoice = n} class={chip(daysChoice === n)}>{n}</button>
                {/if}
              {/each}
            </div>
          </div>
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Training Weeks</p>
            <div class="flex flex-wrap gap-1.5">
              <button on:click={() => weeksChoice = "same"} class={chip(weeksChoice === "same")}>Same{priorWeeks ? ` (${priorWeeks})` : ""}</button>
              {#each [4, 5, 6, 8] as n}
                {#if n !== priorWeeks}
                  <button on:click={() => weeksChoice = n} class={chip(weeksChoice === n)}>{n}</button>
                {/if}
              {/each}
            </div>
          </div>
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Deload Week</p>
            <div class="flex flex-wrap gap-1.5">
              {#each [["auto", "AI decides"], ["yes", "Yes"], ["no", "No"]] as [val, label]}
                <button on:click={() => deloadChoice = val as typeof deloadChoice} class={chip(deloadChoice === val)}>{label}</button>
              {/each}
            </div>
          </div>
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Max Exercises / Session</p>
            <div class="flex flex-wrap gap-1.5">
              <button on:click={() => maxExChoice = "any"} class={chip(maxExChoice === "any")}>Any</button>
              {#each [4, 5, 6, 7] as n}
                <button on:click={() => maxExChoice = n} class={chip(maxExChoice === n)}>{n}</button>
              {/each}
            </div>
          </div>
        </div>

        <!-- Muscle priorities -->
        <div>
          <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
            Muscle Focus <span class="normal-case text-gray-600 font-normal">(tap: prioritize → less → normal)</span>
          </p>
          <div class="flex flex-wrap gap-1.5">
            {#each MUSCLE_GROUPS as m}
              {@const p = musclePriority[m]}
              <button
                on:click={() => cycleMuscle(m)}
                class="flex items-center gap-1 {chip(!!p, p === 'up' ? 'bg-green-900/40 border-green-500 text-green-300' : 'bg-orange-900/30 border-orange-500/70 text-orange-300')}"
              >
                {#if p === "up"}<ArrowUp size={11} />{:else if p === "down"}<ArrowDown size={11} />{/if}
                {m}
              </button>
            {/each}
          </div>
        </div>

        <!-- Prior plan with per-exercise keep/swap/drop -->
        <div>
          <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
            Your Last Plan <span class="normal-case text-gray-600 font-normal">(open a day to keep, swap or drop exercises)</span>
          </p>
          {#if priorLoading}
            <div class="space-y-1.5">
              {#each [1, 2, 3] as _}
                <div class="h-10 bg-gray-800/50 rounded-xl animate-pulse"></div>
              {/each}
            </div>
          {:else if priorStructure}
            <div class="space-y-1.5">
              {#each priorStructure.schedule as day}
                {#if day.type === "lift" && day.workoutName}
                  {@const exercises = priorStructure.exercisesPerType[day.workoutName] ?? []}
                  {@const isOpen = expandedPriorDay === day.dayIndex}
                  {@const marked = exercises.filter(e => exChoices[e.name]).length}
                  <div>
                    <button
                      on:click={() => expandedPriorDay = isOpen ? null : day.dayIndex}
                      class="w-full flex items-center justify-between bg-gray-800/60 rounded-xl px-3 py-2.5 border transition-colors
                             {isOpen ? 'border-gray-500/60 bg-gray-800' : 'border-gray-700/50 hover:border-gray-600'}"
                    >
                      <div class="flex items-center gap-2.5">
                        <span class="text-[10px] text-gray-500 font-mono shrink-0 w-9 text-left">Day {day.dayIndex}</span>
                        <span class="text-sm font-bold text-white">{day.workoutName}</span>
                        <span class="text-[10px] text-gray-600">{exercises.length} exercises</span>
                        {#if marked}<span class="text-[10px] text-purple-300">{marked} marked</span>{/if}
                      </div>
                      {#if isOpen}
                        <ChevronUp size={14} class="text-gray-400 shrink-0" />
                      {:else}
                        <ChevronDown size={14} class="text-gray-500 shrink-0" />
                      {/if}
                    </button>
                    {#if isOpen}
                      <div class="mt-1 ml-3 bg-gray-900/50 rounded-xl border border-gray-800/60 overflow-hidden">
                        {#each exercises as ex, i}
                          {@const c = exChoices[ex.name]}
                          <div class="flex items-center justify-between gap-2 px-3 py-2 {i < exercises.length - 1 ? 'border-b border-gray-800/50' : ''}">
                            <div class="min-w-0">
                              <div class="text-sm truncate {c === 'drop' ? 'text-gray-500 line-through' : 'text-gray-200'}">{ex.name}</div>
                              <div class="text-[10px] text-gray-500 font-mono">{ex.startSets}→{ex.endSets} sets</div>
                            </div>
                            <div class="flex gap-1 shrink-0">
                              <button
                                on:click={() => cycleExChoice(ex.name, "keep")}
                                title="Keep"
                                class="p-1.5 rounded-lg border transition-colors {c === 'keep' ? 'bg-green-900/50 border-green-500 text-green-300' : 'border-gray-700 text-gray-500 hover:text-gray-300'}"
                              ><Lock size={13} /></button>
                              <button
                                on:click={() => cycleExChoice(ex.name, "swap")}
                                title="Swap for a similar exercise"
                                class="p-1.5 rounded-lg border transition-colors {c === 'swap' ? 'bg-blue-900/50 border-blue-500 text-blue-300' : 'border-gray-700 text-gray-500 hover:text-gray-300'}"
                              ><Shuffle size={13} /></button>
                              <button
                                on:click={() => cycleExChoice(ex.name, "drop")}
                                title="Drop"
                                class="p-1.5 rounded-lg border transition-colors {c === 'drop' ? 'bg-red-900/50 border-red-500 text-red-300' : 'border-gray-700 text-gray-500 hover:text-gray-300'}"
                              ><X size={13} /></button>
                            </div>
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
            <p class="text-[10px] text-gray-600 mt-2 flex items-center gap-3">
              <span class="flex items-center gap-1"><Lock size={10} /> keep</span>
              <span class="flex items-center gap-1"><Shuffle size={10} /> swap for similar</span>
              <span class="flex items-center gap-1"><X size={10} /> drop</span>
              <span>unmarked = AI decides</span>
            </p>
          {:else}
            <p class="text-xs text-gray-500 italic">Couldn't load your last plan's exercises — your performance stats will still be used.</p>
          {/if}
        </div>

        <!-- Free text -->
        <div>
          <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
            Anything Else? <span class="normal-case text-gray-600 font-normal">(optional)</span>
          </p>
          <textarea
            bind:value={userInstructions}
            placeholder="e.g. sore shoulder — no overhead pressing, only have dumbbells on Fridays, want to hit a 315 squat…"
            rows="3"
            class="w-full resize-none bg-gray-800/60 border border-gray-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-purple-500 transition-colors"
          ></textarea>
        </div>

        <button
          on:click={startGeneration}
          disabled={priorLoading}
          class="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-sm font-bold transition-colors"
        >
          <Sparkles size={16} /> {priorLoading ? "Loading your history…" : "Generate My Next Plan"}
        </button>
      </div>

    {:else if loading}
      <div class="space-y-4">
        <div class="bg-gray-800 rounded-2xl border border-gray-700 p-6">
          <div class="flex items-center gap-3 mb-4">
            <div class="bg-purple-900/40 p-2.5 rounded-xl">
              <Sparkles size={20} class="text-purple-400" />
            </div>
            <div>
              <p class="text-sm font-bold text-white">
                {elapsed < 15 ? "Analyzing your performance…" : elapsed < 40 ? "Building your plan…" : "Double-checking it matches your requests…"}
              </p>
              <p class="text-xs text-gray-500">Usually 20–60 seconds · {elapsed}s</p>
            </div>
          </div>
          <div class="flex gap-1.5 items-center h-5 pl-1">
            <span class="w-2 h-2 bg-purple-400 rounded-full animate-bounce" style="animation-delay:0ms"></span>
            <span class="w-2 h-2 bg-purple-400 rounded-full animate-bounce" style="animation-delay:150ms"></span>
            <span class="w-2 h-2 bg-purple-400 rounded-full animate-bounce" style="animation-delay:300ms"></span>
          </div>
        </div>
        <div class="space-y-2">
          {#each [1, 2, 3, 4] as _}
            <div class="h-10 bg-gray-800/50 rounded-xl animate-pulse"></div>
          {/each}
        </div>
      </div>

    {:else if errorMsg}
      <div class="bg-red-900/20 border border-red-800/50 rounded-2xl p-6 text-center space-y-4">
        <p class="text-red-400 text-sm">{errorMsg}</p>
        <div class="flex gap-3 justify-center flex-wrap">
          <button
            on:click={fetchSuggestion}
            class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors"
          >
            <RefreshCw size={14} /> Try Again
          </button>
          <button
            on:click={() => phase = "compose"}
            class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors"
          >
            Edit My Requests
          </button>
          <button
            on:click={() => dispatch("back")}
            class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors"
          >
            Build Manually Instead
          </button>
        </div>
      </div>

    {:else if proposedPlan}
      <div class="bg-gradient-to-br from-gray-800 to-gray-800/60 border border-purple-700/40 rounded-2xl overflow-hidden shadow-lg">

        <div class="bg-purple-900/30 border-b border-purple-700/30 px-4 py-3 flex items-center gap-2">
          <Sparkles size={16} class="text-purple-400" />
          <span class="font-bold text-purple-300 text-sm">Suggested Plan</span>
        </div>

        <div class="p-4 space-y-4">
          <div>
            <h3 class="text-lg font-black text-white mb-1">{proposedPlan.config.mesoName}</h3>
            <p class="text-sm text-gray-400 leading-relaxed">{proposedPlan.summary}</p>
          </div>

          {#if warnings.length}
            <div class="bg-amber-900/20 border border-amber-600/40 rounded-xl p-3 text-xs text-amber-200 space-y-1">
              <p class="font-bold flex items-center gap-1.5"><AlertTriangle size={13} /> Some of your requests weren't fully met:</p>
              {#each warnings as w}<p>• {w}</p>{/each}
              <p class="text-amber-300/70">Ask for a fix below, or fine-tune it manually.</p>
            </div>
          {/if}

          <!-- What changed -->
          {#if planChanges.length || addedExercises.length || removedExercises.length}
            <div class="bg-gray-900/60 rounded-xl border border-gray-700/50 p-3 space-y-2">
              <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest">What Changed vs. Last Plan</p>
              {#if planChanges.length}
                <ul class="space-y-1">
                  {#each planChanges as ch}
                    <li class="text-xs text-gray-300 leading-relaxed">• {ch}</li>
                  {/each}
                </ul>
              {/if}
              {#if addedExercises.length || removedExercises.length}
                <div class="flex flex-wrap gap-1.5 pt-1">
                  {#each addedExercises as n}
                    <span class="text-[10px] px-2 py-0.5 rounded-md bg-green-900/40 text-green-300 border border-green-700/40">+ {n}</span>
                  {/each}
                  {#each removedExercises as n}
                    <span class="text-[10px] px-2 py-0.5 rounded-md bg-red-900/30 text-red-300 border border-red-700/40 line-through">{n}</span>
                  {/each}
                </div>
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

          <!-- Schedule accordion with diff markers -->
          <div>
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">
              Weekly Schedule <span class="normal-case text-gray-600 font-normal">(tap to inspect)</span>
            </p>
            <div class="space-y-1.5">
              {#each proposedPlan.schedule as day}
                {#if day.type === "lift" && day.workoutName}
                  {@const exercises = (proposedPlan.exercisesPerType[day.workoutName] ?? []) as any[]}
                  {@const isOpen = expandedDay === day.dayIndex}
                  {@const removed = removedFromWorkout(day.workoutName, exercises)}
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
                          {@const prior = priorStructure ? priorMatch(day.workoutName, ex.name) : null}
                          {@const setsChanged = prior && (prior.startSets !== ex.startSets || prior.endSets !== ex.endSets)}
                          <div class="px-3 py-2 {i < exercises.length - 1 ? 'border-b border-gray-800/50' : ''}">
                            <div class="flex items-center justify-between">
                              <span class="text-sm text-gray-200 flex items-center gap-1.5">
                                {ex.name}
                                {#if priorStructure && !prior}
                                  <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-green-900/50 text-green-300">NEW</span>
                                {/if}
                                {#if ex.supersetGroup}
                                  <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-blue-900/40 text-blue-300">SS{ex.supersetGroup}</span>
                                {/if}
                              </span>
                              <span class="text-xs font-mono shrink-0 ml-2 {setsChanged ? 'text-amber-300' : 'text-gray-500'}">
                                {ex.startSets}→{ex.endSets} sets
                              </span>
                            </div>
                            {#if setsChanged}
                              <p class="text-[10px] text-gray-500 mt-0.5">was {prior.startSets}→{prior.endSets}</p>
                            {/if}
                            {#if ex.startWeight}
                              <p class="text-[10px] text-purple-300/80 mt-0.5">Suggested Wk 1: {ex.startWeight} lbs × {ex.startReps ?? "?"} reps</p>
                            {/if}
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
            </div>
          </div>

          <!-- Chat to tweak the plan -->
          <div class="pt-1">
            <p class="text-[10px] font-bold text-gray-500 uppercase tracking-widest mb-2">Ask for changes</p>
            {#if chatMessages.length > 0}
              <div bind:this={chatEl} class="max-h-40 overflow-y-auto space-y-2 mb-2 pr-1">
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
            {#if revisionError}
              <p class="text-xs text-red-400 mb-2">{revisionError}</p>
            {/if}
            <div class="flex gap-2 items-end">
              <textarea
                bind:this={revisionInputEl}
                bind:value={revisionInput}
                on:keydown={handleRevisionKeydown}
                placeholder="e.g. swap leg extensions for lunges, keep everything else"
                rows="1"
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
          </div>

          <!-- Actions -->
          <div class="flex gap-3 pt-1">
            <button
              on:click={fetchSuggestion}
              disabled={revising || creating}
              class="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-gray-300 text-sm font-bold transition-colors"
            >
              <RefreshCw size={15} /> Regenerate
            </button>
            <button
              on:click={acceptPlan}
              disabled={creating || revising}
              class="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-60 text-white text-sm font-bold transition-colors"
            >
              {#if creating}
                Creating...
              {:else}
                <CheckCircle size={15} /> Start This Plan
              {/if}
            </button>
          </div>

          <button
            on:click={editManually}
            disabled={revising || creating}
            class="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl border border-gray-700 hover:border-gray-500 text-xs font-bold text-gray-300 transition-colors disabled:opacity-50"
          >
            <Wrench size={13} /> Fine-tune this plan by hand (sets, weights, exercises)
          </button>
        </div>
      </div>
    {/if}

  </div>
</div>
