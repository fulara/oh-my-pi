/**
 * Fura fork: on-demand composer assists for RPC hosts. Each runs one ephemeral side turn on the
 * session's own model and context (so it reads the prompt cache), never enters history, and journals
 * its spend like the TUI's composer prediction.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import promptRevisionPrompt from "../prompts/system/prompt-revision-user.md" with { type: "text" };
import type { AgentViewSession } from "./agent-session-handle";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "./agent-session-types";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	COMPOSER_PREDICTION_USAGE_PURPOSE,
	composerPredictionCapFits,
	parseComposerPredictionReply,
	renderComposerPredictionPrompt,
} from "./composer-prediction";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "./model-usage-journal";
import type { CompletionRecord } from "./session-entries";

/** Usage-ledger purpose for draft revisions, so session totals and `/stats` include them. */
export const PROMPT_REVISION_USAGE_PURPOSE = "prompt-revision";
/** Deadline of one assist side turn. */
export const PROMPT_ASSIST_TIMEOUT_MS = 60_000;

/** Session surface an assist side turn reads. */
export type PromptAssistSession = Pick<
	AgentViewSession,
	| "model"
	| "thinkingLevel"
	| "isStreaming"
	| "isCompacting"
	| "sessionManager"
	| "runEphemeralTurn"
	| "ephemeralMaxTokensPreservesRequest"
>;

/** The session is streaming or compacting; an assist would read a history about to change. */
export class PromptAssistBusyError extends Error {
	constructor() {
		super("Session is busy");
		this.name = "PromptAssistBusyError";
	}
}

/** Journal entry a side turn's usage hangs off: the session file and entry it branched from. */
interface UsageOwner {
	sessionId: string;
	parentId: string | null;
}

/**
 * Up to four likely next user messages, most likely first; empty when the model had no confident guess.
 * Rejects while the session is busy, without a model, or when the turn fails or times out.
 */
export async function predictMessage(session: PromptAssistSession): Promise<string[]> {
	const owner = assistOwner(session);
	// A finished reply is journaled once parsed, so its record says whether it was offered (the TUI
	// restores only offered replies). Attempts that did not finish are journaled as they arrive.
	let pending: AssistantMessage | undefined;
	let offeredReply: string | undefined;
	try {
		const { replyText } = await runAssistTurn(session, "Message prediction", {
			promptText: renderComposerPredictionPrompt(true),
			maxTokens: composerPredictionCapFits(session) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
			onUsage: message => {
				if (pending) recordUsage(session, owner, COMPOSER_PREDICTION_USAGE_PURPOSE, pending, false);
				pending = undefined;
				if (message.stopReason === "stop") pending = message;
				else recordUsage(session, owner, COMPOSER_PREDICTION_USAGE_PURPOSE, message);
			},
		});
		const choices = parseComposerPredictionReply(replyText, true) ?? [];
		if (choices.length > 0) offeredReply = replyText;
		return choices;
	} finally {
		if (pending) {
			recordUsage(
				session,
				owner,
				COMPOSER_PREDICTION_USAGE_PURPOSE,
				pending,
				offeredReply !== undefined,
				offeredReply,
			);
		}
	}
}

/**
 * `draft` rewritten per `instructions` as the user would send it, using the conversation as context.
 * Rejects while the session is busy, without a model, when the turn fails or times out, or on an empty reply.
 */
export async function revisePrompt(session: PromptAssistSession, draft: string, instructions: string): Promise<string> {
	const owner = assistOwner(session);
	const { replyText } = await runAssistTurn(session, "Prompt revision", {
		promptText: prompt.render(promptRevisionPrompt, { draft, instructions }),
		// The reply is a whole message: no dedupe or byte cap, and no output cap that could cut it short.
		dedupeReply: false,
		onUsage: message => recordUsage(session, owner, PROMPT_REVISION_USAGE_PURPOSE, message),
	});
	const text = unwrapRevision(replyText.trim());
	if (!text) throw new Error("Prompt revision returned an empty reply");
	return text;
}

/** A whole reply wrapped in one code fence or one pair of quotes, despite the prompt asking for neither. */
const WRAPPED_REVISION = /^(?:```[^\n]*\n([\s\S]*?)\n```|"([^"]*)"|“([^“”]*)”)$/;

function unwrapRevision(text: string): string {
	const wrapped = WRAPPED_REVISION.exec(text);
	return wrapped ? (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? "").trim() : text;
}

function assistOwner(session: PromptAssistSession): UsageOwner {
	if (session.isStreaming || session.isCompacting) throw new PromptAssistBusyError();
	if (!session.model) throw new Error("No model selected");
	// The journal id: after `/fresh` or with an SDK provider id, `session.sessionId` is the
	// provider-facing id, which the usage ledger rejects.
	return { sessionId: session.sessionManager.getSessionId(), parentId: session.sessionManager.getLeafId() };
}

async function runAssistTurn(
	session: PromptAssistSession,
	label: string,
	options: Omit<EphemeralTurnOptions, "minimizeEffort" | "signal">,
): Promise<EphemeralTurnResult> {
	const deadline = AbortSignal.timeout(PROMPT_ASSIST_TIMEOUT_MS);
	try {
		return await session.runEphemeralTurn({ ...options, minimizeEffort: true, signal: deadline });
	} catch (error) {
		if (deadline.aborted) throw new Error(`${label} timed out after ${PROMPT_ASSIST_TIMEOUT_MS / 1000}s`);
		throw error;
	}
}

/** Journal one billed attempt; a finished prediction records whether it was `offered` and the reply it offered. */
function recordUsage(
	session: PromptAssistSession,
	owner: UsageOwner,
	purpose: string,
	message: AssistantMessage,
	offered?: boolean,
	offeredReply?: string,
): void {
	try {
		// The prompt is a template over the conversation, so only the reply is kept.
		const completion: CompletionRecord = completionRecord(undefined, message);
		if (offered !== undefined) {
			completion.offered = offered;
			if (offeredReply !== undefined && offeredReply.length <= COMPLETION_TEXT_MAX_CHARS) {
				completion.reply = offeredReply;
			}
		}
		session.sessionManager.appendModelUsage(
			{
				purpose,
				api: message.api,
				provider: message.provider,
				model: message.model,
				usage: message.usage,
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
				duration: message.duration,
				ttft: message.ttft,
				conversationReadAt: message.timestamp,
				completion,
			},
			owner,
		);
	} catch (error) {
		logger.debug("Failed to persist prompt assist usage", { purpose, error: String(error) });
	}
}
