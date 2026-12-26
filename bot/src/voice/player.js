import { Readable } from 'node:stream';
import {
	AudioPlayerStatus,
	NoSubscriberBehavior,
	StreamType,
	createAudioPlayer,
	createAudioResource,
} from '@discordjs/voice';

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
			const stream = Buffer.isBuffer(item.source)
				? Readable.from(item.source)
				: item.source;

			const resource = createAudioResource(stream, {
				inputType: StreamType.Arbitrary,
			});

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

