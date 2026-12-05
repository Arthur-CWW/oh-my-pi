/** Policy refusals may change route; hardware-key authentication never may. */
export function codexCyberDecision(
	error: { code?: unknown; message?: unknown } | string,
	model: string,
): "reauth" | "daybreak" | undefined {
	const message = typeof error === "string" ? error : typeof error.message === "string" ? error.message : "";
	if (/hardware[- ]keys?/i.test(message) && /authenticat/i.test(message)) return "reauth";
	const code = typeof error === "string" ? undefined : error.code;
	if (
		(code === "cyber_policy" || /\bcode=cyber_policy\b/.test(message)) &&
		/^gpt-\d+(?:\.\d+)?-sol(?:-|$)/.test(model)
	)
		return "daybreak";
	return undefined;
}
