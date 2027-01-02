import type { SelectProvenanceEvidence } from "../../../../shared/src/services/viewSourceEvidence";
// Primary-independent SELECT lifecycle for Project views.
//
// Unlike TableQueryRunnerBase this session has no distinguished Table: it
// resolves only relations named by the SELECT and holds those providers for
// its lifetime.  Results carry the evidence needed by later view layers to
// decide provenance; that evidence deliberately carries no mutation handle.

import type * as Y from "yjs";
import { getLogger } from "../../lib/logger";
import { type CatalogRuntimeState } from "./catalogRuntime";
import { TableSqlError, toTableSqlError } from "./pgliteService";
import type { RelationEvidence, RelationProvider } from "./relationProvider";
import { projectSchemaName } from "./sqlNames";
import { getTableRegistry } from "./tableDocs";
import {
    createTableEngineSession,
    type RelationRegistryPort,
    type TableDocConnector,
    type TableEngineSession,
} from "./tableEngine";
import { rewriteTableQuerySql } from "./tableSqlRewrite";
import { executeGridQuery, REQUERY_DEBOUNCE_MS } from "./tableSyncAdapter";

const logger = getLogger("projectSelectSession");

export interface ProjectSelectColumn {
    name: string;
    /** PostgreSQL type OID. */
    typeId?: number;
}

export interface ProjectSelectEvidence extends SelectProvenanceEvidence {
    queryId: string;
    queryRevision: number;
    query: string;
    executionGeneration: number;
    catalogGeneration: number;
    catalogRevision?: string;
    sources: RelationEvidence[];
    columns: ProjectSelectColumn[];
    rows: Record<string, unknown>[];
    /** Immutable row-address values captured from the completed execution. */
    rowIdentities: readonly ProjectSelectRowIdentity[];
}

export interface ProjectSelectRowIdentity {
    id?: unknown;
    sourceKind?: unknown;
    sourceId?: unknown;
}

export type ProjectSelectState =
    | { status: "loading"; previous?: ProjectSelectEvidence; }
    | { status: "incomplete"; reason: "empty-query"; previous?: ProjectSelectEvidence; }
    | { status: "success"; evidence: ProjectSelectEvidence; }
    | {
        status: "error";
        kind: "sql" | "schema" | "catalog";
        message: string;
        previous?: ProjectSelectEvidence;
    }
    | { status: "unavailable"; relation: string; message: string; previous?: ProjectSelectEvidence; }
    | { status: "disposed"; };

export interface ProjectSelectSession {
    readonly state: ProjectSelectState;
    /** True only for the Project identity whose SQL environment this session owns. */
    isProjectContext(projectDoc: Y.Doc, projectId?: string): boolean;
    /** True only while this exact completed execution remains the live query/catalog authority. */
    isEvidenceCurrent(evidence: ProjectSelectEvidence): boolean;
    subscribe(listener: (state: ProjectSelectState) => void): () => void;
    setQuery(query: string): void;
    runNow(): Promise<ProjectSelectEvidence | undefined>;
    resolveRelation(sqlName: string): Promise<RelationProvider | undefined>;
    /** Resolve metadata for a SELECT supplier without acquiring an additional engine hold. */
    resolveProjectionRelation(sqlName: string): Promise<RelationProvider | undefined>;
    dispose(): Promise<void>;
}

export function createProjectSelectSession(options: {
    projectDoc: Y.Doc;
    projectId?: string;
    query: string;
    requireExplicitAliases?: boolean;
    connect?: TableDocConnector;
    registry?: RelationRegistryPort;
}): ProjectSelectSession {
    const engine = createTableEngineSession(options);
    return new ProjectSelectSessionImpl(
        options.projectDoc,
        projectSchemaName(options.projectId),
        engine,
        options.registry,
        options.query,
        options.requireExplicitAliases ?? true,
    );
}

class ProjectSelectSessionImpl implements ProjectSelectSession {
    private listeners = new Set<(state: ProjectSelectState) => void>();
    private queryRevision = 1;
    private generation = 0;
    private query: string;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;
    private runs = new Set<Promise<ProjectSelectEvidence | undefined>>();
    private disposal?: Promise<void>;
    private currentEvidence: ProjectSelectEvidence | undefined;
    private catalog: CatalogRuntimeState = { status: "building" };
    private dependencyProviders = new Map<string, RelationProvider>();
    private dependencyUnsubscribes = new Map<string, () => void>();
    private unsubscribeCatalog: () => void;
    private readonly registryObserver: () => void;
    private _state: ProjectSelectState = { status: "loading" };

    constructor(
        private readonly projectDoc: Y.Doc,
        private readonly pgSchema: string,
        private readonly engine: TableEngineSession,
        private readonly registry: RelationRegistryPort | undefined,
        query: string,
        private readonly requireExplicitAliases: boolean,
    ) {
        this.query = query;
        let initialCatalog = true;
        this.unsubscribeCatalog = engine.subscribeCatalog(state => {
            this.catalog = state;
            if (initialCatalog) {
                initialCatalog = false;
                return;
            }
            this.invalidate();
        });
        this.registryObserver = () => {
            this.releaseDependencies();
            this.invalidate();
        };
        getTableRegistry(projectDoc).observeDeep(this.registryObserver);
        this.schedule();
    }

    get state(): ProjectSelectState {
        return this._state;
    }

    isProjectContext(projectDoc: Y.Doc, projectId?: string): boolean {
        return this.projectDoc === projectDoc && this.pgSchema === projectSchemaName(projectId);
    }

    isEvidenceCurrent(evidence: ProjectSelectEvidence): boolean {
        return this._state.status === "success"
            && this._state.evidence === evidence
            && this.catalog.status === "ready"
            && this.catalog.generation === evidence.catalogGeneration
            && this.catalog.snapshot.revision === evidence.catalogRevision;
    }

    subscribe(listener: (state: ProjectSelectState) => void): () => void {
        this.listeners.add(listener);
        listener(this._state);
        return () => this.listeners.delete(listener);
    }

    setQuery(query: string): void {
        if (this.disposed || query === this.query) return;
        this.query = query;
        this.queryRevision++;
        this.invalidate();
    }

    private invalidate(): void {
        if (this.disposed) return;
        this.generation++;
        this.publish({ status: "loading", previous: this.currentEvidence });
        this.schedule();
    }

    private schedule(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.runNow();
        }, REQUERY_DEBOUNCE_MS);
    }

    resolveRelation(sqlName: string): Promise<RelationProvider | undefined> {
        return this.registry?.resolveRelation?.(sqlName) ?? this.engine.resolveRelation(sqlName);
    }

    async resolveProjectionRelation(sqlName: string): Promise<RelationProvider | undefined> {
        return this.registry?.resolveRelation?.(sqlName) ?? this.dependencyProviders.get(sqlName);
    }

    runNow(): Promise<ProjectSelectEvidence | undefined> {
        const run = this.execute();
        this.runs.add(run);
        void run.then(() => this.runs.delete(run), () => this.runs.delete(run));
        return run;
    }

    private async execute(): Promise<ProjectSelectEvidence | undefined> {
        if (this.disposed) return undefined;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        const generation = ++this.generation;
        const revision = this.queryRevision;
        const query = this.query.trim();
        const previous = this.currentEvidence;
        const stale = () => this.disposed || generation !== this.generation || revision !== this.queryRevision;
        if (!query) {
            if (!stale()) this.publish({ status: "incomplete", reason: "empty-query", previous });
            return undefined;
        }
        this.publish({ status: "loading", previous });
        try {
            await this.engine.catalogReady();
            if (stale()) return undefined;

            const names = referencedRelations(query);
            const usedNames = new Set(names);
            const capturedSources = new Map<string, RelationEvidence>();
            for (const name of names) {
                const provider = await this.resolveDependency(name);
                if (stale()) return undefined;
                // A FROM name can be a CTE rather than a Project relation.
                // Let PostgreSQL resolve it; an actually missing source is
                // classified from the authoritative execution error below.
                if (!provider) continue;
                if (provider.evidence) capturedSources.set(name, provider.evidence);
            }

            const result = await executeGridQuery(query, {
                pgSchema: this.pgSchema,
                registry: {
                    resolveRelation: name => {
                        usedNames.add(name);
                        return this.resolveDependency(name).then(provider => {
                            if (provider?.evidence && !capturedSources.has(name)) {
                                capturedSources.set(name, provider.evidence);
                            }
                            return provider;
                        });
                    },
                },
                isStale: stale,
                requireExplicitAliases: this.requireExplicitAliases,
                includeColumnTypes: true,
                relationNames: names,
            });
            if (stale()) return undefined;
            // A matching provider name alone is not native binding identity:
            // pg_catalog (or an earlier schema) may shadow the Project object.
            // Only the captured, still-current provider and visible native
            // Project object together establish an execution dependency.
            const sources: RelationEvidence[] = [];
            for (const name of usedNames) {
                const source = capturedSources.get(name);
                const provider = this.dependencyProviders.get(name);
                const current = provider?.evidence;
                if (!source || !current) continue;
                if (
                    provider?.sqlName !== name || source.sqlName !== name
                    || current.kind !== source.kind || current.id !== source.id
                    || current.sqlName !== name || current.schemaRevision !== source.schemaRevision
                ) {
                    throw new Error("SQL source changed during query execution");
                }
                if (
                    result.relationBindings?.some(binding =>
                        binding.sqlName === name && binding.schemaName === this.pgSchema && binding.visible === true
                    )
                ) sources.push(source);
            }
            for (const [name, unsubscribe] of this.dependencyUnsubscribes) {
                if (usedNames.has(name)) continue;
                unsubscribe();
                this.dependencyUnsubscribes.delete(name);
            }
            const ready = this.catalog;
            if (ready.status !== "ready") throw new Error("SQL catalog changed during query execution");
            const evidence: ProjectSelectEvidence = {
                queryId: `project-query-${revision}-${generation}`,
                queryRevision: revision,
                query,
                executionGeneration: generation,
                catalogGeneration: ready.generation,
                catalogRevision: ready.snapshot.revision,
                dependencyStatus: result.relationBindings !== undefined && sources.length === usedNames.size
                    ? "proven"
                    : "unknown",
                sources,
                columns: result.columns.map((name, index) => ({ name, typeId: result.columnTypes?.[index] })),
                rows: result.rows,
                rowIdentities: Object.freeze(
                    result.rows.map(row =>
                        Object.freeze({ id: row.id, sourceKind: row.source_kind, sourceId: row.source_id })
                    ),
                ),
            };
            this.currentEvidence = evidence;
            this.publish({ status: "success", evidence });
            return evidence;
        } catch (error) {
            if (stale()) return undefined;
            const converted = error instanceof TableSqlError ? error : toTableSqlError("query", error);
            const missing = /relation "([^"]+)" does not exist/i.exec(converted.message)?.[1];
            if (missing) {
                this.publish({ status: "unavailable", relation: missing, message: converted.message, previous });
            } else {
                this.publish({
                    status: "error",
                    kind: this.catalog.status === "error" ? "catalog" : converted.kind === "schema" ? "schema" : "sql",
                    message: converted.message,
                    previous,
                });
            }
            logger.debug({ error: converted }, "Project SELECT failed");
            return undefined;
        }
    }

    private async resolveDependency(name: string): Promise<RelationProvider | undefined> {
        const existing = this.dependencyProviders.get(name);
        if (existing) {
            if (!(await existing.materialize()) || !existing.sqlName) {
                throw new TableSqlError("schema", `Relation "${name}" has no valid applied schema`);
            }
            this.observeDependency(name, existing);
            return existing;
        }
        const provider = await this.resolveRelation(name);
        if (!provider) return undefined;
        this.dependencyProviders.set(name, provider);
        this.observeDependency(name, provider);
        return provider;
    }

    private observeDependency(name: string, provider: RelationProvider): void {
        if (provider.subscribeInvalidation && !this.dependencyUnsubscribes.has(name)) {
            this.dependencyUnsubscribes.set(name, provider.subscribeInvalidation(() => this.invalidate()));
        }
    }

    private publish(state: ProjectSelectState): void {
        if (this.disposed && state.status !== "disposed") return;
        this._state = state;
        for (const listener of this.listeners) listener(state);
    }

    private releaseDependencies(): void {
        for (const unsubscribe of this.dependencyUnsubscribes.values()) unsubscribe();
        this.dependencyUnsubscribes.clear();
        for (const provider of this.dependencyProviders.values()) this.engine.releaseRelation(provider);
        this.dependencyProviders.clear();
    }

    dispose(): Promise<void> {
        if (this.disposal) return this.disposal;
        this.disposed = true;
        this.generation++;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.unsubscribeCatalog();
        getTableRegistry(this.projectDoc).unobserveDeep(this.registryObserver);
        this.publish({ status: "disposed" });
        // Invalidation is synchronous; release provider holds only after native
        // work already started by this session has settled.
        const release = () => {
            this.releaseDependencies();
            this.engine.dispose();
        };
        if (this.runs.size === 0) {
            // Preserve immediate release for idle sessions (including warm
            // cache expiry scheduling); only started work needs draining.
            release();
            this.disposal = Promise.resolve();
        } else {
            this.disposal = Promise.allSettled([...this.runs]).then(release);
        }
        return this.disposal;
    }
}

/** Relation positions, including UNION branches and nested EXISTS queries. */
function referencedRelations(query: string): string[] {
    const analysis = rewriteTableQuerySql(query, new Map());
    return [...analysis.actualRelationDependencies, ...analysis.actualReservedRelationDependencies];
}
