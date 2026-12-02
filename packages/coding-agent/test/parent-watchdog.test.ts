import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { readLines } from "@oh-my-pi/pi-utils";
import { isParentWatchdogRequest } from "../src/subprocess/parent-watchdog";

const FIXTURE = path.join(import.meta.dir, "fixtures", "parent-watchdog-orphan.ts");

describe("startParentWatchdog", () => {
	// Issue #14340: an IPC worker whose main thread was pinned inside a
	// synchronous native call (onnxruntime inference) outlived its dead parent
	// as a multi-GiB PPID-1 orphan, because the parent-liveness watchdog ran on
	// that same starved event loop.
	it("kills an orphaned process whose main thread is blocked", async () => {
		const middle = Bun.spawn([process.execPath, FIXTURE], {
			detached: true,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		const candidateOwner = Process.fromPid(middle.pid);
		let owner: Process | null = null;
		let child: Process | null = null;
		let pipeOpen = true;
		try {
			expect(candidateOwner).not.toBeNull();
			expect(candidateOwner?.ppid).toBe(process.pid);
			if (process.platform !== "win32") expect(candidateOwner?.groupId()).toBe(middle.pid);
			// Fura fork: the fixture keeps its parent alive until we pin the exact child
			// instance it owns. Never discover a numeric PID after orphaning.
			let born: { pid: number; identity: string; ownerIdentity: string } | undefined;
			for await (const line of readLines(middle.stdout)) {
				born = JSON.parse(new TextDecoder().decode(line));
				break;
			}
			expect(born).toBeDefined();
			expect(candidateOwner?.identity()).toBe(born!.ownerIdentity);
			owner = candidateOwner;
			const candidate = Process.fromPid(born!.pid);
			expect(candidate).not.toBeNull();
			expect(candidate?.identity()).toBe(born!.identity);
			expect(candidate?.ppid).toBe(middle.pid);
			child = candidate;
			middle.stdin.write("orphan\n");
			middle.stdin.end();
			pipeOpen = false;
			await middle.exited;
			// The middle hard-killed itself after the child armed: a signal on POSIX,
			// TerminateProcess exit code 1 on Windows (the never-armed path exits 2).
			if (process.platform === "win32") expect(middle.exitCode).toBe(1);
			else expect(middle.signalCode).toBe("SIGKILL");
			expect(await child!.waitForExit({ timeoutMs: 5_000 })).toBe(true);
		} finally {
			// EOF also releases an unarmed fixture on assertion/startup failure.
			if (pipeOpen) middle.stdin.end();
			await child?.terminate({ group: false, gracefulMs: 100, timeoutMs: 2_000 });
			await owner?.terminate({ group: false, gracefulMs: 100, timeoutMs: 2_000 });
			await middle.exited;
		}
	}, 15_000);

	// An interactive omp whose parent and terminal went away was left running
	// as a PPID-1 orphan, its endless shell read still growing: the hangup
	// either never reached it or its teardown never exited. The watchdog of a
	// terminal's process acts only once both the parent and the terminal are gone:
	// SIGHUP for the process's own teardown, then SIGKILL after the grace
	// (0.5 s in the fixture). Each case runs the fixture on a pty of its own.
	describe.skipIf(process.platform === "win32")("with a terminal", () => {
		// Real time: the watchdog under test runs in other processes, on their
		// own clocks, so neither the poll below nor the "stays alive" windows
		// can use fake timers. A wrong kill lands by one 250 ms poll plus the
		// 0.5 s grace, well inside this window.
		const STAYS_MS = 2_000;

		async function onTerminal(mode: "exit" | "stay" | "orphan") {
			const marker = path.join(os.tmpdir(), `parent-watchdog-tty-${process.pid}-${Date.now()}-${mode}`);
			const middle = Bun.spawn([process.execPath, FIXTURE, "terminal-middle", marker, mode], {
				terminal: { cols: 80, rows: 24, data() {} },
			});
			const read = () => (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "");
			const end = Date.now() + 10_000;
			while (!read().includes("armed") && Date.now() < end) await Bun.sleep(20);
			// Fura fork: pin every process the test later waits on or cleans up while its parent
			// still lives; the fixture orphans only after `release()`. Never reopen a PID afterwards.
			const pin = (pattern: RegExp, parentPid: number): Process | null => {
				const [, pid, identity] = pattern.exec(read()) ?? [];
				const candidate = pid ? Process.fromPid(Number(pid)) : null;
				return candidate?.identity() === identity && candidate?.ppid === parentPid ? candidate : null;
			};
			const wrapper = mode === "orphan" ? pin(/wrapper (\d+) (\S+)/, middle.pid) : null;
			const child = pin(/armed (\d+) (\S+)/, wrapper?.pid ?? middle.pid);
			const release = () => fs.writeFileSync(`${marker}.go`, "");
			const cleanup = async () => {
				await child?.terminate({ group: false, gracefulMs: 100, timeoutMs: 2_000 });
				await wrapper?.terminate({ group: false, gracefulMs: 100, timeoutMs: 2_000 });
				middle.kill("SIGKILL");
				middle.terminal?.close();
				fs.rmSync(marker, { force: true });
				fs.rmSync(`${marker}.go`, { force: true });
			};
			return { middle, child, wrapper, read, release, cleanup };
		}

		it("hangs up, then kills, an orphan once its terminal is gone", async () => {
			const { middle, child, read, release, cleanup } = await onTerminal("exit");
			try {
				expect(child).not.toBeNull();
				release();
				await middle.exited;
				expect(middle.signalCode).toBe("SIGKILL");
				middle.terminal?.close();
				expect(await child!.waitForExit({ timeoutMs: 8_000 })).toBe(true);
				expect(read()).toContain("hup\n");
			} finally {
				await cleanup();
			}
		}, 20_000);

		it("keeps an orphan whose terminal is still open", async () => {
			const { middle, child, wrapper, read, release, cleanup } = await onTerminal("orphan");
			try {
				expect(child).not.toBeNull();
				expect(wrapper).not.toBeNull();
				// The wrapper, the child's parent, dies; the terminal's session leader lives on.
				release();
				expect(await wrapper!.waitForExit({ timeoutMs: 8_000 })).toBe(true);
				expect(await child!.waitForExit({ timeoutMs: STAYS_MS })).toBe(false);
				expect(read()).not.toContain("hup");
				// The terminal going away then ends it.
				middle.kill("SIGKILL");
				middle.terminal?.close();
				expect(await child!.waitForExit({ timeoutMs: 8_000 })).toBe(true);
			} finally {
				await cleanup();
			}
		}, 20_000);

		it("keeps a process whose parent is alive after its terminal is gone", async () => {
			const { middle, child, read, cleanup } = await onTerminal("stay");
			try {
				expect(child).not.toBeNull();
				middle.terminal?.close();
				expect(await child!.waitForExit({ timeoutMs: STAYS_MS })).toBe(false);
				expect(read()).not.toContain("hup");
				// The parent exiting then ends it.
				middle.kill("SIGKILL");
				expect(await child!.waitForExit({ timeoutMs: 8_000 })).toBe(true);
			} finally {
				await cleanup();
			}
		}, 20_000);
	});
});

describe("isParentWatchdogRequest", () => {
	it("takes the request startParentWatchdog sends and nothing else", () => {
		expect(isParentWatchdogRequest({ parentPid: 42, terminal: undefined })).toBe(true);
		expect(isParentWatchdogRequest({ parentPid: 42, terminal: { fds: [0, 1], hangupGraceMs: 150_000 } })).toBe(true);
		expect(isParentWatchdogRequest(42)).toBe(false);
		expect(isParentWatchdogRequest(null)).toBe(false);
		expect(isParentWatchdogRequest({ parentPid: "42" })).toBe(false);
		expect(isParentWatchdogRequest({ parentPid: 42, terminal: null })).toBe(false);
		expect(isParentWatchdogRequest({ parentPid: 42, terminal: { fds: ["0"], hangupGraceMs: 1 } })).toBe(false);
		expect(isParentWatchdogRequest({ parentPid: 42, terminal: { fds: [0] } })).toBe(false);
	});
});
