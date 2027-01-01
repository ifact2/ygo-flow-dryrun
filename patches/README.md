<!-- SPDX-License-Identifier: MIT -->
# srvpro2 snapshot-channel patch

`srvpro2-core-dryrun.patch` adds a read-only, token-protected snapshot channel
to [ElderLich/srvpro2](https://github.com/ElderLich/srvpro2) at base commit
`aa4311f`.

What it adds:

- `OcgcoreWorker.snapshotDuel()` (a worker method) → `this.duel.snapshot()`;
- `src/core-dryrun/` — `CoreDryrunSnapshotService` (a separate `node:http`
  listener, independent of the legacy API port) and `CoreDryrunModule`;
- config keys `CORE_DRYRUN_PORT` (default `0` = disabled), `CORE_DRYRUN_HOST`,
  `CORE_DRYRUN_TOKEN`, `CORE_DRYRUN_TOKEN_FILE`, and `config.example.yaml`;
- a tiny `src/app.ts` wiring change.

Apply it to a clean srvpro2 checkout at `aa4311f`:

```bash
git apply --check /path/to/srvpro2-core-dryrun.patch
git apply /path/to/srvpro2-core-dryrun.patch
```

**Licence**: this patch is MIT (matching srvpro2, ElderLich/srvpro2 is MIT —
see `../LICENSES/MIT-srvpro2.txt`), written by YgoPlayer contributors.  It is
not covered by the AGPL-3.0-or-later licence of the dry-run library; the two
are separate works.  If you send it upstream, it can stay MIT.

**Verification status**: the patched tree passed `tsc --noEmit`, was built into a
staging image, started successfully, and the channel's `/core-dryrun/healthz`
200 / no-token 401 / unknown-room 404 paths were exercised.  It has **not** been
validated with a snapshot from a real live pending response, and has no srvpro2
unit tests yet.  The channel must stay on a private container network; never
publish its port.

The HTTP request/response contract is in
[../docs/core-dryrun-contract.md](../docs/core-dryrun-contract.md) §3.
