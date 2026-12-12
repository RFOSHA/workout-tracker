<script lang="ts">
  import { Percent } from "lucide-svelte";

  export let schedule: { dayIndex: number; type: 'rest' | 'lift'; workoutName?: string }[];
  export let deloadConfig: {
    enabled: boolean;
    duration: number;
    weeks: { dayIndex: number; workoutName: string; reduceSets: number; reduceWeight: number; reduceReps: number }[][];
  };

  export function updateDeloadWeeks() {
    const newWeeks = [];
    for (let w = 0; w < deloadConfig.duration; w++) {
        const existingWeek = deloadConfig.weeks[w] || [];
        const weekConfig = schedule.filter(day => day.type === 'lift' && day.workoutName).map(day => {
            const prevConfig = existingWeek.find(d => d.dayIndex === day.dayIndex);
            return { dayIndex: day.dayIndex, workoutName: day.workoutName!, reduceSets: prevConfig ? prevConfig.reduceSets : 50, reduceWeight: prevConfig ? prevConfig.reduceWeight : 0, reduceReps: prevConfig ? prevConfig.reduceReps : 0 };
        });
        newWeeks.push(weekConfig);
    }
    deloadConfig.weeks = newWeeks;
  }
</script>

<div class="bg-gray-800 border border-gray-700 rounded-xl p-6">
    <label class="flex items-center gap-4 cursor-pointer mb-6 border-b border-gray-700 pb-6">
        <input type="checkbox" bind:checked={deloadConfig.enabled} on:change={updateDeloadWeeks} class="w-6 h-6 rounded bg-gray-900 border-gray-600 text-amber-500 focus:ring-amber-500">
        <div>
            <span class="block font-bold text-white text-lg">Include Deload Phase?</span>
            <span class="text-sm text-gray-400">Adds recovery weeks at the end of the mesocycle.</span>
        </div>
    </label>

    {#if deloadConfig.enabled}
        <div class="space-y-8 animate-fade-in">
            <div>
                <label class="block text-xs font-bold text-gray-500 uppercase mb-3">Deload Duration</label>
                <div class="flex gap-2">
                    <button on:click={() => { deloadConfig.duration = 1; updateDeloadWeeks(); }} class="flex-1 py-3 rounded-lg border transition-all {deloadConfig.duration === 1 ? 'bg-amber-600/20 border-amber-500 text-amber-400 font-bold' : 'bg-gray-900 border-gray-700 text-gray-400'}">1 Week</button>
                    <button on:click={() => { deloadConfig.duration = 2; updateDeloadWeeks(); }} class="flex-1 py-3 rounded-lg border transition-all {deloadConfig.duration === 2 ? 'bg-amber-600/20 border-amber-500 text-amber-400 font-bold' : 'bg-gray-900 border-gray-700 text-gray-400'}">2 Weeks</button>
                </div>
            </div>

            <div class="space-y-6">
                {#each deloadConfig.weeks as weekConfig, wIndex}
                    <div class="bg-gray-900/30 border border-gray-700 rounded-xl overflow-hidden">
                        <div class="bg-gray-800/50 px-4 py-2 border-b border-gray-700 font-bold text-amber-500 text-sm uppercase tracking-wide">Week {wIndex + 1} Settings</div>
                        <div class="p-4 space-y-4">
                            {#each weekConfig as daySettings}
                                <div class="bg-gray-800 p-4 rounded-lg border border-gray-700">
                                    <div class="flex justify-between items-center mb-3">
                                        <span class="font-bold text-white">{daySettings.workoutName}</span>
                                        <span class="text-xs text-gray-500 font-mono">Day {daySettings.dayIndex}</span>
                                    </div>
                                    <div class="space-y-3">
                                        <div class="flex justify-between items-center">
                                            <label class="text-xs text-gray-400 font-bold uppercase tracking-wider">Sets Reduction</label>
                                            <div class="relative w-24"><input type="number" bind:value={daySettings.reduceSets} class="w-full bg-gray-900 border border-gray-600 rounded p-2 pr-6 text-sm text-center focus:border-amber-500 outline-none"/><Percent size={12} class="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500" /></div>
                                        </div>
                                        <div class="flex justify-between items-center">
                                            <label class="text-xs text-gray-400 font-bold uppercase tracking-wider">Weight Reduction</label>
                                            <div class="relative w-24"><input type="number" bind:value={daySettings.reduceWeight} class="w-full bg-gray-900 border border-gray-600 rounded p-2 pr-6 text-sm text-center focus:border-amber-500 outline-none"/><Percent size={12} class="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500" /></div>
                                        </div>
                                        <div class="flex justify-between items-center">
                                            <label class="text-xs text-gray-400 font-bold uppercase tracking-wider">Reps Reduction</label>
                                            <div class="relative w-24"><input type="number" bind:value={daySettings.reduceReps} class="w-full bg-gray-900 border border-gray-600 rounded p-2 pr-6 text-sm text-center focus:border-amber-500 outline-none"/><Percent size={12} class="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500" /></div>
                                        </div>
                                    </div>
                                </div>
                            {/each}
                        </div>
                    </div>
                {/each}
            </div>
        </div>
    {/if}
</div>
