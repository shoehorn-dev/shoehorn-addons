# Jira Sync

A Shoehorn addon that keeps one Jira project's issues in the catalog. It is also the addon to read next to your own: the Shoehorn SDK's repository has a copy of it as its example.

> Shoehorn 0.8.0 (the SDK preview) doesn't load addon UI, so the widget doesn't show there. The sync and the routes work.

**Tier**: scripted | **Runtime**: quickjs

## What it does

- **Sync**: every five minutes a run reads the project from Jira page by page and writes an entity for each issue. A project too large for one run is read over several: the run saves its place in `ctx.state` and the next one goes on from there. Change the site or the project in the settings and the next run starts over.
- **Large pages**: Shoehorn refuses an answer over 1 MB with the error code `RESPONSE_TOO_LARGE`, and a page of issues with long descriptions can be larger. Such a page is asked for again with half as many issues, and the size grows back with every page that works. A request that fails any other way ends the run, and the next run asks again.
- **Cleanup**: at the end of a pass over the project, entities whose issue is gone from Jira are deleted. A run can stop at any point of this without the next one deleting an entity whose issue is still in Jira. The cleanup goes through the entities this addon wrote (`ctx.entities.listMine`). When one run isn't enough, the next goes on where it stopped, and the next pass over Jira starts when the cleanup is through. A delete is one call, and a run has a limited number of calls (`LIMITS.entitiesPerMinute`): the issues of a project you switched away from disappear over several runs.
- **Lost access**: Jira answers a search with an empty list, and no error, when it doesn't accept the token or the account can't see the project. That can happen between two pages too. So before a pass counts as read to the end, the addon asks Jira for the account (`/rest/api/3/myself`) and for the project. The project alone isn't enough: a public project also answers without a valid token. If Jira refuses either one, the run removes nothing and ends as failed, with a message that says which. If Jira can't say (too many requests, or an error of its own), the next run reads the last page again and asks again.
- **An empty project**: if the account sees the project but no issues, and the catalog has issues from before, the run removes nothing and ends as failed. The widget keeps the issues it had. If the project really is empty, uninstall the addon to remove its entities.
- **A very large project**: the addon can compare 196,000 issues with the catalog. It writes the issues of a larger project too, but it can't tell which are gone: every pass ends as failed with a message that says so, and nothing is removed.
- **Failures**: when the fault is on Jira's side (settings missing, the token refused, Jira not answering), the run ends as failed with a message an admin can act on, and with the number of issues it had written by then. It doesn't throw, and a run that doesn't throw never counts toward switching the addon off. A request gets no more time than the run has left: a Jira that hangs is reported the same way.
- **Whose failure it is**: an error code means Jira's side only where the call was a request to Jira (`jiraFailure` in `src/index.ts`). The same code from `ctx.state` or `ctx.entities` is a bug in the addon, and it is thrown. `INTERNAL` is Shoehorn's own failure from any call: the run reports it, and the next run tries again.
- **Routes**: `GET /ping`, `GET /issues` (the 50 most recently updated issues, as the last sync that found any saved them) and `GET /config` (what is set, never the token).
- **Frontend**: a dashboard widget that shows the issues.

## Settings

Set them on the addon's page in Shoehorn's admin, or from the command line:

```bash
shoehorn addon config jira-sync --set jira_base_url=https://yourorg.atlassian.net --set jira_email=user@company.com --set jira_project=PROJ
shoehorn addon secret set jira-sync jira_api_token    # asks for the value, or reads it from standard input
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `jira_base_url` | text | yes | Such as `https://yourorg.atlassian.net` |
| `jira_email` | text | yes | The email of the Jira account |
| `jira_api_token` | secret | yes | That account's API token. Stored encrypted, and sent to `*.atlassian.net` only. The addon's code can't read it |
| `jira_project` | text | yes | The project's key, such as `PROJ` |

The manifest allows `GET` requests to `https://*.atlassian.net` and nothing else: the addon only reads from Jira. A Jira on another host needs that host in `permissions.network` and in the `hosts` of `jira_api_token`.

### Where the token goes

Shoehorn sends the token to `*.atlassian.net` only. Every Jira Cloud site is under that name, so whoever may change `jira_base_url` could send it to another site. To rule that out, put your own site in `hosts` in `manifest.json` before you publish.

### Who can see the issues

Everyone who can see your Shoehorn catalog can see the issues the sync brings in, with their descriptions and assignees. Shoehorn doesn't know who may see the project in Jira. Use a Jira account that sees only what everyone may read.

## Development

```bash
npm install
npm test             # the tests, on the SDK's stand-in for ctx
npm run typecheck
shoehorn addon dev   # rebuilds dist/ on every change, until Ctrl+C
npm run build        # dist/addon.js and dist/frontend.js
```

## Structure

```
src/
  index.ts                        # Backend: the sync and the routes
  index.test.ts                   # Its tests
  frontend.ts                     # Frontend: what the widget exports
  components/
    JiraIssuesWidget.ts           # The dashboard widget
    JiraIssuesWidget.test.ts
manifest.json                     # What the addon is and may do
esbuild.config.mjs                # Builds both bundles
```

## Publishing

```bash
shoehorn addon validate   # what publishing would answer, without publishing
shoehorn addon publish
```
