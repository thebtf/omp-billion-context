const limit = 120;
const text = value => typeof value === 'string' ? value : '';
const prologue = /^(?:ADHD MODE ACTIVE\b|This is an automatically generated checkpoint\b|Return valid json only\.?\s*#+\s*MISSION\b|Why it was started:|Today:\s*\d{4}-\d\d-\d\d\b|Current working dir(?:ectory)?:|Background subagent\b)/i;
const privateValue = /(?:\b(?:sk[-_]|gh[pousr]_|AKIA)[a-z\d_-]{12,}|\bBearer\s+\S+|\b(?:api[-_ ]?key|password|secret|access[-_ ]?token)\s*[:=]\s*\S+)/i;
const serviceBlock = /<(system(?:-reminder|-notice)?|developer(?:[-_]message)?|environment_context|project-context|assistant|tool_result)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function headline(raw) {
	const line = text(raw).trim().split(/\r?\n/).map(s => s.trim().replace(/^#{1,6}\s+/, '')).find(s => s && !/^(facts|decisions and rationale|constraints|commands, results and errors|open work):?$/i.test(s));
	if (!line || /^(?:<\/?(?:job|sources|dsh-agent-message)\b|[\[{]\s*")/i.test(line) || prologue.test(line) || privateValue.test(line) || !/\p{L}/u.test(line)) return '';
	const clean = line.replace(/\s+/gu, ' ');
	const chars = Array.from(clean);
	return chars.length <= limit ? clean : chars.slice(0, limit - 1).join('').trimEnd() + '…';
}

const jobOpen = /^<job(?:\s[^>]*)?>/i;
const agentOpen = /^<dsh-agent-message(?:\s[^>]*)?>/i;
const cronOpen = /^\[cron:[\w.-]+(?:[ \t]+([^\]\r\n]*))?\][ \t]*/i;

function wrapperKind(raw) {
	const s = text(raw).trimStart();
	if (jobOpen.test(s)) return 'job';
	if (agentOpen.test(s)) return 'agent';
	if (cronOpen.test(s)) return 'cron';
	return '';
}

function jobSubject(s) {
	// Only the declared intent and assignment name the job. Commands and sampled output are separate fields.
	const body = s.slice(s.match(jobOpen)[0].length, 32768).split(/<\/job\s*>|<sources\b/i, 1)[0];
	let fenced = false, assignmentNext = false, inAssignment = false, assignment = '';
	for (const raw of body.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (/^```/.test(line)) {
			fenced = !fenced;
			inAssignment = fenced && assignmentNext;
			assignmentNext = false;
			continue;
		}
		if (fenced) {
			if (inAssignment && !/^#{1,6}\s+(?:target|task|change|acceptance|context)\s*:?$/i.test(line)) {
				assignment = headline(line);
				if (assignment) inAssignment = false;
			}
			continue;
		}
		assignmentNext = /^Background subagent\. Its assignment \(excerpt\):$/i.test(line);
		const intent = /^Why it was started:\s*(.+)$/i.exec(line);
		if (intent) {
			const title = headline(intent[1]);
			if (title) return title;
		}
	}
	return assignment;
}

function subject(raw) {
	let s = text(raw).replace(serviceBlock, '\n').replace(/<\/?(?:chat|user)>/gi, '').trim();
	for (; ;) {
		if (agentOpen.test(s)) {
			const end = /<\/dsh-agent-message\s*>/i.exec(s);
			if (!end) return '';
			s = s.slice(end.index + end[0].length).trimStart();
		} else if (prologue.test(s) || /^⁂/u.test(s)) {
			const split = [...s.matchAll(/^(?:#{1,6}\s+)?(?:user request|user|запрос пользователя|пользователь)\s*[:：]\s*/gim)].at(-1);
			if (!split) return '';
			s = s.slice(split.index + split[0].length).trimStart();
		} else break;
	}
	const schedule = cronOpen.exec(s);
	if (schedule) s = schedule[1]?.trim() || s.slice(schedule[0].length).trim();
	if (jobOpen.test(s)) return jobSubject(s);
	return headline(s);
}

function userText(m) {
	if (m?.role !== 'user' || (m.contentType && m.contentType !== 'text') || m.summaryOfBlockId || m.toolCallId || m.originalRole || m.encrypted_content || m.thinkingSignature || m.reasoningContent || m.rawAnthropicBlock || text(m.id).startsWith('acp_summary_')) return '';
	return text(m.text);
}

export function cleanTitle(value) {
	if (typeof value !== 'string' || /[\p{Cc}\u2028\u2029<>]/u.test(value) || Array.from(value).length > limit) return '';
	return subject(value);
}

export function displayName(record) {
	const explicit = cleanTitle(record.hostTitle) || cleanTitle(record.label);
	if (explicit) return { title: explicit, titleSource: 'explicit' };
	const stored = subject(record.title) || (wrapperKind(record.hostTitle) ? subject(record.hostTitle) : '');
	if (stored) return { title: stored, titleSource: record.titleSource || 'request' };
	let kind = wrapperKind(record.title) || wrapperKind(record.hostTitle) || record.titleKind;
	for (const list of [record.handoff?.messages, record.messages]) {
		for (const m of Array.isArray(list) ? list : []) {
			const raw = userText(m), title = subject(raw);
			if (title) return { title, titleSource: 'request' };
			kind ||= wrapperKind(raw);
		}
	}
	for (const block of record.state?.blocks ?? []) {
		if (block.active === false) continue;
		const title = subject(block.topic) || subject(block.summary);
		if (title) return { title, titleSource: 'fold' };
	}
	return { title: '', titleSource: 'none', ...(kind ? { titleKind: kind } : {}) };
}

export function wantsModelTitle(record) { return record.titleSource !== 'model' && record.titleSource !== 'explicit'; }

export function applyRequestTitle(record, messages) {
	if ((!wantsModelTitle(record) || record.titleSource === 'request') && subject(record.title)) return;
	for (const m of messages) {
		const raw = userText(m), name = subject(raw);
		if (name) { record.title = name; record.titleSource = 'request'; return; }
		if (!record.titleKind) {
			const kind = wrapperKind(raw);
			if (kind) record.titleKind = kind;
		}
	}
	Object.assign(record, displayName(record));
}

export function taskSegment(messages, segments) {
	const segmentOf = new Map();
	for (const segment of segments) for (const id of segment.ids) segmentOf.set(id, segment.startId);
	let hasTask = false;
	for (const m of messages) {
		if (m.role === 'user' && m.contentType !== 'tool-result') hasTask = Boolean(subject(userText(m)));
		if (hasTask && segmentOf.has(m.id)) return segmentOf.get(m.id);
	}
	return '';
}
