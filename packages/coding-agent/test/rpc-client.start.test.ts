import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("RpcClient.start", () => {
	// Fura fork: resuming through a cwd alias is not a project switch and never touches repo snapshot refs.
	test("starts and switches legacy sessions through cwd aliases without capturing or deleting repository snapshots", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-no-repo-snapshots-"));
		const repoDir = path.join(root, "repo");
		const cwd = path.join(root, "repo-alias");
		const sessionDir = path.join(root, "sessions");
		let client: RpcClient | undefined;
		try {
			await fs.mkdir(repoDir);
			// Keep this alias in the persisted header; the child process starts at
			// the physical cwd, which must not count as a cross-project switch.
			await fs.symlink(repoDir, cwd, "junction");
			const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
			git("init", "--quiet");
			git("config", "user.name", "RPC test");
			git("config", "user.email", "rpc-test@example.invalid");
			await fs.writeFile(path.join(cwd, "tracked.txt"), "base\n");
			git("add", "tracked.txt");
			git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "base");
			const commit = git("rev-parse", "HEAD");
			const ref = "refs/omp/diff-snapshots/legacy";
			git("update-ref", ref, commit);
			await fs.writeFile(path.join(cwd, "tracked.txt"), "staged\n");
			git("add", "tracked.txt");
			await fs.writeFile(path.join(cwd, "tracked.txt"), "unstaged\n");
			await fs.writeFile(path.join(cwd, "untracked.txt"), "untracked\n");

			const legacy = SessionManager.create(cwd, sessionDir);
			legacy.appendMessage({ role: "user", content: "Legacy conversation", timestamp: Date.now() });
			const entryId = legacy.appendCustomEntry("repo-diff-snapshot", {
				version: 1,
				commit,
				createdAt: new Date().toISOString(),
				headCommit: commit,
				kind: "session-start",
				label: "session-start",
				ref,
				repoRoot: cwd,
				tree: git("rev-parse", "HEAD^{tree}"),
			});
			await legacy.ensureOnDisk();
			await legacy.close();
			const legacyPath = legacy.getSessionFile()!;
			const legacyBytes = await fs.readFile(legacyPath, "utf8");
			const refsBefore = git("for-each-ref", "--format=%(refname) %(objectname)");
			const indexBefore = await fs.readFile(path.join(cwd, ".git", "index"));
			const objectsBefore = git("count-objects", "-v");
			const headBefore = await fs.readFile(path.join(cwd, ".git", "HEAD"), "utf8");

			client = new RpcClient({
				command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
				cwd,
				sessionDir,
				env: { PI_CODING_AGENT_DIR: path.join(root, "config"), PI_NO_TITLE: "1" },
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				args: ["--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--no-tools"],
			});
			await client.start();
			expect(await client.newSession()).toEqual({ cancelled: false });
			expect(await client.switchSession({ sessionPath: legacyPath })).toEqual({ cancelled: false });
			expect(await client.getMessages()).toContainEqual(
				expect.objectContaining({ role: "user", content: "Legacy conversation" }),
			);
			expect(parseSessionEntries(await fs.readFile(legacyPath, "utf8"))).toContainEqual(
				expect.objectContaining({ type: "custom", id: entryId, customType: "repo-diff-snapshot" }),
			);
			// Upstream appends a session_activation entry on switch; everything before it is untouched.
			const legacyAfter = await fs.readFile(legacyPath, "utf8");
			expect(legacyAfter.startsWith(legacyBytes)).toBe(true);
			expect(
				parseSessionEntries(legacyAfter.slice(legacyBytes.length)).every(
					entry => entry.type === "custom" && entry.customType === "session_activation",
				),
			).toBe(true);
			expect(git("for-each-ref", "--format=%(refname) %(objectname)")).toBe(refsBefore);
			expect(await fs.readFile(path.join(cwd, ".git", "index"))).toEqual(indexBefore);
			expect(git("count-objects", "-v")).toBe(objectsBefore);
			expect(await fs.readFile(path.join(cwd, ".git", "HEAD"), "utf8")).toBe(headBefore);
			expect(await fs.readFile(path.join(cwd, "tracked.txt"), "utf8")).toBe("unstaged\n");
			expect(await fs.readFile(path.join(cwd, "untracked.txt"), "utf8")).toBe("untracked\n");
		} finally {
			await client?.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("rejects when RPC process exits immediately", async () => {
		// Fura fork: a private HOME, agent dir, and cwd keep the developer's config and project out of the child.
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-invalid-provider-"));
		try {
			using client = new RpcClient({
				command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
				cwd: root,
				sessionDir: path.join(root, "sessions"),
				provider: "__missing_provider__",
				model: "claude-sonnet-4-5",
				env: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, "config"), PI_NO_TITLE: "1" },
				args: ["--no-extensions", "--no-skills", "--no-rules", "--no-lsp", "--no-tools"],
			});

			await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	test("launcher builder receives the complete agent argv", async () => {
		let received: string[] | undefined;
		using client = new RpcClient({
			command: args => {
				received = args;
				return [process.execPath, "--eval", "process.exit(1)"];
			},
			provider: "openrouter",
			model: "example/model",
			args: ["--no-session"],
		});

		await expect(client.start()).rejects.toThrow(/exited with code 1/);
		expect(received).toEqual([
			"--mode",
			"rpc",
			"--provider",
			"openrouter",
			"--model",
			"example/model",
			"--no-session",
		]);
	});
});

function fakeAgent(overrides: Partial<RpcAgentProcess> = {}) {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let stdout!: ReadableStreamDefaultController<Uint8Array>;
	const written: string[] = [];
	const emit = (frame: object) => stdout.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: { write: (data: string) => written.push(data) },
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				stdout = controller;
				emit({ type: "ready" });
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
		...overrides,
	};
	const client = new RpcClient({ spawn: () => proc });
	return { client, emit, written, exited: exited.promise };
}

async function nextTurn() {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

async function withoutUnhandled(run: () => Promise<void>) {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
		await nextTurn();
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

describe("RpcClient stdin failures", () => {
	test.each(["flush", "kill"] as const)("stops after a broken pipe even if %s throws", async failure => {
		const stdin = {
			write: () => Promise.reject(new Error("EPIPE")),
			flush: () => {
				if (failure === "flush") throw new Error("flush failed");
			},
		};
		const agent = fakeAgent(
			failure === "flush"
				? { stdin }
				: {
						stdin,
						kill: () => {
							throw new Error("kill failed");
						},
					},
		);
		using client = agent.client;
		await client.start();
		await withoutUnhandled(async () => {
			await expect(client.getState()).rejects.toThrow(failure === "flush" ? "flush failed" : "EPIPE");
			if (failure === "flush") expect(await agent.exited).toBe(0);
			await expect(client.getState()).rejects.toThrow("Client not started");
		});
	});

	test("rejects a non-serializable command without killing a healthy agent", async () => {
		let killed = false;
		const done = Promise.withResolvers<number>();
		const agent = fakeAgent({
			exited: done.promise,
			kill: () => {
				killed = true;
				done.resolve(0);
			},
		});
		using client = agent.client;
		await client.start();
		await expect(client.goal("create", { tokenBudget: 1n as unknown as number })).rejects.toThrow(TypeError);
		expect(killed).toBe(false);
	});

	test("drops a manual login code that arrives after the client stopped", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const code = Promise.withResolvers<string>();
		const prompted = Promise.withResolvers<void>();
		const login = client.login("test-provider", {
			onManualCodeInput: () => {
				prompted.resolve();
				return code.promise;
			},
		});
		agent.emit({ type: "extension_ui_request", id: "ui_1", method: "input", title: "Paste code" });
		await prompted.promise;
		await withoutUnhandled(async () => {
			await client.stop();
			await expect(login).rejects.toThrow("Client stopped");
			const writesBefore = agent.written.length;
			code.resolve("pasted-code");
			await nextTurn();
			expect(agent.written.length).toBe(writesBefore);
		});
	});

	test("does not route a concurrent secret extension prompt to the login callback", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const manualPrompts: string[] = [];
		const login = client.login("test-provider", {
			onManualCodeInput: ({ title }) => {
				manualPrompts.push(title);
				return "oauth-code";
			},
		});
		const input = { type: "extension_ui_request", method: "input" };
		agent.emit({ ...input, id: "ui_secret", title: "Enter API key", secret: true });
		agent.emit({ ...input, id: "ui_oauth", title: "Paste authorization code" });
		await nextTurn();
		expect(manualPrompts).toEqual(["Paste authorization code"]);
		const responses = agent.written
			.map(line => JSON.parse(line))
			.filter(frame => frame.type === "extension_ui_response");
		expect(responses).toEqual([{ type: "extension_ui_response", id: "ui_oauth", value: "oauth-code" }]);
		await client.stop();
		await expect(login).rejects.toThrow("Client stopped");
	});
});
