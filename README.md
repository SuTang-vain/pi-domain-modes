# pi-domain-modes

`pi-domain-modes` is a Pi extension that activates task-domain packages. A domain can contribute skills, prompt templates, system instructions, runtime agents, and an exact tool policy. No domain is active when a session starts without saved domain state.

## Load the extension

After the repository is published, install the current default branch through Pi:

```sh
pi install git:github.com/SuTang-vain/pi-domain-modes
```

For a chezmoi consumer, add `git:github.com/SuTang-vain/pi-domain-modes` to the shared package list without a version suffix. Pi resolves and caches the package on each machine. Chezmoi does not select an immutable extension release. See [the migration checklist](docs/chezmoi.md).

Load a local checkout for development:

```sh
pi -e /path/to/pi-domain-modes
```

The package has independent SemVer metadata. Releases start at `0.1.0` and are recorded in `CHANGELOG.md`. A release version describes this package, not the domains that a consumer installs. Release tags provide support and rollback references; they are not a shared chezmoi pin. Consumers that need reproducibility can pin a release identifier or source revision locally and update it deliberately.

## Domain catalogs

The extension reads these catalogs:

- The legacy agent root scans immediate child directories for `domain.json` manifests. The agent root is `PI_CODING_AGENT_DIR` or `~/.pi/agent`.
- The user catalog is `domains` under that agent root.
- Each entry in `PI_DOMAIN_PATH` is another catalog. Separate entries with the platform path delimiter.
- The project catalog is `.pi/domains` under the current working directory. Pi must trust the project before this catalog loads.

Each domain occupies a directory with a `domain.json` manifest. Earlier catalogs win when two roots define the same domain name. The extension diagnoses unreadable manifests and duplicate names through `/domain status`.

A manifest requires `name`, `description`, and `tools.allow`. Optional fields include `tools.deny`, `skills`, `prompts`, `instructions`, and `agents`. Resource paths are relative to the manifest directory. Domain and agent names use lowercase letters, numbers, and single hyphens.

## Generate a domain

Create a read-only domain in the user catalog:

```sh
node scripts/create-domain.mjs research --description "Read and summarize sources"
```

Use `--project` to write under `.pi/domains` in the current project. Use `--root` to select another catalog. The generator supports `read-only`, `local-authoring`, `engineering`, and `custom` profiles. Override tools with `--allow` and `--deny`.

The generator refuses to overwrite an existing domain by default. `--force` replaces only the generated manifest, instructions, and workflow skill. It preserves other files and refuses a symlinked domain directory.

## Switch domains

Use these commands in Pi:

- `/domain` opens the selector with the current state first when a UI is available. Selecting the current state reports its status without a reload. Without a UI, it lists domains.
- `/domain list` lists known domains.
- `/domain status` reports state, tools, resources, agents, and diagnostics.
- `/domain NAME` activates a domain and reloads the current session.
- `/domain off` restores the baseline tools and reloads the current session.
- `/domain NAME --fresh` starts a fresh session with only domain state.
- `/domain NAME --fresh --handoff TEXT` also adds an explicit handoff message.

A domain's `tools.allow` list defines the active tools. `tools.deny` removes tools from that list. Required tools that are missing or hidden cause activation to fail without changing the session. If a registered tool disappears while a domain is active, the extension fails closed. The `subagent_launch` approval call is allowed when the domain allows `subagent`, but `subagent_launch` does not become an active tool.

## Development

Install development dependencies and run the core checks:

```sh
npm install --include=dev --ignore-scripts --no-package-lock --no-audit --no-fund
npm test
npm run typecheck
```

Core tests use temporary agent and session directories. They do not use a provider, credentials, model execution, or another package checkout. Real RPC tests load the package through Pi's native `-e` package-path handling.

Optional consumer tests run only when `PI_PSTACK_ROOT` points to an installed consumer package. They skip otherwise:

```sh
PI_PSTACK_ROOT=/path/to/consumer npm test
```
