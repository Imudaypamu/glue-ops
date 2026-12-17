'use strict';
const fs = require('fs');
const path = require('path');
const { test, run, assert } = require('./harness');
const { lintGlue } = require('../lib/lint');
const { analyzeRuns, runCost, classifyError, normalizeError, demoJobs } = require('../lib/runs');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'samples', f), 'utf8');

test('linter flags the problem job', () => {
  const d = lintGlue(read('sales_etl_job.py')); const codes = new Set(d.map((x) => x.code));
  ['GL001', 'GL003', 'GL004', 'GL006', 'GL007', 'GL008', 'GL009', 'GL010', 'GL011', 'GL012', 'GL013', 'GL015', 'GL016'].forEach((c) => assert.ok(codes.has(c), `${c} missing; got ${[...codes]}`));
  const g3 = d.find((x) => x.code === 'GL003'); assert.strictEqual(g3.line, 18);
  const g4 = d.find((x) => x.code === 'GL004'); assert.ok(/line 20/.test(g4.message), g4.message);
});

test('linter is quiet on a clean job and ignores non-Glue files', () => {
  assert.deepStrictEqual(lintGlue(read('clean_glue_job.py')).map((x) => x.code), []);
  assert.deepStrictEqual(lintGlue('import pandas as pd\nprint(1)\n'), []);
});

test('secrets detection', () => {
  const d = lintGlue('from awsglue.job import Job\njob = Job(g)\njob.init("x", {})\nkey = "AKIAIOSFODNN7EXAMPLE"\njob.commit()\n');
  assert.deepStrictEqual(d.map((x) => x.code), ['GL005']);
});

test('DPU cost model', () => {
  assert.ok(Math.abs(runCost({ DPUSeconds: 3600 }) - 0.44) < 1e-9);
  assert.ok(Math.abs(runCost({ DPUSeconds: 3600, ExecutionClass: 'FLEX' }) - 0.29) < 1e-9);
  assert.ok(Math.abs(runCost({ NumberOfWorkers: 10, WorkerType: 'G.2X', ExecutionTime: 1800 }) - 4.4) < 1e-9);
  assert.ok(Math.abs(runCost({ NumberOfWorkers: 2, WorkerType: 'G.1X', ExecutionTime: 5 }) - 2 * 60 / 3600 * 0.44) < 1e-9, '1-minute minimum');
  assert.ok(Math.abs(runCost({ MaxCapacity: 10, ExecutionTime: 60, GlueVersion: '1.0' }) - 10 * 600 / 3600 * 0.44) < 1e-9, '10-minute minimum on Glue 1.0');
});

test('error classification and normalisation', () => {
  assert.strictEqual(classifyError('Container killed by YARN for exceeding memory limits').kind, 'Memory');
  assert.strictEqual(classifyError('AccessDenied on s3').kind, 'Permissions');
  assert.strictEqual(normalizeError('failed s3://a/b/c at 12 tries id deadbeefcafe'), 'failed s3://… at N tries id #');
});

test('run analytics on demo data', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const a = analyzeRuns(demoJobs(now), { now, days: 30 });
  assert.strictEqual(a.jobs.length, 7);
  assert.ok(a.totals.runs > 900);
  assert.ok(a.totals.cost > 100);
  assert.ok(a.totals.successRate > 0.8 && a.totals.successRate < 1);
  assert.strictEqual(a.daily.series[0].values.length, 31);
  const legacy = a.jobs.find((j) => j.name === 'legacy_crm_export');
  assert.ok(legacy.hints.some((h) => /end of support/.test(h.text)));
  assert.ok(a.failures.some((f) => f.kind === 'Memory'));
  assert.ok(a.failures.some((f) => f.kind === 'Connectivity'));
  const lookup = a.jobs.find((j) => j.name === 'small_lookup_refresh');
  assert.ok(lookup.hints.some((h) => /workers for a/.test(h.text)));
  assert.ok(Math.abs(a.daily.series[0].values.reduce((x, y) => x + y, 0) - a.totals.cost) < 1);
});

run();
