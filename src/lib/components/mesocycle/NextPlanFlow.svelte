<script lang="ts">
  import { createEventDispatcher } from "svelte";
  import NextPlanChoice from "./NextPlanChoice.svelte";
  import NextPlanWizard from "./NextPlanWizard.svelte";
  import ManualNextPlan from "./ManualNextPlan.svelte";

  export let recapData: any;
  export let completedMeso: any;
  export let exerciseLibrary: { name: string; muscle_group: string }[] = [];

  const dispatch = createEventDispatcher();

  let mode: 'choice' | 'ai' | 'manual' = 'choice';
  // Set when the user hands an AI-generated plan off to the manual editor.
  // The AI wizard stays mounted (hidden) meanwhile so its plan/chat survive going back.
  let aiPlanForEditing: any = null;
  let aiMounted = false;

  function handleChoose(e: CustomEvent<{ mode: 'ai' | 'manual' }>) {
    aiPlanForEditing = null;
    if (e.detail.mode === 'ai') aiMounted = true;
    mode = e.detail.mode;
  }

  function handleEditManually(e: CustomEvent<{ plan: any }>) {
    aiPlanForEditing = e.detail.plan;
    mode = 'manual';
  }

  function backFromAi() {
    aiMounted = false;
    mode = 'choice';
  }

  function backFromManual() {
    if (aiPlanForEditing) {
      aiPlanForEditing = null;
      mode = 'ai';
    } else {
      mode = 'choice';
    }
  }
</script>

{#if mode === 'choice'}
  <NextPlanChoice {completedMeso} on:choose={handleChoose} on:close={() => dispatch('close')} />
{/if}

{#if aiMounted}
  <div hidden={mode !== 'ai'}>
    <NextPlanWizard
      {recapData}
      {completedMeso}
      {exerciseLibrary}
      on:back={backFromAi}
      on:editManually={handleEditManually}
      on:close={() => dispatch('close')}
    />
  </div>
{/if}

{#if mode === 'manual'}
  {#key aiPlanForEditing}
    <ManualNextPlan
      {recapData}
      {completedMeso}
      {exerciseLibrary}
      initialPlan={aiPlanForEditing}
      on:back={backFromManual}
      on:close={() => dispatch('close')}
    />
  {/key}
{/if}
