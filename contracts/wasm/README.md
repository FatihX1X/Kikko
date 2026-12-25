# Compiled contracts

The vault, factory and treasury exactly as they run on testnet, built from this
source with `npm run build:contracts`. The contract tests load them on a fresh
clone, so the tests need Rust and nothing else. Compare them with the hashes in
[the main README](../../README.md#on-stellar-testnet) or with the chain:

| File | SHA-256 |
|---|---|
| `pq_account.wasm` | `c09377c5a8a450bc83e718fe3fc81f3a12b83a49cb3b4cbc05a05cdbf97f5e45` |
| `pq_factory.wasm` | `fc32188fb5848d0fa0e041228e61d54125563d18a340765250042c0cae4e6d82` |
| `pq_treasury.wasm` | `b7b3f011a23a2ddc7c16bb033c297400dfb8f47c816dfd2e7246bbadcf7c7435` |
