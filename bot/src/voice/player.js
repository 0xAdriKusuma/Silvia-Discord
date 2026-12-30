import { Readable } from 'node:stream';
import {
	AudioPlayerStatus,
	NoSubscriberBehavior,
	StreamType,
	createAudioPlayer,
	createAudioResource,
} from '@discordjs/voice';

const DISCORD_SAMPLE_RATE = 48_000;

/**
 * Convert a standard 16-bit PCM WAV buffer into raw 48 kHz stereo 16-bit LE PCM
 * so @discordjs/voice can play it with StreamType.Raw without spawning ffmpeg.
 * Returns null if the WAV header is unsupported (falls back to StreamType.Arbitrary).
 */
export function wavToRaw48kStereoPcm(wavBuffer) {
	if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) return null;
	if (
		wavBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
		wavBuffer.toString('ascii', 8, 12) !== 'WAVE'
	) {
		return null;
	}

	let offset = 12;
	let audioFormat = 0;
	let numChannels = 0;
	let sampleRate = 0;
	let bitsPerSample = 0;
	let dataOffset = -1;
	let dataSize = 0;

	while (offset + 8 <= wavBuffer.length) {
		const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
		const chunkSize = wavBuffer.readUInt32LE(offset + 4);
		const chunkStart = offset + 8;

		if (chunkId === 'fmt ' && chunkSize >= 16 && chunkStart + 16 <= wavBuffer.length) {
			audioFormat = wavBuffer.readUInt16LE(chunkStart);
			numChannels = wavBuffer.readUInt16LE(chunkStart + 2);
			sampleRate = wavBuffer.readUInt32LE(chunkStart + 4);
			bitsPerSample = wavBuffer.readUInt16LE(chunkStart + 14);
		} else if (chunkId === 'data') {
			dataOffset = chunkStart;
			dataSize = Math.min(chunkSize, wavBuffer.length - chunkStart);
			break;
		}

		offset = chunkStart + chunkSize + (chunkSize & 1);
	}

	if (
		audioFormat !== 1 ||
		bitsPerSample !== 16 ||
		(numChannels !== 1 && numChannels !== 2) ||
		sampleRate <= 0 ||
		dataOffset < 0 ||
		dataSize <= 0
	) {
		return null;
	}

	const bytesPerFrame = numChannels * 2;
	const inFrames = Math.floor(dataSize / bytesPerFrame);
	if (inFrames === 0) return null;

	const outFrames =
		sampleRate === DISCORD_SAMPLE_RATE
			? inFrames
			: Math.floor((inFrames * DISCORD_SAMPLE_RATE) / sampleRate);
	const out = Buffer.allocUnsafe(outFrames * 4);

	if (sampleRate === DISCORD_SAMPLE_RATE && numChannels === 2) {
		wavBuffer.copy(out, 0, dataOffset, dataOffset + outFrames * 4);
		return out;
	}

	const ratio = sampleRate / DISCORD_SAMPLE_RATE;
	const lastIdx = inFrames - 1;

	for (let i = 0; i < outFrames; i++) {
		const pos = i * ratio;
		const idx = Math.floor(pos);
		const frac = pos - idx;
		const nextIdx = idx < lastIdx ? idx + 1 : lastIdx;

		const off0 = dataOffset + idx * bytesPerFrame;
		const off1 = dataOffset + nextIdx * bytesPerFrame;

		const l0 = wavBuffer.readInt16LE(off0);
		const l1 = wavBuffer.readInt16LE(off1);
		const left = Math.round(l0 + (l1 - l0) * frac);

		let right = left;
		if (numChannels === 2) {
			const r0 = wavBuffer.readInt16LE(off0 + 2);
			const r1 = wavBuffer.readInt16LE(off1 + 2);
			right = Math.round(r0 + (r1 - r0) * frac);
		}

		const outOff = i * 4;
		out.writeInt16LE(left, outOff);
		out.writeInt16LE(right, outOff + 2);
	}

	return out;
}

export class VoiceQueuePlayer {
	constructor({ label = 'voice' } = {}) {
		this.label = label;
		this.player = createAudioPlayer({
			behaviors: {
				noSubscriber: NoSubscriberBehavior.Pause,
			},
		});
		this.queue = [];
		this.currentItem = null;
		this.destroyed = false;

		this.player.on(AudioPlayerStatus.Idle, () => {
			this.#finishCurrent();
			this.#playNext();
		});

		this.player.on('error', (err) => {
			console.error(`[player:${this.label}] Audio player error:`, err.message);
			this.#finishCurrent(err);
			this.#playNext();
		});
	}

	get isPlaying() {
		return (
			this.currentItem !== null ||
			this.queue.length > 0 ||
			this.player.state.status !== AudioPlayerStatus.Idle
		);
	}

	subscribe(connection) {
		return connection.subscribe(this.player);
	}

	enqueue(wavBufferOrStream, { onStart } = {}) {
		if (this.destroyed) {
			return Promise.reject(new Error('VoiceQueuePlayer has been destroyed.'));
		}

		return new Promise((resolve, reject) => {
			this.queue.push({
				source: wavBufferOrStream,
				onStart,
				resolve,
				reject,
			});

			if (!this.currentItem && this.player.state.status === AudioPlayerStatus.Idle) {
				this.#playNext();
			}
		});
	}

	clear() {
		const pending = this.queue.splice(0);
		for (const item of pending) {
			item.resolve(false);
		}
		this.player.stop(true);
		this.#finishCurrent();
	}

	destroy() {
		this.destroyed = true;
		this.clear();
	}

	#finishCurrent(err) {
		if (!this.currentItem) return;
		const item = this.currentItem;
		this.currentItem = null;
		if (err) {
			item.reject(err);
		} else {
			item.resolve(true);
		}
	}

	#playNext() {
		if (this.destroyed || this.currentItem || this.queue.length === 0) {
			return;
		}

		const item = this.queue.shift();
		this.currentItem = item;

		try {
			let resource;
			if (Buffer.isBuffer(item.source)) {
				const rawPcm = wavToRaw48kStereoPcm(item.source);
				if (rawPcm) {
					resource = createAudioResource(Readable.from(rawPcm), {
						inputType: StreamType.Raw,
					});
				} else {
					resource = createAudioResource(Readable.from(item.source), {
						inputType: StreamType.Arbitrary,
					});
				}
			} else {
				resource = createAudioResource(item.source, {
					inputType: StreamType.Arbitrary,
				});
			}

			if (typeof item.onStart === 'function') {
				item.onStart();
			}

			this.player.play(resource);
		} catch (err) {
			console.error(`[player:${this.label}] Failed to start playback:`, err.message);
			this.#finishCurrent(err);
			this.#playNext();
		}
	}
}

