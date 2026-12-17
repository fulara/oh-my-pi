/**
 * Issue #5260: disposing a headless handle awaited `browser.close()` with no cap, so a wedged Chromium froze the
 * "Closing tab" phase forever. The dispose now caps the wait and force-kills the process tree — in this fork only
 * through the identity pinned at launch, never a PID.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { Process } from "@oh-my-pi/pi-natives";

/** Release a headless handle whose `browser.close()` never resolves; `closed` counts the close calls. */
function releaseHanging(ownedProcess: Process | undefined): { released: Promise<void>; closed: number[] } {
	const closed: number[] = [];
	const close = () => {
		closed.push(Date.now());
		return new Promise<void>(() => {});
	};
	const browser = { connected: true, process: () => ({ pid: 4242 }), close };
	const handle = {
		key: "headless:1",
		kind: { kind: "headless", headless: true },
		refCount: 1,
		browser,
		pid: 4242,
		ownedProcess,
		ownedProcessExited: ownedProcess ? Promise.resolve() : undefined,
		stealth: {},
	};
	return { released: releaseBrowser(handle as unknown as BrowserHandle, { kill: false }), closed };
}

describe("headless browser dispose", () => {
	let killSpy: Mock<typeof attach.gracefulKillTreeOnce>;
	beforeEach(() => {
		vi.useFakeTimers();
		killSpy = spyOn(attach, "gracefulKillTreeOnce").mockResolvedValue(undefined);
	});
	afterEach(() => {
		killSpy.mockRestore();
		vi.useRealTimers();
	});

	it("bounds a wedged browser.close() at 5s and force-kills the pinned process tree", async () => {
		const owned = { pid: 4242 } as unknown as Process;
		const { released, closed } = releaseHanging(owned);
		expect(closed).toHaveLength(1);
		vi.advanceTimersByTime(4_999);
		await Promise.resolve();
		expect(killSpy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		await released;
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(killSpy.mock.calls[0]?.[0]).toBe(owned);
	});

	it("refuses cleanup without closing or killing when no pinned identity is available", async () => {
		const { released, closed } = releaseHanging(undefined);
		await expect(released).rejects.toThrow("Headless browser cleanup refused (PID 4242)");
		expect(closed).toHaveLength(0);
		expect(killSpy).not.toHaveBeenCalled();
	});
});
