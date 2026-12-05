# Belay lab fork validator image — pinned to the official Agave 3.1.10 release
# (matches the local solana-cli 3.1.10 toolchain, program/VERSIONS.md).
#
# Pin: https://github.com/anza-xyz/agave/releases/download/v3.1.10/
#      solana-release-x86_64-unknown-linux-gnu.tar.bz2
#      sha256 a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1
#
# linux/amd64 only: Agave 3.1.10 ships no linux-aarch64 release. On Apple
# Silicon the image runs under Rosetta (Docker Desktop: enable Rosetta in
# Settings; colima: `colima start --vm-type vz --vz-rosetta`). See README.md.
FROM debian@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f
# ^ debian:12-slim, pinned to the linux/amd64 child manifest (the multi-arch
#   index digest resolves platform-dependently and would build arm64 on an
#   Apple Silicon host). Record both in the README.

ARG AGAVE_VERSION=3.1.10
ARG AGAVE_RELEASE_SHA256=a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl bzip2 \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /tmp/solana-release.tar.bz2 \
    "https://github.com/anza-xyz/agave/releases/download/v${AGAVE_VERSION}/solana-release-x86_64-unknown-linux-gnu.tar.bz2" \
  && echo "${AGAVE_RELEASE_SHA256}  /tmp/solana-release.tar.bz2" | sha256sum -c - \
  && tar -xjf /tmp/solana-release.tar.bz2 -C /usr/local \
  && rm /tmp/solana-release.tar.bz2

ENV PATH="/usr/local/solana-release/bin:${PATH}" \
  SOLANA_METRICS_CONFIG=""

WORKDIR /ledger
