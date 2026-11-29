const limit = 120;
const text = value => typeof value === 'string' ? value : '';
const prologue = /^(?:ADHD MODE ACTIVE\b|This is an automatically generated checkpoint\b|Return valid json only\.?\s*#+\s*MISSION\b|Why it was started:|Today:\s*\d{4}-\d\d-\d\d\b|Current working dir(?:ectory)?:|Background subagent\b)/i;
const privateValue = /(?:\b(?:sk[-_]|gh[pousr]_|AKIA)[a-z\d_-]{12,}|\bBearer\s+\S+|\b(?:api[-_ ]?key|password|secret|access[-_ ]?token)\s*[:=]\s*\S+)/i;
const serviceBlock = /<(system(?:-reminder|-notice)?|developer(?:[-_]message)?|environment_context|project-context|assistant|tool_result)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function headline(raw) {
	const line = text(raw).trim().split(/\r?\n/).map(s => s.trim().replace(/^#{1,6}\s+/, '')).find(s => s && !/^(facts|decisions and rationale|constraints|commands, results and errors|open work):?$/i.test(s));
	if (!line || prologue.test(line) || privateValue.test(line) || !/\p{L}/u.test(line)) return '';
	const clean = line.replace(/\s+/gu, ' ');
	const chars = Array.from(clean);
	return chars.length <= limit ? clean : chars.slice(0, limit - 1).join('').trimEnd() + '…';
}

function subject(raw) {
	let s = text(raw).replace(serviceBlock, '\n').replace(/<\/?(?:chat|user)>/gi, '').trim();
	if (prologue.test(s) || /^⁂/u.test(s)) {
		const split = [...s.matchAll(/^(?:#{1,6}\s+)?(?:user request|user|запрос пользователя|пользователь)\s*[:：]\s*/gim)].at(-1);
		if (!split) return '';
		s = s.slice(split.index + split[0].length);
	}
	return headline(s);
}

function messageTitle(m) {
	if (m?.role !== 'user' || (m.contentType && m.contentType !== 'text') || m.summaryOfBlockId || m.toolCallId || m.originalRole || m.encrypted_content || m.thinkingSignature || m.reasoningContent || m.rawAnthropicBlock || text(m.id).startsWith('acp_summary_')) return '';
	return subject(m.text);
}

export function cleanTitle(value) {
	if (typeof value !== 'string' || /[\p{Cc}\u2028\u2029<>]/u.test(value) || Array.from(value).length > limit) return '';
	return headline(value);
}

export function displayName(record) {
	const explicit = cleanTitle(record.hostTitle) || cleanTitle(record.label);
	if (explicit) return { title: explicit, titleSource: 'explicit' };
	const stored = subject(record.title);
	if (stored) return { title: stored, titleSource: record.titleSource || 'request' };
	for (const list of [record.handoff?.messages, record.messages]) {
		for (const m of Array.isArray(list) ? list : []) { const title = messageTitle(m); if (title) return { title, titleSource: 'request' }; }
	}
	for (const block of record.state?.blocks ?? []) {
		if (block.active === false) continue;
		const title = subject(block.topic) || subject(block.summary);
		if (title) return { title, titleSource: 'fold' };
	}
	return { title: '', titleSource: 'none' };
}

export function wantsModelTitle(record) { return record.titleSource !== 'model' && record.titleSource !== 'explicit'; }

export function applyRequestTitle(record, messages) {
	if (!wantsModelTitle(record) || (record.titleSource === 'request' && record.title)) return;
	for (const m of messages) { const name = messageTitle(m); if (name) { record.title = name; record.titleSource = 'request'; return; } }
	Object.assign(record, displayName(record));
}

export function taskSegment(messages, segments) {
	const segmentOf = new Map();
	for (const segment of segments) for (const id of segment.ids) segmentOf.set(id, segment.startId);
	let hasTask = false;
	for (const m of messages) {
		if (m.role === 'user' && m.contentType !== 'tool-result') hasTask = Boolean(messageTitle(m));
		if (hasTask && segmentOf.has(m.id)) return segmentOf.get(m.id);
	}
	return '';
}
