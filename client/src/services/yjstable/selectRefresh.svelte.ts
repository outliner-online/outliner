import { SvelteDate } from "svelte/reactivity";
import type * as Y from "yjs";
export const refreshKey = "refreshIntervalSeconds";

export function validSeconds(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 86400;
}

/** One instance per mounted SELECT. Only the owner's accepted generation may settle it. */
export class SelectRefresh {
    seconds = $state<number>();
    loading = $state(true);
    error = $state<string>();
    lastSuccess = $state<SvelteDate>();
    private lastExecution?: string;
    private deadline?: number;
    private timer?: ReturnType<typeof setTimeout>;
    private start?: () => void;

    mount(start: () => void) {
        this.start = start;
        document.addEventListener("visibilitychange", this.check);
        this.arm();
        return () => {
            document.removeEventListener("visibilitychange", this.check);
            this.start = undefined;
            this.cancel();
        };
    }

    configure(value: unknown) {
        this.seconds = validSeconds(value) ? value : undefined;
        this.arm();
    }

    begin() {
        this.cancel();
        this.loading = true;
        this.error = undefined;
    }

    settle(error?: string, execution?: string) {
        this.loading = false;
        this.error = error;
        // A settings-only reprojection may reuse the same completed SELECT.
        if (!error && (!execution || execution !== this.lastExecution)) {
            this.lastExecution = execution;
            this.lastSuccess = new SvelteDate();
        }
        this.arm();
    }

    manual = () => {
        if (!this.start || this.loading) return;
        this.begin();
        this.start();
    };

    private cancel() {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.deadline = undefined;
    }

    private arm() {
        this.cancel();
        if (!this.start || this.loading || !this.seconds) return;
        this.deadline = Date.now() + this.seconds * 1000;
        this.check();
    }

    private check = () => {
        clearTimeout(this.timer);
        if (this.deadline === undefined || document.hidden) return;
        const delay = this.deadline - Date.now();
        if (delay > 0) this.timer = setTimeout(this.check, delay);
        else this.manual();
    };
}

// Interval edits are independent of SQL, configuration drafts and row authority.
export function intervalOnly(events: readonly Y.YEvent<Y.AbstractType<unknown>>[]) {
    const event = events[0];
    return events.length === 1 && event.path.length === 0 && event.changes.keys.size === 1
        && event.changes.keys.has(refreshKey);
}
