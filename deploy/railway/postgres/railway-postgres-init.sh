#!/bin/sh
# Runs once, when the data directory is first initialised (an empty volume).
# Creates the derived stack's role and database. The password is the
# BOXEL_DB_PASSWORD service variable; it is never written to a file.
set -eu
: "${BOXEL_DB_PASSWORD:?}"
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 --set boxel_password="$BOXEL_DB_PASSWORD" <<'SQL'
CREATE ROLE boxel_derived LOGIN PASSWORD :'boxel_password';
CREATE DATABASE boxel_derived OWNER boxel_derived ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE boxel_derived FROM PUBLIC;
SQL
