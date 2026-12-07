# Extract the job-finder application

**Resume here** — Extraction complete. Continue with T1 in GENERIC-TASK-INTAKE.md. Source is Switchboard on master. Destination is the existing sibling job-finder on main. The HTTP session adapter lets the projects deploy independently throughout the move.

## Checkpoints

Check a box only after recording the actual check result here. Commit each step separately. When a step changes both repositories, commit the destination first and record its revision here. Inspect git status in both checkouts before resuming an interrupted step.

- [x] E0. Write this extraction runbook. Verified the two package manifests, existing destination, root scripts, web settings integration and rollout fixture against the checkout.
- [x] E1. Capture source and destination commits and local edits. Select Node 22.23.2 using the source .nvmrc. Run the jobs build, typecheck and tests below and record actual outcomes. Use the source revision as the import manifest.
- [x] E2. Import tracked sources into job-finder. Use git archive at the recorded revision for packages/jobs, packages/jobs-ui, JOB-APPLICATION-PLAN.md, JOB-SOURCES-RESEARCH.md, JOBS-OPERATIONS.md and JOBS-REVIEW-2026-09-17.md. Extract into the existing checkout after checking for path collisions. Preserve its Git history, README and ignore rules. Verify imported file contents against the archive. Keep source revision in the destination commit message. Include jobs-specific verification and handoff notes from TESTING.md and IMPLEMENTATION-HANDOFF.md.
- [x] E3. Provide standalone root setup, build, test, typecheck and start scripts using the existing jobs wrappers. Copy the runtime pin and merge ignore rules for build output, runtime data and dependencies. Keep the sibling package layout used to serve the UI. Rewrite install and recovery instructions. Audit scripts and tests for cwd assumptions. In particular, dashboard.mjs spawns packages/host/dist/index.js and runs Switchboard web acceptance. Separate standalone dashboard checks from optional integration checks using an explicitly configured test host. Keep host/web regression coverage in Switchboard.
- [x] E4. Verify from a clean destination checkout on Linux. Install with the package lock, build both packages, typecheck and compare unit results to E1. Run scheduling, review and rollout fixtures with the browser configured. Confirm the web UI loads. Verify the session adapter against a disposable authenticated host. Record skip messages separately from passes. Verify all standalone checks run with the source checkout unavailable.
- [x] E5. Inventory any running jobs service and its actual data directory. If active, pause intake, reconcile in-flight sends and child sessions, stop the old jobs process gracefully, and take a private backup of the entire quiesced JOBS_DIR including SQLite, artifacts and bootstrap config. Start the destination against that directory while paused. Verify records, artifacts, settings, service health and worker ownership before resuming. For rollback, stop the destination before starting the recorded source checkout. Preserve newly recorded outcomes and reconcile ambiguous sends before any retry. For an unused installation record that live cutover was unnecessary.
- [x] E6. Record the verified destination commit before removing jobs-owned files from Switchboard. Remove root jobs scripts, update test:all, remove JobsConnection, useJobsConnection and their settings/app wiring. Search tracked files for remaining package paths, ports and links. Split mixed docs, keep generic host idempotency and recovery coverage, then run npm run build, npm run typecheck and npm test. Confirm the web settings and multi-host session flows still work. Record both repo revisions here.

## Baseline and rehearsal commands

Run from the checkout being tested. Preserve the jobs-prefixed scripts in the destination until the migration checks are complete.

~~~sh
git rev-parse HEAD
git status --short --branch
node --version
npm run jobs:setup
npm run jobs:build
npm run jobs:typecheck
npm run jobs:test
~~~

With JOBS_BROWSER_EXECUTABLE pointing to an installed Chromium, run the following after the build. The rollout creates its own temporary data directory and fixture employer endpoint.

~~~sh
node packages/jobs/acceptance/scheduling.mjs
node packages/jobs/acceptance/review.mjs
node packages/jobs/acceptance/rollout.mjs
~~~

## Work inherited by job-finder

Carry forward the jobs review as the release checklist. Open items include the Pi draft-tool bridge and real result envelope, production personas, non-submission review gates, crash recovery on a real host, browser isolation and representative draft-only validation. Fixture submissions target the fixture employer. A production employer submission is outside this migration.

## Recovery record

Append the baseline, destination commits, check results and any partial-step notes here as work proceeds.

E1 verified on Node 22.23.2 using installed dependencies. Import source 55f1d8c. Destination c35912e was clean on main. Both jobs packages built, service typecheck passed, and the unit suite passed 151/151 with zero skips. A clean dependency install and Chromium rehearsal belong to E4. Unrelated source worktree entries observed before baseline were packages/host/acceptance/fixtures/display-agent.mjs, packages/web/acceptance/display.mjs, packages/web/src/hooks/useTerminal.ts and restore-machine.sh.
E2 imported into job-finder commit 07afd61. Both package Git tree hashes match the source revision exactly. Mixed handoff and testing documents were copied for context and will be scoped during standalone setup.
E3 destination 53631de adds the Node runtime pin, root scripts, setup and recovery pointers, and standalone dashboard checks. JavaScript syntax and diff checks passed.
E4 clean temporary clone passed install, builds, typecheck, 151/151 units, scheduling, standalone desktop/mobile dashboard and Chromium rollout. Review fixture originally submitted superseded answers; destination 2cb037e corrected the inputs and review acceptance passed. The extracted adapter created, retried, inspected and stopped a shell on a disposable authenticated Switchboard host. npm reported 2 moderate and 4 high advisories against the imported lockfile.
E5 found no jobs listener on port 7780, no matching Node service process and no default service.json. No live cutover or backup was required.
E6 verified against job-finder 2cb037e. Removed both tracked jobs packages, product-specific host UI and root scripts. Both Switchboard builds and typechecks passed, 103 host tests passed, and Chromium displayed both disposable hosts’ sessions and opened settings.
