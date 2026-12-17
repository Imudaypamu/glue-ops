/* Glue Ops dashboard */
(function () {
  const { h, clear, fmt, post, on, badge, hero, btn, kpis, card, empty, table } = UI;
  const app = document.getElementById('app');
  let d = null; let focus = (window.__INITIAL__ || {}).focusJob || null;
  const money = (v) => '$' + fmt.num(v || 0, v < 100 ? 2 : 0);
  const dur = (s) => (s ? fmt.ms(s * 1000) : '–');
  const ST = { SUCCEEDED: 'good', FAILED: 'critical', ERROR: 'critical', TIMEOUT: 'serious', RUNNING: 'info', STARTING: 'info', STOPPED: 'warning', NEVER: 'info', READY: 'info' };

  on('loading', () => { if (!d) { clear(app); app.appendChild(h('div', { class: 'boot' }, h('span', { class: 'spinner' }), h('div', { class: 'mt-8' }, 'Loading Glue jobs and runs…'))); } });
  on('failed', (e) => { clear(app); app.appendChild(card(null, empty('⚠', e.code || 'Error', `${e.message} ${e.hint || ''}`, btn('Retry', () => post('refresh'))))); });
  on('glue', (x) => { d = x; render(); });
  on('focus', (x) => { focus = x.job; render(); });

  function render() {
    clear(app);
    const t = d.totals;
    app.appendChild(hero({ icon: '⚙', title: 'Glue Ops', subtitle: `${t.jobs} jobs · ${fmt.num(t.runs)} runs in the last ${d.days} days · updated ${new Date(d.at).toLocaleTimeString()}`,
      meta: d.demo ? [badge('info', 'Demo data')] : [], actions: [btn('⟳ Refresh', () => post('refresh')), btn('Glue Studio ↗', () => post('console', {}))] }));
    app.appendChild(kpis([
      { label: `Cost (${d.days} d)`, value: money(t.cost), foot: `≈ ${money(t.monthly)} / month` },
      { label: 'Success rate', value: t.successRate === null ? '–' : (t.successRate * 100).toFixed(1) + '%', status: t.successRate === null ? '' : t.successRate >= 0.95 ? 'good' : t.successRate >= 0.85 ? 'warning' : 'serious', foot: `${fmt.num(t.failed)} failed / timed out` },
      { label: 'Runs', value: fmt.num(t.runs), foot: `${t.running} running now` },
      { label: 'Failure signatures', value: String(d.failures.length), status: d.failures.length ? 'warning' : 'good', foot: d.failures[0] ? d.failures[0].kind + ' most common' : 'no failures' },
      { label: 'Optimisation hints', value: String(d.jobs.reduce((a, j) => a + j.hints.length, 0)), foot: 'right-sizing, upgrades, Flex' }
    ]));
    const host = h('div'); app.appendChild(host);
    const api = UI.tabs(host, [
      { id: 'overview', label: 'Overview', render: renderOverview },
      { id: 'jobs', label: 'Jobs', count: d.jobs.length, render: renderJobs },
      { id: 'failures', label: 'Failures', count: d.failures.length, render: renderFailures },
      { id: 'runs', label: 'Runs', render: renderRuns },
      { id: 'crawlers', label: 'Crawlers', count: d.crawlers.length, render: renderCrawlers }
    ], { key: 'glue' });
    if (focus) api.select('runs');
  }

  function renderOverview(el) {
    const grid = h('div', { class: 'grid' }); el.appendChild(grid);
    grid.appendChild(card('Daily DPU cost', Charts.columns(d.daily, { fmt: (v) => '$' + fmt.compact(v), height: 220 }), { span: 6 }));
    grid.appendChild(card('Daily runs', Charts.columns(d.dailyRuns, { height: 220 }), { span: 6 }));
    grid.appendChild(card('Cost by job', Charts.hbars(d.jobs.map((j) => ({ label: j.name, value: j.cost, status: j.lastState === 'FAILED' ? 'critical' : undefined })), { fmt: money, onClick: (x) => { focus = x.label; render(); } }), { span: 6 }));
    const hints = d.jobs.flatMap((j) => j.hints.map((x) => ({ severity: x.severity, title: j.name, detail: x.text })));
    grid.appendChild(card('Optimisation hints', UI.findingsList(hints, { emptyTitle: 'No hints', emptyText: 'Jobs look right-sized.' }), { span: 6 }));
  }

  function renderJobs(el) {
    el.appendChild(card(null, table(d.jobs, [
      { key: 'name', label: 'Job', render: (r) => h('strong', null, r.name) },
      { key: 'lastState', label: 'Last run', render: (r) => badge(ST[r.lastState] || 'info', r.lastState.toLowerCase()) },
      { key: 'runs', label: 'Runs', num: true },
      { key: 'successRate', label: 'Success', num: true, fmt: (v) => (v === null ? '–' : (v * 100).toFixed(0) + '%') },
      { key: 'p50', label: 'p50', num: true, fmt: dur }, { key: 'p95', label: 'p95', num: true, fmt: dur },
      { key: 'workerType', label: 'Capacity', render: (r) => `${r.workers ? r.workers + '× ' : ''}${r.workerType}${r.executionClass === 'FLEX' ? ' (Flex)' : ''}` },
      { key: 'glueVersion', label: 'Glue' },
      { key: 'cost', label: 'Cost', num: true, fmt: money, bar: { color: 'var(--s1)' } },
      { key: 'x', label: '', sortable: false, render: (r) => h('span', { class: 'row', style: { gap: '6px' } }, btn('Runs', () => { focus = r.name; render(); }), btn('Script', () => post('openScript', { job: r.name })), btn('▶ Run', () => post('startRun', { job: r.name }))) }
    ], { sort: { key: 'cost', dir: 'desc' } }), { span: 12 }));
  }

  function renderFailures(el) {
    if (!d.failures.length) { el.appendChild(card(null, empty('✓', 'No failures', `No failed runs in the last ${d.days} days.`))); return; }
    el.appendChild(card('Failure kinds', Charts.donut(Object.entries(d.failures.reduce((a, f) => { a[f.kind] = (a[f.kind] || 0) + f.count; return a; }, {})).map(([label, value]) => ({ label, value }))), { span: 12 }));
    el.appendChild(h('div', { class: 'list mt-16' }, d.failures.map((f) => h('div', { class: 'list-item finding' },
      badge('critical', f.count + '×'),
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { class: 'title' }, f.kind, h('span', { class: 'subtle', style: { marginLeft: '8px', fontWeight: 400 } }, f.jobs.join(', '))),
        h('div', { class: 'desc mono' }, f.sample),
        h('div', { class: 'fix' }, h('b', null, 'Fix: '), f.hint))))));
  }

  function renderRuns(el) {
    const rows = focus ? d.recentRuns.filter((r) => r.job === focus) : d.recentRuns;
    const tools = focus ? [h('span', { class: 'subtle' }, 'Job: ' + focus), btn('Show all', () => { focus = null; render(); })] : null;
    if (focus) {
      const series = rows.slice().reverse();
      el.appendChild(card(`${focus}: duration per run`, Charts.line({ x: series.map((r) => new Date(r.startedOn).toLocaleDateString()), series: [{ name: 'Duration (min)', values: series.map((r) => +(r.duration / 60).toFixed(1)) }] }, { height: 200 }), { span: 12 }));
    }
    el.appendChild(card(null, table(rows, [
      { key: 'startedOn', label: 'Started', fmt: (v) => new Date(v).toLocaleString() },
      { key: 'job', label: 'Job' },
      { key: 'state', label: 'State', render: (r) => badge(ST[r.state] || 'info', r.state.toLowerCase()) },
      { key: 'duration', label: 'Duration', num: true, fmt: dur },
      { key: 'workers', label: 'Workers', num: true, render: (r) => `${r.workers || '–'}× ${r.workerType || ''}` },
      { key: 'cost', label: 'Cost', num: true, fmt: money, bar: { color: 'var(--s2)' } },
      { key: 'error', label: 'Error', render: (r) => h('span', { class: 'subtle ellipsis', title: r.error, style: { maxWidth: '320px', display: 'inline-block' } }, r.error || '') },
      { key: 'x', label: '', sortable: false, render: (r) => btn('↗', () => post('console', { job: r.job, runId: r.id })) }
    ], { tools, pageSize: 50 }), { span: 12 }));
  }

  function renderCrawlers(el) {
    el.appendChild(card(null, table(d.crawlers, [
      { key: 'name', label: 'Crawler', render: (r) => h('strong', null, r.name) },
      { key: 'state', label: 'State', render: (r) => badge(r.state === 'RUNNING' ? 'info' : 'good', r.state.toLowerCase()) },
      { key: 'last', label: 'Last crawl', render: (r) => badge(ST[r.last] || 'info', r.last.toLowerCase()) },
      { key: 'lastAt', label: 'When', fmt: (v) => (v ? new Date(v).toLocaleString() : '–') },
      { key: 'db', label: 'Database' },
      { key: 'error', label: 'Error', fmt: (v) => v || '' }
    ], { search: false }), { span: 12 }));
  }

  post('ready');
})();
