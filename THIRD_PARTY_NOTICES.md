<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Third-party notices

This repository is a fork of **koishipro-core.js v1.5.5** (commit `ffbc5d4`),
with our snapshot dry-run additions on top (`dsh/duel-snapshot`, commit
`eded99f`).  Please read the licence of every part below before redistributing
the tree or a built image.  This is not legal advice.

## 1. koishipro-core.js wrapper — MIT

- Upstream: https://github.com/purerosefallen/koishipro-core.js (tag v1.5.5,
  `ffbc5d4`; upstream HEAD at the time of research was 2.0.2).
- Copyright (c) 2021 Nanahira.
- Licence: MIT.  Full text: [LICENSES/MIT-koishipro-core.txt](LICENSES/MIT-koishipro-core.txt).
- Covers the upstream source tree at v1.5.5 (files not listed as fork additions
  in §3): `src/ocgcore-*.ts`, `src/card-reader/**`, `src/script-reader/**`,
  `src/types/**`, `src/utility/**`, `build.js`, the upstream tests, etc.
- MIT requires this copyright + permission notice to travel with copies of the
  wrapper.  It does so via LICENSES/MIT-koishipro-core.txt and this file.

## 2. Bundled libocgcore WASM — UNRESOLVED, conservatively GPL-2.0-or-later

The files `src/vendor/wasm_cjs/libocgcore.{cjs,wasm}` and
`src/vendor/wasm_esm/libocgcore.{mjs,wasm}` are committed in the upstream
koishipro-core.js repository.  Upstream is MIT as a package, but the WASM
build source is **not clearly MIT**:

- `scripts/download-vendor.js` fetches the binaries from a CDN
  (`cdntx.moecube.com/libocgcore-koishi/...`).
- The koishipro-core maintainer (Nanahira) has pointed to
  https://code.moenext.com/nanahira/ygopro-core as the CI build source
  (see https://github.com/qizhifeng00/ygopro-core-wasm/issues/1).  That
  repository's LICENSE is **GPL-2.0-or-later**, not MIT.
- Other lineages exist with different licences: Fluorohydride/ygopro-core
  (MIT), mycard/ygopro-core (MIT), edo9300/ygopro-core (AGPL-3.0-or-later).
  The exact commit / build flags of the CDN WASM have not been confirmed; a
  WASM build PR to Fluorohydride/ygopro-core (PR #781) was closed unmerged.
- Because we cannot establish a permissive licence for the binary, we treat it
  conservatively as **GPL-2.0-or-later**; its full text is at
  [LICENSES/GPL-2.0.txt](LICENSES/GPL-2.0.txt).  GPL-2.0-or-later allows use
  under "or later" terms; the combined distribution is therefore released
  under AGPL-3.0-or-later (the root [LICENSE](LICENSE)).

**Publication decision (2026-12-27).**  The maintainer accepted
AGPL-3.0-or-later as the final licence for this repository, treating the
bundled WASM conservatively as GPL-2.0-or-later, and decided not to wait for an
upstream answer or to rebuild from an MIT source for now.  The provenance
uncertainty above is kept on record.  Redistributors of built images or
binaries must still meet the GPL/AGPL corresponding-source and notice
obligations; the exact build source of the CDN WASM remains to be confirmed
with upstream.  This is not legal advice.

## 3. Fork additions — AGPL-3.0-or-later

Copyright (c) 2026 YgoPlayer contributors.  Our additions are licensed under
AGPL-3.0-or-later; the full text is the root [LICENSE](LICENSE).  They are:

`src/dryrun/**` (cards, dryrun, flow-engine, mechanic-defaults, observation,
offers, runtime, server, types), `dryrun-server.ts`, `tests/dryrun.spec.ts`,
`DRYRUN.md`, `docs/core-dryrun-contract.md`, `docs/design-20270101.md`,
`README.md`, `CHANGELOG.md`, `THIRD_PARTY_NOTICES.md`, `Dockerfile.dryrun`,
`scripts/build-dryrun.js`, `tsconfig.dryrun.json` and the added upstream
compatibility edits.

The fork branch (`dsh/duel-snapshot`, commit `2be396e`, 2027-01-02), synced into
this repository, contains `src/dryrun/assertions.ts`, `premises.ts`,
`resolution.ts`, `selfplay.ts`, `endgame.ts`, `process-listeners.ts`, many
changes to the files above, the tests `tests/dryrun-assert.spec.ts`,
`dryrun-premises.spec.ts`, `dryrun-resolution.spec.ts`, `dryrun-static.spec.ts`,
`phase-anchor.spec.ts`, `response-plan.spec.ts`, `select-unselect.spec.ts`,
`selfplay.spec.ts`, an updated `tests/dryrun.spec.ts`, and the `dryrun-server.ts`
concurrency changes.  It also includes the 2027-01-01 instant-phase semantics,
the `phase End`/`end` split, unconditional mechanic defaults with `flow.auto`
removal, the `spsummon` rename, and the `2be396e` trailing-end frame fix.
Those additions are AGPL-3.0-or-later as well.

They contain a 1:1 TypeScript port of the ygo-flow/1 interpreter and condition
evaluator from the separate `ygo-flow` (MIT) repository; the original Python
code is MIT, its copyright notice is in that repository.

## 4. srvpro2 snapshot-channel patch — MIT

- File: [patches/srvpro2-core-dryrun.patch](patches/srvpro2-core-dryrun.patch).
- Target: ElderLich/srvpro2 at `aa4311f` (MIT, Copyright (c) 2021 Nanahira;
  full text: [LICENSES/MIT-srvpro2.txt](LICENSES/MIT-srvpro2.txt)).
- Our patch is an original work by YgoPlayer contributors and is licensed MIT,
  so it can be proposed upstream to the MIT-licensed srvpro2 project.  It is a
  separate licence from the AGPL-licensed dry-run library; do not mix the two
  when copying files.  See [patches/README.md](patches/README.md).

## 5. npm dependencies — not bundled

`node_modules/` is not committed.  `npm ci` installs the dependencies listed in
`package-lock.json`; their own licences are in each package.  Direct runtime
dependencies declared by the upstream package are: `@types/emscripten`,
`@types/sql.js`, `buffer`, `jszip`, `nfkit`, `sql.js`, `ygopro-cdb-encode`,
`ygopro-msg-encode`, `ygopro-yrp-encode`.  The research noted that
`ygopro-msg-encode` is MIT; check the lockfile / package metadata for the rest
before redistributing a built node_modules tree.

## 6. Game data and trademarks — NOT included

`cards.cdb`, Lua scripts (`script/*.lua`), `strings.conf`, `lflist.conf`, card
images, screenshots and other game assets are not part of this repository.
Tests need a user-supplied `YGOPRO_DIR` (cards.cdb + script/).  The srvpro2
Dockerfile normally downloads card scripts / a card database by default; use
`--build-arg NO_RESOURCE=1` and supply your own data.

Related upstream data projects and their licences (all separate, not bundled):
ProjectIgnis/CardScripts (AGPLv3), ProjectIgnis/Distribution (AGPL-3.0),
ProjectIgnis/BabelCDB and ProjectIgnis/LFLists (no SPDX metadata found).

Yu-Gi-Oh! and related names are trademarks of Konami Digital Entertainment.
This project is unofficial and is not affiliated with, endorsed by, or
sponsored by Konami.  Do not use official logos or artwork.

## 7. Other references

- WindBot / YGOSharp (IceYGO/windbot, ElderLich/SKYNET) — MIT; the offer and
  prompt shapes mirror the WindBot bridge protocol.  No WindBot source is in
  this repository.
- srvpro2 — MIT; its snapshot channel is patched, not copied wholesale.
- `ygopro-msg-encode`, `sql.js`, `jszip`, ... — see §5 (not bundled).
