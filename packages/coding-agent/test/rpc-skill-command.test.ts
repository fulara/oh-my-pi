import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	dispatchRpcSkillPrompt,
	type RpcSkillCommandSession,
	tryRunRpcSkillCommand,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

type PromptCustomMessage = RpcSkillCommandSession["promptCustomMessage"];

const BODY = "Review the supplied code carefully.";
const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };

let dir: string;
let skillPath: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
	skillPath = path.join(dir, "SKILL.md");
	await Bun.write(skillPath, `---\nname: reviewer\ndescription: Review code\n---\n\n${BODY}\n`);
});

afterEach(async () => {
	await removeWithRetries(dir);
});

/** A session exposing the `reviewer` skill (unless `skills` is given) with `promptCustomMessage`. */
function skillSession(
	promptCustomMessage: PromptCustomMessage,
	skills = [{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" }],
): RpcSkillCommandSession {
	return {
		buildUserSkillPrompt: buildSkillPromptMessage,
		renderUserSkillPrompt: async (skill, input, body) => renderSkillPromptMessage(skill, input, body),
		skillsSettings: { enableSkillCommands: true },
		skills,
		promptCustomMessage,
	} as RpcSkillCommandSession;
}

/** Records every dispatched message and its options, admitting each prompt. */
function recordingSession() {
	const promptCustomMessage = mock<PromptCustomMessage>(async (_message, options) => {
		options?.onPromptAdmitted?.();
		return true;
	});
	return { session: skillSession(promptCustomMessage), calls: promptCustomMessage.mock.calls };
}

describe("tryRunRpcSkillCommand", () => {
	test.each([
		{ behavior: undefined, expected: "steer" },
		{ behavior: "followUp" as const, expected: "followUp" },
	])("dispatches a registered /skill command as a skill prompt ($expected)", async ({ behavior, expected }) => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, "/skill:reviewer focus on risks", behavior)).toEqual({
			agentInvoked: true,
		});
		const [[message, options]] = calls;
		expect(message).toMatchObject({ customType: SKILL_PROMPT_MESSAGE_TYPE, display: true, attribution: "user" });
		for (const part of [BODY, `[Skill directory: ${dir}]`, "focus on risks"]) expect(message.content).toContain(part);
		expect(options).toMatchObject({ streamingBehavior: expected, queueChipText: "/skill:reviewer focus on risks" });
	});

	test("preserves attached images in skill prompt messages", async () => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, "/skill:reviewer inspect screenshot", "steer", [image])).toEqual({
			agentInvoked: true,
		});
		expect(calls[0]?.[0].content).toEqual([{ type: "text", text: expect.stringContaining(BODY) }, image]);
	});

	test.each([
		{ label: "unknown skill commands", text: "/skill:missing" },
		{ label: "builtin slash-command arguments that mention registered skills", text: "/compact /skill:reviewer" },
	])("leaves $label to normal prompt handling", async ({ text }) => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, text)).toBe(false);
		expect(calls).toHaveLength(0);
	});
});

async function settleUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("condition not met while settling");
		await Bun.sleep(1);
	}
}

describe("dispatchRpcSkillPrompt", () => {
	/** Dispatch `message` for an idle session; prompt-result frames land in `frames`. */
	function dispatch(
		session: RpcSkillCommandSession,
		options: {
			message?: string;
			frames?: object[];
			onError?: (error: Error) => void;
			images?: (typeof image)[];
			isCurrent?: () => boolean;
		} = {},
	) {
		const results = new RpcPromptResults(
			{ isRunActive: false, isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0 },
			frame => options.frames?.push(frame),
		);
		return dispatchRpcSkillPrompt({
			ticket: results.begin("cmd"),
			results,
			session,
			message: options.message ?? "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: options.onError ?? (() => {}),
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			images: options.images,
			isCurrent: options.isCurrent,
		});
	}

	test("answers the prompt command once admitted, before the skill dispatch completes", async () => {
		// With the gate closed, awaiting the rest of the pipeline (usage preflight, compaction,
		// provider calls) would hang; the answer only waits for admission.
		const dispatchGate = Promise.withResolvers<void>();
		let calls = 0;
		const result = await dispatch(
			skillSession(async (_message, options) => {
				calls += 1;
				options?.onPromptAdmitted?.();
				await dispatchGate.promise;
				return true;
			}),
		);
		expect(result).toEqual({ agentInvoked: true });
		dispatchGate.resolve();
		await settleUntil(() => calls === 1);
	});

	test("does not answer before admission, unlike the pre-fix immediate ack", async () => {
		const admissionGate = Promise.withResolvers<void>();
		const called = Promise.withResolvers<void>();
		let settled = false;
		const resultPromise = dispatch(
			skillSession(async (_message, options) => {
				called.resolve();
				await admissionGate.promise;
				options?.onPromptAdmitted?.();
				return true;
			}),
		);
		void resultPromise.then(() => {
			settled = true;
		});
		// Past the real SKILL.md read, flush microtasks: only admission can release the answer.
		await called.promise;
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(settled).toBe(false);
		admissionGate.resolve();
		expect(await resultPromise).toEqual({ agentInvoked: true });
	});

	test("does not dispatch after a submission is cancelled during skill argument authorization", async () => {
		const { session, calls } = recordingSession();
		const rendering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const render = session.renderUserSkillPrompt;
		session.renderUserSkillPrompt = async (skill, input, body) => {
			rendering.resolve();
			await release.promise;
			return render(skill, input, body);
		};
		let current = true;
		const response = dispatch(session, { isCurrent: () => current });
		await rendering.promise;
		current = false;
		release.resolve();

		expect(await response).toBe("cancelled");
		expect(calls).toHaveLength(0);
	});

	test("returns null for non-skill messages", async () => {
		expect(await dispatch(recordingSession().session, { message: "just a normal prompt" })).toBeNull();
	});

	test("a late dispatch failure surfaces through onError, not the answer", async () => {
		const errors: Error[] = [];
		const session = skillSession(async () => {
			throw new Error("dispatch pipeline exploded");
		});
		await dispatch(session, { onError: error => errors.push(error) });
		await settleUntil(() => errors.length === 1);
		expect(errors.map(error => error.message)).toEqual(["dispatch pipeline exploded"]);
	});

	test("rejects before answering when the skill file cannot be read", async () => {
		await fs.rm(skillPath);
		const { session, calls } = recordingSession();
		await expect(dispatch(session)).rejects.toThrow();
		expect(calls).toHaveLength(0);
	});

	test("emits a non-invoked completion frame when the dispatch bails before the turn starts", async () => {
		// The abort-overtakes-preflight race: promptCustomMessage bails before agent.prompt(),
		// so no agent_end is ever emitted.
		const frames: object[] = [];
		expect(
			await dispatch(
				skillSession(async () => false),
				{ frames },
			),
		).toEqual({ agentInvoked: true });
		await settleUntil(() => frames.length === 1);
		expect(frames).toEqual([
			{ type: "prompt_result", id: "cmd", agentInvoked: false, status: "completed", sessionSettled: true },
		]);
	});

	test("forwards attached images to promptCustomMessage", async () => {
		const { session, calls } = recordingSession();
		expect(await dispatch(session, { images: [image] })).toEqual({ agentInvoked: true });
		expect(calls[0]?.[0].content).toEqual([{ type: "text", text: expect.stringContaining(BODY) }, image]);
	});
	test("persists exact client identities for consumed embedded skill prompts and duplicate queued skills", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-identity-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const images = await Promise.all([
			attachmentImage(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
			),
			attachmentImage(RED_PNG_BASE64),
		]);
		const skill = {
			name: "reviewer",
			description: "Review code",
			filePath: skillPath,
			baseDir: dir,
			source: "project",
		};
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({
			responses: [{ content: ["Initial answer"] }, { content: ["Queued work consumed"] }],
		});
		const sessionManager = SessionManager.create(dir, path.join(dir, "sessions"));
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
				convertToLlm,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
			skills: [skill],
			skillsSettings: { enableSkillCommands: true },
		});
		session.setSteeringMode("all");
		session.setFollowUpMode("all");
		const consumed: CustomMessage<SkillPromptDetails>[] = [];
		const errors: Error[] = [];
		session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === SKILL_PROMPT_MESSAGE_TYPE
			) {
				consumed.push(structuredClone(event.message) as CustomMessage<SkillPromptDetails>);
			}
		});
		const results = new RpcPromptResults(session, () => {});
		session.subscribe(event => results.observe(event));
		const dispatch = (clientMessageId: string, streamingBehavior: "steer" | "followUp") =>
			dispatchRpcSkillPrompt({
				ticket: results.begin(`rpc-${clientMessageId}`),
				clientMessageId,
				session,
				message: "fix this /skill:reviewer",
				images,
				streamingBehavior,
				results,
				onError: error => errors.push(error),
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			});
		const prebuilt = await buildSkillPromptMessage(skill, { args: "fix this" }, "user");
		prebuilt.details.clientMessageId = "untrusted-source-id";
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
			try {
				await dispatch("client-steer", "steer");
				// ACK is not queue admission: images normalize asynchronously.
				await settleUntil(() =>
					session.agent
						.peekSteeringQueue()
						.some(message => message.role === "custom" && message.customType === SKILL_PROMPT_MESSAGE_TYPE),
				);
				await dispatch("client-follow-up", "followUp");
				// Source/prebuilt metadata cannot override runtime correlation or
				// claim an identity when the caller supplied none.
				await runRpcSkillCommand(
					session,
					{ skill, args: "fix this", queueChipText: `/skill:${skill.name} fix this` },
					"steer",
					prebuilt,
					undefined,
					undefined,
					"runtime-id",
				);
				await runRpcSkillCommand(
					session,
					{ skill, args: "fix this", queueChipText: `/skill:${skill.name} fix this` },
					"steer",
					prebuilt,
				);
			} finally {
				clock.mockRestore();
			}
			// The RPC acknowledgement precedes async queue preparation. Wait for
			// that preparation, while keeping the loop blocked before consumption.
			await settleUntil(
				() =>
					[...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()].filter(
						message => message.role === "custom" && message.customType === SKILL_PROMPT_MESSAGE_TYPE,
					).length === 4,
			);
			expect(consumed.map(message => message.details?.clientMessageId)).toEqual(["client-root"]);
		});
		try {
			await dispatch("client-root", "steer");
			await settleUntil(() => consumed.length === 5 || errors.length > 0);
			await session.waitForIdle();
			await session.dispose();
			expect(errors).toEqual([]);
			const expectedIds = ["client-root", "client-steer", "runtime-id", undefined, "client-follow-up"];
			expect(consumed.map(message => message.details?.clientMessageId)).toEqual(expectedIds);
			for (const message of consumed.filter(message =>
				["client-root", "client-steer", "client-follow-up"].includes(message.details?.clientMessageId ?? ""),
			)) {
				expect(Array.isArray(message.content)).toBe(true);
				if (typeof message.content === "string") throw new Error("RPC skill dropped image attachments");
				expect(message.content.filter(block => block.type === "image")).toEqual(images);
				expect(message.content[0]?.type).toBe("text");
			}
			const firstUserMessage = mock.calls[0]?.context.messages.find(message => message.role === "user");
			if (!firstUserMessage || typeof firstUserMessage.content === "string") {
				throw new Error("Provider request omitted the skill image content");
			}
			expect(firstUserMessage.content.filter(block => block.type === "image")).toEqual(images);
			for (const message of consumed) {
				expect(message.display).toBe(true);
				expect(message.attribution).toBe("user");
				expect(message.details?.args).toBe("fix this");
				expect(message.content).not.toContain("untrusted-source-id");
			}
			const steer = consumed.find(message => message.details?.clientMessageId === "client-steer")!;
			const followUp = consumed.find(message => message.details?.clientMessageId === "client-follow-up")!;
			expect(steer.timestamp).toBe(followUp.timestamp);
			expect(steer.content).toEqual(followUp.content);
			for (const call of mock.calls) {
				const providerContent = JSON.stringify(call.context.messages.map(message => message.content));
				for (const id of [...expectedIds, "untrusted-source-id"]) {
					if (id !== undefined) expect(providerContent).not.toContain(id);
				}
			}
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			const reopened = await SessionManager.open(sessionFile);
			try {
				const entries = reopened
					.getBranch()
					.flatMap(entry =>
						entry.type === "custom_message" && entry.customType === SKILL_PROMPT_MESSAGE_TYPE ? [entry] : [],
					);
				expect(entries.map(entry => (entry.details as SkillPromptDetails).clientMessageId)).toEqual(expectedIds);
				expect(entries.map(entry => entry.content)).toEqual(consumed.map(message => message.content));
			} finally {
				await reopened.close();
			}
		} finally {
			await session.dispose();
			authStorage.close();
			await removeWithRetries(dir);
		}
	});
});

describe("RPC skill attachment reads after idle", () => {
	let dir: string;
	let session: AgentSession;
	let authStorage: AuthStorage;
	let mock: MockModel;
	let readTool: ReadTool;
	let red: ImageContent;
	let blue: ImageContent;
	let errors: Error[];
	let results: RpcPromptResults;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-attachments-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review images\n---\n\nInspect the supplied images.\n",
		);
		[red, blue] = await Promise.all([attachmentImage(RED_PNG_BASE64), attachmentImage(BLUE_PNG_BASE64)]);
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		mock = createMockModel({ handler: { content: ["Done"] } });
		errors = [];
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"images.autoResize": false,
			"images.describeForTextModels": false,
		});
		const sessionManager = SessionManager.create(dir, path.join(dir, "sessions"));
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
				convertToLlm,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
			skills: [
				{ name: "reviewer", description: "Review images", filePath: skillPath, baseDir: dir, source: "project" },
			],
			skillsSettings: { enableSkillCommands: true },
		});
		results = new RpcPromptResults(session, () => {});
		session.subscribe(event => results.observe(event));
		readTool = new ReadTool({
			cwd: dir,
			hasUI: false,
			settings,
			sessionManager,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModel: () => model,
			getImageAttachments: () => session.getImageAttachments(),
		});
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		await removeWithRetries(dir);
	});

	async function dispatch(images?: ImageContent[]): Promise<void> {
		const previousCalls = mock.calls.length;
		expect(
			await dispatchRpcSkillPrompt({
				ticket: results.begin(`attachment-${previousCalls}`),
				session,
				message: "/skill:reviewer inspect",
				images,
				streamingBehavior: undefined,
				results,
				onError: error => errors.push(error),
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			}),
		).toEqual({ agentInvoked: true });
		// The RPC acknowledgement precedes dispatch. Do not mistake it for idle.
		await settleUntil(() => mock.calls.length > previousCalls || errors.length > 0);
		await session.waitForIdle();
		expect(errors).toEqual([]);
	}

	function expectLatestProviderImages(expected: ImageContent[]): void {
		const call = mock.calls.at(-1);
		if (!call) throw new Error("Expected a controlled provider call");
		const imageGroups = call.context.messages.flatMap(message => {
			if (!Array.isArray(message.content)) return [];
			const images = message.content.filter(block => block.type === "image");
			return images.length > 0 ? [images] : [];
		});
		expect(imageGroups.at(-1) ?? []).toEqual(expected);
	}

	async function expectAttachmentReads(expected: ImageContent[]): Promise<void> {
		await session.waitForIdle();
		for (const [index, image] of expected.entries()) {
			const result = await readTool.execute(`read-${index}`, { path: `attachment://${index + 1}` });
			expect(result.content.filter(block => block.type === "image")).toEqual([image]);
		}
		await expect(
			readTool.execute("read-unavailable", { path: `attachment://${expected.length + 1}` }),
		).rejects.toThrow("Could not resolve image attachment");
	}

	test("reads a fresh BLUE RPC skill image after idle", async () => {
		await dispatch([blue]);
		expectLatestProviderImages([blue]);
		await expectAttachmentReads([blue]);
	});

	test("reads BLUE from the latest skill instead of an older ordinary RED image", async () => {
		await session.prompt("Inspect red", { images: [red] });
		await session.waitForIdle();
		expectLatestProviderImages([red]);
		await expectAttachmentReads([red]);
		await dispatch([blue]);
		expectLatestProviderImages([blue]);
		await expectAttachmentReads([blue]);
	});

	test.each(["user", "developer"] as const)("preserves ordinary %s image attachments", async role => {
		await dispatch([blue]);
		await session.prompt("Inspect red", { images: [red], synthetic: role === "developer" });
		await session.waitForIdle();
		expectLatestProviderImages([red]);
		await expectAttachmentReads([red]);
	});

	test("preserves multiple skill image order across later text-only prompts", async () => {
		await dispatch([blue, red]);
		expectLatestProviderImages([blue, red]);
		await expectAttachmentReads([blue, red]);
		await dispatch();
		await session.prompt("Continue without another image");
		await session.waitForIdle();
		expectLatestProviderImages([blue, red]);
		await expectAttachmentReads([blue, red]);
	});

	test.each([
		{ name: "hidden user skill", customType: SKILL_PROMPT_MESSAGE_TYPE, display: false, attribution: "user" },
		{ name: "autoload skill", customType: SKILL_PROMPT_MESSAGE_TYPE, display: false, attribution: "agent" },
		{ name: "visible agent skill", customType: SKILL_PROMPT_MESSAGE_TYPE, display: true, attribution: "agent" },
		{ name: "unattributed skill", customType: SKILL_PROMPT_MESSAGE_TYPE, display: true, attribution: undefined },
		{ name: "unrelated visible custom", customType: "test-injection", display: true, attribution: "user" },
	] as const)("excludes $name images from attachment reads", async ({ name: _name, ...message }) => {
		const injection = {
			...message,
			content: [{ type: "text" as const, text: "/skill:reviewer inspect this image" }, red],
		};
		await session.promptCustomMessage(injection);
		await session.waitForIdle();
		// These images may reach provider context, but are not user attachments.
		expectLatestProviderImages([red]);
		await expectAttachmentReads([]);
		await dispatch([blue]);
		await session.promptCustomMessage(injection);
		await session.waitForIdle();
		expectLatestProviderImages([red]);
		await expectAttachmentReads([blue]);
	});
});
