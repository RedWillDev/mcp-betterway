FROM rust:1.93.0-bookworm@sha256:d0a4aa3ca2e1088ac0c81690914a0d810f2eee188197034edf366ed010a2b382 AS build
RUN rustup target add wasm32-unknown-unknown && rustup component add rustfmt clippy
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN --network=none cargo fmt --check && cargo clippy --locked --offline --all-targets -- -D warnings \
    && cargo test --locked --offline \
    && RUSTFLAGS='-C link-arg=--max-memory=16777216 -C link-arg=-zstack-size=131072' cargo build --release --locked --offline --target wasm32-unknown-unknown
FROM scratch
COPY --from=build /build/target/wasm32-unknown-unknown/release/betterway_accelerator.wasm /betterway_accelerator.wasm
