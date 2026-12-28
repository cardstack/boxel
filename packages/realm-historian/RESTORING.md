# Restoring a realm's history

The runbook for bringing back a realm's history repo that is lost or
corrupted, and for catching a realm up after an outage that outlasted the
journal's retention. The commands are written for staging; production differs
only in the account, cluster and file system, noted where they appear.

## What is backed up, and the recovery targets

| State                                                                                                                                            | Where                                                                                                             | Backup                                                                                                                                             | Retention                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| History repos, one per realm                                                                                                                     | `/persistent/realm-history/<realm id>.git` on the realm server's EFS file system (staging `fs-08120fae21cb098c1`) | EFS automatic backups (`aws_efs_backup_policy` in cardstack/infra `configs/boxel-realm-server/base`), daily, into `aws/efs/automatic-backup-vault` | 35 days                           |
| Journal (`realm_change_events`, `realm_change_event_paths`), cursors and status (`realm_history_state`), path state (`realm_history_path_state`) | the realm server's RDS database                                                                                   | RDS automated backups with point-in-time restore                                                                                                   | staging 3 days, production 7 days |

- **RPO for a lost repo:** no revision is lost when the repo is restored
  within the journal's retention (`--journalRetentionHours`, 7 days) of the
  backup it comes from. The journal still holds every event after the
  backup's HEAD, and they are recorded again with their authors and times.
  What is lost is the content of intermediate states: an event is recorded
  again from the file as it is on disk now, so every write but the last to a
  path since the backup records `(content not kept)`. With the daily backup
  that is at most a day of intermediate content. Events older than the
  retention period that the cursor had passed are gone; what they changed is
  recorded as one gap revision (`Boxel-Gap: true`).
- **RTO for one realm:** about 10 minutes from deciding to restore to the
  realm recording again. The staging drill on a small repo took 5 minutes
  from the restore request to the first caught-up revision: 95 s for the
  restore job, seconds to copy, check and run the script, and 2.5 minutes for
  the realm-historian rollout. A large repo's restore job takes longer. Other
  realms keep recording throughout: only the restored realm is stalled.
- **Postgres** has its own RPO of minutes (point-in-time restore). A
  database restored to an earlier time loses the events written after that
  time, and its journal then hands their `seq` values out again, while the
  repos' later revisions still name them in `Boxel-Journal-Seq`. realm-historian's
  HEAD check would take a new event with a reused `seq` for one the repo
  already holds and move the cursor past it. So before the realm server
  writes to a restored database, move the journal's sequence past every `seq`
  a repo names (the highest `Boxel-Journal-Seq` at any repo's HEAD), then set
  `gap_pending` and ask for a sweep on every recorded realm, as in
  [the last section](#catch-up-after-an-outage-that-outlasted-the-journals-retention):

  ```sql
  SELECT setval('realm_change_events_seq_seq', <highest seq a repo names>);
  ```

## How a lost repo shows up

A realm whose repo can't be committed to (removed, corrupted, disk full) is
marked stalled, and the other realms carry on:

- realm-historian logs `recording <realm url> stalled: <reason>` and a
  `kind: "stalled"` record on `boxel:realm-history`;
- its `realm_history_state` row has `status = 'stalled'` and the reason in
  `stalled_reason`:

```sql
SELECT registry.url, state.realm_id, state.stalled_reason, state.head
FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
WHERE state.status = 'stalled';
```

A realm that is stalled stays stalled until its row is set back to `ok` and a
task starts or takes over its shard. Its events stay in the journal meanwhile:
retention never deletes an enabled realm's unrecorded events.

A repo can also be corrupted without the realm stalling, since a running
recorder holds HEAD's tree in memory and doesn't reread old objects. `git
fsck --strict` on the repo finds it. Treat a repo that fails fsck as lost.

## Clear a stall whose repo is fine

Not every stall means a lost repo. A failure reading the realm's own files,
such as `ESTALE` when another realm-server task renamed a newer write over a
file the recorder had open, stalls the realm too. When `git fsck --strict`
passes and `refs/heads/main` equals the row's `head`, nothing needs
restoring: set `status` back to `ok` and restart realm-historian (step 5
below). The new task reads the realm's events again from its cursor.

```sql
UPDATE realm_history_state SET status = 'ok', stalled_reason = NULL
WHERE realm_id = '<realm id>' AND status = 'stalled';
```

## Restore one realm's repo

Every command runs either from a machine with the `cardstack-mfa` AWS profile
(production: `cardstack_prod-mfa`, cluster `production`) or inside the
realm-historian container through ECS Exec:

```sh
TASK=$(aws --profile cardstack-mfa ecs list-tasks --cluster staging \
  --service-name boxel-realm-historian-staging --query 'taskArns[0]' --output text)
hx() {
  aws --profile cardstack-mfa ecs execute-command --cluster staging \
    --task "$TASK" --container boxel-realm-historian --interactive \
    --command "sh -c '$1'"
}
```

In the container the package is `/realm-server/packages/realm-historian`,
the history root `/persistent/realm-history`, and the `PG*` variables reach
the database.

### 1. Make sure the realm is stalled

If `status` is already `stalled`, go on. Otherwise its recorder may still be
running, and would race the restore: stall it and restart realm-historian so
no task records it.

```sql
UPDATE realm_history_state
SET status = 'stalled', stalled_reason = 'restoring its repo from a backup'
WHERE realm_id = '<realm id>';
```

```sh
aws --profile cardstack-mfa ecs update-service --cluster staging \
  --service boxel-realm-historian-staging --force-new-deployment
```

Wait for the new task to log `<realm url> is stalled, so it isn't recorded`
when the realm's next event arrives, or simply for the deployment to finish.

### 2. Pick a recovery point and restore the repo's directory

```sh
FS=fs-08120fae21cb098c1
aws --profile cardstack-mfa backup list-recovery-points-by-resource \
  --resource-arn arn:aws:elasticfilesystem:us-east-1:680542703984:file-system/$FS \
  --query 'RecoveryPoints[].[CreationDate,Status,RecoveryPointArn]' --output text
```

Use the newest `COMPLETED` one taken while the repo was healthy.

The vault's access policy, which AWS creates, denies `backup:StartRestoreJob`
to everyone, so restores stay deliberate. Take that action out of the deny for
the restore, and put the policy back as soon as the restore job completes:

```sh
V=aws/efs/automatic-backup-vault
aws --profile cardstack-mfa backup get-backup-vault-access-policy \
  --backup-vault-name $V --query Policy --output text > vault-policy.json
jq '.Statement[0].Action -= ["backup:StartRestoreJob"]' vault-policy.json \
  > vault-policy-unlocked.json
aws --profile cardstack-mfa backup put-backup-vault-access-policy \
  --backup-vault-name $V --policy file://vault-policy-unlocked.json
```

Restore just the repo's directory into the same file system:

```sh
aws --profile cardstack-mfa backup start-restore-job \
  --recovery-point-arn <recovery point arn> \
  --iam-role-arn arn:aws:iam::680542703984:role/service-role/AWSBackupDefaultServiceRole \
  --resource-type EFS \
  --metadata '{"file-system-id":"'$FS'","newFileSystem":"false","Encrypted":"false","PerformanceMode":"generalPurpose","CreationToken":"'$(uuidgen)'","ItemsToRestore":"[\"/realm-history/<realm id>.git\"]"}'
aws --profile cardstack-mfa backup describe-restore-job --restore-job-id <id> \
  --query '[Status,PercentDone]'
```

When the account has no `AWSBackupDefaultServiceRole`, run the restore from
the AWS Backup console, which creates that role, or pass another role AWS
Backup can assume for EFS restores.

AWS Backup writes it to
`/persistent/aws-backup-restore_<time>/realm-history/<realm id>.git`. Once the
job is `COMPLETED`, put the vault's policy back:

```sh
aws --profile cardstack-mfa backup put-backup-vault-access-policy \
  --backup-vault-name $V --policy file://vault-policy.json
```

### 3. Put the restored repo in place

Move whatever is at the repo's path aside, never delete it first: a stalled
recorder's last write leaves loose objects there in a directory that is no
longer a repo. Then copy the restored repo in and check it.

```sh
hx 'R=/persistent/realm-history/<realm id>.git; \
  [ -e $R ] && mv $R $R.lost-$(date -u +%Y%m%dT%H%M%SZ); \
  cp -a /persistent/aws-backup-restore_<time>/realm-history/<realm id>.git $R && \
  git --git-dir=$R fsck --strict && git --git-dir=$R rev-parse refs/heads/main'
```

If fsck fails on the restored copy, as it can for a backup taken during a
commit or a maintenance pass, go back to step 2 with the recovery point before
it.

### 4. Point the realm's state at the restored repo

```sh
hx 'cd /realm-server/packages/realm-historian && \
  node scripts/restore.ts <realm url> --historyRoot=/persistent/realm-history'
```

The script refuses a realm that isn't stalled. In one transaction it sets
`head` to the restored `main`, moves the cursor back to the newest journal
event the restored revisions cover, rebuilds `realm_history_path_state` from
HEAD's tree, sets `gap_pending`, asks for a sweep, and sets `status` back to
`ok`. It prints the old and new HEAD and cursor and how many events will be
recorded again. It reads every file of HEAD, one git process each, so a realm
of tens of thousands of files takes minutes.

### 5. Restart realm-historian

ECS starts the new task, waits for it to pass its health check, then stops the
old one, which releases the shard's lease. The realm records again a few
seconds after that, about 2.5 minutes after the command.

```sh
aws --profile cardstack-mfa ecs update-service --cluster staging \
  --service boxel-realm-historian-staging --force-new-deployment
```

The new task loads the realm from the new cursor and records the journal's
later events, one revision per group as before. The realm's next reconcile
pass, which runs before its next revision and at once when nothing is
waiting, records as a gap revision the writes the journal no longer holds
whose file meta agrees with the disk, and otherwise just clears
`gap_pending`. The sweep the script asked for then records whatever is left,
such as edits that bypassed the realm server, as unattributed external
changes.

### 6. Check the catch-up

- realm-historian logs `recorded <sha> for <realm url>` for the events after
  the restored HEAD, and the `backlog` query in the README's
  [Telemetry and liveness](README.md#telemetry-and-liveness) section shows
  no events left for the realm.
- `realm_history_state` has `status = 'ok'`, `gap_pending = false`, and
  `head` equal to the repo's `refs/heads/main`.
- HEAD matches the realm's files on disk:

```sh
hx 'R=/persistent/realm-history/<realm id>.git; D=<realm directory>; \
  git --git-dir=$R -c core.quotePath=false ls-tree -r refs/heads/main | \
  while read m t id p; do \
    [ "$(git --git-dir=$R hash-object "$D/$p")" = "$id" ] || echo "differs: $p"; done'
```

A size-only entry reports `differs: <path>/.realm-history-size-only`, which
is expected; so does a path with a tab or leading spaces, which this loop
can't read.

- A new write to the realm is recorded.

Once the realm records again, remove the `.lost-*` directory and the
`aws-backup-restore_*` directory.

## Catch up after an outage that outlasted the journal's retention

When realm-historian was down, or a realm was stalled with recording off,
for longer than `--journalRetentionHours`, retention may have deleted events
the realm's cursor had already passed, but never unrecorded events of an
enabled realm. So a realm that stayed enabled catches up on its own when
realm-historian runs again: its recorder reads every event after its cursor.

Events are lost only for a realm whose recording was turned off, since
retention deletes a disabled realm's events. Turning its recording back on
sets `gap_pending` by a trigger, and the next reconcile pass records the
difference between the realm's files and its path state as one gap revision.
To force the same for any realm, for instance after restoring the database to
an earlier time:

```sql
UPDATE realm_history_state SET gap_pending = true WHERE realm_id = '<realm id>';
```

and request a sweep too, which also catches edits that bypassed the realm
server:

```sql
UPDATE realm_history_state SET sweep_requested_at = now() WHERE realm_id = '<realm id>';
```
