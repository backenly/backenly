/**
 * Next.js instrumentation hook — runs once per server startup.
 * Registers Sentry for Node.js (server) and Edge runtimes.
 * Also starts the cron scheduler for self-hosted deployments (Hetzner/PM2)
 * where Vercel Cron is unavailable.
 *
 * Every minute the scheduler runs two things in parallel:
 *   1. runDueCronJobs()  — user-defined AiFunction cron jobs
 *   2. runSystemTasks()  — platform housekeeping:
 *        • retry failed outbound webhooks
 *        • detect and fail stuck background jobs
 *        • process the background job queue
 *        • auto-provision daily log-cleanup jobs
 *
 * Docs: https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // FIRST, before Sentry, the scheduler, or anything that could start doing
    // work. A cloud deployment missing its private overlay must not reach the
    // point of serving a request: the single-tenant resolver it would otherwise
    // fall back to treats every authenticated account as the operator of the
    // project it asked for. A no-op unless BACKENLY_EDITION is explicitly cloud,
    // so OSS, local dev and CI are untouched.
    const { assertEditionCompositionOrExit } = await import('./lib/edition/cloud-extension')
    assertEditionCompositionOrExit('Next server')

    // This process is the web: its caps on connections differ from the
    // runtime's (lib/data-plane/process-kind.ts). Said here, before anything
    // opens one, because the deployed server's environment need not hold
    // NEXT_RUNTIME, which Next resolves when it builds this file.
    const { noteProcessKind } = await import('./lib/data-plane/process-kind')
    noteProcessKind('web')

    // Also before anything serves a request: a deployment that runs several
    // instances while the auth limiter keeps per-process counters has a
    // brute-force budget of (limit x instances) on every auth surface, and
    // nothing about raising a replica count would prompt anybody to notice.
    // Failing at startup is the point - the alternative is serving traffic
    // with a control that is quietly weaker than it reads.
    const { assertRateLimitStoreSupportsTopology, assertSharedStoreIsOperational } =
      await import('./lib/security/rate-limit-store')
    const { assertTrustedProxiesParse } = await import('./lib/security/client-ip')
    try {
      // Every per-address limit keys on the client address, which depends on
      // which proxies are trusted (lib/security/client-ip.ts).
      assertTrustedProxiesParse()
      assertRateLimitStoreSupportsTopology()
      // And then prove it. The check above reads configuration; this one makes
      // the store answer. A declared-but-unreachable Redis would otherwise boot
      // cleanly and fail closed on the first sign-in, which reports a typo as
      // an auth outage at the worst moment to be diagnosing one.
      const store = await assertSharedStoreIsOperational()
      console.log(`[RateLimit] ${store}`)
    } catch (err) {
      console.error('')
      console.error(err instanceof Error ? err.message : String(err))
      console.error('')
      process.exit(1)
    }

    await import('./sentry.server.config')

    // The usage ledger: replay any batch a previous process spooled on its way
    // down, and spool on SIGTERM so this process's own last counts survive the
    // shutdown Next.js runs after it. lib/usage/ledger.ts.
    const { startUsageLedger } = await import('./lib/usage/ledger')
    startUsageLedger()

    // Start the in-process cron scheduler.
    // On Vercel this is a no-op (VERCEL env is set); Vercel Cron calls
    // /api/cron/run-ai-jobs instead.  On self-hosted (Hetzner/PM2) this
    // is the only scheduler, so it must run here.
    if (!process.env.VERCEL) {
      const { default: nodeCron } = await import('node-cron')
      const { runDueCronJobs, runRegionalSystemTasks, runPlatformSystemTasks } = await import('./lib/services/cron-runner')

      // Every process schedules; only the one holding its region's scheduler
      // lock runs the jobs, so two instances (or an overlapping deploy) never
      // run a job twice. Every job below goes through this gate.
      // lib/scheduler/leader.ts.
      const { startSchedulerLeadership, leaderOnly, isSchedulerLeader } = await import('./lib/scheduler/leader')
      const { serviceRegion } = await import('./lib/data-plane/serving')
      const { HOME_REGION } = await import('./lib/regions')

      // One scheduler per region. A region's jobs see only that region's
      // projects (lib/data-plane/serving.ts); the platform's own work is
      // scheduled in the home region alone. A service region this build does
      // not know starts no leadership at all, so nothing here ever runs: a typo
      // must not make a Virginia worker run Mumbai's billing.
      let region: ReturnType<typeof serviceRegion> | null = null
      try {
        region = serviceRegion()
        startSchedulerLeadership({ region })
      } catch (err) {
        console.error(`[CronScheduler] NOT scheduling: ${err instanceof Error ? err.message : String(err)}`)
      }
      const home = region === HOME_REGION
      const cron = {
        // This region's projects: every region's scheduler runs these.
        schedule: (
          expression: string,
          task: () => unknown,
          options?: Parameters<typeof nodeCron.schedule>[2],
        ) => nodeCron.schedule(expression, leaderOnly(task), options),
        // The platform's own work (billing, usage, back office): scheduled in
        // the home region only, so it happens once however many regions run.
        platform: (
          expression: string,
          task: () => unknown,
          options?: Parameters<typeof nodeCron.schedule>[2],
        ) => (home ? nodeCron.schedule(expression, leaderOnly(task), options) : undefined),
      }

      // Mark cron scheduler as alive in process memory (for health checks)
      ;(globalThis as any).__cronSchedulerStartedAt = new Date().toISOString()

      cron.schedule('* * * * *', async () => {
        // Run user jobs and this region's system tasks in parallel —
        // independent failure domains
        await Promise.allSettled([
          runDueCronJobs().catch((err: any) =>
            console.error('[CronScheduler] User cron error:', err?.message)
          ),
          runRegionalSystemTasks().catch((err: any) =>
            console.error('[CronScheduler] System tasks error:', err?.message)
          ),
        ])
      })

      // Row events every five seconds as well: a captured row waited for the
      // minute's tick before its webhook and its functions saw it. Cheap when
      // idle (one indexed look per project with a row subscriber), and shared
      // with the minute's drain (lib/webhooks/capture.ts, drainRowEvents);
      // queued function runs then go at their own pace
      // (lib/services/ai-functions/run-queue.ts).
      cron.schedule('*/5 * * * * *', async () => {
        const { drainRowEvents } = await import('./lib/webhooks/capture')
        await drainRowEvents().catch((err: any) =>
          console.error('[CronScheduler] Row event drain error:', err?.message)
        )
      })

      // The platform's share at half past each minute: after the outbox drain
      // above has made each delivery's first attempt, so the retry pass sees
      // this minute's failures this minute (lib/services/cron-runner.ts).
      cron.platform('30 * * * * *', async () => {
        await runPlatformSystemTasks().catch((err: any) =>
          console.error('[CronScheduler] Platform system tasks error:', err?.message)
        )
      })

      // Each region's copy of what authorizes its projects' requests: the
      // changes since the last delivery and a new watermark, every few seconds,
      // from home (lib/auth-projection/deliver.ts). Off until
      // BACKENLY_AUTH_PROJECTION is set, which waits for every region's database
      // procedure to have run its auth-projection step.
      const { authProjectionMode, AUTH_PROJECTION_DELIVERY_SECONDS } = await import('./lib/auth-projection/mode')
      if (authProjectionMode() !== 'off') {
        const { deliverAuthProjection } = await import('./lib/auth-projection/deliver')
        cron.platform(`*/${AUTH_PROJECTION_DELIVERY_SECONDS} * * * * *`, async () => {
          await deliverAuthProjection().catch((err: any) =>
            console.error('[CronScheduler] Authorization projection error:', err?.message)
          )
        })
      }

      // ── Tier B: diagnose what Tier A escalated ─────────────────────────────
      //
      // This was MISSING here, and that is why no escalated finding has ever
      // carried a root-cause explanation in production.
      //
      // GET /api/cron/autonomy runs two passes: runReconciler (Tier A, acts) and
      // diagnoseEscalatedFindings (Tier B, explains). This in-process scheduler
      // is what actually runs on the box — the HTTP route is invoked by nothing
      // (no crontab entry, no systemd timer, zero hits in the nginx access log)
      // because Vercel-style cron declarations do not fire on a Hetzner VPS. So
      // Tier A was scheduled below and Tier B was simply left behind, and the
      // whole hypothesis/diagnosis engine under lib/autonomy/hypothesis/ never
      // executed. ReviewQueuePanel renders a diagnosis block for exactly this
      // data; it has always been empty.
      //
      // Slower cadence than the reconciler on purpose: this is the one autonomy
      // path that calls a model. It is self-capping (MAX_PER_TICK = 2 per
      // project) and skips findings that already carry a diagnosis, so a tick
      // with nothing escalated costs one indexed query per project.
      //
      // Every 10 minutes from :02, and Tiers C and D below from :04 and :06:
      // the three fleet passes used to start in the same second, with the
      // per-minute passes, the hourly storage snapshot and the usage ingest at
      // :00, :10 and :20, and together they held every connection of the
      // small pools a transaction then waited for (lib/db/transaction-defaults.ts).
      cron.schedule('2-59/10 * * * *', async () => {
        const { diagnoseEscalatedFindings } = await import('./lib/autonomy/escalation-diagnosis')
        const { getFleetScheduler } = await import('./lib/edition')

        const activeProjects = await getFleetScheduler().activeTargets()
        if (activeProjects.length === 0) return

        const CONCURRENCY = 5
        let diagnosed = 0
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          const results = await Promise.allSettled(
            batch.map(p => diagnoseEscalatedFindings(p.id)),
          )
          for (const r of results) {
            if (r.status === 'fulfilled') diagnosed += r.value
          }
        }
        if (diagnosed > 0) {
          console.log(`[EscalationDiagnosis] Wrote ${diagnosed} diagnosis/diagnoses`)
        }
      })

      // ── Sensor health: can the instruments still detect anything? ───────────
      //
      // Also previously unscheduled — checkSensorHealth was reachable only when
      // an agent called the MCP tool, so the loop never checked its own probes.
      // The failure it exists to catch is a probe returning [] because it is
      // BROKEN: detectMissingRls did that in every environment for months while
      // the dashboard rendered green, because "no findings" and "cannot detect
      // findings" are the same value. Running it records first-firings, which is
      // what promotes a probe from `unverified` to `clean` and makes its silence
      // mean something later.
      //
      // Daily, and after the observer's own pass, because it runs the full
      // desired-state diff per project.
      cron.schedule('40 0 * * *', async () => {
        const { checkSensorHealth, summariseSensorHealth } = await import('./lib/autonomy/sensor-health')
        const { getFleetScheduler } = await import('./lib/edition')

        const activeProjects = await getFleetScheduler().activeTargets()

        for (const p of activeProjects) {
          try {
            const report = await checkSensorHealth(p.id)
            // Only shout when the instruments are not trustworthy. A fully
            // instrumented project is not news.
            if (!report.fullyInstrumented) {
              console.warn(
                `[SensorHealth] project=${p.id} ${summariseSensorHealth(report)}`,
              )
            }
          } catch (err: any) {
            console.error(`[SensorHealth] project=${p.id} failed:`, err?.message)
          }
        }
      })

      // ── Graph retention, 05:20 UTC ─────────────────────────────────────────
      //
      // Declared in vercel.json since forever and never once executed, because
      // no /api/cron/* route is invoked on this host. 1339 graphs had
      // accumulated across six projects.
      //
      // Scheduled only AFTER making retention entitlement-aware. The flat
      // RETENTION_COUNT of 20 contradicted plans.maxDeploymentHistory, which is
      // NULL (unlimited) for BUILDER and SCALE — so running this as it stood
      // would have silently deleted history those plans are sold as keeping,
      // and only for paying customers. See lib/orchestration/graph-cleanup.ts.
      //
      // Safe by construction: per-project transaction, never deletes the active
      // graph or sequence 1, and both FKs onto backend_graphs are
      // ON DELETE SET NULL so a severed lineage cannot fail the delete.
      cron.platform('20 5 * * *', async () => {
        const { cleanupAllProjectGraphs } = await import('./lib/orchestration/graph-cleanup')
        const res = await cleanupAllProjectGraphs().catch((err: any) => {
          console.error('[GraphCleanup] Cron error:', err?.message)
          return null
        })
        if (res && res.totalDeleted > 0) {
          console.log(
            `[GraphCleanup] Pruned ${res.totalDeleted} graph(s) across ${res.projectsProcessed} project(s), kept ${res.totalKept}`,
          )
        }
      })

      // ── Billing grace periods, 03:10 UTC ───────────────────────────────────
      //
      // Also previously unscheduled. `runDailyGraceCheck` downgrades
      // subscriptions whose GRACE window has expired back to FREE, and it lives
      // behind /api/cron/grace-check (and its duplicate,
      // /api/cron/process-grace-periods). No /api/cron/* route is invoked on
      // this host — no crontab entry, no systemd timer, zero hits in the nginx
      // access log — so it had never run.
      //
      // Impact today is nil: there are no GRACE subscriptions, because there are
      // no paid ones. It is wired up now because the day that stops being true
      // is exactly the day nobody thinks to check, and the failure is silent in
      // the direction that costs money — a lapsed payer keeps their paid plan.
      //
      // The scheduler owns the cadence; what actually runs is Backenly's own
      // business, and in single-tenant it is nothing at all. Going through the
      // platform seam is what lets the billing implementation move to the
      // private overlay without this file ever importing it.
      cron.platform('10 3 * * *', async () => {
        const { runScheduledBackOfficeMaintenance } = await import('./lib/platform-signals')
        await runScheduledBackOfficeMaintenance()
      })

      // ── Back office that cannot wait a day, every ten minutes from :01 ─────
      //
      // The daily pass above suits work whose date is what matters. Some of
      // Backenly's back office is due a short time after something a person
      // did, and a daily tick would deliver it up to a day late. Same seam and
      // same split: this file owns the cadence, the private half owns the work,
      // and in single-tenant nothing runs. On :01, :11, ... because apart from
      // the every-minute passes no job starts on those minutes (see the Tier B
      // note on shared pools).
      cron.platform('1-59/10 * * * *', async () => {
        const { runFrequentBackOfficeMaintenance } = await import('./lib/platform-signals')
        await runFrequentBackOfficeMaintenance()
      })

      // ── Deleted projects, removed for good, 03:30 UTC ──────────────────────
      //
      // Deleting a project keeps it for seven days (lib/projects/deletion.ts).
      // This removes those past their date with the full deletion a request
      // used to run, reaching their regions from home as that request did.
      cron.platform('30 3 * * *', async () => {
        const { purgeDeletedProjects } = await import('./lib/projects/deletion')
        await purgeDeletedProjects().catch((err: any) =>
          console.error('[ProjectPurge] Error:', err?.message)
        )
      })

      // ── Project databases no project names, dropped, 03:50 UTC ─────────────
      //
      // A creation that stopped between cloning a project's database and
      // writing the row that records it leaves a database nothing names
      // (lib/data-plane/project-databases.ts). Those more than an hour old are
      // dropped on every data instance home has a database creator connection
      // for, as the purge above reaches every region from home. Nothing to do
      // where no region has one.
      cron.platform('50 3 * * *', async () => {
        const { sweepOrphanProjectDatabases } = await import('./lib/data-plane/project-databases')
        await sweepOrphanProjectDatabases().catch((err: any) =>
          console.error('[ProjectDatabases] Orphan sweep error:', err?.message)
        )
      })

      // Daily backup at 02:05 UTC (staggered from cleanup at 02:00)
      cron.schedule('5 2 * * *', async () => {
        const { runDailyBackups } = await import('./lib/services/workspace-backup')
        await runDailyBackups().catch((err: any) =>
          console.error('[DailyBackup] Error:', err?.message)
        )
      })

      // Workspace observer once daily — 00:10 UTC
      cron.schedule('10 0 * * *', async () => {
        const { runWorkspaceObserver } = await import('./lib/services/workspace-observer')
        await runWorkspaceObserver().catch((err: any) =>
          console.error('[WorkspaceObserver] Cron error:', err?.message)
        )
      })

      // Live API contract probes every minute. Deliberately separate from the
      // daily observer above: five HTTP calls per project (~1s) versus minutes
      // of LLM-backed analysis. This is the detector that answers "is this
      // backend answering its users right now?" — measured over two months of
      // production, contract_surface_broken is ~80% of every real fault ever
      // recorded here.
      //
      // It ran every 15 minutes, which put a 15-minute floor under the detection
      // of the single most common way a customer's backend breaks, on a product
      // that sells minute-by-minute healing. The reconciler reads this sweep's
      // recorded result rather than probing itself (live HTTP does not belong in
      // a per-minute loop), so the sweep's cadence WAS the data plane's
      // detection latency no matter how often the reconciler ran.
      //
      // Self-limiting rather than rate-limited: if a sweep is still running when
      // the next minute fires, this one skips. Under normal load that never
      // happens (five projects in parallel, ~1s each); under enough load to
      // matter it degrades to "as often as it can finish" instead of piling
      // overlapping sweeps onto the same projects. A guard, not a quota.
      //
      // At second 40, and spread: each project's probes start at their own
      // moment over the next 45 seconds, two projects at most at once
      // (lib/services/workspace-observer.ts, lib/scheduler/paced.ts). Probed
      // five at a time back to back, the sweep slowed every request this
      // process answered from second 40 for as long as the fleet took
      // (production QA, 2026-12-03: seconds 40-49). A platform fault is still
      // told from a tenant's: the pass compares its projects, and a failure
      // that would be filed against a tenant is re-checked at one moment
      // against projects that answered.
      cron.schedule('40 * * * * *', async () => {
        const g = globalThis as any
        if (g.__contractSweepRunning) return
        g.__contractSweepRunning = true
        try {
          const { runContractSweep } = await import('./lib/services/workspace-observer')
          await runContractSweep()
        } catch (err: any) {
          console.error('[ContractSweep] Cron error:', err?.message)
        } finally {
          g.__contractSweepRunning = false
        }
      })

      // The import sandbox (lib/import/sandbox-jobs.ts): close every look and
      // import whose task stopped reporting or ran past its deadline, stop its
      // task (again, if a stop did not go through), and forget looks after a
      // day. Home only: the jobs live in the platform database and their tasks
      // are launched by the home web task.
      cron.platform('* * * * *', async () => {
        const { sweepImportSandbox } = await import('./lib/import/sandbox-jobs')
        await sweepImportSandbox().catch((err: any) => console.error('[ImportSandbox] Sweep error:', err?.message))
      })

      // Autonomous background health scan once daily — 01:00 UTC
      cron.schedule('0 1 * * *', async () => {
        const { runMonitoredHealthScan } = await import('./lib/ai/background-monitor')

        const { getFleetScheduler } = await import('./lib/edition')
        const activeProjects = await getFleetScheduler().activeTargets({ windowDays: 7 })

        const CONCURRENCY = 10
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          await Promise.allSettled(
            batch.map(p => runMonitoredHealthScan(p.id, p.userId ?? '').catch((err: any) =>
              console.error(`[BackgroundHealth] project=${p.id} error:`, err?.message)
            ))
          )
        }
        console.log(`[BackgroundHealth] Cron run complete — ${activeProjects.length} projects scanned`)
      })

      // ── Phase 6: Infra Intelligence — every minute ──────────────────────────
      //
      // Queries pg_stat_* views (not user data). Detects hot tables, dead-tuple
      // bloat, index fragmentation, partitioning candidates, connection
      // saturation. Auto-applies safe index additions; queues structural
      // changes for approval.
      //
      // It ran once a day, and that was a 24-hour floor on something the loop
      // cannot do without: this pass owns the `infra_*` finding types, so it is
      // the ONLY thing that can WITHDRAW one. A hot-table finding whose table was
      // indexed a minute later stayed in the review queue until the next 02:30
      // UTC sweep, and the user has no way to tell a stale row from a live one.
      //
      // Daily was never justified by cost. Unlike the neighbouring background
      // scans, this module contains no model call of any kind — it is pure SQL
      // over statistics views, cheaper per project than the reconciler pass that
      // already runs every minute beside it.
      //
      // Self-limiting, per project rather than per pass: each project starts at
      // its own moment in the first half of the minute, five at most at once
      // (lib/scheduler/paced.ts). A project whose scan from the last minute is
      // still running is skipped, so one slow database no longer costs every
      // other project its minute, and a minute that finds the last one still
      // starting its projects is skipped whole: under load the pass degrades to
      // "as often as it can finish" rather than stacking overlapping sweeps.
      cron.schedule('* * * * *', async () => {
        try {
          const { runAndStoreInfraIntelligence } = await import('./lib/ai/infra-intelligence')

          const { getFleetScheduler } = await import('./lib/edition')
          const loadedProjects = await getFleetScheduler().activeTargets()

          const { allSettledPaced, skippedKeys, reportPassBehind } = await import('./lib/scheduler/paced')
          const key = (p: (typeof loadedProjects)[number]) => p.id
          const results = await allSettledPaced(
            loadedProjects,
            (p) => runAndStoreInfraIntelligence(p.id, p.userId ?? '').catch((err: any) =>
              console.error(`[InfraIntelligence] project=${p.id} error:`, err?.message)
            ),
            { pass: 'infra-intelligence', key, isLeader: isSchedulerLeader, onBehind: reportPassBehind },
          )
          const skipped = skippedKeys(loadedProjects, results, key)
          if (skipped.length) {
            console.warn(
              `[InfraIntelligence] ${skipped.length} of ${loadedProjects.length} projects skipped this minute ` +
              `(still running, the pass behind, or no longer leading): ${skipped.slice(0, 10).join(', ')}` +
              (skipped.length > 10 ? ', …' : ''),
            )
          }
        } catch (err: any) {
          console.error('[InfraIntelligence] Cron error:', err?.message)
        }
      })

      // ── Phase 6: Architecture Evolution — every 24 hours ───────────────────
      // Detects project stage (MVP→Growth→Scale→Enterprise), plans migration
      // steps, identifies service extraction candidates and tech debt.
      cron.schedule('20 3 * * *', async () => {
        const { runAndStoreArchitectureEvolution } = await import('./lib/ai/architecture-evolution')

        const { getFleetScheduler } = await import('./lib/edition')
        const activeProjects = await getFleetScheduler().activeTargets()

        const CONCURRENCY = 5
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          await Promise.allSettled(
            batch.map(p => runAndStoreArchitectureEvolution(p.id, p.userId ?? '').catch((err: any) =>
              console.error(`[ArchEvolution] project=${p.id} error:`, err?.message)
            ))
          )
        }
        console.log(`[ArchEvolution] Cron run complete — ${activeProjects.length} projects evaluated`)
      })

      // ── Phase 6: Frontend-Backend Coevolution — once daily ──────────────────
      // Analyses AuditLog API call patterns + SDK telemetry.
      // Auto-adds missing indexes; queues schema changes for approval.
      cron.schedule('0 4 * * *', async () => {
        const { runAndStoreFrontendCoevolution } = await import('./lib/ai/frontend-coevolution')

        const { getFleetScheduler } = await import('./lib/edition')
        const activeProjects = await getFleetScheduler().activeTargets({ windowDays: 7 })

        const CONCURRENCY = 5
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          await Promise.allSettled(
            batch.map(p => runAndStoreFrontendCoevolution(p.id, p.userId ?? '').catch((err: any) =>
              console.error(`[Coevolution] project=${p.id} error:`, err?.message)
            ))
          )
        }
        console.log(`[Coevolution] Cron run complete — ${activeProjects.length} projects analysed`)
      })

      // ── Autonomy reconciler — tick every minute ─────────────────────────────
      // The MAPE-K closed loop. Reads desired-state diff, gates by per-project
      // dial + breaker + change-freeze, applies Tier-0/Tier-1 fixes through
      // the existing deterministic kernel.
      //
      // Cadence: the cron ticks every minute and EVERY plan reconciles on
      // every tick — Free, Pro and Enterprise all seed
      // Plan.autonomyScanIntervalMin = 1 (prisma/seed-billing.ts). The pricing
      // page sells "self-healing every minute" on the Free tier, so throttling
      // Free here would make the product contradict its own price list.
      //
      // The dispatcher (runReconciler) still reads the plan's cadence floor,
      // because the field is per-plan and live-editable — but with today's
      // values that gate is a no-op. Free↔Pro is separated by scan budget and
      // actions per window, not by how often the loop may look.
      //
      // It also exits early for OFF dial settings (shadow only). Event-driven
      // kicks (after mutations) flow through the same dispatcher, so they
      // honor the same rules. The cron is the backstop for drift detection.
      cron.schedule('* * * * *', async () => {
        const { runReconciler } = await import('./lib/autonomy/reconciler')
        const { FLAGS } = await import('./lib/config/flags')

        if (!FLAGS.ENABLE_AUTONOMY_RECONCILER) {
          return
        }

        // ── Say out loud when the loop cannot actually repair anything ───────
        //
        // ENABLE_AUTONOMY_LIVE_EXECUTION defaults to false, and with it unset
        // every project silently runs in shadow: the loop evaluates, decides,
        // and writes an AUTONOMY_SHADOW_DECISION row that looks like work, but
        // applies nothing. Nothing else says so. The dashboard still shows the
        // dial the owner set, the cron still reports projects scanned, and the
        // audit ledger still fills up — so a deployment that heals nothing is
        // indistinguishable from one that heals everything.
        //
        // Throttled to once an hour: this is a configuration fact, not an
        // event, and a per-minute warning would train everyone to filter it.
        if (!FLAGS.ENABLE_AUTONOMY_LIVE_EXECUTION) {
          const g = globalThis as any
          const lastWarn = g.__autonomyShadowWarnAt ?? 0
          if (Date.now() - lastWarn > 60 * 60 * 1000) {
            g.__autonomyShadowWarnAt = Date.now()
            console.warn(
              '[AutonomyReconciler] SHADOW MODE — ENABLE_AUTONOMY_LIVE_EXECUTION is not set, ' +
              'so the loop is evaluating every project but repairing NOTHING. Self-healing is off. ' +
              'Set ENABLE_AUTONOMY_LIVE_EXECUTION=true to enable it (see .env.example).',
            )
          }
        }

        // Only scan projects that have shown signs of life recently — the
        // reconciler does real work per project, no point burning DB on dead
        // projects. See lib/autonomy/activity-gate.ts for what counts as alive
        // and why it is no longer "somebody chatted about it".
        const { getFleetScheduler } = await import('./lib/edition')
        const activeProjects = await getFleetScheduler().activeTargets()

        // Per-project failure isolation — one bad project never stalls the
        // whole tick. Concurrency 5; the reconciler is deterministic (no model
        // calls), so an every-minute pass costs DB work and audit rows rather
        // than tokens.
        //
        // Each project starts at its own moment in the first half of the
        // minute rather than all at :00 (lib/scheduler/paced.ts): together with
        // the infrastructure scan and the contract sweep, the :00 start held up
        // every request this process answered for the first ~15 s of each
        // minute. A project whose pass from the last minute is still running is
        // skipped, not run twice at once, and five run at most at once across
        // minutes; a minute that finds the last one still starting its projects
        // is skipped whole, so passes never pile up behind each other.
        const { allSettledPaced, skippedKeys, reportPassBehind } = await import('./lib/scheduler/paced')
        const key = (p: (typeof activeProjects)[number]) => p.id
        const results = await allSettledPaced(activeProjects, (p) => runReconciler(p.id), {
          pass: 'autonomy-reconciler',
          key,
          isLeader: isSchedulerLeader,
          onBehind: reportPassBehind,
        })
        let applied = 0
        let frozen = 0
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value && 'applied' in r.value) {
            applied += r.value.applied
            if (r.value.frozen) frozen++
          }
        }
        const skipped = skippedKeys(activeProjects, results, key)
        console.log(
          `[AutonomyReconciler] Cron run complete — ${activeProjects.length} projects, ` +
          `${applied} fixes applied, ${frozen} frozen (mid-incident)` +
          (skipped.length
            ? `, ${skipped.length} skipped (still running, the pass behind, or no longer leading): ` +
              `${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? ', …' : ''}.`
            : '.')
        )
      })

      // ── Tier C: run an APPROVED maintenance ladder ─────────────────────────
      //
      // This was missing, and it is why the whole Phase 6b stack — thirteen
      // modules, seven mutation primitives, two migrations — had never
      // executed outside a hand-typed CLI run.
      //
      // `sweepProjectMaintenance` had exactly one caller in the tree:
      // GET /api/cron/autonomy. Nothing invokes that route on its own. There is
      // no crontab entry, no systemd timer, and Vercel-style cron declarations
      // do not fire on a self-hosted box, so on every OSS install Tier A and
      // Tier B ran from this scheduler and Tier C simply never happened. The
      // route stays as an ad-hoc operator entry point; this is the mechanism.
      //
      // Every gate still applies and none of them is relaxed by being reached
      // from here: both maintenance flags are read inside the sweep, the plan
      // is rebuilt from the live catalog, the executor re-reads the catalog
      // again before mutating, and a Tier-2 rung still needs consent bound to
      // this exact plan version. With no approval on file the sweep reports
      // `awaiting_approval` and writes nothing.
      //
      // Every 10 minutes, not every minute. A ladder is a schema migration, not
      // a probe: the finding it answers is `subsystem_repeat_failure`, which is
      // measured over a 30-day window and does not change between minutes.
      // From :04, so it never starts with Tier B or Tier D (see Tier B).
      cron.schedule('4-59/10 * * * *', async () => {
        const { FLAGS } = await import('./lib/config/flags')
        if (!FLAGS.ENABLE_MAINTENANCE_SCHEDULER) return

        const { sweepProjectMaintenance } = await import('./lib/autonomy/maintenance/sweep')
        const { getFleetScheduler } = await import('./lib/edition')

        const activeProjects = await getFleetScheduler().activeTargets()
        if (activeProjects.length === 0) return

        const CONCURRENCY = 5
        const tally: Record<string, number> = {}
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          const results = await Promise.allSettled(
            batch.map(p => sweepProjectMaintenance({ projectId: p.id })),
          )
          for (const r of results) {
            const key = r.status === 'fulfilled' ? r.value.disposition : 'errored'
            tally[key] = (tally[key] ?? 0) + 1
          }
        }
        // ── Steady states are not events ──────────────────────────────────
        //
        // A capability refusal is a SUCCESSFUL tick: the kernel found work,
        // proved it cannot guarantee the recovery, and declined. It is
        // fulfilled, not rejected, and it is never counted as `errored` — only
        // a real exception is. Monitoring must not read a correctly denying
        // safety kernel as a broken job every ten minutes.
        //
        // But it is also a CONDITION rather than something that happened, and
        // a condition reprinted 144 times a day is one everybody learns to
        // filter — which is how the thing you wanted noticed stops being
        // noticed. `no_finding` was already excluded for that reason; these
        // are excluded for the same one and throttled to hourly instead, the
        // same way the shadow-mode warning above is.
        const STEADY = new Set(['no_finding', 'unsupported_recovery', 'disabled'])
        const events = Object.entries(tally).filter(([k]) => !STEADY.has(k))
        if (events.length > 0) {
          console.log(
            `[MaintenanceSweep] ${activeProjects.length} projects — ` +
            events.map(([k, n]) => `${k}: ${n}`).join(', '),
          )
        }

        const steady = Object.entries(tally).filter(([k]) => STEADY.has(k) && k !== 'no_finding')
        if (steady.length > 0) {
          const g = globalThis as any
          if (Date.now() - (g.__maintenanceSteadyLoggedAt ?? 0) > 60 * 60 * 1000) {
            g.__maintenanceSteadyLoggedAt = Date.now()
            console.log(
              `[MaintenanceSweep] ${activeProjects.length} projects — ` +
              steady.map(([k, n]) => `${k}: ${n}`).join(', ') +
              '. Ticking normally; nothing was executed because the safety kernel declined.',
            )
          }
        }
      })

      // ── Tier D: the Architecture Evolution Engine ──────────────────────────
      //
      // `sweepArchitecture` was reached only through GET /api/cron/autonomy,
      // which nothing calls on AWS or a self-hosted box (see Tier C above): the
      // observation passes that decide whether a change counts as done, the
      // resumption of what a person approved, and the daily look for changes
      // worth asking about would simply never have run. Every region schedules
      // it for the projects it serves, as the fleet scheduler hands them out, so
      // a regional project's change is watched and resumed where its tables are.
      //
      // Nothing is relaxed by being reached from here: the scheduler flag is read
      // inside the sweep too, a project with autonomy OFF is skipped, resuming
      // also needs the mutation flag, and the sweep never approves anything or
      // starts what a person did not approve. Every 10 minutes, like Tier C,
      // from :06 (see Tier B).
      cron.schedule('6-59/10 * * * *', async () => {
        const { FLAGS } = await import('./lib/config/flags')
        if (!FLAGS.ENABLE_EVOLUTION_SCHEDULER) return

        const { sweepArchitecture } = await import('./lib/evolution-engine/engine')
        const { getFleetScheduler } = await import('./lib/edition')

        const activeProjects = await getFleetScheduler().activeTargets()
        if (activeProjects.length === 0) return

        const CONCURRENCY = 5
        const tally: Record<string, number> = {}
        for (let i = 0; i < activeProjects.length; i += CONCURRENCY) {
          const batch = activeProjects.slice(i, i + CONCURRENCY)
          const results = await Promise.allSettled(batch.map(p => sweepArchitecture({ projectId: p.id })))
          for (const r of results) {
            const key = r.status === 'fulfilled' ? r.value.disposition : 'errored'
            tally[key] = (tally[key] ?? 0) + 1
          }
        }
        // `disabled` (autonomy OFF) is a condition, not news; anything else is logged.
        const events = Object.entries(tally).filter(([k]) => k !== 'disabled')
        if (events.length > 0) {
          console.log(`[ArchitectureSweep] ${activeProjects.length} projects — ${events.map(([k, n]) => `${k}: ${n}`).join(', ')}`)
        }
      })

      // ── Database behaviour baseline — hourly, on the hour ───────────────────
      //
      // Records query latency, sequential scans, table size and connection
      // counts per project, so `the_backend_behaves_like_itself` has a history
      // to measure the current hour against. Hourly is the cadence the whole
      // design assumes: the samples ARE hour buckets, and running it more often
      // would refine the current bucket repeatedly for no gain.
      //
      // Runs at :07, a minute no other pass starts on, so it is not competing
      // with every other hourly job for the same connections (:05 was also the
      // daily backup's and the usage close's minute, and every five-minute
      // platform pass's), and reads only pg_stat_* views and pg_class sizes:
      // no user data, no model call.
      cron.schedule('7 * * * *', async () => {
        const g = globalThis as any
        if (g.__baselineCollectorRunning) return
        g.__baselineCollectorRunning = true
        try {
          const { collectBaseline } = await import('./lib/autonomy/baseline/collector')
          const { getFleetScheduler } = await import('./lib/edition')
          const { allSettledBounded } = await import('./lib/scheduler/bounded')

          const projects = await getFleetScheduler().activeTargets()

          // A few databases at a time, whichever database each project's data is in.
          await allSettledBounded(projects, p => collectBaseline(p.id))
          console.log(`[Baseline] sampled ${projects.length} project(s)`)
        } catch (err: any) {
          console.error('[Baseline] Cron error:', err?.message)
        } finally {
          g.__baselineCollectorRunning = false
        }
      })

      // One indexed delete over every project's samples, so the platform's
      // scheduler runs it, once, rather than every region's.
      cron.platform('45 * * * *', async () => {
        const { pruneBaseline } = await import('./lib/autonomy/baseline/collector')
        try {
          const pruned = await pruneBaseline()
          if (pruned > 0) console.log(`[Baseline] pruned ${pruned} old sample(s)`)
        } catch (err: any) {
          console.error('[Baseline] Prune error:', err?.message)
        }
      })

      // ── Drift event upkeep — hourly, per region ─────────────────────────────
      //
      // Schema drift events live in each region's database. Hourly, for the
      // region this process serves: is the capture apparatus able to write
      // (it never breaks a developer's DDL, so a broken one would drop events
      // silently), how old is the oldest pending event, and resolved events past
      // the retention window are pruned. One JSON line per region for the
      // CloudWatch metric filters (lib/autonomy/drift-event-upkeep.ts).
      cron.schedule('17 * * * *', async () => {
        const g = globalThis as any
        if (g.__driftUpkeepRunning) return
        g.__driftUpkeepRunning = true
        try {
          const { runDriftEventUpkeep } = await import('./lib/autonomy/drift-event-upkeep')
          await runDriftEventUpkeep()
        } catch (err: any) {
          console.error('[DriftUpkeep] Cron error:', err?.message)
        } finally {
          g.__driftUpkeepRunning = false
        }
      })

      // ── DB storage snapshot — hourly ────────────────────────────────────────
      // Measures actual on-disk size of each project's workspace and branch
      // schemas: ProjectUsage.dbStorageUsedMb for the quota check, and the
      // `db_bytes` daily-maximum gauge in the usage ledger for billing.
      // At :29, a minute no other hourly or ten-minute pass starts on (see Tier
      // B); the gauge is a daily maximum, so the minute does not matter to it.
      cron.schedule('29 * * * *', async () => {
        const { snapshotScheduledDbStorage } = await import('./lib/usage/db-storage')
        await snapshotScheduledDbStorage().catch((err: any) =>
          console.error('[DbStorageSnapshot] Error:', err?.message)
        )
      })

      // ── Egress access-log ingest — every 15 minutes ────────────────────────
      // Load balancer, S3 and CloudFront access logs into the usage ledger,
      // each log object exactly once. A no-op until USAGE_LOG_SOURCES names the
      // log buckets (Cloud infrastructure). lib/usage/log-ingest.ts.
      // From :08, off the minutes the fleet passes start on (see Tier B).
      cron.schedule('8-59/15 * * * *', async () => {
        const { ingestConfiguredLogs } = await import('./lib/usage/log-ingest')
        try {
          const s = await ingestConfiguredLogs()
          if (s && s.objects > 0) console.log(`[UsageLogIngest] ${s.objects} log object(s) applied, ${s.entries} usage row(s) updated`)
        } catch (err: any) {
          console.error('[UsageLogIngest] Error:', err?.message)
        }
      })

      // ── File storage reconcile — hourly ─────────────────────────────────────
      // `file_bytes` gauge from the storage metadata (non-deleted files), not
      // the drifting Project.storageUsed counter. lib/usage/file-storage.ts.
      cron.schedule('15 * * * *', async () => {
        const { reconcileScheduledFileStorage } = await import('./lib/usage/file-storage')
        await reconcileScheduledFileStorage().catch((err: any) =>
          console.error('[FileStorageReconcile] Error:', err?.message)
        )
      })

      // ── Direct Postgres logins and pauses — hourly, from home ──────────────
      // A paused or deleted project's direct logins are stopped, and a resumed
      // or restored one's brought back, as each happens
      // (lib/projects/paused-logins.ts). This repairs any that a failure left
      // out of line, under each project's lifecycle lock. The logins are
      // platform records, read here once for every region.
      cron.platform('25 * * * *', async () => {
        const { reconcileDirectLoginsWithPause } = await import('./lib/projects/paused-logins')
        await reconcileDirectLoginsWithPause().catch((err: any) =>
          console.error('[DirectAccess] paused-logins pass error:', err?.message)
        )
      })

      // ── Usage anomalies — daily 00:40 UTC, for the day just completed ─────
      // A project whose egress, function runs or new MAU jumped far past its
      // own fourteen-day median becomes a finding in the Autonomy queue, with
      // the evidence, and resolves itself once the day is back near normal.
      // lib/usage/anomaly.ts.
      cron.platform('40 0 * * *', async () => {
        const { evaluateUsageAnomalies } = await import('./lib/usage/anomaly')
        try {
          const r = await evaluateUsageAnomalies()
          if (r.raised || r.resolved) console.log(`[UsageAnomaly] raised ${r.raised}, resolved ${r.resolved}`)
        } catch (err: any) {
          console.error('[UsageAnomaly] Error:', err?.message)
        }
      }, { timezone: 'UTC' })

      // ── Usage alerts — every 5 minutes ──────────────────────────────────────
      // 50/80/100% of each pooled quota and of the spend limit, each sent once
      // per account and month, plus the grace-period state the limit
      // behaviours read. lib/usage/alerts.ts.
      cron.platform('*/5 * * * *', async () => {
        const { evaluateUsageAlerts } = await import('./lib/usage/alerts')
        try {
          const r = await evaluateUsageAlerts()
          if (r.sent > 0 || r.failed > 0) {
            console.log(`[UsageAlerts] ${r.accounts} account(s): ${r.sent} alert(s) sent, ${r.failed} failed`)
          }
        } catch (err: any) {
          console.error('[UsageAlerts] Error:', err?.message)
        }
      })

      // ── Connection pooler logins — every 5 minutes, from home ─────────────
      // The pooler serves a project database's login from its row in that
      // data instance's backenly_pooler.logins (lib/data-plane/pooler.ts).
      // Each login's row is written as it is made, rotated or revoked; this
      // writes one a failure or a later-offered pooler left missing, turns a
      // row back on once its project is no longer paused, and removes the rows
      // of logins and databases that are gone (lib/services/direct-access.ts).
      // The logins are platform records and the home web task holds every
      // region's data instance setting, so it runs once, at home. Nothing to do
      // where no region offers the pooler (POOLER_HOST[_<REGION>] unset).
      cron.platform('*/5 * * * *', async () => {
        const { reconcilePoolerLogins } = await import('./lib/services/direct-access')
        await reconcilePoolerLogins().catch((err: any) =>
          console.error('[DirectAccess] pooler logins pass error:', err?.message)
        )
      })

      // ── Direct Postgres logins reach every table — every minute ────────────
      // A table a developer's migration makes over the read-write login belongs
      // to that login, and the read-only one cannot read it, so a pg_dump fails
      // until the project's grants are synced (lib/services/direct-access.ts).
      // A pass of its own, not a step of the reconciler above: that visits only
      // projects Backenly built something in, and a project whose tables all
      // come from its own migrations is the one that needs this. Only projects
      // with a read-write login, which are few; the hourly pass below sees to
      // the rest. Whatever autonomy is set to: it grants only to the logins
      // Backenly issued, only where one is behind, which is a few short reads to
      // find out, and once the migration that left it behind has been quiet for
      // a minute.
      cron.schedule('* * * * *', async () => {
        const { projectsWithReadWriteLogins, refreshLoginAccess } = await import('./lib/services/direct-access')
        const { allSettledPaced, reportPassBehind } = await import('./lib/scheduler/paced')
        const projects = await projectsWithReadWriteLogins(serviceRegion()).catch((err: any) => {
          console.error('[DirectAccess] logins pass error:', err?.message)
          return []
        })
        await allSettledPaced(projects, (p) => refreshLoginAccess(p.id, { background: true }), {
          pass: 'login-access',
          key: (p) => p.id,
          isLeader: isSchedulerLeader,
          onBehind: reportPassBehind,
        })
      })

      // ── Direct Postgres connection limits — hourly, from home ──────────────
      // Each project's logins hold at most its plan's number of connections at
      // once (lib/services/direct-access.ts). A plan changes in Cloud's billing,
      // so this brings a new plan's limit to every login within the hour, where
      // it differs; reading a login's credentials applies it at once as well.
      // The logins are platform records, read here once for every region.
      cron.platform('35 * * * *', async () => {
        const { reconcileDirectConnectionLimits, ensureSessionHelpersForLogins } = await import('./lib/services/direct-access')
        await reconcileDirectConnectionLimits().catch((err: any) =>
          console.error('[DirectAccess] connection limit pass error:', err?.message)
        )
        // The same projects have the SQL helpers their own migrations call,
        // which used to arrive only with a project's first sign-in
        // (lib/auth/end-user-sessions.ts). Installs them where missing.
        await ensureSessionHelpersForLogins().catch((err: any) =>
          console.error('[DirectAccess] SQL helpers pass error:', err?.message)
        )
        // And their plan's limits reach the roles they made themselves, the
        // pooler's key included (lib/services/own-roles.ts), which also drops
        // any role a deletion left once its database was gone.
        const { reconcileOwnRoles } = await import('./lib/services/own-roles')
        await reconcileOwnRoles().catch((err: any) =>
          console.error('[OwnRoles] pass error:', err?.message)
        )
      })

      // ── Row-level security: every template's rule holds for the owner too ──
      // Backenly's own reads of a project's tables run as their owner (realtime's
      // per-change check, the v1 table routes, functions' ctx.db), which only
      // FORCE ROW LEVEL SECURITY holds to a table's rules. Every template forces
      // it now; tables given admin_only, admin_read_all, role_based,
      // moderator_access or org_members before theirs did are forced here, each
      // project's as one governed change (lib/services/workspace-rls.ts). The
      // pass runs within a minute of the scheduler starting and again every
      // minute until one leaves nothing to retry (a project it could not check,
      // a table another session held), for at most an hour; then daily at 04:20,
      // and every minute again for up to an hour if that pass leaves something.
      // Never two at once; a pass still running after half an hour is taken for hung.
      const templatePass = { clean: false, tries: 0, startedAt: 0 }
      cron.platform('* * * * *', async () => {
        const now = Date.now()
        const date = new Date(now)
        if (templatePass.startedAt && now - templatePass.startedAt < 30 * 60_000) return
        if (date.getUTCHours() === 4 && date.getUTCMinutes() === 20) templatePass.tries = 0
        else if (templatePass.clean || templatePass.tries >= 60) return
        templatePass.startedAt = now
        templatePass.tries += 1
        try {
          const { forceTemplateTablesEverywhere } = await import('./lib/services/workspace-rls')
          const result = await forceTemplateTablesEverywhere()
          templatePass.clean = result.retry === 0
        } catch (err: any) {
          templatePass.clean = false
          console.error('[RLS] template tables pass error:', err?.message)
        } finally {
          templatePass.startedAt = 0
        }
      })

      // ── Usage: monthly close + marker pruning — daily 00:05 UTC ────────────
      // Closes the previous UTC month. The first run of a month does the work;
      // every later run is a no-op (insert-only close), which also covers a day
      // the scheduler was down. lib/usage/close.ts.
      cron.platform('5 0 * * *', async () => {
        const { closePreviousPeriod } = await import('./lib/usage/close')
        const { pruneAppliedBatches } = await import('./lib/usage/ledger')
        try {
          const s = await closePreviousPeriod()
          if (s.inserted > 0) {
            console.log(`[UsageClose] ${s.period}: ${s.inserted} row(s) closed for ${s.accounts} account(s), ${s.alreadyClosed} already closed`)
          }
        } catch (err: any) {
          console.error('[UsageClose] Error:', err?.message)
        }
        await pruneAppliedBatches().catch((err: any) => console.error('[UsageLedger] prune error:', err?.message))
      }, { timezone: 'UTC' })

      console.log(
        `[CronScheduler] Started for ${region ?? 'no region'}${home ? ' (home: platform jobs too)' : ''} ` +
        '(jobs run only on the instance holding the region\'s scheduler lock) — ' +
        'user cron jobs + system tasks every minute, ' +
        'autonomy reconciler tick every minute (1-min cadence on every plan), ' +
        'DB storage snapshot hourly, ' +
        'all AI background scans once daily (staggered 00:10–04:30 UTC)'
      )
    }
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config')
  }
}
