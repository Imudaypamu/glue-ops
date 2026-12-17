'use strict';
/**
 * AWS Glue (PySpark) job script linter. Line-based static analysis tuned for
 * the most common Glue reliability, bookmark, performance and security issues.
 */

const RULES = {
  GL001: { severity: 'error', title: 'Job never committed', fix: 'Call job.commit() at the end of the script, otherwise job bookmarks never advance.' },
  GL002: { severity: 'warning', title: 'job.init() missing', fix: "job = Job(glueContext); job.init(args['JOB_NAME'], args)" },
  GL003: { severity: 'warning', title: 'Missing transformation_ctx', fix: 'Add transformation_ctx="<unique name>" so job bookmarks can track this source/sink.' },
  GL004: { severity: 'warning', title: 'Duplicate transformation_ctx', fix: 'transformation_ctx values must be unique per job.' },
  GL005: { severity: 'error', title: 'Hard-coded AWS credentials', fix: 'Remove keys from code. Glue jobs use the job IAM role; read secrets from Secrets Manager.' },
  GL006: { severity: 'warning', title: 'collect()/toPandas() on a distributed dataset', fix: 'Pulls all data to the driver (OOM risk). Aggregate or limit first, or write to S3.' },
  GL007: { severity: 'warning', title: 'repartition(1)/coalesce(1)', fix: 'A single partition serialises the write on one executor. Use a larger number or maxRecordsPerFile.' },
  GL008: { severity: 'info', title: 'Python UDF', fix: 'Python UDFs move rows between the JVM and Python. Prefer pyspark.sql.functions, or pandas_udf.' },
  GL009: { severity: 'info', title: 'count() used as an action', fix: 'Every count() re-executes the plan. cache() before reusing the DataFrame or remove debug counts.' },
  GL010: { severity: 'warning', title: 'Missing JOB_NAME in getResolvedOptions', fix: "Include 'JOB_NAME' in getResolvedOptions(sys.argv, ['JOB_NAME', ...])." },
  GL011: { severity: 'info', title: 'print() in a Glue job', fix: 'Use glueContext.get_logger() so messages appear in the CloudWatch continuous log with the job run id.' },
  GL012: { severity: 'warning', title: 'S3 small-file write without grouping', fix: 'Reading many small files: add connection_options {"groupFiles": "inPartition", "groupSize": "134217728"}.' },
  GL013: { severity: 'warning', title: 'Overwrite without partitionOverwriteMode=dynamic', fix: 'mode("overwrite") on a partitioned table deletes every partition. Set spark.sql.sources.partitionOverwriteMode=dynamic.' },
  GL014: { severity: 'info', title: 'DynamicFrame ⇄ DataFrame round trip', fix: 'Repeated toDF()/fromDF() conversions add schema resolution cost. Stay in one API where possible.' },
  GL015: { severity: 'warning', title: 'SELECT * in spark.sql', fix: 'Select only needed columns so Parquet column pruning applies.' },
  GL016: { severity: 'info', title: 'Hard-coded S3 path', fix: 'Pass paths as job parameters (--input_path) so the same script runs in every environment.' },
  GL017: { severity: 'warning', title: 'purge_s3_path / delete without retention', fix: 'Pass options={"retentionPeriod": <hours>} to avoid deleting freshly written data.' }
};

function lintGlue(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const add = (code, line, col, len, extra) => out.push({ code, line, col, len: len || 1, ...RULES[code], message: RULES[code].title + (extra ? ': ' + extra : '') });
  const full = lines.join('\n');
  const isGlue = /from\s+awsglue|import\s+awsglue|GlueContext/.test(full);
  if (!isGlue) return [];
  const code = lines.map((l) => l.replace(/#.*$/, ''));
  const has = (re) => code.some((l) => re.test(l));
  const ctxSeen = new Map();
  let s3Paths = 0;
  code.forEach((l, i) => {
    let m;
    if ((m = l.match(/(create_dynamic_frame|write_dynamic_frame)\.(from_catalog|from_options|from_jdbc_conf)\s*\(/))) {
      // collect the full call (multi-line) up to the balanced paren
      let depth = 0; let call = ''; let j = i; let started = false;
      for (; j < code.length && j < i + 40; j++) {
        const seg = j === i ? code[j].slice(m.index) : code[j];
        for (const ch of seg) { if (ch === '(') { depth++; started = true; } else if (ch === ')') depth--; call += ch; if (started && depth === 0) break; }
        if (started && depth === 0) break; call += '\n';
      }
      const ctx = call.match(/transformation_ctx\s*=\s*["']([^"']+)["']/);
      if (!ctx) add('GL003', i, m.index, m[0].length - 1, `${m[1]}.${m[2]}`);
      else if (ctxSeen.has(ctx[1])) add('GL004', i, m.index, m[0].length - 1, `"${ctx[1]}" also used on line ${ctxSeen.get(ctx[1]) + 1}`);
      else ctxSeen.set(ctx[1], i);
      if (m[1] === 'create_dynamic_frame' && m[2] === 'from_options' && /connection_type\s*=\s*["']s3["']/.test(call) && !/groupFiles/.test(call) && /["']format["']\s*:|format\s*=\s*["'](json|csv)/.test(call) && /json|csv/.test(call)) add('GL012', i, m.index, m[0].length - 1);
    }
    if ((m = l.match(/(AKIA|ASIA)[A-Z0-9]{16}/)) || (m = l.match(/aws_secret_access_key\s*[=:]\s*["'][^"']{20,}["']/i))) add('GL005', i, m.index, m[0].length);
    if ((m = l.match(/\.(collect|toPandas)\s*\(\s*\)/))) add('GL006', i, m.index + 1, m[1].length);
    if ((m = l.match(/\.(repartition|coalesce)\s*\(\s*1\s*\)/))) add('GL007', i, m.index + 1, m[0].length - 1);
    if ((m = l.match(/(@udf\b|\budf\s*\(|F\.udf\s*\(|spark\.udf\.register)/))) add('GL008', i, m.index, m[0].length);
    if ((m = l.match(/\.count\s*\(\s*\)/)) && !/\.groupBy|\.agg|F\.count|functions\.count/.test(l)) add('GL009', i, m.index + 1, 5);
    if ((m = l.match(/getResolvedOptions\s*\(\s*sys\.argv\s*,\s*\[([^\]]*)\]/)) && !/['"]JOB_NAME['"]/.test(m[1])) add('GL010', i, m.index, 18);
    if ((m = l.match(/^\s*print\s*\(/))) add('GL011', i, l.indexOf('print'), 5);
    if ((m = l.match(/\.mode\s*\(\s*["']overwrite["']\s*\)/)) && /partitionBy/.test(code.slice(Math.max(0, i - 3), i + 4).join(' ')) && !has(/partitionOverwriteMode/)) add('GL013', i, m.index + 1, m[0].length - 1);
    if ((m = l.match(/\bspark\.sql\s*\(\s*(f?["']{1,3})\s*select\s+\*/i))) add('GL015', i, m.index, m[0].length);
    if ((m = l.match(/["']s3a?:\/\/[^"'{}]+["']/)) && ++s3Paths <= 3 && !/getResolvedOptions/.test(l)) add('GL016', i, m.index, m[0].length);
    if ((m = l.match(/purge_(s3_path|table)\s*\(/)) && !/retentionPeriod/.test(code.slice(i, i + 4).join(' '))) add('GL017', i, m.index, m[0].length - 1);
  });
  const roundTrips = code.filter((l) => /DynamicFrame\.fromDF\s*\(/.test(l)).length;
  if (roundTrips >= 3) { const i = code.findIndex((l) => /DynamicFrame\.fromDF\s*\(/.test(l)); add('GL014', i, code[i].indexOf('fromDF'), 6, `${roundTrips} conversions`); }
  const usesJob = has(/\bJob\s*\(/);
  if (!usesJob) add('GL002', 0, 0, 1);
  else if (!has(/\.init\s*\(/)) { const i = code.findIndex((l) => /\bJob\s*\(/.test(l)); add('GL002', i, 0, code[i].length); }
  if (usesJob && !has(/\.commit\s*\(\s*\)/)) add('GL001', Math.max(0, lines.length - 1), 0, 1);
  return out.sort((a, b) => a.line - b.line);
}

module.exports = { lintGlue, RULES };
