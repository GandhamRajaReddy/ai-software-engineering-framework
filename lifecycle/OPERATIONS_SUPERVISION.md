# Operating the qualified single-host profile

This runbook is for `node-http-single-host-v1` on a trusted Linux Docker host. The
framework ships an **operator-installed** systemd service and timer; it does not
install services, provision accounts, change Docker, configure ingress, or send
alerts automatically. A real host restoration rehearsal and external monitoring
remain deployment qualification requirements.

## What the supervisor can do

`asef supervise --config /absolute/operations.json` runs one bounded observation.
It authenticates release state, checks the approved artifact identity and probes
health, readiness and the contract's GET business cases under the release lock.
With `mode: "recover-approved"`, a failed observation invokes the existing release
recovery operation once and then independently observes the resulting endpoint.
The JSON result and exit status distinguish healthy, inactive, unavailable and
failed recovery. An empty destination is never healthy. A deliberately stopped
release is not restarted.

This command cannot generate code, spend provider budgets, approve a candidate or
promote a new image. Recovery can only use retained independently approved images.
`--check-only` restricts the invocation to observation even if repair is enabled
in the configuration. During recovery, the existing release controller runs the
full acceptance contract; observation alone uses GET cases.

## Explicit installation

Use a dedicated trusted `asef` account. Docker access is a host-administrator trust
boundary; systemd filesystem restrictions do not make Docker access unprivileged.
The operator's private signing key belongs on a separate signing machine. The
supervisor needs no model credential, approval token or witness bearer token.

1. Verify the npm archive's SHA-256 and install it in an immutable versioned path,
   such as `/opt/asef/releases/<archive-sha256>/`. Set `/opt/asef/current` to the
   installed package directory containing `bin/asef.js`. Keep this directory and
   symlink writable only by the host administrator. Install the qualified Node
   runtime at a trusted path in `/usr/local/bin:/usr/bin:/bin`.
2. Use `/srv/asef/greeting/product` for the product and
   `/var/lib/asef/greeting/release` for the controller. The latter and its keys must
   be owned by `asef`, mode `0700`/`0600`, outside the product. Adjust the instance
   name and paths consistently if these differ. Keep the runtime images and the
   active/previous approved image IDs available locally.
3. Copy `operations/operations.example.json` to
   `/etc/asef/greeting/operations.json`, owned by `asef`, mode `0600`. Keep the parent
   configuration directory administrator-owned and not writable by the generated
   product. Begin with `mode: "observe"`; set `expectActive: true` when a service is
   expected to serve. Change to `recover-approved` only after rehearsing recovery.
4. Copy the three files under `operations/systemd/` to `/etc/systemd/system/` and
   inspect their paths, account, timeout and write allowlist. The service can write
   `/var/lib/asef/<instance>` and private temporary files; it reads the product.
5. As the controller account, execute the installed CLI with `--check-only` and
   inspect its JSON result. An unhealthy or absent expected release exits nonzero.
6. As the host administrator, explicitly install and start the timer:

```sh
systemd-analyze verify /etc/systemd/system/asef-release@.service /etc/systemd/system/asef-release@.timer /etc/systemd/system/asef-release-alert@.service
systemctl daemon-reload
systemctl enable --now asef-release@greeting.timer
systemctl start asef-release@greeting.service
systemctl status asef-release@greeting.timer asef-release@greeting.service
journalctl -u asef-release@greeting.service --since '-10 minutes'
```

The timer runs after boot and one minute after the preceding observation finishes;
observations do not overlap. It runs independently of provider execution and does
not resume an interrupted generation pipeline. Its 300-second service limit is a
ceiling, not a promised recovery time. Choose a contract and polling interval that
fit the application's recovery objective. A timed-out Docker client can leave an
accepted daemon operation running; a later authorized recovery reconciles intent.

The example alert unit records a local error via `logger`. It is **not external
notification delivery**. Connect a host log collector or monitoring agent to this
event and to the service's nonzero exit status, and test that an operator receives
an alert. Configure a separate probe outside the host for the actual public
ingress/TLS endpoint. A healthy loopback gateway cannot prove public reachability.
Alert on sustained HTTP 503, readiness failure, missing timer execution, Docker
failure, witness unavailability, budget refusal and stale qualification evidence.

## Log retention and maintenance

Configure journald persistence and bounded disk usage on the host (for example,
`Storage=persistent`, `SystemMaxUse=512M`, `MaxRetentionSec=30day` in a host-reviewed
drop-in). Export operational logs off-host according to the application's policy.
Docker's log driver and retention must also be configured explicitly before
starting releases. Monitor disk space and test that log exhaustion does not erase
authority or leave a release transition falsely marked complete.

Never rotate/truncate the authenticated execution budget or release event journals
with logrotate. They are authority/evidence, not disposable console logs. Retain
the package archive, contract and acceptance cases, source snapshot, operator
public keys and approval attestations, active/previous image archives, controller
keys, event history, and independent witness records for each retained release.
Do not place signing private keys or provider credentials in this backup bundle.

Before planned maintenance, disable the timer, request pipeline pause, and verify
that the owning controller has exited. Acquire the normal release lock while
taking a consistent controller snapshot; do not copy a changing journal and
pretend it is a complete backup. Existing approved containers can continue serving
while controller work is quiescent. Resume supervision after maintenance.

## Backup and restoration qualification

Choose an encrypted off-host backup system with a separately controlled retention
policy. Protect the independent checkpoint witness separately from local authority:
restoring a matched old controller directory and an old witness would defeat the
anti-rollback assumption. A witness records the latest authority identity and
history hash; it does **not** contain enough information to reconstruct missing
execution records. Retain a current journal. If the journal is behind its witness,
block generation and restore a current authenticated journal; never delete the
witness, re-provision its controller ID, or increase budgets to make the error go
away.

Rehearse the following on a disposable host before external production operation:

1. Pin the same framework package, runtime images and absolute ownership paths.
   Restore encrypted release state, contracts, keys, retained images and complete
   execution authority from a quiescent backup. Keep public ingress disconnected.
2. Verify local authority against the **existing independent** witness using the
   normal authenticated read path. Test both a current backup and an intentionally
   older complete local backup. The older authority must block resume and spending.
3. Run `asef supervise --config ... --check-only`. Run the explicitly authorized
   `recover-approved` observation only after authenticating the retained release
   state. Confirm exact image identity and all independent acceptance cases.
4. Stop/restart Docker, interrupt an in-progress recovery, and restart the host.
   Verify that the installed timer resumes, a healthy approved destination returns,
   and no new candidate is signed or promoted. Make both retained images unhealthy
   and verify HTTP 503 plus an externally delivered alert.
5. Test an explicit `asef deploy stop --target production --dir ...`; subsequent
   supervisor runs must not resurrect the stopped release. Restore it only through
   an intentional operator deployment workflow.
6. Record backup identifier, archive/image hashes, witness head, restoration time,
   maximum observed outage, probe results, alert receipt and operator identity.
   Reconnect ingress only after approval of those results.

Framework CI checks supervisor decisions and the installed Docker CLI recovery
path. Unit-file syntax validation is separate from starting systemd on a real
operator host. This repository does not claim a completed external host reboot,
off-host backup restoration, alert-delivery rehearsal, or an application SLO.

References: [systemd timers](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)
and [systemd execution restrictions](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html).
