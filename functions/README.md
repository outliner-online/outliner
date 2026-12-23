# Outliner Firebase Functions

## Overview

This directory contains the Firebase Functions used in the Outliner application.
The main functions are as follows:

1. `/api/save-container` - Endpoint to save user's container ID
2. `/api/get-user-containers` - Endpoint to get the list of container IDs
   accessible by the user
3. `/health` - Health check endpoint
4. `/api/azure-health-check` - Endpoint to check the operation of Azure Fluid
   Relay keys
5. `/api/create-schedule` - Endpoint to register a publishing schedule for a
   specified page
6. `/api/update-schedule` - Endpoint to update an existing schedule
7. `/api/list-schedules` - Endpoint to get a list of schedules created by the
   user
8. `/api/cancel-schedule` - Endpoint to cancel a schedule

### Samples

```bash
curl -X POST http://localhost:57000/api/create-schedule \
  -H 'Content-Type: application/json' \
  -d '{"idToken":"<ID_TOKEN>","pageId":"<PAGE_ID>","schedule":{"strategy":"one_shot","nextRunAt":<TIMESTAMP>}}'

curl -X POST http://localhost:57000/api/cancel-schedule \
  -H 'Content-Type: application/json' \
  -d '{"idToken":"<ID_TOKEN>","pageId":"<PAGE_ID>","scheduleId":"<SCHEDULE_ID>"}'
```

## Setup

1. Install dependencies:

```bash
cd functions
npm install
```

2. Set environment variables:

```bash
cp .env.example .env
```

Edit the `.env` file and set the necessary environment variables:

- Azure Fluid Relay settings (Tenant ID, Endpoint, Primary Key)

## Local Testing

To run Firebase Functions locally:

```bash
npm run serve
```

This starts the Functions emulator, allowing you to test Functions locally.

## Deployment

To deploy Firebase Functions:

```bash
npm run deploy
```

Or, from the project root directory:

```bash
firebase deploy --only functions
```

## Environment Variable Configuration

The current Functions v2 source does not consume legacy `functions.config()`.
Azure Fluid Relay integration and its Azure Secret Manager bindings have been
removed; `azure.*` Runtime Config is not a prerequisite for the current
deployment.

The deployment workflow leaves legacy Runtime Config resources untouched instead
of running the deprecated cleanup command on every deployment. Any remaining
resource cleanup needs a separate authorized inventory and deletion decision. A
CLI deprecation error is not evidence that a configuration is absent or deleted.

## Azure Fluid Relay Health Check

### `/api/azure-health-check`

Endpoint to check the operation of Azure Fluid Relay keys. It allows verifying
if the Azure Fluid Relay settings are working correctly in the production
environment.

**Method**: GET

**Response Example**:

```json
{
  "status": "healthy",
  "timestamp": "2025-07-22T06:45:00.000Z",
  "azure": {
    "config": {
      "tenantId": "configured",
      "endpoint": "configured",
      "primaryKey": "configured",
      "secondaryKey": "configured",
      "activeKey": "primary"
    },
    "tokenTest": {
      "status": "success",
      "error": null,
      "tokenGenerated": true,
      "tokenValid": true
    },
    "connectionTest": {
      "status": "skipped",
      "note": "Connection test requires actual container creation which is not performed in health check"
    }
  },
  "environment": {
    "isEmulator": false,
    "projectId": "outliner-d57b0"
  }
}
```

**Status**:

- `healthy`: All tests passed
- `unhealthy`: Issue with configuration or token generation
- `error`: Unexpected error occurred

## Notes

- Firebase Functions uses Node.js 22 runtime
- Please configure appropriate security rules in the production environment
- Azure Fluid Relay settings must be set as environment variables for Firebase
  Functions

# Isolated Schedule authentication regression

Run `bash scripts/test-schedule-hosting.sh` from the repository root after
installing the locked root, client and Functions dependencies. Use the
repository-pinned Firebase CLI and Node 22. The runner starts only private Auth,
Firestore, Functions and Hosting emulators for `demo-schedule-contract`, using a
fresh HOME and the repository's unchanged Hosting rewrites and Firestore rules.
It never uses a production session. `FIREBASE_EMULATORS_PATH` may select an
existing emulator-binary cache.

The explicit Jest configuration lives in `functions/schedule-hosting.jest.cjs`;
the suite is separate from legacy Functions tests with shared mocks. All five
operations must accept SDK-issued emulator credentials, reject nonempty invalid
credentials separately from missing credentials, and preserve fixture state on
rejection. Missing emulators, HTML or unavailable routes fail the suite.

## Independent agent project membership

POST to `/api/acceptProjectShareLink` with `idToken` and the share `token` for
human membership. Include `agentId` to join only that active agent. Use the
owner's refreshed Firebase ID token after enrollment. The owner can remain
outside the project. POST `idToken`, `projectId` and `agentId` to
`/api/removeProjectAgent` as the human owner or a human site administrator
(`role` equal to `admin`). Success returns 204 without project details. An empty
ACL preserves the project.

The server checks the agent account and current Firebase owner incarnation
alongside the resource ACL. Deleting an owner outside Outliner, including a
Firebase bulk deletion, therefore denies access on the next check. Suspension
and disabled owners also block access while retaining memberships.

Deploy the scheduled function `reconcileAgentMemberships` with the HTTP
functions and Hosting rewrites. Every 15 minutes it checks nonempty agent
indexes in `userProjects` against current Auth records. This covers deletions
that emit no individual Auth event. A missing owner or changed incarnation
retires the old agent transactionally, serializing with invitation acceptance.
Each grant writes its index and ACL together. Cleanup queries `projectUsers` for
that agent and clears the index only after all ACL updates succeed. Transient
failures leave work for the next run. Monitor failed scheduler invocations.
Membership indexes never authorize access.

With Auth, Firestore, Functions and Hosting emulators running, the server CI
step for `tests/agent-accounts.emulator.ts` creates real linked accounts and
projects, deletes an owner through the Auth Admin SDK during acceptance, checks
denial before cleanup, then invokes the scheduled handler twice and verifies the
remaining ACLs and indexes.
