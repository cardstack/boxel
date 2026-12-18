# syntax=docker/dockerfile:1
# The derived stack's own Postgres, shaped like lattice-infra's
# docker/postgres.Dockerfile (whose variables the Query V2 stack's postgres
# service carries), without the Synapse database: Matrix stays on the Query V2
# stack's Synapse and its database.
FROM postgres:16-bookworm
COPY postgres/railway-postgres-init.sh /docker-entrypoint-initdb.d/10-derived.sh
RUN chmod 755 /docker-entrypoint-initdb.d/10-derived.sh
