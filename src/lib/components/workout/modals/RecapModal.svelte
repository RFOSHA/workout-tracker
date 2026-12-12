<script lang="ts">
  import { goto } from "$app/navigation";
  import Modal from "$lib/components/common/Modal.svelte";
  import WeeklyVolumeChart from "$lib/components/common/WeeklyVolumeChart.svelte";
  // Import missing icons and utility
  import { BarChart2, Layers, TrendingUp } from "lucide-svelte";
  import { createEventDispatcher } from "svelte";

  // Initialize dispatcher
  const dispatch = createEventDispatcher();

  export let recapLoading = false;
  export let recapData: any = null;
  export let isComplete = false;
  export let completedMeso: any = null;

  function formatNumber(num: number) {
    return new Intl.NumberFormat('en-US').format(num);
  }
</script>

<Modal widthClass="w-full sm:max-w-2xl" on:close={() => dispatch('close')}>  
    <div class="flex justify-between items-center mb-6 shrink-0">
        <div>
            <h2 class="text-2xl font-bold flex items-center gap-2 text-white">
                <BarChart2 size={24} class="text-blue-400"/> 
                {isComplete ? 'Workout Plan Complete!' : 'Plan Progress'}
            </h2>
            <p class="text-sm text-gray-400 mt-1">
                {isComplete ? 'Great work finishing your plan!' : "Here is your progress so far."}
            </p>
        </div>
    </div>

    {#if recapLoading}
        <div class="flex-1 flex items-center justify-center p-12 text-gray-500">
            Calculating stats...
        </div>
    {:else if recapData}
        <div class="flex-1 overflow-y-auto pr-2 space-y-8">
            
            <div class="grid grid-cols-1 gap-4">
                <div class="bg-gradient-to-br from-gray-800 to-gray-800/50 p-5 rounded-xl border border-gray-700">
                    <div class="flex items-center gap-3 mb-2">
                        <div class="bg-blue-900/50 p-2 rounded-lg text-blue-400"><Layers size={20}/></div>
                        <span class="text-sm text-gray-400 uppercase tracking-widest font-bold">Total Volume</span>
                    </div>
                    <div class="text-4xl font-black text-white tracking-tight">
                        {formatNumber(recapData.totalVolume)} <span class="text-lg text-gray-500 font-medium">lbs</span>
                    </div>
                </div>
            </div>

            <WeeklyVolumeChart data={recapData} />

            {#if recapData.progress && recapData.progress.length > 0}
                <div>
                    <h3 class="text-lg font-bold text-white mb-4 flex items-center gap-2">
                        <TrendingUp size={18} class="text-green-400"/> Lift Progress
                    </h3>
                    <div class="bg-gray-800/50 rounded-xl border border-gray-700 overflow-hidden">
                        <div class="grid grid-cols-[1fr_80px_80px] gap-2 p-3 border-b border-gray-700 text-xs font-bold text-gray-500 uppercase">
                            <span>Exercise</span>
                            <span class="text-center">Start</span>
                            <span class="text-center">End</span>
                        </div>
                        {#each recapData.progress as p}
                            <div class="grid grid-cols-[1fr_80px_80px] gap-2 p-3 border-b border-gray-800 last:border-0 items-center">
                                <div class="font-medium text-sm text-gray-200">{p.name}</div>
                                <div class="text-center text-xs text-gray-400">{p.start.weight} lbs</div>
                                <div class="text-center text-xs">
                                    <div class="font-bold {p.deltaWeight >= 0 ? 'text-green-400' : 'text-red-400'}">
                                        {p.end.weight} lbs
                                    </div>
                                    {#if p.deltaWeight !== 0}
                                        <div class="text-[10px] {p.deltaWeight > 0 ? 'text-green-500' : 'text-red-500'}">
                                            {p.deltaWeight > 0 ? '+' : ''}{p.deltaWeight}
                                        </div>
                                    {/if}
                                </div>
                            </div>
                        {/each}
                    </div>
                </div>
            {/if}

            <div class="pt-4 space-y-3">
                {#if isComplete && completedMeso}
                    <button
                        on:click={() => dispatch('planNext')}
                        class="w-full bg-purple-600 hover:bg-purple-500 text-white font-bold py-3 rounded-xl shadow-lg flex items-center justify-center gap-2"
                    >
                        Plan My Next Block →
                    </button>
                {/if}
                <button on:click={() => goto('/')} class="w-full bg-gray-700 hover:bg-gray-600 text-white font-bold py-3 rounded-xl transition-colors">
                    Return Home
                </button>
            </div>
        </div>
    {/if}
</Modal>