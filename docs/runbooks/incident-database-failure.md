# Incident — database failure (spec ch. 22, 23)

PostgreSQL, the source of truth, is down, corrupted, or restored from backup. Redis holds only
caches and quotas and is never a source of balances.

## Detection

- `GET /v1/health` fails, the API answers server errors, workers stop advancing.
- Replication lag or storage alerts from the hosting (DEC-16 open: none configured yet).
- The ledger check fails in a way that suggests corruption (unbalanced transaction, projection
  mismatch everywhere).

## Owner

The engineering lead on duty. Finance joins before payments reopen.

## Immediate protection

1. Stop accepting new financial orders: take the API out of the load balancer (there is no
   read-only mode yet). Do not let a partial database accept debits.
2. Stop the workers so they do not retry against a broken database.
3. Do not run ad-hoc `UPDATE` or `DELETE` on ledger tables. The application role cannot; nobody
   else should.

## Evidence

Database logs, the time of the last confirmed transaction, the last good backup and its WAL
position, the list of orders created around the failure.

## Communication

Customers in the app and on status channels: payments are paused, balances are safe, nothing to
repeat. Partners (bank, billers) about the pause. Regulatory notifications are assessed by the
authorised persons; no deadline is set here.

## Recovery

1. Fail over to the replica or restore the last backup and replay the WAL to the latest point.
2. Before reopening payments (spec ch. 22 "Sauvegardes et reprise"):
   - check the last orders engaged and their external references with the partners;
   - run the ledger check (`ledger-check` worker) and resolve every finding;
   - make sure no withdrawal code, authorization or idempotency key already consumed becomes
     usable again (they are stored as consumed in the same database; a restore to an older point
     needs the partner records to rebuild their state);
   - reconcile the confirmations sent during the incident.
3. Keep the circuits whose state is still uncertain stopped ([emergency stop](emergency-stop.md)).

## Final verification

- The ledger check passes and the trial balance is zero per currency.
- Orders of the window all have a final status or a reconciliation item.
- A restore test is planned again (spec ch. 22: restore tested, not assumed).
- Post-incident review: cause, recovery time against the 60-minute target, corrective actions.
