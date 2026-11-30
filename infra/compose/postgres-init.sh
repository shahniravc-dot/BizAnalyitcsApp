#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v app_password="$PGAPP_PASSWORD" -v auth_password="$PGAUTH_PASSWORD" -v worker_password="$PGWORKER_PASSWORD" <<'SQL'
CREATE ROLE commerce_app LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE commerce_auth LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE commerce_worker LOGIN NOSUPERUSER NOBYPASSRLS;
SELECT format('ALTER ROLE commerce_app PASSWORD %L', :'app_password') \gexec
SELECT format('ALTER ROLE commerce_auth PASSWORD %L', :'auth_password') \gexec
SELECT format('ALTER ROLE commerce_worker PASSWORD %L', :'worker_password') \gexec
SQL
