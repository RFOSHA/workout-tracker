<script lang="ts">
  import { onMount, createEventDispatcher } from "svelte";
  import { supabase } from "$lib/supabaseClient";
  import { goto } from "$app/navigation";
  import { createMesocyclePlan, ensureLibraryExercises } from "$lib/actions/generateMesocycle";
  import { fetchCompletedMesoStructure, buildStartingSuggestions } from "$lib/utils/mesoStructure";
  import { projectPlanVolume } from "$lib/utils/planProjection";
  import { generateTemplateDeload } from "$lib/data/predefinedTemplates";
  import { MUSCLE_GROUPS } from "$lib/constants";
  import WorkoutTypeBuilder from "$lib/components/mesocycle/wizard/WorkoutTypeBuilder.svelte";
  import DeloadConfigStep from "$lib/components/mesocycle/wizard/DeloadConfigStep.svelte";
  import WeeklyVolumeChart from "$lib/components/common/WeeklyVolumeChart.svelte";
  import CustomExerciseModal from "$lib/components/workout/modals/CustomExerciseModal.svelte";
  import { ArrowLeft, CheckCircle, Info, RefreshCw, TrendingUp, Wrench } from "lucide-svelte";

  export let recapData: any;
  export let completedMeso: any;
  export let exerciseLibrary: { name: string; muscle_group: string }[] = [];
  /** Optional AI-generated plan to start from instead of the completed meso's structure. */
  export let initialPlan: any = null;

  const dispatch = createEventDispatcher();

  let loading = true;
  let creating = false;
  let errorMsg = "";

  let localLibrary: any[] = [];
  let activeSearch: { t: number, e: number } | null = null;
  let showCustomExerciseModal = false;
  let customExerciseName = "";
  let pendingCustomContext: { t: number, e: number } | null = null;
  let customCreatedNames: string[] = [];  // saved to the DB by CustomExerciseModal already

  let config = { mesoName: "", startDate: new Date().toISOString().split("T")[0], microcycleDays: 7, liftingDays: 5, restDays: 2, workoutTypes: 3, totalCycles: 6 };
  let schedule: { dayIndex: number; type: 'rest' | 'lift'; workoutName?: string }[] = [];
  let workoutDefinitions: string[] = [];
  let selectedGroups: string[][] = [];
  let exercisesPerType: Record<string, any[]> = {};
  let deloadConfig = { enabled: false, duration: 1, weeks: [] as any[][] };

  // Anticipated sets/volume per week, by muscle group
  $: projection = !loading && workoutDefinitions.length > 0
    ? projectPlanVolume(config, schedule, exercisesPerType, deloadConfig, localLibrary)
    : null;

  onMount(init);

  async function init() {
    loading = true;
    errorMsg = "";
    localLibrary = [...exerciseLibrary];

    try {
      if (initialPlan) {
        loadFromAiPlan(initialPlan);
        return;
      }
      const structure = await fetchCompletedMesoStructure(supabase, completedMeso.id);
      if (!structure) throw new Error("Couldn't load your last plan's structure.");

      config = {
        mesoName: `${completedMeso?.name ?? "Plan"} — Next Block`,
        startDate: new Date().toISOString().split("T")[0],
        ...structure.config
      };
      schedule = structure.schedule;
      workoutDefinitions = Object.keys(structure.exercisesPerType);
      selectedGroups = workoutDefinitions.map(() => []);

      const suggestions = buildStartingSuggestions(recapData?.progress ?? []);
      const merged: Record<string, any[]> = {};
      for (const [type, exs] of Object.entries(structure.exercisesPerType)) {
        merged[type] = exs.map(ex => ({
          ...ex,
          startWeight: suggestions[ex.name]?.weight,
          startReps: suggestions[ex.name]?.reps
        }));
      }
      exercisesPerType = merged;

      deloadConfig = structure.hadDeload
        ? (structure.deloadConfig.weeks.length ? structure.deloadConfig : generateTemplateDeload(schedule))
        : { enabled: false, duration: 1, weeks: [] };
    } catch (e: any) {
      errorMsg = e.message ?? "Something went wrong loading your last plan.";
    } finally {
      loading = false;
    }
  }

  function loadFromAiPlan(plan: any) {
    config = {
      mesoName: plan.config.mesoName,
      startDate: new Date().toISOString().split("T")[0],
      microcycleDays: plan.config.microcycleDays,
      liftingDays: plan.config.liftingDays,
      restDays: plan.config.restDays,
      workoutTypes: plan.config.workoutTypes,
      totalCycles: plan.config.totalCycles
    };
    schedule = structuredClone(plan.schedule);
    exercisesPerType = structuredClone(plan.exercisesPerType);
    workoutDefinitions = Object.keys(exercisesPerType);
    selectedGroups = workoutDefinitions.map(() => []);
    deloadConfig = plan.deloadConfig?.enabled
      ? structuredClone(plan.deloadConfig)
      : { enabled: false, duration: 1, weeks: [] };

    // Let the volume projection group AI-introduced exercises by their muscle
    const known = new Set(localLibrary.map(e => e.name.toLowerCase()));
    for (const exs of Object.values(exercisesPerType)) {
      for (const ex of exs) {
        if (!known.has(ex.name.toLowerCase())) {
          localLibrary = [...localLibrary, { name: ex.name, muscle_group: ex.muscleGroup || 'Other' }];
          known.add(ex.name.toLowerCase());
        }
      }
    }
  }

  function toggleMuscleGroup(workoutIndex: number, muscle: string) {
    const currentList = selectedGroups[workoutIndex];
    selectedGroups[workoutIndex] = currentList.includes(muscle) ?
        currentList.filter(m => m !== muscle) : [...currentList, muscle];
  }

  function handleCustomCreated(e: CustomEvent) {
    const { name, muscle } = e.detail;
    customCreatedNames = [...customCreatedNames, name];
    localLibrary =[...localLibrary, { name, muscle_group: muscle }].sort((a, b) => a.name.localeCompare(b.name));
    if (pendingCustomContext) {
      const { t, e: exIndex } = pendingCustomContext;
      exercisesPerType[workoutDefinitions[t]][exIndex].name = name;
    }
    showCustomExerciseModal = false;
    pendingCustomContext = null;
  }

  async function handleCreate() {
    if (creating) return;
    creating = true;
    errorMsg = "";
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");

      // Custom exercises are already saved by CustomExerciseModal; this only adds
      // names that exist solely in this plan (e.g. introduced by the AI).
      await ensureLibraryExercises(supabase, user.id, exercisesPerType, [...exerciseLibrary.map(e => e.name), ...customCreatedNames]);

      await createMesocyclePlan(supabase, user.id, config, schedule, deloadConfig, exercisesPerType);
      goto("/");
    } catch (e: any) {
      errorMsg = e.message ?? "Error creating plan";
      creating = false;
    }
  }
</script>

<div class="fixed inset-0 z-50 bg-gray-900 flex flex-col">

  <div class="bg-gray-800 border-b border-gray-700 px-4 py-4 flex items-center gap-3 shrink-0">
    <button on:click={() => dispatch('back')} class="text-gray-400 hover:text-white transition-colors p-1 -ml-1">
      <ArrowLeft size={22} />
    </button>
    <div class="flex items-center gap-2">
      <Wrench size={18} class="text-gray-400" />
      <h1 class="text-lg font-bold text-white">{initialPlan ? "Fine-tune AI Plan" : "Build From Last Plan"}</h1>
    </div>
  </div>

  <div class="flex-1 overflow-y-auto px-4 py-6 max-w-2xl mx-auto w-full pb-24">
    {#if loading}
      <div class="space-y-2">
        {#each [1,2,3,4] as _}
          <div class="h-16 bg-gray-800/50 rounded-xl animate-pulse"></div>
        {/each}
      </div>

    {:else if errorMsg && workoutDefinitions.length === 0}
      <div class="bg-red-900/20 border border-red-800/50 rounded-2xl p-6 text-center space-y-4">
        <p class="text-red-400 text-sm">{errorMsg}</p>
        <button
          on:click={init}
          class="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gray-700 hover:bg-gray-600 text-sm font-bold text-white transition-colors mx-auto"
        >
          <RefreshCw size={14} /> Try Again
        </button>
      </div>

    {:else}
      <div class="space-y-6">
        <div class="bg-blue-900/10 border border-blue-500/20 p-3 rounded-xl flex gap-2 text-xs text-blue-200">
          <Info size={16} class="text-blue-400 shrink-0 mt-0.5" />
          {#if initialPlan}
            <span>Pre-filled with the AI's suggested plan. Adjust anything you like — tap back to return to the AI chat.</span>
          {:else}
            <span>Pre-filled from <strong>{completedMeso?.name}</strong>. Swap exercises, tweak sets, and we've suggested Week 1 starting weights based on your best lifts last block — adjust as needed.</span>
          {/if}
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block text-xs font-bold text-gray-500 uppercase mb-2">Cycle Name</label>
            <input type="text" bind:value={config.mesoName} class="w-full bg-gray-800 border border-gray-700 rounded-lg p-3 text-white focus:border-blue-500 outline-none" />
          </div>
          <div>
            <label class="block text-xs font-bold text-gray-500 uppercase mb-2">Start Date</label>
            <input type="date" bind:value={config.startDate} class="w-full bg-gray-800 border border-gray-700 rounded-lg p-3 text-white focus:border-blue-500 outline-none" />
          </div>
        </div>

        <div class="space-y-8">
          {#each workoutDefinitions as typeName, i}
            {@const activeMuscles = selectedGroups[i]}
            {@const baseLibrary = activeMuscles.length > 0 ? localLibrary.filter(ex => activeMuscles.includes(ex.muscle_group)) : localLibrary}

            <WorkoutTypeBuilder
               {typeName}
               typeIndex={i}
               {activeMuscles}
               allMuscleGroups={MUSCLE_GROUPS}
               bind:exercises={exercisesPerType[typeName]}
               {baseLibrary}
               bind:activeSearch
               totalCycles={config.totalCycles}
               showStartingStats={true}
               on:toggleMuscle={(e) => toggleMuscleGroup(i, e.detail.muscle)}
               on:triggerCustom={(e) => {
                   customExerciseName = e.detail.name;
                   pendingCustomContext = { t: e.detail.t, e: e.detail.e };
                   showCustomExerciseModal = true;
               }}
            />
          {/each}
        </div>

        <DeloadConfigStep {schedule} bind:deloadConfig />

        {#if projection}
          <div>
            <h2 class="text-lg font-bold text-white mb-4 flex items-center gap-2"><TrendingUp size={18} class="text-blue-400"/> Anticipated Volume</h2>
            <WeeklyVolumeChart data={projection} volumeEstimated={true} />
          </div>
        {/if}

        {#if errorMsg}
          <p class="text-sm text-red-400 text-center">{errorMsg}</p>
        {/if}

        <button
          on:click={handleCreate}
          disabled={creating}
          class="w-full bg-green-600 hover:bg-green-500 disabled:opacity-50 text-white font-bold py-4 rounded-xl flex justify-center items-center gap-2 transition-colors"
        >
          {#if creating}
            Creating Plan...
          {:else}
            <CheckCircle size={20} /> Create Plan
          {/if}
        </button>
      </div>
    {/if}
  </div>

  {#if showCustomExerciseModal}
      <div class="fixed inset-0 z-[60] flex items-center justify-center p-4" style="background-color: rgba(0,0,0,0.8);">
          <CustomExerciseModal
              initialName={customExerciseName}
              on:close={() => { showCustomExerciseModal = false; pendingCustomContext = null; }}
              on:created={handleCustomCreated}
          />
      </div>
  {/if}
</div>
