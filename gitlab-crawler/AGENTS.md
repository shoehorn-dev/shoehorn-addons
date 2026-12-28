# Gitlab Crawler

A Shoehorn addon. Shoehorn runs `dist/addon.js` in a sandbox and calls the functions `src/index.ts` exports: `handleRoute` for requests to `/api/v1/addons/gitlab-crawler/...`, and `sync` on the schedule in `manifest.json`.

## Commands

- `npm install`: once, and after `package.json` changes.
- `npm run typecheck`: the type check. It knows the sandbox: an API it doesn't find isn't there when the addon runs.
- `npm test`: the tests in `src/*.test.ts`, on the SDK's stand-in for `ctx`.
- `npm run build`: writes `dist/addon.js`.
- `shoehorn addon dev`: rebuilds on every change until it is stopped.
- `shoehorn addon validate`: asks Shoehorn what publishing would answer, and changes nothing.
- `shoehorn addon publish`: sends `manifest.json` and the bundle to Shoehorn.

Run the type check and the tests before you call a change done.

## Read these before you write code

- `node_modules/@shoehorn-dev/addon-sdk/ADDON_GUIDE.md`: how an addon works, and the mistakes to avoid.
- `node_modules/@shoehorn-dev/addon-sdk/src/backend/types.ts`: every `ctx` call, with what it returns and what it throws.
- `node_modules/@shoehorn-dev/addon-sdk/src/backend/limits.ts`: every limit, and what happens at each.
- `node_modules/@shoehorn-dev/addon-sdk/manifest.schema.json`: every field of `manifest.json`.

## Rules that are easy to get wrong

- The sandbox is QuickJS, not Node and not a browser. There is no `fetch`, `process`, `require`, `Buffer`, `URL` or `crypto`. HTTP goes through `ctx.http.request`.
- `ctx` calls are synchronous. They return their result, not a promise.
- Every call runs the whole file again. A variable at the top of the file doesn't last: what has to last goes in `ctx.state`.
- Use `ctx` inside the handlers, never at the top of the file. The top-level code also runs when the addon loads, and there is no `ctx` then.
- A call works only when `manifest.json` allows it. `permissions.network` lists every URL and method `ctx.http` may use, and `permissions.shoehorn` the scopes for entities and secrets. Add the permission in the same change as the code that needs it.
- The id of an entity this addon writes starts with `gitlab-crawler:`.
- Settings come from `ctx.config.get(key)` and credentials from `ctx.secrets.get(key)`. Declare both under `addon.config` in the manifest. Never put a credential in code, in the manifest or in a test.
- A sync has a time limit (`LIMITS.syncSeconds`). When there is more to do than fits, save how far it got with `ctx.state` and go on in the next run.
- When the other system is down, return `{ success: false, message }` from `sync`. Don't throw: scheduled syncs that keep throwing switch the addon off.
- `dist/` is built. Don't edit it.
