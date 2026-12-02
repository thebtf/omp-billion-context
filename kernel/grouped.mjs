const maxJobs = 8, maxParts = 16;
export const maxRecoveryRanges = maxJobs * maxParts;

// Upper bound for source text encoded in the fragment JSON and then again in the
// provider JSON. Go verifies the actual envelope for all jobs before dispatch.
function excerptCost(text) {
	const bytes = Buffer.byteLength(text);
	if (bytes < 5000 || bytes > 124000) return null;
	const width = Math.min(3072, Math.max(512, Math.floor(bytes / 12)));
	const fragments = Math.ceil(bytes / (Math.floor(width / 2) - 4));
	if (fragments > 64) return null;
	let bound = bytes + fragments * 36;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c < 32 || c === 38 || c === 60 || c === 62 || c === 0x2028 || c === 0x2029) bound += 6;
		else if (c === 34 || c === 92) bound += 3;
	}
	return { bytes, bound };
}

export function groupRecovery(candidates, messages) {
	if (candidates.length <= maxJobs) return null;
	const groupSizes = [], segments = [];
	let group = [], raw = 0, wire = 0;
	const flush = () => {
		if (!group.length) return;
		groupSizes.push(group.length);
		for (const s of group) segments.push(group.length === 1 ? s : { ...s, content: messages[s.start].text });
		group = []; raw = 0; wire = 0;
	};
	for (const segment of candidates) {
		const m = messages[segment.start];
		const cost = segment.start === segment.end && m.role === 'assistant' && m.contentType === 'text' && segment.ids.has(m.id) ? excerptCost(m.text) : null;
		if (!cost || group.length === maxParts || raw + cost.bytes > 124000 || wire + cost.bound > 127200) flush();
		if (groupSizes.length === maxJobs) break;
		group.push(segment);
		if (cost) { raw += cost.bytes; wire += cost.bound; } else flush();
		if (groupSizes.length === maxJobs) break;
	}
	flush();
	return segments.length > maxJobs ? { segments, groupSizes } : null;
}
