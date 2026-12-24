import { expect } from "chai";
import { agent, commentFixture } from "./comment-identity-fixture.js";

describe("live comment attribution", () => {
    const fixture = commentFixture();

    it("uses legacy read permission without treating legacy membership as a roster", async () => {
        const f = await fixture(["me", "other", "me "]);
        f.state.projectUsers = [];
        f.state.viewer.admin = false;
        expect(await f.read()).to.deep.equal([]);
        expect(f.calls).to.deep.equal([]);
        f.state.containerUsers = ["me", "other"];
        expect(await f.read()).to.deep.equal([
            { commentId: f.target.commentIds[0], id: "me", name: "Ada", kind: "human" },
        ]);
        expect(f.calls).to.deep.equal([["me"]]);
        expect(f.item.comments.toPlain().map(c => c.author)).to.deep.equal(["me", "other", "me "]);
        f.item.comments.toArray()[0].set("author", "other");
        expect(await f.read()).to.deep.equal([]);
    });

    it("requires a unique live record before any identity lookup", async () => {
        const f = await fixture(["me", "me"]);
        f.item.comments.toArray()[1].set("id", f.target.commentIds[0]);
        expect(await f.read()).to.deep.equal([]);
        f.target.itemKey = "absent";
        expect(await f.read()).to.deep.equal([]);
        expect(f.calls).to.deep.equal([]);
    });

    it("keeps incomplete or unavailable producer evidence unresolved", async () => {
        const f = await fixture(["me"]);
        f.source.humans = async () => ({ users: [], missing: [] });
        expect(await f.read()).to.deep.equal([]);
        f.source.humans = async () => {
            throw new Error("Unavailable");
        };
        expect(await f.read()).to.deep.equal([]);
        f.source.viewer = async () => undefined;
        f.source.humans = async () => {
            f.calls.push(["unexpected"]);
            throw new Error();
        };
        expect(await f.read()).to.deep.equal([]);
        expect(f.calls).to.deep.equal([]);
    });

    for (const loss of ["access", "legacy", "author", "record", "admin", "roster", "owner", "registry"]) {
        it("suppresses stale results after loss of " + loss, async () => {
            const f = await fixture(["me", agent(1)]);
            if (loss === "legacy") {
                f.state.projectUsers = [];
                f.state.containerUsers = ["me"];
            }
            const original = f.source.agents;
            let completed = false;
            f.source.agents = async (...args) => {
                const result = await original(...args);
                if (loss === "access") f.state.projectUsers = [];
                if (loss === "legacy") f.state.containerUsers = [];
                if (loss === "author") f.item.comments.toArray()[0].set("author", "changed");
                if (loss === "record") f.item.comments.deleteComment(f.target.commentIds[0]);
                if (loss === "admin") f.state.viewer.admin = false;
                if (loss === "roster") f.state.projectUsers = ["me"];
                if (loss === "owner") f.state.viewer.incarnation = undefined;
                if (loss === "registry") f.state.current = false;
                completed = true;
                return result;
            };
            expect(await f.read()).to.deep.equal([]);
            expect(completed).to.equal(true);
            expect(f.calls).to.deep.equal([["me"], [agent(1)]]);
        });
    }

    it("resolves renamed and retained metadata only within owner scope", async () => {
        const f = await fixture([agent(1)]);
        expect((await f.read())[0].name).to.equal("Scout");
        f.state.name = "Reed";
        f.state.deleted = true;
        f.state.projectUsers = ["me"];
        expect((await f.read())[0].name).to.equal("Reed");
        f.state.viewer.incarnation = undefined;
        expect(await f.read()).to.deep.equal([]);
        expect(f.item.comments.toPlain()[0].author).to.equal(agent(1));
    });

    it("deduplicates target authors across producer batches", async () => {
        const humans = Array.from({ length: 101 }, (_, i) => "u" + i);
        const agents = Array.from({ length: 31 }, (_, i) => agent(i));
        const f = await fixture([...humans, ...agents, ...humans, ...agents]);
        expect(await f.read()).to.have.length(264);
        expect(f.calls).to.deep.equal([humans.slice(0, 100), humans.slice(100), agents.slice(0, 30), agents.slice(30)]);
    });

    it("confirms primary roster disclosure and legacy access in one final snapshot", async () => {
        const f = await fixture(["other", agent(1)]);
        f.state.projectUsers = ["other", agent(1)];
        f.state.containerUsers = ["me"];
        const expected = ["projectUsers/p", "containerUsers/p", "agentAccounts/" + agent(1)];
        expect((await f.read()).map(hint => hint.id)).to.deep.equal(["other", agent(1)]);
        f.beforeSnapshot.run = () => {
            f.state.projectUsers = [agent(1)];
        };
        expect(await f.read()).to.deep.equal([]);
        expect(f.batches).to.deep.equal([expected, expected]);
        expect(f.state.containerUsers).to.deep.equal(["me"]);
    });

    it("preserves a self match when read access moves to the legacy ACL", async () => {
        const f = await fixture(["me", "other"]);
        f.state.viewer.admin = false;
        f.beforeSnapshot.run = () => {
            f.state.projectUsers = [];
            f.state.containerUsers = ["me", "other"];
        };
        expect(await f.read()).to.deep.equal([
            { commentId: f.target.commentIds[0], id: "me", name: "Ada", kind: "human" },
        ]);
        expect(f.calls).to.deep.equal([["me"]]);
        expect(f.batches).to.deep.equal([["projectUsers/p", "containerUsers/p"]]);
    });

    for (const change of ["primary", "legacy", "registry", "author", "unavailable", "incomplete"]) {
        it("withholds hints when final evidence changes: " + change, async () => {
            const f = await fixture(["me", agent(1)]);
            f.state.viewer.admin = false;
            if (change === "legacy") {
                f.state.projectUsers = [];
                f.state.containerUsers = ["me"];
            }
            let reached = false;
            f.beforeSnapshot.run = () => {
                reached = true;
                if (change === "primary") f.state.projectUsers = [];
                if (change === "legacy") f.state.containerUsers = [];
                if (change === "registry") f.state.current = false;
                if (change === "author") f.item.comments.toArray()[0].set("author", "changed");
                if (change === "incomplete") f.state.incomplete = true;
                if (change === "unavailable") throw new Error("Unavailable");
            };
            expect(await f.read()).to.deep.equal([]);
            expect(reached).to.equal(true);
            expect(f.calls).to.deep.equal([["me"], [agent(1)]]);
        });
    }
});
