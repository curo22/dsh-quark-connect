/**
 * Auto-launch: bring a CDP-enabled Quark up when the plugin cannot find one.
 *
 * The debug port flag is read once at process start, so a Quark that is already
 * running without it cannot be converted — it has to be closed and reopened.
 * That is the one destructive step here, and it is gated: only a Quark that
 * answered "no DevTools endpoint" is closed, never one we can talk to.
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const KBOT_URL = 'https://kbot.quark.cn/work';

/** Install roots worth probing, newest version first. */
function quakeExeCandidates() {
  const out = [];
  const roots = [
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Quark'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Quark'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Quark'),
  ].filter((p) => p && existsSync(p));

  for (const root of roots) {
    let versions = [];
    try {
      versions = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d+(\.\d+){2,}$/.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => {
          const pa = a.split('.').map(Number);
          const pb = b.split('.').map(Number);
          for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
            const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
            if (diff !== 0) return diff;
          }
          return 0;
        });
    } catch {
      /* unreadable install dir */
    }
    for (const v of versions) out.push(join(root, v, 'quark.exe'));
    out.push(join(root, 'quark.exe'));
  }
  return [...new Set(out)].filter((p) => existsSync(p));
}

function userDataDir() {
  const base = process.env.LOCALAPPDATA;
  if (!base) return null;
  const dir = join(base, 'Quark', 'User Data');
  return existsSync(dir) ? dir : null;
}

/** True when any Quark process is alive (the launcher counts). */
async function quarkProcesses() {
  const { execFile } = await import('node:child_process');
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
    });
  if (process.platform !== 'win32') return (await run('pgrep', ['-f', 'quark'])).trim();
  const out = await run('tasklist', ['/FI', 'IMAGENAME eq quark.exe', '/NH']);
  return /quark\.exe/i.test(out) ? out : '';
}

async function cdpAnswers(port, timeoutMs = 900) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal });
    if (!res.ok) return false;
    const body = await res.json();
    return typeof body?.webSocketDebuggerUrl === 'string';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdpAnswers(port)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

/**
 * Ensure a Quark window exposes `port`.
 *
 * Returns `{launched, killed, url, reason}`; never throws, because the caller
 * treats a failed relaunch as "bridge still offline" and reports it in-band.
 */
export async function ensureQuark({ port, logger, allowRestart = true, bootTimeoutMs = 25000 } = {}) {
  const log = (level, message) => logger?.[level]?.(`quark: ${message}`);

  if (await cdpAnswers(port)) {
    return { launched: false, killed: false, reason: 'already listening' };
  }

  let killed = false;
  if (await quarkProcesses()) {
    if (!allowRestart) {
      log('warn', `Quark is running without a DevTools endpoint on ${port}; enable autoLaunch to let the plugin restart it`);
      return { launched: false, killed: false, reason: 'quark running without debug port' };
    }
    log('warn', `Quark is running without a DevTools endpoint on ${port}; closing it to relaunch with the flag`);
    await closeQuark();
    killed = true;
    if (!(await waitForGone(6000))) {
      log('warn', 'Quark did not exit; leaving it alone');
      return { launched: false, killed: true, reason: 'quark would not exit' };
    }
  }

  const exe = quakeExeCandidates()[0];
  if (!exe) {
    log('warn', 'Quark is not installed in any of the usual locations');
    return { launched: false, killed, reason: 'quark.exe not found' };
  }
  const profile = userDataDir();
  if (!profile) {
    log('warn', 'Quark user-data directory not found; launching with a bare profile');
  }

  const args = [`--remote-debugging-port=${port}`];
  if (profile) args.push(`--user-data-dir=${profile}`);
  args.push('--restore-last-session', KBOT_URL);

  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    log('info', `launched ${exe} on port ${port}`);
  } catch (e) {
    log('warn', `could not launch Quark: ${e.message}`);
    return { launched: false, killed, reason: e.message };
  }

  if (!(await waitForCdp(port, bootTimeoutMs))) {
    log('warn', `Quark started but no DevTools endpoint appeared on ${port}`);
    return { launched: true, killed, reason: 'devtools never answered' };
  }
  return { launched: true, killed, reason: 'relaunched' };
}

async function closeQuark() {
  const { execFile } = await import('node:child_process');
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
    });
  if (process.platform === 'win32') {
    await run('taskkill', ['/IM', 'quark.exe', '/T', '/F']);
  } else {
    await run('pkill', ['-f', 'quark']);
  }
}

async function waitForGone(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await quarkProcesses())) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}
