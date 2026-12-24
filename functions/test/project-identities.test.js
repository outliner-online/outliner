const { projectIdentities } = require("../project-identities");

const marker = "fc42ae7b-b887-43ae-936c-ba1ed12ce7a9";
const agent = n => "agent:" + n.toString(16).padStart(128, "0");

// Synthetic records at the data-source boundary. Exercise the same request
// decision, claims checks, selection, batching and final checks as both routes.
function fixture() {
  const calls = [];
  const claims = {
    uid: "me",
    role: "admin",
    agentOwnerIncarnation: marker,
    firebase: { sign_in_provider: "password" },
  };
  const account = {
    id: agent(1),
    name: "Scout",
    state: "active",
    ownerUid: "me",
    incarnation: marker,
    generation: 0,
  };
  const source = {
    calls,
    claims,
    account,
    roster: ["me", agent(1), "missing"],
    verify: () => claims,
    user: uid => ({ uid, customClaims: { ...claims } }),
    members: () => [...source.roster],
    humans(ids) {
      calls.push(ids);
      return {
        users: ids.filter(uid => uid !== "missing").map(uid => ({
          uid,
          displayName: "Ada",
          email: "private@example.org",
        })),
        notFound: ids.filter(uid => uid === "missing").map(uid => ({ uid })),
      };
    },
    agents(ids, owner) {
      calls.push(ids);
      if (owner && owner !== account.ownerUid) { return []; }
      return ids.map(id => ({ id, data: () => ({ ...account, id }) }));
    },
  };
  return source;
}

test.each([false, true])("mixed admin roster, legacy=%s", async legacy => {
  const source = fixture();
  const result = await projectIdentities(source, legacy);
  expect(result.body).toEqual({
    users: source.roster,
    identities: [
      { id: "me", kind: "human", name: "Ada" },
      { id: agent(1), kind: "agent", name: "Scout", owner: "you" },
    ],
  });
  expect(source.calls).toEqual([["me", "missing"], [agent(1)]]);
});

test.each([false, true])(
  "no roster lookup for a member, legacy=%s",
  async legacy => {
    const source = fixture();
    source.claims.role = "user";
    expect((await projectIdentities(source, legacy)).status).toBe(403);
    expect(source.calls).toEqual([]);
  },
);

test("repeated roster IDs are batched per producer", async () => {
  const source = fixture();
  const humans = Array.from({ length: 101 }, (_, i) => "user" + i);
  const agents = Array.from({ length: 31 }, (_, i) => agent(i));
  source.roster = [...humans, ...agents, ...humans, ...agents];
  const result = await projectIdentities(source, false);
  expect(result.body.identities.map(a => a.id)).toEqual([...humans, ...agents]);
  expect(source.calls).toEqual([
    humans.slice(0, 100),
    humans.slice(100),
    agents.slice(0, 30),
    agents.slice(30),
  ]);
});

test.each(["role", "roster"])("rechecks %s after awaited reads", async loss => {
  const source = fixture();
  const read = source.agents;
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  source.agents = async ids => {
    started.resolve();
    await pending.promise;
    return read(ids);
  };
  const result = projectIdentities(source, false);
  await started.promise;
  if (loss === "role") { source.claims.role = "user"; }
  else { source.roster = []; }
  pending.resolve();
  expect(await result).toEqual({
    status: 403,
    body: { error: "Access denied" },
  });
});

test("incomplete or ambiguous evidence yields only IDs", async () => {
  const source = fixture();
  for (const users of [[], [{ uid: "me" }, { uid: "me" }], undefined]) {
    source.humans = () => ({ users, notFound: [] });
    expect((await projectIdentities(source, false)).body).toEqual({
      users: source.roster,
      identities: [],
    });
  }
});
