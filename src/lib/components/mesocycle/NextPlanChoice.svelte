<script lang="ts">
  import { createEventDispatcher } from "svelte";
  import { ArrowLeft, ArrowRight, Sparkles, Wrench } from "lucide-svelte";

  export let completedMeso: any;

  const dispatch = createEventDispatcher();
</script>

<div class="fixed inset-0 z-50 bg-gray-900 flex flex-col">

  <div class="bg-gray-800 border-b border-gray-700 px-4 py-4 flex items-center gap-3 shrink-0">
    <button on:click={() => dispatch('close')} class="text-gray-400 hover:text-white transition-colors p-1 -ml-1">
      <ArrowLeft size={22} />
    </button>
    <h1 class="text-lg font-bold text-white">Plan Your Next Block</h1>
  </div>

  <div class="flex-1 overflow-y-auto px-4 py-6 max-w-lg mx-auto w-full space-y-4">
    <p class="text-sm text-gray-400 mb-2">
      Based on <span class="text-white font-bold">{completedMeso?.name ?? "your completed plan"}</span> — how do you want to build the next one?
    </p>

    <button
      on:click={() => dispatch('choose', { mode: 'ai' })}
      class="w-full bg-gradient-to-br from-purple-900/40 to-blue-900/30 border border-purple-600/60 hover:border-purple-400 p-6 rounded-2xl flex items-center justify-between transition-all group text-left shadow-lg"
    >
      <div>
        <div class="flex items-center gap-2 mb-1">
          <Sparkles size={20} class="text-purple-400" />
          <h3 class="text-lg font-bold text-white group-hover:text-purple-300 transition-colors">Use AI</h3>
        </div>
        <p class="text-gray-400 text-sm leading-relaxed">Claude reviews your performance and proposes a full next block. Tell it what you want changed, then chat to adjust.</p>
      </div>
      <ArrowRight class="text-gray-500 group-hover:text-purple-400 transition-colors shrink-0 ml-3" />
    </button>

    <button
      on:click={() => dispatch('choose', { mode: 'manual' })}
      class="w-full bg-gray-800 border border-gray-700 hover:border-gray-500 p-6 rounded-2xl flex items-center justify-between transition-all group text-left shadow-lg"
    >
      <div>
        <div class="flex items-center gap-2 mb-1">
          <Wrench size={20} class="text-gray-400" />
          <h3 class="text-lg font-bold text-white">Build From Last Plan</h3>
        </div>
        <p class="text-gray-400 text-sm leading-relaxed">Start from the exact split and exercises you just finished, then swap exercises in and out yourself.</p>
      </div>
      <ArrowRight class="text-gray-500 transition-colors shrink-0 ml-3" />
    </button>
  </div>
</div>
