# syntax=docker/dockerfile:1

# git, built in a stage of its own by the script the realm server's image
# builds it with, so both images run the same git (docker/build-git.sh).
FROM node:24.22.1-slim AS git
COPY packages/realm-historian/docker/build-git.sh /tmp/build-git.sh
RUN sh /tmp/build-git.sh

FROM node:24.22.1-slim
ARG realm_historian_script
ENV realm_historian_script=$realm_historian_script

WORKDIR /realm-server

# libcurl4 is git's, for HTTPS; curl is the ECS health check's.
RUN apt-get update && apt-get install -y ca-certificates curl libcurl4
COPY --from=git /opt/git /opt/git
ENV PATH=/opt/git/bin:$PATH
RUN npm install -g pnpm@12.7.0

# This image never launches a browser, so skip Puppeteer's Chrome download,
# which `pnpm fetch` already runs.
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Cache-friendly dependency fetch, as in the worker's image: this layer only
# re-runs when the lockfile, the patches it references, or the pnpmfile
# changes. The pnpmfile belongs here because the lockfile records its
# checksum.
COPY pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches/ ./patches
RUN CI=1 pnpm fetch

# realm-historian runs unbuilt (`node main.ts`), so the image needs only its
# own dependencies installed, and no build step.
COPY . ./
RUN CI=1 pnpm install --offline --filter @cardstack/realm-historian...

# The health check's port (scripts/start-*.sh).
EXPOSE 4214

CMD exec /realm-server/packages/realm-historian/scripts/$realm_historian_script
