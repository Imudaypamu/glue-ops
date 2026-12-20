# ⚙ Glue Ops: AWS Glue Jobs, Runs & Cost

© 2026 Imudaypamu · Source: [github.com/Imudaypamu/glue-ops](https://github.com/Imudaypamu/glue-ops)

![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85-007ACC?logo=visualstudiocode) ![AWS CLI v2](https://img.shields.io/badge/AWS%20CLI-v2-FF9900?logo=amazonaws) ![License](https://img.shields.io/badge/license-MIT-green) ![Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)

**Run AWS Glue from your editor.** See every job's last status in the sidebar and start runs or crawlers with one click. Find out which jobs burn the most DPU-hours and why runs fail. A Glue-aware linter catches broken bookmarks, a missing `job.commit()` and driver OOMs before you deploy.

---

## Features

### 🌲 Jobs and crawlers tree
- Every Glue job shows a status icon for its last run (✓, ✕, timeout, spinning while running), its capacity (`10×G.2X`), Glue version and when it last ran. Hover for the script, role and last error.
- **▶ Start a job run** with `--key=value` arguments (with a modal confirmation, since runs cost money), **start crawlers**, **open a job script** (downloaded from S3) and **upload** it back after editing. The upload is blocked if it has lint errors, unless you confirm.

### 📊 Runs and cost dashboard
| Tab | What you get |
|---|---|
| KPIs | DPU cost for the period with a monthly projection, success rate, runs, failure signatures, optimisation hints |
| Overview | Daily cost, daily succeeded/failed runs, cost by job, **optimisation hints** |
| Jobs | Success %, **p50/p95 duration**, capacity, Glue version and cost per job, with Run / Script / Runs actions |
| Failures | Errors **clustered by normalised signature** and classified (Memory, Schema, Permissions, Throttling, Connectivity, Timeout…), each with a fix |
| Runs | Every run with state, duration, workers, cost and error. Focus on one job to get its duration trend |
| Crawlers | State, last crawl result and errors |

**Cost model:** uses the AWS-reported `DPUSeconds` when available, otherwise workers × DPU per worker × time, with Glue's 1-minute minimum (10 minutes on Glue 0.9/1.0) and separate standard and Flex prices.

**Hints include:** a high failure rate, unstable duration (p95 ≫ p50, which suggests skew), Flex savings for expensive non-urgent jobs, over-provisioned short jobs, end-of-support Glue versions, metrics disabled, and "incremental" jobs running with bookmarks disabled.

### 🔍 Glue script linter (17 rules + quick fixes)
Runs on any Python file that imports `awsglue`:

| Code | Rule |
|---|---|
| GL001 | `job.commit()` missing, so bookmarks never advance *(quick fix)* |
| GL002 / GL010 | `job.init()` missing / `JOB_NAME` missing from `getResolvedOptions` *(quick fix)* |
| GL003 / GL004 | Source or sink without `transformation_ctx` *(quick fix)* / duplicate ctx |
| GL005 | Hard-coded AWS keys |
| GL006 | `collect()` / `toPandas()` driver OOM risk |
| GL007 | `repartition(1)` / `coalesce(1)` |
| GL008 | Python UDFs |
| GL009 | `count()` actions |
| GL011 | `print()` instead of the Glue logger *(quick fix)* |
| GL012 | JSON/CSV from S3 without `groupFiles` |
| GL013 | Partitioned overwrite without `partitionOverwriteMode=dynamic` |
| GL014 | Repeated DynamicFrame ⇄ DataFrame conversions |
| GL015 | `SELECT *` in `spark.sql` |
| GL016 | Hard-coded S3 paths |
| GL017 | `purge_s3_path` without a retention period |

### ✂ Snippets
`glue-job`, `glue-read-catalog` (with push-down predicate), `glue-read-s3` (with file grouping), `glue-write-s3` (partitioned and catalog-updating), `glue-jdbc` (parallel reads), `glue-secret`.

### 🧪 Demo mode
Run **`Glue Ops: Open Demo Dashboard`** to explore 7 realistic jobs with 30 days of runs and failures, with no AWS account needed. Open `samples/sales_etl_job.py` to see the linter.

## Requirements
- [AWS CLI v2](https://aws.amazon.com/cli/) with credentials (the extension stores none).
- IAM: `glue:GetJobs`, `glue:GetJob`, `glue:GetJobRuns`, `glue:GetCrawlers`, plus `glue:StartJobRun` / `glue:StartCrawler` and `s3:GetObject` / `s3:PutObject` on script locations for those actions.

## Settings
| Setting | Default | Description |
|---|---|---|
| `glueOps.profile` / `glueOps.region` | `""` | Profile and region |
| `glueOps.cliPath` | `aws` | AWS CLI path |
| `glueOps.jobFilter` | `""` | Regex filter for job names |
| `glueOps.days` | `30` | Dashboard history window |
| `glueOps.maxJobs` / `glueOps.runsPerJob` | `60` / `100` | Loading limits |
| `glueOps.dpuPrice` / `glueOps.flexDpuPrice` | `0.44` / `0.29` | USD per DPU-hour |
| `glueOps.lint.enabled` / `glueOps.lint.disabledRules` | `true` / `[]` | Linter control |
| `glueOps.demoMode` | `false` | Synthetic data |

<!-- common:start -->
## Installation

**From a release (recommended)**

1. Download `glue-ops-x.y.z.vsix` from the [Releases](https://github.com/Imudaypamu/glue-ops/releases) page.
2. In VS Code, open the Extensions view → `⋯` menu → **Install from VSIX…** and pick the file.
   Or from a terminal: `code --install-extension glue-ops-1.0.0.vsix`

**From source**

```bash
git clone https://github.com/Imudaypamu/glue-ops.git
cd glue-ops
code .        # then press F5 to launch an Extension Development Host
```

The extension is written in plain JavaScript with **zero runtime dependencies**. There's no `npm install` and no build step.

## Development

| Task | Command |
|---|---|
| Run unit tests | `node test/run.js` (or `npm test`) |
| Debug the extension | Open the folder in VS Code and press **F5** |
| Build a `.vsix` | `npx @vscode/vsce package` |
| Publish to the Marketplace | `npx @vscode/vsce publish` (requires a publisher + PAT) |

Project layout:

```
extension.js      # activation, commands, providers
lib/              # analysis engine (unit-tested, no VS Code dependency) + webview helper
media/            # dashboard UI: app.js, ui.css and charts.js (self-contained SVG charts, no CDN)
samples/          # example inputs to try the extension instantly
test/             # zero-dependency unit tests
```

## Branching model

| Branch | Purpose |
|---|---|
| `main` | Stable, released code. Every commit is tagged and shippable. |
| `develop` | Integration branch. Feature branches merge here first. |
| `release` | Release staging: version bumps, changelog and final QA before merging into `main`. |

Workflow: `feature/*` → `develop` → `release` → `main` (tagged `vX.Y.Z`).

## License

[MIT](LICENSE) · © 2026 Imudaypamu · Source: [github.com/Imudaypamu/glue-ops](https://github.com/Imudaypamu/glue-ops)
<!-- common:end -->
