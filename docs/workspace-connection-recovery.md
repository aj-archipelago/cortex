# Workspace connection recovery

A connection failure first uses the existing Azure address and runtime reconciliation. If the workspace still has the same assignment, Cortex polls its health endpoint for up to 60 seconds before replacing it. Polls back off from one second to a maximum of five seconds, with each request capped at three seconds and the remaining recovery window. Activity remains fresh while recovery is in progress.

`WORKSPACE_CONNECTION_RECOVERY_TIMEOUT_MS` controls the window in milliseconds. The default is `60000`; `0` retains immediate replacement after the existing reconciliation checks. A container confirmed missing from Azure follows the existing provisioning path without this wait.

If the original container recovers, Cortex keeps it and its current files. Read requests and requests that failed before connecting can be retried. A shell request whose response may have been lost returns an explicit unknown-outcome error so the agent can inspect files or jobs before repeating it. A second request failure after a successful health probe returns an error and preserves the runtime.

If health stays unavailable for the whole window, Cortex refreshes the address and durable assignment once more. An unchanged runtime can then enter the existing replacement and checkpoint-restore path. The error-state update uses a compare-and-set operation so another host's new assignment cannot be overwritten during the wait. Replacement still restores the last saved checkpoint and can lose more recent workspace changes; this change reduces premature replacement, not that existing fallback limitation.

This is a Cortex web-app change. It does not require a new workspace helper image or a database migration.
