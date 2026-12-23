<script lang="ts">
    import { projectStore } from "../stores/projectStore.svelte";
    import { store } from "../stores/store.svelte";
    import { resolve } from "$app/paths";
    import { allocatePageTitle } from "../utils/pageUtils";
    import { isArrayLikeItems } from "../utils/typeGuards";
    import { goto } from "$app/navigation";


    import { page as pageState } from "$app/state";
    import { getTableRegistry, listTables, type TableRegistryEntry } from "../services/yjstable/tableDocs";
    import { createScheduleRule } from "../services/schedule/scheduleRuleService";
import { onDestroy, onMount } from "svelte";
import { rrulestr } from "rrule";
import type * as Y from "yjs";
import ObjectDuplicationDialog from "./yjstable/ObjectDuplicationDialog.svelte";
import {
    isGridPlacementDrag,
    moveGridPlacement,
    readGridPlacementDrag,
    type GridPlacementDragData,
} from "../services/yjstable/gridPlacement";
import { onDragSessionClear } from "../services/dnd/dragSessionCleanup";
import {
    isObjectPlacementDrag,
    placeObjectOnPage,
    readObjectPlacementDrag,
    type ObjectPlacementDragData,
} from "../services/objectManager/objectPlacement";
import { isPublicProject } from "../lib/publicProject";
    import { authStore } from "../stores/authStore.svelte";
    import { userManager } from "../auth/UserManager";
    import { formatDate } from "../utils/dateUtils";
    import { projectPageRoute, projectRoute } from "../lib/publicProject";
    import { projectObjectsRoute, projectScheduleRoute, projectTableRoute } from "../lib/managementPaths";
    import { isOnPrem } from "../lib/deployment";


    import { MediaQuery } from "svelte/reactivity";
    import LoginStatusIndicator from "./LoginStatusIndicator.svelte";
    import { commandPaletteStore } from "../stores/CommandPaletteStore.svelte";
    const phone = new MediaQuery("(max-width: 768px)");
    let { isOpen = $bindable(true), onDatabases }: {
        isOpen?: boolean;
        onDatabases?: () => void;
    } = $props();

    // Determine if we should show dev tools
    const isDevEnv = import.meta.env.DEV ||
                     import.meta.env.MODE === "test" ||
                     (typeof window !== 'undefined' && window.localStorage?.getItem?.("VITE_IS_TEST") === "true");


        // Prefer the project name from the current route (the human-readable name the
    // user navigated with) over store.project.title, which may be stale or, for
    // projects whose legacy Yjs metadata never had a title set, corrupted with a raw
    // container UUID.
    // The demo routes name their project `demoProject`; every other project
    // route names it `project`. Reading the param rather than testing the
    // pathname is what keeps `/demo-ja` from being mistaken for `/demo` —
    // `"/demo-ja/…".startsWith("/demo")` is true.
    let currentProjectName = $derived(
        pageState.params.demoProject || pageState.params.project || "Untitled Project",
    );

    // Tables reactivity
    let isTablesCollapsed = $state(false);
    let registryVersion = $state(0);
    const registryObserver = () => {
        registryVersion++;
    };

    let observedDoc: Y.Doc | undefined;
    let draggedGrid = $state<GridPlacementDragData | undefined>(undefined);
    let draggedObject = $state<ObjectPlacementDragData | undefined>(undefined);
    let copyDestinationPageId = $state<string | undefined>(undefined);
    let dragTargetPageId = $state<string | undefined>(undefined);
    let copyMode = $state(false);

    function isCopyDrag(event: DragEvent): boolean {
        return navigator.platform.toLowerCase().includes("mac") ? event.altKey : event.ctrlKey;
    }

    function handlePageDragOver(event: DragEvent, pageId: string) {
        const objectPlacement = isObjectPlacementDrag(event);
        if (!objectPlacement && !isGridPlacementDrag(event)) return;
        if (objectPlacement && !(authStore.isAuthenticated || isPublicProject(currentProjectName))) return;
        event.preventDefault();
        if (objectPlacement) {
            const data = readObjectPlacementDrag(event);
            if (data) draggedObject = data;
            copyMode = true;
        } else {
            const data = readGridPlacementDrag(event);
            if (data) draggedGrid = data;
            draggedObject = undefined;
            copyMode = isCopyDrag(event) || data?.sourceWritable === false;
        }
        dragTargetPageId = pageId;
        if (event.dataTransfer) event.dataTransfer.dropEffect = copyMode ? "copy" : "move";
    }

    function handlePageDrop(event: DragEvent, pageId: string) {
        // Native DataTransfer data is only guaranteed during this synchronous event.
        const objectData = readObjectPlacementDrag(event);
        const gridData = objectData ? undefined : readGridPlacementDrag(event);
        event.preventDefault();
        dragTargetPageId = undefined;
        if (!store.project?.ydoc) return;
        if (objectData) {
            if (!(authStore.isAuthenticated || isPublicProject(currentProjectName))) return;
            placeObjectOnPage(
                store.project.ydoc,
                pageId,
                objectData.objectType,
                objectData.objectId,
                userManager.getCurrentUser()?.id ?? "anonymous",
                {
                    projectAccess: authStore.isAuthenticated || isPublicProject(currentProjectName),
                    surfaceWritable: authStore.isAuthenticated || isPublicProject(currentProjectName),
                },
            );
            draggedObject = undefined;
        } else if (gridData && (isCopyDrag(event) || !gridData.sourceWritable)) {
            draggedGrid = gridData;
            copyDestinationPageId = pageId;
        } else if (gridData) {
            draggedGrid = undefined;
            moveGridPlacement(store.project.ydoc, gridData.itemId, pageId);
        }
    }

    // Local `ondragleave`/`drop` handling above only fires when the browser can
    // still deliver the event to this page row's own DOM — a completed move can
    // reparent or remove that DOM first. The shared drag-session safety net (any
    // drop or dragend anywhere in the document) guarantees the page highlight is
    // cleared even then (#5123). `copyDestinationPageId`/`draggedGrid` are left
    // alone here: when a drop opens the copy-destination dialog they must persist
    // past the end of the drag gesture.
    onMount(() =>
        onDragSessionClear(() => {
            dragTargetPageId = undefined;
            draggedObject = undefined;
        })
    );

    function ensureObserver(doc: Y.Doc | undefined) {
        if (doc === observedDoc) return;
        if (observedDoc) {
            getTableRegistry(observedDoc).unobserveDeep(registryObserver);
            observedDoc.getMap("schedules").unobserveDeep(registryObserver);
        }
        observedDoc = doc;
        if (doc) {
            getTableRegistry(doc).observeDeep(registryObserver);
            doc.getMap("schedules").observeDeep(registryObserver);
        }
    }

    onMount(() => {
        ensureObserver(store.project?.ydoc);
    });

    onDestroy(() => {
        ensureObserver(undefined);
    });

    function closeSidebarIfMobile() {
        if (window.innerWidth < 768) {
            isOpen = false;
        }
    }

    const tables: TableRegistryEntry[] = $derived.by(() => {
        void registryVersion;
        void isOpen;
        void store.projectVersion; // Reactivity dependency
        const doc = store.project?.ydoc;
        ensureObserver(doc);
        return doc ? listTables(doc) : [];
    });

    // Scheduled SQL reactivity
    let isSchedulesCollapsed = $state(false);

    interface ScheduleEntry {
        id: string;
        name?: string;
        targetTableId: string;
        rrule: string;
        enabled: boolean;
    }

    const schedules: ScheduleEntry[] = $derived.by(() => {
        void registryVersion;
        void isOpen;
        void store.projectVersion; // Reactivity dependency
        const project = store.project;
        if (!project?.ydoc) return [];
        ensureObserver(project.ydoc);
        const result: ScheduleEntry[] = [];
        project.schedules.forEach((ruleMap, ruleId) => {
            result.push({
                id: ruleId,
                name: ruleMap.get("name") as string | undefined,
                targetTableId: (ruleMap.get("targetTableId") as string) ?? "",
                rrule: (ruleMap.get("rrule") as string) ?? "",
                enabled: ruleMap.get("enabled") !== false,
            });
        });
        return result;
    });

    function scheduleLabel(entry: ScheduleEntry): string {
        if (entry.name) {
            return entry.name;
        }

        const table = tables.find((t) => t.tableId === entry.targetTableId);
        const tableName = table?.name || "Scheduled SQL";

        if (!entry.rrule) {
            return tableName;
        }

        try {
            let cadence = rrulestr(entry.rrule).toText();
            // Simplify common phrasing
            if (cadence === "every day") cadence = "daily";
            else if (cadence.startsWith("every week")) cadence = "weekly";
            else if (cadence.startsWith("every month")) cadence = "monthly";

            return `${tableName} · ${cadence}`;
        } catch (_e) {
            // Ignore parse errors, return just table name
            return tableName;
        }
    }

    function addSchedule(e: MouseEvent) {
        e.stopPropagation();
        const project = store.project;
        if (!project?.ydoc) return;
        const projectTables = listTables(project.ydoc);
        const target = projectTables[0];
        const targetTableId = target?.tableId ?? "";
        // The statement must name the relation the schema declares, not the
        // table id: the id is not a SQL identifier.
        const defaultSql = target?.sqlName
            ? `INSERT INTO "${target.sqlName}" (id, occurrence_time) VALUES (gen_random_uuid(), current_setting('job.occurrence')::timestamptz) RETURNING *;`
            : "";
        const ruleId = createScheduleRule(project, {
            targetTableId,
            sql: defaultSql,
            rrule: "FREQ=DAILY;INTERVAL=1",
        });
        goto(projectScheduleRoute(currentProjectName, ruleId));
    }

    // Collapsible state for Projects section
    let isProjectsCollapsed = $state(false);
    // Collapsible state for Pages section
    let isPagesCollapsed = $state(false);
    // Use $derived.by to track explicit version signal from store
    // Also triggers when pagesVersion changes OR when pages.current changes directly
    let pages = $derived.by(() => {
        // Subscribe to pagesVersion signal
        void store.pagesVersion;
        // Direct access to pages.current as fallback for when pagesVersion=0
        const current = store.pages?.current;
        // Convert Items to array if it has length property (Y.Array like)
        if (!current) return [];
        if (Array.isArray(current)) return current;
        // For Y.Array/Items, iterate and collect
        const result: import("../schema/app-schema").Item[] = [];
        if (isArrayLikeItems(current)) {
            const len = current.length ?? 0;
            for (let i = 0; i < len; i++) {
                const item = current.at(i);
                if (item) result.push(item);
            }
        }
        return result;
    });

</script>

<aside class="sidebar" class:open={isOpen} aria-label="Main Sidebar" inert={!isOpen} aria-hidden={!isOpen ? "true" : "false"}>
    <div class="sidebar-content">
        {#if phone.current}
            <div class="phone-navigation">
                <LoginStatusIndicator />
                <button type="button" onclick={onDatabases}>Databases</button>
                <button type="button" disabled={!store.currentPage} onclick={() => {
                    isOpen = false;
                    commandPaletteStore.insert("yjstable");
                }}>Add Database</button>
            </div>
        {/if}
        <h2 class="sidebar-title">Sidebar</h2>


        <!-- Projects section -->
        <div class="sidebar-section">
            <button type="button"
                class="section-header"
                onclick={() => (isProjectsCollapsed = !isProjectsCollapsed)}
                aria-expanded={!isProjectsCollapsed ? "true" : "false"}
                aria-controls="sidebar-projects-list"
                aria-label="Toggle projects section"
            >
                <h3 class="sidebar-section-title">Projects</h3>
                <svg
                    class="chevron-icon"
                    class:rotated={isProjectsCollapsed}
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                >
                    <path
                        d="M4 6L8 10L12 6"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </button>

            {#if !isProjectsCollapsed}
                <ul id="sidebar-projects-list" class="project-list">
                    {#if !authStore.isAuthenticated}
                        <li class="sidebar-placeholder">Sign in to see your projects</li>
                    {:else if projectStore.projects.length === 0}
                        <li class="sidebar-placeholder">No projects available</li>
                    {:else}
                        {#each projectStore.projects as project (project.id)}
                            <li>
                                <a
                                    href={projectRoute(project.name)}
                                    class="project-item"
                                    aria-current={pageState.url.pathname === projectRoute(project.name) ? "page" : undefined}
                                    class:active={pageState.url.pathname === projectRoute(project.name)}
                                >
                                    <span class="item-content-wrapper">
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="item-icon">
                                            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>
                                        </svg>
                                        <span class="project-name">{project.name}</span>
                                    </span>
                                    {#if project.isDefault}
                                        <span class="default-badge">Default</span>
                                    {/if}
                                </a>
                            </li>
                        {/each}
                    {/if}
                </ul>
            {/if}
        </div>

        <!-- Pages section -->
        <div class="sidebar-section">
            <div class="section-header">
                <div class="section-header-content">
                    <button type="button"
                        class="pages-toggle-btn"
                        onclick={() => (isPagesCollapsed = !isPagesCollapsed)}
                        aria-expanded={!isPagesCollapsed ? "true" : "false"}
                        aria-controls="sidebar-pages-list"
                        aria-label="Toggle pages section"
                    >
                        <h3 class="sidebar-section-title">Pages</h3>
                    </button>
                    <button type="button"
                        class="add-page-btn"
                        onclick={(e) => {
                            e.stopPropagation();
                            if (store.project) {
                                const title = allocatePageTitle(store.project.items, "");
                                const authorId = userManager.getCurrentUser()?.id ?? "anonymous";
                                const newPage = store.project.addPage(title, authorId);
                                const pageHref = projectPageRoute(currentProjectName, newPage.text.trimEnd());
                                goto(pageHref);
                            }
                        }}
                        title="Add new page"
                        aria-label="Add new page"
                    >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19"></line>
                            <line x1="5" y1="12" x2="19" y2="12"></line>
                        </svg>
                    </button>
                </div>
                <svg
                    class="chevron-icon"
                    class:rotated={isPagesCollapsed}
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                >
                    <path
                        d="M4 6L8 10L12 6"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </div>

            {#if !isPagesCollapsed}
                <ul id="sidebar-pages-list" class="page-list">
                    {#if !pages || pages.length === 0}
                        <li class="sidebar-placeholder">No pages available</li>
                    {:else}
                        {#each pages as page (page.id)}
                            {@const pageName = page.text.trimEnd()}
                            {#if pageName}
                                {@const pageHref = projectPageRoute(currentProjectName, pageName)}
                                <li>
                                <a
                                    class="page-item"
                                    href={pageHref}
                                    aria-current={pageState.url.pathname === pageHref ? "page" : undefined}
                                    class:active={pageState.url.pathname === pageHref}
                                    class:grid-drop-target={dragTargetPageId === page.id}
                                    class:object-drop-target={dragTargetPageId === page.id && !!draggedObject}
                                    ondragover={(event) => handlePageDragOver(event, page.id)}
                                    ondrop={(event) => handlePageDrop(event, page.id)}
                                    ondragleave={() => { if (dragTargetPageId === page.id) dragTargetPageId = undefined; }}
                                    data-page-id={page.id}
                                >
                                    <span class="item-content-wrapper">
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="item-icon">
                                            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/>
                                            <polyline points="14 2 14 8 20 8"/>
                                            <line x1="16" y1="13" x2="8" y2="13"/>
                                            <line x1="16" y1="17" x2="8" y2="17"/>
                                            <line x1="10" y1="9" x2="8" y2="9"/>
                                        </svg>
                                        <span class="page-title"
                                            >{page.text || "Untitled page"}</span
                                        >
                                    </span>
                                    <span class="page-date"
                                        >{formatDate(page.lastChanged)}</span
                                    >
                                    {#if dragTargetPageId === page.id && (draggedGrid || draggedObject)}
                                        <span class="grid-drop-feedback" role="status">
                                            {draggedObject ? "+ Place" : copyMode ? "+ Copy" : "Move"} on “{page.text || "Untitled page"}”
                                        </span>
                                    {/if}
                                </a>
                                </li>
                            {/if}
                        {/each}
                    {/if}
                </ul>
            {/if}
        </div>

        <!-- Tables section -->
        <div class="sidebar-section">
            <button type="button"
                class="section-header"
                onclick={() => (isTablesCollapsed = !isTablesCollapsed)}
                aria-expanded={!isTablesCollapsed ? "true" : "false"}
                aria-controls="sidebar-tables-list"
                aria-label="Toggle tables section"
            >
                <h3 class="sidebar-section-title">Tables</h3>
                <svg
                    class="chevron-icon"
                    class:rotated={isTablesCollapsed}
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                >
                    <path
                        d="M4 6L8 10L12 6"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </button>

            {#if !isTablesCollapsed}
                <ul id="sidebar-tables-list" class="table-list">
                    {#if tables.length === 0}
                        <li class="sidebar-placeholder">No tables available</li>
                    {:else}
                        {#each tables as table (table.tableId)}
                            <li>
                                <a
                                    href={projectTableRoute(currentProjectName, table.tableId)}
                                    class="page-item table-link"
                                    class:active={pageState.url.pathname === projectTableRoute(currentProjectName, table.tableId)}
                                    aria-current={pageState.url.pathname === projectTableRoute(currentProjectName, table.tableId) ? 'page' : undefined}
                                    data-table-id={table.tableId}
                                    onclick={closeSidebarIfMobile}
                                >
                                    <span class="item-content-wrapper">
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="item-icon">
                                            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                                            <line x1="3" y1="9" x2="21" y2="9"/>
                                            <line x1="3" y1="15" x2="21" y2="15"/>
                                            <line x1="9" y1="9" x2="9" y2="21"/>
                                            <line x1="15" y1="9" x2="15" y2="21"/>
                                        </svg>
                                        <span class="page-title">{table.name || "Untitled table"}</span>
                                    </span>
                                </a>
                            </li>
                        {/each}
                    {/if}
                </ul>
            {/if}
        </div>

        <!-- Object manager section -->
        <div class="sidebar-section">
            <a class="section-header" href={projectObjectsRoute(currentProjectName)} style="text-decoration: none;">
                <div class="section-header-content">
                    <h3 class="sidebar-section-title" style="margin-bottom: 0;">Object Manager</h3>
                </div>
            </a>
            <ul class="object-list sidebar-placeholder" style="margin-top: 0.5rem; list-style: none; padding: 0; margin-bottom: 0;">
                <li>Manage Grids, Tables, Schedules</li>
            </ul>
        </div>

        {#if !isOnPrem}
        <div class="sidebar-section">
            <div class="section-header">
                <div class="section-header-content">
                    <button type="button"
                        class="pages-toggle-btn"
                        onclick={() => (isSchedulesCollapsed = !isSchedulesCollapsed)}
                        aria-expanded={!isSchedulesCollapsed ? "true" : "false"}
                        aria-controls="sidebar-schedules-list"
                        aria-label="Toggle scheduled SQL section"
                    >
                        <h3 class="sidebar-section-title">Scheduled SQL</h3>
                    </button>
                    <button type="button"
                        class="add-page-btn"
                        onclick={addSchedule}
                        title="Add new scheduled SQL"
                        aria-label="Add new scheduled SQL"
                    >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19"></line>
                            <line x1="5" y1="12" x2="19" y2="12"></line>
                        </svg>
                    </button>
                </div>
                <svg
                    class="chevron-icon"
                    class:rotated={isSchedulesCollapsed}
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                >
                    <path
                        d="M4 6L8 10L12 6"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </div>

            {#if !isSchedulesCollapsed}
                <ul id="sidebar-schedules-list" class="schedule-list">
                    {#if schedules.length === 0}
                        <li class="sidebar-placeholder">No scheduled SQL</li>
                    {:else}
                        {#each schedules as schedule (schedule.id)}
                            {@const scheduleHref = projectScheduleRoute(currentProjectName, schedule.id)}
                            <li>
                                <a
                                    class="page-item schedule-link"
                                    href={scheduleHref}
                                    data-schedule-id={schedule.id}
                                    aria-current={pageState.url.pathname === scheduleHref ? "page" : undefined}
                                    class:active={pageState.url.pathname === scheduleHref}
                                    onclick={closeSidebarIfMobile}
                                >
                                    <span class="item-content-wrapper">
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="item-icon">
                                            <circle cx="12" cy="12" r="10"/>
                                            <polyline points="12 6 12 12 16 14"/>
                                        </svg>
                                        <span class="page-title">{scheduleLabel(schedule)}</span>
                                    </span>
                                    {#if !schedule.enabled}
                                        <span class="page-date">Off</span>
                                    {/if}
                                </a>
                            </li>
                        {/each}
                    {/if}
                </ul>
            {/if}
        </div>
        {/if}

        <div class="sidebar-section">
            <h3 class="sidebar-section-title">Settings</h3>
            <a
                class="settings-link"
                href={resolve("/settings")}
                aria-current={pageState.url.pathname === resolve("/settings") ? "page" : undefined}
                class:active={pageState.url.pathname === resolve("/settings")}
            >
                <span class="item-content-wrapper">
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="item-icon">
                        <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.72l-.15.1a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.72l.15-.1a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
                        <circle cx="12" cy="12" r="3"/>
                    </svg>
                    <span class="settings-text">Settings</span>
                </span>
            </a>
            <a
                class="settings-link"
                href="https://kitamura-tetsuo.github.io/outliner/"
                target="_blank"
                rel="noopener noreferrer"
            >
                <span class="item-content-wrapper">
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        class="item-icon"
                    >
                        <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
                        <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
                    </svg>
                    <span class="settings-text">Docs</span>
                </span>
            </a>
            <a
                class="settings-link"
                href="https://github.com/kitamura-tetsuo/outliner"
                target="_blank"
                rel="noopener noreferrer"
            >
                <span class="item-content-wrapper">
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                        class="item-icon"
                    >
                        <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
                    </svg>
                    <span class="settings-text">GitHub</span>
                </span>
            </a>
            {#if isDevEnv}
            <a
                class="settings-link"
                href="https://jules.google.com/repo/github/kitamura-tetsuo/outliner/overview"
                target="_blank"
                rel="noopener noreferrer"
            >
                <span class="item-content-wrapper">
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        class="item-icon"
                    >
                        <rect width="18" height="10" x="3" y="11" rx="2" />
                        <circle cx="12" cy="5" r="2" />
                        <path d="M12 7v4" />
                        <line x1="8" x2="8" y1="16" y2="16" />
                        <line x1="16" x2="16" y1="16" y2="16" />
                    </svg>
                    <span class="settings-text">Jules</span>
                </span>
            </a>
            {/if}
        </div>
    </div>
</aside>

{#if copyDestinationPageId && draggedGrid && store.project?.ydoc}
    <ObjectDuplicationDialog
        sourceDoc={store.project.ydoc}
        sourceProject={currentProjectName}
        object={{ type: "grid", id: draggedGrid.gridId }}
        destinationPageId={copyDestinationPageId}
        onclose={() => { copyDestinationPageId = undefined; draggedGrid = undefined; }}
    />
{/if}

<style>
    .sidebar {
        width: 250px;
        max-width: 250px;
        height: calc(100vh - 5rem);
        position: fixed;
        left: 0;
        top: 5rem; /* Below the toolbar */
        background-color: white;
        border-right: 1px solid #e5e7eb;
        transition: transform 0.3s ease, visibility 0s linear 0.3s;
        overflow: hidden;
        z-index: 10;
        transform: translateX(-100%);
        visibility: hidden;
    }

    .sidebar.open {
        transform: translateX(0);
        visibility: visible;
        transition: transform 0.3s ease, visibility 0s linear 0s;
    }

    .sidebar-content {
        padding: 1rem;
        height: 100%;
        width: 100%;
        overflow-y: auto;
        box-sizing: border-box;
    }

    .sidebar-title {
        font-size: 1.5rem;
        font-weight: bold;
        margin-bottom: 1rem;
        color: #1f2937;
    }

    .sidebar-section {
        margin-bottom: 2rem;
    }

    .sidebar-section-title {
        font-size: 1rem;
        font-weight: 600;
        margin-bottom: 0.5rem;
        color: #374151;
    }

    .sidebar-placeholder {
        color: #6b7280;
        font-size: 0.875rem;
        font-style: italic;
        list-style: none; /* Ensure no bullet for placeholder li */
    }

    .section-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        cursor: pointer;
        user-select: none;
        padding: 0.25rem 0;
        background: none;
        border: none;
        text-align: left;
        color: inherit;
        font: inherit;
    }

    .section-header:hover .sidebar-section-title {
        color: #2563eb;
    }

    .section-header:hover .chevron-icon {
        color: #374151;
    }

    :global(html.dark) .section-header:hover .sidebar-section-title {
        color: #60a5fa;
    }

    :global(html.dark) .section-header:hover .chevron-icon {
        color: #e5e7eb;
    }

    .chevron-icon {
        transition: transform 0.2s ease;
    }

    .chevron-icon.rotated {
        transform: rotate(-90deg);
    }

    .project-list {
        margin-top: 0.5rem;
        list-style: none; /* Remove bullets */
        padding: 0;
        margin: 0.5rem 0 0 0;
    }

    .project-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0.5rem;
        border-radius: 4px;
        background-color: rgba(0, 0, 0, 0.02);
        margin-bottom: 0.25rem;
        text-decoration: none;
        color: inherit;
        cursor: pointer;
        transition: background-color 0.2s ease;
    }

    .project-item:hover {
        background-color: rgba(0, 0, 0, 0.05);
    }

    .project-item.active {
        background-color: rgba(37, 99, 235, 0.1);
        color: #2563eb;
        font-weight: 500;
    }

    .project-list li:last-child .project-item {
        margin-bottom: 0;
    }

    .project-name {
        font-size: 0.875rem;
        color: #374151;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .page-list,
    .schedule-list {
        margin-top: 0.5rem;
        list-style: none; /* Remove bullets */
        padding: 0;
        margin: 0.5rem 0 0 0;
    }

    .page-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0.5rem;
        border-radius: 4px;
        background-color: rgba(0, 0, 0, 0.02);
        margin-bottom: 0.25rem;
        cursor: pointer;
        transition: background-color 0.2s ease;
        text-decoration: none; /* Added */
        color: inherit; /* Added */
    }

    .page-item:hover {
        background-color: rgba(0, 0, 0, 0.05);
    }

    .page-item.active {
        background-color: rgba(37, 99, 235, 0.1);
        color: #2563eb;
        font-weight: 500;
    }

    .page-list li:last-child .page-item,
    .schedule-list li:last-child .page-item {
        margin-bottom: 0;
    }

    .page-title {
        font-size: 0.875rem;
        color: #374151;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        margin-right: 0.5rem;
    }

    .page-date {
        font-size: 0.75rem;
        color: #6b7280;
        flex-shrink: 0;
    }

    .default-badge {
        font-size: 0.75rem;
        padding: 0.125rem 0.375rem;
        background-color: #10b981;
        color: white;
        border-radius: 3px;
        font-weight: 500;
        margin-left: 0.5rem;
        flex-shrink: 0;
    }

    .settings-link {
        display: flex;
        align-items: center;
        padding: 0.5rem;
        border-radius: 4px;
        background-color: rgba(0, 0, 0, 0.02);
        margin-top: 0.5rem;
        cursor: pointer;
        transition: background-color 0.2s ease;
        text-decoration: none; /* Added */
        color: inherit; /* Added */
    }

    .settings-link:hover {
        background-color: rgba(0, 0, 0, 0.05);
    }

    .settings-link.active {
        background-color: rgba(37, 99, 235, 0.1);
        color: #2563eb;
        font-weight: 500;
    }

    .settings-text {
        font-size: 0.875rem;
        color: #374151;
    }

    .item-content-wrapper {
        display: flex;
        align-items: center;
        min-width: 0;
        flex: 1;
        overflow: hidden;
    }

    .item-icon {
        flex-shrink: 0;
        margin-right: 0.5rem;
        color: #6b7280;
    }

    /* Hover effect for icon */
    .project-item:hover .item-icon,
    .page-item:hover .item-icon,
    .settings-link:hover .item-icon {
        color: #374151;
    }

    :global(html.dark) .project-item {
        background-color: rgba(255, 255, 255, 0.05);
    }

    :global(html.dark) .project-item.active {
        background-color: rgba(96, 165, 250, 0.2);
        color: #60a5fa;
    }

    :global(html.dark) .project-name {
        color: #e5e7eb;
    }

    :global(html.dark) .page-item {
        background-color: rgba(255, 255, 255, 0.05);
    }

    :global(html.dark) .page-item:hover {
        background-color: rgba(255, 255, 255, 0.1);
    }

    :global(html.dark) .page-item.active {
        background-color: rgba(96, 165, 250, 0.2);
        color: #60a5fa;
    }

    :global(html.dark) .page-title {
        color: #e5e7eb;
    }

    :global(html.dark) .page-date {
        color: #6b7280;
    }

    :global(html.dark) .section-header:hover .sidebar-section-title {
        color: #60a5fa;
    }

    /* Dark mode styles */
    :global(html.dark) .sidebar {
        background-color: #111827;
        border-right-color: #374151;
    }

    :global(html.dark) .sidebar-title {
        color: #f9fafb;
    }

    :global(html.dark) .sidebar-section-title {
        color: #e5e7eb;
    }

    :global(html.dark) .sidebar-placeholder {
        color: #6b7280;
    }

    :global(html.dark) .settings-link {
        background-color: rgba(255, 255, 255, 0.05);
    }

    :global(html.dark) .settings-link:hover {
        background-color: rgba(255, 255, 255, 0.1);
    }

    :global(html.dark) .settings-link.active {
        background-color: rgba(96, 165, 250, 0.2);
        color: #60a5fa;
    }

    :global(html.dark) .settings-text {
        color: #e5e7eb;
    }

    :global(html.dark) .item-icon {
        color: #6b7280;
    }

    :global(html.dark) .project-item:hover .item-icon,
    :global(html.dark) .page-item:hover .item-icon,
    :global(html.dark) .settings-link:hover .item-icon {
        color: #e5e7eb;
    }

    .section-header-content {
        display: flex;
        align-items: center;
        flex: 1;
        justify-content: space-between;
    }

    .add-page-btn {
        background: none;
        border: none;
        padding: 4px;
        cursor: pointer;
        color: #6b7280;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 4px;
        transition: all 0.2s;
        margin-right: 8px; /* Give some space before chevron */
    }

    .add-page-btn:hover {
        background-color: rgba(0, 0, 0, 0.05);
        color: #2563eb;
    }

    :global(html.dark) .add-page-btn {
        color: #6b7280;
    }

    :global(html.dark) .add-page-btn:hover {
        background-color: rgba(255, 255, 255, 0.1);
        color: #60a5fa;
    }

    .pages-toggle-btn {
        background: none;
        border: none;
        padding: 0;
        margin: 0;
        display: flex;
        align-items: center;
        flex: 1;
        cursor: pointer;
        text-align: left;
        color: inherit;
    }

    .page-item.grid-drop-target {
        position: relative;
        outline: 2px solid #2563eb;
        outline-offset: 1px;
        background: #eff6ff;
    }

    .grid-drop-feedback {
        position: absolute;
        right: 0.5rem;
        z-index: 2;
        border-radius: 0.25rem;
        background: #1d4ed8;
        padding: 0.2rem 0.4rem;
        color: white;
        font-size: 0.7rem;
        font-weight: 600;
        white-space: nowrap;
    }
    .phone-navigation { display: grid; gap: 4px; margin-bottom: 12px; }
    .phone-navigation :global(.login-status-indicator) { min-height: 44px; }
    .phone-navigation button { min-height: 44px; text-align: left; }
    @media (max-width: 768px) {
        .sidebar.open { transform: none; }
        .sidebar { top: var(--toolbar-height); height: calc(100dvh - var(--toolbar-height)); z-index: 9999; }
    }
</style>
