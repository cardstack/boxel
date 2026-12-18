# syntax=docker/dockerfile:1
# Railway host image (reconstructed 2026-11-11 from the 20:35 build log after the scratchpad was wiped):
# the build-host.yml build (build-common-deps + BASE_REALM_HOSTING_DISABLED=true build:production) with the
# staging.env-shaped variables taken from the host service, served by Caddy with deploy.js's cache headers.
FROM node:24.22.1-slim AS build
WORKDIR /boxel
RUN apt-get update && apt-get install -y ca-certificates git && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.7.0
# The host build never launches a browser. Without this, puppeteer's
# postinstall downloads Chrome during `pnpm fetch` and fails: the image has
# no unzip.
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches/ ./patches
RUN CI=1 pnpm fetch
COPY . ./
RUN CI=1 pnpm install -r --offline
ARG REALM_SERVER_DOMAIN
ARG RESOLVED_BASE_REALM_URL
ARG RESOLVED_CATALOG_REALM_URL
ARG RESOLVED_SKILLS_REALM_URL
ARG RESOLVED_OPENROUTER_REALM_URL
ARG RESOLVED_PRETUI_REALM_URL
ARG MATRIX_URL
ARG MATRIX_SERVER_NAME
ARG PUBLISHED_REALM_BOXEL_SPACE_DOMAIN
ARG PUBLISHED_REALM_BOXEL_SITE_DOMAIN
ARG PUBLISHED_REALM_BOXEL_SPACE_BASE_URL
ARG ICONS_URL
ARG SECURE_ORIGIN_URL
# The single-realm-server mode (packages/host/config/environment.js) is for a
# host that shares a Matrix server with another stack. The derived stack
# shares the Query V2 stack's Synapse, so host-derived builds with
# BOXEL_SINGLE_REALM_SERVER=true. No default: the host service must set it to
# true or false, and the build fails below when it doesn't.
ARG BOXEL_SINGLE_REALM_SERVER
ENV REALM_SERVER_DOMAIN=$REALM_SERVER_DOMAIN RESOLVED_BASE_REALM_URL=$RESOLVED_BASE_REALM_URL RESOLVED_CATALOG_REALM_URL=$RESOLVED_CATALOG_REALM_URL RESOLVED_SKILLS_REALM_URL=$RESOLVED_SKILLS_REALM_URL RESOLVED_OPENROUTER_REALM_URL=$RESOLVED_OPENROUTER_REALM_URL RESOLVED_PRETUI_REALM_URL=$RESOLVED_PRETUI_REALM_URL MATRIX_URL=$MATRIX_URL MATRIX_SERVER_NAME=$MATRIX_SERVER_NAME PUBLISHED_REALM_BOXEL_SPACE_DOMAIN=$PUBLISHED_REALM_BOXEL_SPACE_DOMAIN PUBLISHED_REALM_BOXEL_SITE_DOMAIN=$PUBLISHED_REALM_BOXEL_SITE_DOMAIN PUBLISHED_REALM_BOXEL_SPACE_BASE_URL=$PUBLISHED_REALM_BOXEL_SPACE_BASE_URL ICONS_URL=$ICONS_URL SECURE_ORIGIN_URL=$SECURE_ORIGIN_URL BOXEL_SINGLE_REALM_SERVER=$BOXEL_SINGLE_REALM_SERVER
RUN case "${BOXEL_SINGLE_REALM_SERVER}" in \
      true|false) echo "railway-host: BOXEL_SINGLE_REALM_SERVER=${BOXEL_SINGLE_REALM_SERVER}" ;; \
      *) echo "railway-host: set the BOXEL_SINGLE_REALM_SERVER service variable to true or false (got '${BOXEL_SINGLE_REALM_SERVER}')" >&2; exit 1 ;; \
    esac
# Every address is stack-specific and has no default: an unset build arg
# would otherwise fall back to environment.js's localhost values (or to
# another stack's, if copied), so the build fails on any that is empty.
RUN for v in REALM_SERVER_DOMAIN RESOLVED_BASE_REALM_URL RESOLVED_CATALOG_REALM_URL RESOLVED_SKILLS_REALM_URL RESOLVED_OPENROUTER_REALM_URL RESOLVED_PRETUI_REALM_URL MATRIX_URL MATRIX_SERVER_NAME PUBLISHED_REALM_BOXEL_SPACE_DOMAIN PUBLISHED_REALM_BOXEL_SITE_DOMAIN PUBLISHED_REALM_BOXEL_SPACE_BASE_URL ICONS_URL SECURE_ORIGIN_URL; do \
      eval "val=\${$v}"; \
      if [ -z "$val" ]; then echo "railway-host: set the $v service variable" >&2; exit 1; fi; \
    done
RUN pnpm run build-common-deps \
 && cd packages/host \
 && BASE_REALM_HOSTING_DISABLED=true NODE_OPTIONS='--max-old-space-size=8192' pnpm build:production \
 && test -f dist/index.html

FROM caddy:2.10.2-alpine
COPY --from=build /boxel/packages/host/dist /srv
COPY packages/host/railway-host.Caddyfile /etc/caddy/Caddyfile
