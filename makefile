.PHONY: test docs actor-test \
        migration-deps migration-fetch migration-verify-hash \
        migration-deploy migration-generate migration-snapshot migration-diff \
        migration-balances migration-build-patched migration-inject migration-verify \
        migration-test migration-clean

# ---------- migration test suite ----------
# Run the local end-to-end test that reproduces the 2000-index drift and
# verifies migration into a modern ICRC-3 rust ledger.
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
	node scripts/04_snapshot_txs.mjs

migration-diff:
	node scripts/04b_diff_snapshot.mjs

migration-balances: migration-fetch
	node scripts/05a_migrate_balances.mjs

migration-build-patched:
	bash scripts/05c1_build_patched.sh

migration-inject:
	node scripts/05c2_migrate_inject.mjs

migration-verify:
	node scripts/06_verify.mjs

# Full Path-A flow (no rust patch required). Reproduces drift then migrates balance-only.
migration-test: migration-deps migration-fetch migration-deploy migration-generate \
                migration-snapshot migration-diff migration-balances migration-verify

migration-clean:
	rm -rf out/* .dfx
	@echo "out/ and .dfx/ cleared. Token.mo mint-enable patch is NOT reverted; do that manually if you intend to commit."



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