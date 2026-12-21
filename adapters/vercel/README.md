# @takuhon/vercel

Read-only [Vercel](https://vercel.com/) adapter for [takuhon](https://github.com/takuhon-dev/takuhon).

It publishes a profile on Vercel by mounting the framework-agnostic public app
from [`@takuhon/api`](https://www.npmjs.com/package/@takuhon/api) on the Vercel
runtime: the server-rendered profile page (with embedded Schema.org JSON-LD),
the public read API, and the canonical `takuhon.json`. There is **no database,
admin UI, or auth** — you edit `takuhon.json` in Git, push, and Vercel
redeploys.

## What it serves

- `GET /` and `GET /<locale>/` — the server-rendered profile page with JSON-LD
- `GET /api/profile` · `GET /api/jsonld` · `GET /api/schema`
- `GET /takuhon.json` · `GET /.well-known/takuhon.json`
- `GET /health`

The same public privacy filter as every other surface is applied, so
`settings.publicVisibility` and the field-level controls behave identically to a
Cloudflare deployment.

### Not included (use the Cloudflare adapter for these)

Image uploads (`/assets/*`), the MCP endpoint (`/mcp`), and the activity badge /
sync (`/activity.svg`, cron) are Cloudflare-only. On Vercel, `GET /api/activity`
answers `404` and the discovery document omits `mcp`.

## Install

```bash
npm install @takuhon/vercel hono @hono/vercel
```

`hono` is a peer dependency: Hono 4.12.25 or later and Hono 5 both work, and
`@takuhon/vercel` builds its app with your copy. List `hono` in your own
`package.json` (the command above does), and install it yourself if your package
manager does not install peer dependencies (npm with `--legacy-peer-deps`, pnpm
with `auto-install-peers=false`). Hono 5 needs Node.js 22.12 or later.

Which `handle` to import depends on the Hono version:

| Hono                  | `handle` from                   |
| --------------------- | ------------------------------- |
| 4.12.25 to 4.13.8     | `hono/vercel`                   |
| 4.13.9 or a later 4.x | `hono/vercel` or `@hono/vercel` |
| 5.x                   | `@hono/vercel`                  |

### Upgrading from 1.4

Up to 1.4, `@takuhon/vercel` installed Hono 4 as its own dependency, and the
quick start imported `handle` from `hono/vercel`. From 1.5, `hono` is a peer
dependency. If your `package.json` does not list `hono` and your route imports
`hono/vercel`, a fresh install can pick Hono 5, which has no `hono/vercel`. Do
one of these:

- Keep Hono 4: run `npm install hono@^4.12.25` and keep `hono/vercel`.
- Move to Hono 5: run `npm install hono@^5 @hono/vercel` and import `handle`
  from `@hono/vercel` (Node.js 22.12 or later).

## Quick start (Next.js App Router)

Add a catch-all route that mounts the app, and bundle your `takuhon.json`:

```ts
// app/[[...route]]/route.ts
import { createTakuhonVercelApp, BundledTakuhonStorage } from '@takuhon/vercel';
import { handle } from '@hono/vercel';
import profile from '../../takuhon.json';

const app = createTakuhonVercelApp({ storage: new BundledTakuhonStorage(profile) });

export const GET = handle(app);
```

```json
// vercel.json
{ "framework": "nextjs" }
```

That's it — `vercel deploy` publishes the profile. To change it, edit
`takuhon.json`, commit, and push.

## Data source

The canonical `takuhon.json` can come from two places:

- **Bundled (default).** Import the file and pass it to `BundledTakuhonStorage`,
  as above. The document is validated once at startup, so an invalid profile
  fails fast.
- **Fetched from a URL.** Set `TAKUHON_DATA_URL` and use `UrlTakuhonStorage`; the
  profile is fetched once per serverless instance and cached.

```ts
import { createTakuhonVercelApp, UrlTakuhonStorage } from '@takuhon/vercel';
import { handle } from '@hono/vercel';

const app = createTakuhonVercelApp({
  storage: new UrlTakuhonStorage(process.env.TAKUHON_DATA_URL!),
});

export const GET = handle(app);
```

## API

- `createTakuhonVercelApp({ storage, fallback? })` — returns a [Hono](https://hono.dev/)
  app to mount with `@hono/vercel`'s `handle`.
- `BundledTakuhonStorage(profile)` — read-only storage over an in-memory profile.
- `UrlTakuhonStorage(url, { fetch? })` — read-only storage fetched once from `url`.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
