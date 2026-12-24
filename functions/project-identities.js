const { isDeepStrictEqual } = require("node:util");
const { FieldPath } = require("firebase-admin/firestore");

const agentId = /^agent:[0-9a-f]{128}$/;
const validUid = id =>
  typeof id === "string" && id.length > 0 && id.length <= 128;
const denied = { status: 403, body: { error: "Access denied" } };

function* batches(ids, size) {
  for (let i = 0; i < ids.length; i += size) {
    yield ids.slice(i, i + size);
  }
}

// Firebase identifiers are disjoint: the agent registry requires 134
// characters, while Auth UIDs have at most 128. Never match names or emails.
async function resolveAccounts(source, members, viewer) {
  const eligible = [...new Set(members)];
  const identities = [];
  for (const batch of batches(eligible.filter(validUid), 100)) {
    const { users, notFound } = await source.humans(batch);
    const remaining = new Set(batch);
    for (const { uid } of [...users, ...notFound]) {
      if (!remaining.delete(uid)) { throw new Error("Ambiguous Auth result"); }
    }
    if (remaining.size) { throw new Error("Incomplete Auth result"); }
    for (const user of users) {
      if (user.displayName?.trim()) {
        identities.push({
          id: user.uid,
          kind: "human",
          name: user.displayName,
        });
      }
    }
  }

  const agents = eligible.filter(id =>
    typeof id === "string" && agentId.test(id)
  );
  for (const batch of batches(agents, 30)) {
    const docs = await source.agents(batch);
    const remaining = new Set(batch);
    for (const doc of docs) {
      if (!remaining.delete(doc.id)) {
        throw new Error("Ambiguous registry result");
      }
      const a = doc.data();
      if (
        a.id !== doc.id || !validUid(a.ownerUid) ||
        typeof a.name !== "string" || !a.name.trim() ||
        !["active", "suspended", "deleted"].includes(a.state) ||
        !Number.isInteger(a.generation) || a.generation < 0 ||
        !validMarker(a.incarnation)
      ) { continue; }
      const mine = viewer.uid === a.ownerUid &&
        viewer.incarnation === a.incarnation;
      if (a.state === "deleted" && !mine) { continue; }
      identities.push({
        id: a.id,
        kind: "agent",
        name: a.name,
        ...(mine ? { owner: "you" } : {}),
      });
    }
  }
  return identities;
}

const validMarker = value =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);

async function authorize(source, legacy) {
  const claims = await source.verify();
  if (!claims) { return; }
  if (
    !validUid(claims.uid) || claims.agentId ||
    !claims.firebase?.sign_in_provider || claims.firebase.tenant ||
    claims.firebase.sign_in_provider === "anonymous"
  ) { return; }
  if (!legacy && claims.role !== "admin") { return; }
  const user = await source.user(claims.uid);
  if (!user || user.disabled || user.uid !== claims.uid) { return; }
  const custom = user.customClaims ?? {};
  const incarnation = custom.agentOwnerIncarnation;
  return {
    uid: claims.uid,
    admin: legacy ? !!custom.admin || custom.role === "admin" :
      claims.role === "admin" && custom.role === "admin",
    incarnation:
      validMarker(incarnation) && incarnation === claims.agentOwnerIncarnation ?
        incarnation : undefined,
  };
}

// The two existing roster endpoints have different records and admin rules.
async function projectIdentities(source, legacy) {
  const viewer = await authorize(source, legacy);
  if (!viewer || !viewer.admin) { return denied; }
  const members = await source.members();
  if (!members) {
    return { status: 404, body: { error: "Project not found" } };
  }
  if (!Array.isArray(members)) {
    return denied;
  }
  let identities;
  try {
    identities = await resolveAccounts(source, members, viewer);
  } catch {
    identities = [];
  }
  const current = await authorize(source, legacy);
  if (
    !current || current.uid !== viewer.uid || current.admin !== viewer.admin ||
    current.incarnation !== viewer.incarnation
  ) { return denied; }
  const latest = await source.members(true);
  if (!isDeepStrictEqual(latest, members)) { return denied; }
  return {
    status: 200,
    body: { users: members, identities },
  };
}

async function sendProjectIdentities(db, auth, token, projectId, res, legacy) {
  res.set("Cache-Control", "no-store");
  if (
    typeof projectId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(projectId)
  ) {
    return res.status(400).json({ error: "Invalid request" });
  }
  const ref = db.collection(legacy ? "projects" : "projectUsers").doc(
    projectId,
  );
  const registry = db.collection("agentAccounts");
  const versions = new Map();
  const source = {
    verify: () => auth.verifyIdToken(token, true),
    user: uid => auth.getUser(uid),
    async members(final) {
      // Recheck the roster and the exact registry records together. Even a
      // rename during Auth work invalidates the old display decision.
      const [doc, ...agents] = final && versions.size ?
        await db.getAll(
          ref,
          ...Array.from(versions.keys(), path => db.doc(path)),
        ) : [await ref.get()];
      if (
        final && (agents.length !== versions.size ||
          agents.some(agent =>
            !agent.updateTime?.isEqual(versions.get(agent.ref.path))
          ))
      ) {
        return;
      }
      if (doc.exists) {
        return doc.get(legacy ? "users" : "accessibleUserIds") ?? [];
      }
    },
    humans: ids => auth.getUsers(ids.map(uid => ({ uid }))),
    async agents(ids) {
      const query = registry.where(FieldPath.documentId(), "in", ids);
      const { docs } = await query.get();
      for (const doc of docs) { versions.set(doc.ref.path, doc.updateTime); }
      return docs;
    },
  };
  let result;
  try {
    result = await projectIdentities(source, legacy);
  } catch (error) {
    if (error.code?.startsWith("auth/")) {
      return res.status(401).json({ error: "Authentication failed" });
    }
    throw error;
  }
  const { status, body } = result;
  if (legacy && status === 200) {
    Object.assign(body, {
      success: true,
      projectId,
      userCount: body.users.length,
    });
  }
  return res.status(status).json(body);
}

module.exports = { projectIdentities, sendProjectIdentities };
