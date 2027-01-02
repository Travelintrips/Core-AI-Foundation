# Internal Core AI SOP_READ — isolated source candidate

SOP v1.2.2, source commit ba367396384838cf99d226d2b68236f690011170, blob 9cff9dc9aabb9328815904d76ec87371412d537b.

The actual internal claim service adds a fresh UUID on each eligible attempt in the claim transaction. The actual executeJob boundary admits only a dedicated no-op QA job when the explicit QA mode is enabled, and calls a one-shot database authority before any handler. Existing deployments default OFF; wrong environment or global-switch configuration fails closed. No receipt can be supplied in job payload to satisfy the DB authority.

The SQL files are **disposable fixture**, not migrations or production grants. The verifier fixture role is isolated from the executor and consumes a fresh, exact matching receipt once. The fixture simulates trusted receipt ingress; it does not prove native runtime attestation for the new internal attempt. Local Node 24: six new gate tests PASS. VPS disposable PG17 (PID 2372003): six new authority cases PASS, exit 0. Existing PASS tests not manually replayed.

Release HOLD: do not merge/deploy this candidate during B001-06 recovery. No global worker/dispatcher enablement, no active DB role/schema mutation, no PROD. Full runtime acceptance still requires real authoritative assignment and independently verified SOP_READ receipt ingress for each job, exact schema integration and safe deployment, plus live negative/positive acceptance. Do not interpret this QA fixture or static wiring as all-jobs PASS.
