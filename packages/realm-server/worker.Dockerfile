# syntax=docker/dockerfile:1

FROM node:24.22.1-slim
ARG worker_script
ENV worker_script=$worker_script

WORKDIR /realm-server

RUN apt-get update && apt-get install -y ca-certificates curl unzip postgresql jq
RUN npm install -g pnpm@12.7.0

# Cache-friendly dependency fetch: this layer only re-runs when the lockfile,
# the patches it references, or the pnpmfile changes, not on every source edit.
# `pnpm fetch` populates the global pnpm store in $HOME, so the subsequent
# `pnpm install --offline` doesn't need the registry. The pnpmfile belongs here
# because the lockfile records its checksum: a frozen fetch that cannot
# recompute it fails with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
COPY pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches/ ./patches
RUN CI=1 pnpm fetch

# This image never launches a browser, so skip Puppeteer's Chrome download.
ENV PUPPETEER_SKIP_DOWNLOAD=true

COPY . ./
RUN CI=1 pnpm install -r --offline

# A date in a card's text prints in the process's time zone. The worker's Node
# indexer and the prerender's Chrome must print the same text, so both images
# set the zone.
ENV TZ=UTC

EXPOSE 3000

CMD exec /realm-server/packages/realm-server/$worker_script
