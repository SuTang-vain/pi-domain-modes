# Unpinned chezmoi migration

Publish the plugin repository before changing the shared chezmoi configuration. The package source has no version suffix:

```json
"git:github.com/SuTang-vain/pi-domain-modes"
```

Pi resolves and caches that source independently on each machine. Do not add a shared tag or commit pin.

## Consumer changes

1. Add the package source to `settings.shared.json`.
2. Move the Office domain to `~/.pi/agent/domains/office` in the chezmoi source.
3. Remove the old root `extensions/domain-mode.ts` re-export after the native package loads successfully.
4. Remove plugin-owned `harness/pi-domain-modes` source and generator files after their replacements pass in the independent repository.
5. Keep pstack as optional domain content. The plugin's legacy agent-root discovery can load the existing `~/.pi/agent/pstack` package. A missing pstack package must not disable Office or user domains.
6. Replace the old deployed selftest paths with consumer checks that load the native package through Pi settings. Do not assert equal plugin versions across machines.
7. Run a fresh-machine or isolated-agent installation, then verify no default domain, Office, custom-domain generation, optional pstack registration, and `/domain off`.
8. Wire those consumer checks into `chezmoi-update` only after the package declaration installs successfully.

## Rollout

Keep the current working configuration until the native package canary passes. Do not delete the existing runtime during the first canary. Move superseded files to a retained backup or remove them through reviewed chezmoi source changes after explicit approval.

Machine-local rollback can select a plugin tag or commit without changing the shared package declaration used by other machines.
