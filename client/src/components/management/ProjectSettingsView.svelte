<script lang="ts">
    import { projectIdentities } from "$lib/yjsService.svelte";
    import { authStore } from "../../stores/authStore.svelte";
    import Loader from "../Loader.svelte";
    import { getLogger } from "../../lib/logger";
    const logger = getLogger("Route");
    import { goto } from "$app/navigation";
    import { renameProjectDescriptor } from "../../services/projectDirectoryService";
    import { projectStore } from "../../stores/projectStore.svelte";
    import { getFirebaseFunctionUrl } from "../../lib/firebaseFunctionsUrl";
    import { userManager } from "../../auth/UserManager";
    import { projectRoute } from "../../lib/publicProject";
    import { projectSettingsRoute } from "../../lib/managementPaths";
    import { isOnPrem } from "../../lib/deployment";

    interface Props {
        projectName: string;
    }

    let { projectName: currentTitle }: Props = $props();

    function memberRows(users: string[]) {
        // The roster preserves repeated IDs. Count occurrences per ID so other rows can move independently.
        const counts: Record<string, number> = Object.create(null);
        return users.map(id => {
            const occurrence = counts[id] ?? 0;
            counts[id] = occurrence + 1;
            return { id, key: `${occurrence}:${id}` };
        });
    }

    let project = $derived(
        projectStore.projects.find((p) => p.name === currentTitle),
    );
    let isLoading = $derived(!projectStore.isLoaded);

    let newTitle = $state("");
    let error = $state("");
    let isSaving = $state(false);

    // Sharing state
    let isGeneratingLink = $state(false);
    let shareLink = $state("");
    let shareError = $state("");

    // Initialize newTitle when currentTitle changes
    $effect(() => {
        if (currentTitle && !isSaving) {
            newTitle = currentTitle;
        }
    });

    async function saveTitle() {
        if (!project) return;
        if (!newTitle.trim()) {
            error = "Title cannot be empty";
            return;
        }
        if (newTitle === currentTitle) {
            // No change
            return;
        }

        const projectId = project.id; // Capture ID before async operation
        isSaving = true;
        error = "";

        try {
            const renamed = await renameProjectDescriptor(projectId, newTitle);
            await projectStore.refresh();
            goto(projectSettingsRoute(renamed.title), { replace: true });
        } catch (e) {
            logger.error({ error: e }, "Error");
            error = "An error occurred while saving.";
            isSaving = false;
        }
    }

    async function generateInvitationLink() {
        if (!project) return;
        isGeneratingLink = true;
        shareError = "";
        shareLink = "";

        try {
            const user = userManager.getCurrentUser();
            if (!user) throw new Error("Not logged in");

            const token = await userManager.auth.currentUser?.getIdToken();
            if (!token) throw new Error("Cannot get auth token");

            const url = getFirebaseFunctionUrl("generateProjectShareLink");

            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    idToken: token,
                    projectId: project.id,
                }),
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(`Failed to generate link: ${response.status} ${text}`);
            }

            const data = await response.json();
            if (data.token) {
                // Construct the full URL using the token
                const origin = window.location.origin;
                shareLink = `${origin}/share/${data.token}`;
            } else if (data.url) {
                shareLink = data.url;
            } else {
                throw new Error("No URL returned from server");
            }

        } catch (e: unknown) {
            logger.error({ error: e }, "Generate link error:");
            shareError = e instanceof Error ? e.message : "Failed to generate invitation link";
        } finally {
            isGeneratingLink = false;
        }
    }
</script>

<div class="container mx-auto px-4 py-8">
    <div class="mb-4">
        <a href={projectRoute(currentTitle)} class="text-blue-600 hover:underline">&larr; Back to project</a>
    </div>

    {#if isLoading}
         <div class="flex justify-center py-8">
            <Loader message="Loading..." />
        </div>
    {:else if !project}
        <div class="p-4 bg-yellow-50 text-yellow-800 rounded">
            Project "{currentTitle}" not found.
        </div>
    {:else}
        <h1 class="text-3xl font-bold mb-8">Settings for {currentTitle}</h1>

        <div class="max-w-lg space-y-8">
            <!-- Title Section -->
            <section class="bg-white p-6 rounded-lg shadow-sm border border-gray-200">
                <h2 class="text-xl font-semibold mb-4">Project Settings</h2>
                <div class="mb-6">
                    <label for="title" class="block text-sm font-medium text-gray-700 mb-2">
                        Project Title
                    </label>
                    <input
                        id="title"
                        type="text"
                        bind:value={newTitle}
                        class="w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500"
                        disabled={isSaving}
                    />
                </div>

                {#if error}
                    <div class="mb-4 p-3 bg-red-50 text-red-700 rounded text-sm">
                        {error}
                    </div>
                {/if}

                <button type="button"
                    onclick={saveTitle}
                    disabled={isSaving || !newTitle.trim()}
                    class="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center"
                >
                    {#if isSaving}
                        <svg class="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                        </svg>
                        Saving...
                    {:else}
                        Save Changes
                    {/if}
                </button>
            </section>

            {#if !isOnPrem}
            {#await projectIdentities(project.id, authStore.user?.id) then roster}
                {#if roster?.users}
                    <section class="bg-white p-6 rounded-lg shadow-sm border border-gray-200">
                        <h2 class="text-xl font-semibold mb-4">Project members</h2>
                        <ul class="break-all" aria-label="Project members">
                            {#each memberRows(roster.users) as { id, key } (key)}
                                <li>{id}{#if roster.labels.has(id)} — {roster.labels.get(id)}{/if}</li>
                            {/each}
                        </ul>
                    </section>
                {/if}
            {/await}
            <!-- Sharing Section -->
            <section class="bg-white p-6 rounded-lg shadow-sm border border-gray-200">
                <h2 class="text-xl font-semibold mb-4">Sharing</h2>
                <p class="text-sm text-gray-600 mb-4">
                    Generate a link to share this project with others. Anyone with the link can join and edit the project.
                </p>

                <button type="button"
                    onclick={generateInvitationLink}
                    disabled={isGeneratingLink}
                    class="px-4 py-2 bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center mb-4"
                >
                    {#if isGeneratingLink}
                        <svg class="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                        </svg>
                        Generating...
                    {:else}
                        Generate Invitation Link
                    {/if}
                </button>

                {#if shareError}
                    <div class="p-3 bg-red-50 text-red-700 rounded text-sm error">
                        {shareError}
                    </div>
                {/if}

                {#if shareLink}
                    <div class="mt-4">
                        <label for="share-link" class="block text-sm font-medium text-gray-700 mb-2">
                            Generated Link
                        </label>
                        <div class="flex">
                            <input
                                id="share-link"
                                type="text"
                                readonly
                                value={shareLink}
                                aria-label="Generated Link"
                                class="flex-1 px-3 py-2 border border-gray-300 rounded-l-md shadow-sm focus:outline-none bg-gray-50 text-gray-600"
                                onclick={(e) => (e.target as HTMLInputElement).select()}
                            />
                            <button type="button"
                                onclick={() => {
                                    navigator.clipboard.writeText(shareLink);
                                    alert("Copied to clipboard!");
                                }}
                                class="px-4 py-2 bg-gray-100 border border-l-0 border-gray-300 rounded-r-md hover:bg-gray-200 text-gray-700"
                            >
                                Copy
                            </button>
                        </div>
                        <p class="mt-2 text-xs text-gray-500">
                            Share this link with collaborators. It expires in 24 hours.
                        </p>
                    </div>
                {/if}
            </section>
            {/if}
        </div>
    {/if}
</div>
