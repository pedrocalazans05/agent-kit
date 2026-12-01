---
name: postgres-cli
description: >-
  Run PostgreSQL CLI diagnostics, schema inspection, index/lock checks, and
  EXPLAIN (ANALYZE, BUFFERS) query-plan analysis using local PostgreSQL 19
  binaries (psql, pg_dump, pg_isready). Use during SQL optimization, N+1 or slow
  query investigations, index design, migration review, or database debugging.
---

# PostgreSQL CLI Diagnostics & Query Analysis (`psql`)

Use the local PostgreSQL binaries (`D:\Development\postgresql-19.0-1-windows-x64-binaries\pgsql\bin`) to replace SQL performance guesses with observed execution plans and catalog facts.

## 1. Preflight & Windows Runtime Hygiene

1. **Verify CLI availability:**
   ```powershell
   psql --version
   ```
   On Windows, if `psql` is not in the inherited `PATH`, refresh `PATH` from the Registry or fall back directly to the installed binaries directory:
   ```powershell
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
   # Fallback if still missing:
   $env:Path = "D:\Development\postgresql-19.0-1-windows-x64-binaries\pgsql\bin;$env:Path"
   psql --version
   ```
2. **Non-interactive safety flags:** Always pass `-X` (`--no-psqlrc`), `-v ON_ERROR_STOP=1`, and `-P pager=off` so user init scripts and pagers never hang or alter behavior.
3. **Secret hygiene:** Never hardcode, echo, or paste `DATABASE_URL` credentials or `PGPASSWORD` values into logs, scratch files, commits, or the final report. Pass connection parameters via existing environment variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, or `DATABASE_URL`).
4. **Target awareness (blast radius):** Confirm whether the target is local/dev, staging, or production before executing anything. Treat staging/production as strictly read-only unless explicitly authorized for a specific operation.

## 2. Safe Query-Plan Analysis (`EXPLAIN`)

Set a `statement_timeout` so diagnostic queries never stall a database, and **always wrap `EXPLAIN ANALYZE` of write statements inside a rolled-back transaction**:

```powershell
# Safe read-only execution plan with buffer I/O stats (shows actual time, rows, heap fetches, shared hit/read)
psql -X -P pager=off -v ON_ERROR_STOP=1 -c "SET statement_timeout = '10s'; EXPLAIN (ANALYZE, BUFFERS, VERBOSE) SELECT ...;"

# Structured JSON plan (pipe into jq for automated inspection)
psql -X -t -A -v ON_ERROR_STOP=1 -c "SET statement_timeout = '10s'; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT ...;" | jq '.[0].Plan'

# Non-destructive EXPLAIN ANALYZE for INSERT / UPDATE / DELETE (ALWAYS roll back)
psql -X -P pager=off -v ON_ERROR_STOP=1 -c "BEGIN; SET LOCAL statement_timeout = '10s'; EXPLAIN (ANALYZE, BUFFERS) UPDATE ...; ROLLBACK;"
```

What to inspect in the plan:
- **Estimated vs. actual rows:** Large mismatches indicate stale statistics (`ANALYZE <table>`), skewed data, or correlated predicates needing extended statistics (`CREATE STATISTICS`).
- **Scan & join choices:** Unintended `Seq Scan` on large tables, `Sort` spilling to disk (`external merge`), `Hash Join` batches > 1, or high `Rows Removed by Filter`.
- **I/O & caching:** Compare `Buffers: shared hit` vs. `shared read` and `Heap Fetches` on `Index Only Scan`.

## 3. Schema, Index & Runtime Inspection

```powershell
# Quick connectivity check
pg_isready -h localhost -p 5432

# Full table definition, indexes, constraints, and triggers
psql -X -P pager=off -c "\d+ public.my_table"

# Schema-only snapshot (no data) for diffing or migration review
pg_dump --schema-only --no-owner --no-privileges > schema-snapshot.sql

# Index usage and table/index sizes
psql -X -P pager=off -c "
SELECT schemaname, relname, indexrelname, idx_scan,
       pg_size_pretty(pg_relation_size(indexrelid)) AS index_size
FROM pg_stat_user_indexes
ORDER BY pg_relation_size(indexrelid) DESC
LIMIT 20;"

# Active long-running queries and lock waits
psql -X -P pager=off -c "
SELECT pid, state, wait_event_type, wait_event, now() - query_start AS duration, left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle' AND pid <> pg_backend_pid()
ORDER BY duration DESC;"
```

## 4. Migration Safety & Verification

- Check locking impact before recommending DDL (e.g., prefer `CREATE INDEX CONCURRENTLY`, expand/contract for column renames/type changes, `NOT VALID` + `VALIDATE CONSTRAINT` for new checks/FKs on large tables).
- Clean up any temporary SQL or schema dump files before finishing.
- In the final report, separate **observed** plan metrics (execution time, buffers, row counts, dataset size) from **inferred** production impact (dev row counts and warm caches rarely match production scale).
