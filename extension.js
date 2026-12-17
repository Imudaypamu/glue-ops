'use strict';
const vscode = require('vscode');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { aws, pool, describeError } = require('./lib/aws');
const { lintGlue, RULES } = require('./lib/lint');
const { analyzeRuns, demoJobs, demoCrawlers } = require('./lib/runs');
const { createPanel } = require('./lib/panel');

const SECTION = 'glueOps';
const VIEW = 'glueOps.dashboard';
const cfg = () => vscode.workspace.getConfiguration(SECTION);
const isDemo = () => cfg().get('demoMode', false);
let ctx; let diags; let tree;

// ------------------------------------------------------------------ linter
const SEV = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, info: vscode.DiagnosticSeverity.Information };
function lintDoc(doc) {
  if (doc.languageId !== 'python' || !cfg().get('lint.enabled', true)) return;
  const disabled = new Set(cfg().get('lint.disabledRules', []));
  diags.set(doc.uri, lintGlue(doc.getText()).filter((f) => !disabled.has(f.code)).map((f) => {
    const line = Math.min(f.line, doc.lineCount - 1);
    const d = new vscode.Diagnostic(new vscode.Range(line, f.col, line, f.col + f.len), `${f.message}. ${f.fix}`, SEV[f.severity]);
    d.source = 'Glue Ops'; d.code = f.code; return d;
  }));
}

class GlueFixes {
  provideCodeActions(doc, range, context) {
    const out = [];
    for (const d of context.diagnostics.filter((x) => x.source === 'Glue Ops')) {
      if (d.code === 'GL001') { const a = new vscode.CodeAction('Add job.commit() at end of script', vscode.CodeActionKind.QuickFix); a.edit = new vscode.WorkspaceEdit(); a.edit.insert(doc.uri, new vscode.Position(doc.lineCount, 0), '\njob.commit()\n'); a.diagnostics = [d]; a.isPreferred = true; out.push(a); }
      if (d.code === 'GL003') {
        const line = doc.lineAt(d.range.start.line).text; const m = line.match(/^(\s*)(\w+)\s*=/);
        const name = m ? m[2] : `source_${d.range.start.line + 1}`;
        const idx = line.lastIndexOf(')');
        if (idx > d.range.start.character) { const a = new vscode.CodeAction(`Add transformation_ctx="${name}"`, vscode.CodeActionKind.QuickFix); a.edit = new vscode.WorkspaceEdit(); a.edit.insert(doc.uri, new vscode.Position(d.range.start.line, idx), `, transformation_ctx="${name}"`); a.diagnostics = [d]; out.push(a); }
      }
      if (d.code === 'GL011') { const a = new vscode.CodeAction('Replace print() with logger.info()', vscode.CodeActionKind.QuickFix); a.edit = new vscode.WorkspaceEdit(); const l = d.range.start.line; const t = doc.lineAt(l).text; a.edit.replace(doc.uri, new vscode.Range(l, 0, l, t.length), t.replace(/print\s*\(/, 'glueContext.get_logger().info(')); a.diagnostics = [d]; out.push(a); }
      if (d.code === 'GL010') { const l = d.range.start.line; const t = doc.lineAt(l).text; const a = new vscode.CodeAction("Add 'JOB_NAME' to getResolvedOptions", vscode.CodeActionKind.QuickFix); a.edit = new vscode.WorkspaceEdit(); a.edit.replace(doc.uri, new vscode.Range(l, 0, l, t.length), t.replace(/\[\s*/, "['JOB_NAME', ").replace(/, \]/, ']')); a.diagnostics = [d]; out.push(a); }
      const dis = new vscode.CodeAction(`Disable rule ${d.code} in settings`, vscode.CodeActionKind.QuickFix);
      dis.command = { command: 'glueOps.disableRule', title: 'Disable', arguments: [d.code] }; out.push(dis);
    }
    return out;
  }
}

// ------------------------------------------------------------------ data
async function fetchJobs() {
  if (isDemo()) return demoJobs().map((x) => x.job);
  const out = []; let token;
  do { const r = await aws(SECTION, ['glue', 'get-jobs', ...(token ? ['--next-token', token] : [])]); out.push(...(r.Jobs || [])); token = r.NextToken; } while (token && out.length < 2000);
  const re = cfg().get('jobFilter', '') ? new RegExp(cfg().get('jobFilter'), 'i') : null;
  return out.filter((j) => !re || re.test(j.Name));
}
async function fetchCrawlers() {
  if (isDemo()) return demoCrawlers();
  const r = await aws(SECTION, ['glue', 'get-crawlers']); return r.Crawlers || [];
}
async function fetchRuns(jobs, progress) {
  if (isDemo()) return demoJobs();
  const max = cfg().get('runsPerJob', 100); let done = 0;
  return pool(jobs.slice(0, cfg().get('maxJobs', 60)), 5, async (job) => {
    const r = await aws(SECTION, ['glue', 'get-job-runs', '--job-name', job.Name, '--max-items', String(max)]);
    if (progress) progress.report({ message: `${++done}/${Math.min(jobs.length, cfg().get('maxJobs', 60))} jobs` });
    return { job, runs: r.JobRuns || [] };
  }).then((rs) => rs.filter((x) => x && !x.__error));
}

// ------------------------------------------------------------------ tree
const STATE_ICON = { SUCCEEDED: ['pass-filled', 'testing.iconPassed'], FAILED: ['error', 'testing.iconFailed'], ERROR: ['error', 'testing.iconFailed'], TIMEOUT: ['watch', 'testing.iconFailed'], RUNNING: ['sync~spin', 'charts.blue'], STARTING: ['sync~spin', 'charts.blue'], STOPPED: ['debug-stop', ''], READY: ['circle-outline', ''] };
const icon = (s) => { const x = STATE_ICON[s] || ['circle-outline', '']; return new vscode.ThemeIcon(x[0], x[1] ? new vscode.ThemeColor(x[1]) : undefined); };
class GlueTree {
  constructor() { this._em = new vscode.EventEmitter(); this.onDidChangeTreeData = this._em.event; this.lastRuns = new Map(); }
  refresh() { this.lastRuns.clear(); this._em.fire(); }
  getTreeItem(n) { return n; }
  async getChildren(n) {
    try {
      if (!n) return [mk('Jobs', 'group-jobs', vscode.TreeItemCollapsibleState.Expanded, { iconPath: new vscode.ThemeIcon('play-circle') }), mk('Crawlers', 'group-crawlers', vscode.TreeItemCollapsibleState.Collapsed, { iconPath: new vscode.ThemeIcon('search') })];
      if (n.kind === 'group-jobs') {
        const jobs = await fetchJobs();
        if (isDemo()) demoJobs().forEach(({ job, runs }) => this.lastRuns.set(job.Name, runs.slice().sort((a, b) => +new Date(b.StartedOn) - +new Date(a.StartedOn))[0]));
        else await pool(jobs.slice(0, 40), 6, async (j) => { const r = await aws(SECTION, ['glue', 'get-job-runs', '--job-name', j.Name, '--max-items', '1']); this.lastRuns.set(j.Name, (r.JobRuns || [])[0]); });
        return jobs.sort((a, b) => a.Name.localeCompare(b.Name)).map((j) => {
          const last = this.lastRuns.get(j.Name);
          return mk(j.Name, 'job', vscode.TreeItemCollapsibleState.None, { job: j, contextValue: 'glueJob', iconPath: icon(last ? last.JobRunState : 'READY'),
            description: [j.WorkerType && j.NumberOfWorkers ? `${j.NumberOfWorkers}×${j.WorkerType}` : '', j.GlueVersion ? 'v' + j.GlueVersion : '', last ? `${last.JobRunState.toLowerCase()} ${ago(last.StartedOn)}` : 'never run'].filter(Boolean).join(' · '),
            tooltip: new vscode.MarkdownString(`**${j.Name}**\n\nScript: \`${(j.Command || {}).ScriptLocation || ''}\`\n\nRole: \`${j.Role || ''}\`${last && last.ErrorMessage ? `\n\n❌ ${last.ErrorMessage}` : ''}`) });
        });
      }
      if (n.kind === 'group-crawlers') {
        return (await fetchCrawlers()).map((c) => mk(c.Name, 'crawler', vscode.TreeItemCollapsibleState.None, { crawler: c, contextValue: 'glueCrawler', iconPath: icon(c.State === 'RUNNING' ? 'RUNNING' : (c.LastCrawl || {}).Status || 'READY'),
          description: `${c.DatabaseName || ''}${c.LastCrawl ? ' · ' + c.LastCrawl.Status.toLowerCase() + ' ' + ago(c.LastCrawl.StartTime) : ''}`, tooltip: `${c.Name}\nDatabase: ${c.DatabaseName}\n${(c.Schedule || {}).ScheduleExpression || 'on demand'}${c.LastCrawl && c.LastCrawl.ErrorMessage ? '\n' + c.LastCrawl.ErrorMessage : ''}` }));
      }
      return [];
    } catch (e) {
      const d = describeError(e);
      return [mk(d.message, 'error', vscode.TreeItemCollapsibleState.None, { iconPath: new vscode.ThemeIcon('error'), tooltip: d.hint, description: d.code }), mk('Open demo dashboard', 'info', vscode.TreeItemCollapsibleState.None, { iconPath: new vscode.ThemeIcon('beaker'), command: { command: 'glueOps.demoDashboard', title: 'Demo' } })];
    }
  }
}
function mk(label, kind, state, extra) { const t = new vscode.TreeItem(label, state); t.kind = kind; return Object.assign(t, extra || {}); }
function ago(t) { const s = (Date.now() - +new Date(t)) / 1000; return s < 3600 ? Math.round(s / 60) + 'm ago' : s < 86400 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago'; }

// ------------------------------------------------------------------ dashboard
function openDashboard(focusJob) {
  const { panel, reused, post } = createPanel(ctx, { viewType: VIEW, title: 'Glue Ops', script: 'app.js', initial: { focusJob: focusJob || null }, onMessage: async (m) => {
    const p = m.payload || {};
    if (m.type === 'ready' || m.type === 'refresh') await load(post);
    else if (m.type === 'startRun') await startRun({ job: { Name: p.job } });
    else if (m.type === 'console') vscode.env.openExternal(vscode.Uri.parse(consoleUrl(p.job, p.runId)));
    else if (m.type === 'openScript') await openScript({ job: { Name: p.job } });
  } });
  if (reused) { load(post); if (focusJob) post('focus', { job: focusJob }); }
  void panel;
}
async function load(post) {
  post('loading', {});
  try {
    const days = cfg().get('days', 30);
    const data = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Glue Ops: loading job runs' }, async (pr) => { const jobs = await fetchJobs(); return fetchRuns(jobs, pr); });
    const crawlers = await fetchCrawlers().catch(() => []);
    post('glue', { demo: isDemo(), at: Date.now(), crawlers: crawlers.map((c) => ({ name: c.Name, state: c.State, db: c.DatabaseName, last: c.LastCrawl ? c.LastCrawl.Status : 'NEVER', lastAt: c.LastCrawl ? c.LastCrawl.StartTime : null, error: c.LastCrawl ? c.LastCrawl.ErrorMessage || '' : '' })), ...analyzeRuns(data, { days, dpuPrice: cfg().get('dpuPrice', 0.44), flexPrice: cfg().get('flexDpuPrice', 0.29) }) });
  } catch (e) { post('failed', describeError(e)); }
}
function consoleUrl(job, runId) {
  const region = cfg().get('region') || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
  const base = `https://${region}.console.aws.amazon.com/gluestudio/home?region=${region}`;
  return job ? `${base}#/editor/job/${encodeURIComponent(job)}/${runId ? 'runs' : 'details'}` : `${base}#/jobs`;
}

// ------------------------------------------------------------------ actions
async function startRun(n) {
  const name = n && n.job ? n.job.Name : await vscode.window.showInputBox({ prompt: 'Glue job name' });
  if (!name) return;
  const argStr = await vscode.window.showInputBox({ prompt: `Arguments for ${name} (optional)`, placeHolder: '--input_path=s3://bucket/in/ --env=dev', value: '' });
  if (argStr === undefined) return;
  const args = {}; (argStr.match(/--[\w-]+=\S+/g) || []).forEach((a) => { const i = a.indexOf('='); args[a.slice(0, i)] = a.slice(i + 1); });
  const ok = await vscode.window.showWarningMessage(`Start Glue job "${name}"${Object.keys(args).length ? ' with ' + Object.keys(args).length + ' argument(s)' : ''}? This incurs DPU charges.`, { modal: true }, 'Start');
  if (ok !== 'Start') return;
  if (isDemo()) { vscode.window.showInformationMessage(`Demo mode: would start ${name}.`); return; }
  const r = await aws(SECTION, ['glue', 'start-job-run', '--job-name', name, ...(Object.keys(args).length ? ['--arguments', JSON.stringify(args)] : [])]);
  vscode.window.showInformationMessage(`Started ${name}: ${r.JobRunId}`, 'Open in console').then((x) => x && vscode.env.openExternal(vscode.Uri.parse(consoleUrl(name, r.JobRunId))));
  setTimeout(() => tree.refresh(), 4000);
}
async function startCrawler(n) {
  if (!n || !n.crawler) return;
  if (isDemo()) { vscode.window.showInformationMessage(`Demo mode: would start crawler ${n.crawler.Name}.`); return; }
  await aws(SECTION, ['glue', 'start-crawler', '--name', n.crawler.Name], { json: false });
  vscode.window.showInformationMessage(`Crawler ${n.crawler.Name} started.`); setTimeout(() => tree.refresh(), 3000);
}
async function openScript(n) {
  let job = n && n.job;
  if (!job || !job.Command) {
    if (isDemo()) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(ctx.extensionPath, 'samples', 'sales_etl_job.py'))); return; }
    job = (await aws(SECTION, ['glue', 'get-job', '--job-name', job.Name])).Job;
  }
  const loc = job.Command && job.Command.ScriptLocation;
  if (!loc) { vscode.window.showWarningMessage('Job has no script location.'); return; }
  if (isDemo()) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(ctx.extensionPath, 'samples', 'sales_etl_job.py'))); return; }
  const dir = path.join(os.tmpdir(), 'glue-ops', job.Name); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(loc));
  await aws(SECTION, ['s3', 'cp', loc, file, '--only-show-errors'], { json: false });
  await vscode.window.showTextDocument(vscode.Uri.file(file));
  vscode.window.showInformationMessage(`Downloaded ${loc}. Edit it, then run "Glue Ops: Upload Script" to deploy.`, 'Upload now').then((x) => x && uploadScript(vscode.Uri.file(file), loc));
}
async function uploadScript(uri, target) {
  const file = uri && uri.fsPath ? uri : (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
  if (!file) return;
  const dest = target || await vscode.window.showInputBox({ prompt: 'Upload script to', placeHolder: 's3://bucket/scripts/job.py' });
  if (!dest) return;
  const problems = lintGlue(fs.readFileSync(file.fsPath, 'utf8')).filter((f) => f.severity === 'error');
  if (problems.length) { const go = await vscode.window.showWarningMessage(`Script has ${problems.length} Glue Ops error(s): ${problems.map((p) => p.code).join(', ')}. Upload anyway?`, { modal: true }, 'Upload'); if (go !== 'Upload') return; }
  if (isDemo()) { vscode.window.showInformationMessage('Demo mode: upload skipped.'); return; }
  await aws(SECTION, ['s3', 'cp', file.fsPath, dest, '--only-show-errors'], { json: false });
  vscode.window.showInformationMessage(`Uploaded to ${dest}`);
}

function activate(context) {
  ctx = context;
  diags = vscode.languages.createDiagnosticCollection('glue-ops');
  context.subscriptions.push(diags);
  tree = new GlueTree();
  context.subscriptions.push(vscode.window.createTreeView('glueOps.resources', { treeDataProvider: tree }));
  context.subscriptions.push(vscode.languages.registerCodeActionsProvider({ language: 'python' }, new GlueFixes(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }));
  vscode.workspace.textDocuments.forEach(lintDoc);
  let timer;
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(lintDoc),
    vscode.workspace.onDidChangeTextDocument((e) => { clearTimeout(timer); timer = setTimeout(() => lintDoc(e.document), 400); }),
    vscode.workspace.onDidCloseTextDocument((d) => diags.delete(d.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration(SECTION)) { vscode.workspace.textDocuments.forEach(lintDoc); tree.refresh(); } })
  );
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => { try { await fn(...a); } catch (e) { const d = describeError(e); vscode.window.showErrorMessage(`Glue: ${d.message}${d.hint ? ' - ' + d.hint : ''}`); } }));
  reg('glueOps.dashboard', (n) => openDashboard(n && n.job ? n.job.Name : undefined));
  reg('glueOps.demoDashboard', async () => { if (!isDemo()) await cfg().update('demoMode', true, vscode.ConfigurationTarget.Global); openDashboard(); });
  reg('glueOps.refresh', () => tree.refresh());
  reg('glueOps.startJobRun', startRun);
  reg('glueOps.startCrawler', startCrawler);
  reg('glueOps.openScript', openScript);
  reg('glueOps.uploadScript', (uri) => uploadScript(uri));
  reg('glueOps.openConsole', (n) => vscode.env.openExternal(vscode.Uri.parse(consoleUrl(n && n.job ? n.job.Name : undefined))));
  reg('glueOps.toggleDemo', () => cfg().update('demoMode', !isDemo(), vscode.ConfigurationTarget.Global));
  reg('glueOps.disableRule', async (code) => { const cur = new Set(cfg().get('lint.disabledRules', [])); cur.add(code); await cfg().update('lint.disabledRules', [...cur], vscode.ConfigurationTarget.Workspace); });
  reg('glueOps.lintRules', async () => { const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# Glue Ops lint rules\n\n| Code | Severity | Rule | Fix |\n|---|---|---|---|\n' + Object.entries(RULES).map(([k, r]) => `| ${k} | ${r.severity} | ${r.title} | ${r.fix} |`).join('\n') }); vscode.window.showTextDocument(doc); });
}

function deactivate() {}
module.exports = { activate, deactivate };
