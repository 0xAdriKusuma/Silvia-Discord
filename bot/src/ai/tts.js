export function createTtsClient({ ttsUrl, timeoutMs = 30_000 }) {
	const endpoint = `${ttsUrl}/tts`;

	return {
		async synthesize(text, { signal } = {}) {
			const cleanText = String(text ?? '').trim();
			if (!cleanText) {
				throw new Error('TTS text must not be empty.');
			}

			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const combinedSignal = signal
				? AbortSignal.any([signal, timeoutSignal])
				: timeoutSignal;

			const startedAt = performance.now();
			let res;
			try {
				res = await fetch(endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ text: cleanText }),
					signal: combinedSignal,
				});
			} catch (err) {
				const cause = err?.cause;
				const causeMsg = cause
					? ` (cause: ${cause.code ? `${cause.code}: ` : ''}${cause.message || String(cause)})`
					: '';
				throw new Error(`${err?.message || String(err)}${causeMsg}`, {
					cause: cause ?? err,
				});
			}

			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				throw new Error(
					`TTS server returned HTTP ${res.status}: ${errText || res.statusText}`,
				);
			}

			const arrayBuffer = await res.arrayBuffer();
			const wavBuffer = Buffer.from(arrayBuffer);
			if (wavBuffer.byteLength <= 44) {
				throw new Error(
					`TTS server returned invalid WAV payload (${wavBuffer.byteLength} bytes).`,
				);
			}

			const elapsedMs = Math.round(performance.now() - startedAt);
			return { wavBuffer, elapsedMs };
		},
	};
}

