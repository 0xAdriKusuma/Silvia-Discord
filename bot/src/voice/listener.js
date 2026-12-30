import { EndBehaviorType } from '@discordjs/voice';
import prism from 'prism-media';

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2; // 16-bit PCM
const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE; // 192,000 B/s
const FRAME_SIZE = 960; // 20 ms at 48 kHz

const DEFAULT_SILENCE_MS = 600;
const DEFAULT_MIN_DURATION_SEC = 0.6;
const DEFAULT_MAX_DURATION_SEC = 30;

export function attachVoiceListener({
	receiver,
	allowedSpeakers,
	shouldIgnore = () => false,
	onUtterance,
	label = 'voice',
	silenceMs = DEFAULT_SILENCE_MS,
	minDurationSec = DEFAULT_MIN_DURATION_SEC,
	maxDurationSec = DEFAULT_MAX_DURATION_SEC,
}) {
	const minBytes = Math.floor(BYTES_PER_SECOND * minDurationSec);
	const maxBytes = Math.floor(BYTES_PER_SECOND * maxDurationSec);
	const activeUsers = new Map(); // userId -> { opusStream, decoder }
	let detached = false;

	function cleanupUser(userId) {
		const entry = activeUsers.get(userId);
		if (!entry) return;
		activeUsers.delete(userId);
		try {
			entry.opusStream.unpipe(entry.decoder);
		} catch {
			// Ignore unpipe errors on already-closed streams.
		}
		try {
			entry.opusStream.destroy();
		} catch {
			// Ignore destroy errors.
		}
		try {
			entry.decoder.destroy();
		} catch {
			// Ignore destroy errors.
		}
	}

	function onSpeakingStart(userId) {
		if (!allowedSpeakers.has(userId)) return;
		if (shouldIgnore()) return;
		if (activeUsers.has(userId)) return;

		let opusStream;
		let decoder;
		try {
			opusStream = receiver.subscribe(userId, {
				end: {
					behavior: EndBehaviorType.AfterSilence,
					duration: silenceMs,
				},
			});
			decoder = new prism.opus.Decoder({
				rate: SAMPLE_RATE,
				channels: CHANNELS,
				frameSize: FRAME_SIZE,
			});
		} catch (err) {
			console.error(`[listener:${label}] Failed to subscribe for ${userId}:`, err.message);
			return;
		}

		activeUsers.set(userId, { opusStream, decoder });

		const chunks = [];
		let totalBytes = 0;
		let finalized = false;
		let capped = false;
		const startedAt = performance.now();

		const finalize = () => {
			if (finalized || detached) return;
			finalized = true;
			const endedAt = performance.now();
			cleanupUser(userId);

			if (shouldIgnore()) {
				return;
			}

			if (totalBytes < minBytes) {
				return;
			}

			const pcmRaw = Buffer.concat(chunks, totalBytes);
			const alignedLen = pcmRaw.length - (pcmRaw.length % (CHANNELS * BYTES_PER_SAMPLE));
			if (alignedLen < minBytes) {
				return;
			}

			const pcmBuffer = alignedLen === pcmRaw.length ? pcmRaw : pcmRaw.subarray(0, alignedLen);
			const durationSec = pcmBuffer.length / BYTES_PER_SECOND;

			Promise.resolve()
				.then(() =>
					onUtterance({
						userId,
						pcmBuffer,
						durationSec,
						startedAt,
						endedAt,
						capped,
					}),
				)
				.catch((err) => {
					console.error(`[listener:${label}] onUtterance error:`, err.message);
				});
		};

		decoder.on('data', (chunk) => {
			if (finalized) return;
			const remaining = maxBytes - totalBytes;
			if (remaining <= 0) return;

			if (chunk.length >= remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes += remaining;
				capped = true;
				finalize();
				return;
			}

			chunks.push(chunk);
			totalBytes += chunk.length;
		});

		opusStream.on('error', (err) => {
			console.warn(`[listener:${label}] Opus stream error (${userId}):`, err.message);
			finalize();
		});

		decoder.on('error', (err) => {
			console.warn(`[listener:${label}] Opus decode error (${userId}):`, err.message);
			// Keep collecting valid packets or finalize cleanly if stream already closed.
		});

		decoder.on('end', finalize);
		opusStream.on('close', () => setImmediate(finalize));
		opusStream.pipe(decoder);
	}

	receiver.speaking.on('start', onSpeakingStart);

	return {
		detach() {
			detached = true;
			receiver.speaking.off('start', onSpeakingStart);
			for (const userId of Array.from(activeUsers.keys())) {
				cleanupUser(userId);
			}
		},
	};
}
