import { HocuspocusProvider, MessageType, WebSocketStatus } from "@hocuspocus/provider";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import * as Y from "yjs";

const ackPrefix = "outliner:submission-accepted:";

function submissionId() {
    // getRandomValues is also available on HTTP-only self-hosted installations.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type Submission = {
    id: string;
    type: typeof messageYjsSyncStep2 | typeof messageYjsUpdate;
    update: Uint8Array;
};

/** Preserve logical submissions across the provider's transport reconnects. */
export class JournalProvider extends HocuspocusProvider {
    private readonly pending = new Map<string, Submission>();
    private initialState: Uint8Array | undefined = Y.encodeStateAsUpdate(this.document);
    private readyToSubmit = false;

    override documentUpdateHandler(update: Uint8Array, origin: unknown) {
        if (origin === this) return;
        this.queue(messageYjsUpdate, update);
    }

    override onMessage(event: MessageEvent) {
        const decoder = decoding.createDecoder(new Uint8Array(event.data));
        decoding.readVarString(decoder);
        if (
            decoding.readVarUint(decoder) !== MessageType.Sync
            || decoding.readVarUint(decoder) !== messageYjsSyncStep1
        ) {
            super.onMessage(event);
            return;
        }

        // The normal provider would respond with a fresh diff of the whole
        // live document here, including pending edits with existing IDs.
        if (this.authorizedScope === "readonly") {
            super.onMessage(event);
            return;
        }
        const vector = decoding.readVarUint8Array(decoder);
        if (this.readyToSubmit) return;
        let initial: Submission | undefined;
        if (this.initialState) {
            const update = Y.diffUpdate(this.initialState, vector);
            this.initialState = undefined;
            if (update.length !== 2 || update[0] !== 0 || update[1] !== 0) {
                initial = { id: submissionId(), type: messageYjsSyncStep2, update };
                this.pending.set(initial.id, initial);
            }
        }
        this.readyToSubmit = true;
        if (initial) this.sendUpdate(initial.type, initial.update, initial.id);
        else this.sendUpdate(messageYjsSyncStep2, new Uint8Array([0, 0]));
        for (const submission of this.pending.values()) {
            if (submission !== initial) this.submit(submission);
        }
    }

    override onClose() {
        this.readyToSubmit = false;
        super.onClose();
    }

    override receiveStateless(payload: string) {
        if (payload.startsWith(ackPrefix)) this.pending.delete(payload.slice(ackPrefix.length));
        super.receiveStateless(payload);
    }

    private queue(type: Submission["type"], update: Uint8Array) {
        const submission = { id: submissionId(), type, update: update.slice() };
        this.pending.set(submission.id, submission);
        if (this.readyToSubmit && this.configuration.websocketProvider.status === WebSocketStatus.Connected) {
            this.submit(submission);
        }
    }

    private submit(submission: Submission) {
        this.incrementUnsyncedChanges();
        this.sendUpdate(submission.type, submission.update, submission.id);
    }

    private sendUpdate(type: Submission["type"], update: Uint8Array, id?: string) {
        const encoder = encoding.createEncoder();
        encoding.writeVarString(encoder, this.effectiveName);
        encoding.writeVarUint(encoder, MessageType.Sync);
        encoding.writeVarUint(encoder, type);
        encoding.writeVarUint8Array(encoder, update);
        if (id) encoding.writeVarString(encoder, id);
        this.configuration.websocketProvider.send(encoding.toUint8Array(encoder));
    }
}
