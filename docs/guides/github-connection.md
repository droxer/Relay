# GitHub Issues

GitHub issue imports support public repositories anonymously and private
repositories through a selected [Connection](connections.md). The Connection's
GitHub account must have access to the repository.

## GitHub Issue Sync

1. Connect your GitHub account under **Settings → Connections**. Choose an
   account that can read and close Issues in the repository.
2. Open the Project settings, select the GitHub account under **GitHub Issues
   sync**, enter `owner/repository`, and enable sync.
3. Check the status and last sync time in the same panel. The backend polls
   about once a minute. Large imports continue across polls.

Relay imports existing open Issues and then new open Issues into Backlog.
It skips pull requests and Issues already in this Project. It copies the
title, body, labels and source link once. Later edits do not change the Task.

When a Task created by this binding reaches `done`, the backend closes its
Issue as completed. Review and cancellation do not close Issues. Relay never
reopens Issues or closes Issues for manual imports. Local Tasks never create
GitHub Issues or write back to GitHub. A failed GitHub request does not undo
Task completion. Temporary failures retry automatically.
If access is lost, reconnect the account and retry in Project settings.

Disable sync before changing the account or repository. This keeps existing
Tasks and permanently removes their write-back links. Re-enabling skips those
Tasks. Archived or disabled Projects do not run sync.

Operators should apply migration `20261212_0146` and run the backend with its
embedded services or the external worker. No public webhook is required.

## Manual Issue Import

To import issues:

1. Open Tasks or a Project's task board and select **Import GitHub issues**.
2. For a private repository, choose a connected **GitHub account**. Connect or
   reconnect an account in **Settings → Connections** if needed. Leave
   **Public repositories (no account)** selected for anonymous public reads.
3. Enter `owner/repository` or its GitHub URL.
4. Load issues, select the ones to import, and choose Import.

Relay validates Connection ownership and availability for both preview and
import, using the backend-held credential. It checks access to the selected
repository through GitHub. Credentials never reach the browser or Computer.
Changing the selected account requires loading a new preview. Imports create
ordinary Tasks; they do not grant those Tasks ongoing access to GitHub.
Raw access tokens are rejected. Anonymous reads still require public visibility.

The legacy Account GitHub App installation flow remains disabled. The
`RELAY_GITHUB_*` settings do not enable it and are ignored at startup. Its
connection and authorization callback endpoints answer
`501 github_connection_coming_soon` to a signed-in caller. Use the OAuth App
configuration in [Connections](connections.md) for the supported flow.

Existing database migrations and encrypted credential storage remain compatible.
The authenticated `DELETE /api/v1/account/github` endpoint still removes an
Account's previously saved connection and unfinished authorization state.
