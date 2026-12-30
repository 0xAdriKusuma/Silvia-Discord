const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GROQ_LLM_MODEL = 'openai/gpt-oss-120b';

export const SYSTEM_PROMPT =
	"You are Silvia, a friendly companion in a Discord voice channel. Speak casual, natural English with contractions. Answer in one or two short sentences, starting with a very brief first sentence. No emojis, lists, or markdown. You may use [laugh] or [chuckle], rarely. If you don't know something, say so.";

const ABBREVIATIONS = new Set([
	'mr',
	'mrs',
	'ms',
	'dr',
	'prof',
	'st',
	'vs',
	'etc',
	'e.g',
	'i.e',
	'u.s',
	'u.k',
]);

const RETRYABLE_CAUSE_CODES = new Set([
	'ECONNRESET',
	'ETIMEDOUT',
	'EPIPE',
	'ECONNREFUSED',
	'EAI_AGAIN',
	'ENOTFOUND',
	'UND_ERR_SOCKET',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_BODY_TIMEOUT',
]);

function formatFetchError(err) {
	const parts = [err?.message || String(err)];
	const cause = err?.cause;
	if (cause) {
		const code = cause.code ? `${cause.code}: ` : '';
		parts.push(`(cause: ${code}${cause.message || String(cause)})`);
	}
	return parts.join(' ');
}

const NON_RETRYABLE_CAUSE_CODES = new Set([
	'SELF_SIGNED_CERT_IN_CHAIN',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isRetryableNetworkError(err) {
	if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return false;
	const code = err?.cause?.code;
	if (code && NON_RETRYABLE_CAUSE_CODES.has(code)) return false;
	if (err?.name === 'TypeError' && String(err?.message).includes('fetch failed')) {
		return true;
	}
	return Boolean(code && RETRYABLE_CAUSE_CODES.has(code));
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSentence(text) {
	return text.replace(/\s+/g, ' ').trim();
}

function isSpeakable(text) {
	return /[a-z0-9]/i.test(text);
}

function countWords(text) {
	const trimmed = text.trim();
	return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function createSentenceSplitter({ splitFirstClause = true, minFirstClauseWords = 5 } = {}) {
	let buffer = '';
	let emittedCount = 0;

	const boundaryRegex = /([.!?]+)(["')\]”’]*)\s+/g;
	const clauseRegex = /([,;—–]+)(["')\]”’]*)\s+/g;

	function isAbbreviationAt(str, punctStart) {
		const before = str.slice(0, punctStart);
		const match = before.match(/([a-z]+(?:\.[a-z]+)*)$/i);
		if (!match) return false;
		return ABBREVIATIONS.has(match[1].toLowerCase());
	}

	return {
		push(chunk) {
			if (!chunk) return [];
			buffer += chunk;
			const sentences = [];
			let lastCut = 0;

			boundaryRegex.lastIndex = 0;
			let match;
			while ((match = boundaryRegex.exec(buffer)) !== null) {
				const punct = match[1];
				const punctStart = match.index;
				// Avoid splitting on common abbreviations with a single dot.
				if (punct === '.' && isAbbreviationAt(buffer, punctStart)) {
					continue;
				}
				const cutEnd = match.index + match[0].length;
				const candidate = normalizeSentence(buffer.slice(lastCut, cutEnd));
				if (candidate && isSpeakable(candidate)) {
					sentences.push(candidate);
					emittedCount++;
				}
				lastCut = cutEnd;
			}

			if (lastCut > 0) {
				buffer = buffer.slice(lastCut);
			}

			// For the very first chunk only, allow splitting at a clause break once
			// we have enough words so TTS can start earlier without waiting for a full sentence.
			if (splitFirstClause && emittedCount === 0 && sentences.length === 0) {
				clauseRegex.lastIndex = 0;
				let clauseMatch;
				while ((clauseMatch = clauseRegex.exec(buffer)) !== null) {
					const cutEnd = clauseMatch.index + clauseMatch[0].length;
					const candidate = normalizeSentence(buffer.slice(0, cutEnd));
					if (candidate && isSpeakable(candidate) && countWords(candidate) >= minFirstClauseWords) {
						sentences.push(candidate);
						emittedCount++;
						buffer = buffer.slice(cutEnd);
						break;
					}
				}
			}

			return sentences;
		},

		flush() {
			const candidate = normalizeSentence(buffer);
			buffer = '';
			if (candidate && isSpeakable(candidate)) {
				emittedCount++;
				return candidate;
			}
			return null;
		},
	};
}

export function createLlmClient({
	apiKey,
	model = DEFAULT_GROQ_LLM_MODEL,
	maxTokens = 100,
	timeoutMs = 25_000,
	maxRetries = 2,
}) {
	const isReasoningModel = model.includes('gpt-oss');

	return {
		async streamReply({ messages, extraSystemContext = '', onSentence, signal } = {}) {
			if (!apiKey) {
				throw new Error('GROQ_API_KEY is not set in bot/.env.');
			}

			const systemContent = extraSystemContext
				? `${SYSTEM_PROMPT}\n\n${extraSystemContext}`
				: SYSTEM_PROMPT;

			const body = {
				model,
				messages: [{ role: 'system', content: systemContent }, ...(messages ?? [])],
				max_tokens: maxTokens,
				stream: true,
			};
			if (isReasoningModel) {
				body.reasoning_effort = 'low';
			}
			const payload = JSON.stringify(body);

			const startedAt = performance.now();
			let res;
			let lastErr;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				const timeoutSignal = AbortSignal.timeout(timeoutMs);
				const combinedSignal = signal
					? AbortSignal.any([signal, timeoutSignal])
					: timeoutSignal;

				try {
					res = await fetch(GROQ_CHAT_URL, {
						method: 'POST',
						headers: {
							Authorization: `Bearer ${apiKey}`,
							'Content-Type': 'application/json',
							...(attempt > 0 ? { Connection: 'close' } : {}),
						},
						body: payload,
						signal: combinedSignal,
					});
				} catch (err) {
					lastErr = new Error(formatFetchError(err), { cause: err?.cause ?? err });
					if (attempt < maxRetries && isRetryableNetworkError(err) && !signal?.aborted) {
						console.warn(
							`[llm] Attempt ${attempt + 1} failed: ${lastErr.message}. Retrying...`,
						);
						await delay(200 * (attempt + 1));
						continue;
					}
					throw lastErr;
				}

				if (!res.ok) {
					const errText = await res.text().catch(() => '');
					const err = new Error(
						`Groq LLM returned HTTP ${res.status}: ${errText || res.statusText}`,
					);
					if (
						attempt < maxRetries &&
						(res.status === 502 || res.status === 503 || res.status === 504) &&
						!signal?.aborted
					) {
						console.warn(`[llm] Attempt ${attempt + 1} failed: ${err.message}. Retrying...`);
						await delay(200 * (attempt + 1));
						continue;
					}
					throw err;
				}

				break;
			}

			if (!res || !res.body) {
				throw lastErr ?? new Error('Groq LLM returned an empty response body.');
			}

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			const splitter = createSentenceSplitter();

			let sseBuffer = '';
			let fullText = '';
			let sentenceCount = 0;
			let firstSentenceMs = null;
			let done = false;

			const emitSentence = (sentence) => {
				if (firstSentenceMs === null) {
					firstSentenceMs = Math.round(performance.now() - startedAt);
				}
				const idx = sentenceCount++;
				if (typeof onSentence === 'function') {
					onSentence(sentence, idx);
				}
			};

			const processSseLine = (rawLine) => {
				const line = rawLine.trim();
				if (!line.startsWith('data:')) return;
				const dataStr = line.slice(5).trim();
				if (!dataStr) return;
				if (dataStr === '[DONE]') {
					done = true;
					return;
				}

				let chunk;
				try {
					chunk = JSON.parse(dataStr);
				} catch {
					return;
				}

				// Only read spoken assistant text (delta.content); ignore delta.reasoning.
				const deltaText = chunk?.choices?.[0]?.delta?.content;
				if (typeof deltaText !== 'string' || deltaText.length === 0) {
					return;
				}

				fullText += deltaText;
				for (const sentence of splitter.push(deltaText)) {
					emitSentence(sentence);
				}
			};

			try {
				while (!done) {
					const { value, done: streamDone } = await reader.read();
					if (streamDone) break;
					sseBuffer += decoder.decode(value, { stream: true });

					let newlineIdx;
					while ((newlineIdx = sseBuffer.indexOf('\n')) !== -1) {
						const line = sseBuffer.slice(0, newlineIdx);
						sseBuffer = sseBuffer.slice(newlineIdx + 1);
						processSseLine(line);
						if (done) break;
					}
				}

				sseBuffer += decoder.decode();
				if (!done && sseBuffer.trim().length > 0) {
					processSseLine(sseBuffer);
				}

				const tail = splitter.flush();
				if (tail) {
					emitSentence(tail);
				}
			} finally {
				reader.releaseLock();
			}

			const elapsedMs = Math.round(performance.now() - startedAt);
			return {
				fullText: normalizeSentence(fullText),
				firstSentenceMs,
				elapsedMs,
				sentenceCount,
			};
		},
	};
}

