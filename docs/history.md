# History and Undo

For whoever runs the API. A website store can keep a save point for each edit, which its owner can undo in WordPress under **Tools > History**. Its database then runs on [Dolt](https://www.dolthub.com/), a MySQL-compatible database that keeps every change, instead of MariaDB.

## Turning it on and off

`PUT /v1/tenants/history` with `{"history": true}` (or `false`) records the choice on the tenant (`tenants.history`, shown as `history: true`), sets it Pending and queues `tenant.history`. Only website stores built by AnyPress, for now: a site moved in keeps its own plugins (a shop's orders among them), and a store whose site type is missing or private is refused too. A store busy with another change answers 409. Sending what the store already has changes nothing.

The job moves the store's database across (the provisioner's `setHistory`):

1. A snapshot of the running database and files, to `history/<store id>.zip` in the bucket.
2. The store's compose file on the other database (`renderCompose`'s `database: 'dolt'`: `dolthub/dolt-sql-server`, with `WAAS_DATABASE=dolt` and `ANYPRESS_HISTORY=true` for the agent and AnyPress Client), and one restart.
3. The snapshot restored there. On Dolt the restored database is one save point, "Store restored".
4. The Service's description gets `, history`, and the snapshot is deleted.

The old database's volume is left as it was. If the restart or the restore fails, the store goes back to its old compose file and database and runs as before; once the job has used its retries the tenant shows Failed with `history` back to what the store has. A retry first puts a store left on the other, empty database back on its own, so the snapshot is always of the store's data.

Changes made on the store between the snapshot and the restore (a minute or two) are not carried across.

## What stays the same

- Snapshots, backups and downloads are `database.sql` files any MariaDB or MySQL loads. The agent dumps a Dolt database itself (`export_db` in `agent.php`), since mariadb-dump can't read one (dolthub/dolt#12793), and drops MariaDB-only lines when it loads one.
- A move to another version, a new store setup and a resize keep the store on Dolt.
- The Dolt check (`.github/workflows/dolt-check.yml`, `templates/anypress-store/dolt-check/`) builds every site type on MariaDB and on Dolt from the same compose file, crawls both, checks History's save points and Undo, and restores a backup taken on Dolt on MariaDB, comparing every row. The **Update pins** workflow moves the Dolt version in `compose.ts`; the check runs on that pull request.

## In the store

AnyPress Client (`packages/anypress-client/src/Features/History.php` in anypress-plugins) does the rest: a save point named after each edit (a post, a menu, the Customizer, a theme or plugin change, a setting saved on a settings screen), an hourly save of everything else, a nightly clean-up, and Undo, which reverts one save point and is refused when a later edit changed the same things.
