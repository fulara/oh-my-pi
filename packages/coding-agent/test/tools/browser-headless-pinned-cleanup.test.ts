/**
 * Fura fork: a launched headless Chromium is cleaned up only through the process
 * identity pinned at launch. Without it the profile is kept and cleanup refuses.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";

async function makeProfileDir(): Promise<string> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-chrome-profile-test-"));
	await Bun.write(path.join(dir, "SingletonLock"), "lock");
	await Bun.write(path.join(dir, "Default", "Preferences"), "{}");
	return dir;
}

describe("headless Chromium pinned cleanup", () => {
	it("preserves the profile when the browser has no retained process ownership", async () => {
		const dir = await makeProfileDir();
		const handle = {
			key: "headless:1",
			kind: { kind: "headless", headless: true },
			refCount: 1,
			userDataDir: dir,
			browser: { connected: true, close: () => Promise.resolve() },
			stealth: { browserSession: null, override: null },
		} as unknown as BrowserHandle;
		try {
			await expect(releaseBrowser(handle, { kill: false })).rejects.toBeInstanceOf(Error);
			expect(fs.existsSync(path.join(dir, "SingletonLock"))).toBe(true);
			expect(fs.existsSync(path.join(dir, "Default", "Preferences"))).toBe(true);
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});

	it("kills an owned-profile browser through its pinned identity without a graceful close and removes its profile", async () => {
		const dir = await makeProfileDir();
		// Stands in for a Chromium whose graceful shutdown never finishes.
		const chromium = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"]);
		let closeCalls = 0;
		const handle = {
			key: "headless:1",
			kind: { kind: "headless", headless: true },
			refCount: 1,
			userDataDir: dir,
			pid: chromium.pid,
			ownedProcess: Process.fromPid(chromium.pid),
			ownedProcessExited: chromium.exited.then(() => undefined),
			browser: {
				connected: true,
				close: () => {
					closeCalls++;
					return Promise.withResolvers<void>().promise;
				},
			},
			stealth: { browserSession: null, override: null },
		} as unknown as BrowserHandle;
		try {
			await releaseBrowser(handle, { kill: false });
			await chromium.exited;
			expect(closeCalls).toBe(0);
			expect(fs.existsSync(dir)).toBe(false);
		} finally {
			chromium.kill("SIGKILL");
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});

	it("at exit kills only its own browser child, and keeps the profile of one it cannot prove is its own", async () => {
		const sentinel = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"]);
		const launch = path.resolve(import.meta.dir, "../../src/tools/browser/launch.ts");
		// Exits with a profile whose browser is `own` (its child) or the caller's `sentinel` (a reused PID stands in).
		const owner = `
			const { createOwnedProfile } = await import(${JSON.stringify(launch)});
			const pid = process.argv[1] === "own"
				? Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"]).pid
				: Number(process.argv[1]);
			const browser = { process: () => ({ pid, exitCode: null, signalCode: null }) };
			const dir = await createOwnedProfile("omp-exit-profile-", () => browser);
			process.stdout.write(JSON.stringify({ dir, pid }), () => process.exit(0));
		`;
		const run = async (target: string): Promise<{ dir: string; pid: number }> => {
			const child = Bun.spawn([process.execPath, "-e", owner, target], { stderr: "inherit" });
			const report = (await new Response(child.stdout).json()) as { dir: string; pid: number };
			expect(await child.exited).toBe(0);
			return report;
		};
		let foreign: string | undefined;
		try {
			const kept = await run(String(sentinel.pid));
			foreign = kept.dir;
			expect(fs.existsSync(kept.dir)).toBe(true);
			expect(sentinel.exitCode).toBeNull();
			expect(sentinel.signalCode).toBeNull();

			const removed = await run("own");
			expect(fs.existsSync(removed.dir)).toBe(false);
			// The owner only sent the kill; it did not wait for the process to die.
			for (let tries = 0; tries < 200 && Process.fromPid(removed.pid); tries++) await Bun.sleep(25);
			expect(Process.fromPid(removed.pid)).toBeNull();
		} finally {
			sentinel.kill("SIGKILL");
			if (foreign) await fs.promises.rm(foreign, { recursive: true, force: true });
		}
	});
});
