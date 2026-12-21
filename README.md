# Warpline

Start a development stack from one terminal, even when its services need to come up in a particular order.

```sh
warpline up
```

Warpline reads a project's startup recipe, starts its processes, waits for their readiness checks, and streams their output. The same recipe works from a terminal, a script, or an AI coding editor. A detached run keeps the services running when you close the terminal.

[![CI](https://github.com/AvikSrivastava10/Warpline/actions/workflows/ci.yml/badge.svg)](https://github.com/AvikSrivastava10/Warpline/actions/workflows/ci.yml)

## Installation

The planned npm package is scoped because the unscoped name is occupied. Once published:

```sh
npm install --global @aviksrivastava10/warpline
warpline --version
```

Requires Node.js 18.17 or newer on Windows, macOS or Linux. Process identity and termination use the native Koffi bindings. Linux requires a kernel with pidfd support (5.3 or newer); native process handling is tested on the current GitHub-hosted runners.

To build from source now:

```sh
git clone https://github.com/AvikSrivastava10/Warpline.git warpline
cd warpline
npm ci
npm run build
npm link
warpline --help
```

## Getting started

Create a file named `warpline.yml` at your project's root. Here is a typical backend and frontend setup using npm scripts that already exist in the project.

```yaml
name: myapp
env:
  files: [.env, .env.local]
processes:
  api:
    command: npm run dev
    cwd: backend
    port: 4000
    ready:
      http: http://127.0.0.1:4000/health
      status: 299

  web:
    command: npm run dev
    cwd: frontend
    port: 5173
    needs: [api]
    ready: { port: 5173 }
```

The API starts first. Warpline waits for its health endpoint before launching the frontend. If the API fails to start, the frontend is skipped.

```sh
warpline up --dry-run
warpline up --detach
warpline status
warpline logs --only api -f
warpline down
```

For a new project, `warpline init` can discover common framework scripts and propose a configuration. Review the generated commands and ports before starting it. Once a project is registered, `warpline up myapp` works from other directories.

### One-off tasks and optional services

A migration is different from a server. Set `kind: task` so it must finish successfully before dependents can start.

```yaml
processes:
  db:
    command: docker compose up postgres
    ready: { port: 5432 }
  migrate:
    command: npm run migrate
    kind: task
    needs: [db]
  api:
    command: npm run dev
    needs: [migrate]
    port: 4000
  worker:
    command: npm run worker
    optional: true
    needs: [db]
```

`warpline up --only api` includes both its database and migration prerequisites. `warpline up --optional` includes the worker.

## Commands

| Command | Use |
| --- | --- |
| `up [name]` | Start a project and wait for readiness |
| `up --detach` | Start in the background |
| `down [name]` | Stop a project |
| `restart [name]` | Stop and start again |
| `status [name] --json` | Inspect real runtime state programmatically |
| `logs [name] --only api -f` | Follow a process log |
| `doctor [name]` | Check a project before startup |
| `env [name]` | Inspect resolved environment and provenance |
| `exec [name] -- npm test` | Run a command with project cwd and environment |
| `init`, `link`, `list`, `remove`, `rename` | Manage project recipes and registration |
| `cd`, `note`, `prune`, `shell-init` | Navigation, notes and housekeeping |

Use `warpline <command> --help` for all supported options.

## Configuration

Each process can define its command, working directory, dependencies, ports, environment overrides, restart policy and shutdown timeout. Readiness supports TCP ports, HTTP, log patterns, file existence, or a fixed settle delay. Tasks become ready when they exit with code zero.

Environment files load in order. Project variables, process variables and command-line overrides take precedence over earlier layers. Use `env.require` to reject missing required variables, and keep secret values in environment files. Warpline stores the recipe and runtime metadata locally under `~/.warpline`.

A project owner record prevents competing launches from running duplicate migrations. Normal shutdown asks the owning supervisor to stop the stack before terminating individual workers, avoiding restart races. Saved process identities are checked against the OS. Shutdown uses process handles on Windows, pidfds on Linux and audit tokens on macOS to target the original process. Windows workers use a private Job Object. Linux workers act as child subreapers, keeping orphaned descendants in the worker’s process tree even if they detach or remove the launch identifier. macOS workers retain verified descendant identities during execution and combine them with inherited launch identifiers during repeated cleanup scans. macOS programs that deliberately remove the identifier and detach before discovery, and processes launched through an independent system service manager, require separate containment. macOS uses microsecond creation timestamps from libproc. Windows termination is forced by the native process API.

If you used the Stacktether development builds, stop those sessions before upgrading. Warpline accepts existing stacktether.yml recipes; rename them to warpline.yml for new work.

## Isolated execution

Set `image` on a process to run it inside a dedicated Linux container instead of on the host. This is the strict process-family option for macOS as well as Windows and Linux. It requires a running Docker engine and an image with the command's runtime installed.

```yaml
processes:
  api:
    image: python:3.12-bookworm
    command: python -m http.server 8000 --bind 0.0.0.0
    port: 8000
    ready: { http: http://127.0.0.1:8000, status: 200 }
```

The project directory is mounted at /workspace, configured ports are published on loopback, and explicitly contributed environment variables are passed through. Each service gets its own container. Use host.docker.internal on Docker Desktop for access to host services. Container shutdown removes the entire private PID namespace, including children that call setsid or clear their environment. Host-native macOS commands retain the documented tracking limitation. This mode is process lifecycle isolation for trusted development commands, not a security sandbox for untrusted code.

## Evaluation

Five consecutive local runs of the repository demo stack (three services plus a migration), Windows x64, Node 22.16.0, Intel Core i5-13450HX. Times include CLI startup and the actual readiness/shutdown work.

| Operation | Median | Range |
| --- | ---: | ---: |
| CLI help | 62 ms | 59–83 ms |
| Dry-run plan | 142 ms | 139–150 ms |
| Detached startup | 2.52 s | 2.48–2.78 s |
| Shutdown | 4.35 s | 4.15–4.53 s |

The demo includes two deliberate 450 ms startup delays. These measurements are for one machine and workload, so application startup time, number of services and process cleanup will affect the results.

Reproduce them after building:

```sh
node examples/demo-stack/benchmark.cjs 5
```

The automated demo exercises dependency ordering, real HTTP requests, occupied ports, simultaneous launches, missing runtime state, optional services, and failed migration cleanup. Run it with:

```sh
npm run typecheck
npm test
node examples/demo-stack/verify.cjs
```

The project has also been exercised against existing Express/SQLite, Transfere, DocuIntel and Dermavita applications. CI covers Linux, macOS and Windows with Node 22 and 24. The minimum Node 18.17 runtime is evaluated using the live demo.

## License

[MIT](LICENSE)
