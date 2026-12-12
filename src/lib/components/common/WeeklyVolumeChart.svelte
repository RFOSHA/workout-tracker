<script lang="ts">
  import { Calendar, Filter, Dumbbell } from "lucide-svelte";
  import { getWeeklyChartData } from "$lib/utils/getWeeklyChartData";

  // Shape: { weeklyBreakdown: [{week, total, muscles, volume, muscleVolumes, isDeload?}], muscleStats: [{name, count}] }
  export let data: any;
  export let volumeEstimated = false;

  let selectedMuscle = "All";
  let chartMetric: 'sets' | 'volume' = 'sets';

  $: weeklyChartData = getWeeklyChartData(data, selectedMuscle, chartMetric);

  function formatBarLabel(count: number): string {
    if (chartMetric === 'volume' && count >= 1000) {
      return `${(count / 1000).toFixed(1)}k`;
    }
    return String(Math.round(count));
  }
</script>

<div>
  <!-- Header row: title + metric toggle + muscle filter -->
  <div class="flex justify-between items-center mb-3 flex-wrap gap-2">
    <h3 class="text-lg font-bold text-white flex items-center gap-2">
      <Calendar size={18} class="text-blue-400"/>
      Weekly {chartMetric === 'sets' ? 'Sets' : 'Volume'}
      {#if chartMetric === 'volume' && volumeEstimated}
        <span class="text-[10px] font-normal normal-case text-gray-500">(estimated)</span>
      {/if}
    </h3>
    <div class="flex items-center gap-2">
      <div class="flex gap-1">
        <button
          on:click={() => chartMetric = 'sets'}
          class="text-xs px-2.5 py-1 rounded-full font-bold transition-colors
              {chartMetric === 'sets' ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}"
        >Sets</button>
        <button
          on:click={() => chartMetric = 'volume'}
          class="text-xs px-2.5 py-1 rounded-full font-bold transition-colors
              {chartMetric === 'volume' ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}"
        >Volume</button>
      </div>
      <div class="relative">
        <select
          bind:value={selectedMuscle}
          class="appearance-none bg-gray-800 text-xs text-white border border-gray-600 rounded px-3 py-1 pr-7 focus:outline-none focus:border-blue-500"
        >
          <option value="All">All Muscles</option>
          {#if data?.muscleStats}
            {#each data.muscleStats as m}
              <option value={m.name}>{m.name}</option>
            {/each}
          {/if}
        </select>
        <div class="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-gray-400">
          <Filter size={12} />
        </div>
      </div>
    </div>
  </div>

  <div class="bg-gray-800/30 rounded-xl p-4 border border-gray-700/50">
    <div class="h-36 flex items-end gap-2">
      {#each weeklyChartData.bars as w}
        {@const barPx = weeklyChartData.max > 0
          ? Math.round((w.count / weeklyChartData.max) * 118)
          : 0}
        <div class="flex-1 h-full flex flex-col items-center justify-end group">
          <div class="h-4 flex items-end justify-center">
            <span class="text-[10px] text-gray-400 font-bold leading-none opacity-0 group-hover:opacity-100 transition-opacity">
              {w.count > 0 ? formatBarLabel(w.count) : ''}
            </span>
          </div>
          <div
            class="w-full mt-1 rounded-t flex-shrink-0 transition-colors
                {barPx > 0 ? (w.isDeload ? 'bg-amber-600 hover:bg-amber-500 group-hover:shadow-[0_0_8px_rgba(217,119,6,0.4)]' : 'bg-blue-600 hover:bg-blue-500 group-hover:shadow-[0_0_8px_rgba(37,99,235,0.4)]') : ''}"
            style="height: {barPx > 0 ? Math.max(barPx, 3) : 0}px;"
          ></div>
        </div>
      {/each}
    </div>
    <div class="flex gap-2 mt-2">
      {#each weeklyChartData.bars as w}
        <div class="flex-1 text-center">
          <span class="text-[10px] font-mono {w.isDeload ? 'text-amber-500 font-bold' : 'text-gray-500'}">W{w.week}{w.isDeload ? '*' : ''}</span>
        </div>
      {/each}
    </div>
    {#if weeklyChartData.bars.some((w: any) => w.isDeload)}
      <p class="text-[10px] text-amber-500/80 mt-2">* Deload week</p>
    {/if}
  </div>
</div>

{#if data?.muscleStats?.length > 0}
  <div class="mt-6">
    <h3 class="text-lg font-bold text-white mb-4 flex items-center gap-2">
      <Dumbbell size={18} class="text-purple-400"/> Sets per Muscle
    </h3>
    <div class="space-y-3">
      {#each data.muscleStats as m}
        {@const maxVal = data.muscleStats[0].count}
        {@const widthPercent = maxVal > 0 ? (m.count / maxVal) * 100 : 0}
        <div>
          <div class="flex justify-between text-xs mb-1 font-bold">
            <span class="text-gray-300">{m.name}</span>
            <span class="text-purple-300">{Math.round(m.count)} Sets</span>
          </div>
          <div class="h-3 w-full bg-gray-800 rounded-full overflow-hidden">
            <div class="h-full bg-purple-600 rounded-full" style="width: {widthPercent}%"></div>
          </div>
        </div>
      {/each}
    </div>
  </div>
{/if}
