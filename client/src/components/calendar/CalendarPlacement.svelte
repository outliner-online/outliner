<script lang="ts">
import { onMount } from "svelte";
import type { ComponentProps } from "svelte";
import { yjsStore } from "../../stores/yjsStore.svelte";
import CalendarView from "./CalendarView.svelte";
let props: ComponentProps<typeof CalendarView> = $props();
let revision = $state(0);
const entry = $derived.by(() => {
    void revision;
    return props.project.calendars.get(props.calendarId);
});
onMount(() => {
    const registry = props.project.calendars;
    const changed = () => revision++;
    registry.observe(changed);
    return () => registry.unobserve(changed);
});
</script>

{#if entry && yjsStore.syncError !== "denied"}
    {#key entry}
        {#key JSON.stringify([props.projectId, props.isReadOnly])}
            <CalendarView {...props} />
        {/key}
    {/key}
{/if}
