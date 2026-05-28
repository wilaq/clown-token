.PHONY: test docs actor-test \
        migration-deps migration-fetch migration-verify-hash \
        migration-deploy migration-generate migration-snapshot \
        migration-migrate migration-verify \
        migration-build-orchestrator migration-build-patched-ledger \
        migration-deploy-orchestrator \
        migration-execute \
        migration-test migration-test-drift migration-test-scale \
        migration-test-realistic migration-test-orchestrated \
        migration-rehearse migration-parity-demo migration-clean

# ---------- migration test suite ----------
# Local end-to-end test: snapshot CLOWN balances -> reinstall onto dfinity rust
# icrc-ledger via initial_balances -> verify per-holder balances and total supply.
# Output lands in ./out/. See README_MIGRATION.md for details.

migration-deps:
	npm install
	dfx cache install
	mops install

migration-fetch:
	bash scripts/00_fetch_rust_ledger.sh

migration-verify-hash:
	bash scripts/01_verify_deployed_hash.sh

migration-deploy:
	bash scripts/02_deploy_local.sh

migration-generate:
	node scripts/03_generate_txs.mjs

migration-snapshot:
	node scripts/04_snapshot_balances.mjs

migration-migrate: migration-fetch
	node scripts/05_migrate.mjs

migration-verify:
	node scripts/06_verify.mjs

# Smoke profile: default env vars in each script. ~1 min wall time.
migration-test: migration-deps migration-fetch migration-deploy migration-generate \
                migration-snapshot migration-migrate migration-verify

# Drift-reproduction profile: cycle-starved, 3000 txs, archive spawn fails silently.
migration-test-drift: migration-deps migration-fetch
	WITH_CYCLES=800000000000 bash scripts/02_deploy_local.sh
	N_TXS=3000 N_HOLDERS_SEED=10 IN_FLIGHT=20 node scripts/03_generate_txs.mjs
	node scripts/04_snapshot_balances.mjs
	node scripts/05_migrate.mjs
	node scripts/06_verify.mjs

# Scaled profile: 80 T cycles, 100k txs, 10k random holders. ~30-60 min wall time.
# Uses the committed 1T archive-cycle constant (drift is suppressed). For the
# mainnet-faithful drift behavior, use `migration-test-realistic` instead.
migration-test-scale: migration-deps migration-fetch
	WITH_CYCLES=80000000000000 bash scripts/02_deploy_local.sh
	N_TXS=100000 N_HOLDERS_SEED=10 N_RANDOM_HOLDERS=10000 IN_FLIGHT=50 \
	    PROGRESS_EVERY=1000 CHECK_EVERY=2000 \
	    node scripts/03_generate_txs.mjs
	IN_FLIGHT=100 PROGRESS_EVERY=1000 node scripts/04_snapshot_balances.mjs
	WITH_CYCLES=80000000000000 node scripts/05_migrate.mjs
	IN_FLIGHT=100 PROGRESS_EVERY=1000 node scripts/06_verify.mjs

# Mainnet-faithful drift profile: reverts the lib.mo archive-cycle constant to
# the original 200B (matches the deployed CLOWN ledger), then deploys with
# 50T cycles and 3000 mint attempts. Drift triggers around tx 2000 — buffer
# grows past that with stranded txs, archive never spawns. Snapshot reads
# authoritative `icrc1_balance_of` regardless. Migration seeds the rust ledger
# with initial_balances. Verify proves the new ledger's per-holder balances
# match the drifted source exactly. ~3-4 min wall time.
#
# Restores lib.mo at the end so the working tree returns to the committed
# 1T-constant state regardless of whether the test passes.
migration-test-realistic: migration-deps migration-fetch
	patch -p1 < patches/mainnet_archive_cycles_drift.patch
	@trap "git checkout src/ICRC1/lib.mo" EXIT; \
	    WITH_CYCLES=50000000000000 bash scripts/02_deploy_local.sh && \
	    N_TXS=3000 N_HOLDERS_SEED=10 N_RANDOM_HOLDERS=2500 IN_FLIGHT=50 \
	        PROGRESS_EVERY=200 CHECK_EVERY=500 \
	        node scripts/03_generate_txs.mjs || echo "(generate ended; drift errors are expected)"; \
	    IN_FLIGHT=100 PROGRESS_EVERY=200 node scripts/04_snapshot_balances.mjs && \
	    WITH_CYCLES=10000000000000 node scripts/05_migrate.mjs && \
	    IN_FLIGHT=100 PROGRESS_EVERY=200 node scripts/06_verify.mjs

migration-build-orchestrator:
	bash scripts/00b_build_orchestrator.sh

# Build the CLOWN-patched rust icrc-ledger from clown_custom_queries.patch.
# Shallow-clones dfinity/ic @ the pinned release the first time; reuses the
# clone on subsequent runs. Output: vendor/icrc1-ledger-clown.wasm.gz, which
# scripts/02b prefers over the stock dfinity wasm if present.
migration-build-patched-ledger:
	bash scripts/00c_build_patched_rust_ledger.sh

migration-deploy-orchestrator:
	node scripts/02b_deploy_orchestrator.mjs

migration-execute:
	node scripts/07_execute_migration.mjs

# Orchestrated end-to-end profile: deploys both ledger + orchestrator, wires
# the migration_controller, generates traffic, and drives the migration via
# the on-canister state machine. ~5-7 min wall time. Output:
#   out/orchestrated_status.json   final state machine status
#   out/orchestrator_deploy.json   orchestrator init summary
#
# All bootstrap logic lives in scripts/orchestrated_e2e.sh because we need
# to pre-allocate canister ids on a single replica session (otherwise a
# `dfx start --clean` inside 02_deploy_local.sh would wipe them).
migration-test-orchestrated: migration-deps migration-fetch migration-build-orchestrator
	bash scripts/orchestrated_e2e.sh

# Full production rehearsal: original main-branch wasm -> load txs -> in-place
# classic->classic upgrade to the migration-endpoints build (HARD GATE) ->
# orchestrated migration to the rust ICRC-3 ledger -> full verify. ~6-8 min
# (faster on re-runs; the moc 0.10 wasms are cached). See MIGRATION_RUNBOOK.md.
migration-rehearse: migration-deps migration-fetch migration-build-orchestrator migration-build-patched-ledger
	bash scripts/rehearsal_e2e.sh

# Custom-query parity demo: deploys the modernized CLOWN Motoko ledger (which
# natively serves get_total_tx / min_burn_amount / get_archive / get_transaction
# + set_* admin + logo) FILLED WITH THE REAL MAINNET DATA, and prints every
# custom query returning real values. Reuses the current replica + icrc1 canister
# (run after a rehearsal, or `dfx start` + `dfx canister create icrc1`). The
# rust-ledger equivalent is the source patch in RUST_CUSTOM_QUERIES_PATCH.md.
migration-parity-demo:
	bash scripts/12_motoko_parity_demo.sh

migration-clean:
	rm -rf out/* .dfx rehearsal/icrc1-original.wasm rehearsal/icrc1-new.wasm
	@echo "out/ and .dfx/ cleared. The rehearsal/original-src worktree and the"
	@echo "Token.mo mint-enable patch are NOT touched; clean those manually if needed:"
	@echo "  git worktree remove rehearsal/original-src ; git checkout src/ICRC1/"



dfx-cache-install: 
	dfx cache install

test: dfx-cache-install
	$(shell mocv bin current)/moc -r $(shell mops sources) -wasi-system-api ./tests/**/**.Test.mo

no-warn: dfx-cache-install
	find src -type f -name '*.mo' -print0 | xargs -0 $(shell mocv bin current)/moc -r $(shell mops sources) -Werror -wasi-system-api

docs:
	$(shell mocv bin current)/mo-doc
	$(shell mocv bin current)/mo-doc --format plain

actor-test: dfx-cache-install
	-dfx start --background
	dfx deploy test
	dfx ledger fabricate-cycles --canister test
	dfx canister call test run_tests

ref-test:
	-dfx start --background --clean
	IDENTITY=$$(dfx identity whoami); \
	echo $$IDENTITY; \
	cat icrc1-default-args.txt | xargs -0 dfx deploy icrc1 --identity $$IDENTITY --no-wallet --argument ; \
	CANISTER=$$(dfx canister id icrc1); \
	cd Dfnity-ICRC1-Reference && cargo run --bin runner -- -u http://127.0.0.1:4943 -c $$CANISTER -s ~/.config/dfx/identity/$$IDENTITY/identity.pem