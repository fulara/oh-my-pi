import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import {
	errorMessage,
	isCompiledBinary,
	logger,
	postmortem,
	untilAborted,
	withTimeout,
	workerHostEntry,
} from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import type { Browser, ConnectOptions } from "puppeteer-core";
import { ToolAbortError, ToolError } from "../tool-errors";
import { shortenPath } from "../../utils/render-utils";
import {
	buildSpawnArgs,
	findFreeCdpPort,
	findReusableCdp,
	gracefulKillTreeOnce,
	killTreeOnce,
	normalizeAppArgs,
	ownedChromiumProfile,
	spawnBrowserApplication,
	waitForBrowserProcessExit,
	waitForCdp,
} from "./attach";
import { type CmuxKind, CmuxUnavailableError } from "./cmux/rpc";
import { CmuxSocketClient } from "./cmux/socket-client";
import {
	BROWSER_PROTOCOL_TIMEOUT_MS,
	connectPuppeteer,
	DEFAULT_VIEWPORT,
	HEADLESS_CLOSE_TIMEOUT_MS,
	launchHeadlessBrowser,
	loadPuppeteer,
	removeUserDataDir,
	seedOwnedProfilePreferences,
	type StealthState,
} from "./launch";
import { reapOrphanSharedTargets, type SharedTargetScope } from "./orphan-registry";
import type { RelayKind } from "./relay/kind";
import { canRunRelayNativeHostLauncher, relayNativeHostLauncher } from "./relay/native-host-manifest";
import {
	type RelayWaitOutcome,
	requestRelayRestart,
	UPDATE_RELAY_EXTENSION,
	waitForRelayExtension,
} from "./relay/probe";
import { ensureSharedBrowser } from "./shared-daemon";
import type { TernKind } from "./tern/kind";
import { TernSocketClient } from "./tern/wire";
import type { UnitLease } from "./unit-lease";
import { WebKitHost } from "./webkit/host";
import type { WebKitKind } from "./webkit/kind";

export type PuppeteerBrowserKind =
	| {
			kind: "headless";
			headless: boolean;
			/** Process-local launch flag; shared browsers use the tab-scoped CDP override instead. */
			insecure?: boolean;
	  }
	| { kind: "spawned"; path: string; args?: string[] }
	| { kind: "connected"; cdpUrl: string }
	| RelayKind;

export type BrowserKind = PuppeteerBrowserKind | CmuxKind | TernKind | WebKitKind;

export type BrowserKindTag = BrowserKind["kind"];

interface BrowserHandleCommon {
	key: string;
	kind: BrowserKind;
	refCount: number;
}

export interface PuppeteerBrowserHandle extends BrowserHandleCommon {
	kind: PuppeteerBrowserKind;
	browser: Browser;
	/** Browser-level WebSocket endpoint tab workers attach through. */
	wsEndpoint: string;
	cdpUrl?: string;
	/** The browser's main process, which owns its windows on screen; unknown for connected endpoints and the relay. */
	pid?: number;
	/** OMP-owned temp Chromium profile directory removed on dispose (process-local headless launches). */
	userDataDir?: string;
	/** Daemon unit backing this handle; dispose disconnects instead of closing, kill routes to the daemon. */
	sharedDaemon?: { name: string; projectDir: string };
	/** Lease on the shared Chromium daemon unit this handle uses; released on dispose. */
	daemonLease?: UnitLease;
	subprocess?: Subprocess;
	/** Birth-pinned identity for a process this host actually launched; absent for borrowed/daemon browsers. */
	ownedProcess?: Process;
	/** Exit notification from the original runtime child, captured with the birth identity. */
	ownedProcessExited?: Promise<number | void>;
	stealth: StealthState;
}

export interface CmuxBrowserHandle extends BrowserHandleCommon {
	kind: CmuxKind;
	client: CmuxSocketClient;
	surface?: string;
}

/** A connection to the Tern daemon whose browser PiPs host this handle's tabs. */
export interface TernBrowserHandle extends BrowserHandleCommon {
	kind: TernKind;
	tern: TernSocketClient;
}

/** omp's own WebKit host process (started and stopped with the handle), whose web views are this handle's tabs. */
export interface WebKitBrowserHandle extends BrowserHandleCommon {
	kind: WebKitKind;
	webkit: WebKitHost;
}

export type BrowserHandle = PuppeteerBrowserHandle | CmuxBrowserHandle | TernBrowserHandle | WebKitBrowserHandle;

/**
 * Durable-ownership scope for a browser handle, or undefined unless it is the project-shared daemon-supervised
 * Chromium (the only browser whose targets outlive their creating process and need cross-process orphan reaping).
 */
export function sharedTargetScopeOf(handle: BrowserHandle): SharedTargetScope | undefined {
	if (!("browser" in handle) || handle.kind.kind !== "headless" || !handle.sharedDaemon) return undefined;
	return { projectDir: handle.sharedDaemon.projectDir, daemonName: handle.sharedDaemon.name };
}

/** Controls bounded browser-handle teardown and identifies the owning resource in timeout diagnostics. */
export interface ReleaseBrowserOptions {
	kill: boolean;
	timeoutMs?: number;
	resource?: string;
	/** Session releasing the hold; a spawned app parked by its last release belongs to it (issue #15953). */
	ownerId?: string;
}

const browsers = new Map<string, BrowserHandle>();

/** Whether `subprocess` has ended; a signal-killed process (POSIX SIGTERM/SIGKILL) keeps a null `exitCode`. */
function hasExited(subprocess: Subprocess): boolean {
	return subprocess.exitCode !== null || (subprocess.signalCode ?? null) !== null;
}

/** An application omp spawned whose last tab closed without `kill`: still omp's to reattach to and to terminate. */
interface ParkedSpawnedApp {
	subprocess: Subprocess;
	/** Fura fork: birth-pinned identity; the parked app is terminated only through it. */
	ownedProcess: Process;
	cdpUrl: string;
	ownerId?: string;
}

/**
 * Spawned apps kept running after their last tab, by browser key. A later open of the same app adopts the entry (and
 * the duty to kill it) instead of borrowing it through CDP discovery; the owning session's dispose, `close({ all, kill
 * })`, or process exit terminates it. Without this the process outlived every session that could reap it.
 */
const parkedSpawnedApps = new Map<string, ParkedSpawnedApp>();
let cancelParkedAppsExitCleanup: (() => void) | undefined;

function parkSpawnedApp(key: string, app: ParkedSpawnedApp): void {
	const previous = parkedSpawnedApps.get(key);
	parkedSpawnedApps.set(key, app);
	// A replaced entry is a second launch of the same app: nothing could adopt it anymore.
	if (previous && previous.subprocess !== app.subprocess) void killSpawnedApp(previous);
	cancelParkedAppsExitCleanup ??= postmortem.register(
		"browser-spawned-apps",
		async () => {
			await killParkedSpawnedApps();
		},
		{
			exitOnly: true,
		},
	);
}

async function killSpawnedApp(app: ParkedSpawnedApp): Promise<void> {
	if (hasExited(app.subprocess)) return;
	try {
		await gracefulKillTreeOnce(app.ownedProcess);
		await waitForBrowserProcessExit(app.ownedProcess, app.subprocess.exited);
	} catch (err) {
		logger.debug("Failed to kill spawned browser app", { pid: app.subprocess.pid, error: errorMessage(err) });
	}
}

/**
 * Terminate spawned apps parked after their last tab closed: those `ownerId` released, or all of them when omitted.
 * Returns how many were still running.
 */
export async function killParkedSpawnedApps(ownerId?: string): Promise<number> {
	const doomed: ParkedSpawnedApp[] = [];
	for (const [key, app] of parkedSpawnedApps) {
		if (ownerId !== undefined && app.ownerId !== ownerId) continue;
		parkedSpawnedApps.delete(key);
		if (!hasExited(app.subprocess)) doomed.push(app);
	}
	if (parkedSpawnedApps.size === 0) {
		cancelParkedAppsExitCleanup?.();
		cancelParkedAppsExitCleanup = undefined;
	}
	await Promise.all(doomed.map(killSpawnedApp));
	return doomed.length;
}

/** Adopt the parked app for `key` when it still answers CDP; a dead or unreachable one is killed and dropped. */
async function adoptParkedSpawnedApp(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	key: string,
): Promise<PuppeteerBrowserHandle | undefined> {
	const parked = parkedSpawnedApps.get(key);
	if (!parked) return undefined;
	parkedSpawnedApps.delete(key);
	if (hasExited(parked.subprocess)) return undefined;
	try {
		const browser = await connectCdp({ browserURL: parked.cdpUrl });
		return puppeteerHandle(kind, browser, {
			cdpUrl: parked.cdpUrl,
			pid: parked.subprocess.pid,
			subprocess: parked.subprocess,
			ownedProcess: parked.ownedProcess,
			ownedProcessExited: parked.subprocess.exited,
		});
	} catch (err) {
		logger.debug("Parked spawned app no longer answers CDP; relaunching", {
			cdpUrl: parked.cdpUrl,
			error: errorMessage(err),
		});
		await killSpawnedApp(parked);
		return undefined;
	}
}

/**
 * In-flight opens by browser key, so concurrent acquisitions share one launch instead of storming Chromium.
 * `settled` resolves once the open settles or its caller aborts, whichever comes first.
 */
const pendingOpens = new Map<string, { settled: Promise<void> }>();

export function browserKey(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `headless:${kind.headless ? "1" : "0"}:${kind.insecure ? "tls" : ""}`;
		case "spawned":
			return `spawned:${JSON.stringify([kind.path, kind.args ?? []])}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return kind.windowsInstance === undefined
				? `relay:${kind.cdpUrl}`
				: `relay-windows:${kind.cdpUrl}:${kind.windowsInstance}`;
		case "cmux":
			return `cmux:${kind.socketPath}`;
		case "tern":
			return `tern:${kind.socketPath}:${kind.pane}`;
		case "webkit":
			return `webkit:${kind.path}`;
	}
}

export interface AcquireBrowserOptions {
	cwd: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	signal?: AbortSignal;
	/** Ask a relay served by an older omp to restart from the installed one. Default true. */
	restartRelay?: boolean;
}

function isConnected(handle: BrowserHandle): boolean {
	if ("client" in handle) return true;
	if ("tern" in handle) return handle.tern.connected;
	if ("webkit" in handle) return handle.webkit.client.connected;
	return handle.browser.connected;
}

export async function acquireBrowser(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (kind.kind === "spawned") kind = { ...kind, args: normalizeAppArgs(kind.path, kind.args, opts.cwd) };
	const key = browserKey(kind);
	for (;;) {
		const existing = browsers.get(key);
		if (existing) {
			if (isConnected(existing)) return existing;
			browsers.delete(key);
			await disposeBrowserHandle(existing, { kill: false });
			continue;
		}
		// The tool wrapper's `untilAborted` only rejects its outer promise on abort; without this check the open would
		// still fire and its result would land in `browsers` below.
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");

		// Single-flight per key: N simultaneous opens would each launch a Chromium and leak all but the last.
		const pending = pendingOpens.get(key);
		if (pending) {
			await untilAborted(opts.signal, () => pending.settled);
			continue;
		}
		const open = openBrowserHandle(kind, opts);
		const settled = Promise.withResolvers<void>();
		const entry = { settled: settled.promise };
		// An open whose caller aborted stops being this key's single flight at once, so waiters start a fresh attempt
		// instead of waiting out a launch that may never return; only the registered entry is removed. A spawned app
		// keeps its key until its abandoned open is disposed: that kills the app a fresh attempt could otherwise adopt.
		const clearEntry = () => {
			opts.signal?.removeEventListener("abort", clearEntry);
			if (pendingOpens.get(key) === entry) pendingOpens.delete(key);
			settled.resolve();
		};
		if (kind.kind !== "spawned") opts.signal?.addEventListener("abort", clearEntry, { once: true });
		pendingOpens.set(key, entry);
		let handle: BrowserHandle;
		try {
			handle = await open;
		} catch (error) {
			clearEntry();
			throw error;
		}
		// The launch may resolve after the caller aborted; published, the handle would sit at refCount 0 forever and its
		// process survive to exit (issue #3963).
		if (opts.signal?.aborted) {
			await disposeBrowserHandle(handle, { kill: kind.kind === "spawned" }).catch(err => {
				logger.debug("Failed to dispose orphan browser after abort", { error: errorMessage(err) });
			});
			clearEntry();
			throw new ToolAbortError("Browser open aborted");
		}
		browsers.set(key, handle);
		clearEntry();
		return handle;
	}
}

export function normalizeConnectedCdpUrl(rawCdpUrl: string): string {
	const cdpUrl = rawCdpUrl.replace(/\/+$/, "");
	if (/^wss?:\/\//i.test(cdpUrl)) {
		throw new ToolError(
			"browser app CDP URL must be the HTTP CDP discovery endpoint (for example http://127.0.0.1:9222), not a ws:// browser websocket URL.",
		);
	}
	return cdpUrl;
}

/** Connect puppeteer to a CDP endpoint with omp's protocol timeout and no viewport override. */
async function connectCdp(endpoint: Pick<ConnectOptions, "browserURL" | "browserWSEndpoint">): Promise<Browser> {
	return await connectPuppeteer(await loadPuppeteer(), {
		...endpoint,
		defaultViewport: null,
		protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
	});
}

function puppeteerHandle(
	kind: PuppeteerBrowserKind,
	browser: Browser,
	fields: Partial<PuppeteerBrowserHandle> = {},
): PuppeteerBrowserHandle {
	return {
		key: browserKey(kind),
		kind,
		browser,
		refCount: 0,
		stealth: { browserSession: null, override: null },
		...fields,
		wsEndpoint: fields.wsEndpoint ?? browser.wsEndpoint(),
	};
}

/** Why a relay that is not ready cannot be used. */
const RELAY_FAILURES: Partial<Record<RelayWaitOutcome, (cdpUrl: string) => string>> = {
	unreachable: cdpUrl =>
		`Nothing serves the omp browser relay at ${cdpUrl}: Chrome is not running with the omp extension. Open Chrome; if the extension is loaded, run \`omp browser-relay install\` to register its native host.`,
	"no-extension": cdpUrl =>
		`The omp browser relay at ${cdpUrl} is up, but its browser never said hello. Reload the omp extension in Chrome.`,
	"outdated-relay": cdpUrl =>
		`The browser relay at ${cdpUrl} comes from an older omp. Run \`omp browser-relay install\` with this omp, then reload the omp extension in Chrome.`,
	"outdated-extension": () => `The omp extension is out of date. ${UPDATE_RELAY_EXTENSION}`,
};

async function openRelayHandle(kind: RelayKind, opts: AcquireBrowserOptions): Promise<PuppeteerBrowserHandle> {
	if (!kind.cdpUrl) {
		// Discovery found no live relay, which omp cannot tell apart from Chrome being closed, the extension missing or
		// its native host failing; every repair stays listed. A launcher that cannot run is the one cause omp can see.
		const launcher = relayNativeHostLauncher();
		const noLauncher = (await canRunRelayNativeHostLauncher(launcher))
			? ""
			: `, and no runnable native host launcher at ${shortenPath(launcher)}`;
		throw new ToolError(
			`No omp browser relay found: omp has no relay endpoint to use${noLauncher}. Chrome may be closed, the omp extension not loaded, or its native host unregistered or failing to start. Open Chrome if it is closed. If it is open with the omp extension, run \`omp browser-relay install --no-chrome\` to register its native host without restarting Chrome, then reload the extension. Without the extension, \`omp browser-relay install\` sets the relay up and tries to load it into Chrome, which can restart Chrome. Or configure browser.relayUrl.`,
		);
	}
	const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
	// The omp extension's native host serves the relay while Chrome runs; nothing here starts it.
	const { windowsInstance } = kind;
	let outcome = await waitForRelayExtension(cdpUrl, opts.signal, { windowsInstance });
	if (windowsInstance !== undefined && outcome !== "ready") {
		const reason =
			outcome === "unreachable"
				? "the verified Windows relay did not answer from WSL"
				: outcome === "no-extension"
					? "the Windows relay has not heard from Chrome"
					: "the Windows relay or Chrome extension is incompatible";
		throw new ToolError(`Cannot connect to the Windows omp browser relay at ${cdpUrl}: ${reason}.`);
	}
	// A host from an older omp keeps serving across upgrades. Restart an incompatible one from the installed omp,
	// and a compatible older one only while no CDP client uses it; an older one that stays is still usable.
	if ((outcome === "outdated-relay" || outcome === "idle-older-relay") && opts.restartRelay !== false) {
		const idleOnly = outcome === "idle-older-relay";
		if (await requestRelayRestart(cdpUrl, { idleOnly, signal: opts.signal }))
			outcome = await waitForRelayExtension(cdpUrl, opts.signal, { restarted: true });
	}
	const failure = RELAY_FAILURES[outcome];
	if (failure) throw new ToolError(failure(cdpUrl));
	const browser = await connectCdp(
		windowsInstance === undefined
			? { browserURL: cdpUrl }
			: { browserWSEndpoint: `ws://${new URL(cdpUrl).host}/cdp` },
	);
	return puppeteerHandle(kind, browser, { cdpUrl });
}

async function openSpawnedHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app must be an absolute executable path (got ${JSON.stringify(exe)}). Pass the binary inside Foo.app/Contents/MacOS/, not the .app bundle.`,
		);
	}
	const adopted = await adoptParkedSpawnedApp(kind, browserKey(kind));
	if (adopted) return adopted;
	const appArgs = kind.args ?? [];
	const reused = await findReusableCdp(exe, { signal: opts.signal, appArgs });
	let cdpUrl: string;
	let pid: number;
	let subprocess: Subprocess | undefined;
	let ownedProcess: Process | undefined;
	if (reused) {
		logger.debug("Reusing existing CDP endpoint for attach", { exe, pid: reused.pid, cdpUrl: reused.cdpUrl });
		({ cdpUrl, pid } = reused);
	} else {
		const port = await findFreeCdpPort();
		const launchArgs = [...buildSpawnArgs(exe, appArgs), `--remote-debugging-port=${port}`];
		const owned = ownedChromiumProfile(exe, appArgs);
		if (owned !== null) await seedOwnedProfilePreferences(owned);
		// Fura fork: pinned at spawn; every later kill goes through this identity only.
		({ subprocess, ownedProcess } = spawnBrowserApplication([exe, ...launchArgs], opts.cwd));
		pid = subprocess.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			try {
				await gracefulKillTreeOnce(ownedProcess);
				await waitForBrowserProcessExit(ownedProcess, subprocess.exited);
			} catch (cleanupError) {
				throw new ToolError(
					`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${errorMessage(err)}; ${errorMessage(cleanupError)}`,
				);
			}
			if (err instanceof ToolAbortError || (err instanceof Error && err.name === "AbortError")) throw err;
			throw new ToolError(`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${(err as Error).message}`);
		}
	}
	let browser: Browser;
	try {
		browser = await connectCdp({ browserURL: cdpUrl });
	} catch (err) {
		if (ownedProcess && subprocess) {
			try {
				await gracefulKillTreeOnce(ownedProcess);
				await waitForBrowserProcessExit(ownedProcess, subprocess.exited);
			} catch (cleanupError) {
				throw new ToolError(
					`Connected to ${cdpUrl} but puppeteer.connect failed: ${errorMessage(err)}; ${errorMessage(cleanupError)}`,
				);
			}
		}
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return puppeteerHandle(kind, browser, {
		cdpUrl,
		pid,
		subprocess,
		ownedProcess,
		ownedProcessExited: subprocess?.exited,
	});
}

/**
 * Fura fork: pin a process-local headless launch while Node still holds it as this host's unreaped child, so cleanup
 * never reopens its PID. An unpinnable launch is refused and reported, keeping its profile.
 */
function pinLaunchedBrowser(
	browser: Browser,
	userDataDir: string | undefined,
): Pick<PuppeteerBrowserHandle, "pid" | "ownedProcess" | "ownedProcessExited"> {
	const child = browser.process();
	let ownedProcess: Process | null;
	try {
		ownedProcess = child?.pid === undefined ? null : Process.fromPid(child.pid);
	} catch (error) {
		const message = `Cannot pin locally launched browser (PID ${child?.pid ?? "unavailable"}); cleanup refused and the resource may still be running. Profile retained at ${userDataDir ?? "(caller-owned)"}: ${errorMessage(error)}`;
		logger.warn(message, { pid: child?.pid, userDataDir });
		throw new ToolError(message);
	}
	if (!ownedProcess || ownedProcess.ppid !== process.pid || child?.exitCode !== null || child.signalCode !== null) {
		const message = `Cannot establish ownership of locally launched browser (PID ${child?.pid ?? "unavailable"}); cleanup refused and the resource may still be running. Profile retained at ${userDataDir ?? "(caller-owned)"}.`;
		logger.warn(message, { pid: child?.pid, userDataDir });
		throw new ToolError(message);
	}
	const exited = Promise.withResolvers<void>();
	child.once("exit", () => exited.resolve());
	return { pid: child.pid, ownedProcess, ownedProcessExited: exited.promise };
}

async function openBrowserHandle(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	const key = browserKey(kind);
	switch (kind.kind) {
		case "cmux": {
			const client = new CmuxSocketClient({ socketPath: kind.socketPath, password: kind.password });
			await client.connect().catch((error: unknown) => {
				if (error instanceof ToolError && !(error instanceof ToolAbortError)) {
					throw new CmuxUnavailableError(error.message);
				}
				throw error;
			});
			return { key, kind, client, surface: kind.surface, refCount: 0 };
		}
		case "tern": {
			const tern = new TernSocketClient({ socketPath: kind.socketPath });
			await tern.connect();
			return { key, kind, tern, refCount: 0 };
		}
		case "webkit":
			return { key, kind, webkit: await WebKitHost.launch(kind.path, kind.viewer, opts.signal), refCount: 0 };
		case "headless": {
			// Every real omp process (anything with a CLI worker host) MUST use the project-shared daemon-supervised
			// Chromium: per-process launches produced launch storms and orphaned process trees. The process-local launch
			// survives only for hosts that cannot spawn the omp daemon (bun test, SDK embedding without a CLI entry).
			if (isCompiledBinary() || workerHostEntry() !== null) return await openSharedHeadlessHandle(kind, opts);
			const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({
				headless: kind.headless,
				viewport: opts.viewport,
				insecure: kind.insecure,
			});
			return puppeteerHandle(kind, browser, {
				wsEndpoint,
				userDataDir,
				...pinLaunchedBrowser(browser, userDataDir),
			});
		}
		case "connected": {
			const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
			await waitForCdp(cdpUrl, 5_000, opts.signal);
			return puppeteerHandle(kind, await connectCdp({ browserURL: cdpUrl }), { cdpUrl });
		}
		case "relay":
			return await openRelayHandle(kind, opts);
		case "spawned":
			return await openSpawnedHandle(kind, opts);
	}
}

export function holdBrowser(handle: BrowserHandle): void {
	handle.refCount++;
}

export async function releaseBrowser(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	handle.refCount = Math.max(0, handle.refCount - 1);
	if (handle.refCount > 0) return;
	// Only evict if the registry still points at THIS handle: `acquireBrowser` may have replaced a disconnected one.
	if (browsers.get(handle.key) === handle) browsers.delete(handle.key);
	await disposeBrowserHandle(handle, opts);
}

function disconnect(handle: PuppeteerBrowserHandle, which: string): void {
	if (!handle.browser.connected) return;
	try {
		handle.browser.disconnect();
	} catch (err) {
		logger.debug(`Failed to disconnect from ${which} browser`, { error: (err as Error).message });
	}
}

async function disposeBrowserHandle(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	if ("client" in handle) return handle.client.close();
	if ("tern" in handle) return handle.tern.close();
	// The WebKit host is omp's own process whoever asked: it stops with its last tab, `kill` or not.
	if ("webkit" in handle) return await handle.webkit.close();
	const kind = handle.kind.kind;
	if (kind === "headless" && handle.sharedDaemon) {
		// The daemon owns the Chromium; drop only our CDP connection and lease (stopping the unit would tear down every
		// other session's tabs). It dies after the project's last lease, when unreachable after a failed tab cleanup
		// (`stopSharedBrowserIfUnreachable`), or on an explicit stop (`write proc://<name>/kill`).
		disconnect(handle, "shared");
		await handle.daemonLease?.release();
		return;
	}
	if (kind === "headless") {
		// Fura fork: a local launch is closed or killed only through its birth-pinned identity, with the original
		// child's exit as proof; the profile is kept when that proof is missing.
		const { ownedProcess, ownedProcessExited } = handle;
		if (!ownedProcess || !ownedProcessExited) {
			throw new ToolError(
				`Headless browser cleanup refused (PID ${handle.pid ?? "unavailable"}): missing birth-pinned identity or original child exit notification; the resource may still be running. Profile retained at ${handle.userDataDir ?? "(caller-owned)"}.`,
			);
		}
		if (handle.userDataDir) {
			// An omp-owned profile is deleted next, so a graceful shutdown saves nothing; some
			// builds never finish one (Chrome for Testing 150 on macOS 27). Kill the pinned tree.
			await killTreeOnce(ownedProcess);
		} else if (handle.browser.connected) {
			try {
				await withTimeout(handle.browser.close(), HEADLESS_CLOSE_TIMEOUT_MS, "Timed out closing headless browser");
			} catch (err) {
				logger.debug("Failed to close headless browser; terminating owned tree", { error: errorMessage(err) });
				await gracefulKillTreeOnce(ownedProcess);
			}
		} else {
			await gracefulKillTreeOnce(ownedProcess);
		}
		await waitForBrowserProcessExit(ownedProcess, ownedProcessExited);
		// OMP owns the profile directory (our explicit --user-data-dir disables puppeteer's cleanup); tolerant of the
		// Windows lock-held window (issue #7058).
		if (handle.userDataDir) await removeUserDataDir(handle.userDataDir);
		return;
	}
	// Connected and relay browsers belong to the user: drop our CDP link, never kill.
	if (kind === "connected" || kind === "relay") {
		disconnect(handle, "remote");
		await handle.daemonLease?.release();
		return;
	}
	disconnect(handle, "spawned");
	// A discovered CDP PID is borrowed, not ours to kill on close or abort.
	const { subprocess, cdpUrl, ownedProcess } = handle;
	if (!subprocess || hasExited(subprocess)) return;
	// Fura fork: a spawned app is signalled, parked for a later kill, or killed only through its birth-pinned identity.
	if (!ownedProcess || ownedProcess.pid !== subprocess.pid) {
		const message = `Spawned browser cleanup refused (PID ${subprocess.pid}): missing or mismatched birth-pinned process identity; the resource may still be running.`;
		if (opts.kill) throw new ToolError(message);
		logger.warn(message, { pid: subprocess.pid });
		return;
	}
	if (opts.kill) {
		await gracefulKillTreeOnce(ownedProcess);
		await waitForBrowserProcessExit(ownedProcess, subprocess.exited);
		return;
	}
	// Left running for reattach, but still omp's: its session's end or process exit terminates it (issue #15953).
	if (cdpUrl) parkSpawnedApp(handle.key, { subprocess, ownedProcess, cdpUrl, ownerId: opts.ownerId });
	else {
		await gracefulKillTreeOnce(ownedProcess);
		await waitForBrowserProcessExit(ownedProcess, subprocess.exited);
	}
}

/**
 * Attach to the project-shared daemon-supervised Chromium. Failures surface as `ToolError`: a CLI-host process never
 * falls back to a private Chromium, so a broken daemon cannot quietly recreate per-process launch storms.
 */
async function openSharedHeadlessHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "headless" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	let lease: UnitLease | undefined;
	try {
		const shared = await ensureSharedBrowser({
			projectDir: opts.cwd,
			headless: kind.headless,
			viewport: vp,
			signal: opts.signal,
		});
		lease = shared.lease;
		const browser = await connectPuppeteer(await loadPuppeteer(), {
			browserWSEndpoint: shared.wsEndpoint,
			defaultViewport: kind.headless
				? {
						width: vp.width,
						height: vp.height,
						deviceScaleFactor: vp.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
					}
				: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		// Attaching is the natural point to sweep targets left by omp processes that died without teardown; detached so
		// a slow reap never delays the open (issue #10022).
		void reapOrphanSharedTargets(browser, { projectDir: shared.projectDir, daemonName: shared.daemonName });
		return puppeteerHandle(kind, browser, {
			wsEndpoint: shared.wsEndpoint,
			pid: shared.pid,
			sharedDaemon: { name: shared.daemonName, projectDir: shared.projectDir },
			daemonLease: shared.lease,
		});
	} catch (err) {
		await lease?.release();
		if (err instanceof ToolAbortError || err instanceof ToolError) throw err;
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");
		throw new ToolError(`Shared browser attach failed: ${errorMessage(err)}`);
	}
}

/** Test-only accessor for the module-global browsers map. */
export function getBrowsersMapForTest(): ReadonlyMap<string, BrowserHandle> {
	return browsers;
}
