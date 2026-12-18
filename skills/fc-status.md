---
name: fc-status
description: Show FlowCrew run status from the selected store, inspect an explicit run id, or open the read-only dashboard.
---
<!-- flowcrew-skill-revision: 15 -->

# Show run status

Run `flowcrew status <run-id>` when the user supplied a run id. Otherwise run:

```bash
flowcrew status
```

Tell the user each run's title, state and what it needs, without pasting JSON or using HTML tags. With no id it returns an array of per-run Result objects
for all run directories in the selected store, including other projects; it does not
select the latest project run. An explicit id returns one status object. There are no
`--project` or `--all` status selectors. Use the user's selected storage environment.

For an ended run, `deliveryPaths` gives its delivery directory, patch and, when a review answered, `reviews`: tell the user where these are.
For a reviewed run, give the failures and the notes of `lastReview` as two counts, then each `advisoryFindings` item on its own line.
Give run time from the earliest `stages[].startedAt`; `startedAt` is when setup finished.
See [status output](../guide/cli.md#status-output) for recorded fields and [runtime pin and restart](../guide/operations.md#runtime-pin-and-restart) for upgrade compatibility.
Use `flowcrew status <run-id> --brief` to read the stored brief before land removes it.
An interrupted run shows the exact manual resume command. See
[storage defaults](../guide/configuration.md#storage-and-runtime).

## Open the dashboard

When the user asks for the dashboard, run `flowcrew monitor --background`, which starts it or
finds the one already serving this store and leaves it running after the command returns, and give the
user the URL from its `FlowCrew monitor:` line; it opens on this computer only. Pass `--store-root DIR` only when the user selected a store
explicitly. The server is read-only and `GET` only.

Never start, resume, cancel or land work from this skill. To steer, stop or keep the
results of a run, tell the user to ask the session that launched it.
