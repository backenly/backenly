# Deploy

Index: https://backenly.com/llms.txt

Versioned deployments, their history, and restoring the backend to one of them. A deploy runs the readiness gate first and is refused while the gate reports blockers. Each deploy publishes the project's one production deployment; there is no staging target.

## Actions

<!-- generated:actions:deploy by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `deploy { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `status` | the live version, when it shipped and its state | nothing | yes | no |
| `history` | every published version and which one is serving | nothing | yes | no |
| `readiness` | the 0-100 readiness score with blockers; fixes nothing unless autoFix is true | nothing | yes | no |
| `deploy` | publish the current backend | nothing | no | waits for a human |
| `rollback` | ask to restore the backend to a published version (version or deploymentId); a person approves Backenly's list of the changes it would undo, and approving undoes them, newest first | nothing | no | waits for a human |
| `changes` | every schema change to production, newest first: its changeId, who made it, what it did, whether it was verified, and whether the state before it can be restored | nothing | yes | no |
| `revert_change` | ask to restore the state before one change (changeId); a person approves it, and data written since is never dropped silently | `changeId` | no | waits for a human |
<!-- end generated -->

- `readiness` reports what stands between the project and a working deploy. It fixes nothing unless a read-write key passes `autoFix: true`. On a project whose production is protected, its fixes leave the rules of tables that have none: a change to who can read and write rows waits for a person there, so the check says which tables need one and `set_rls` (with a `branchId` to try it on a branch first) asks for it. It counts the problems the self-healing loop found and nothing has fixed or dismissed: a critical one blocks a deploy, and a warning is reported without blocking.
- Its behavioral checks (CRUD, auth, row-level security, row-event functions, webhook signatures, the live HTTP API) are reported from their latest run while that run still covers the backend as it is now: at most five minutes old, with no change since. Otherwise, or when a read-write key passes `rerun: true`, they run now. A run is not a pure read: it writes test rows inside transactions that are always rolled back (sequence values it takes are not given back), and it signs one test user up through your project's own `/auth/signup`, removed again afterwards. A read-only key never starts a run, so its readiness read never changes anything: it gets the latest run, or the behavioral check reported as not run.
- A check that could not get a database connection in time is reported as not run, never as failed: it says nothing about your backend, does not block a deploy, and runs again on the next readiness check.
- `history` lists every published version and which one is serving.
- `deploy` waits for a human's approval (see `autonomy`); the approved call runs exactly as you made it.
- `rollback { version }` asks for the backend to be restored to that published version: every change made since it was published is undone, newest first, each checked before it runs, and the version is recorded as current. Backenly measures it first and queues its own list of those changes; a version that does not exist, or that nothing has changed since, is answered at once. A project admin approves exactly that list, and nothing runs if the history changed since. A change that would set aside data written since stops it there for the person to review. You can request it, never approve it.
- `changes` lists every governed change to production, newest first. Each schema change you make (`apply_migration`, the typed schema tools, an approved drop, a branch merge) is one: Backenly takes a checkpoint first, applies it, then runs protected verification you cannot skip or weaken. A change that fails verification is recovered automatically when that is provably lossless, and otherwise waits for a person; the `change` in an `apply_migration` response says which. A branch merge is listed as the person who merged it (`actor`) and, apart from them, its branch and who wrote what it brought (`merge`): each agent key that applied a migration or staged a step there, named with the person it belongs to. Where who wrote it was not recorded (a merge made before Backenly recorded it, or of a branch cut before it logged its changes), `merge.writtenBy` is empty and `merge.authorsRecorded` is false.
- `revert_change { changeId }` asks for the state before one change to be restored. It waits for a human; you can request a restore, never approve one. Backenly measures what restoring would do first: one that is impossible (a later change touched the same tables, its restore point expired) is answered at once, and one that would set aside data written since says exactly what, and the person approves exactly that. `check_approval` then reports the outcome.

Custom domains have no console setting yet. The project is served at its base URL, which `deploy { action: "status" }` returns.
