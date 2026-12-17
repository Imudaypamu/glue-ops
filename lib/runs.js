'use strict';
/**
 * Glue job run analytics: DPU-hour cost model, per-job stats (success rate,
 * p50/p95 duration, cost), daily cost series, failure clustering, and
 * right-sizing hints. Plus a deterministic demo dataset.
 */

const DPU_PRICE = 0.44; const FLEX_PRICE = 0.29;
const WORKER_DPU = { Standard: 1, 'G.025X': 0.25, 'G.1X': 1, 'G.2X': 2, 'G.4X': 4, 'G.8X': 8, 'Z.2X': 2 };

/** Cost of one JobRun (AWS-reported DPUSeconds when present, else capacity × time, min 1 minute). */
function runCost(run, o = {}) {
  const price = run.ExecutionClass === 'FLEX' ? (o.flexPrice || FLEX_PRICE) : (o.dpuPrice || DPU_PRICE);
  if (run.DPUSeconds) return (run.DPUSeconds / 3600) * price;
  const secs = Math.max(run.ExecutionTime || 0, run.GlueVersion && parseFloat(run.GlueVersion) < 2 ? 600 : 60);
  const dpus = run.MaxCapacity || ((run.NumberOfWorkers || 0) * (WORKER_DPU[run.WorkerType] || 1)) || run.AllocatedCapacity || 10;
  return (dpus * secs / 3600) * price;
}

function pctile(sorted, p) { if (!sorted.length) return 0; const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1)); return sorted[i]; }

function normalizeError(msg) {
  return String(msg || 'Unknown error').replace(/\s+/g, ' ')
    .replace(/s3a?:\/\/\S+/g, 's3://…').replace(/\b[0-9a-f]{8,}\b/gi, '#').replace(/\b\d+\b/g, 'N').slice(0, 160);
}

function classifyError(msg) {
  const m = String(msg || '');
  if (/OutOfMemory|Container killed|exceeding memory limits|java heap space|GC overhead/i.test(m)) return { kind: 'Memory', hint: 'Increase worker type (G.2X/G.4X), reduce skew, or avoid collect()/large broadcasts.' };
  if (/AccessDenied|not authorized|403/i.test(m)) return { kind: 'Permissions', hint: 'Check the job role: S3 bucket policy, KMS key policy, Lake Formation grants.' };
  if (/No space left on device|disk/i.test(m)) return { kind: 'Disk / shuffle', hint: 'Enable the S3 shuffle manager (--write-shuffle-files-to-s3) or larger workers.' };
  if (/AnalysisException|cannot resolve|Column .* not found|schema/i.test(m)) return { kind: 'Schema', hint: 'Upstream schema changed. Use ResolveChoice / schema evolution, or rerun the crawler.' };
  if (/Throttl|SlowDown|Rate exceeded|503/i.test(m)) return { kind: 'Throttling', hint: 'S3 503 SlowDown: spread prefixes, reduce small files, add retries.' };
  if (/Connection|JDBC|Communications link/i.test(m)) return { kind: 'Connectivity', hint: 'Check the VPC connection, security groups and NAT/endpoints.' };
  if (/timeout|timed out|Timeout/i.test(m)) return { kind: 'Timeout', hint: 'Raise the job Timeout or fix the stuck stage (often skew or a hanging JDBC connection).' };
  if (/ConcurrentRunsExceeded|MaxConcurrentRuns/i.test(m)) return { kind: 'Concurrency', hint: 'Raise MaxConcurrentRuns or serialise triggers.' };
  return { kind: 'Other', hint: 'Open the CloudWatch error log for the full stack trace.' };
}

/**
 * @param {{job:object, runs:object[]}[]} jobs  Glue GetJobs entries with their GetJobRuns
 */
function analyzeRuns(jobs, o = {}) {
  const now = o.now ? +new Date(o.now) : Date.now(); const days = o.days || 30; const since = now - days * 86400e3;
  const daily = new Map(); const failures = new Map(); const allRuns = [];
  const perJob = jobs.map(({ job, runs }) => {
    const rs = (runs || []).filter((r) => +new Date(r.StartedOn) >= since);
    let cost = 0; let ok = 0; let failed = 0; let running = 0; const durations = [];
    rs.forEach((r) => {
      const c = runCost({ GlueVersion: job.GlueVersion, ...r }, o); cost += c;
      const state = r.JobRunState;
      if (state === 'SUCCEEDED') ok++; else if (['FAILED', 'ERROR', 'TIMEOUT'].includes(state)) failed++; else if (['RUNNING', 'STARTING', 'STOPPING', 'WAITING'].includes(state)) running++;
      if (r.ExecutionTime) durations.push(r.ExecutionTime);
      const day = new Date(r.StartedOn).toISOString().slice(0, 10);
      const dd = daily.get(day) || { cost: 0, runs: 0, failed: 0 }; dd.cost += c; dd.runs++; if (['FAILED', 'ERROR', 'TIMEOUT'].includes(state)) dd.failed++; daily.set(day, dd);
      if (['FAILED', 'ERROR', 'TIMEOUT'].includes(state)) {
        const key = state === 'TIMEOUT' ? 'Job run timed out' : normalizeError(r.ErrorMessage);
        const f = failures.get(key) || { signature: key, count: 0, jobs: new Set(), last: 0, sample: r.ErrorMessage || state, ...classifyError(r.ErrorMessage || state) };
        f.count++; f.jobs.add(job.Name); f.last = Math.max(f.last, +new Date(r.StartedOn)); failures.set(key, f);
      }
      allRuns.push({ job: job.Name, id: r.Id, state, startedOn: r.StartedOn, duration: r.ExecutionTime || 0, cost: c, workers: r.NumberOfWorkers || job.NumberOfWorkers, workerType: r.WorkerType || job.WorkerType, dpuSeconds: r.DPUSeconds || null, error: r.ErrorMessage || '', attempt: r.Attempt || 0, trigger: r.TriggerName || '' });
    });
    durations.sort((a, b) => a - b);
    const p50 = pctile(durations, 0.5); const p95 = pctile(durations, 0.95);
    const last = rs.slice().sort((a, b) => +new Date(b.StartedOn) - +new Date(a.StartedOn))[0];
    const hints = [];
    const finished = ok + failed;
    if (finished >= 3 && failed / finished > 0.2) hints.push({ severity: 'serious', text: `${Math.round(failed / finished * 100)}% of runs failed` });
    if (p50 && p95 > p50 * 2.5 && durations.length >= 5) hints.push({ severity: 'warning', text: `Unstable duration: p95 ${Math.round(p95 / 60)}m vs p50 ${Math.round(p50 / 60)}m (data skew or growth?)` });
    if (job.ExecutionClass !== 'FLEX' && !/streaming/i.test(job.Command && job.Command.Name || '') && cost > 20 && !job.Schedule) hints.push({ severity: 'info', text: `Flex execution could save ~$${(cost * (1 - FLEX_PRICE / DPU_PRICE)).toFixed(0)}/period if the job is not time-critical` });
    if ((job.NumberOfWorkers || 0) >= 10 && p50 && p50 < 180) hints.push({ severity: 'info', text: `${job.NumberOfWorkers} workers for a ${Math.round(p50)}s job: try fewer workers or auto scaling` });
    if (job.GlueVersion && parseFloat(job.GlueVersion) < 3) hints.push({ severity: 'warning', text: `Glue ${job.GlueVersion} is end of support. Upgrade to 4.0/5.0 (faster startup, Spark 3.x)` });
    if (!(job.DefaultArguments || {})['--enable-metrics'] && !(job.DefaultArguments || {})['--enable-observability-metrics']) hints.push({ severity: 'info', text: 'Job metrics disabled (--enable-metrics)' });
    if ((job.DefaultArguments || {})['--job-bookmark-option'] === 'job-bookmark-disable' && /incremental|delta|daily|cdc/i.test(job.Name)) hints.push({ severity: 'info', text: 'Looks incremental but job bookmarks are disabled' });
    return {
      name: job.Name, glueVersion: job.GlueVersion || '', workerType: job.WorkerType || (job.MaxCapacity ? `${job.MaxCapacity} DPU` : ''), workers: job.NumberOfWorkers || 0, executionClass: job.ExecutionClass || 'STANDARD',
      script: job.Command && job.Command.ScriptLocation || '', type: job.Command && job.Command.Name || 'glueetl',
      runs: rs.length, ok, failed, running, successRate: finished ? ok / finished : null, cost, p50, p95,
      lastState: last ? last.JobRunState : 'NEVER', lastRun: last ? last.StartedOn : null, hints
    };
  });
  const dayKeys = []; for (let t = since; t <= now; t += 86400e3) dayKeys.push(new Date(t).toISOString().slice(0, 10));
  const totals = perJob.reduce((a, j) => ({ cost: a.cost + j.cost, runs: a.runs + j.runs, ok: a.ok + j.ok, failed: a.failed + j.failed, running: a.running + j.running }), { cost: 0, runs: 0, ok: 0, failed: 0, running: 0 });
  return {
    days, totals: { ...totals, jobs: perJob.length, successRate: totals.ok + totals.failed ? totals.ok / (totals.ok + totals.failed) : null, monthly: totals.cost / days * 30 },
    jobs: perJob.sort((a, b) => b.cost - a.cost),
    daily: { categories: dayKeys.map((d) => d.slice(5)), series: [{ name: 'Cost', values: dayKeys.map((d) => +((daily.get(d) || {}).cost || 0).toFixed(2)) }] },
    dailyRuns: { categories: dayKeys.map((d) => d.slice(5)), series: [{ name: 'Succeeded', values: dayKeys.map((d) => ((daily.get(d) || {}).runs || 0) - ((daily.get(d) || {}).failed || 0)), color: 'var(--good)' }, { name: 'Failed', values: dayKeys.map((d) => (daily.get(d) || {}).failed || 0), color: 'var(--critical)' }] },
    failures: [...failures.values()].map((f) => ({ ...f, jobs: [...f.jobs] })).sort((a, b) => b.count - a.count),
    recentRuns: allRuns.sort((a, b) => +new Date(b.startedOn) - +new Date(a.startedOn)).slice(0, 500)
  };
}

function demoJobs(now = Date.now()) {
  let seed = 11; const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const defs = [
    { Name: 'raw_to_bronze_orders', WorkerType: 'G.1X', NumberOfWorkers: 10, GlueVersion: '4.0', base: 540, fail: 0.04, perDay: 24 },
    { Name: 'bronze_to_silver_customers_incremental', WorkerType: 'G.2X', NumberOfWorkers: 20, GlueVersion: '4.0', base: 1500, fail: 0.18, perDay: 2, args: { '--job-bookmark-option': 'job-bookmark-disable' } },
    { Name: 'silver_to_gold_daily_revenue', WorkerType: 'G.2X', NumberOfWorkers: 10, GlueVersion: '4.0', base: 900, fail: 0.03, perDay: 1, skew: true },
    { Name: 'clickstream_sessionize', WorkerType: 'G.4X', NumberOfWorkers: 30, GlueVersion: '4.0', base: 2700, fail: 0.08, perDay: 1 },
    { Name: 'legacy_crm_export', WorkerType: 'Standard', NumberOfWorkers: 10, GlueVersion: '2.0', base: 1200, fail: 0.35, perDay: 1 },
    { Name: 'small_lookup_refresh', WorkerType: 'G.1X', NumberOfWorkers: 20, GlueVersion: '4.0', base: 95, fail: 0.0, perDay: 4 },
    { Name: 'ml_feature_backfill', WorkerType: 'G.2X', NumberOfWorkers: 40, GlueVersion: '4.0', base: 3600, fail: 0.1, perDay: 0.3, ExecutionClass: 'FLEX' }
  ];
  const errs = ['An error occurred while calling o112.pyWriteDynamicFrame. Container killed by YARN for exceeding memory limits. 12.4 GB of 12 GB physical memory used',
    'AnalysisException: cannot resolve \'customer_tier\' given input columns', 'AccessDenied: s3://acme-curated/customers/ not authorized for kms:Decrypt',
    'Status Code: 503; Error Code: SlowDown', 'Communications link failure: JDBC connection to crm-db timed out'];
  return defs.map((d) => {
    const runs = [];
    for (let day = 30; day >= 0; day--) {
      const n = d.perDay >= 1 ? d.perDay : (rnd() < d.perDay ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const start = now - day * 86400e3 - (k * 86400e3 / Math.max(1, n)) - rnd() * 3600e3;
        if (start > now) continue;
        const failed = rnd() < d.fail; const timeout = failed && rnd() < 0.15;
        let dur = d.base * (0.8 + rnd() * 0.5) * (1 + (30 - day) * 0.004); if (d.skew && rnd() < 0.15) dur *= 3.2;
        if (failed) dur *= 0.4 + rnd() * 0.5;
        const dpu = d.NumberOfWorkers * WORKER_DPU[d.WorkerType];
        const err = d.Name === 'legacy_crm_export' ? errs[4] : d.Name.includes('customers') ? errs[1 + Math.floor(rnd() * 2)] : errs[Math.floor(rnd() * 4)];
        runs.push({ Id: 'jr_' + Math.floor(rnd() * 1e16).toString(16).padStart(14, '0'), JobName: d.Name, StartedOn: new Date(start).toISOString(), ExecutionTime: Math.round(dur), JobRunState: day === 0 && k === n - 1 && d.Name === 'clickstream_sessionize' ? 'RUNNING' : timeout ? 'TIMEOUT' : failed ? 'FAILED' : 'SUCCEEDED', ErrorMessage: failed && !timeout ? err : undefined, NumberOfWorkers: d.NumberOfWorkers, WorkerType: d.WorkerType, ExecutionClass: d.ExecutionClass, DPUSeconds: d.GlueVersion !== '2.0' ? Math.round(dur * dpu * 0.92) : undefined, Attempt: 0 });
      }
    }
    return { job: { Name: d.Name, WorkerType: d.WorkerType, NumberOfWorkers: d.NumberOfWorkers, GlueVersion: d.GlueVersion, ExecutionClass: d.ExecutionClass, Command: { Name: 'glueetl', ScriptLocation: `s3://acme-glue-scripts/jobs/${d.Name}.py` }, DefaultArguments: { '--enable-metrics': d.Name === 'legacy_crm_export' ? undefined : 'true', ...(d.args || {}) } }, runs };
  });
}

function demoCrawlers() {
  return [
    { Name: 'raw_clickstream_crawler', State: 'READY', DatabaseName: 'raw', LastCrawl: { Status: 'SUCCEEDED', StartTime: new Date(Date.now() - 5 * 3600e3).toISOString() }, Schedule: { ScheduleExpression: 'cron(0 */6 * * ? *)' } },
    { Name: 'curated_customers_crawler', State: 'READY', DatabaseName: 'curated', LastCrawl: { Status: 'FAILED', ErrorMessage: 'Insufficient Lake Formation permission(s) on curated', StartTime: new Date(Date.now() - 26 * 3600e3).toISOString() } },
    { Name: 'gold_marts_crawler', State: 'RUNNING', DatabaseName: 'gold', LastCrawl: { Status: 'SUCCEEDED', StartTime: new Date(Date.now() - 50 * 3600e3).toISOString() } }
  ];
}

module.exports = { analyzeRuns, runCost, classifyError, normalizeError, demoJobs, demoCrawlers, DPU_PRICE, FLEX_PRICE, WORKER_DPU };
