<script lang="ts">
import { onMount, untrack } from "svelte";
import { userManager } from "../../auth/UserManager";
import AuthComponent from "../AuthComponent.svelte";
import Breadcrumb from "../Breadcrumb.svelte";
import Loader from "../Loader.svelte";
import KanbanBoard from "../kanban/KanbanBoard.svelte";
import { store } from "../../stores/store.svelte";
import { projectStore } from "../../stores/projectStore.svelte";
import { yjsStore } from "../../stores/yjsStore.svelte";
import { getKanban, getKanbanHandles, getKanbanRegistry, type KanbanHandles } from "../../services/yjstable/kanbanDocs";
import { isPublicProject, projectRoute } from "../../lib/publicProject";
import { projectKanbansRoute } from "../../lib/managementPaths";
import { resolve } from "$app/paths";
import { openRouteProject, openRouteProjectById, type RouteProjectHandle } from "../../lib/routeProject";
import type { KanbanObservationContextV1 } from "../../../../shared/src/notifications/kanbanProjection";
interface Props { projectName:string; kanbanId:string; observationContext?:KanbanObservationContextV1; contextError?:string; }
let { projectName, kanbanId, observationContext, contextError }: Props = $props();
let authenticated=$state(false), loading=$state(true), notFound=$state(false);
let error=$state<string|undefined>(), handles=$state<KanbanHandles|undefined>(), name=$state("Kanban");
let projectDoc=$state<NonNullable<typeof store.project>["ydoc"]|undefined>(), bindingRevision=$state(0);
let routeHandle:RouteProjectHandle|undefined, destroyed=false, loadGeneration=0;
let registry:ReturnType<typeof getKanbanRegistry>|undefined;
let admission = $state<{ route: string; byId: boolean; projectId: string }>();
let demo = $derived(isPublicProject(projectName));
let directoryDenied = $derived(!demo && projectStore.hasDirectorySnapshot && admission?.route === projectName
    && admission.byId === Boolean(observationContext)
    && !projectStore.projects.some(project => project.id === admission?.projectId));
let canAccess = $derived(demo || (authenticated && !directoryDenied));
function refresh(){ if(!projectDoc)return; const definition=getKanban(projectDoc,kanbanId); const nextHandles=getKanbanHandles(projectDoc,kanbanId); if(!definition||!nextHandles){notFound=true;handles=undefined;return;} const bindingChanged=handles!==undefined&&handles.entry!==nextHandles.entry;if(bindingChanged){handles=nextHandles;bindingRevision++;}else if(!handles)handles=nextHandles;name=definition.name; }
const observer=()=>refresh();
function unload(){loadGeneration++;registry?.unobserveDeep(observer);registry=undefined;routeHandle?.release();routeHandle=undefined;projectDoc=undefined;handles=undefined;notFound=false;error=undefined;name="Kanban";}
function handleLogout(){unload();authenticated=false;loading=false;}
async function load() {
    unload();
    const generation = loadGeneration;
    const route = projectName;
    const byId = Boolean(observationContext);
    const stale = () => destroyed || generation !== loadGeneration || !canAccess;
    loading = true;
    try {
        const nextHandle = await (byId ? openRouteProjectById : openRouteProject)(route, stale);
        if (stale()) {
            nextHandle?.release();
            return;
        }
        routeHandle = nextHandle;
        if (!routeHandle) {
            notFound = true;
            return;
        }
        admission = { route, byId, projectId: routeHandle.projectId };
        if (stale()) return;
        projectDoc = store.project?.ydoc;
        if (!projectDoc) throw new Error("Failed to load project document.");
        registry = getKanbanRegistry(projectDoc);
        registry.observeDeep(observer);
        refresh();
    } catch (e) {
        if (!stale()) error = e instanceof Error ? e.message : "Unable to load Kanban.";
    } finally {
        if (!stale()) loading = false;
    }
}
$effect(() => {
    void observationContext;
    if (projectName && kanbanId && canAccess) untrack(() => void load());
    else untrack(() => { unload(); loading = false; });
});
onMount(()=>{authenticated=userManager.getCurrentUser()!==null;return()=>{destroyed=true;unload();};});
</script>
<svelte:head><title>{name} | Outliner</title></svelte:head>
<main class="w-full max-w-7xl mx-auto px-4 py-8"><Breadcrumb items={[{label:"Home",href:resolve("/")},{label:projectName,href:projectRoute(projectName)},{label:"Kanbans",href:projectKanbansRoute(projectName)},{label:name}]} /><div class="heading"><h1>{name}</h1></div>
{#if demo}<p>Public demo / Guest access</p>{:else}<AuthComponent onAuthSuccess={()=>authenticated=true} onAuthLogout={handleLogout}/>{/if}
{#if contextError}<p role="alert" data-testid="kanban-context-error">{contextError}</p>{:else if directoryDenied}<p role="status">Project access unavailable.</p>{:else if loading}<Loader/>{:else if error}<p role="alert">{error}</p>{:else if notFound}<p data-testid="kanban-not-found">Kanban not found.</p>{:else if canAccess && handles && projectDoc && yjsStore.syncError !== "denied"}
    {#key `${handles.kanbanId}:${bindingRevision}:${yjsStore.currentProjectId}`}
        <KanbanBoard kanban={handles} {projectDoc} projectId={yjsStore.currentProjectId ?? undefined}
            isReadOnly={demo} context={observationContext} />
    {/key}
{/if}
</main>
<style>.heading{display:flex;gap:1rem;align-items:baseline;margin:1rem 0}.heading h1{font-size:1.5rem;font-weight:700}</style>
