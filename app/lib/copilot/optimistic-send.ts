/**
 * Commit-on-tap Copilot send (#40). The Ask panel adds the user bubble and
 * clears the composer before the token request and the WebSocket open. When
 * the send fails before the message is written to the socket, the bubble is
 * taken back out and the text returns to the composer, unless a new draft was
 * typed while the send was in flight.
 */

/** Messages without the unsent bubble. Same array when it is not there. */
export function withoutUnsentCopilotMessage<T extends { id: string }>(
	messages: T[],
	messageId: string,
): T[] {
	if (!messages.some((message) => message.id === messageId)) return messages;
	return messages.filter((message) => message.id !== messageId);
}

/** Composer text after a send that never reached the socket. */
export function draftAfterUnsentCopilotMessage(
	currentDraft: string,
	sentText: string,
): string {
	return currentDraft.trim().length === 0 ? sentText : currentDraft;
}

/**
 * True when an unsent send should be taken back. False when a newer send has
 * already started, so its bubble and its cleared composer stay as they are.
 */
export function shouldUndoUnsentCopilotMessage(
	activeRequestId: string | null,
	requestId: string,
): boolean {
	return activeRequestId === null || activeRequestId === requestId;
}
