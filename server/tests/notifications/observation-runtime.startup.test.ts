import { expect } from "chai";
import sinon from "sinon";
import { ViewObservationService } from "../../src/notifications/view-observation.js";
import { KEY, receiver, rpc, subscription, token } from "../mcp-events-fixture.js";
import { AclStore, startTestServer, stopTestServer, tempDir, waitFor } from "../server-create-table-fixture.js";
import { PROJECT, rule, seedRuntimeProject, UID } from "./observation-runtime.fixture.js";

const ownerToken = (uid = UID, scope = "outliner.read outliner.write") =>
    token(uid, "observation-startup", 3600, scope);

async function call(
    server: Awaited<ReturnType<typeof startTestServer>>,
    name: string,
    args: unknown,
    uid = UID,
    scope = "outliner.read outliner.write",
) {
    const body = await rpc(server.server, "tools/call", { name, arguments: args }, ownerToken(uid, scope));
    expect(body.error).to.equal(undefined);
    return body.result;
}

describe("notification observation server startup and private MCP status", function() {
    this.timeout(30_000);

    it("starts from durable MCP rules and a verified human lease and exposes only the owner's status", async () => {
        const acl = new AclStore();
        acl.grant("projectUsers", PROJECT, UID);
        const directory = tempDir();
        const network = receiver();
        const boot = () => startTestServer(directory, acl, { key: KEY, sender: network.sender });
        const initial = await boot();
        let subscriptionId: string;
        try {
            const connections = await seedRuntimeProject(initial.hocuspocus, PROJECT, UID);
            try {
                const subscribed = await rpc(initial.server, "events/subscribe", subscription, ownerToken());
                expect(subscribed.error).to.equal(undefined);
                subscriptionId = subscribed.result.id;
                expect(subscriptionId).to.be.a("string");
                expect(network.bodies.map(entry => entry.body.type)).to.deep.equal(["verification"]);
                const applied = await call(initial, "update_notification_settings", {
                    expectedRevision: 0,
                    upsert: [rule()],
                    removeRuleIds: [],
                });
                expect(applied.isError).not.to.equal(true);
            } finally {
                await Promise.all(connections.map(connection => connection.disconnect()));
            }
        } finally {
            await stopTestServer(initial);
        }

        const server = await boot();
        const changes = () => network.bodies.filter(entry => entry.body.name === "outliner.changed");
        try {
            await waitFor(() => server.notificationRuntime.status(UID).some(status => status.state === "watching"),
                15_000);
            expect(changes()).to.have.length(0);
            const status = await call(server, "get_notification_status", {}, UID, "outliner.read");
            expect(status.isError).not.to.equal(true);
            expect(status.structuredContent).to.deep.equal([
                { ruleId: "watch-grid", channel: "mcp", state: "watching" },
                { ruleId: "watch-grid", channel: "mobile", state: "disabled" },
            ]);
            const privateStatus = await call(server, "get_notification_status", {}, "another-owner", "outliner.read");
            expect(privateStatus.structuredContent).to.deep.equal([]);
            const spoofed = await call(server, "get_notification_status", { uid: UID }, "another-owner",
                "outliner.read");
            expect(spoofed.isError).to.equal(true);
            const written = await call(server, "write_relation", {
                projectId: PROJECT,
                relation: "tasks",
                write: { op: "UPDATE", rowId: "a", column: "title", value: "Changed without a viewer" },
            });
            expect(written.isError).not.to.equal(true);
            await waitFor(() => changes().length === 1, 15_000);
            const [change] = changes();
            expect(change.headers["x-mcp-subscription-id"]).to.equal(subscriptionId);
            expect(change.body.data).to.include(rule().target);
            expect(JSON.stringify(change.body.data.samples)).to.contain("Changed without a viewer");
        } finally {
            await stopTestServer(server);
        }
        expect(server.notificationRuntime.diagnostics()).to.include({
            admissions: 0,
            candidates: 0,
            handles: 0,
            timers: 0,
        });
    });

    it("blocks MCP observation without a lease store while authorized mobile observation still works", async () => {
        const acl = new AclStore();
        acl.grant("projectUsers", PROJECT, UID);
        const server = await startTestServer(tempDir(), acl);
        const opened = sinon.spy(ViewObservationService.prototype, "openViewObservation");
        const offered = sinon.spy();
        server.notificationRuntime.subscribe("mcp", offered);
        try {
            const connections = await seedRuntimeProject(server.hocuspocus, PROJECT, UID);
            try {
                const applied = await call(server, "update_notification_settings", {
                    expectedRevision: 0,
                    upsert: [rule()],
                    removeRuleIds: [],
                });
                expect(applied.isError).not.to.equal(true);
                const blocked = () =>
                    server.notificationRuntime.status(UID).some(status =>
                        status.channel === "mcp" && status.state === "blocked" && status.reason === "forbidden"
                    );
                await waitFor(blocked, 15_000);
                expect(opened.callCount).to.equal(0);
                expect(offered.callCount).to.equal(0);
                expect(server.notificationRuntime.diagnostics()).to.include({ handles: 0, candidates: 0 });

                const mobile = await call(server, "update_notification_settings", {
                    expectedRevision: 1,
                    upsert: [{ ...rule(), channels: { mcp: true, mobile: true } }],
                    removeRuleIds: [],
                });
                expect(mobile.isError).not.to.equal(true);
                await waitFor(
                    () =>
                        server.notificationRuntime.status(UID).some(status =>
                            status.channel === "mobile" && status.state === "watching"
                        ),
                    15_000,
                );
                expect(blocked()).to.equal(true);
                expect(opened.calledWithMatch({ uid: UID, target: rule().target })).to.equal(true);
                expect(offered.callCount).to.equal(0);
            } finally {
                await Promise.all(connections.map(connection => connection.disconnect()));
            }
        } finally {
            opened.restore();
            await stopTestServer(server);
        }
    });
});
