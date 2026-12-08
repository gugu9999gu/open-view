import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scanProject, scanSingleFileUpdate } from './lib/scanner.mjs';
import { startScanWorker } from './lib/scan-worker.mjs';
import { readProjectSource, inspectEnvMetadata } from './lib/source-reader.mjs';
import { TraceHub } from './lib/trace-hub.mjs';
import { createTargetProxy, isLoopbackTarget } from './lib/proxy.mjs';
import { resolveStackFrames } from './lib/sourcemap.mjs';
import { scanDesignSources } from './lib/design-scanner.mjs';
import { candidatePorts } from './lib/dev-ports.mjs';
import { createProjectWatcher } from './lib/watcher.mjs';
import { analyzeProvenance } from './lib/provenance.mjs';
import { buildVerifiedIdeUri } from './lib/ide-opener.mjs';
import { ChaosEngine } from './lib/chaos.mjs';
import { saveTraceSession, listTraceSessions, deleteTraceSession, diffTraceSessions } from './lib/trace-store.mjs';
import { detectMobileProject } from './lib/mobile-detector.mjs';
import { createMobileBridge, ANDROID_SERIAL_RE, IOS_UDID_RE } from './lib/mobile-devices.mjs';
import { parseFlutterDebugUri } from './lib/mobile-vm.mjs';
import { buildPageFlow, evaluatePersonaLens, routeMatchesPattern } from './lib/flow-graph.mjs';
import { inspectGitWorkspace, inspectGitWorkspaceAsync, resolveVerifiedWorktree, switchGitBranch, validateBranchName, createManagedDevController, loopbackAnswers, pathKey } from './lib/git-worktree.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_JSON_BODY_BYTES = 64 * 1024;
const STUDIO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: http://127.0.0.1:* http://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*; connect-src 'self'";

export function authorizedHost(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        req.pause();
        const err = new Error('Request payload exceeds 64KB limit.');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON request body.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}

async function readSafePublicAsset(relPath) {
  const full = path.join(here, 'public', relPath);
  const lst = await fs.lstat(full);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    const err = new Error('Not found');
    err.statusCode = 404;
    throw err;
  }
  return fs.readFile(full, 'utf8');
}

export function createServer({
  project,
  port = 4317,
  proxyPort = null,
  targetUrl = null,
  token = crypto.randomBytes(32).toString('hex'),
  watch = true,
  mobile = {},
} = {}) {
  let activeProject = project;
  let scanPromise = null;
  let scanHandle = null;
  let scanDir = null;
  let scanNeedsFollowUp = false;
  let lastGraph = null;
  let graphSeq = 0;
  let designCache = null;
  let designPromise = null;
  let designSeq = 0;
  let publicFilesCache = null;
  let remoteDbCache = null;
  let proxyInstance = null;
  let activeTargetUrl = targetUrl || null;
  let activeProxyInfo = null;
  let idleUnusedTimer = null;
  const bridgeNonce = crypto.randomBytes(16).toString('hex');
  const ingestToken =
    typeof mobile?.ingestToken === 'string' && /^[0-9a-f]{32,128}$/i.test(mobile.ingestToken)
      ? mobile.ingestToken
      : crypto.randomBytes(32).toString('hex');
  let lastIngestRejectWarnAt = 0;
  const traceHub = new TraceHub();
  const chaosEngine = new ChaosEngine();
  let mobileDetection = activeProject ? detectMobileProject(activeProject) : { detected: false, primary: null, stacks: [], appIds: { android: null, ios: null }, dirs: { android: null, ios: null }, webPreview: { available: false, kind: null, defaultPort: null, plan: null }, metro: { expected: false, port: 8081 }, notes: [] };
  let mobileBridge = null;
  let selectedDeviceId = typeof mobile?.deviceId === 'string' && (ANDROID_SERIAL_RE.test(mobile.deviceId) || IOS_UDID_RE.test(mobile.deviceId)) ? mobile.deviceId : null;
  const metroUrl = typeof mobile?.metroUrl === 'string' && isLoopbackTarget(mobile.metroUrl) ? mobile.metroUrl : null;
  let flutterVmUri = null;
  let devLogTailTimer = null;
  let devLogOffset = 0;

  function ensureMobileBridge() {
    if (mobileBridge) return mobileBridge;
    mobileBridge = createMobileBridge({
      projectRoot: activeProject,
      detection: mobileDetection,
      ...(mobile?.runner ? { runner: mobile.runner } : {}),
      ...(mobile?.tools !== undefined ? { tools: mobile.tools } : {}),
      ...(mobile?.platform ? { platform: mobile.platform } : {}),
      ...(mobile?.now ? { now: mobile.now } : {}),
      allowedReversePorts: () => [
        currentPort(),
        activeProxyInfo?.proxyPort || null,
        metroUrl ? Number(new URL(metroUrl).port) : (mobileDetection.metro?.expected ? mobileDetection.metro.port : null),
      ].filter((p) => Number.isInteger(p) && p >= 1024 && p <= 65535),
      onLog: (item) => {
        traceHub.recordMobileLog(item);
      },
      onDevicesChanged: (devices) => {
        if (selectedDeviceId && !devices.some((d) => d.id === selectedDeviceId)) {
          selectedDeviceId = null;
        }
        traceHub.broadcast({ kind: 'mobile-devices', devices });
      },
    });
    return mobileBridge;
  }

  if (mobile?.runner || mobile?.tools) {
    ensureMobileBridge();
  }

  // Optional safe tailer for launcher-owned dev server log inside os.tmpdir()/open-view/
  if (typeof mobile?.devLogPath === 'string' && mobile.devLogPath.trim()) {
    try {
      const stateDir = fsSync.realpathSync(path.join(os.tmpdir(), 'open-view'));
      const lst = fsSync.lstatSync(mobile.devLogPath);
      if (!lst.isSymbolicLink() && lst.isFile()) {
        const realLog = fsSync.realpathSync(mobile.devLogPath);
        const rel = path.relative(stateDir, realLog);
        if (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)) {
          const logChannel = mobileDetection.primary === 'flutter' ? 'FLUTTER' : 'METRO';
          devLogTailTimer = setInterval(() => {
            try {
              const st = fsSync.statSync(realLog);
              if (st.size <= devLogOffset) return;
              const fd = fsSync.openSync(realLog, 'r');
              const len = Math.min(32 * 1024, st.size - devLogOffset);
              const buf = Buffer.alloc(len);
              fsSync.readSync(fd, buf, 0, len, devLogOffset);
              fsSync.closeSync(fd);
              devLogOffset += len;
              for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
                if (!rawLine.trim()) continue;
                const vmUri = parseFlutterDebugUri(rawLine);
                if (vmUri) flutterVmUri = vmUri;
                traceHub.recordMobileLog({ channel: logChannel, level: /error|exception/i.test(rawLine) ? 'error' : 'info', tag: logChannel.toLowerCase(), message: rawLine });
              }
            } catch {}
          }, 1200);
          if (typeof devLogTailTimer.unref === 'function') devLogTailTimer.unref();
        }
      }
    } catch {}
  }

  const sameSecret = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aa = Buffer.from(a);
    const bb = Buffer.from(b);
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
  };

  function cancelActiveScan() {
    scanNeedsFollowUp = false;
    if (scanHandle) {
      const h = scanHandle;
      scanHandle = null;
      h.cancel();
    }
    scanPromise = null;
    scanDir = null;
  }

  async function ensureGraph(force = false) {
    if (!force && lastGraph) return lastGraph;
    const dir = activeProject;
    if (scanPromise && scanDir === dir) {
      if (force) scanNeedsFollowUp = true;
      const first = await scanPromise;
      if (force && activeProject === dir) {
        if (scanNeedsFollowUp) return ensureGraph(true);
        if (scanPromise && scanDir === dir) return scanPromise;
      }
      return first;
    }
    scanNeedsFollowUp = false;
    const seq = ++graphSeq;
    const handle = startScanWorker(dir);
    scanHandle = handle;
    scanDir = dir;
    const p = handle.promise
      .then((g) => {
        if (activeProject === dir && seq === graphSeq) lastGraph = g;
        return lastGraph || g;
      })
      .finally(() => {
        if (scanPromise === p) {
          scanPromise = null;
          scanHandle = null;
          scanDir = null;
        }
      });
    // Suppress unhandled rejection if cancelActiveScan() terminates an obsolete scan worker.
    p.catch(() => {});
    scanPromise = p;
    return p;
  }

  async function ensurePublicFiles(force = false) {
    if (!force && publicFilesCache) return publicFilesCache;
    const files = new Set();
    if (activeProject) {
      const pubDir = path.join(activeProject, 'public');
      const walkPub = async (dir, depth = 0) => {
        if (depth > 4 || files.size >= 400) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) await walkPub(full, depth + 1);
          else if (ent.isFile()) {
            files.add(path.relative(pubDir, full).replace(/\\/g, '/'));
          }
        }
      };
      await walkPub(pubDir, 0);
    }
    publicFilesCache = files;
    return files;
  }

  async function ensurePageFlow(force = false) {
    const g = await ensureGraph(force);
    const publicFiles = await ensurePublicFiles(force);
    return buildPageFlow(g, {
      navObservations: traceHub.getNavObservations(),
      accessObservations: traceHub.accessObservations,
      pageSnapshots: traceHub.pageSnapshots,
      persona: traceHub.flowPersona,
      publicFiles,
    });
  }

  async function ensureDesignSources(force = false) {
    const snapshots = traceHub.getDesignSnapshots();
    const snapKey = snapshots.map((s) => `${s.route}:${s.capturedAt}`).join('|');
    if (!force && designCache && designCache._snapKey === snapKey) {
      return designCache;
    }
    const dir = activeProject;
    if (!designPromise || force) {
      const seq = ++designSeq;
      const p = scanDesignSources(dir, snapshots)
        .then((res) => {
          res._snapKey = snapKey;
          if (activeProject === dir && seq === designSeq) designCache = res;
          return designCache || res;
        })
        .finally(() => {
          if (designPromise === p) designPromise = null;
        });
      designPromise = p;
    }
    return designPromise;
  }

  async function getRemoteDbSummary(force = false) {
    if (!force && remoteDbCache) return remoteDbCache;
    if (!activeProject) return { detected: false, providers: [] };
    try {
      const meta = await inspectEnvMetadata(activeProject, { envRefs: [], resources: [] });
      const remoteConns = (meta.dbConnections || []).filter((c) => c.status === 'configured-remote');
      remoteDbCache = {
        detected: remoteConns.length > 0,
        providers: [...new Set(remoteConns.map((c) => c.provider).filter(Boolean))],
      };
      traceHub.setRemoteDb(remoteDbCache.detected);
    } catch {
      remoteDbCache = { detected: false, providers: [] };
    }
    return remoteDbCache;
  }

  function scheduleIdleUnusedSync() {
    if (idleUnusedTimer) clearTimeout(idleUnusedTimer);
    idleUnusedTimer = setTimeout(async () => {
      idleUnusedTimer = null;
      try {
        await ensureGraph(true);
        traceHub.broadcast({ kind: 'graph-updated', files: [], fullScan: true });
      } catch {}
    }, 2500);
    if (typeof idleUnusedTimer.unref === 'function') idleUnusedTimer.unref();
  }

  const makeWatcher = () =>
    watch && activeProject
      ? createProjectWatcher(activeProject, {
          onFilesChanged: async (files) => {
            designCache = null;
            designPromise = null;
            ++designSeq;
            if (!lastGraph || files.length > 15) {
              await ensureGraph(true).catch(() => {});
              traceHub.broadcast({ kind: 'graph-updated', files, fullScan: true });
              return;
            }
            const seq = ++graphSeq;
            let cur = lastGraph;
            for (const f of files) {
              cur = await scanSingleFileUpdate(cur, activeProject, f);
            }
            if (seq === graphSeq) lastGraph = cur;
            traceHub.broadcast({ kind: 'graph-updated', files, fullScan: false });
            scheduleIdleUnusedSync();
          },
          onStyleChanged: (files) => {
            if (designDebounceTimer) clearTimeout(designDebounceTimer);
            designDebounceTimer = setTimeout(() => {
              designDebounceTimer = null;
              designCache = null;
              designPromise = null;
              ++designSeq;
              traceHub.broadcast({ kind: 'design-updated', files });
            }, 500);
          },
          onEnvChanged: () => {
            remoteDbCache = null;
            envCache = null;
            envPromise = null;
            traceHub.broadcast({ kind: 'env-updated' });
          },
        })
      : null;
  let watcher = makeWatcher();
  const emptyMobileDetection = () => ({ detected: false, primary: null, stacks: [], appIds: { android: null, ios: null }, dirs: { android: null, ios: null }, webPreview: { available: false, kind: null, defaultPort: null, plan: null }, metro: { expected: false, port: 8081 }, notes: [] });

  // Non-blocking git workspace cache with in-flight deduplication so /api/config & /api/git never stall other routes.
  let gitCache = null;
  let gitSummaryCache = null;
  let gitInFlight = null;
  let gitSummaryInFlight = null;
  let envCache = null;
  let envPromise = null;
  let designDebounceTimer = null;
  const managedDev = createManagedDevController();
  async function gitWorkspace(force = false, { includeSiblingStates = true } = {}) {
    if (!activeProject) return inspectGitWorkspace(null);
    const dir = activeProject;
    if (includeSiblingStates) {
      if (!force && gitCache && Date.now() - gitCache.at < 10_000 && gitCache.dir === dir) return gitCache.data;
      if (!force && gitInFlight && gitInFlight.dir === dir) return gitInFlight.promise;
      const promise = inspectGitWorkspaceAsync(dir, { includeSiblingStates: true }).then((data) => {
        if (activeProject === dir) {
          gitCache = { at: Date.now(), dir, data };
          gitSummaryCache = gitCache;
        }
        return data;
      }).finally(() => {
        if (gitInFlight?.promise === promise) gitInFlight = null;
      });
      gitInFlight = { dir, promise };
      return promise;
    }
    if (!force && gitSummaryCache && Date.now() - gitSummaryCache.at < 10_000 && gitSummaryCache.dir === dir) return gitSummaryCache.data;
    if (!force && gitSummaryInFlight && gitSummaryInFlight.dir === dir) return gitSummaryInFlight.promise;
    const promise = inspectGitWorkspaceAsync(dir, { includeSiblingStates: false }).then((data) => {
      if (activeProject === dir) gitSummaryCache = { at: Date.now(), dir, data };
      return data;
    }).finally(() => {
      if (gitSummaryInFlight?.promise === promise) gitSummaryInFlight = null;
    });
    gitSummaryInFlight = { dir, promise };
    return promise;
  }
  async function gitSummary() {
    const g = await gitWorkspace(false, { includeSiblingStates: false });
    const cur = g.current;
    return {
      isGitRepo: g.isGitRepo,
      branch: cur?.branch || null,
      shortHead: cur?.shortHead || null,
      detached: Boolean(cur?.detached),
      worktreeName: cur?.worktreeName || null,
      worktreePath: cur?.worktreePath || null,
      dirtyCount: cur ? cur.dirtyCount : null,
      dirtyUnknown: Boolean(cur?.dirtyUnknown),
      worktreeCount: g.worktrees.length,
      branchCount: g.branches.length,
      managedDev: managedDev.getStatus(),
    };
  }

  // Points every per-project cache, the watcher and the proxy at a new working directory.
  function setActiveProject(nextDir) {
    if (nextDir === activeProject) return;
    activeProject = nextDir;
    watcher?.close();
    watcher = makeWatcher();
    mobileDetection = activeProject ? detectMobileProject(activeProject) : emptyMobileDetection();
    if (mobileBridge) {
      mobileBridge.close().catch(() => {});
      mobileBridge = null;
    }
    lastGraph = null;
    ++graphSeq;
    cancelActiveScan();
    designCache = null;
    designPromise = null;
    ++designSeq;
    remoteDbCache = null;
    envCache = null;
    envPromise = null;
    publicFilesCache = null;
    gitCache = null;
    gitSummaryCache = null;
    gitInFlight = null;
    gitSummaryInFlight = null;
    traceHub.pageSnapshots?.clear?.();
    proxyInstance?.setProjectRoot?.(activeProject);
    proxyInstance?.clearReplayCache?.();
  }

  async function switchGitWorkspace(body, hostHeader) {
    const mode = body?.mode;
    if (mode !== 'worktree' && mode !== 'checkout') {
      throw Object.assign(new Error('mode must be "worktree" or "checkout".'), { statusCode: 400, code: 'INVALID_MODE' });
    }
    const branch = body?.branch === undefined || body?.branch === null ? null : String(body.branch);
    if (branch !== null && !validateBranchName(branch)) {
      throw Object.assign(new Error('Invalid branch name.'), { statusCode: 400, code: 'INVALID_BRANCH' });
    }
    let switchedToWorktree = false;
    let nextDir = activeProject;
    if (mode === 'worktree') {
      let wt = null;
      if (typeof body?.worktreePath === 'string' && body.worktreePath.trim()) {
        wt = resolveVerifiedWorktree(activeProject, body.worktreePath.trim());
        if (!wt) throw Object.assign(new Error('Not a worktree of this repository.'), { statusCode: 403, code: 'UNVERIFIED_WORKTREE' });
      } else if (branch) {
        const info = inspectGitWorkspace(activeProject, { includeSiblingStates: false });
        wt = info.worktrees.find((w) => w.branch === branch && !w.bare && !w.prunable) || null;
        if (!wt) throw Object.assign(new Error('No worktree has this branch checked out.'), { statusCode: 400, code: 'NO_WORKTREE_FOR_BRANCH' });
      } else {
        throw Object.assign(new Error('worktreePath or branch is required.'), { statusCode: 400, code: 'INVALID_WORKTREE' });
      }
      nextDir = wt.realPath;
      switchedToWorktree = true;
    } else {
      if (!branch) throw Object.assign(new Error('branch is required.'), { statusCode: 400, code: 'INVALID_BRANCH' });
      const info = inspectGitWorkspace(activeProject, { includeSiblingStates: false });
      const local = info.branches.find((b) => b.name === branch);
      if (!local) throw Object.assign(new Error('Branch not found in local refs/heads.'), { statusCode: 400, code: 'UNKNOWN_BRANCH' });
      const curKey = info.current?.worktreePath ? pathKey(info.current.worktreePath) : null;
      if (local.worktreePath && pathKey(local.worktreePath) !== curKey) {
        if (body?.preferWorktree === false) {
          throw Object.assign(new Error('Branch is checked out in another worktree.'), { statusCode: 409, code: 'BRANCH_IN_OTHER_WORKTREE', worktreePath: local.worktreePath });
        }
        // Git refuses to check out one branch in two worktrees; moving to that worktree is the safe equivalent.
        const wt = resolveVerifiedWorktree(activeProject, local.worktreePath);
        if (!wt) throw Object.assign(new Error('Not a worktree of this repository.'), { statusCode: 403, code: 'UNVERIFIED_WORKTREE' });
        nextDir = wt.realPath;
        switchedToWorktree = true;
      } else {
        switchGitBranch(activeProject, branch);
      }
    }

    // Keep a monorepo sub-folder (e.g. apps/web) when moving to another worktree.
    if (switchedToWorktree) {
      const curRoot = (await gitWorkspace(false, { includeSiblingStates: false })).repoRoot;
      const rel = curRoot ? path.relative(curRoot, activeProject) : '';
      const sub = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(nextDir, rel) : null;
      if (sub && fsSync.existsSync(sub)) nextDir = sub;
    }
    setActiveProject(nextDir);
    gitCache = null;
    gitSummaryCache = null;

    let devNote = null;
    const targetOverride = typeof body?.targetUrl === 'string' && body.targetUrl.trim() ? body.targetUrl.trim() : null;
    if (targetOverride) {
      if (!isLoopbackTarget(targetOverride)) {
        throw Object.assign(new Error('Target URL must be a loopback HTTP/HTTPS origin.'), { statusCode: 400, code: 'INVALID_TARGET' });
      }
      await managedDev.stop();
      await configureTarget(targetOverride, hostHeader);
    } else if (body?.restartDev === true && switchedToWorktree) {
      await managedDev.stop();
      const wtInfo = inspectGitWorkspace(activeProject).worktrees.find((w) => w.isCurrent);
      const sibling = wtInfo?.runningDev?.targetUrl;
      if (sibling && body?.forceRestart !== true && (await loopbackAnswers(sibling))) {
        await configureTarget(sibling, hostHeader);
        devNote = 'attached';
      } else {
        try {
          const started = await managedDev.start(activeProject, {
            studioPort: currentPort(),
            ingestToken,
            preloadUrl: pathToFileURL(path.join(here, 'lib', 'preload.mjs')).href,
          });
          if (started) {
            await configureTarget(started.targetUrl, hostHeader);
            devNote = 'started';
          } else {
            await configureTarget(null);
            devNote = 'no-dev-script';
          }
        } catch (err) {
          await configureTarget(null);
          devNote = `start-failed: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`;
        }
      }
    } else if (body?.restartDev === true && managedDev.getStatus().running) {
      // Same worktree, new branch: restart the dev server Open View owns so it serves the new checkout.
      const prevPort = managedDev.getStatus().port;
      await managedDev.stop();
      try {
        const started = await managedDev.start(activeProject, {
          port: prevPort,
          studioPort: currentPort(),
          ingestToken,
          preloadUrl: pathToFileURL(path.join(here, 'lib', 'preload.mjs')).href,
        });
        if (started) await configureTarget(started.targetUrl, hostHeader);
        devNote = started ? 'restarted' : 'no-dev-script';
      } catch (err) {
        devNote = `start-failed: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`;
      }
    }

    const git = await gitWorkspace(true);
    const config = await currentConfigPayload();
    traceHub.broadcast({ kind: 'git-switched', git: config.git, config });
    traceHub.broadcast({ kind: 'graph-updated', files: [], fullScan: true });
    return { ok: true, switchedToWorktree, devNote, git: { ...git, managedDev: managedDev.getStatus() }, config, managedDev: managedDev.getStatus() };
  }

  function currentPort() {
    const addr = server.address();
    return typeof addr === 'object' && addr && addr.port ? addr.port : port;
  }

  async function configureTarget(nextUrl, uiHostHeader = null) {
    if (!nextUrl) {
      if (proxyInstance) {
        await proxyInstance.close();
        proxyInstance = null;
      }
      activeTargetUrl = null;
      activeProxyInfo = null;
      return null;
    }
    if (!isLoopbackTarget(nextUrl)) {
      const err = new Error('Target URL must be a loopback HTTP/HTTPS origin (127.0.0.1, localhost, ::1).');
      err.statusCode = 400;
      throw err;
    }
    const uiOrigin = uiHostHeader
      ? `http://${uiHostHeader}`
      : `http://127.0.0.1:${currentPort()}`;

    if (proxyInstance) {
      proxyInstance.setUiOrigin(uiOrigin);
      activeTargetUrl = proxyInstance.setTarget(nextUrl);
      activeProxyInfo = proxyInstance.getInfo();
      return activeProxyInfo;
    }

    const desiredProxyPort = Number.isInteger(proxyPort) ? proxyPort : 0;
    proxyInstance = createTargetProxy({
      targetUrl: nextUrl,
      uiOrigin,
      bridgeNonce,
      traceHub,
      getGraph: () => lastGraph,
      chaosEngine,
      projectRoot: activeProject,
    });
    try {
      activeProxyInfo = await proxyInstance.listen(desiredProxyPort);
    } catch (err) {
      if (err?.code !== 'EADDRINUSE' || !desiredProxyPort) throw err;
      console.error(`Proxy port ${desiredProxyPort} is in use; using a free port instead.`);
      activeProxyInfo = await proxyInstance.listen(0);
    }
    activeTargetUrl = activeProxyInfo.targetUrl;
    return activeProxyInfo;
  }

  async function currentConfigPayload() {
    const remoteDb = await getRemoteDbSummary();
    return {
      project: activeProject,
      projectName: activeProject ? path.basename(activeProject) : 'unknown',
      mode: proxyInstance ? 'proxy' : 'static',
      targetUrl: activeTargetUrl,
      projectDevUrl: activeProject ? `http://127.0.0.1:${candidatePorts(activeProject)[0]}` : null,
      proxyUrl: activeProxyInfo?.proxyUrl || null,
      proxyPort: activeProxyInfo?.proxyPort || null,
      proxyRunning: Boolean(proxyInstance),
      runtime: proxyInstance ? 'proxy-bridged' : 'static-only',
      bridgeNonce,
      remoteDb,
      watchActive: Boolean(watcher?.active),
      chaosRules: chaosEngine.listRules(),
      mobile: {
        detected: Boolean(mobileDetection.detected),
        primary: mobileDetection.primary || null,
        stacks: (mobileDetection.stacks || []).map((s) => s.id),
        webPreview: {
          available: Boolean(mobileDetection.webPreview?.available),
          kind: mobileDetection.webPreview?.kind || null,
        },
        selectedDevice: selectedDeviceId,
        metroUrl,
        flutterVmUri,
      },
      git: await gitSummary(),
    };
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8', extraHeaders = null) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        ...(extraHeaders || {}),
      });
      if (Buffer.isBuffer(body)) {
        res.end(body);
        return;
      }
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    try {
      const listenPort = currentPort();
      if (!authorizedHost(req.headers.host, listenPort)) {
        return send(403, { error: 'Host denied' });
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        return send(403, { error: 'Origin denied' });
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return send(403, { error: 'Cross-site request denied' });
      }

      if (url.pathname === '/api/session' && req.method === 'POST') {
        if (!sameSecret(req.headers.authorization, `Bearer ${token}`)) {
          return send(401, { error: 'Invalid session capability' });
        }
        res.setHeader('Set-Cookie', `ov_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
        return send(200, { ok: true });
      }

      if (url.pathname.startsWith('/api/')) {
        const cookies = parseCookies(req.headers.cookie);
        const hasSessionCookie = sameSecret(cookies.ov_session, token);
        const hasBearer = sameSecret(req.headers.authorization, `Bearer ${token}`);

        if (url.pathname === '/api/ingest' && req.method === 'POST') {
          const hasIngestBearer = sameSecret(req.headers.authorization, `Bearer ${ingestToken}`);
          if (!hasSessionCookie && !hasBearer && !hasIngestBearer) {
            if (Date.now() - lastIngestRejectWarnAt > 10_000) {
              lastIngestRejectWarnAt = Date.now();
              traceHub.recordEvent({
                kind: 'console',
                channel: 'OPEN VIEW',
                level: 'warn',
                message: '서버·DB 기록이 토큰 불일치로 거절되고 있어요. 대상 앱을 지금 Open View 토큰(OPEN_VIEW_TOKEN)으로 다시 시작해야 DB 기록이 보여요.',
              });
            }
            return send(401, { error: 'Invalid session or Bearer token for /api/ingest.' });
          }
          const body = await readJsonBody(req);
          const result = traceHub.ingestServerSpan(body);
          return send(200, { ok: true, ...result });
        }

        if (req.method === 'GET' && !hasSessionCookie && !hasBearer) {
          return send(401, { error: 'Open the capability URL printed by the server.' });
        }
        if (req.method !== 'GET' && !hasSessionCookie) {
          return send(401, { error: 'Open the capability URL printed by the server.' });
        }

        if (req.method === 'GET') {
          if (url.pathname === '/api/focus') {
            return send(200, traceHub.getPinnedFocus() || { pinned: null, execPath: [], route: null });
          }
          if (url.pathname === '/api/provenance') {
            const g = await ensureGraph(false);
            return send(200, analyzeProvenance(g, traceHub.getSnapshot()));
          }
          if (url.pathname === '/api/waterfall') {
            const tid = url.searchParams.get('traceId') || '';
            const wf = traceHub.buildWaterfall(tid);
            if (!wf) return send(404, { error: 'Trace not found' });
            return send(200, wf);
          }
          if (url.pathname === '/api/chaos') {
            return send(200, { rules: chaosEngine.listRules() });
          }
          if (url.pathname === '/api/sessions') {
            return send(200, { sessions: await listTraceSessions(activeProject) });
          }
          if (url.pathname === '/api/sessions/diff') {
            const baseId = url.searchParams.get('base') || '';
            const targetId = url.searchParams.get('target') || 'live';
            if (!baseId) return send(400, { error: 'base query parameter is required.' });
            const diff = await diffTraceSessions(activeProject, {
              baseId,
              targetId,
              liveSnapshot: targetId === 'live' ? traceHub.getSnapshot() : null,
            });
            return send(200, diff);
          }
          if (url.pathname === '/api/graph') {
            const refresh = url.searchParams.get('refresh') === '1';
            if (refresh) remoteDbCache = null;
            return send(200, await ensureGraph(refresh));
          }
          if (url.pathname === '/api/design-sources') {
            const refresh = url.searchParams.get('refresh') === '1';
            return send(200, await ensureDesignSources(refresh));
          }
          if (url.pathname === '/api/flow') {
            const refresh = url.searchParams.get('refresh') === '1';
            const lens = url.searchParams.get('lens') || 'all';
            const flow = await ensurePageFlow(refresh);
            return send(200, {
              ...flow,
              lens,
              lensStatus: evaluatePersonaLens(flow, lens),
              flowLogs: traceHub.flowLogs.slice(-150),
            });
          }
          if (url.pathname === '/api/flow/thumbnail') {
            const pageId = url.searchParams.get('page') || '';
            const flow = await ensurePageFlow(false);
            const page = flow.pages.find((p) => p.id === pageId || p.pattern === pageId);
            if (!page) return send(404, { error: 'Page not found.' });
            let snap = traceHub.getPageSnapshot(page.pattern) || traceHub.getPageSnapshot(page.id);
            if (!snap) {
              for (const [routeKey, s] of traceHub.pageSnapshots.entries()) {
                if (routeMatchesPattern(routeKey, page.pattern)) {
                  snap = s;
                  break;
                }
              }
            }
            if (!snap) return send(404, { error: 'No captured thumbnail for this page.' });
            return send(200, {
              pageId: page.id,
              pattern: page.pattern,
              route: snap.route,
              html: snap.html,
              viewport: snap.viewport,
              capturedAt: snap.capturedAt,
            });
          }
          if (url.pathname === '/api/flow/logs') {
            const limitRaw = Number(url.searchParams.get('limit') || 150);
            const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(250, limitRaw)) : 150;
            return send(200, { basis: 'OBSERVED', items: traceHub.flowLogs.slice(-limit) });
          }
          if (url.pathname === '/api/live') {
            const secRaw = Number(url.searchParams.get('seconds') || 30);
            return send(200, traceHub.getLiveSnapshot({ seconds: secRaw }));
          }
          if (url.pathname === '/api/config') {
            return send(200, await currentConfigPayload());
          }
          if (url.pathname === '/api/git') {
            return send(200, { ...(await gitWorkspace(url.searchParams.get('refresh') === '1')), managedDev: managedDev.getStatus() });
          }
          if (url.pathname === '/api/source') {
            const fileParam = url.searchParams.get('file') || '';
            const sourceData = await readProjectSource(activeProject, fileParam);
            return send(200, sourceData);
          }
          if (url.pathname === '/api/env') {
            let envMeta;
            const dir = activeProject;
            if (envCache && envCache.dir === dir && Date.now() - envCache.at < 10_000) {
              envMeta = envCache.data;
            } else {
              if (!envPromise || envPromise.dir !== dir) {
                const promise = (async () => {
                  const g = await ensureGraph(false);
                  const resources = (g.nodes || []).filter((n) => n.kind === 'resource');
                  const data = await inspectEnvMetadata(dir, {
                    envRefs: g.envRefs || [],
                    resources,
                  });
                  if (activeProject === dir) envCache = { at: Date.now(), dir, data };
                  return data;
                })().finally(() => {
                  if (envPromise?.promise === promise) envPromise = null;
                });
                envPromise = { dir, promise };
              }
              envMeta = await envPromise.promise;
            }
            const remoteConns = (envMeta.dbConnections || []).filter((c) => c.status === 'configured-remote');
            remoteDbCache = {
              detected: remoteConns.length > 0,
              providers: [...new Set(remoteConns.map((c) => c.provider).filter(Boolean))],
            };
            const variables = envMeta.variables.map((v) => ({
              ...v,
              observed: traceHub.observedEnvKeys.has(v.key),
            }));
            return send(200, { ...envMeta, variables });
          }
          if (url.pathname === '/api/traces') {
            return send(200, traceHub.getSnapshot());
          }
          if (url.pathname === '/api/stream') {
            traceHub.subscribeSse(res);
            return;
          }
          if (url.pathname === '/api/mobile/status') {
            const mb = ensureMobileBridge();
            const tools = mb.getTools();
            const devices = await mb.listDevices();
            if (!selectedDeviceId) {
              const firstCtrl = devices.find((d) => d.controllable);
              if (firstCtrl) selectedDeviceId = firstCtrl.id;
            }
            const activeDev = devices.find((d) => d.id === selectedDeviceId) || null;
            let metroRunning = false;
            if (metroUrl) {
              try {
                const mr = await fetch(`${metroUrl}/status`, { signal: AbortSignal.timeout(800) });
                metroRunning = mr.ok;
              } catch {}
            }
            const reason = !tools.adb.found && !tools.xcrun.found
              ? 'ADB_NOT_FOUND'
              : !devices.length
                ? 'NO_DEVICE'
                : null;
            return send(200, {
              available: Boolean(devices.length),
              reason,
              detection: mobileDetection,
              tools,
              devices,
              selected: selectedDeviceId,
              metro: { url: metroUrl, running: metroRunning },
              flutterVmUri,
              logs: mb.getLogStatus(),
              capabilities: activeDev?.capabilities || { screen: false, input: false, uiTree: false, logs: false },
            });
          }
          if (url.pathname === '/api/mobile/devices') {
            const mb = ensureMobileBridge();
            const tools = mb.getTools();
            const refresh = url.searchParams.get('refresh') === '1';
            const devices = await mb.listDevices({ refresh });
            const reason = !tools.adb.found && !tools.xcrun.found
              ? 'ADB_NOT_FOUND'
              : !devices.length
                ? 'NO_DEVICE'
                : null;
            return send(200, { available: Boolean(devices.length), reason, devices });
          }
          if (url.pathname === '/api/mobile/screen') {
            // Security boundary: device pixels require session cookie (never exposed to Bearer MCP/CLI).
            if (!hasSessionCookie) {
              return send(401, { error: 'Device screen requires an authenticated Studio session cookie.' });
            }
            const mb = ensureMobileBridge();
            const devId = url.searchParams.get('device') || selectedDeviceId || '';
            const screen = await mb.getScreen(devId);
            if (req.headers['if-none-match'] && req.headers['if-none-match'] === screen.etag) {
              res.writeHead(304, {
                ETag: screen.etag,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              });
              res.end();
              return;
            }
            return send(200, screen.png, 'image/png', {
              ETag: screen.etag,
              'X-Open-View-Width': String(screen.width),
              'X-Open-View-Height': String(screen.height),
            });
          }
          if (url.pathname === '/api/mobile/ui-tree') {
            const mb = ensureMobileBridge();
            const devId = url.searchParams.get('device') || selectedDeviceId || '';
            const g = await ensureGraph(false);
            const tree = await mb.getUiTree(devId, { graph: g });
            return send(200, tree);
          }
          if (url.pathname === '/api/mobile/logs') {
            const mb = ensureMobileBridge();
            const limitRaw = Number(url.searchParams.get('limit') || 200);
            const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 200;
            return send(200, {
              basis: 'OBSERVED',
              items: traceHub.mobileLogs.slice(-limit),
              dropped: mb.getLogStatus().dropped,
            });
          }
          return send(404, { error: 'Not found' });
        }

        if (req.method === 'DELETE') {
          if (url.pathname === '/api/chaos') {
            const id = url.searchParams.get('id');
            if (id) chaosEngine.removeRule(id);
            else chaosEngine.clearAll();
            const rules = chaosEngine.listRules();
            traceHub.broadcast({ kind: 'chaos-updated', rules });
            return send(200, { ok: true, rules });
          }
          if (url.pathname === '/api/sessions') {
            const id = url.searchParams.get('id') || '';
            if (!id) return send(400, { error: 'id query parameter is required.' });
            const deleted = await deleteTraceSession(activeProject, id);
            return send(200, { ok: deleted, sessions: await listTraceSessions(activeProject) });
          }
          return send(404, { error: 'Not found' });
        }

        if (req.method === 'POST') {
          if (url.pathname === '/api/chaos') {
            const body = await readJsonBody(req);
            const rule = chaosEngine.addRule(body);
            const rules = chaosEngine.listRules();
            traceHub.broadcast({ kind: 'chaos-updated', rules });
            return send(200, { ok: true, rule, rules });
          }
          if (url.pathname === '/api/sessions') {
            const body = await readJsonBody(req);
            const saved = await saveTraceSession(activeProject, traceHub.getSnapshot(), { label: body?.label || '' });
            return send(200, { ok: true, session: saved, sessions: await listTraceSessions(activeProject) });
          }
          if (url.pathname === '/api/focus') {
            const body = await readJsonBody(req);
            const focus = traceHub.setPinnedFocus(body);
            return send(200, { ok: true, focus });
          }
          if (url.pathname === '/api/ide-open') {
            const body = await readJsonBody(req);
            const result = await buildVerifiedIdeUri(activeProject, {
              file: body?.file,
              line: body?.line,
              column: body?.column,
              editor: body?.editor || 'auto',
            });
            return send(200, result);
          }
          if (url.pathname === '/api/events') {
            const body = await readJsonBody(req);
            const evt = traceHub.recordEvent(body);
            return send(200, { ok: true, event: evt });
          }
          if (url.pathname === '/api/design-snapshots') {
            const body = await readJsonBody(req, 768 * 1024);
            const resSnap = traceHub.recordDesignSnapshot(body);
            designCache = null;
            designPromise = null;
            ++designSeq;
            return send(200, { ok: true, snapshot: resSnap });
          }
          if (url.pathname === '/api/page-snapshots') {
            const body = await readJsonBody(req, 768 * 1024);
            const resSnap = traceHub.recordPageSnapshot(body);
            return send(200, { ok: true, snapshot: resSnap });
          }
          if (url.pathname === '/api/flow/persona') {
            const body = await readJsonBody(req);
            const resPersona = traceHub.setFlowPersona(body?.label);
            return send(200, { ok: true, ...resPersona });
          }
          if (url.pathname === '/api/live/ingest') {
            const body = await readJsonBody(req, 64 * 1024);
            const digest = traceHub.recordLiveDigest(body);
            return send(200, { ok: true, seq: digest.seq, level: digest.level });
          }
          if (url.pathname === '/api/live/resolve') {
            const body = await readJsonBody(req);
            const rawFrames = Array.isArray(body?.frames) ? body.frames.slice(0, 64) : [];
            const fakeStack = rawFrames
              .filter((f) => f && typeof f.url === 'string' && Number.isInteger(f.line))
              .map((f) => `    at ${f.fn || 'fn'} (${f.url}:${f.line}:${Number.isInteger(f.column) ? f.column : 1})`)
              .join('\n');
            const allowedOrigins = [activeProxyInfo?.proxyUrl, activeTargetUrl].filter(Boolean);
            const resolved = fakeStack
              ? await resolveStackFrames(fakeStack, {
                  proxyOrigin: activeProxyInfo?.proxyUrl || null,
                  allowedOrigins,
                  projectRoot: activeProject || '',
                })
              : [];
            return send(200, { frames: resolved });
          }
          if (url.pathname === '/api/target') {
            const body = await readJsonBody(req);
            const nextTarget = body?.targetUrl ? String(body.targetUrl).trim() : null;
            await configureTarget(nextTarget, req.headers.host);
            return send(200, { ok: true, config: await currentConfigPayload() });
          }
          if (url.pathname === '/api/git/switch') {
            const body = await readJsonBody(req);
            try {
              return send(200, await switchGitWorkspace(body, req.headers.host));
            } catch (err) {
              if (!Number.isInteger(err?.statusCode)) throw err;
              return send(err.statusCode, { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.worktreePath ? { worktreePath: err.worktreePath } : {}) });
            }
          }
          if (url.pathname === '/api/traces/reset') {
            traceHub.clear();
            designCache = null;
            designPromise = null;
            ++designSeq;
            proxyInstance?.clearReplayCache?.();
            return send(200, { ok: true });
          }
          if (url.pathname === '/api/sourcemap/resolve') {
            const body = await readJsonBody(req);
            const allowedOrigins = [activeProxyInfo?.proxyUrl, activeTargetUrl].filter(Boolean);
            const frames = await resolveStackFrames(body?.stack || '', {
              proxyOrigin: activeProxyInfo?.proxyUrl || null,
              allowedOrigins,
              projectRoot: activeProject || '',
            });
            return send(200, { frames });
          }
          if (url.pathname === '/api/graph/refresh-file') {
            const body = await readJsonBody(req);
            const targetFile = typeof body?.file === 'string' ? body.file : '';
            const seq = ++graphSeq;
            const updated = await scanSingleFileUpdate(lastGraph, activeProject, targetFile);
            if (seq === graphSeq) lastGraph = updated;
            designCache = null;
            designPromise = null;
            ++designSeq;
            return send(200, { ok: true, file: targetFile, graph: lastGraph });
          }
          if (url.pathname === '/api/replay') {
            if (!proxyInstance || !activeProxyInfo?.proxyUrl) {
              return send(400, { error: 'Proxy must be connected before replaying requests.' });
            }
            const body = await readJsonBody(req);
            const entry = proxyInstance.getReplayableRequest(String(body?.traceId || ''));
            if (!entry) {
              return send(404, { error: 'Original request not found in replay cache.' });
            }
            if (entry.bodyTruncated) {
              return send(409, { error: 'Cannot safely replay request because body exceeded 256KB capture limit.' });
            }
            const count = Number(body?.count ?? 1);
            if (!Number.isInteger(count) || count < 1 || count > 5) {
              return send(400, { error: 'Replay count must be an integer between 1 and 5.' });
            }
            const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method);
            if (isMutating && body?.confirmed !== true) {
              return send(400, { error: 'Mutating request replay requires explicit confirmation (confirmed: true).' });
            }
            if (isMutating && count >= 2) {
              const remoteDb = await getRemoteDbSummary();
              if (remoteDb.detected && body?.allowRemoteRace !== true) {
                return send(409, {
                  code: 'REMOTE_DB_RACE_GUARD',
                  providers: remoteDb.providers,
                  error: '원격 DB에 연결된 상태에서 동시 쓰기 Replay(2× 이상)를 실행하려면 allowRemoteRace 확인이 필요합니다.',
                });
              }
            }
            const withAuth = body?.withAuth !== false;
            const fwdHeaders = {};
            for (const [k, v] of Object.entries(entry.headers || {})) {
              const kl = k.toLowerCase();
              if (kl === 'host' || kl === 'content-length' || kl === 'connection' || kl === 'accept-encoding') continue;
              if (!withAuth && (kl === 'cookie' || kl === 'authorization')) continue;
              fwdHeaders[k] = v;
            }
            const targetEndpoint = `${activeProxyInfo.proxyUrl}${entry.pathWithSearch}`;
            const runs = Array.from({ length: count }, async () => {
              const t0 = performance.now();
              const runTraceId = crypto.randomUUID();
              const r = await fetch(targetEndpoint, {
                method: entry.method,
                headers: { ...fwdHeaders, 'x-open-view-trace': runTraceId },
                body: isMutating && entry.bodyBuffer !== null ? entry.bodyBuffer : undefined,
                signal: AbortSignal.timeout(8000),
              });
              await r.arrayBuffer().catch(() => {});
              return {
                traceId: runTraceId,
                status: r.status,
                durationMs: Math.round((performance.now() - t0) * 10) / 10,
              };
            });
            const settled = await Promise.allSettled(runs);
            const results = settled.map((s) =>
              s.status === 'fulfilled'
                ? s.value
                : { traceId: null, status: 500, error: s.reason?.message || 'Replay request failed' }
            );
            return send(200, {
              ok: true,
              method: entry.method,
              path: entry.pathWithSearch,
              count,
              results,
            });
          }
          if (url.pathname === '/api/mobile/select') {
            const body = await readJsonBody(req);
            const mb = ensureMobileBridge();
            const nextId = body?.deviceId ? String(body.deviceId).trim() : null;
            if (!nextId) {
              selectedDeviceId = null;
              return send(200, { ok: true, selected: null });
            }
            if (!ANDROID_SERIAL_RE.test(nextId) && !IOS_UDID_RE.test(nextId)) {
              return send(400, { error: 'Invalid mobile device identifier.', code: 'INVALID_DEVICE' });
            }
            const devices = await mb.listDevices();
            const found = devices.find((d) => d.id === nextId);
            if (!found) {
              return send(409, { error: 'Device not found.', code: 'NO_DEVICE' });
            }
            selectedDeviceId = found.id;
            return send(200, { ok: true, selected: selectedDeviceId, device: found });
          }
          if (url.pathname === '/api/mobile/input') {
            const body = await readJsonBody(req);
            const mb = ensureMobileBridge();
            const devId = body?.deviceId || selectedDeviceId || '';
            const result = await mb.sendInput(devId, body);
            return send(200, result);
          }
          if (url.pathname === '/api/mobile/logs') {
            const body = await readJsonBody(req);
            const mb = ensureMobileBridge();
            const devId = body?.deviceId || selectedDeviceId || '';
            const action = String(body?.action || 'start');
            if (action === 'stop') {
              const resStop = mb.stopLogStream(devId || null);
              return send(200, { ok: true, ...resStop });
            }
            const resStart = await mb.startLogStream(devId, { scope: body?.scope === 'all' ? 'all' : 'app' });
            return send(200, { ok: true, ...resStart });
          }
          if (url.pathname === '/api/mobile/reverse') {
            const body = await readJsonBody(req);
            const mb = ensureMobileBridge();
            const devId = body?.deviceId || selectedDeviceId || '';
            const targets = Array.isArray(body?.targets) ? body.targets : ['studio'];
            const ports = [];
            if (targets.includes('studio')) ports.push(currentPort());
            if (targets.includes('proxy') && activeProxyInfo?.proxyPort) ports.push(activeProxyInfo.proxyPort);
            if (targets.includes('metro')) {
              const mp = metroUrl ? Number(new URL(metroUrl).port) : (mobileDetection.metro?.port || 8081);
              if (Number.isInteger(mp)) ports.push(mp);
            }
            const rev = await mb.reversePorts(devId, ports);
            return send(200, rev);
          }
          return send(404, { error: 'Not found' });
        }

        return send(405, { error: 'Method not allowed' });
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, { error: 'Method not allowed' });
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return send(200, await readSafePublicAsset('index.html'), 'text/html; charset=utf-8', {
          'Content-Security-Policy': STUDIO_CSP,
        });
      }
      if (url.pathname === '/styles.css') {
        return send(200, await readSafePublicAsset('styles.css'), 'text/css; charset=utf-8');
      }
      if (/^\/js\/[a-z0-9-]+\.mjs$/.test(url.pathname)) {
        return send(200, await readSafePublicAsset(url.pathname.slice(1)), 'application/javascript; charset=utf-8');
      }
      if (url.pathname === '/favicon.ico') {
        return send(204, '');
      }
      return send(404, { error: 'Not found' });
    } catch (error) {
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (code === 500) console.error(error?.message || error);
      if (!res.headersSent) {
        send(code, {
          error: code < 500 || error?.code ? error.message : 'Analysis failed; consult the local terminal.',
          ...(error?.code ? { code: error.code } : {}),
        });
      }
    }
  });

  async function close() {
    if (idleUnusedTimer) {
      clearTimeout(idleUnusedTimer);
      idleUnusedTimer = null;
    }
    if (designDebounceTimer) {
      clearTimeout(designDebounceTimer);
      designDebounceTimer = null;
    }
    if (devLogTailTimer) {
      clearInterval(devLogTailTimer);
      devLogTailTimer = null;
    }
    if (watcher) {
      watcher.close();
    }
    cancelActiveScan();
    await managedDev.stop();
    if (mobileBridge) {
      await mobileBridge.close();
      mobileBridge = null;
    }
    traceHub.close();
    if (proxyInstance) {
      await proxyInstance.close();
      proxyInstance = null;
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  // A bare server.close() must not leak the dev server Open View started either.
  server.on('close', () => { managedDev.stop().catch(() => {}); });

  return {
    server,
    token,
    ingestToken,
    bridgeNonce,
    traceHub,
    chaosEngine,
    configureTarget,
    getProxyInfo: () => activeProxyInfo,
    getActiveProject: () => activeProject,
    managedDev,
    close,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (key, fallback) => {
    const i = args.indexOf(key);
    return i < 0 ? fallback : args[i + 1];
  };
  if (args.includes('--help')) {
    console.log(
      'node server.mjs --project <trusted-local-folder> --port 4317 [--target http://127.0.0.1:<dev-port>] [--proxy-port 4318]\n' +
        'Local-first AST + live loopback web proxy, hover inspector, Blueprint whiteboard, masked env & DB/race tracker.',
    );
    process.exit(0);
  }
  const port = Number(value('--port', '4317'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Port must be 1024–65535');
  }
  const proxyArg = value('--proxy-port', null);
  const proxyPort = proxyArg !== null ? Number(proxyArg) : null;
  if (proxyPort !== null && (!Number.isInteger(proxyPort) || proxyPort < 0 || proxyPort > 65535)) {
    throw new Error('Proxy port must be 0 or 1024–65535');
  }
  const targetArg = value('--target', null);
  if (targetArg && !isLoopbackTarget(targetArg)) {
    throw new Error('Target URL must be loopback (127.0.0.1, localhost, ::1)');
  }
  const metroArg = value('--metro', null);
  if (metroArg && !isLoopbackTarget(metroArg)) {
    throw new Error('Metro URL must be loopback (127.0.0.1, localhost, ::1)');
  }
  const deviceArg = value('--device', null);
  const devLogArg = value('--dev-log', null);

  const project = await fs.realpath(path.resolve(value('--project', path.join(here, 'examples/demo-project'))));
  const envToken = process.env.OPEN_VIEW_STUDIO_TOKEN;
  const token = /^[0-9a-f]{64}$/.test(envToken || '') ? envToken : undefined;
  const envIngestToken = process.env.OPEN_VIEW_INGEST_TOKEN;
  const ingestToken = /^[0-9a-f]{64}$/.test(envIngestToken || '') ? envIngestToken : undefined;
  const inst = createServer({
    project,
    port,
    proxyPort,
    targetUrl: targetArg,
    token,
    mobile: { deviceId: deviceArg, metroUrl: metroArg, devLogPath: devLogArg, ingestToken },
  });
  inst.server.on('error', (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
  inst.server.listen(port, '127.0.0.1', async () => {
    console.log(
      `Open View — LOCAL ONLY\nProject: ${project}\nhttp://127.0.0.1:${port}/#token=${inst.token}`,
    );
    if (targetArg) {
      try {
        const info = await inst.configureTarget(targetArg, `127.0.0.1:${port}`);
        console.log(`Proxy bridged: ${info.proxyUrl} -> ${info.targetUrl}`);
      } catch (err) {
        console.error(`Failed to start target proxy: ${err.message}`);
      }
    }
  });
}
