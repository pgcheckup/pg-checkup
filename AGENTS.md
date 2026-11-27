# pg-checkup for AI agents

Read-only checkup for PostgreSQL 12+. Use it when a user reports a slow database, high CPU, a growing disk, too many connections, lock waits, or wants a migration or row-level security checked.

## Run

```bash
npx pg-checkup@latest --json --no-input > checkup.json
```

- Reads `DATABASE_URL` from the environment, `.env.local` or `.env`. Don't ask for a password in the chat.
- stdout is JSON; progress goes to stderr.
- Exit 0: done. Exit 2: could not connect, so run `npx pg-checkup doctor`. Exit 1 only with `--fail-on`.

## Read

`findings[]` is sorted. Each has `id`, `severity` (critical, warning, info), `priority` (now, next, watch), `title`, `fix` and `evidence` (the tables, indexes or queries involved).

Tell the user the `now` findings first, name the objects from `evidence`, and give the fix as SQL for their schema. Don't apply changes to production without asking.

## Safety

Read-only session, 15 s per query, no table rows read. `npx pg-checkup role` prints SQL for a `pg_monitor`-only login. `npx pg-checkup sql` prints every query.

More: https://pgcheckup.com/docs/agents
