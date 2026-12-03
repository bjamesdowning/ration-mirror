import { describe, expect, it } from "vitest";
import {
	draftAfterUnsentCopilotMessage,
	shouldUndoUnsentCopilotMessage,
	withoutUnsentCopilotMessage,
} from "../optimistic-send";

const earlier = { id: "u0", role: "user", content: "Hi" };
const reply = { id: "a0", role: "assistant", content: "Hello" };
const sent = { id: "u1", role: "user", content: "What is Ration about?" };

describe("withoutUnsentCopilotMessage", () => {
	it("removes only the unsent bubble", () => {
		expect(withoutUnsentCopilotMessage([earlier, reply, sent], "u1")).toEqual([
			earlier,
			reply,
		]);
	});

	it("returns the same array when the bubble is already gone", () => {
		const messages = [earlier, reply];
		expect(withoutUnsentCopilotMessage(messages, "u1")).toBe(messages);
		const empty: (typeof earlier)[] = [];
		expect(withoutUnsentCopilotMessage(empty, "u1")).toBe(empty);
	});
});

describe("draftAfterUnsentCopilotMessage", () => {
	it("puts the text back into an empty composer", () => {
		expect(draftAfterUnsentCopilotMessage("", "Plan dinner")).toBe(
			"Plan dinner",
		);
	});

	it("treats a whitespace-only composer as empty", () => {
		expect(draftAfterUnsentCopilotMessage("  \n", "Plan dinner")).toBe(
			"Plan dinner",
		);
	});

	it("never overwrites a draft typed while the send was in flight", () => {
		expect(draftAfterUnsentCopilotMessage("Add milk", "Plan dinner")).toBe(
			"Add milk",
		);
	});
});

describe("shouldUndoUnsentCopilotMessage", () => {
	it("undoes when the turn ended (connect failure or stop)", () => {
		expect(shouldUndoUnsentCopilotMessage(null, "r1")).toBe(true);
	});

	it("undoes while the failed send is still the active turn", () => {
		expect(shouldUndoUnsentCopilotMessage("r1", "r1")).toBe(true);
	});

	it("leaves a newer send alone", () => {
		expect(shouldUndoUnsentCopilotMessage("r2", "r1")).toBe(false);
	});
});
