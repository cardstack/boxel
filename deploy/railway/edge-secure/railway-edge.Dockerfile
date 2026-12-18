# syntax=docker/dockerfile:1
# The derived stack's secure origin (and, if wanted, its sites domain): a
# Caddy proxy to the derived realm server's private address. The realm server
# answers a request by its Host header (requests to the secure origin's host
# are answered by the secure origin alone), and Caddy passes the original
# Host upstream, so the proxy needs no knowledge of either origin.
# Written for the derived stack: the Query V2 stack's edge-secure image is not
# in any checkout, only its PORT and UPSTREAM variables are known.
FROM caddy:2.10.2-alpine
COPY edge-secure/railway-edge.Caddyfile /etc/caddy/Caddyfile
