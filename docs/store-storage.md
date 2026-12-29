# Store storage check (daily)

Each store measures its own storage once a day in WordPress (the plan mu-plugin), and refuses uploads once it is over its plan's storage. If that measurement fails, the store keeps its last number, so it can refuse uploads it should take, or take uploads past its limit. Once a day the API measures every store as well and flags any store that needs a look.

| | |
|---|---|
| When | Daily at 12:30 UTC, after the nightly backups and store moves, pg-boss schedule on the `storage-check` queue (`STORAGE_CHECK_SCHEDULE` to change). |
| Which stores | Every live store (Done), three at a time. |
| How | `Provisioner.measureStorage`. On Coolify: the store agent's `usage` operation measures the files and the database (for a store with History, from Dolt's table data rather than `information_schema`, which Dolt overstates), and reports when the store last measured itself and why its last measurement failed. For a store with History it also runs `du -sb /var/lib/dolt` in the store's database container, the disk Dolt's history takes. Nothing is restarted or changed on the store. |
| Result | One `store_storage` row per store: the reading (`bytes`, `dolt_bytes`), the store's own last measurement and error, the check's own error, the flags and `checked_at`. A failed measurement keeps the last reading. |
| Flags | `measure_failed`: the API could not measure the store. `self_check_failed`: the store's own daily measurement failed. `self_check_stale`: the store hasn't measured itself in two days (a store made in the last two days is left alone). `near_limit`: 90% of the plan's storage or more, storage packs counted. `jumped`: three times the last reading, and 1 GB or more bigger. `dolt_disk`: History's database takes more disk than the plan's whole storage. |
| Alerts | When a store gets a flag it didn't have the day before, the platform admins get a notice in the dashboard's bell (and as a push, when they turned pushes on) and an email to `JOB_ALERT_EMAILS` (else `APPLICATION_NOTIFY_EMAILS`) through the sign-in email settings. The same flags the next day send nothing. `/health` reports `storage: { ok }`: false while any store has flags, or when no store was checked in two days while there are live stores. Like `jobs`, it never makes `/health` itself fail. A keyword monitor on `"storage":{"ok":true` alerts on it. |
| On/off | On by default, with any provisioner. `STORAGE_CHECK=off` turns it off (and removes the schedule). |
