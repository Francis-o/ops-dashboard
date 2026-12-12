# ops-dashboard: one image for dev, staging and prod

**Goal:** fix a Vite + React app so that **one image, built once**, runs correctly in dev, staging and production. That means an image under **60 MB**, running as non-root, and a cold CI build under **4 minutes**.

**Tools:** VS Code for the code, terminal and Docker; Google Sheets for timings; VS Code Markdown preview (`Ctrl/Cmd+Shift+V`) for this guide.

---

## 0. Map and setup

### 0.1 What depends on what

```
STARTER (broken)                               FIXED
────────────────                               ─────
index.html                                     index.html
 └─ src/main.jsx                                ├─ /config.js  ◄── generated at container start from
     └─ src/App.jsx                             │                 API_URL / APP_ENV (public/config.js locally)
         ├─ components/Header.jsx               └─ src/main.jsx
         ├─ components/ServiceList.jsx              └─ src/App.jsx
         │   └─ components/ServiceCard.jsx              ├─ src/config.js  ◄── reads window.__APP_CONFIG__
         │       └─ components/StatusBadge.jsx          ├─ api/client.js ──► config.js
         ├─ api/client.js ── import.meta.env ◄── .env   ├─ components/ErrorBoundary.jsx (new)
         │                   (inlined at build/serve)   │   └─ lazy components/ReportPanel.jsx
         └─ lazy components/ReportPanel.jsx             │        └─ ./StatusBadge  (case fixed)
              └─ './statusBadge'  ✗ wrong case          └─ Header / ServiceList / ServiceCard (unchanged)

Dockerfile (node:20, dev server, root)          Dockerfile.{node,nginx,busybox} → chosen one copied to Dockerfile
.github/workflows/ci.yml (no cache, no build)   ci.yml (buildx + GHA cache, smoke test, push to GHCR)
                                                bench/*.sh → bench/*.csv → Google Sheets
                                                validate/compose.yml + validate/check.mjs
```

### 0.2 Prerequisites

Run these and check the versions before you start:

```bash
docker version --format '{{.Server.Version}}'   # 24+; BuildKit is the default builder
docker buildx version
node -v                                          # 20.19+ or 22.12+ (Vite 8 requirement)
git --version
gh --version && gh auth status                   # GitHub CLI, used in step 4
jq --version                                     # used by bench/ci-times.sh
```

VS Code extensions: **Docker** (ms-azuretools.vscode-docker, or "Container Tools", its newer name) and **GitHub Actions** (github.vscode-github-actions).

### 0.3 Put the starter on GitHub (CI needs it)

```bash
unzip ops-dashboard-starter.zip && cd ops-dashboard
git init -b main && git add -A && git commit -m "brownfield starter"
gh repo create ops-dashboard --private --source . --push
code .
```

### 0.4 Google Sheet

Create one spreadsheet named `ops-dashboard timings` with three tabs. Each tab gets its data from a CSV that the scripts write. Use **File → Import → Upload → "Append to current sheet"**, or paste the rows and use **Data → Split text to columns**.

| Tab | Source file | Header row |
|---|---|---|
| `images` | `bench/images.csv` | `timestamp,candidate,cold_build_s,warm_build_s,size_mb,uid,config_ok,fails_without_env` |
| `ci` | `bench/ci.csv` | `run_id,event,title,job_s,build_step_s,smoke_s,push_s` |
| `validation` | output of `validate/check.mjs` | `env,expected_api,called_api,rendered,page_errors,result` |

Add pass/fail columns next to the data:

- `images`, column I: `=IF(AND(E2<60, F2<>"0", G2="yes", H2="yes"), "PASS", "FAIL")`
- `ci`, column H: `=IF(D2<240, "PASS", "FAIL")` (240 s = 4 min)

---

## 1. Reproduce and diagnose

The goal here is to prove the image *looks* healthy while it *behaves* wrongly, and to find the cause in evidence rather than by reading code.

### 1.1 Build it, size it, run it

```bash
docker build -t ops-dashboard:brownfield .
docker image ls ops-dashboard:brownfield          # SIZE column: expect > 1 GB
docker history --no-trunc --format '{{.Size}}\t{{.CreatedBy}}' ops-dashboard:brownfield | head -8
```

`docker history` shows where the weight comes from. The `node:20` base image is Debian with a full toolchain, and the `npm install` layer adds every devDependency. Because there is no `.dockerignore`, `COPY . .` also copies your local `node_modules/` and `.git/` into the image.

Run it alongside the mock API, which stands in for the real API:

```bash
# terminal 1 (VS Code: Terminal → Split)
npm install && npm run mock-api              # http://localhost:4000, reports env "local"

# terminal 2
docker run --rm --name brown -p 5173:5173 ops-dashboard:brownfield
```

Now collect the "looks healthy" evidence:

```bash
curl -s -o /dev/null -w '%{http_code}\n' localhost:5173/        # 200
docker ps --filter name=brown --format '{{.Status}}'            # Up ...
docker exec brown id                                            # uid=0(root)  ← finding
docker exec brown ps -o args | grep -m1 vite                    # the Vite *dev* server ← finding
```

Every health check passes. A load balancer would call this container healthy.

### 1.2 Look at it in the browser

Open `http://localhost:5173`, then open DevTools (`F12`). In **Network**, tick *Disable cache* and reload. In **Console**, tick *Preserve log*.

This is what you should see. I checked it in headless Chrome against this exact repo with Vite 8.4 and React 19.3:

| Where | What you see | What it means |
|---|---|---|
| Page | "Loading…" flashes, then a **blank white page** (`#root` empty) | React unmounted the whole tree after an uncaught error |
| Network | `GET http://localhost:4000/api/services` → 200 (twice, because StrictMode runs effects twice in dev) | The app calls a **hard-coded localhost API**. On a real staging or prod host, that is the user's own machine: wrong API |
| Network | `GET /src/components/ReportPanel.jsx` → **500** | The server can't transform that module |
| Console | `Failed to resolve import "./statusBadge" from "src/components/ReportPanel.jsx". Does the file exist?` | Root cause #1: wrong letter case |
| Console | `Failed to fetch dynamically imported module …ReportPanel.jsx` then React's *"Consider adding an error boundary"* | The lazy import rejected, no boundary caught it, and the root unmounted |
| Console | a 404 for `/favicon.ico` | Noise. Ignore it |

**Why there's no red error overlay:** `vite.config.js` sets `hmr: { overlay: false }`. Someone turned off the one loud signal the dev server has.

**Why it "worked on my machine":** macOS (APFS) and Windows (NTFS) are case-insensitive by default, so `./statusBadge` finds `StatusBadge.jsx` there. Linux, which is what containers and CI run, is case-sensitive.

### 1.3 Read the failing and the "built" JS straight from the server

In dev mode, the JS the browser receives is Vite's transformed output:

```bash
curl -s localhost:5173/src/components/ReportPanel.jsx | grep -o 'Failed to resolve import[^<]*' | head -1
curl -s localhost:5173/src/api/client.js | head -2
```

The second command prints a line like this:

```
import.meta.env = {"BASE_URL": "/", ..., "VITE_API_URL": "http://localhost:4000", "VITE_APP_ENV": "development"};
```

`import.meta.env` is not read at runtime. Vite **inlines it as a literal** when it serves or builds a file. Root cause #2.

### 1.4 Prove the production build is broken, and that it bakes the URL

The image never runs `vite build`, so nobody has seen this fail. Run it inside the brownfield image (this doesn't touch your repo):

```bash
docker run --rm ops-dashboard:brownfield npx vite build
# → [UNRESOLVED_IMPORT] Could not resolve './statusBadge' in src/components/ReportPanel.jsx   (exit 1)
```

Now fix the case *inside a throwaway container* and grep the real bundle:

```bash
docker run --rm ops-dashboard:brownfield sh -c \
  "sed -i 's#./statusBadge#./StatusBadge#' src/components/ReportPanel.jsx \
   && npx vite build >/dev/null && grep -o 'http://localhost:4000' dist/assets/*.js"
# → dist/assets/index-XXXX.js:http://localhost:4000

docker run --rm -e VITE_API_URL=https://api.prod.example ops-dashboard:brownfield sh -c \
  "sed -i 's#./statusBadge#./StatusBadge#' src/components/ReportPanel.jsx \
   && npx vite build >/dev/null && grep -o 'https://api.prod.example' dist/assets/*.js"
# → the prod URL is now inside the bundle
```

So with a static build, **every environment needs its own build**, and that breaks "build once, promote the same image".

### 1.5 The trap that hides this

```bash
docker rm -f brown
docker run --rm -p 5173:5173 -e VITE_API_URL=http://localhost:4999 ops-dashboard:brownfield
```

Reload and look at the Network tab: the call now goes to `:4999`. **The dev server re-reads `VITE_*` from the process environment at startup** (those take priority over `.env`), so `-e` *appears* to configure it at runtime. That only works because production is running a dev server. Once you serve a real build, the same `-e` silently does nothing.

### 1.6 Why CI was green

`ci.yml` runs `npm install` and `docker build`. Neither one runs `vite build`, so the Linux case error is never hit. CI also has no layer cache and builds a 1 GB image from scratch every time.

### 1.7 Findings (log these in the sheet or your notes)

| # | Defect | Evidence | Fix in |
|---|---|---|---|
| 1 | `./statusBadge` wrong case | 500 on `ReportPanel.jsx`, build error | Step 2 |
| 2 | API URL inlined via `import.meta.env` + committed `.env` | `curl …/client.js`, grep of `dist/` | Step 2 |
| 3 | No error boundary, so one bad chunk blanks the app | Blank `#root`, React console warning | Step 2 |
| 4 | Overlay disabled | `vite.config.js` | Step 2 |
| 5 | Prod serves the Vite dev server | `ps` in the container | Step 3 |
| 6 | Image > 1 GB, no `.dockerignore`, no lockfile | `docker image ls`, `docker history` | Step 3 |
| 7 | Runs as root | `docker exec brown id` | Step 3 |
| 8 | CI never builds the bundle and has no cache | `ci.yml` | Step 4 |

Stop the container (`Ctrl+C`). Commit nothing yet.

```bash
git checkout -b fix/runtime-config
```

---

## 2. Fix the app config

**Design.** The bundle must not contain anything environment-specific. The environment arrives at runtime through a tiny classic script, `/config.js`, which sets `window.__APP_CONFIG__`. `index.html` loads it *before* the app bundle. Locally, Vite serves `public/config.js`. In a container, the server generates `/config.js` from the env vars `API_URL` and `APP_ENV` when it starts. Same bundle bytes, different config.

### 2.1 Fix the case-sensitive import

`src/components/ReportPanel.jsx`, line 1. Change

```js
import StatusBadge from './statusBadge';
```

to

```js
import StatusBadge from './StatusBadge';
```

If a *file name* is ever the thing with the wrong case, rename it through git, or a case-insensitive filesystem will hide the rename: `git mv -f src/components/statusbadge.jsx src/components/StatusBadge.jsx`. Also check that `git config core.ignorecase` is `true` on macOS/Windows. Git then won't notice case-only renames by itself, which is exactly why you use `git mv`.

### 2.2 Delete the committed env file

```bash
git rm .env
```

Nothing should feed `import.meta.env.VITE_*` any more. If an env file comes back by accident, `.dockerignore` (step 3) keeps it out of the image.

### 2.3 `public/config.js` (new): the local-dev config

```js
// Local-dev runtime config. In containers this path is generated at startup from env vars
// and this file is never what the browser receives.
window.__APP_CONFIG__ = {
  API_URL: 'http://localhost:4000',
  APP_ENV: 'local',
};
```

- Vite copies everything in `public/` as-is: no hashing and no bundling. So in dev, `/config.js` is this file, and `npm run dev` + `npm run mock-api` works exactly as before.
- It does end up in `dist/`. That's harmless: nginx answers `/config.js` from its own rule (an exact-match `location` beats file lookup), and the busybox and Node candidates overwrite the file when they start.

### 2.4 `index.html`: load config before the app

Add one line above the module script:

```html
    <div id="root"></div>
    <script src="/config.js"></script>
    <script type="module" src="/src/main.jsx"></script>
```

- A classic `<script src>` without `type="module"` is **blocking and runs in document order**, and module scripts are deferred. So `window.__APP_CONFIG__` exists before any app code runs.
- Vite leaves non-module scripts alone. They are not bundled or hashed, so the URL stays `/config.js` in production.
- In `dist/index.html`, Vite **moves the bundle's `<script type="module">` into `<head>`** and leaves `config.js` in `<body>`. The order is still correct: module scripts are deferred until parsing finishes, and the classic `config.js` script runs *during* parsing. Don't "fix" this by adding `async` or `defer` to the config tag, because either one breaks the guarantee.

### 2.5 `src/config.js` (new): the single source of truth

```js
const runtime = window.__APP_CONFIG__;

if (!runtime || !runtime.API_URL) {
  throw new Error('Runtime config missing: /config.js did not define window.__APP_CONFIG__.API_URL');
}

export const config = Object.freeze({
  apiUrl: runtime.API_URL.replace(/\/+$/, ''),
  appEnv: runtime.APP_ENV ?? 'unknown',
});
```

Line by line:

- `const runtime = window.__APP_CONFIG__;` reads what `/config.js` set. It is read **once, at module evaluation**, so every importer sees the same value.
- The `if (...) throw` makes a missing config fail with a message that names the cause, not with requests to `undefined/api/services`. (I tested it: with an empty `config.js`, the console shows exactly this error.) In containers, the entrypoint check in step 3 stops this from ever reaching a browser.
- `.replace(/\/+$/, '')` strips trailing slashes, so `https://api.x/` and `https://api.x` both produce `https://api.x/api/services`.
- `Object.freeze` stops any component from mutating config at runtime.
- There is **deliberately no fallback** to `import.meta.env.VITE_API_URL`. A fallback would quietly reintroduce build-time baking whenever someone sets that variable in CI.

### 2.6 `src/api/client.js`: use it

```js
import { config } from '../config';

export async function fetchServices() {
  const res = await fetch(`${config.apiUrl}/api/services`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
```

Only the first line and the URL change. The client no longer knows how config arrives, only that `config.apiUrl` exists.

### 2.7 `src/components/ErrorBoundary.jsx` (new): no more whole-app blank pages

```jsx
import { Component } from 'react';

export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('UI section failed:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return <p className="error">This section failed to load: {this.state.error.message}</p>;
    }
    return this.props.children;
  }
}
```

- React has no hook equivalent for error boundaries, so this is a class component.
- `getDerivedStateFromError` runs during render when a child throws, including when a `lazy()` import rejects. It stores the error, and the next render shows the fallback *for this section only*.
- `componentDidCatch` runs after commit, for logging. This is where you would report the error to Sentry or similar.
- In production, a chunk can still fail to load (a deploy swaps the hashes under a user with an old tab open). With the boundary, the rest of the dashboard keeps working.

### 2.8 `src/App.jsx`: wire config and the boundary in

Three edits:

```jsx
// imports: add these two lines under the existing imports
import ErrorBoundary from './components/ErrorBoundary';
import { config } from './config';
```

```jsx
// Header: was env={import.meta.env.VITE_APP_ENV}
<Header env={config.appEnv} source={data?.env} />
```

```jsx
// wrap the lazy section
<ErrorBoundary>
  <Suspense fallback={<p>Loading report…</p>}>
    <ReportPanel services={data?.services ?? []} />
  </Suspense>
</ErrorBoundary>
```

The boundary goes *outside* `Suspense`. Suspense handles "still loading", the boundary handles "failed to load".

`src/components/Header.jsx`, line 5: change the label `build env: {env}` to `runtime env: {env}`. It no longer comes from the build.

### 2.9 `vite.config.js`: turn the overlay back on

Delete these two lines:

```js
    // overlay kept popping up behind the ingress, turned it off
    hmr: { overlay: false },
```

The dev server will never run behind an ingress again (step 3), so the original reason for disabling the overlay no longer applies.

### 2.10 Lockfile, build and prove the bundle is environment-neutral

```bash
rm -rf node_modules && npm install          # creates package-lock.json: commit it
npm run build                               # must succeed on Linux/CI now

# 1) no API URL anywhere in the bundle
grep -rl 'localhost:4000' dist/assets && echo "STILL BAKED" || echo "clean"

# 2) identical bytes with and without VITE_* vars set
(cd dist && find . -type f ! -name config.js -exec sha256sum {} + | sort -k2) > /tmp/a.sha
VITE_API_URL=https://should-not-appear.example npm run build >/dev/null
(cd dist && find . -type f ! -name config.js -exec sha256sum {} + | sort -k2) > /tmp/b.sha
diff /tmp/a.sha /tmp/b.sha && echo "IDENTICAL → environment-neutral"
```

(On macOS, use `shasum -a 256` instead of `sha256sum`.) I ran both checks on the fixed code: `clean` and `IDENTICAL`.

Local dev should work as before: `npm run mock-api` + `npm run dev`. The header shows `runtime env: local` and `api env: local`, and the incidents panel renders.

```bash
git add -A && git commit -m "Runtime config via /config.js, fix import case, error boundary, re-enable overlay"
```

---

## 3. Rebuild the image: three candidates, measured

All three candidates share an **identical build stage**. They differ only in the runtime stage, so the timings compare servers, not builds.

### 3.1 `.dockerignore` (new)

```
node_modules
dist
.git
.github
.vscode
.env
.env.*
*.md
mock-api
validate
bench
Dockerfile*
```

- `node_modules` and `dist` are host artifacts. The image builds its own, on Linux, from the lockfile.
- `.env*` keeps stray env files out of the build context, so there's nothing for Vite to inline.
- `Dockerfile*`, `bench` and `validate` mean that editing a Dockerfile or a bench script doesn't change the context, so it doesn't bust the cache for `COPY` layers.

### 3.2 Shared build stage (top of every candidate)

```dockerfile
# syntax=docker/dockerfile:1

# ---------- build stage (identical in all three candidates) ----------
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY index.html vite.config.js ./
COPY public ./public
COPY src ./src
RUN npm run build
```

- `# syntax=docker/dockerfile:1` pins the current Dockerfile frontend, which gives you `--mount=type=cache` and `COPY --chmod`.
- `node:24-alpine`: Node 20 (the starter's base) reached end-of-life in April 2026. 24 is an LTS line, and alpine keeps the builder small. The builder isn't shipped anyway.
- **Copying only the manifests first** is the core caching move. The `npm ci` layer is only invalidated when `package.json` or `package-lock.json` change, so editing a component reuses it.
- `npm ci` installs exactly what the lockfile says and fails if the lockfile and `package.json` disagree. That makes builds reproducible.
- `--mount=type=cache,target=/root/.npm` keeps npm's download cache between local builds without putting it in a layer. (GitHub's cache backend doesn't persist cache mounts. In CI, the layer cache does that job.)
- Copying only `index.html`, `vite.config.js`, `public` and `src` means anything else in the repo can't invalidate the build.
- `RUN npm run build` runs on Linux, so **a wrong-case import now fails the image build**. Defect #1 can't ship again.

### 3.3 Candidate A: `Dockerfile.node` (Node + `serve`)

Shared build stage, then:

```dockerfile
# ---------- candidate A: Node runtime + `serve` ----------
FROM node:24-alpine AS runtime
RUN npm install -g serve@14 --no-audit --no-fund && npm cache clean --force
WORKDIR /app
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chmod=0755 docker/write-config.sh /usr/local/bin/write-config.sh
USER node
EXPOSE 8080
ENTRYPOINT ["write-config.sh", "/app/dist/config.js"]
CMD ["serve", "-s", "dist", "-l", "8080", "--no-clipboard"]
```

- `FROM node:24-alpine`: the whole Node runtime ships just to serve static files. This is the "what most people do first" baseline. The base alone is well over 60 MB, so expect it to **fail the size budget**.
- `--chown=node:node`: the `node` user (uid 1000) must own `dist/` because the entrypoint writes `config.js` into it. The catch is that the webroot is writable at runtime.
- `USER node` drops root. Port 8080 is above 1024, so no root is needed to bind it.
- `ENTRYPOINT` + `CMD`: the entrypoint writes the config and then `exec`s the CMD, so `serve` becomes PID 1 and gets `SIGTERM` directly.
- `serve -s` is SPA mode (unknown paths fall back to `index.html`). Caching headers stay at serve's defaults.

### 3.4 `docker/write-config.sh` (used by candidates A and C)

```sh
#!/bin/sh
# Usage: write-config.sh <target-file> <command...>
# Writes the runtime config from env vars, then execs the real server.
set -eu

target="$1"
shift

: "${API_URL:?API_URL is required, e.g. https://api.staging.example.com}"
: "${APP_ENV:?APP_ENV is required, e.g. dev | staging | production}"

case "$API_URL" in
  http://*|https://*) ;;
  *) echo "write-config: API_URL must start with http:// or https://" >&2; exit 1 ;;
esac

case "$API_URL$APP_ENV" in
  *[\"\'\\\<\>]*) echo "write-config: API_URL/APP_ENV must not contain quotes, backslashes or < >" >&2; exit 1 ;;
esac

printf 'window.__APP_CONFIG__ = {"API_URL":"%s","APP_ENV":"%s"};\n' "$API_URL" "$APP_ENV" > "$target"
echo "write-config: APP_ENV=$APP_ENV API_URL=$API_URL -> $target"

exec "$@"
```

- `#!/bin/sh` + POSIX syntax only, so it runs on alpine's ash and busybox sh. No bash in these images.
- `set -eu`: exit on any error and on any unset variable.
- `target="$1"; shift`: the first argument is where to write. After `shift`, `"$@"` is the server command from `CMD`.
- `: "${API_URL:?…}"`: the `:` builtin does nothing, but the `${VAR:?msg}` expansion aborts with `msg` if the variable is unset or empty. **This is the fail-fast.** A container with no env refuses to start instead of serving a wrong API.
- First `case`: the URL must be http(s).
- Second `case`: rejects characters that would break out of the JS string, because the values are pasted into JavaScript. This is input validation for a script that writes code.
- `printf '%s'` writes the values literally. `printf` doesn't interpret `%s` arguments, unlike `echo -e`.
- `exec "$@"` replaces the shell with the server (PID 1, correct signal handling).

I tested it under `sh`: a good URL writes the file, and a quote, an `ftp://` URL or a missing `API_URL` each exit non-zero with their message.

### 3.5 Candidate B: `Dockerfile.nginx` (nginx-unprivileged)

Shared build stage, then:

```dockerfile
# ---------- candidate B: nginx-unprivileged (runs as uid 101) ----------
FROM nginxinc/nginx-unprivileged:stable-alpine AS runtime
ENV NGINX_ENVSUBST_FILTER="^(API_URL|APP_ENV)$"
COPY --chmod=0755 docker/nginx/05-check-env.sh /docker-entrypoint.d/05-check-env.sh
COPY docker/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
```

- `nginxinc/nginx-unprivileged` is the official nginx image rebuilt to **run as uid 101** and listen on 8080. You don't need a `USER` line: it's already non-root.
- The image's entrypoint runs every executable `*.sh` in `/docker-entrypoint.d/` in name order, then starts nginx. One of its own scripts, `20-envsubst-on-templates.sh`, renders `/etc/nginx/templates/*.template` into `/etc/nginx/conf.d/` with `envsubst`.
- `NGINX_ENVSUBST_FILTER` limits substitution to **only** `API_URL` and `APP_ENV`. Nothing else in the environment can leak into the config, and nginx's own `$uri` is never touched.
- `05-check-env.sh` sorts before `20-…`, so validation runs before rendering. If it fails, the entrypoint (which runs with `set -e`) exits and the container stops.
- `COPY --from=build …/html` is owned by root and **read-only to nginx**. Unlike A and C, the webroot isn't writable, because config is served from nginx config, not from a file.
- No CMD needed: the base image's `nginx -g 'daemon off;'` is kept.
- **Pin it** after the first pull: `docker inspect --format '{{index .RepoDigests 0}}' nginxinc/nginx-unprivileged:stable-alpine`, then use `FROM nginxinc/nginx-unprivileged:stable-alpine@sha256:…`. Do the same for `node:24-alpine`. Floating tags make "cold build" timings drift.

`docker/nginx/05-check-env.sh`:

```sh
#!/bin/sh
# Runs before the image's 20-envsubst-on-templates.sh (scripts run in name order).
# A non-zero exit here stops the container: no silent fallback to a wrong API.
set -eu

: "${API_URL:?API_URL is required, e.g. https://api.staging.example.com}"
: "${APP_ENV:?APP_ENV is required, e.g. dev | staging | production}"

case "$API_URL" in
  http://*|https://*) ;;
  *) echo "05-check-env: API_URL must start with http:// or https://" >&2; exit 1 ;;
esac

case "$API_URL$APP_ENV" in
  *[\"\'\\\<\>\;\$]*) echo "05-check-env: API_URL/APP_ENV contain a forbidden character" >&2; exit 1 ;;
esac

echo "05-check-env: APP_ENV=$APP_ENV API_URL=$API_URL"
```

This is the same logic as `write-config.sh`, plus it also rejects `;` and `$`. The values land inside an *nginx config* string, where `;` ends a directive and `$` starts an nginx variable.

`docker/nginx/default.conf.template`:

```nginx
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;

    gzip on;
    gzip_types application/javascript text/css application/json image/svg+xml;

    # Runtime config: rendered from env vars at container start, never cached.
    location = /config.js {
        default_type application/javascript;
        add_header Cache-Control "no-store" always;
        return 200 'window.__APP_CONFIG__ = {"API_URL":"${API_URL}","APP_ENV":"${APP_ENV}"};';
    }

    # Hashed bundles: safe to cache forever.
    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }

    # index.html and SPA routes: always revalidate so new deploys are picked up.
    location / {
        add_header Cache-Control "no-cache" always;
        try_files $uri $uri/ /index.html;
    }
}
```

- `listen 8080`: an unprivileged port. Root isn't needed.
- `gzip on` + `gzip_types`: the 220 kB JS bundle goes over the wire at about 70 kB.
- `location = /config.js`: `=` is an exact match, which nginx checks before prefix locations. **`return 200 '…'` answers from memory**, using the text envsubst rendered at start-up. No file is written, and the webroot stays read-only.
- `Cache-Control: no-store` on config: if a browser or CDN cached `config.js`, promoting an image or changing env would show stale config, which is a new version of the original bug.
- `/assets/`: Vite puts a content hash in these file names, so `immutable` with a one-year max-age is safe.
- `location /` with `no-cache` and `try_files … /index.html`: index.html always revalidates, so users pick up new asset hashes after a deploy. Unknown paths fall back to the SPA.
- `always` on `add_header` also sends the header on error responses.

### 3.6 Candidate C: `Dockerfile.busybox` (busybox httpd)

Shared build stage, then:

```dockerfile
# ---------- candidate C: busybox httpd (tiny, few features) ----------
FROM busybox:1.37-musl AS runtime
COPY --from=build --chown=65534:65534 /app/dist /www
COPY --chmod=0755 docker/write-config.sh /write-config.sh
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["/write-config.sh", "/www/config.js"]
CMD ["httpd", "-f", "-v", "-p", "8080", "-h", "/www"]
```

- The busybox base is a few MB and includes `sh` (needed for `write-config.sh`) and an `httpd` applet.
- `65534` is `nobody`. `--chown` gives it the webroot so the entrypoint can write `config.js`. As with A, the webroot is writable.
- `httpd -f` runs in the foreground, `-v` logs requests, `-p 8080` sets the port, `-h /www` sets the document root.
- What you give up: **no SPA fallback** (fine for this app, which has no client routes), **no cache headers** (so `config.js` *could* be cached by a proxy), no gzip and no HTTP/2. It's tiny, but you take on the risk that comes with that.

Before you measure, check that the `.js` MIME type is right: `curl -sI localhost:18080/assets/<file>.js | grep -i content-type` should say `javascript`. Module scripts are rejected under any other type.

### 3.7 Measure all three

The script is `bench/measure-image.sh`. For each candidate, it:

1. prunes the build cache and times `docker build --no-cache` (**cold**);
2. appends a comment to `src/main.jsx`, times a rebuild (**warm**: only the layers from `COPY src` on rebuild), then restores the file;
3. reads the image size;
4. runs the container with `API_URL`/`APP_ENV`, records `id -u`, and checks `/config.js` contains the URL;
5. starts it *without* env and expects a non-zero exit (**fail-fast**);
6. appends one CSV row to `bench/images.csv`.

```bash
git add -A && git commit -m "Dockerfile candidates, entrypoint checks, bench scripts"   # warm step restores via git
for c in node nginx busybox; do bench/measure-image.sh "$c"; done
cat bench/images.csv
```

Import `bench/images.csv` into the `images` tab. Run the loop **3 times** and compare medians. A single cold build is noisy because pulling base images dominates it.

Some notes on what you'll see:

- Cold build here is "no BuildKit cache". Base images stay in the local image store after the first run. To include the pull in the timing, run `docker rmi node:24-alpine nginxinc/nginx-unprivileged:stable-alpine busybox:1.37-musl` first.
- **Size measure:** `.Size` from `docker image inspect` is the uncompressed size, the same thing `docker image ls` shows with the classic store. With the **containerd image store** (the default on new Docker Desktop/Engine installs), `docker image ls` shows both "disk usage" and "content size". Pick one and use it for all three candidates. Registry (compressed) size is smaller still.
- What to expect, roughly (measure it, don't trust me): A comes in over 100 MB, B around 50 MB, C a few MB. If B lands over 60 MB on your measure, try `nginxinc/nginx-unprivileged:stable-alpine-slim`, and first check that it still has envsubst: `docker run --rm --entrypoint sh nginxinc/nginx-unprivileged:stable-alpine-slim -c 'command -v envsubst'`.

### 3.8 Choose

Score it in the sheet. My recommendation, which your numbers should confirm or overturn: **B (nginx-unprivileged)**. It should be under 60 MB, non-root by default, with a read-only webroot, config that can't be cached, correct cache headers and SPA fallback. C is smaller but gives up correctness features (cache control on `config.js` especially). A fails the size budget.

```bash
cp Dockerfile.nginx Dockerfile
git add -A && git commit -m "Use nginx-unprivileged runtime"
```

---

## 4. Optimize CI

### 4.1 `.github/workflows/ci.yml` (replace the whole file)

```yaml
name: ci

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
    inputs:
      cold:
        description: "Cold run: ignore every cache (for timing)"
        type: boolean
        default: false

permissions:
  contents: read
  packages: write

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  image:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v5

      - name: Image name (GHCR needs lowercase)
        run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_ENV"

      - uses: docker/setup-buildx-action@v3

      - name: Build and load for smoke test
        uses: docker/build-push-action@v6
        with:
          context: .
          file: Dockerfile
          load: true
          tags: ops-dashboard:ci
          no-cache: ${{ inputs.cold == true }}
          cache-from: ${{ inputs.cold != true && 'type=gha,scope=ops-dashboard' || '' }}
          cache-to: type=gha,mode=max,scope=ops-dashboard

      - name: Smoke test (non-root, runtime config, fail-fast)
        run: |
          set -euo pipefail
          docker image ls ops-dashboard:ci
          docker run -d --name smoke -p 8080:8080 \
            -e API_URL=https://api.ci.example -e APP_ENV=ci ops-dashboard:ci
          for i in $(seq 1 30); do curl -fs localhost:8080/ >/dev/null && break; sleep 0.5; done
          curl -fsS localhost:8080/config.js | tee /dev/stderr \
            | grep -q '"API_URL":"https://api.ci.example"'
          uid="$(docker exec smoke id -u)"; echo "uid=$uid"; test "$uid" != "0"
          curl -fsS localhost:8080/ | grep -q '<script src="/config.js"></script>'
          docker rm -f smoke
          set +e
          timeout 20 docker run --rm ops-dashboard:ci; rc=$?
          set -e
          echo "start without API_URL -> rc=$rc"
          test "$rc" -ne 0 && test "$rc" -ne 124

      - name: Log in to GHCR
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Push the same build (fully cached)
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: docker/build-push-action@v6
        with:
          context: .
          file: Dockerfile
          push: true
          tags: ${{ env.IMAGE }}:${{ github.sha }}
          cache-from: type=gha,scope=ops-dashboard
```

Block by block:

- **`workflow_dispatch` with `cold`** gives you a button (and `gh workflow run`) to force a cold build for timing without editing the file.
- **`permissions`**: `packages: write` lets `GITHUB_TOKEN` push to GHCR. Everything else stays read-only.
- **`concurrency`** cancels a superseded run on the same branch. Without it, you pay for runs nobody reads.
- **No `setup-node` / `npm ci` on the host.** The Docker build stage already runs `npm ci` and `vite build` on Linux. Doing it twice was the biggest avoidable cost in the obvious design. The Linux build inside Docker is also what catches case errors now.
- **`${GITHUB_REPOSITORY,,}`** is bash lower-casing. GHCR rejects upper-case repository names.
- **`setup-buildx-action`** creates a BuildKit builder. The default `docker` driver can't export cache to GitHub's cache service, and buildx can.
- **Build step:**
  - `load: true` puts the image into the runner's Docker so the smoke test can run it.
  - `cache-to: type=gha,mode=max`: `mode=max` exports **every stage's layers, including the build stage** (`npm ci` and `vite build`). `mode=min` would export only the final image's layers, which are exactly the ones you don't need cached. The `npm ci` layer is the expensive one.
  - `scope=ops-dashboard` names the cache entry, so another image in the same repo can't evict or collide with it.
  - `cache-from` resolves to empty on a cold run, and `no-cache: true` makes BuildKit ignore everything else as well.
- **Smoke test.** It checks the same properties as the local bench, as a gate:
  - `/config.js` contains the env value: runtime config works.
  - `id -u` is not 0: non-root.
  - `index.html` references `/config.js`: someone didn't remove the tag.
  - With no env, the container must **exit non-zero by itself**. `124` means `timeout` killed it, which means it *started*, and that is a failure. `set +e` around it is needed because `set -e` would abort on the expected failure, and a bare `! cmd` doesn't trigger errexit in bash, so it can't be used for this check.
- **Push step:** a second `build-push-action` with `push: true` and the same inputs. Every layer is already in the builder from the previous step, so it pushes without rebuilding. The **same content** gets tagged `:<git sha>`, and that one tag is what you promote to dev, staging and prod.
- Optional hardening: pin each action to its commit SHA (`uses: docker/build-push-action@<sha> # v6`).

```bash
git add -A && git commit -m "CI: buildx + GHA layer cache, smoke test, push to GHCR"
git push -u origin fix/runtime-config
gh pr create --fill
# after review:
gh pr merge --squash --delete-branch && git checkout main && git pull
```

### 4.2 Time cold and warm runs

```bash
# cold #1: clear all Actions caches for the repo, then force no-cache
gh cache delete --all
gh workflow run ci.yml --ref main -f cold=true
gh run watch "$(gh run list --workflow ci.yml --limit 1 --json databaseId --jq '.[0].databaseId')"

# warm, no code change: re-run on main without cold
gh workflow run ci.yml --ref main
gh run watch "$(gh run list --workflow ci.yml --limit 1 --json databaseId --jq '.[0].databaseId')"

# warm, realistic: change one component and push
sed -i.bak 's/Incidents/Open incidents/' src/components/ReportPanel.jsx && rm src/components/ReportPanel.jsx.bak
git commit -am "copy tweak" && git push
```

Run each kind **3 times**. Then export the durations:

```bash
bench/ci-times.sh 12 | tee -a bench/ci.csv
```

The script pulls each successful run's job duration plus the build, smoke and push step durations from the GitHub API (`gh run view --json jobs`) and computes seconds with `jq`'s `fromdateiso8601`. Paste the rows into the `ci` tab and add a `kind` column (cold, warm-nochange, warm-src) by hand.

Reading the numbers:

- **Cold** should come in well under 4 min. Most of it is pulling the two base images plus `npm ci`.
- **Warm with no change** should be mostly runner start-up plus loading cache metadata. Every layer is a cache hit.
- **Warm after a `src/` change** re-runs only `COPY src` → `vite build` → final `COPY --from=build`. `npm ci` stays cached. If you see `npm ci` re-running when only `src/` changed, something earlier in the build stage changed. Check that the build stage still copies only the manifests before `npm ci`, and that `.dockerignore` is in place.

---

## 5. Validate: one image, three environments

### 5.1 Start the stack

`validate/compose.yml` runs three mock APIs and three copies of the **same image**, which differ only in env:

```yaml
# One image, three environments. Only env vars differ.
# Run from repo root:  IMAGE=ops-dashboard:nginx docker compose -f validate/compose.yml up -d
name: ops-validate

x-api: &api
  image: node:24-alpine
  command: ["node", "/srv/server.mjs"]
  volumes: ["../mock-api:/srv:ro"]

x-web: &web
  image: ${IMAGE:-ops-dashboard:nginx}

services:
  api-dev:     { <<: *api, environment: { PORT: "4000", API_ENV: dev },        ports: ["4001:4000"] }
  api-staging: { <<: *api, environment: { PORT: "4000", API_ENV: staging },    ports: ["4002:4000"] }
  api-prod:    { <<: *api, environment: { PORT: "4000", API_ENV: production }, ports: ["4003:4000"] }

  # API_URL is what the *browser* calls, so it uses host ports.
  web-dev:     { <<: *web, environment: { API_URL: "http://localhost:4001", APP_ENV: dev },        ports: ["8081:8080"] }
  web-staging: { <<: *web, environment: { API_URL: "http://localhost:4002", APP_ENV: staging },    ports: ["8082:8080"] }
  web-prod:    { <<: *web, environment: { API_URL: "http://localhost:4003", APP_ENV: production }, ports: ["8083:8080"] }
```

- `x-api` / `x-web` are YAML anchors (`&`) merged with `<<: *name`, so the image is declared once. That one line is the "built once" guarantee in this file.
- Each mock API reports its own `API_ENV`. The page renders it as `api env: …`, so the DOM shows *which server actually answered*, not just which one was configured.
- `API_URL` uses host ports because **the browser** makes the call, not the container. In a real deployment it's the public API hostname.

Test the image CI pushed (best), or your local build:

```bash
docker pull ghcr.io/<you>/ops-dashboard:<sha>
export IMAGE=ghcr.io/<you>/ops-dashboard:<sha>     # or: export IMAGE=ops-dashboard:nginx
docker compose -f validate/compose.yml up -d
docker compose -f validate/compose.yml ps
```

### 5.2 Prove it is literally the same image

```bash
for s in web-dev web-staging web-prod; do
  printf '%-12s ' "$s"; docker inspect -f '{{.Image}}' "ops-validate-$s-1"
done
```

All three lines must show the **same `sha256:` ID**.

### 5.3 Check the config each one serves

```bash
for p in 8081 8082 8083; do curl -s "localhost:$p/config.js"; echo; done
curl -sI localhost:8082/config.js | grep -i cache-control     # no-store
docker compose -f validate/compose.yml logs web-prod | grep 05-check-env
```

### 5.4 Check in a real browser which API gets called

**Automated** (this exits non-zero on any mismatch):

```bash
cd validate && npm install && npx playwright install chromium && cd ..
node validate/check.mjs
```

For each environment, the script opens the page in headless Chromium and records the origin of every request to `/api/`. It passes only when there is **exactly one** API origin, it equals the expected one, the DOM says `api env: <env>`, and there are no page errors. It prints a table plus CSV rows: paste those into the `validation` tab.

I ran this script here against a docker-free stand-in: the same built `dist/`, configs written by `write-config.sh`, and three mock APIs. All three environments passed. When I pointed staging's config at the prod API, staging correctly showed **FAIL** with exit 1.

**Manual check:** open `localhost:8081`, `:8082` and `:8083` in three tabs with DevTools → Network → filter `api`. Each tab's request should go to its own port, and the header should show the matching `runtime env` / `api env` pair. The incidents panel should render in all three: the case fix shipped.

### 5.5 Negative tests

```bash
docker run --rm "$IMAGE"; echo "exit=$?"                                         # must exit ≠0: API_URL is required
docker run --rm -e API_URL='https://x";alert(1);"' -e APP_ENV=prod "$IMAGE"; echo "exit=$?"   # must exit ≠0
docker run --rm --entrypoint id "$IMAGE"                                         # uid=101, not 0
```

### 5.6 Tear down and record

```bash
docker compose -f validate/compose.yml down
git add bench/*.csv && git commit -m "Benchmark results" && git push
```

Done when every box is ticked:

- [ ] `images` tab: chosen candidate < 60 MB, uid ≠ 0, `config_ok=yes`, `fails_without_env=yes`
- [ ] `ci` tab: cold job < 240 s (median of 3); warm runs recorded
- [ ] `validation` tab: 3 × PASS, one image ID across all three environments

---

## Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| nginx container exits immediately | Missing or invalid `API_URL`/`APP_ENV` (working as intended) | `docker logs <ctr>` shows the `05-check-env:` line |
| `/config.js` contains a literal `${API_URL}` | The template wasn't rendered | `docker exec <ctr> cat /etc/nginx/conf.d/default.conf`; check the template path is `/etc/nginx/templates/*.template` |
| `exec format error` / `permission denied` on a `.sh` | CRLF line endings (Windows) or not executable | VS Code status bar: set `LF`; add `*.sh text eol=lf` to `.gitattributes`; `COPY --chmod=0755` needs BuildKit |
| Browser console shows a CORS error | Real API doesn't allow the web origin | Add the web origin to the API's CORS config. The mock API allows `*` |
| Old config after redeploy | Something cached `config.js` | `curl -sI …/config.js` must show `no-store`. Check CDN rules |
| Push to GHCR denied | Package permissions | Repo → Settings → Actions → Workflow permissions; first push creates the package |
| CI warm run still runs `npm ci` | Lockfile changed, or context busting cache | Compare `package-lock.json`; check `.dockerignore`; `cache-to` must say `mode=max` |
