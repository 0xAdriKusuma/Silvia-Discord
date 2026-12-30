import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, '..', '.env');

function loadEnvIfPresent() {
	if (!fs.existsSync(ENV_PATH)) {
		return;
	}
	process.loadEnvFile(ENV_PATH);
}

loadEnvIfPresent();

export function loadConfig() {
	const discordToken = process.env.DISCORD_TOKEN?.trim() ?? '';
	const groqApiKey = process.env.GROQ_API_KEY?.trim() ?? '';
	const discordGuildId = process.env.DISCORD_GUILD_ID?.trim() || null;
	const rawTtsUrl = process.env.TTS_URL?.trim() || 'http://127.0.0.1:8000';
	const ttsUrl = rawTtsUrl.replace(/\/+$/, '');
	const llmModel = process.env.GROQ_LLM_MODEL?.trim() || 'openai/gpt-oss-120b';
	const parsedSilence = Number.parseInt(process.env.SILENCE_MS ?? '', 10);
	const silenceMs =
		Number.isFinite(parsedSilence) && parsedSilence >= 300 && parsedSilence <= 2000
			? parsedSilence
			: 600;
	const userLocation = process.env.USER_LOCATION?.trim() || '';
	const userTimezone = process.env.USER_TIMEZONE?.trim() || '';

	const missing = [];
	if (!discordToken) missing.push('DISCORD_TOKEN');

	if (missing.length > 0) {
		throw new Error(
			`Missing required environment variable(s) in bot/.env: ${missing.join(', ')}`,
		);
	}

	if (!groqApiKey) {
		console.warn(
			'[config] GROQ_API_KEY is not set yet (required starting Stage 3 for STT and Stage 4 for LLM).',
		);
	}

	return Object.freeze({
		discordToken,
		groqApiKey,
		discordGuildId,
		ttsUrl,
		llmModel,
		silenceMs,
		userLocation,
		userTimezone,
	});
}

