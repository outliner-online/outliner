<script lang="ts">
    import Loader from "../Loader.svelte";
    import { onMount, untrack } from "svelte";
    import { goto } from "$app/navigation";
    import { userManager } from "../../auth/UserManager";
    import AuthComponent from "../AuthComponent.svelte";
    import { getLogger } from "../../lib/logger";
    import { store } from "../../stores/store.svelte";
    import { projectStore } from "../../stores/projectStore.svelte";
    import { yjsStore } from "../../stores/yjsStore.svelte";
    import { resolve } from "$app/paths";
    import Breadcrumb from "../Breadcrumb.svelte";
    import CalendarPlacement from "../calendar/CalendarPlacement.svelte";
    import { listCalendars } from "../../services/calendar/calendarService";
    import { isPublicProject, projectRoute } from "../../lib/publicProject";
    import { projectCalendarsRoute, projectObjectsSelectedRoute } from "../../lib/managementPaths";
    import { DemoInitAborted } from "../../lib/demoInit";
    import { openRouteProject, openRouteProjectById, type RouteProjectHandle } from "../../lib/routeProject";
    import { Project } from "$shared/app-schema";
    import type { CalendarObservationContextV1 } from "$shared/notifications/calendarProjection";

    const logger = getLogger("CalendarStandalonePage");

    interface Props {
        projectName: string;
        calendarName: string;
        observationContext?: CalendarObservationContextV1;
    }

    let { projectName, calendarName, observationContext }: Props = $props();

    // Page state
    let error: string | undefined = $state(undefined);
    let isAuthenticated = $state(false);
    let notFound = $state(false);
    let isLoading = $state(true);
    let calendarId: string | undefined = $state(undefined);
    let calendarProject: Project | undefined = $state(undefined);
    let calendarProjectId: string | undefined = $state(undefined);
    let admission = $state<{ route: string; byId: boolean; projectId: string }>();
    // The route param doubles as a lookup key (name, or an id as a fallback —
    // see `loadCalendar`) and is not fit to display once it resolves through
    // that id fallback: an id-addressed link (e.g. right after duplicating a
    // Calendar) would otherwise show a raw UUID as the title/heading instead
    // of the Calendar's actual name. This holds the resolved display name,
    // reset on every load so a stale name never lingers across navigations.
    let calendarDisplayName: string | undefined = $state(undefined);
    let isDestroyed = false;
    let projectHandle: RouteProjectHandle | undefined = undefined;
    let loadGeneration = 0;

    // Public projects stay readable for anonymous visitors. Deriving the gate
    // instead of folding the demo case into `isAuthenticated` keeps the auth
    // callbacks below from clobbering it once Firebase resolves to no user.
    let isPublicDemo = $derived(isPublicProject(projectName));
    let directoryDenied = $derived(!isPublicDemo && projectStore.hasDirectorySnapshot && admission?.route === projectName
        && admission.byId === Boolean(observationContext)
        && !projectStore.projects.some(project => project.id === admission?.projectId));
    let canAccess = $derived(isPublicDemo || (isAuthenticated && !directoryDenied));
    // Demo projects stay writable for everyone (AGENTS.md §2/§6), mirroring
    // the write-access rule the Grid/Table/Object Manager pages already use.
    let hasWriteAccess = $derived(canAccess);
    let displayName = $derived(calendarDisplayName ?? calendarName ?? "Calendar");

    async function handleAuthSuccess() {
        isAuthenticated = true;
    }

    function handleAuthLogout() {
        isAuthenticated = false;
    }

    // Duplicate now opens Object Manager with this Calendar preselected
    // instead of the old per-object recursive dependency-scope chooser
    // (issue #5153 §10): the user can duplicate it alone from there, or
    // expand the set first via `Select related`.
    function openDuplicate() {
        if (!calendarId) return;
        goto(projectObjectsSelectedRoute(projectName, calendarId));
    }

    async function loadCalendar() {
        if (!projectName || !calendarName || !canAccess) return;

        const generation = ++loadGeneration;
        const requestedProjectName = projectName;
        const requestedCalendarName = calendarName;
        const requestedContext = observationContext;
        const isStale = () => isDestroyed || generation !== loadGeneration || !canAccess;

        logger.info(`Loading standalone calendar: project="${requestedProjectName}", calendar="${requestedCalendarName}"`);
        isLoading = true;
        error = undefined;
        notFound = false;
        calendarDisplayName = undefined;

        try {
            // Releases the previous reference before taking another, so a
            // parameter change cannot leak a demo client reference.
            projectHandle?.release();
            projectHandle = undefined;
            const openedHandle = requestedContext
                ? await openRouteProjectById(requestedProjectName, isStale)
                : await openRouteProject(requestedProjectName, isStale);
            if (isStale()) {
                openedHandle?.release();
                return;
            }
            projectHandle = openedHandle;
            if (!openedHandle) {
                notFound = true;
                return;
            }
            admission = { route: requestedProjectName, byId: Boolean(requestedContext), projectId: openedHandle.projectId };
            if (isStale()) return;

            if (!store.project?.ydoc) {
                error = "Failed to load project document.";
                return;
            }

            const project = Project.fromDoc(store.project.ydoc);
            // The route carries the display name; falling back to the id
            // keeps links written against the identifier working too.
            const entry = requestedContext
                ? listCalendars(project).find((e) => e.id === requestedCalendarName)
                : listCalendars(project).find((e) => e.settings.name === requestedCalendarName)
                    ?? listCalendars(project).find((e) => e.id === requestedCalendarName);
            if (!entry) {
                logger.warn(`Calendar "${requestedCalendarName}" not found in project "${requestedProjectName}"`);
                notFound = true;
                return;
            }

            calendarProject = project;
            calendarId = entry.id;
            calendarProjectId = yjsStore.currentProjectId ?? undefined;
            calendarDisplayName = entry.settings.name;
        } catch (err) {
            if (isStale()) return;
            if (err instanceof DemoInitAborted) return;
            logger.error({ error: err }, "Failed to load calendar page:");
            error = err instanceof Error ? err.message : "An error occurred while loading the calendar.";
        } finally {
            if (!isStale()) isLoading = false;
        }
    }

    $effect(() => {
        void observationContext;
        if (canAccess && projectName && calendarName) {
            // Acquire/release reads the reactive client registry. Those reads
            // must not subscribe this route to its own connection changes.
            untrack(() => loadCalendar());
        } else {
            untrack(() => {
                loadGeneration++;
                projectHandle?.release();
                projectHandle = undefined;
                calendarProject = undefined;
                calendarId = undefined;
                calendarDisplayName = undefined;
                error = undefined;
                notFound = false;
                isLoading = false;
            });
        }
    });

    onMount(() => {
        isAuthenticated = userManager.getCurrentUser() !== null;

        return () => {
            isDestroyed = true;
            loadGeneration++;
            projectHandle?.release();
            projectHandle = undefined;
        };
    });
</script>

<svelte:head>
    <title>{displayName} | Outliner</title>
</svelte:head>

<main class="w-full h-[calc(100vh-5rem)] max-w-7xl mx-auto px-4 py-8 md:px-8 flex flex-col">
    <div class="mb-4 flex-shrink-0">
        <Breadcrumb items={[
            { label: "Home", href: resolve("/") },
            { label: projectName || "Project", href: projectRoute(projectName) },
            { label: "Calendars", href: projectCalendarsRoute(projectName) },
            { label: displayName }
        ]} />
    </div>
    <div class="mb-4 flex items-center flex-shrink-0">
        <h1 class="text-2xl font-bold">
            {displayName}
        </h1>
        {#if hasWriteAccess && !isLoading && calendarId && calendarProject}
            <button
                class="ml-auto rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                onclick={openDuplicate}
                data-testid="calendar-duplicate-button"
            >Duplicate Calendar</button>
        {/if}
    </div>

    <!-- Authentication component -->
    <div class="auth-section mb-6 flex-shrink-0">
        {#if isPublicDemo}
            <div class="user-info bg-gray-50 p-3 rounded text-sm text-gray-700 border border-gray-200">
                Public demo / Guest access
            </div>
        {:else}
            <AuthComponent
                onAuthSuccess={handleAuthSuccess}
                onAuthLogout={handleAuthLogout}
            />
        {/if}
    </div>

    {#if isLoading}
        <div class="flex justify-center py-8">
            <div class="flex flex-col items-center justify-center space-y-4" aria-busy="true" aria-live="polite" role="status">
                <Loader />
                <div class="text-gray-600 text-sm font-medium">Loading...</div>
            </div>
        </div>
    {:else if error}
        <div class="rounded-md bg-red-50 p-4">
            <div class="flex">
                <div class="flex-shrink-0">
                    <span class="text-red-400">⚠️</span>
                </div>
                <div class="ml-3">
                    <h3 class="text-sm font-medium text-red-800">
                        An error occurred
                    </h3>
                    <div class="mt-2 text-sm text-red-700">
                        <p>{error}</p>
                    </div>
                </div>
            </div>
        </div>
    {:else if notFound}
        <div class="rounded-md bg-yellow-50 p-4">
            <div class="flex">
                <div class="flex-shrink-0">
                    <span class="text-yellow-400">⚠️</span>
                </div>
                <div class="ml-3">
                    <h3 class="text-sm font-medium text-yellow-800">
                        Calendar not found
                    </h3>
                    <div class="mt-2 text-sm text-yellow-700">
                        <p>
                            The specified calendar "{calendarName}" does not exist in project "{projectName}".
                        </p>
                    </div>
                </div>
            </div>
        </div>
    {:else if !canAccess}
        <div class="rounded-md bg-blue-50 p-4">
            <div class="flex">
                <div class="flex-shrink-0">
                    <span class="text-blue-400">ℹ️</span>
                </div>
                <div class="ml-3">
                    <h3 class="text-sm font-medium text-blue-800">
                        {directoryDenied ? "Project access unavailable" : "Login required"}
                    </h3>
                    <div class="mt-2 text-sm text-blue-700">
                        <p>
                            {directoryDenied ? "This project is no longer available to your account." : "Please log in to view this calendar."}
                        </p>
                    </div>
                </div>
            </div>
        </div>
    {:else if calendarId && calendarProject}
        <div class="flex-grow min-h-0 relative border border-gray-200 rounded-md overflow-hidden bg-white p-2">
            {#key JSON.stringify([calendarProject.ydoc.guid, calendarId])}
                <CalendarPlacement isReadOnly={!hasWriteAccess} project={calendarProject} projectId={calendarProjectId} {calendarId} {observationContext} />
            {/key}
        </div>
    {/if}
</main>
