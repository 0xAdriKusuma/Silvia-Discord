export function createConversationPipeline({
	stt,
	llm,
	tts,
	player,
	getContext = null,
	label = 'voice',
	maxHistory = 10,
}) {
	const history = [];
	let busy = false;
	let destroyed = false;

	return {
		get isBusy() {
			return busy;
		},

		reset() {
			history.length = 0;
		},

		destroy() {
			destroyed = true;
			history.length = 0;
		},

		async handleUtterance({ userId, pcmBuffer, durationSec, endedAt, capped }) {
			if (destroyed || busy || player.isPlaying) {
				return;
			}
			busy = true;

			try {
				// 1. STT
				const { text: transcript, elapsedMs: sttMs, wavBytes } =
					await stt.transcribe(pcmBuffer);

				if (destroyed) return;

				const capNote = capped ? ' [capped 30s]' : '';
				if (!transcript) {
					console.log(
						`[stt:${label}] (${userId}, ${durationSec.toFixed(2)}s${capNote}, ${sttMs}ms) <empty>`,
					);
					return;
				}

				console.log(
					`[stt:${label}] (${userId}, ${durationSec.toFixed(2)}s${capNote}, ${Math.round(wavBytes / 1024)}KB, ${sttMs}ms) "${transcript}"`,
				);

				// 2. LLM streaming -> TTS queue (strictly ordered per sentence)
				const messages = [...history, { role: 'user', content: transcript }];
				const extraSystemContext =
					typeof getContext === 'function' ? getContext({ userId }) : '';
				const llmStartedAt = performance.now();
				let ttsChain = Promise.resolve();
				const playbackPromises = [];
				let firstAudioLogged = false;

				const llmResult = await llm.streamReply({
					messages,
					extraSystemContext,
					onSentence: (sentence, idx) => {
						if (destroyed) return;
						const llmSentenceMs = Math.round(performance.now() - llmStartedAt);

						ttsChain = ttsChain
							.then(async () => {
								if (destroyed) return;
								const { wavBuffer, elapsedMs: ttsMs } = await tts.synthesize(sentence);
								if (destroyed) return;

								console.log(
									`[tts:${label}] s${idx + 1} (${ttsMs}ms, ${Math.round(wavBuffer.byteLength / 1024)}KB) "${sentence}"`,
								);

								const playPromise = player.enqueue(wavBuffer, {
									onStart: () => {
										if (firstAudioLogged) return;
										firstAudioLogged = true;
										const totalMs = Math.round(performance.now() - endedAt);
										console.log(
											`[latency:${label}] First audio in ${totalMs}ms after silence (stt=${sttMs}ms, llm_s1=${llmSentenceMs}ms, tts_s1=${ttsMs}ms) | target <3000ms`,
										);
									},
								});
								playbackPromises.push(playPromise);
							})
							.catch((err) => {
								console.error(`[tts:${label}] s${idx + 1} failed:`, err.message);
							});
					},
				});

				if (!destroyed) {
					console.log(
						`[llm:${label}] (${llmResult.elapsedMs}ms, first=${llmResult.firstSentenceMs ?? 'n/a'}ms, sentences=${llmResult.sentenceCount}) "${llmResult.fullText}"`,
					);
				}

				await ttsChain;
				if (playbackPromises.length > 0) {
					await Promise.allSettled(playbackPromises);
				}

				// 3. Keep the last 10 messages (only record completed non-empty turns)
				if (!destroyed && llmResult.fullText) {
					history.push(
						{ role: 'user', content: transcript },
						{ role: 'assistant', content: llmResult.fullText },
					);
					if (history.length > maxHistory) {
						history.splice(0, history.length - maxHistory);
					}
				}
			} catch (err) {
				console.error(`[pipeline:${label}] Turn failed:`, err.message);
			} finally {
				busy = false;
			}
		},
	};
}

