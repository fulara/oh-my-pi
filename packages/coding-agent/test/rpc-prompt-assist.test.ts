// Fura fork: on-demand composer assists (`predict_message`, `revise_prompt`).
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { RpcClient, RpcCommandError } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { EphemeralTurnOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { COMPOSER_PREDICTION_USAGE_PURPOSE } from "@oh-my-pi/pi-coding-agent/session/composer-prediction";
import {
	PROMPT_REVISION_USAGE_PURPOSE,
	PromptAssistBusyError,
	type PromptAssistSession,
	predictMessage,
	revisePrompt,
} from "@oh-my-pi/pi-coding-agent/session/prompt-assist";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

const MODEL = { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" } as Model;

function billed(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	const message = createAssistantMessage(text);
	message.usage.input = 10;
	message.usage.output = 5;
	message.usage.totalTokens = 15;
	message.stopReason = stopReason;
	return message;
}

interface HarnessOptions {
	streaming?: boolean;
	compacting?: boolean;
	model?: Model;
	/** The side turn's reply text; a function may reject instead. */
	reply?: string | ((options: EphemeralTurnOptions) => Promise<string>);
}

function harness(options: HarnessOptions = {}) {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "fix the retry bug", timestamp: 1 } as Message);
	sessionManager.appendMessage(createAssistantMessage("Fixed; the retry now keeps the lock."));
	const leafId = sessionManager.getLeafId();
	const messagesBefore = sessionManager.buildSessionContext().messages;
	const turns: EphemeralTurnOptions[] = [];
	const session = {
		model: "model" in options ? options.model : MODEL,
		thinkingLevel: undefined,
		isStreaming: options.streaming ?? false,
		isCompacting: options.compacting ?? false,
		sessionManager,
		ephemeralMaxTokensPreservesRequest: () => true,
		async runEphemeralTurn(turn: EphemeralTurnOptions) {
			turns.push(turn);
			const reply = options.reply ?? "";
			const replyText = typeof reply === "string" ? reply : await reply(turn);
			const assistantMessage = billed(replyText);
			turn.onUsage?.(assistantMessage);
			return { replyText, assistantMessage };
		},
	} as unknown as PromptAssistSession;
	return {
		session,
		turns,
		leafId,
		messagesBefore,
		messages: () => sessionManager.buildSessionContext().messages,
		usage: () => sessionManager.getEntries().filter(entry => entry.type === "model_usage"),
	};
}

describe("predictMessage", () => {
	test("returns distinct alternatives, journals usage, and leaves history alone", async () => {
		const h = harness({ reply: "run the tests\n- ship it\nRun the tests!\n" });
		expect(await predictMessage(h.session)).toEqual(["run the tests", "ship it"]);
		expect(h.turns).toHaveLength(1);
		expect(h.turns[0]!.promptText).toContain("<composer-prediction>");
		expect(h.turns[0]!.minimizeEffort).toBe(true);
		expect(h.turns[0]!.signal).toBeInstanceOf(AbortSignal);
		expect(h.messages()).toEqual(h.messagesBefore);
		expect(h.usage()).toMatchObject([
			{
				purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
				parentId: h.leafId,
				stopReason: "stop",
				usage: { totalTokens: 15 },
				// Without it the session forgets that this turn kept the prompt cache warm.
				conversationReadAt: expect.any(Number),
				completion: { offered: true, reply: "run the tests\n- ship it\nRun the tests!\n" },
			},
		]);
	});

	test("returns no choices when the model declines", async () => {
		const h = harness({ reply: "NO_PREDICTION" });
		expect(await predictMessage(h.session)).toEqual([]);
		expect(h.usage()).toMatchObject([{ purpose: COMPOSER_PREDICTION_USAGE_PURPOSE, completion: { offered: false } }]);
	});

	test("rejects a failed turn and still journals its billed attempt", async () => {
		const h = harness({
			reply: async turn => {
				turn.onUsage?.(billed("", "error"));
				throw new Error("provider exploded");
			},
		});
		expect(await rejectionOf(predictMessage(h.session))).toMatchObject({ message: "provider exploded" });
		expect(h.usage()).toMatchObject([{ purpose: COMPOSER_PREDICTION_USAGE_PURPOSE, stopReason: "error" }]);
	});
});

describe("revisePrompt", () => {
	test("returns the trimmed revision of the embedded draft and journals usage", async () => {
		const h = harness({ reply: "\n  Fix the retry so it keeps the lock.\nThen rerun the suite.  \n" });
		expect(await revisePrompt(h.session, "fix retry thing", "mention the lock")).toBe(
			"Fix the retry so it keeps the lock.\nThen rerun the suite.",
		);
		const prompt = h.turns[0]!.promptText;
		expect(prompt).toContain("<draft>\nfix retry thing\n</draft>");
		expect(prompt).toContain("<instructions>\nmention the lock\n</instructions>");
		expect(h.turns[0]!.dedupeReply).toBe(false);
		expect(h.messages()).toEqual(h.messagesBefore);
		expect(h.usage()).toMatchObject([
			{ purpose: PROMPT_REVISION_USAGE_PURPOSE, parentId: h.leafId, conversationReadAt: expect.any(Number) },
		]);
	});

	test.each([
		["a code fence", "```text\nFix the lock.\nRerun it.\n```", "Fix the lock.\nRerun it."],
		["quotes", '"Fix the lock."', "Fix the lock."],
		["inner quotes only", '"a" and "b"', '"a" and "b"'],
	])("unwraps a reply wrapped in %s", async (_label, reply, expected) => {
		const h = harness({ reply });
		expect(await revisePrompt(h.session, "draft", "shorter")).toBe(expected);
	});

	test("rejects an empty reply", async () => {
		const h = harness({ reply: "  \n " });
		expect(await rejectionOf(revisePrompt(h.session, "draft", "shorter"))).toMatchObject({
			message: "Prompt revision returned an empty reply",
		});
	});
});

describe("busy and model-less sessions", () => {
	test.each([
		["streaming", { streaming: true }],
		["compacting", { compacting: true }],
	] as const)("rejects while %s without running a turn", async (_label, options) => {
		const h = harness({ ...options, reply: "ok" });
		expect(await rejectionOf(predictMessage(h.session))).toBeInstanceOf(PromptAssistBusyError);
		expect(await rejectionOf(revisePrompt(h.session, "draft", "shorter"))).toMatchObject({
			message: "Session is busy",
		});
		expect(h.turns).toHaveLength(0);
		expect(h.usage()).toHaveLength(0);
	});

	test("rejects without a model", async () => {
		const h = harness({ model: undefined, reply: "ok" });
		expect(await rejectionOf(predictMessage(h.session))).toMatchObject({ message: "No model selected" });
		expect(h.turns).toHaveLength(0);
	});
});

describe("RPC predict_message / revise_prompt", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	test("answers through the RPC wire and rejects while a turn streams", async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-prompt-assist-"));
		// The /btw fixture scripts `runEphemeralTurn`: any prompt without "slow"/"fail" gets one
		// fixed answer, and a main prompt containing "slow main" streams until stopped.
		const rpc = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "btw-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		client = rpc;
		await rpc.start();

		expect(await rpc.predictMessage()).toEqual(["Answer with 0 context messages."]);
		expect(await rpc.revisePrompt("tidy this", "shorter")).toBe("Answer with 0 context messages.");
		expect(await rejectionOf(rpc.revisePrompt("fail please", "shorter"))).toMatchObject({
			command: "revise_prompt",
			message: "provider exploded",
		});

		await rpc.prompt("slow main turn");
		const busy = await rejectionOf(rpc.predictMessage());
		expect(busy).toBeInstanceOf(RpcCommandError);
		expect(busy).toMatchObject({ command: "predict_message", code: "session_busy", message: "Session is busy" });
	}, 30_000);
});
