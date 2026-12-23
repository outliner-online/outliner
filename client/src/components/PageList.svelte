<script lang="ts">
import { createEventDispatcher, tick } from "svelte";
import { goto } from "$app/navigation";
import {
    Item,
    Items,
    Project,
} from "../schema/app-schema";
import PageListItem from "./PageListItem.svelte";
import { searchHistoryStore } from "../stores/SearchHistoryStore.svelte";
import { pageViewStore } from "../stores/PageViewStore.svelte";
import { getBacklinkCount } from "../lib/backlinkCollector";
import { store } from "../stores/store.svelte";
import { allocatePageTitle, findPageByName, generateDefaultPageTitle } from "../utils/pageUtils";
import { DEFAULT_DEMO_SLUG } from "$shared/demoProjects";
import { projectPageRoute } from "../lib/publicProject";

interface Props {
    projectName?: string;
    project: Project;
    rootItems: Items; // Top-level item list (page list)
    currentUser?: string;
    onPageSelected?: (event: CustomEvent<{ pageId: string; pageName: string; }>) => void;
    canWrite?: boolean;
}

let {
    project,
    rootItems,
    currentUser = "anonymous",
    onPageSelected,
    projectName = project?.title || DEFAULT_DEMO_SLUG,
    canWrite = true
}: Props = $props();

const dispatch = createEventDispatcher();

// Suggest a default title in development environment
const isDev = typeof import.meta !== "undefined" && import.meta.env?.DEV === true;
let pageTitle = $state(isDev ? generateDefaultPageTitle() : "");
let inputEl: HTMLInputElement | undefined = $state();
let creating = $state(false);
let newPageButton = $state<HTMLButtonElement>();
let viewMenu: HTMLDetailsElement;
const sortLabels: Record<string, string> = {
    modified: "Modified", created: "Created", visited: "Last visited",
    linked: "Most linked", viewed: "Most viewed", title: "Title",
};

async function startCreation() {
    if (!canWrite) return;
    viewMenu.open = false;
    creating = true;
    await tick();
    inputEl?.focus();
    inputEl?.select();
}

function cancelCreation() {
    creating = false;
    pageTitle = isDev ? generateDefaultPageTitle() : "";
    newPageButton?.focus();
}

function closeView() {
    viewMenu.open = false;
    viewMenu.querySelector("summary")?.focus();
}

let isGridView = $state(true); // Default to grid view
let sortBy = $state("modified");
let initialized = $state(false);

$effect(() => {
    if (!initialized) {
        const savedView = localStorage.getItem('outliner_page_list_view');
        if (savedView !== null) {
            isGridView = savedView === 'grid';
        }
        const savedSort = localStorage.getItem('outliner_page_list_sort');
        if (savedSort && Object.hasOwn(sortLabels, savedSort)) {
            sortBy = savedSort;
        }
        initialized = true;
    }
});

$effect(() => {
    if (initialized) {
        localStorage.setItem('outliner_page_list_view', isGridView ? 'grid' : 'list');
        localStorage.setItem('outliner_page_list_sort', sortBy);
    }
});

let sortedItems = $derived.by(() => {
    const items = Array.from(rootItems);

    let backlinkCounts: Map<string, number> | undefined;
    if (sortBy === "linked") {
        backlinkCounts = new Map(items.map(i => [i.text, getBacklinkCount(i.text)]));
    }

    items.sort((a, b) => {
        switch (sortBy) {
            case "created":
                return b.created - a.created;
            case "visited": {
                const aIdx = searchHistoryStore.history.indexOf(a.text);
                const bIdx = searchHistoryStore.history.indexOf(b.text);
                const aOrder = aIdx !== -1 ? aIdx : Infinity;
                const bOrder = bIdx !== -1 ? bIdx : Infinity;
                return aOrder - bOrder;
            }
            case "linked":
                return (backlinkCounts?.get(b.text) ?? 0) - (backlinkCounts?.get(a.text) ?? 0);
            case "viewed":
                return pageViewStore.get(b.text) - pageViewStore.get(a.text);
            case "title":
                return a.text.localeCompare(b.text);
            case "modified":
            default:
                return b.lastChanged - a.lastChanged;
        }
    });
    return items;
});

function handleCreatePage() {
    if (!canWrite || !creating) return;
    creating = false;
    if (!pageTitle.trim() && !isDev) {
        pageTitle = generateDefaultPageTitle();
    }

    if (store.pageExists(pageTitle)) {
        const existingPage = findPageByName(project.items, pageTitle);
        if (existingPage) {
            selectPage(existingPage);
            goto(projectPageRoute(projectName, existingPage.text.trimEnd()));
            pageTitle = "";
            return;
        }
    }

    // Add a page directly to the project
    const allocatedTitle = allocatePageTitle(project.items, pageTitle);
    const newPage = project.addPage(allocatedTitle, currentUser);
    selectPage(newPage);

    // Also explicitly route to the new page when created via UI (e.g. hitting Enter)
    goto(projectPageRoute(projectName, newPage.text.trimEnd()));

    pageTitle = isDev ? generateDefaultPageTitle() : "";
}

function handleKeyDown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
        e.preventDefault();
        cancelCreation();
    } else if (e.key === "Enter" && !e.repeat) {
        e.preventDefault();
        handleCreatePage();
    }
}


function selectPage(page: Item) {
    // Fire event for UI updates (e.g. tracking last selected),
    // but don't handle navigation here anymore, let the <a> tag handle it.
    if (onPageSelected) {
        const event = new CustomEvent("pageSelected", {
            detail: {
                pageId: page.id,
                pageName: page.text,
            },
        });
        onPageSelected(event);
    }

    // Dispatch custom event
    dispatch("pageSelected", {
        pageId: page.id,
        pageName: page.text,
    });
}
</script>

<div class="mb-5 rounded-md border border-gray-200 bg-white p-4">
    <div class="mb-4 flex flex-wrap items-center gap-3">
        <h2 class="m-0 text-lg font-medium text-gray-800">Pages</h2>
        {#if canWrite}
            <button type="button" bind:this={newPageButton} onclick={startCreation}
                aria-expanded={creating}
                class="rounded-md px-3 py-2 text-sm font-medium {creating ? 'text-gray-600' : 'bg-blue-600 text-white hover:bg-blue-700'}"
            >+ New page</button>
        {/if}
        <details class="relative ml-auto" bind:this={viewMenu} name="project-controls">
            <summary class="cursor-pointer rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-700">
                View · {sortLabels[sortBy]} · {isGridView ? "Grid" : "List"}
            </summary>
            <div class="absolute right-0 z-10 mt-1 w-48 rounded-md border border-gray-200 bg-white p-2 text-sm shadow-lg">
                <fieldset>
                    <legend class="px-2 py-1 font-medium">Sort order</legend>
                    {#each Object.entries(sortLabels) as [value, label] (value)}
                        <button type="button" aria-pressed={sortBy === value}
                            class="block w-full rounded px-2 py-1 text-left hover:bg-gray-100 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                            onclick={() => { sortBy = value; closeView(); }}>{label}</button>
                    {/each}
                </fieldset>
                <fieldset class="mt-2">
                    <legend class="px-2 py-1 font-medium">Layout</legend>
                    {#each ["List", "Grid"] as layout (layout)}
                        <button type="button" aria-label={layout + " view"} aria-pressed={isGridView === (layout === "Grid")}
                            class="rounded px-2 py-1 hover:bg-gray-100 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                            onclick={() => { isGridView = layout === "Grid"; closeView(); }}>{layout}</button>
                    {/each}
                </fieldset>
            </div>
        </details>
    </div>

    {#if canWrite && creating}
        <div class="mb-4 flex gap-2">
            <input
                type="text"
                bind:this={inputEl}
                bind:value={pageTitle}
                placeholder="New page name"
                aria-label="New page name"
                onkeydown={handleKeyDown}
                class="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 text-sm transition-shadow focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/10"
            />
            <button type="button"
                onclick={handleCreatePage}
                aria-label="Create new page"
                class="flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="12" y1="5" x2="12" y2="19"></line>
                    <line x1="5" y1="12" x2="19" y2="12"></line>
                </svg>
                <span>Create</span>
            </button>
            <button type="button" class="text-sm text-gray-600" onclick={cancelCreation}>Cancel</button>
        </div>
    {/if}

    <ul aria-label="Pages" class="m-0 list-none gap-4 p-0 {isGridView ? 'grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4' : 'flex flex-col'}">
        {#each sortedItems as page (page.id)}
            {@const pageName = page.text.trimEnd()}
            {#if pageName}
                <PageListItem {page} {isGridView} href={projectPageRoute(projectName, pageName)} onPageClick={() => selectPage(page)} />
            {/if}
        {/each}

        {#if sortedItems.length === 0}
            <li class="col-span-full flex flex-col items-center gap-3 rounded-md bg-gray-50 px-4 py-8 text-center text-gray-500 border border-gray-200">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-gray-500" aria-hidden="true">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                    <polyline points="14 2 14 8 20 8"></polyline>
                </svg>
                <div class="text-center">
                    <p class="m-0 mb-2 text-sm">No pages found.</p>
                    {#if canWrite}
                        <button type="button"
                            onclick={startCreation}
                            class="text-sm font-medium text-blue-600 hover:text-blue-500 hover:underline focus:outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
                        >
                            Create a new page to get started
                        </button>
                    {/if}
                </div>
            </li>
        {/if}
    </ul>
</div>
