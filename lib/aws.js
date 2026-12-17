'use strict';
/**
 * AWS CLI bridge. Uses your existing AWS CLI v2 installation and credentials
 * (profiles, SSO, env vars) - no secrets are ever stored by the extension.
 *
 * Profile resolution order:
 *   1. <extension>.profile setting (or the profile picked in the extension's status-bar picker)
 *   2. AWS_PROFILE environment variable
 *   3. AWS CLI default chain
 */
const vscode = require('vscode');
const cp = require('child_process');

class AwsCliError extends Error {
  constructor(message, code, stderr) { super(message); this.code = code; this.stderr = stderr; }
}

function resolveProfile(section) {
  const own = vscode.workspace.getConfiguration(section).get('profile');
  if (own) return own;
  return process.env.AWS_PROFILE || '';
}

function resolveRegion(section) {
  const own = vscode.workspace.getConfiguration(section).get('region');
  if (own) return own;
  return process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || '';
}

function cliPath(section) {
  return vscode.workspace.getConfiguration(section).get('cliPath') || 'aws';
}

function quoteWin(a) { return '"' + String(a).replace(/"/g, '""') + '"'; }

function execRaw(bin, args, options) {
  return new Promise((resolve, reject) => {
    const run = (useShell) => {
      const child = useShell
        ? cp.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + [bin].concat(args).map(quoteWin).join(' ') + '"'], { windowsVerbatimArguments: true, env: options.env })
        : cp.spawn(bin, args, { env: options.env });
      let out = ''; let err = '';
      const timer = setTimeout(() => { child.kill(); reject(new AwsCliError(`AWS CLI timed out after ${options.timeout / 1000}s`, 'TIMEOUT', err)); }, options.timeout);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => {
        clearTimeout(timer);
        if (!useShell && process.platform === 'win32' && (e.code === 'ENOENT' || e.code === 'EINVAL')) return run(true);
        if (e.code === 'ENOENT') return reject(new AwsCliError('AWS CLI not found. Install AWS CLI v2 (https://aws.amazon.com/cli/) or set the "cliPath" setting.', 'NO_CLI', ''));
        reject(new AwsCliError(e.message, e.code, err));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (useShell && code !== 0 && /is not recognized as an internal or external command/i.test(err)) {
          return reject(new AwsCliError('AWS CLI not found. Install AWS CLI v2 (https://aws.amazon.com/cli/) or set the "cliPath" setting.', 'NO_CLI', err));
        }
        if (code !== 0) return reject(new AwsCliError(friendly(err) || `AWS CLI exited with code ${code}`, classify(err), err));
        resolve(out);
      });
    };
    run(false);
  });
}

function classify(stderr) {
  if (/ExpiredToken|token has expired|SSO session.*expired|refresh failed/i.test(stderr)) return 'EXPIRED';
  if (/Unable to locate credentials|NoCredentialProviders|could not be found|config profile/i.test(stderr)) return 'NO_CREDS';
  if (/AccessDenied|not authorized|UnauthorizedOperation/i.test(stderr)) return 'ACCESS_DENIED';
  return 'ERROR';
}
function friendly(stderr) {
  const s = String(stderr || '').trim();
  const m = s.match(/An error occurred \(([^)]+)\)[^:]*:\s*(.+)/);
  if (m) return `${m[1]}: ${m[2]}`;
  return s.split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
}

/**
 * Run an AWS CLI command and parse JSON output.
 * @param {string} section configuration section of the calling extension
 * @param {string[]} args  e.g. ['s3api','list-buckets']
 * @param {{json?:boolean, timeout?:number, region?:string, profile?:string}} [o]
 */
async function aws(section, args, o = {}) {
  const profile = o.profile !== undefined ? o.profile : resolveProfile(section);
  const region = o.region !== undefined ? o.region : resolveRegion(section);
  const full = [...args];
  if (o.json !== false) full.push('--output', 'json');
  if (profile) full.push('--profile', profile);
  if (region) full.push('--region', region);
  full.push('--no-cli-pager');
  const env = { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' };
  const out = await execRaw(cliPath(section), full, { timeout: o.timeout || 120000, env });
  if (o.json === false) return out;
  const t = out.trim();
  if (!t) return {};
  try { return JSON.parse(t); } catch (e) { throw new AwsCliError('Could not parse AWS CLI output as JSON', 'PARSE', t.slice(0, 500)); }
}

/** Run with limited parallelism. */
async function pool(items, limit, fn) {
  const results = new Array(items.length); let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; try { results[idx] = await fn(items[idx], idx); } catch (e) { results[idx] = { __error: e }; } }
  });
  await Promise.all(workers);
  return results;
}

function describeError(e) {
  if (!e) return 'Unknown error';
  const hints = {
    NO_CLI: 'Install AWS CLI v2 and reload VS Code.',
    NO_CREDS: 'Configure credentials with `aws configure` or `aws configure sso`, or pick a profile.',
    EXPIRED: 'Your session expired. Run `aws sso login --profile <name>`, then refresh.',
    ACCESS_DENIED: 'Your IAM identity lacks permission for this call.'
  };
  return { message: e.message || String(e), code: e.code || 'ERROR', hint: hints[e.code] || '' };
}

module.exports = { aws, pool, resolveProfile, resolveRegion, describeError, AwsCliError };
