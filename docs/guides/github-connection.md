# GitHub Issues

## GitHub Issue Sync

1. Connect a GitHub account that can read the repository under **Resources → Connections**.
2. As Project owner, open Project settings, select that account under **GitHub Issues sync**,
   enter `owner/repository`, and enable sync.
3. Check the linked Task count, pages scanned and last sync time in the same panel.
   If access is lost, reconnect the account and retry.

Relay reads open Issues into Backlog, skipping pull requests and duplicates.
Each Task retains its first title, body, labels and source link. The GitHub mark
and Issue number identify it on the board. Open Definition for the read-only
original and a link to GitHub. Status, priority and assignment are managed in
Relay. Completing, cancelling or editing a Task never changes GitHub.

The backend polls about once a minute. It scans all states in creation order
to keep page offsets stable when Issues close. Only open Issues create Tasks.
A daily full scan catches skipped records. Disabling sync keeps Tasks and their
read-only content. Disable before changing repository or account. Archived and
disabled Projects stop polling.

Stop old workers before applying migration `20261213_0147` and start the updated
embedded services or external worker. The migration removes closure receipts
and marks previously linked Tasks as synced. Historical imports without a link
lack reliable provenance and remain unchanged. No public webhook is required.

The legacy Account GitHub App installation flow remains disabled. The
`RELAY_GITHUB_*` settings do not enable it and are ignored at startup. Its
connection and authorization callback endpoints answer
`501 github_connection_coming_soon` to a signed-in caller. Use the OAuth App
configuration in [Connections](connections.md) for the supported flow.

Existing database migrations and encrypted credential storage remain compatible.
The authenticated `DELETE /api/v1/account/github` endpoint still removes an
Account's previously saved connection and unfinished authorization state.
