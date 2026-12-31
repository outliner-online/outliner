<script lang="ts">
import { onMount } from "svelte";
import { refreshKey, type SelectRefresh, validSeconds } from "../../services/yjstable/selectRefresh.svelte";

interface Settings {
    get(key: string): unknown;
    set(key: string, value: number): unknown;
    delete(key: string): void;
    observe(callback: (event: { keysChanged: Set<string> }) => void): void;
    unobserve(callback: (event: { keysChanged: Set<string> }) => void): void;
}
let { policy, entry, writable, run }: {
    policy: SelectRefresh;
    entry: Settings;
    writable: boolean;
    run: () => void;
} = $props();
let draft = $state<number>();
let invalid = $state(false);
onMount(() => {
    const source = entry;
    function read() {
        policy.configure(source.get(refreshKey));
        draft = policy.seconds;
        invalid = false;
    }
    function observe(event: { keysChanged: Set<string> }) {
        if (event.keysChanged.has(refreshKey)) read();
    }
    read();
    source.observe(observe);
    const dispose = policy.mount(run);
    return () => {
        source.unobserve(observe);
        dispose();
    };
});
function save() {
    if (!writable) return;
    if (!validSeconds(draft)) {
        invalid = true;
        return;
    }
    invalid = false;
    if (entry.get(refreshKey) !== draft) entry.set(refreshKey, draft);
}
function turnOff() {
    if (!writable) return;
    entry.delete(refreshKey);
    draft = undefined;
    invalid = false;
}
</script>

<div class="refresh" data-testid="select-refresh">
    <button type="button" disabled={policy.loading} onclick={policy.manual}>Refresh now</button>
    <span>Auto refresh {policy.seconds ? `${policy.seconds}s` : "off"}</span>
    {#if writable}
        <label>Interval (seconds) <input type="number" min="10" max="86400" step="1" bind:value={draft} /></label>
        <button type="button" onclick={save}>Save interval</button>
        <button type="button" onclick={turnOff}>Off</button>
        {#if invalid}<span role="alert">Enter whole seconds from 10 to 86400.</span>{/if}
    {/if}
    <span role="status">
        {#if policy.loading}Loading…{:else if policy.error}Refresh failed — {policy.error}{/if}
        Last success {#if policy.lastSuccess}<time datetime={policy.lastSuccess.toISOString()}>{policy.lastSuccess.toLocaleString()}</time>{:else}never{/if}
    </span>
</div>

<style>
.refresh { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; font-size: .8rem; }
input { width: 6rem; border: 1px solid #aaa; border-radius: 4px; padding: .2rem; }
button { border: 1px solid #aaa; border-radius: 4px; padding: .2rem .5rem; }
</style>
