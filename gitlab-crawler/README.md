# GitLab Crawler

Puts the projects of a GitLab group and its subgroups in the Shoehorn catalog and their READMEs in its search, and keeps them up to date. Needs Shoehorn 0.8.0.

- **Sync**, every 5 minutes: reads 25 projects at a time and carries on in the next run when time is up. A project that's gone from GitLab, or that the token can't see any more, is removed after a crawl that saw every page. One whose files GitLab fails to give, or doesn't let the token read, keeps what the catalog has and is on the list of skipped projects.
- **READMEs**: `README.md` in the root of the default branch. People find it in search and on the project's **Docs** tab, and an AI assistant can read it over MCP. When the file goes from GitLab, the next full crawl deletes the copy. A README over 256 KB isn't copied and is on the list of skipped projects. Shoehorn keeps 5,000 documents and 100 MB of text for an addon: the READMEs that don't fit are on that list too. The list has the first 100 of a crawl.
- **Large groups**: every crawl asks for the files and the README of every project, 25 projects in one request. An answer can be 1 MB, so a page with very long READMEs is read project by project too. When GitLab fails on such a request, that page is read project by project. Our test GitLab, with 294 small projects, takes one run of about 10 seconds. Send the webhook for a change that can't wait.
- **Routes**: `GET /progress` says how far the crawl is. `GET /skipped` lists the projects that couldn't be read or stored, and why.
- **Reads**: what people and AI assistants can ask it. `open-merge-requests` asks GitLab for the open merge requests that wait longest, up to 50, in the whole group or, once the first crawl is done, in one project of the catalog. `skipped-projects` lists up to 100 projects that couldn't be read or stored. Try `shoehorn addon read gitlab-crawler open-merge-requests`.
- **Webhook**: the event `project.changed` with `{"project": 12}` reads one project and its README again. A project the crawl hasn't met yet waits for the next crawl.

| In GitLab | In the catalog |
|---|---|
| Project number | ID, so a rename or a move keeps the entity |
| Full path | Name |
| Group | Owner. A group whose path is the slug of a Shoehorn team makes that team the owner |
| Archived | Lifecycle `deprecated` |
| `mkdocs.yml` or another docs site | Type `website` |
| `Dockerfile` | Type `service` |
| `go.mod`, `package.json` and the like | Type `library`, and a tag with the language |
| `README.md` | A document on the project's **Docs** tab |

## Settings

| Key | What |
|---|---|
| `gitlab_url` | The address, such as `https://gitlab.corp.internal` |
| `group_id` | The group's number, not its path |
| `gitlab_token` | Secret. A token with `read_api` from a user with the Reporter role in the group |

For another GitLab, change the host in `manifest.json` too, under `permissions.network` and in the `hosts` of `gitlab_token`. Shoehorn sends the token to that host only, and the addon's code never sees it. A GitLab on a private address also has to be in `ADDONS_PRIVATE_HOSTS`, and Shoehorn has to trust its certificate.

### Who can see the projects

Everyone who can sign in to Shoehorn can see the projects the token can read, private ones included, with their descriptions, and can read their READMEs. Everyone who may call addons can ask for the open merge requests. Shoehorn doesn't know who may see them in GitLab. Pick a group whose projects everyone may read about.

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
