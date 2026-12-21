<script lang="ts">
  import Modal from "$lib/components/common/Modal.svelte";
  import { createEventDispatcher } from "svelte";

  export let weekNumber: number;
  export let suggestions: string[] = [];
  export let saving = false;

  const dispatch = createEventDispatcher();
  const defaults = ["Arms", "Shoulders", "Chest", "Back", "Legs", "Core", "Full Body"];

  let name = "";

  $: chips = [...new Set([...defaults, ...suggestions])];

  function submit() {
      const trimmed = name.trim();
      if (!trimmed || saving) return;
      dispatch('create', { name: trimmed, weekNumber });
  }
</script>

<Modal on:close={() => dispatch('close')}>
    <h3 class="text-xl font-bold text-white mb-1">Add Workout to Week {weekNumber}</h3>
    <p class="text-sm text-gray-400 mb-4">
        Starts empty — add exercises as you go. It won't change the rest of your plan.
    </p>

    <form on:submit|preventDefault={submit}>
        <!-- svelte-ignore a11y-autofocus -->
        <input
            bind:value={name}
            autofocus
            placeholder="Workout name (e.g. Arms)"
            class="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-3 text-white placeholder-gray-500 focus:border-purple-500 focus:ring-0 mb-3"
        />

        <div class="flex flex-wrap gap-2 mb-6">
            {#each chips as chip}
                <button
                    type="button"
                    on:click={() => name = chip}
                    class="text-xs font-bold px-3 py-1.5 rounded-full border transition-colors
                           {name === chip
                               ? 'bg-purple-900/40 border-purple-500 text-purple-200'
                               : 'bg-gray-800 border-gray-600 text-gray-400 hover:text-white hover:border-gray-400'}"
                >
                    {chip}
                </button>
            {/each}
        </div>

        <div class="flex gap-3 pt-2 border-t border-gray-700">
            <button type="button" on:click={() => dispatch('close')} class="flex-1 bg-gray-700 hover:bg-gray-600 py-3 rounded-lg font-medium transition-colors text-white">
                Cancel
            </button>
            <button
                type="submit"
                disabled={!name.trim() || saving}
                class="flex-1 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 disabled:cursor-not-allowed py-3 rounded-lg font-bold transition-colors text-white"
            >
                {saving ? 'Adding...' : 'Start Workout'}
            </button>
        </div>
    </form>
</Modal>
