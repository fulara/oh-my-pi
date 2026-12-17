import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import {
	AbortError,
	ChildProcess,
	createLinuxSubreaperScript,
	exec,
	NonZeroExitError,
	spawn,
	TimeoutError,
} from "@oh-my-pi/pi-utils/ptree";

const UNSHARE = ["unshare", "--user", "--map-root-user", "--mount", "--propagation", "private"];
const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const linuxMountNamespacesAvailable =
	process.platform === "linux" &&
	(await Bun.spawn([...UNSHARE, "/bin/sh", "-c", "mount -t tmpfs tmpfs /proc"], quiet)
		.exited.then(code => code === 0)
		.catch(() => false));
const onWindows = process.platform === "win32";
const notLinux = process.platform !== "linux";

const rejection = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-ptree-timeout-"));
	try {
		await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Runs the subreaper supervisor script (optionally under a prefix such as `unshare`) and returns its result. */
async function runSupervisor(prefix: string[], script: string, command: string[]) {
	const child = Bun.spawn([...prefix, process.execPath, "-e", script], {
		cwd: "/tmp",
		env: { ...Bun.env, BUN_BE_BUN: "1", OMP_PTREE_SUBREAPER_COMMAND: JSON.stringify(command) },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

/**
 * Spawns the dead-root probe: the root exits after the test pins its pipe-holding child, which keeps the pipe open
 * and answers HTTP pings. Disposal stops the holder through its pinned identity.
 */
async function spawnPipeHolder({
	detached = false,
	timeout = 250,
	pipe = "stdout",
	output = "token",
	exitCode = 0,
}: {
	detached?: boolean;
	timeout?: number;
	pipe?: "stdout" | "stderr";
	output?: string;
	exitCode?: number;
} = {}) {
	const ready = Promise.withResolvers<{ pid: number; port: number }>();
	const probe = `${import.meta.dir}/fixtures/ptree-dead-root-probe.ts`;
	const child = spawn([process.execPath, probe, JSON.stringify({ pipe, output, exitCode })], {
		detached,
		ipc(message) {
			ready.resolve(message);
		},
	});
	let descendant: Process | undefined;
	// IPC drives readiness; a real watchdog bounds startup outside the test process.
	const startupTimer = setTimeout(() => ready.reject(new Error("pipe holder startup timed out")), 2_000);
	const cleanup = async () => {
		clearTimeout(startupTimer);
		try {
			try {
				if (child.proc.exitCode === null) child.proc.send("stop");
			} finally {
				await child.proc.exited;
			}
		} finally {
			try {
				if (descendant) {
					descendant.killTree(9);
					if (!(await descendant.waitForExit({ timeoutMs: 2_000 }))) {
						throw new Error("owned pipe holder did not exit");
					}
				}
			} finally {
				child[Symbol.dispose]();
			}
		}
	};
	try {
		if (detached && !onWindows && Process.fromPid(child.pid)?.groupId() !== child.pid) {
			throw new Error("pipe holder root did not get its own process group");
		}
		const { pid, port } = await Promise.race([
			ready.promise,
			child.proc.exited.then(code => {
				throw new Error(`pipe holder root exited during startup: ${code}`);
			}),
		]);
		// The fixture blocks root exit until this identity and parentage are pinned.
		const pinned = Process.fromPid(pid);
		if (
			!pinned ||
			child.proc.exitCode !== null ||
			pinned.ppid !== child.pid ||
			pinned.status() !== ProcessStatus.Running
		) {
			throw new Error("pipe holder is not a running child of the owned root");
		}
		descendant = pinned;
		clearTimeout(startupTimer);
		const ping = async () => {
			const response = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1_000) });
			return response.text();
		};
		expect(await ping()).toBe("alive");
		child.attachTimeout(timeout);
		child.proc.send("release");
		await child.proc.exited;
		return { child, descendant, ping, [Symbol.asyncDispose]: cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}

describe("ptree timeout", () => {
	it("contains the lifecycle rejection when the caller does not observe exited", async () => {
		const unhandled = new Set<unknown>();
		const onUnhandled = (reason: unknown) => unhandled.add(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			// Bun's subprocess timeout uses the platform clock; fake timers cannot drive this lifecycle.
			using child = spawn([process.execPath, "-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"], {
				timeout: 20,
			});
			await child.nothrow().text();
			await child.proc.exited;
			const nextTurn = Promise.withResolvers<void>();
			setImmediate(nextTurn.resolve);
			await nextTurn.promise;

			expect(child.exitReason).toBeInstanceOf(TimeoutError);
			expect(unhandled.has(child.exitReason)).toBe(false);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.skipIf(notLinux)("kills descendants adopted while an AbortSignal races the timeout sweep", async () => {
		await withTempDir(async testRoot => {
			const pidFile = path.join(testRoot, "worker.pid");
			const launcher = path.join(testRoot, "launcher.sh");
			await Bun.write(
				launcher,
				`#!/bin/sh\nsetsid sleep 30 </dev/null >/dev/null 2>&1 &\nprintf '%s\\n' "$!" > ${JSON.stringify(pidFile)}\nsleep 30\n`,
			);
			await fs.chmod(launcher, 0o755);

			const controller = new AbortController();
			// Fura fork: ptree pins the root handle at spawn, so the controllable proxy must exist before spawning.
			const nativeFromPid = Process.fromPid.bind(Process);
			let controlledSubreaper: Process | undefined;
			const fromPid = spyOn(Process, "fromPid").mockImplementation(pid => {
				const pinned = nativeFromPid(pid);
				if (!pinned) return pinned;
				return new Proxy(pinned, {
					get(target, key) {
						const receiver = controlledSubreaper ?? target;
						const value = Reflect.get(receiver, key);
						return typeof value === "function" ? value.bind(receiver) : value;
					},
				});
			});
			using child = spawn([launcher], { signal: controller.signal, subreaper: true });
			const cleanupProcesses: Process[] = [];
			try {
				// A BunFile handle caches a negative `exists()`; stat fresh each poll.
				const pidFileExists = () => fs.stat(pidFile).then(Boolean, () => false);
				const setupDeadline = Date.now() + 2_000;
				while (!(await pidFileExists()) && Date.now() < setupDeadline) await Bun.sleep(10);
				expect(await pidFileExists(), "the launcher must create its worker").toBe(true);

				const workerPid = Number.parseInt((await Bun.file(pidFile).text()).trim(), 10);
				const subreaper = nativeFromPid(child.pid);
				const command = subreaper?.children()[0];
				const worker = nativeFromPid(workerPid);
				if (!subreaper || !command || !worker) throw new Error("failed to capture the subreaper process tree");
				cleanupProcesses.push(worker, command, subreaper);
				expect(worker.ppid, "the worker must initially belong to the supervised command").toBe(command.pid);

				const killOnly = (pid: number): number => {
					try {
						process.kill(pid, "SIGKILL");
						return 1;
					} catch {
						return 0;
					}
				};
				const commandSnapshot = { killTree: () => killOnly(command.pid) } as unknown as Process;
				const pendingAdoption = { killTree: () => 0 } as unknown as Process;
				let snapshots = 0;
				let observedAdoption = false;
				controlledSubreaper = {
					children: (): Process[] => {
						snapshots++;
						if (snapshots === 1) return [commandSnapshot];
						if (subreaper.status() !== ProcessStatus.Running || worker.status() !== ProcessStatus.Running)
							return [];
						if (worker.ppid !== subreaper.pid) return [pendingAdoption];
						observedAdoption = true;
						return [worker];
					},
					killTree: () => killOnly(subreaper.pid),
					terminate: () => Promise.resolve(killOnly(subreaper.pid) > 0),
				} as unknown as Process;
				try {
					child.kill(new TimeoutError(1, ""), -1);
					controller.abort("concurrent abort");

					const result = await child.wait({ allowAbort: true });
					expect(result.exitError).toBeInstanceOf(TimeoutError);
					expect(observedAdoption, "the worker must reparent to the live subreaper during cleanup").toBe(true);
					expect(worker.status(), `adopted descendant ${worker.pid} survived cleanup`).not.toBe(
						ProcessStatus.Running,
					);
				} finally {
					controlledSubreaper = undefined;
				}
			} finally {
				fromPid.mockRestore();
				for (const processHandle of cleanupProcesses) processHandle.killTree(9);
			}
		});
	});

	it.skipIf(notLinux)("falls back after the first libc soname is unavailable", async () => {
		const script = createLinuxSubreaperScript(["libc.so.omp-missing", "libc.so.6", "libc.so"]);
		const result = await runSupervisor([], script, [
			process.execPath,
			"-e",
			'process.stdout.write("libc-fallback-ok")',
		]);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toBe("libc-fallback-ok");
	});

	it.skipIf(!linuxMountNamespacesAvailable)("supervises commands without a mounted procfs", async () => {
		const script = `
const mountExit = await Bun.spawn(["mount", "-t", "tmpfs", "tmpfs", "/proc"], { stdout: "ignore", stderr: "inherit" }).exited;
if (mountExit !== 0) throw new Error("failed to hide procfs");
${createLinuxSubreaperScript()}
`;
		const result = await runSupervisor(UNSHARE, script, ["/bin/sh", "-c", "printf procfs-free-ok"]);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toBe("procfs-free-ok");
	});

	it.skipIf(notLinux).each([
		["does not leak supervisor-only BUN_BE_BUN into the command", Bun.env, "unset"],
		["preserves caller-supplied BUN_BE_BUN for the command", { ...Bun.env, BUN_BE_BUN: "1" }, "1"],
	])("%s", async (_name, env, expected) => {
		const result = await exec(["/bin/sh", "-c", `printf %s "\${BUN_BE_BUN-unset}"`], { subreaper: true, env });
		expect(result.stdout).toBe(expected);
	});

	it("clears the timeout timer once the child exits so a fast command does not hold the event loop", async () => {
		// The probe resolves a quick command under a 10 s ptree timeout and must then exit on its own; a pending
		// timeout timer would hold its event loop for the full 10 s.
		const start = performance.now();
		const text = await spawn([process.execPath, `${import.meta.dir}/fixtures/ptree-timeout-probe.ts`], {
			timeout: 15_000,
		}).text();
		expect(text).toContain("probe-done");
		expect(performance.now() - start).toBeLessThan(5_000);
	});

	// Real subprocess timing: the root exits immediately, but its child writes after the legacy 100 ms drain grace
	// and before the 1 s command deadline (or EOF, without one).
	it.skipIf(onWindows).each([1_000, undefined])("keeps reading inherited stdout with timeout %p", async timeout => {
		const result = await exec(["/bin/sh", "-c", "(sleep .2; printf token) &"], {
			timeout,
			allowNonZero: true,
			allowAbort: true,
		});
		expect(result.ok).toBe(true);
		expect(result.stdout).toBe("token");
	});

	// Fura fork: the detached group's pipe holder is an owned fixture, cleaned up by identity, since the deadline
	// refuses to signal the unproven group after its root exits.
	it.skipIf(onWindows).each(["text", "blob", "json", "arrayBuffer", "bytes"] as const)(
		"rejects %s when the deadline fires after the root exits",
		async outputMethod => {
			await using fixture = await spawnPipeHolder({ detached: true, output: '"token"' });
			expect(await rejection(fixture.child[outputMethod]())).toBeInstanceOf(TimeoutError);
		},
	);

	// Fura fork: replaces upstream's "terminates a pipe-holding detached group past the command deadline". An exited
	// Unix root no longer proves its PGID belongs to this invocation, so cleanup is refused and the holder survives.
	it.skipIf(onWindows)("refuses cleanup after a Unix root exits and leaves its pipe holder responding", async () => {
		await using fixture = await spawnPipeHolder({ detached: true });
		const result = await fixture.child.wait({ allowNonZero: true, allowAbort: true });

		expect(result.exitError).toBeInstanceOf(TimeoutError);
		expect(result.stdout).toBe("token");
		expect(await fixture.ping()).toBe("alive");
		expect(fixture.descendant.status()).toBe(ProcessStatus.Running);
	});

	// Windows has no process groups: the retained root handle anchors the Toolhelp tree walk after the root exits.
	it.skipIf(!onWindows)("terminates a pipe-holding descendant after the Windows root exits", async () => {
		await using fixture = await spawnPipeHolder();
		const result = await fixture.child.wait({ allowNonZero: true, allowAbort: true });

		expect(result.exitError).toBeInstanceOf(TimeoutError);
		expect(await fixture.descendant.waitForExit({ timeoutMs: 500 })).toBe(true);
		expect(fixture.descendant.status()).not.toBe(ProcessStatus.Running);
	});

	it.skipIf(onWindows)("throws NonZeroExitError by default when the child exits nonzero", async () => {
		expect(await rejection(exec(["sh", "-c", "exit 3"]))).toBeInstanceOf(NonZeroExitError);
	});

	// The root exits at once but its pinned holder inherits the pipe, so an EOF-based read would stall for the
	// holder's lifetime. A nonzero exit must key its grace on the raw process exit, not on normalization that awaits
	// the stderr drain.
	// Fura fork: the pipe holder is pinned before the root exits and cleaned up by identity, never by a reopened PID.
	it.skipIf(onWindows).each([
		["stdout", "stdout", "token", 0],
		["stderr", "stderr", "token2", 0],
		["stderr through a nonzero exit", "stderr", "nonzero", 1],
	] as const)("completes when an orphan holds %s past the root's exit", async (_name, pipe, output, exitCode) => {
		await using fixture = await spawnPipeHolder({ timeout: 1_000, pipe, output, exitCode });
		const start = performance.now();
		const result = await fixture.child.wait({ allowNonZero: true, allowAbort: true });
		expect(result.exitCode).toBe(exitCode);
		expect(result[pipe]).toBe(output);
		expect(performance.now() - start).toBeLessThan(5_000);
	});

	it.skipIf(onWindows)("applies the deadline when the root exited before the timeout was attached", async () => {
		// Under load Bun can reap the root before spawn() returns, so attachTimeout() sees `proc.killed`; the orphan
		// still holds stdout and only the deadline's cutoff ends the read.
		// Fura fork: the orphan is its own watchdog — it outlives the 250 ms deadline, then exits by itself, so the
		// test never signals a PID it can no longer prove it owns.
		const proc = Bun.spawn(["sh", "-c", "sleep 3 & echo token"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		await proc.exited;
		expect(proc.killed).toBe(true);
		const child = new ChildProcess(proc, false);
		child.attachTimeout(250);
		const start = performance.now();
		const text = await child.nothrow().text();
		expect(text.trim()).toBe("token");
		expect(performance.now() - start, "only the deadline, not the orphan's exit, may end the read").toBeLessThan(
			2_000,
		);
	});

	// Fura fork: the deadline must not kill the unproven detached group; the owned holder is cleaned up by identity.
	it.skipIf(onWindows)("preserves the timeout reason when nonzero normalization waits for stderr", async () => {
		// Cleanup refusal must not replace the timeout with the earlier exit code.
		await using fixture = await spawnPipeHolder({ detached: true, pipe: "stderr", exitCode: 7 });
		expect(await rejection(fixture.child.wait({ allowNonZero: true }))).toBeInstanceOf(TimeoutError);
	});
});

describe.skipIf(notLinux)("ptree subreaper stop", () => {
	async function readPid(pidFile: string): Promise<number> {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const pid = Number.parseInt(
				await Bun.file(pidFile)
					.text()
					.catch(() => ""),
				10,
			);
			if (pid > 0) return pid;
			await Bun.sleep(10);
		}
		throw new Error("command never wrote its pid");
	}
	const stopError = () => new AbortError(new Error("stop"), "");

	it.each([
		["an AbortSignal", (_child: ChildProcess, controller: AbortController) => controller.abort()],
		["dispose", (child: ChildProcess) => child[Symbol.dispose]()],
		["a graceful kill", (child: ChildProcess) => child.kill(stopError(), 500)],
		["a hard kill", (child: ChildProcess) => child.kill(stopError(), -1)],
	] as const)(
		"ends a descendant that ignores SIGTERM on %s",
		async (_name, stop) => {
			// An ignored SIGTERM disposition survives exec: only the stop's SIGKILL ends them, and only while the
			// subreaper still holds the orphaned child.
			await withTempDir(async dir => {
				const pidFile = path.join(dir, "pid");
				const controller = new AbortController();
				const child = spawn(["/bin/sh", "-c", `trap "" TERM; sleep 3600 & echo $$ $! > '${pidFile}'; wait`], {
					subreaper: true,
					signal: controller.signal,
				});
				const outcome = child.wait().then(
					() => new Error("run finished without the stop"),
					(error: unknown) => error,
				);
				let orphan: Process | null = null;
				try {
					await readPid(pidFile);
					// Fura fork: pin the command and its descendant while the command still waits on it, verifying
					// parentage; the stop's effect and cleanup go through these pinned handles, never a reopened PID.
					const [commandPid, orphanPid] = (await Bun.file(pidFile).text()).trim().split(" ").map(Number);
					const command = Process.fromPid(commandPid);
					const candidate = Process.fromPid(orphanPid);
					if (command?.ppid !== child.pid || candidate?.ppid !== commandPid) {
						throw new Error("Cannot establish ownership of the subreaper's descendant");
					}
					orphan = candidate;
					const stoppedAt = Date.now();
					stop(child, controller);
					expect(await outcome).toBeInstanceOf(AbortError);
					expect(await orphan.waitForExit({ timeoutMs: 2_000 })).toBe(true);
					expect(Date.now() - stoppedAt).toBeLessThan(10_000);
				} finally {
					controller.abort();
					await outcome;
					await orphan?.terminate({ group: false, gracefulMs: -1 });
				}
			});
		},
		30_000,
	);

	// Only a stop with a grace period can promise the handler runs: a zero grace races SIGKILL against the trap.
	it("gives the command its SIGTERM before the hard kill on an AbortSignal", async () => {
		await withTempDir(async dir => {
			const pidFile = path.join(dir, "pid");
			const marker = path.join(dir, "cleaned");
			const controller = new AbortController();
			const child = spawn(
				[
					"/bin/sh",
					"-c",
					`trap 'echo cleaned > "${marker}"; exit 0' TERM; echo $$ > '${pidFile}'; sleep 3600 & wait`,
				],
				{ subreaper: true, signal: controller.signal },
			);
			const outcome = rejection(child.wait());
			await readPid(pidFile);
			controller.abort();
			expect(await outcome).toBeInstanceOf(AbortError);
			expect(await Bun.file(marker).text()).toBe("cleaned\n");
		});
	}, 30_000);

	it.each([
		[
			"its signal is already aborted",
			(cmd: string[], env: Record<string, string | undefined>) =>
				spawn(cmd, { subreaper: true, env, signal: AbortSignal.abort() }),
		],
		[
			"it is killed before the subreaper launches it",
			(cmd: string[], env: Record<string, string | undefined>) => {
				const child = spawn(cmd, { subreaper: true, env });
				child.kill(stopError());
				return child;
			},
		],
	] as const)(
		"never runs the command when %s",
		async (_name, start) => {
			// The subreaper has no child yet, so the stop must end it before it launches the command. A preload holds
			// the subreaper's Bun until the stop has been issued, so a loaded runner cannot let the command start first.
			await withTempDir(async dir => {
				const marker = path.join(dir, "ran");
				const go = path.join(dir, "go");
				const gate = path.join(dir, "gate.ts");
				await Bun.write(
					gate,
					`import { existsSync } from "node:fs";\nconst until = Date.now() + 10_000;\nwhile (!existsSync(${JSON.stringify(go)}) && Date.now() < until) Bun.sleepSync(5);\n`,
				);
				const child = start(["/bin/sh", "-c", `echo ran > '${marker}'; sleep 5`], {
					...Bun.env,
					BUN_OPTIONS: `--preload=${gate}`,
				});
				await Bun.write(go, "");
				expect(await rejection(child.wait())).toBeInstanceOf(AbortError);
				// No event marks "it never wrote", so give an escaped command real time to write before checking.
				await Bun.sleep(100);
				expect(await fs.exists(marker)).toBe(false);
			});
		},
		30_000,
	);

	it.each([
		["the command exits on SIGTERM", false],
		["a hard kill ends the grace period", true],
	] as const)(
		"lets the caller's process exit once the stop is over when %s",
		async (_name, escalate) => {
			// The stop runs in a fresh Bun process with a 10 s grace period; once wait() settled, nothing may keep that
			// process alive. For the hard kill the command ignores SIGTERM, so only the hard kill ends the grace.
			await withTempDir(async dir => {
				const pidFile = path.join(dir, "pid");
				const script = path.join(dir, "stop.ts");
				const onTerm = escalate ? `trap "" TERM` : `trap 'exit 0' TERM`;
				await Bun.write(
					script,
					`import { AbortError, spawn } from ${JSON.stringify(path.join(import.meta.dir, "../src/ptree.ts"))};
const child = spawn(["/bin/sh", "-c", ${JSON.stringify(`${onTerm}; echo $$ > '${pidFile}'; sleep 3600 & wait`)}], { subreaper: true });
const outcome = child.wait().catch(() => {});
while (!(await Bun.file(${JSON.stringify(pidFile)}).text().catch(() => ""))) await Bun.sleep(10);
child.kill(new AbortError(new Error("stop"), ""), 10_000);
${escalate ? `await Bun.sleep(50); child.kill(new AbortError(new Error("stop"), ""), -1);` : ""}
await outcome;
console.log("settled");
`,
				);
				const caller = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
				const reader = caller.stdout.getReader();
				let output = "";
				while (!output.includes("settled")) {
					const chunk = await reader.read();
					if (chunk.done) break;
					output += new TextDecoder().decode(chunk.value);
				}
				const settledAt = Date.now();
				reader.releaseLock();
				expect(output).toContain("settled");
				expect(await caller.exited).toBe(0);
				expect(Date.now() - settledAt).toBeLessThan(3_000);
			});
		},
		60_000,
	);
});
