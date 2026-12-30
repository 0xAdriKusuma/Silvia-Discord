const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_STT_MODEL = 'whisper-large-v3-turbo';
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

export function downsample48kStereoTo16kMono(pcmBuffer) {
	// Input: 48 kHz, 2 channels, 16-bit signed LE PCM (4 bytes/frame, 3 frames = 1 output sample)
	const inputFrameBytes = 4;
	const factor = 3; // 48000 / 16000
	const totalFrames = Math.floor(pcmBuffer.length / inputFrameBytes);
	const outSamples = Math.floor(totalFrames / factor);
	const out = Buffer.allocUnsafe(outSamples * 2);

	for (let i = 0; i < outSamples; i++) {
		const baseOffset = i * factor * inputFrameBytes;
		let sum = 0;
		for (let j = 0; j < factor; j++) {
			const off = baseOffset + j * inputFrameBytes;
			const left = pcmBuffer.readInt16LE(off);
			const right = pcmBuffer.readInt16LE(off + 2);
			sum += (left + right) * 0.5;
		}
		const avg = Math.max(-32768, Math.min(32767, Math.round(sum / factor)));
		out.writeInt16LE(avg, i * 2);
	}

	return out;
}

export function wrapPcmAsWav(
	pcmBuffer,
	{ sampleRate = 48_000, channels = 2, bitDepth = 16 } = {},
) {
	const blockAlign = channels * (bitDepth / 8);
	const byteRate = sampleRate * blockAlign;
	const alignedLength = pcmBuffer.length - (pcmBuffer.length % blockAlign);
	const data =
		alignedLength === pcmBuffer.length ? pcmBuffer : pcmBuffer.subarray(0, alignedLength);

	const header = Buffer.allocUnsafe(44);
	header.write('RIFF', 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write('WAVE', 8);
	header.write('fmt ', 12);
	header.writeUInt32LE(16, 16); // PCM subchunk size
	header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(byteRate, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(bitDepth, 34);
	header.write('data', 36);
	header.writeUInt32LE(data.length, 40);

	return Buffer.concat([header, data]);
}

export function createSttClient({ apiKey, timeoutMs = 20_000, maxRetries = 2 }) {
	return {
		async transcribe(pcmBuffer, { signal } = {}) {
			if (!apiKey) {
				throw new Error('GROQ_API_KEY is not set in bot/.env.');
			}

			const mono16k = downsample48kStereoTo16kMono(pcmBuffer);
			const wavBuffer = wrapPcmAsWav(mono16k, {
				sampleRate: 16_000,
				channels: 1,
				bitDepth: 16,
			});
			const startedAt = performance.now();
			let lastErr;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				const form = new FormData();
				form.append(
					'file',
					new Blob([wavBuffer], { type: 'audio/wav' }),
					'speech.wav',
				);
				form.append('model', GROQ_STT_MODEL);
				form.append('language', 'en');
				form.append('response_format', 'json');

				const timeoutSignal = AbortSignal.timeout(timeoutMs);
				const combinedSignal = signal
					? AbortSignal.any([signal, timeoutSignal])
					: timeoutSignal;

				let res;
				try {
					res = await fetch(GROQ_STT_URL, {
						method: 'POST',
						headers: {
							Authorization: `Bearer ${apiKey}`,
							...(attempt > 0 ? { Connection: 'close' } : {}),
						},
						body: form,
						signal: combinedSignal,
					});
				} catch (err) {
					lastErr = new Error(formatFetchError(err), { cause: err?.cause ?? err });
					if (attempt < maxRetries && isRetryableNetworkError(err) && !signal?.aborted) {
						console.warn(
							`[stt] Attempt ${attempt + 1} failed: ${lastErr.message}. Retrying...`,
						);
						await delay(200 * (attempt + 1));
						continue;
					}
					throw lastErr;
				}

				if (!res.ok) {
					const errText = await res.text().catch(() => '');
					const err = new Error(
						`Groq STT returned HTTP ${res.status}: ${errText || res.statusText}`,
					);
					if (
						attempt < maxRetries &&
						(res.status === 502 || res.status === 503 || res.status === 504) &&
						!signal?.aborted
					) {
						console.warn(`[stt] Attempt ${attempt + 1} failed: ${err.message}. Retrying...`);
						await delay(200 * (attempt + 1));
						continue;
					}
					throw err;
				}

				const data = await res.json();
				const text = typeof data?.text === 'string' ? data.text.trim() : '';
				const elapsedMs = Math.round(performance.now() - startedAt);
				return { text, elapsedMs, wavBytes: wavBuffer.byteLength };
			}

			throw lastErr ?? new Error('Groq STT failed after retries.');
		},
	};
}

