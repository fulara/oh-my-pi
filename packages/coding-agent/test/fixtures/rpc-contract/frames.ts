import type { AgentEvent, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import type {
	RpcAvailableCommandsUpdateFrame,
	RpcAvailableSlashCommand,
	RpcBtwDeltaFrame,
	RpcBtwHistoryRecord,
	RpcBtwRecordFrame,
	RpcChunkFrame,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcHostJobCancelFrame,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcPromptResultFrame,
	RpcReadyFrame,
	RpcResponse,
	RpcSessionState,
} from "../../../src/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "../../../src/session/agent-session-events";

type RpcContractFrame =
	| RpcReadyFrame
	| RpcChunkFrame
	| RpcCommand
	| RpcResponse
	| RpcAvailableCommandsUpdateFrame
	| RpcPromptResultFrame
	| RpcBtwRecordFrame
	| RpcBtwDeltaFrame
	| Extract<AgentSessionEvent, { type: "goal_updated" | "session_skills_updated" }>
	| AgentEvent
	| RpcExtensionUIRequest
	| RpcHostToolCallRequest
	| RpcHostToolCancelRequest
	| RpcHostToolResult
	| RpcHostJobCancelFrame
	| RpcHostToolUpdate
	| RpcHostUriRequest
	| RpcHostUriCancelRequest
	| RpcHostUriResult
	| RpcRuntimeUpdateFixtureFrame;

type RpcRuntimeUpdateFixtureFrame =
	| { type: "command_output"; text: string }
	| {
			type: "session_info_update";
			title: RpcSessionState["sessionName"];
			sessionId: RpcSessionState["sessionId"];
	  }
	| {
			type: "config_update";
			model: RpcSessionState["model"];
			thinkingLevel: RpcSessionState["thinkingLevel"];
	  };

export type RpcContractFixture = {
	name: string;
	category: "command" | "lifecycle" | "response" | "event" | "extension" | "host-tool" | "host-uri";
	frame: RpcContractFrame;
};

const usage = {
	input: 120,
	output: 45,
	cacheRead: 10,
	cacheWrite: 5,
	totalTokens: 180,
	cost: {
		input: 0.00036,
		output: 0.000675,
		reasoning: 0,
		cacheRead: 0.00003,
		cacheWrite: 0.000075,
		total: 0.00114,
	},
};

const btwRecordId = "btw-record-1";
const btwInject = "Keep the lock around the retry.";
const btwFirstTurn = {
	id: btwRecordId,
	leafId: "entry-leaf-1",
	question: "Why is the agent changing this interface?",
	answer: "The old shape cannot represent the new state.",
	status: "complete",
	createdAt: 1_767_225_600_000,
	updatedAt: 1_767_225_605_000,
} satisfies RpcBtwHistoryRecord;
/** A follow-up running in an existing topic: the latest turn is the follow-up. */
const btwRunningRecord = {
	...btwFirstTurn,
	followUps: [
		{
			question: "Should the retry keep the lock?",
			answer: "",
			status: "running",
			createdAt: 1_767_225_610_000,
			updatedAt: 1_767_225_610_000,
		},
	],
} satisfies RpcBtwHistoryRecord;
const btwCompletedRecord = {
	...btwFirstTurn,
	updatedAt: 1_767_225_615_000,
	followUps: [
		{
			question: "Should the retry keep the lock?",
			answer: `Yes, keep the lock.\n\n<inject>\n${btwInject}\n</inject>`,
			status: "complete",
			createdAt: 1_767_225_610_000,
			updatedAt: 1_767_225_615_000,
		},
	],
} satisfies RpcBtwHistoryRecord;

const model = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: null,
	maxTokens: null,
	thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.High },
	// `Model` is a complex, upstream-owned catalog type; this representative fixture
	// is cast rather than fully constructed so it stays stable across upstream Model changes.
} as unknown as NonNullable<Extract<RpcResponse, { command: "get_state"; success: true }>["data"]["model"]>;

const goalMode = {
	enabled: true,
	mode: "active",
	goal: {
		id: "goal-1",
		objective: "Ship goal-mode projection",
		status: "active",
		tokenBudget: 50000,
		tokensUsed: 1200,
		timeUsedSeconds: 90,
		createdAt: 1770000000000,
		updatedAt: 1770000009000,
	},
} satisfies NonNullable<RpcSessionState["goal"]>;

const readToolResult = {
	content: [{ type: "text", text: "fn main() {}" }],
	details: { path: "src/main.rs" },
} satisfies AgentToolResult<{ path: string }>;

const assistantTextMessage = {
	role: "assistant",
	content: [{ type: "text", text: "Hello from OMP RPC." }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage,
	stopReason: "stop",
	timestamp: 1770000000000,
} satisfies Extract<AgentEvent, { type: "message_end" }>["message"];

const assistantThinkingMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Reasoning summary", thinkingSignature: "sig-1" },
		{ type: "redactedThinking", data: "encrypted-redacted-thinking" },
		{ type: "text", text: "Final answer." },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage,
	stopReason: "stop",
	timestamp: 1770000001000,
} satisfies Extract<AgentEvent, { type: "message_end" }>["message"];

const userMessage = {
	role: "user",
	content: [{ type: "text", text: "Please inspect the repo." }],
	timestamp: 1770000002000,
} satisfies Extract<AgentEvent, { type: "message_end" }>["message"];

const toolCallAssistantMessage = {
	role: "assistant",
	content: [
		{ type: "text", text: "Reading file." },
		{
			type: "toolCall",
			id: "toolu_read_1",
			name: "read",
			arguments: { path: "src/main.rs", sel: "1-80" },
			intent: "Reading entrypoint",
		},
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage,
	stopReason: "toolUse",
	timestamp: 1770000003000,
} satisfies Extract<AgentEvent, { type: "message_end" }>["message"];

const toolResultMessage = {
	role: "toolResult",
	toolCallId: "toolu_read_1",
	toolName: "read",
	content: [{ type: "text", text: "fn main() {}" }],
	details: { path: "src/main.rs" },
	isError: false,
	timestamp: 1770000004000,
} satisfies Extract<AgentEvent, { type: "message_end" }>["message"];

const messagesPageResponse = {
	id: "cmd-messages-page-1",
	type: "response",
	command: "get_messages_page",
	success: true,
	data: {
		messages: [userMessage, assistantTextMessage],
		nextCursor: "eyJ2ZXJzaW9uIjoxLCJvZmZzZXQiOjR9",
		totalMessages: 4,
	},
} satisfies Extract<RpcResponse, { command: "get_messages_page"; success: true }>;

const messagesPageResponseJson = JSON.stringify(messagesPageResponse);

const availableCommands = [
	{
		name: "tools",
		aliases: ["tool"],
		description: "Manage active tools",
		input: { hint: "list|enable|disable" },
		subcommands: [
			{
				name: "list",
				description: "List active tools",
				usage: "/tools list",
			},
		],
		source: "builtin",
	},
	{
		name: "skill:develop-fura",
		description: "Apply the Fura development skill",
		input: { hint: "arguments" },
		source: "skill",
	},
	{
		name: "review",
		description: "Run the extension review command",
		input: { hint: "target" },
		source: "extension",
	},
	{
		name: "release-notes",
		description: "Draft release notes",
		input: { hint: "version" },
		source: "custom",
	},
	{
		name: "lookup-ticket",
		description: "Load an MCP prompt",
		input: { hint: "ticket-id" },
		source: "mcp_prompt",
	},
	{
		name: "project-status",
		description: "Run a file-backed command",
		source: "file",
	},
] satisfies RpcAvailableSlashCommand[];

const sessionSkills = {
	sessionId: "session-1",
	journalSessionId: "journal-session-1",
	revision: "revision-2",
	selected: [{ id: "/tmp/skills/review/SKILL.md", name: "review", hash: "a".repeat(64) }],
	activeRevision: "revision-2",
	active: [{ id: "/tmp/skills/review/SKILL.md", name: "review", hash: "a".repeat(64) }],
	pending: false,
	applying: false,
} satisfies NonNullable<RpcSessionState["sessionSkills"]>;

export const rpcContractFixtures = [
	{
		name: "ready",
		category: "lifecycle",
		frame: {
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: 1048576,
			maxReassembledFrameBytes: 67108864,
		} satisfies RpcReadyFrame,
	},
	{
		name: "rpc-chunk",
		category: "lifecycle",
		frame: {
			type: "rpc_chunk",
			chunkId: "chunk-messages-page-1",
			index: 0,
			count: 1,
			byteLength: Buffer.byteLength(messagesPageResponseJson, "utf8"),
			data: Buffer.from(messagesPageResponseJson, "utf8").toString("base64"),
		} satisfies RpcChunkFrame,
	},
	{
		name: "command-negotiate-protocol",
		category: "command",
		frame: {
			id: "cmd-negotiate-1",
			type: "negotiate_protocol",
			protocolVersion: 2,
		} satisfies Extract<RpcCommand, { type: "negotiate_protocol" }>,
	},
	{
		name: "command-get-messages-page",
		category: "command",
		frame: {
			id: "cmd-messages-page-1",
			type: "get_messages_page",
			cursor: "eyJ2ZXJzaW9uIjoxLCJvZmZzZXQiOjJ9",
			limit: 2,
		} satisfies Extract<RpcCommand, { type: "get_messages_page" }>,
	},
	{
		name: "command-get-available-commands",
		category: "command",
		frame: {
			id: "cmd-available-commands-1",
			type: "get_available_commands",
		} satisfies Extract<RpcCommand, { type: "get_available_commands" }>,
	},
	{
		name: "command-get-state",
		category: "command",
		frame: { id: "cmd-state-1", type: "get_state" } satisfies Extract<RpcCommand, { type: "get_state" }>,
	},
	{
		name: "command-get-session-skills",
		category: "command",
		frame: {
			id: "cmd-skills-get-1",
			type: "get_session_skills",
			sessionId: "session-1",
			journalSessionId: "journal-session-1",
		} satisfies Extract<RpcCommand, { type: "get_session_skills" }>,
	},
	{
		name: "command-set-session-skills",
		category: "command",
		frame: {
			id: "cmd-skills-set-1",
			type: "set_session_skills",
			sessionId: "session-1",
			journalSessionId: "journal-session-1",
			expectedRevision: "revision-1",
			skillIds: ["/tmp/skills/review/SKILL.md"],
		} satisfies Extract<RpcCommand, { type: "set_session_skills" }>,
	},
	{
		name: "response-get-session-skills",
		category: "response",
		frame: {
			id: "cmd-skills-get-1",
			type: "response",
			command: "get_session_skills",
			success: true,
			data: {
				state: sessionSkills,
				catalog: [
					{
						id: "/tmp/skills/review/SKILL.md",
						name: "review",
						description: "Review carefully",
						status: "available",
					},
				],
			},
		} satisfies Extract<RpcResponse, { command: "get_session_skills"; success: true }>,
	},
	{
		name: "response-set-session-skills",
		category: "response",
		frame: {
			id: "cmd-skills-set-1",
			type: "response",
			command: "set_session_skills",
			success: true,
			data: sessionSkills,
		} satisfies Extract<RpcResponse, { command: "set_session_skills"; success: true }>,
	},
	{
		name: "response-session-skills-error",
		category: "response",
		frame: {
			id: "cmd-skills-stale-1",
			type: "response",
			command: "set_session_skills",
			success: false,
			error: "Session skills changed; reload before applying.",
			data: { state: sessionSkills },
		} satisfies Extract<RpcResponse, { success: false }>,
	},
	{
		name: "event-session-skills-updated",
		category: "event",
		frame: {
			type: "session_skills_updated",
			sessionSkills: { ...sessionSkills, active: [], activeRevision: "revision-1", pending: true },
		} satisfies Extract<AgentSessionEvent, { type: "session_skills_updated" }>,
	},
	{
		name: "command-fork",
		category: "command",
		frame: { id: "cmd-fork-1", type: "fork" } satisfies Extract<RpcCommand, { type: "fork" }>,
	},
	{
		name: "command-get-branch-messages",
		category: "command",
		frame: {
			id: "cmd-branch-messages-1",
			type: "get_branch_messages",
		} satisfies Extract<RpcCommand, { type: "get_branch_messages" }>,
	},
	{
		name: "command-branch",
		category: "command",
		frame: {
			id: "cmd-branch-1",
			type: "branch",
			entryId: "entry-image-only",
		} satisfies Extract<RpcCommand, { type: "branch" }>,
	},
	{
		name: "command-btw",
		category: "command",
		frame: {
			id: "cmd-btw-1",
			type: "btw",
			question: "Should the retry keep the lock?",
			recordId: btwRecordId,
			inject: true,
			working: true,
		} satisfies Extract<RpcCommand, { type: "btw" }>,
	},
	{
		name: "command-btw-cancel",
		category: "command",
		frame: { id: "cmd-btw-cancel-1", type: "btw_cancel", recordId: btwRecordId } satisfies Extract<
			RpcCommand,
			{ type: "btw_cancel" }
		>,
	},
	{
		name: "command-get-btw-history",
		category: "command",
		frame: { id: "cmd-btw-history-1", type: "get_btw_history" } satisfies Extract<
			RpcCommand,
			{ type: "get_btw_history" }
		>,
	},
	{
		name: "command-get-context-breakdown",
		category: "command",
		frame: { id: "cmd-context-breakdown-1", type: "get_context_breakdown" } satisfies Extract<
			RpcCommand,
			{ type: "get_context_breakdown" }
		>,
	},
	{
		name: "command-predict-message",
		category: "command",
		frame: { id: "cmd-predict-message-1", type: "predict_message" } satisfies Extract<
			RpcCommand,
			{ type: "predict_message" }
		>,
	},
	{
		name: "command-revise-prompt",
		category: "command",
		frame: {
			id: "cmd-revise-prompt-1",
			type: "revise_prompt",
			draft: "fix the retry thing",
			instructions: "Make it precise and mention the lock.",
		} satisfies Extract<RpcCommand, { type: "revise_prompt" }>,
	},
	{
		name: "command-set-host-uri-schemes",
		category: "command",
		frame: {
			id: "cmd-uri-schemes-1",
			type: "set_host_uri_schemes",
			schemes: [
				{ scheme: "notion", description: "Remote markdown pages", immutable: true },
				{ scheme: "db", description: "Writable database records", writable: true },
			],
		} satisfies Extract<RpcCommand, { type: "set_host_uri_schemes" }>,
	},
	{
		name: "command-set-active-tools",
		category: "command",
		frame: {
			id: "cmd-tools-1",
			type: "set_active_tools",
			toolNames: ["read", "todo_write", "task"],
		} satisfies Extract<RpcCommand, { type: "set_active_tools" }>,
	},
	{
		name: "host-uri-request-read",
		category: "host-uri",
		frame: {
			type: "host_uri_request",
			id: "uri-read-1",
			operation: "read",
			url: "notion://page/abc123",
		} satisfies RpcHostUriRequest,
	},
	{
		name: "host-uri-request-write",
		category: "host-uri",
		frame: {
			type: "host_uri_request",
			id: "uri-write-1",
			operation: "write",
			url: "db://records/42",
			content: '{"status":"done"}',
		} satisfies RpcHostUriRequest,
	},
	{
		name: "host-uri-cancel",
		category: "host-uri",
		frame: {
			type: "host_uri_cancel",
			id: "uri-cancel-1",
			targetId: "uri-read-1",
		} satisfies RpcHostUriCancelRequest,
	},
	{
		name: "host-uri-result-success",
		category: "host-uri",
		frame: {
			type: "host_uri_result",
			id: "uri-read-1",
			content: "# Document\n\nFetched over host URI.",
			contentType: "text/markdown",
			notes: ["resolved from remote workspace"],
			immutable: true,
		} satisfies RpcHostUriResult,
	},
	{
		name: "host-uri-result-error",
		category: "host-uri",
		frame: {
			type: "host_uri_result",
			id: "uri-write-1",
			isError: true,
			error: "Permission denied for db://records/42",
		} satisfies RpcHostUriResult,
	},
	{
		name: "host-tool-call",
		category: "host-tool",
		frame: {
			type: "host_tool_call",
			id: "host-call-1",
			toolCallId: "toolu_host_1",
			toolName: "browser.open",
			arguments: { url: "https://example.com" },
		} satisfies RpcHostToolCallRequest,
	},
	{
		name: "host-tool-cancel",
		category: "host-tool",
		frame: {
			type: "host_tool_cancel",
			id: "host-cancel-1",
			targetId: "host-call-1",
		} satisfies RpcHostToolCancelRequest,
	},
	{
		name: "host-tool-update",
		category: "host-tool",
		frame: {
			type: "host_tool_update",
			id: "host-call-1",
			partialResult: {
				content: [{ type: "text", text: "Loading page…" }],
				details: { progress: 50 },
			},
		} satisfies RpcHostToolUpdate,
	},
	{
		name: "host-tool-result",
		category: "host-tool",
		frame: {
			type: "host_tool_result",
			id: "host-call-1",
			result: {
				content: [{ type: "text", text: "Opened https://example.com" }],
				details: { url: "https://example.com" },
			},
			isError: false,
		} satisfies RpcHostToolResult,
	},
	{
		name: "host-tool-result-background",
		category: "host-tool",
		frame: {
			type: "host_tool_result",
			id: "host-call-2",
			result: {
				content: [{ type: "text", text: "Started turn in session Reviewer as background job fura-session-1" }],
			},
			background: { jobId: "fura-session-1", label: "Session Reviewer" },
		} satisfies RpcHostToolResult,
	},
	{
		name: "command-host-job-settle",
		category: "host-tool",
		frame: {
			id: "settle-1",
			type: "host_job_settle",
			jobId: "fura-session-1",
			text: "Session Reviewer finished:\n\nNo findings.",
		} satisfies Extract<RpcCommand, { type: "host_job_settle" }>,
	},
	{
		name: "response-host-job-settle",
		category: "host-tool",
		frame: {
			id: "settle-1",
			type: "response",
			command: "host_job_settle",
			success: true,
		} satisfies Extract<RpcResponse, { command: "host_job_settle"; success: true }>,
	},
	{
		name: "host-job-cancel",
		category: "host-tool",
		frame: { type: "host_job_cancel", jobId: "fura-session-1" } satisfies RpcHostJobCancelFrame,
	},
	{
		name: "event-agent-start",
		category: "event",
		frame: { type: "agent_start" } satisfies Extract<AgentEvent, { type: "agent_start" }>,
	},
	{
		name: "event-agent-end",
		category: "event",
		frame: { type: "agent_end", messages: [userMessage, assistantTextMessage] } satisfies Extract<
			AgentEvent,
			{ type: "agent_end" }
		>,
	},
	{
		name: "event-message-update-text",
		category: "event",
		frame: {
			type: "message_update",
			message: assistantTextMessage,
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "Hello from OMP RPC.",
				partial: assistantTextMessage,
			},
		} satisfies Extract<AgentEvent, { type: "message_update" }>,
	},
	{
		name: "event-message-end-text",
		category: "event",
		frame: { type: "message_end", message: assistantTextMessage } satisfies Extract<
			AgentEvent,
			{ type: "message_end" }
		>,
	},
	{
		name: "event-message-end-thinking",
		category: "event",
		frame: { type: "message_end", message: assistantThinkingMessage } satisfies Extract<
			AgentEvent,
			{ type: "message_end" }
		>,
	},
	{
		name: "event-message-end-tool-call",
		category: "event",
		frame: { type: "message_end", message: toolCallAssistantMessage } satisfies Extract<
			AgentEvent,
			{ type: "message_end" }
		>,
	},
	{
		name: "event-message-end-tool-result",
		category: "event",
		frame: { type: "message_end", message: toolResultMessage } satisfies Extract<AgentEvent, { type: "message_end" }>,
	},
	{
		name: "event-tool-execution-start",
		category: "event",
		frame: {
			type: "tool_execution_start",
			toolCallId: "toolu_read_1",
			toolName: "read",
			args: { path: "src/main.rs", sel: "1-80" },
			intent: "Reading entrypoint",
		} satisfies Extract<AgentEvent, { type: "tool_execution_start" }>,
	},
	{
		name: "event-tool-execution-update",
		category: "event",
		frame: {
			type: "tool_execution_update",
			toolCallId: "toolu_read_1",
			toolName: "read",
			args: { path: "src/main.rs", sel: "1-80" },
			partialResult: {
				content: [{ type: "text", text: "partial output" }],
				details: { async: { state: "running" } },
			},
		} satisfies Extract<AgentEvent, { type: "tool_execution_update" }>,
	},
	{
		name: "event-tool-execution-end",
		category: "event",
		frame: {
			type: "tool_execution_end",
			toolCallId: "toolu_read_1",
			toolName: "read",
			result: readToolResult,
			isError: false,
		} satisfies Extract<AgentEvent, { type: "tool_execution_end" }>,
	},
	{
		name: "available-commands-update",
		category: "event",
		frame: {
			type: "available_commands_update",
			commands: availableCommands,
		} satisfies RpcAvailableCommandsUpdateFrame,
	},
	{
		name: "prompt-result",
		category: "event",
		frame: {
			type: "prompt_result",
			id: "cmd-tools-1",
			agentInvoked: false,
			status: "completed",
			sessionSettled: true,
		} satisfies RpcPromptResultFrame,
	},
	{
		name: "command-output",
		category: "event",
		frame: {
			type: "command_output",
			text: "Active tools: read, todo, task",
		} satisfies Extract<RpcRuntimeUpdateFixtureFrame, { type: "command_output" }>,
	},
	{
		name: "session-info-update",
		category: "event",
		frame: {
			type: "session_info_update",
			title: "Fixture session renamed",
			sessionId: "session-1",
		} satisfies Extract<RpcRuntimeUpdateFixtureFrame, { type: "session_info_update" }>,
	},
	{
		name: "config-update",
		category: "event",
		frame: {
			type: "config_update",
			model,
			thinkingLevel: Effort.Medium,
		} satisfies Extract<RpcRuntimeUpdateFixtureFrame, { type: "config_update" }>,
	},
	{
		name: "event-goal-updated",
		category: "event",
		frame: {
			type: "goal_updated",
			goal: goalMode.goal,
			state: goalMode,
		} satisfies Extract<AgentSessionEvent, { type: "goal_updated" }>,
	},
	{
		name: "response-negotiate-protocol",
		category: "response",
		frame: {
			id: "cmd-negotiate-1",
			type: "response",
			command: "negotiate_protocol",
			success: true,
			data: { protocolVersion: 2 },
		} satisfies Extract<RpcResponse, { command: "negotiate_protocol"; success: true }>,
	},
	{
		name: "response-get-available-commands",
		category: "response",
		frame: {
			id: "cmd-available-commands-1",
			type: "response",
			command: "get_available_commands",
			success: true,
			data: { commands: availableCommands },
		} satisfies Extract<RpcResponse, { command: "get_available_commands"; success: true }>,
	},
	{
		name: "response-get-state",
		category: "response",
		frame: {
			id: "rpc-state-1",
			type: "response",
			command: "get_state",
			success: true,
			data: {
				model,
				thinkingLevel: Effort.Medium,
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				interruptMode: "immediate",
				continueShortcuts: [".", "c"],
				sessionFile: "/tmp/omp/session.jsonl",
				sessionId: "session-1",
				sessionName: "Fixture session",
				autoCompactionEnabled: true,
				messageCount: 4,
				queuedMessageCount: 0,
				queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
				hasPendingAsyncWork: false,
				isSettled: true,
				fastModeEnabled: false,
				fastModeActive: false,
				planModeEnabled: false,
				extendedContextEnabled: false,
				computerActive: false,
				dictationAvailable: false,
				advisorEnabled: false,
				advisors: [],
				loop: null,
				slowModeSupported: false,
				slowModeEnabled: false,
				tokensPerSecond: null,
				todoPhases: [
					{
						name: "Delivery",
						tasks: [
							{
								content: "Wait for release approval",
								status: "pending",
							},
						],
					},
				],
				goal: goalMode,
				sessionSkills,
				preferredModel: { selector: "openai/gpt-5.5", returns: true, resetsAt: 1770003600000 },
				modelPresets: { names: ["fast"], active: null },
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: null },
				systemPrompt: ["You are a reliable coding agent."],
				dumpTools: [{ name: "read", description: "Read files", parameters: { type: "object" } }],
				contextUsage: { tokens: 1234, contextWindow: 200000, percent: 0.617 },
			},
		} satisfies Extract<RpcResponse, { command: "get_state"; success: true }>,
	},
	{
		name: "response-get-available-models",
		category: "response",
		frame: {
			id: "rpc-models-1",
			type: "response",
			command: "get_available_models",
			success: true,
			data: { models: [model] },
		} satisfies Extract<RpcResponse, { command: "get_available_models"; success: true }>,
	},
	{
		name: "response-get-messages",
		category: "response",
		frame: {
			id: "rpc-messages-1",
			type: "response",
			command: "get_messages",
			success: true,
			data: { messages: [userMessage, toolCallAssistantMessage, toolResultMessage, assistantThinkingMessage] },
		} satisfies Extract<RpcResponse, { command: "get_messages"; success: true }>,
	},
	{
		name: "response-get-messages-page",
		category: "response",
		frame: messagesPageResponse,
	},
	{
		name: "response-get-messages-page-session-busy",
		category: "response",
		frame: {
			id: "cmd-messages-page-busy-1",
			type: "response",
			command: "get_messages_page",
			success: false,
			error: "Cannot page messages while the session is changing",
			code: "session_busy",
		} satisfies Extract<RpcResponse, { success: false }>,
	},
	{
		name: "response-get-messages-page-stale-cursor",
		category: "response",
		frame: {
			id: "cmd-messages-page-stale-1",
			type: "response",
			command: "get_messages_page",
			success: false,
			error: "RPC message cursor is stale",
			code: "stale_cursor",
		} satisfies Extract<RpcResponse, { success: false }>,
	},
	{
		name: "response-get-session-stats",
		category: "response",
		frame: {
			id: "rpc-stats-1",
			type: "response",
			command: "get_session_stats",
			success: true,
			data: {
				sessionFile: "/tmp/omp/session.jsonl",
				sessionId: "session-1",
				userMessages: 1,
				assistantMessages: 2,
				toolCalls: 1,
				toolResults: 1,
				totalMessages: 4,
				tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 10, cacheWrite: 5, total: 165 },
				premiumRequests: 1,
				cost: 0.00123,
			},
		} satisfies Extract<RpcResponse, { command: "get_session_stats"; success: true }>,
	},
	{
		name: "response-fork",
		category: "response",
		frame: {
			id: "rpc-fork-1",
			type: "response",
			command: "fork",
			success: true,
			data: { cancelled: false },
		} satisfies Extract<RpcResponse, { command: "fork"; success: true }>,
	},
	{
		name: "response-get-branch-messages",
		category: "response",
		frame: {
			id: "cmd-branch-messages-1",
			type: "response",
			command: "get_branch_messages",
			success: true,
			data: {
				messages: [
					{ entryId: "entry-text", text: "Inspect this", imageCount: 0 },
					{ entryId: "entry-image-only", text: "", imageCount: 2 },
				],
			},
		} satisfies Extract<RpcResponse, { command: "get_branch_messages"; success: true }>,
	},
	{
		name: "response-branch",
		category: "response",
		frame: {
			id: "cmd-branch-1",
			type: "response",
			command: "branch",
			success: true,
			data: {
				text: "",
				images: [
					{
						type: "image",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
						mimeType: "image/png",
						detail: "original",
					},
					{
						type: "image",
						data: "/9j/4AAQSkZJRgABAQAAAQABAAD",
						mimeType: "image/jpeg",
						providerFile: { provider: "anthropic", id: "file_branch_1" },
					},
				],
				cancelled: false,
			},
		} satisfies Extract<RpcResponse, { command: "branch"; success: true }>,
	},
	{
		name: "response-btw",
		category: "response",
		frame: {
			id: "cmd-btw-1",
			type: "response",
			command: "btw",
			success: true,
			data: { record: btwRunningRecord },
		} satisfies Extract<RpcResponse, { command: "btw"; success: true }>,
	},
	{
		name: "response-btw-cancel",
		category: "response",
		frame: {
			id: "cmd-btw-cancel-1",
			type: "response",
			command: "btw_cancel",
			success: true,
			data: { cancelled: true },
		} satisfies Extract<RpcResponse, { command: "btw_cancel"; success: true }>,
	},
	{
		name: "response-get-btw-history",
		category: "response",
		frame: {
			id: "cmd-btw-history-1",
			type: "response",
			command: "get_btw_history",
			success: true,
			data: { records: [btwCompletedRecord] },
		} satisfies Extract<RpcResponse, { command: "get_btw_history"; success: true }>,
	},
	{
		name: "response-get-context-breakdown",
		category: "response",
		frame: {
			id: "cmd-context-breakdown-1",
			type: "response",
			command: "get_context_breakdown",
			success: true,
			data: {
				contextWindow: 200000,
				usedTokens: 50000,
				autoCompactBufferTokens: 30000,
				freeTokens: 120000,
				thresholdTokens: 170000,
				categories: [
					{ id: "system-prompt", label: "System prompt", tokens: 50000 },
					{ id: "skills", label: "Skills", tokens: 0 },
				],
			},
		} satisfies Extract<RpcResponse, { command: "get_context_breakdown"; success: true }>,
	},
	{
		name: "response-predict-message",
		category: "response",
		frame: {
			id: "cmd-predict-message-1",
			type: "response",
			command: "predict_message",
			success: true,
			data: { choices: ["run the tests", "ship it"] },
		} satisfies Extract<RpcResponse, { command: "predict_message"; success: true }>,
	},
	{
		name: "response-predict-message-session-busy",
		category: "response",
		frame: {
			id: "cmd-predict-message-1",
			type: "response",
			command: "predict_message",
			success: false,
			error: "Session is busy",
			code: "session_busy",
		} satisfies Extract<RpcResponse, { success: false }>,
	},
	{
		name: "response-revise-prompt",
		category: "response",
		frame: {
			id: "cmd-revise-prompt-1",
			type: "response",
			command: "revise_prompt",
			success: true,
			data: { text: "Fix the retry so it keeps holding the lock while it backs off." },
		} satisfies Extract<RpcResponse, { command: "revise_prompt"; success: true }>,
	},
	{
		name: "event-btw-record",
		category: "event",
		frame: { type: "btw_record", record: btwRunningRecord } satisfies RpcBtwRecordFrame,
	},
	{
		name: "event-btw-record-inject",
		category: "event",
		frame: {
			type: "btw_record",
			record: btwCompletedRecord,
			inject: btwInject,
		} satisfies RpcBtwRecordFrame,
	},
	{
		name: "event-btw-delta",
		category: "event",
		frame: { type: "btw_delta", recordId: btwRecordId, delta: "Yes, keep the lock" } satisfies RpcBtwDeltaFrame,
	},
	{
		name: "response-set-active-tools",
		category: "response",
		frame: {
			id: "rpc-tools-1",
			type: "response",
			command: "set_active_tools",
			success: true,
			data: { toolNames: ["read", "todo_write", "task"] },
		} satisfies Extract<RpcResponse, { command: "set_active_tools"; success: true }>,
	},
	{
		name: "response-error",
		category: "response",
		frame: {
			id: "rpc-error-1",
			type: "response",
			command: "prompt",
			success: false,
			error: "Agent is already processing",
		} satisfies Extract<RpcResponse, { success: false }>,
	},
	{
		name: "extension-ui-request-confirm",
		category: "extension",
		frame: {
			type: "extension_ui_request",
			id: "dialog-1",
			method: "confirm",
			title: "Continue?",
			message: "Approve the operation?",
			timeout: 30000,
		} satisfies RpcExtensionUIRequest,
	},
	{
		name: "extension-ui-request-select",
		category: "extension",
		frame: {
			type: "extension_ui_request",
			id: "dialog-select-1",
			method: "select",
			title: "Choose a target",
			options: ["Keep current", "Create branch"],
			optionDetails: [{ description: "Continue in this session." }, { description: "Start a separate branch." }],
			timeout: 30000,
		} satisfies RpcExtensionUIRequest,
	},
] satisfies RpcContractFixture[];
