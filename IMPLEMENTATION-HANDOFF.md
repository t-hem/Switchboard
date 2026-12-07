# Implementation handoff

See [generic task intake](GENERIC-TASK-INTAKE.md) for current execution-service work and [job-finder extraction](JOB-FINDER-EXTRACTION.md) for destination revisions and verification. Host configuration and recovery are in [Linux sessions](LINUX-SESSIONS.md).

## Historical notes (earlier sessions)

- A second agent joined on 2026-09-16, so stage work moved to branches; their terminal-display
  fixes (`b3dc00f`) were merged into the jobs stack with no conflicts, and on 2026-09-17 the
  whole stack was fast-forwarded onto `master` and the branches deleted.
- The combined acceptance runner once reused a host claim (fixed by restarting disposable hosts
  per suite) and once supplied fixture0/1/2 labels to agent-sync, which requires
  alpha/bravo/charlie (fixed).
- The storage subprocess-competition test can fail with empty stdout inside a sandbox; it passes
  outside one. Default Node 20 produces the intended actionable pretest error.
- No live agent was interrupted during the tmux migration; the self-upgrade test session was
  explicitly cleaned up.
