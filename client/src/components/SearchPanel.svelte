<script lang="ts">
import { getLogger } from "../lib/logger";
const logger = getLogger("SearchPanel");
    import { goto } from "$app/navigation";
    import { onDestroy, untrack } from "svelte";
    import { page as pageState } from "$app/state";
    import { store } from "../stores/store.svelte";
    import {
        buildRegExp,
        findFirstReplaceTarget,
        replaceAll,
        replaceFirst,
        type ReplaceOptions,
        searchItems,
        type SearchOptions,
    } from "../lib/search";
    import {
        applyGridReplaceToMatches,
        gridSearchMatches,
        clearGridSearchHighlights,
        navigateGridSearchMatch,
        replaceGridMatch,
        replaceGridMatches,
        type GridCellSearchMatch,
        type UnifiedSearchMatch,
    } from "../lib/search/unifiedSearch";
    import { iterateItems, iterateItemsDeep } from "../utils/itemTraversal";
    import { searchHighlightStore } from "../stores/searchHighlightStore.svelte";
    import type { Item, Project } from "../schema/app-schema";
    import ConfirmDialog from "./ConfirmDialog.svelte";
    import { projectPageRoute } from "../lib/publicProject";

    interface Props {
        isVisible?: boolean;
        pageItem?: Item | null;
        project?: Project | null;
        onclose?: () => void;
    }

    let {
        isVisible = false,
        pageItem = null,
        project = null,
        onclose,
    }: Props = $props();

    let matches: UnifiedSearchMatch[] = $state([]);
    let activeMatchIndex = $state(-1);
    /**
     * A Grid hit is replaceable per `m.replaceable` (writable vs computed/
     * read-only). A text hit is replaceable unless it is the protected page
     * title (`skipRoot`, i.e. `itemId === pageId`) and `includePageTitles`
     * is off -- the same guard `replaceOptions()`/`replacementRoots()` apply
     * to an actual Replace, so the count must not overstate what a click on
     * Replace/Replace All can actually change.
     */
    let replaceableCount = $derived(matches.filter((m) => {
        if (m.kind === "grid-cell") return m.replaceable;
        return includePageTitles || m.itemId !== m.pageId;
    }).length);

    let searchQuery = $state("");
    let replaceText = $state("");
    let isRegexMode = $state(false);
    let isCaseSensitive = $state(false);
    let isWholeWord = $state(false);
    let searchScope: "project" | "page" | "selection" = $state("page");

    $effect(() => {
        clearGridSearchHighlights();
        searchHighlightStore.searchQuery = isVisible ? searchQuery : "";
        searchHighlightStore.isRegexMode = isRegexMode;
        searchHighlightStore.isCaseSensitive = isCaseSensitive;
        searchHighlightStore.isWholeWord = isWholeWord;
    });
    let matchCount = $state(0);
    let inputEl: HTMLInputElement | undefined = $state();
    let showReplaceAllConfirm = $state(false);
    // Feedback for a Replace/Replace All that skipped a Grid hit: a
    // read-only/computed cell, or a substitution with no deterministic typed
    // value for that column (FTR-5194). Cleared on the next search/replace.
    let replaceStatus: string | undefined = $state();
    let replacePending = $state(false);
    // Page titles are the depth-0 item of a page tree. Rewriting one renames the
    // page, changing its URL and dangling every incoming [Page Title] link, so it
    // is opt-in and always confirmed.
    let includePageTitles = $state(false);
    let showRenameConfirm = $state(false);
    let pendingRename: { pages: Item[]; run: () => void | Promise<void> } | undefined = $state(undefined);

    let replaceOpen = $state(true);
    let optionsOpen = $state(true);

    $effect(() => {
        const match = matches[activeMatchIndex];
        searchHighlightStore.activeMatch = isVisible && match?.kind === "text-item" ? match : undefined;
    });

    function keepQueryFocus(event: MouseEvent) {
        if (document.activeElement === inputEl) event.preventDefault();
    }

    function closePanel() {
        replaceOpen = true;
        optionsOpen = true;
        onclose?.();
    }

    // The fixed toolbar publishes its measured border-box height. Android
    // Chrome can pan the visual viewport as well as shrink it for the IME.
    function fitViewport(panel: HTMLElement) {
        const viewport = window.visualViewport;
        function update() {
            panel.style.setProperty("--visible-top", (viewport?.offsetTop ?? 0) + "px");
            panel.style.setProperty("--visible-left", (viewport?.offsetLeft ?? 0) + "px");
            panel.style.setProperty("--visible-width", (viewport?.width ?? window.innerWidth) + "px");
            panel.style.setProperty("--visible-height", (viewport?.height ?? window.innerHeight) + "px");
        }
        update();
        panel.querySelector("input")?.focus({ preventScroll: true });
        viewport?.addEventListener("resize", update);
        viewport?.addEventListener("scroll", update);
        window.addEventListener("resize", update);
        return {
            destroy() {
                viewport?.removeEventListener("resize", update);
                viewport?.removeEventListener("scroll", update);
                window.removeEventListener("resize", update);
            },
        };
    }

    function getPagesToSearch(): Item[] {
        // 1) Prioritize project.items
        try {
            const items = project?.items;
            const arr: Item[] = [];
            if (items) {
                for (const p of iterateItems(items)) arr.push(p);
            }
            if (arr.length) return arr;
        } catch (_e) { /* ignore */ }
        // 2) Fallback to generalStore.pages.current
        try {
            const w = typeof window !== 'undefined' ? (window as Window & typeof globalThis & { generalStore?: { pages?: { current?: unknown[] } } }) : undefined;
            const gs = typeof window !== 'undefined' ? w?.generalStore : undefined;
            const pages = gs?.pages?.current;
            const arr: Item[] = [];
            if (pages) {
                for (const p of iterateItems(pages)) arr.push(p);
            }
            return arr;
        } catch {
            return [];
        }
    }

    function handleSearch() {
        replaceStatus = undefined;
        const options: SearchOptions = {
            regex: isRegexMode,
            caseSensitive: isCaseSensitive,
            wholeWord: isWholeWord,
        };
        const pages = searchScope === "project" ? getPagesToSearch() : pageItem ? [pageItem] : [];
        try {
            logger.debug("SearchPanel.handleSearch invoked", {
                query: searchQuery,
                pagesLen: pages.length,
            });
        } catch (_e) { /* ignore */ }

        const newMatches: UnifiedSearchMatch[] = [];
        if (pages.length) {
            for (const p of pages) {
                const currentPageMatches: UnifiedSearchMatch[] = [];
                const pageMatches = searchScope === "selection" ? [] : searchItems(p, searchQuery, options);
                for (const m of pageMatches) {
                    const text = textOf(m.item);
                    for (const range of m.matches) {
                        currentPageMatches.push({
                            kind: "text-item",
                            pageId: pageIdentity(p),
                            pageTitle: textOf(p),
                            itemId: m.item.id,
                            text,
                            range,
                        });
                    }
                }
                const visualOrder: Record<string, number> = {};
                let rank = 0;
                for (const item of iterateItemsDeep([p])) {
                    visualOrder[item.id] = rank;
                    visualOrder[item.key] = rank++;
                }
                if (searchScope !== "project") {
                    currentPageMatches.push(
                        ...gridSearchMatches(pageIdentity(p), searchQuery, options, searchScope === "selection"),
                    );
                }
                currentPageMatches.sort((a, b) => {
                    const aId = a.kind === "grid-cell" ? a.placementId : a.itemId;
                    const bId = b.kind === "grid-cell" ? b.placementId : b.itemId;
                    return (visualOrder[aId] ?? Number.MAX_SAFE_INTEGER)
                        - (visualOrder[bId] ?? Number.MAX_SAFE_INTEGER);
                });
                newMatches.push(...currentPageMatches);
            }
        }

        matches = newMatches;
        matchCount = matches.length;
        activeMatchIndex = matchCount ? 0 : -1;
        try {
            if (import.meta.env.MODE === "test" || window.__E2E__) {
                window.__E2E_LAST_MATCH_COUNT__ = matchCount;
            }
            logger.debug("SearchPanel.handleSearch matches", {
                matchCount,
                items: matches.map((m) => ({ page: m.pageTitle, item: m.text })),
            });
        } catch (_e) { /* ignore */ }

    }

    function textOf(item: { text?: unknown } | null | undefined): string {
        const t = (item as { text?: { toString?: () => string } } | null | undefined)?.text;
        return t?.toString?.() ?? String(t ?? "");
    }

    function pageIdentity(item: Item): string {
        return item.id || item.key;
    }

    function replaceOptions(): ReplaceOptions {
        return {
            regex: isRegexMode,
            caseSensitive: isCaseSensitive,
            wholeWord: isWholeWord,
            skipRoot: !includePageTitles,
        };
    }

    function replacementRoots(): Item[] {
        if (searchScope === "selection") return [];
        return searchScope === "project" ? getPagesToSearch() : pageItem ? [pageItem] : [];
    }

    /** Pages whose title the pending replacement would rewrite (i.e. rename). */
    function pagesRenamedByReplaceAll(pages: Item[], options: ReplaceOptions): Item[] {
        if (!includePageTitles || !searchQuery) return [];
        const regex = buildRegExp(searchQuery, options);
        return pages.filter((p) => {
            const text = textOf(p);
            regex.lastIndex = 0;
            return text.replace(regex, replaceText) !== text;
        });
    }

    function renameMessage(pages: Item[]): string {
        const titles = pages.map((p) => `"${textOf(p)}"`).join(", ");
        const plural = pages.length === 1 ? "page" : "pages";
        return `This will rename ${pages.length} ${plural} (${titles}). `
            + `Incoming [links] to ${pages.length === 1 ? "it" : "them"} will no longer resolve, `
            + `and this action cannot be undone.`;
    }

    function confirmRename(pages: Item[], run: () => void | Promise<void>) {
        pendingRename = { pages, run };
        showRenameConfirm = true;
    }

    /** Follow a rename of the open page instead of leaving the route 404-ing. */
    function followRenameIfNeeded(previousTitle: string | undefined) {
        if (!previousTitle || !pageItem) return;
        const newTitle = textOf(pageItem);
        if (!newTitle || newTitle === previousTitle) return;
        const currentPage = pageState;
        if (currentPage.params?.page !== previousTitle) return;
        const routedProject = currentPage.params?.demoProject ?? currentPage.params?.project;
        // A rename rewrites where the open page lives; it is not a visit to a
        // different page, so it replaces the entry instead of stacking history.
        const options = { replace: true, reset: false };
        if (routedProject) goto(projectPageRoute(routedProject, newTitle), options);
    }

    /** The single page a Grid replace runs against; Grid participates in Page and Selection scope only, matching Find (FTR-5193). */
    function gridPageScope(): string | undefined {
        if (searchScope === "project" || !pageItem) return undefined;
        return pageIdentity(pageItem);
    }

    function summarizeGridReplaceStatus(
        outcome: {
            appliedCells: number;
            skippedReadOnly: number;
            skippedInvalid: number;
            refused: number;
            errors: unknown[];
        },
    ): string | undefined {
        const skipped = outcome.skippedReadOnly + outcome.skippedInvalid + outcome.refused;
        if (skipped === 0) return undefined;
        const parts: string[] = [];
        if (outcome.skippedReadOnly) parts.push(`${outcome.skippedReadOnly} read-only`);
        if (outcome.skippedInvalid) parts.push(`${outcome.skippedInvalid} not convertible for their column`);
        if (outcome.refused) parts.push(`${outcome.refused} refused after live-source validation`);
        if (outcome.errors.length) {
            parts.push(`provider failure: ${outcome.errors.map(error => error instanceof Error ? error.message : String(error)).join(", ")}`);
        }
        return `${outcome.appliedCells} Grid cell${outcome.appliedCells === 1 ? "" : "s"} replaced; `
            + `${skipped} left unchanged (${parts.join(", ")}).`;
    }

    /**
     * Replaces one located Grid hit, then lands on whatever now occupies its
     * slot in the refreshed unified session -- the next valid match, since
     * the replaced hit is gone (FTR-5194).
     *
     * The Grid's own query result refreshes from a debounced PGlite
     * re-query, so a `handleSearch()` called synchronously right after this
     * write would still re-read the pre-replace value and see the same hit.
     * `applyGridReplaceToMatches` patches the held `matches` list directly
     * from the write's own outcome instead of re-deriving it from that
     * not-yet-refreshed query result.
     */
    async function replaceCurrentGridMatch(match: GridCellSearchMatch, index: number) {
        if (replacePending) return;
        replacePending = true;
        let outcome;
        try {
            outcome = await replaceGridMatch(match, searchQuery, replaceText, replaceOptions());
        } catch (error) {
            logger.error({ error }, "Grid Replace failed");
            replaceStatus = `Grid Replace failed: ${error instanceof Error ? error.message : String(error)}`;
            return;
        } finally {
            replacePending = false;
        }
        if (!outcome) return;
        if (!outcome.applied) {
            if (outcome.error !== undefined) {
                replaceStatus = `Grid Replace failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`;
                return;
            }
            replaceStatus = outcome.reason === "invalid-value"
                ? "That result isn't a valid value for this column, so the cell was left unchanged."
                : outcome.reason === "read-only"
                ? "That cell is read-only and can't be replaced."
                : "That Grid result changed or could not be revalidated, so it was left unchanged.";
            return;
        }
        replaceStatus = undefined;
        matches = applyGridReplaceToMatches(matches, [outcome], match.pageId, match.pageTitle, searchQuery, replaceOptions());
        matchCount = matches.length;
        activeMatchIndex = matches.length ? Math.min(index, matches.length - 1) : -1;
        if (activeMatchIndex >= 0) jumpTo(matches[activeMatchIndex]);
    }

    function handleReplace() {
        if (replacePending) return;
        if (!searchQuery) return;

        const current = activeMatchIndex >= 0 ? matches[activeMatchIndex] : undefined;
        if (current?.kind === "grid-cell") {
            replaceCurrentGridMatch(current, activeMatchIndex);
            return;
        }

        const options = replaceOptions();
        const roots = replacementRoots();

        // Find the item the replacement would hit first, so a page rename can be
        // confirmed before anything is modified.
        for (const p of roots) {
            const target = findFirstReplaceTarget(p, searchQuery, replaceText, options);
            if (!target) continue;
            const run = () => {
                const previousTitle = textOf(pageItem);
                replaceFirst(p, searchQuery, replaceText, options);
                handleSearch();
                followRenameIfNeeded(previousTitle);
            };
            if (target.isRoot) {
                confirmRename([p], run);
            } else {
                run();
            }
            return;
        }

        // No text target (or Selection scope, which has none): fall back to the
        // earliest replaceable Grid hit in the unified session.
        const gridMatch = matches.find((m): m is GridCellSearchMatch => m.kind === "grid-cell" && m.replaceable);
        if (gridMatch) replaceCurrentGridMatch(gridMatch, matches.indexOf(gridMatch));
    }

    function handleReplaceAll() {
        if (!searchQuery) return;
        showReplaceAllConfirm = true;
    }

    async function confirmReplaceAll() {
        if (replacePending) return;
        showReplaceAllConfirm = false;
        const options = replaceOptions();
        const roots = replacementRoots();
        const gridPageId = gridPageScope();

        const run = async () => {
            replacePending = true;
            const previousTitle = textOf(pageItem);
            for (const p of roots) {
                replaceAll(p, searchQuery, replaceText, options);
            }
            let gridOutcome;
            try {
                gridOutcome = gridPageId
                    ? await replaceGridMatches(gridPageId, searchQuery, replaceText, options, searchScope === "selection")
                    : undefined;
            } catch (error) {
                logger.error({ error }, "Grid Replace All failed");
                replaceStatus = `Text replacements were applied, but Grid Replace All failed: ${
                    error instanceof Error ? error.message : String(error)
                }`;
                handleSearch();
                followRenameIfNeeded(previousTitle);
                return;
            } finally {
                replacePending = false;
            }
            // handleSearch() re-derives text hits correctly (Yjs item text is
            // synchronous) but, like replaceCurrentGridMatch, would still see
            // pre-replace Grid values from that Grid's own debounced query
            // refresh -- patch the just-rewritten cells in afterwards instead
            // of trusting handleSearch()'s Grid portion.
            handleSearch();
            if (gridOutcome?.applied.length) {
                matches = applyGridReplaceToMatches(
                    matches,
                    gridOutcome.applied,
                    gridPageId!,
                    textOf(pageItem),
                    searchQuery,
                    options,
                    searchScope !== "selection",
                );
                matchCount = matches.length;
                activeMatchIndex = matchCount ? Math.min(activeMatchIndex, matchCount - 1) : -1;
            }
            followRenameIfNeeded(previousTitle);
            if (gridOutcome) replaceStatus = summarizeGridReplaceStatus(gridOutcome);
        };

        const renamed = pagesRenamedByReplaceAll(roots, options);
        if (renamed.length) {
            confirmRename(renamed, run);
        } else {
            run();
        }
    }

    function jumpTo(match: UnifiedSearchMatch) {
        if (match.kind === "grid-cell") {
            navigateGridSearchMatch(match);
            return;
        }
        if (!project) return;
        const pageName = match.pageTitle;
        const currentPage = pageState;
        const routedProject = currentPage.params?.demoProject ?? currentPage.params?.project ?? project.title;
        if (pageItem?.id === match.pageId) {
            document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(match.itemId)}"]`)
                ?.scrollIntoView({ block: "center" });
        } else {
            goto(projectPageRoute(routedProject, pageName));
        }
    }

    function moveMatch(delta: number) {
        if (!matches.length) return;
        activeMatchIndex = (activeMatchIndex + delta + matches.length) % matches.length;
        jumpTo(matches[activeMatchIndex]);
    }

    onDestroy(() => {
        clearGridSearchHighlights();
        searchHighlightStore.activeMatch = undefined;
        searchHighlightStore.searchQuery = "";
    });

    $effect(() => {
        // React to page changes
        void store.pagesVersion;
        if (searchQuery) {
            untrack(() => handleSearch());
        }
    });
</script>

<svelte:window onkeydown={(e) => {
    if (isVisible && e.key === 'Escape') {
        const active = document.activeElement;
        const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || (active as HTMLElement).isContentEditable);
        const isWithinSearchPanel = inputEl?.contains(active) || active?.closest('.search-panel');
        if (!isInput || isWithinSearchPanel) {
            closePanel();
        }
    }
}} />

{#if isVisible}
    <div
        use:fitViewport
        class="search-panel"
        data-testid="search-panel"
        role="search"
        aria-label="Search and Replace"
    >
        <div class="search-input-group">
            <input
                aria-label="Search"
                id="search-input"
                type="text"
                bind:this={inputEl}
                bind:value={searchQuery}
                placeholder="Enter search term"
                class="search-input"
                data-testid="search-input"
            />
            <button type="button"
                onmousedown={keepQueryFocus} onclick={handleSearch}
                class="search-btn-action"
                data-testid="search-button">Search</button
            >
            <button type="button" class="close-btn" aria-label="Close Search Panel" onmousedown={keepQueryFocus} onclick={closePanel}>×</button>
        </div>
        <section class="search-panel-content" aria-label="Search and Replace">
            <div class="search-results" data-testid="search-results">
                <p data-testid="search-results-hits" aria-live="polite">Hits: {matchCount}</p>
                {#if replaceableCount < matchCount}
                    <p class="search-replaceable-hint" data-testid="search-replaceable-hint" aria-live="polite">
                        {replaceableCount} replaceable
                    </p>
                {/if}
                {#if activeMatchIndex >= 0}
                    <p class="search-match-position" aria-live="polite">
                        Match {activeMatchIndex + 1} of {matchCount}
                    </p>
                {/if}
                <div class="search-navigation">
                    <button type="button" onmousedown={keepQueryFocus} onclick={() => moveMatch(-1)} disabled={!matchCount}>Previous</button>
                    <button type="button" onmousedown={keepQueryFocus} onclick={() => moveMatch(1)} disabled={!matchCount}>Next</button>
                </div>
            </div>
            <div class="sections">
                <button type="button" aria-label="Toggle Replace" aria-expanded={replaceOpen} onclick={() => replaceOpen = !replaceOpen}>Replace</button>
                <button type="button" aria-label="Search options" aria-expanded={optionsOpen} onclick={() => optionsOpen = !optionsOpen}>Options</button>
            </div>
            {#if replaceOpen}
                <div class="replace-input-group">
                    <input
                        aria-label="Replacement text"
                        id="replace-input"
                        type="text"
                        bind:value={replaceText}
                        placeholder="Enter replacement term"
                        class="replace-input"
                        data-testid="replace-input"
                    />
                    <button type="button"
                        onclick={handleReplace}
                        disabled={replacePending}
                        class="replace-btn"
                        data-testid="replace-button">Replace</button
                    >
                    <button type="button"
                        onclick={handleReplaceAll}
                        disabled={replacePending}
                        class="replace-all-btn"
                        data-testid="replace-all-button">Replace All</button
                    >
                </div>
                {#if replaceStatus}
                    <p class="replace-status" data-testid="replace-status" role="status">{replaceStatus}</p>
                {/if}
            {/if}
            {#if optionsOpen}
                <div class="search-options">
                    <label class="option-checkbox" for="regex-checkbox">
                        <input id="regex-checkbox" type="checkbox" bind:checked={isRegexMode} />
                        Regex
                    </label>
                    <label class="option-checkbox" for="case-sensitive-checkbox">
                        <input id="case-sensitive-checkbox" type="checkbox" bind:checked={isCaseSensitive} />
                        Case Sensitive
                    </label>
                    <label class="option-checkbox" for="whole-word-checkbox">
                        <input id="whole-word-checkbox" type="checkbox" bind:checked={isWholeWord} />
                        Whole Word
                    </label>
                    <label for="search-scope">Scope:</label>
                    <select id="search-scope" bind:value={searchScope}>
                        <option value="project">Project text</option>
                        <option value="page">Page</option>
                        <option value="selection">Selection</option>
                    </select>
                    {#if searchScope === "project"}
                        <span class="scope-hint">Grid cells are available in Page or Selection scope.</span>
                    {/if}
                    <label class="option-checkbox" for="include-page-titles-checkbox">
                        <input
                            id="include-page-titles-checkbox"
                            type="checkbox"
                            data-testid="include-page-titles-checkbox"
                            bind:checked={includePageTitles}
                        />
                        Include page titles
                    </label>
                </div>
            {/if}
            <div class="search-results">
                <ul data-testid="search-results-list">
                    {#each matches as m, index (`${m.kind}-${m.pageId}-${m.kind === "grid-cell" ? `${m.placementId}-${m.rowId}-${m.columnId}` : m.itemId}-${m.range.index}`)}
                        <li
                            class="result-item"
                            data-testid="search-result-item"
                        >
                            <button type="button"
                                class="result-button"
                                aria-current={index === activeMatchIndex ? "true" : undefined}
                                data-testid="search-result-button"
                                data-placement-id={m.kind === "grid-cell" ? m.placementId : undefined}
                                onclick={() => { activeMatchIndex = index; jumpTo(m); }}
                            >
                                <span
                                    class="result-page"
                                    data-testid="search-result-page"
                                    >{m.pageTitle}</span
                                >
                                -
                                <span
                                    class="result-snippet"
                                    data-testid="search-result-snippet"
                                    >{m.kind === "grid-cell" ? `${m.columnId}: ${m.text}` : m.text}</span
                                >
                                {#if m.kind === "grid-cell" && !m.replaceable}
                                    <span class="result-readonly" data-testid="search-result-readonly">read-only</span>
                                {/if}
                            </button>
                        </li>
                    {/each}
                </ul>
            </div>
        </section>
    </div>
{/if}

<ConfirmDialog
        bind:isOpen={showRenameConfirm}
        title="Rename pages?"
        message={renameMessage(pendingRename?.pages || [])}
        confirmText="Rename and Replace"
        isDestructive={true}
        onConfirm={() => {
            const pending = pendingRename;
            showRenameConfirm = false;
            pendingRename = undefined;
            void pending?.run();
        }}
        onCancel={() => {
            showRenameConfirm = false;
            pendingRename = undefined;
        }}
    />

<ConfirmDialog
        bind:isOpen={showReplaceAllConfirm}
        title="Replace All"
        message="Are you sure you want to replace all occurrences? This action cannot be undone."
        confirmText="Replace All"
        isDestructive={true}
        onConfirm={confirmReplaceAll}    onCancel={() => showReplaceAllConfirm = false}
    />

<style>
    .search-panel {
        position: fixed;
        --panel-top: max(var(--toolbar-height, 0px), var(--visible-top));
        box-sizing: border-box;
        top: var(--panel-top);
        left: calc(var(--visible-left) + max(0px, var(--visible-width) - 520px));
        width: min(500px, var(--visible-width));
        max-height: calc(var(--visible-top) + var(--visible-height) - var(--panel-top));
        display: flex;
        flex-direction: column;
        overflow-wrap: anywhere;
        background: white;
        border: 1px solid #ddd;
        border-radius: 8px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        z-index: 1001;
    }

    .search-input-group, .replace-input-group, .sections, .search-results, .search-navigation, .search-options {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
    }

    .search-input-group {
        flex: none;
        flex-wrap: nowrap;
        padding: 8px;
        border-bottom: 1px solid #eee;
    }

    .close-btn {
        width: 40px;
        height: 40px;
        background: none;
        border: none;
        font-size: 24px;
        cursor: pointer;
    }

    .search-panel-content {
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 8px;
    }

    .search-results p { margin: 0; }
    .search-navigation { margin-left: auto; }
    .sections, .replace-input-group, .search-options { margin-top: 8px; }
    .sections button, .search-navigation button {
        padding: 6px 10px;
        border: 1px solid #ddd;
        border-radius: 4px;
        cursor: pointer;
    }

    .search-navigation button:disabled { color: #666; cursor: default; }
    .sections button[aria-expanded=true] { background: #edf6ff; }
    .sections button::before { content: "▸ "; }
    .sections button[aria-expanded=true]::before { content: "▾ "; }
    .replace-input-group .replace-input { flex-basis: 160px; }
    .result-button[aria-current=true] { background: #fff3cd; }
    :global(.search-highlight[aria-current="true"]) { outline: 2px solid currentColor; }

    @media (max-width: 768px) {
        .search-panel { left: var(--visible-left); width: var(--visible-width); }
        .replace-input-group .replace-input { flex-basis: 100%; }
    }

    .search-input,
    .replace-input {
        flex: 1;
        min-width: 0;
        padding: 8px 12px;
        border: 1px solid #ddd;
        border-radius: 4px;
        font-size: 16px;
    }

    .search-input:focus,
    .replace-input:focus {
        outline: none;
        border-color: #0078d7;
        box-shadow: 0 0 0 2px rgba(0, 120, 215, 0.2);
    }

    .search-btn-action,
    .replace-btn,
    .replace-all-btn {
        padding: 8px 16px;
        border: 1px solid #0078d7;
        background: #0078d7;
        color: white;
        border-radius: 4px;
        font-size: 14px;
        cursor: pointer;
        transition: background-color 0.2s;
        white-space: nowrap;
        flex-shrink: 0;
    }

    .search-btn-action:hover,
    .replace-btn:hover,
    .replace-all-btn:hover {
        background: #106ebe;
    }

    .replace-all-btn {
        background: #d83b01;
        border-color: #d83b01;
    }

    .replace-all-btn:hover {
        background: #c13a00;
    }

    .replace-status {
        margin: 4px 0 0;
        font-size: 13px;
        color: #6b7280;
    }

    .search-replaceable-hint {
        margin: 2px 0 0;
        font-size: 12px;
        color: #6b7280;
    }

    .result-readonly {
        margin-left: 6px;
        font-size: 11px;
        color: #92400e;
        background: #fef3c7;
        border-radius: 3px;
        padding: 0 4px;
    }

    .option-checkbox {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 14px;
        color: #555;
        cursor: pointer;
    }

    .option-checkbox input[type="checkbox"] {
        margin: 0;
    }

    :global(.search-highlight) {
        background-color: #fff3cd;
        padding: 0 2px;
        border-radius: 2px;
    }

    .search-results ul {
        list-style: none;
        padding: 0;
        margin-top: 10px;
        width: 100%;
    }

    .result-item {
        padding: 4px 0;
    }

    .result-item:hover {
        background: #f0f0f0;
    }

    .result-button {
        background: none;
        border: none;
        width: 100%;
        text-align: left;
        overflow-wrap: anywhere;
        padding: 4px 0;
        cursor: pointer;
    }

    .result-button:hover {
        background: #f0f0f0;
    }

    .result-page {
        font-weight: bold;
    }
</style>
