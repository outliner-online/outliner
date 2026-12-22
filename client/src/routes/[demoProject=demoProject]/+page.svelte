<script lang="ts">
    import { resolve } from "$app/paths";
    import Loader from "../../components/Loader.svelte";
    import { page as pageState } from "$app/state";
    import { onDestroy, onMount } from "svelte";
    import PageList from "../../components/PageList.svelte";
    import { SeedDemoError } from "../../lib/demoSeed";
    import { DemoInitAborted, forceResetDemoProject, initializeDemoProject, releaseDemoProject } from "../../lib/demoInit";
    import { getLogger } from "../../lib/logger";
    import { isOnPrem } from "../../lib/deployment";

    const logger = getLogger("DemoListPage");
    import { store, isProvisionalProject } from "../../stores/store.svelte";
    import { yjsStore } from "../../stores/yjsStore.svelte";
        import Breadcrumb from "../../components/Breadcrumb.svelte";
    import ConfirmDialog from "../../components/ConfirmDialog.svelte";

    // Which demo project this route is showing (`demo`, `demo-ja`, …). The
    // `demoProject` matcher in src/params.ts guarantees it is a registered slug.
    const demoProject = $derived(pageState.params.demoProject as string);

    let isLoading = $state(true);
    let isResetting = $state(false);
    let resetDone = $state(false);
    let resetError: string | undefined = $state(undefined);
    let error: string | undefined = $state(undefined);
    let seedWarning: string | undefined = $state(undefined);
    let isDestroyed = false;
    let managementOpen = $state(false);
    let showResetConfirm = $state(false);

    // Reactive page list (depends on store.pagesVersion)
    let pages = $derived.by(() => {
        void store.pagesVersion;
        return store.pages?.current;
    });

    async function initializeDemo() {
        try {
            isLoading = true;
            error = undefined;
            seedWarning = undefined;

            // Connects immediately; template freshness is validated in parallel
            // and only reported back when it changed something.
            await initializeDemoProject(demoProject, {
                isDestroyed: () => isDestroyed,
                onValidated: (update) => {
                    if (update.seedFailure === "network") {
                        seedWarning = "Can't reach the demo server — retrying...";
                    } else {
                        seedWarning = undefined;
                    }
                },
            });
        } catch (err) {
            if (err instanceof DemoInitAborted) return;
            logger.error({ error: err instanceof Error ? err : new Error(String(err)) }, "Failed to initialize demo");
            error = err instanceof Error ? err.message : "An error occurred while loading the demo.";
        } finally {
            isLoading = false;
        }
    }

    // Manually trigger the reset that otherwise runs every 24 hours, then
    // reconnect with a fresh client so the page list reflects the reseeded
    // content instead of relying on live sync into the old document state.
    async function resetDemo() {
        if (isResetting) return;
        try {
            showResetConfirm = false;
            isResetting = true;
            resetDone = false;
            resetError = undefined;
            error = undefined;
            const handle = await forceResetDemoProject(demoProject);
            if (isDestroyed) return;
            if (!handle) {
                throw new Error("Failed to connect to the demo project.");
            }
            resetDone = error === undefined;
            setTimeout(() => { resetDone = false; }, 3000);
        } catch (err) {
            if (err instanceof SeedDemoError && err.rateLimitMs !== undefined) {
                const minutes = Math.ceil(err.rateLimitMs / 60000);
                resetError = `You can only reset the demo content once every ${minutes} minutes. Please try again later.`;
            } else if (err instanceof Error && err.message.includes("rate limited")) {
                resetError = "You can only reset the demo content once every 5 minutes. Please try again later.";
            } else {
                resetError = err instanceof Error ? err.message : "An error occurred while resetting the demo.";
            }
        } finally {
            isResetting = false;
        }
    }

    // Captured at mount: `$derived` is not readable once the component is
    // destroyed, and the release must name the project it acquired.
    let acquiredProject = "";

    onMount(() => {
        if (isOnPrem) {
            isLoading = false;
            return;
        }
        acquiredProject = demoProject;
        initializeDemo();
    });

    onDestroy(() => {
        isDestroyed = true;
        try {
            releaseDemoProject(acquiredProject);
        } catch (_e) { logger.error(_e); }
    });
</script>

<svelte:head>
    <title>Demo | Outliner</title>
</svelte:head>

{#if isOnPrem}
    <main class="container mx-auto px-4 py-8">
        <h1 class="text-3xl font-bold mb-4">Unavailable in this deployment</h1>
        <p>Public demo reseeding is not available in on-premises deployments.</p>
    </main>
{:else}
<main class="w-full min-w-0 px-4 py-8 md:px-8" data-testid="fluid-page-main">
    <div class="mb-4">
        <Breadcrumb items={[
            { label: "Home", href: resolve("/") },
            { label: "Demo Project" }
        ]} />

        <h1 class="text-2xl font-bold">Public Demo Project</h1>
        <div class="mt-2 flex flex-wrap items-center gap-3 text-sm text-gray-600">
            <p>This shared demo resets every 24 hours.</p>
            <details bind:open={managementOpen} class="relative" name="project-controls">
                <summary class="cursor-pointer rounded-md border border-gray-300 px-3 py-2">Demo management</summary>
                <button type="button"
                    onclick={() => { managementOpen = false; showResetConfirm = true; }}
                    disabled={isResetting || isLoading}
                    data-testid="demo-reset-button"
                    aria-busy={isResetting || isLoading}
                    class="absolute left-0 z-10 mt-1 w-48 rounded-md border border-gray-200 px-3 py-2 text-left shadow-lg {isResetting || isLoading ? 'bg-gray-300 text-gray-500 cursor-not-allowed' : 'bg-white text-red-700 hover:bg-red-50'}"
                >Reset demo content</button>
            </details>
            {#if isResetting}
                <span role="status">Resetting...</span>
            {/if}
        </div>
        <ConfirmDialog
            bind:isOpen={showResetConfirm}
            title="Reset Demo Content"
            message={`Reset “${demoProject}”? This will erase all current edits for everyone sharing this demo. This cannot be undone.`}
            confirmText="Reset"
            cancelText="Cancel"
            isDestructive={true}
            onConfirm={resetDemo}
            onCancel={() => { showResetConfirm = false; }}
        />
        {#if resetDone}
            <p class="mt-1 text-sm text-green-600" data-testid="demo-reset-done" role="status" aria-live="polite">
                Demo content has been reset.
            </p>
        {/if}
        {#if resetError}
            <p class="mt-1 text-sm text-red-600" data-testid="demo-reset-error" role="status" aria-live="assertive">
                {resetError}
            </p>
        {/if}
        {#if seedWarning}
            <!-- Non-blocking: freshness validation failed, but already-synced
                 demo content stays visible below. -->
            <p class="mt-1 text-sm text-red-600" data-testid="demo-seed-warning" role="status" aria-live="assertive">
                {seedWarning}
            </p>
        {/if}
    </div>

    {#if isLoading || ((!store.project?.ydoc || isProvisionalProject(store.project) || yjsStore.notYetSynced) && !yjsStore.syncError)}
        <div class="py-8"><Loader message="Loading Demo..." /></div>
    {:else if error || yjsStore.syncError}
        <div class="rounded-md bg-red-50 p-4" role="alert" aria-live="assertive">
            <div class="flex">
                <div class="flex-shrink-0">
                    <span class="text-red-400">⚠️</span>
                </div>
                <div class="ml-3">
                    <h2 class="text-sm font-medium text-red-800">An error occurred</h2>
                    <div class="mt-2 text-sm text-red-700">
                        <p>{error || "Connection to the real-time server failed or timed out."}</p>
                    </div>
                    <div class="mt-4">
                        <button type="button"
                            onclick={initializeDemo}
                            class="rounded-md bg-red-100 px-2 py-1.5 text-sm font-medium text-red-800 hover:bg-red-200 focus:outline-none focus:ring-2 focus:ring-red-600 focus:ring-offset-2"
                        >
                            Retry
                        </button>
                    </div>
                </div>
            </div>
        </div>
    {:else if !isLoading && !error && !yjsStore.syncError && (store.project?.ydoc && !isProvisionalProject(store.project) && !yjsStore.notYetSynced) && pages}
        <div class="mt-6" data-testid="demo-page-list">
            <!-- Keyed on the Y.Doc so a reset that replaces the document during
                 validation remounts the list against the new document. -->
            {#key store.project.ydoc.guid}
                <PageList
                    canWrite={!isResetting}
                    currentUser="anonymous"
                    project={store.project}
                    projectName={demoProject}
                    rootItems={pages}
                />
            {/key}
        </div>
    {:else if !isLoading && !error}
        <div class="rounded-md bg-gray-50 p-4">
            <p class="text-gray-700">
                Could not load the demo project.
            </p>
        </div>
    {/if}
</main>
{/if}
