# History and Undo

For whoever runs the API. A website or Headless store can keep a save point for each edit, which its owner can undo in WordPress under **Tools > History**. Its database then runs on [Dolt](https://www.dolthub.com/), a MySQL-compatible database that keeps every change, instead of MariaDB.

## Turning it on and off

`PUT /v1/tenants/history` with `{"history": true}` (or `false`) records the choice on the tenant (`tenants.history`, shown as `history: true`), sets it Pending and queues `tenant.history`. Only website and Headless stores built by AnyPress, for now (an undo only touches pages, posts, menus, terms, comments and options, never contacts or tickets; a Headless store has FluentCart and Headless FluentCart, and AnyPress Client refuses to undo a save point that changed a shop product, so products and their prices stay as they are): a site moved in keeps its own plugins (a shop's orders among them), and a store whose site type is missing or private is refused too. The platform's own admins (`PUT /admin/tenants/{id}/history` without a product scope) may turn it on for any store, such as a shop of your own with no site type, once you have checked that store on Dolt. A store busy with another change answers 409, and a store with History on can't change its site type to another until History is off (400). Sending what the store already has changes nothing.

The job moves the store's database across (the provisioner's `setHistory`):

1. The store fenced (the agent's `history-fence`): WordPress answers every page, wp-admin and REST call with "Briefly unavailable" (its `.maintenance` file) and cron waits, so nothing changes the database from here until step 5.
2. A snapshot of the database and files, to `history/<store id>.zip` in the bucket.
3. The store's compose file on the other database (`renderCompose`'s `database: 'dolt'`: `dolthub/dolt-sql-server`, with `WAAS_DATABASE=dolt` and `ANYPRESS_HISTORY=true` for the agent and AnyPress Client), and one restart.
4. The snapshot restored there. On Dolt the restored database is one save point, "Store restored".
5. The Service's description gets `, history`, the fence is lifted (cron starts again if it ran before) and the snapshot is deleted.

The old database's volume is left as it was. If the restart or the restore fails, the store goes back to its old compose file and database and runs as before; a restore that fails part-way keeps the store's cron, suspension and hold flags as they were. If the description can't be saved the fence stays, so the old database still has every edit. A retry first puts a store left on the other database back on its own, so the snapshot is always of the store's data. Once the job has used its retries, the store is put on the database its description names and unfenced (`settleHistory`), and the tenant shows Failed with `history` saying which database that is. WordPress ignores the `.maintenance` file half an hour after the fence went up, so a move that stops without lifting it can't keep the site down longer.

The site is unavailable for the move (a minute or two). Snapshots and downloads of a running store read every table as of one moment (`--single-transaction` on MariaDB, a consistent-snapshot transaction on Dolt).

## What stays the same

- Snapshots, backups and downloads are `database.sql` files any MariaDB or MySQL loads. The agent dumps a Dolt database itself (`export_db` in `agent.php`), since mariadb-dump can't read one (dolthub/dolt#12793), and drops MariaDB-only lines when it loads one.
- A move to another version, a new store setup and a resize keep the store on Dolt.
- The Dolt check (`.github/workflows/dolt-check.yml`, `templates/anypress-store/dolt-check/`) builds every site type on MariaDB and on Dolt from the same compose file, crawls both, checks History's save points and Undo, and restores a backup taken on Dolt on MariaDB, comparing every row. The **Update pins** workflow moves the Dolt version in `compose.ts`; the check runs on that pull request, and its merge builds the API image again (`after-merge-also`).

## In the store

AnyPress Client (`packages/anypress-client/src/Features/History.php` in anypress-plugins) does the rest: a save point named after each edit (a post, a menu, the Customizer, a theme or plugin change, a setting saved on a settings screen), an hourly save of everything else, a nightly clean-up, and Undo, which reverts one save point and is refused when a later edit changed the same things.
