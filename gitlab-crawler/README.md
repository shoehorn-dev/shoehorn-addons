# GitLab Crawler

Puts the projects of a GitLab group and its subgroups in the Shoehorn catalog, and keeps them up to date. Needs Shoehorn 0.8.0.

- **Sync**, every 5 minutes: reads 25 projects at a time and carries on in the next run when time is up. A project that's gone from GitLab, or that the token can't see any more, is removed after a crawl that saw every page. One whose files GitLab fails to give, or doesn't let the token read, keeps what the catalog has and is on the list of skipped projects.
- **Large groups**: every crawl asks for the files of every project, 25 projects in one request. When GitLab fails on such a request, that page is read project by project. Our test GitLab, with 294 small projects, takes one run of about 10 seconds. Send the webhook for a change that can't wait.
- **Routes**: `GET /progress` says how far the crawl is. `GET /skipped` lists the projects that couldn't be read or stored, and why.
- **Webhook**: the event `project.changed` with `{"project": 12}` reads one project again. A project the crawl hasn't met yet waits for the next crawl.

| In GitLab | In the catalog |
|---|---|
| Project number | ID, so a rename or a move keeps the entity |
| Full path | Name |
| Group | Owner. A group whose path is the slug of a Shoehorn team makes that team the owner |
| Archived | Lifecycle `deprecated` |
| `mkdocs.yml` or another docs site | Type `website` |
| `Dockerfile` | Type `service` |
| `go.mod`, `package.json` and the like | Type `library`, and a tag with the language |

## Settings

| Key | What |
|---|---|
| `gitlab_url` | The address, such as `https://gitlab.corp.internal` |
| `group_id` | The group's number, not its path |
| `gitlab_token` | Secret. A token with `read_api` from a user with the Reporter role in the group |

For another GitLab, change the host in `manifest.json` too, under `permissions.network` and in the `hosts` of `gitlab_token`. Shoehorn sends the token to that host only, and the addon's code never sees it. A GitLab on a private address also has to be in `ADDONS_PRIVATE_HOSTS`, and Shoehorn has to trust its certificate.

### Who can see the projects

Everyone who can see your Shoehorn catalog can see the projects the token can read, private ones included, with their descriptions. Shoehorn doesn't know who may see them in GitLab. Pick a group whose projects everyone may know about.

## Try it on a local GitLab

Needs Docker, 6 GB of free memory and Shoehorn's own compose stack running.

```bash
npm install
node dev/setup.mjs   # starts GitLab, a few minutes the first time
node dev/seed.mjs    # 294 projects and a read-only token
```

`dev/shoehorn-api.compose.yml` has what Shoehorn's API needs to reach it. Passwords, tokens and certificates are in `dev/.local`, which git ignores.

```bash
npm test
npm run typecheck
npm run build
```
