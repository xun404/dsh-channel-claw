# Vendored DSH skills

These directories are verbatim copies of the official skills shipped by `@deepseek-ai/dsh-agent-preset`:

- `dsh-doc/` — copied from `skills/dsh-doc`
- `dsh-upgrade-plugin/` — copied from `skills/dsh-upgrade-plugin`

Source package version: `0.3.0-rc.1` (license: MIT, DeepSeek Harness).

Refresh them after upgrading the DSH installation:

```sh
node scripts/sync-dsh-skills.mjs --from "$DSH_INSTALL_DIR"
```

Do not edit the copied files by hand; edit the upstream skill and re-sync.
