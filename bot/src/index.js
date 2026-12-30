import {
	Client,
	Events,
	GatewayIntentBits,
	MessageFlags,
	SlashCommandBuilder,
} from 'discord.js';
import {
	VoiceConnectionStatus,
	entersState,
	joinVoiceChannel,
} from '@discordjs/voice';
import { loadConfig } from './config.js';
import { createContextProvider } from './context.js';
import { createLlmClient } from './ai/llm.js';
import { createSttClient } from './ai/stt.js';
import { createTtsClient } from './ai/tts.js';
import { createConversationPipeline } from './pipeline.js';
import { attachVoiceListener } from './voice/listener.js';
import { VoiceQueuePlayer } from './voice/player.js';

const config = loadConfig();
const contextProvider = createContextProvider({
	defaultLocation: config.userLocation,
	defaultTimezone: config.userTimezone,
});
const stt = createSttClient({ apiKey: config.groqApiKey });
const llm = createLlmClient({
	apiKey: config.groqApiKey,
	model: config.llmModel,
});
const tts = createTtsClient({ ttsUrl: config.ttsUrl });

const GREETING_TEXT =
	"Hello Everyone!, I'm Silvia, I really excited to meet you all here";

const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

/** @type {Map<string, { connection: import('@discordjs/voice').VoiceConnection, player: VoiceQueuePlayer, pipeline: ReturnType<typeof createConversationPipeline>, listener: { detach: () => void }, channelId: string, allowedSpeakers: Set<string>, speakerMeta: Map<string, { displayName: string, username: string }> }>} */
const sessions = new Map();

function recordSpeaker(session, interaction) {
	const user = interaction.user;
	const displayName =
		interaction.member?.displayName || user.globalName || user.username;
	session.allowedSpeakers.add(user.id);
	session.speakerMeta.set(user.id, {
		displayName,
		username: user.username,
	});
}

const commands = [
	new SlashCommandBuilder()
		.setName('join')
		.setDescription('Invite Silvia to join your voice channel and say hi'),
	new SlashCommandBuilder()
		.setName('ikut')
		.setDescription('Opt in so Silvia listens to your voice in this channel'),
	new SlashCommandBuilder()
		.setName('leave')
		.setDescription('Disconnect Silvia from the voice channel'),
].map((cmd) => cmd.toJSON());

function cleanupSession(guildId) {
	const session = sessions.get(guildId);
	if (!session) return;
	sessions.delete(guildId);
	try {
		session.listener.detach();
	} catch (err) {
		console.error(`[session:${guildId}] Error detaching listener:`, err.message);
	}
	try {
		session.pipeline.destroy();
	} catch (err) {
		console.error(`[session:${guildId}] Error destroying pipeline:`, err.message);
	}
	try {
		session.player.destroy();
	} catch (err) {
		console.error(`[session:${guildId}] Error destroying player:`, err.message);
	}
	try {
		session.connection.destroy();
	} catch (err) {
		console.error(`[session:${guildId}] Error destroying connection:`, err.message);
	}
}

async function handleJoin(interaction) {
	const member = interaction.member;
	const voiceChannel = member?.voice?.channel;

	if (!voiceChannel) {
		await interaction.reply({
			content: 'Masuk voice channel dulu, lalu jalankan `/join`.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply();

	const guildId = interaction.guildId;
	const existing = sessions.get(guildId);
	if (existing && existing.channelId !== voiceChannel.id) {
		cleanupSession(guildId);
	}

	let session = sessions.get(guildId);
	if (!session) {
		const connection = joinVoiceChannel({
			channelId: voiceChannel.id,
			guildId,
			adapterCreator: interaction.guild.voiceAdapterCreator,
			selfDeaf: false,
			selfMute: false,
		});

		const player = new VoiceQueuePlayer({ label: guildId });
		connection.subscribe(player.player);

		const allowedSpeakers = new Set();
		const speakerMeta = new Map();
		const channelName = voiceChannel.name;
		const pipeline = createConversationPipeline({
			stt,
			llm,
			tts,
			player,
			getContext: ({ userId }) => {
				const meta = speakerMeta.get(userId);
				return contextProvider.buildSystemContext({
					userId,
					displayName: meta?.displayName ?? '',
					username: meta?.username ?? '',
					channelName,
				});
			},
			label: guildId,
		});

		session = {
			connection,
			player,
			pipeline,
			listener: { detach: () => { } },
			channelId: voiceChannel.id,
			allowedSpeakers,
			speakerMeta,
		};

		session.listener = attachVoiceListener({
			receiver: connection.receiver,
			allowedSpeakers,
			label: guildId,
			silenceMs: config.silenceMs,
			shouldIgnore: () => session.player.isPlaying || session.pipeline.isBusy,
			onUtterance: (utterance) => session.pipeline.handleUtterance(utterance),
		});

		sessions.set(guildId, session);

		connection.on('error', (err) => {
			console.error(`[voice:${guildId}] Connection error:`, err.message);
		});

		connection.on(VoiceConnectionStatus.Disconnected, async () => {
			try {
				await Promise.race([
					entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
					entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
				]);
			} catch {
				console.log(`[voice:${guildId}] Disconnected permanently, cleaning up.`);
				cleanupSession(guildId);
			}
		});
	}

	recordSpeaker(session, interaction);

	try {
		await entersState(session.connection, VoiceConnectionStatus.Ready, 15_000);
	} catch (err) {
		cleanupSession(guildId);
		console.error(`[voice:${guildId}] Failed to reach Ready state:`, err.message);
		await interaction.editReply('Gagal masuk ke voice channel. Coba lagi sebentar.');
		return;
	}

	console.log(
		`[voice:${guildId}] Joined #${voiceChannel.name}. Consenting speakers: ${session.allowedSpeakers.size} | profile=${contextProvider.hasProfileFile() ? 'loaded' : 'none'} | tz=${contextProvider.getActiveTimezone()}`,
	);

	try {
		const { wavBuffer, elapsedMs } = await tts.synthesize(GREETING_TEXT);
		console.log(`[tts:${guildId}] Greeting synthesized in ${elapsedMs}ms (${wavBuffer.byteLength} bytes)`);
		await interaction.editReply(
			`Silvia masuk ke **${voiceChannel.name}** dan siap mendengarkanmu.`,
		);
		await session.player.enqueue(wavBuffer);
	} catch (err) {
		console.error(`[tts:${guildId}] Greeting failed:`, err.message);
		await interaction.editReply(
			`Silvia masuk ke **${voiceChannel.name}**, tapi server TTS belum merespons (${err.message}).`,
		);
	}
}

async function handleIkut(interaction) {
	const guildId = interaction.guildId;
	const session = sessions.get(guildId);
	if (!session) {
		await interaction.reply({
			content: 'Silvia belum berada di voice channel. Jalankan `/join` dulu.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const voiceChannel = interaction.member?.voice?.channel;
	if (!voiceChannel || voiceChannel.id !== session.channelId) {
		await interaction.reply({
			content: 'Masuk ke voice channel yang sama dengan Silvia dulu untuk `/ikut`.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	recordSpeaker(session, interaction);
	console.log(
		`[voice:${guildId}] User opted in (${interaction.user.id}). Total: ${session.allowedSpeakers.size}`,
	);
	await interaction.reply({
		content: 'Oke, Silvia sekarang juga mendengarkan suaramu!',
		flags: MessageFlags.Ephemeral,
	});
}

async function handleLeave(interaction) {
	const guildId = interaction.guildId;
	if (!sessions.has(guildId)) {
		await interaction.reply({
			content: 'Silvia sedang tidak berada di voice channel.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	cleanupSession(guildId);
	console.log(`[voice:${guildId}] Left voice channel.`);
	await interaction.reply('Silvia keluar dari voice channel. Sampai jumpa!');
}

client.once(Events.ClientReady, async (readyClient) => {
	console.log(`[bot] Logged in as ${readyClient.user.tag}`);
	try {
		if (config.discordGuildId) {
			await readyClient.application.commands.set(commands, config.discordGuildId);
			console.log(
				`[bot] Registered ${commands.length} slash commands in guild ${config.discordGuildId}`,
			);
		} else {
			await readyClient.application.commands.set(commands);
			console.log(
				`[bot] Registered ${commands.length} global slash commands (may take a few minutes to appear).`,
			);
		}
	} catch (err) {
		console.error('[bot] Failed to register slash commands:', err.message);
	}
});

client.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isChatInputCommand()) return;
	if (!interaction.inGuild()) {
		await interaction.reply({
			content: 'Perintah ini hanya bisa dipakai di server.',
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	try {
		if (interaction.commandName === 'join') {
			await handleJoin(interaction);
		} else if (interaction.commandName === 'ikut') {
			await handleIkut(interaction);
		} else if (interaction.commandName === 'leave') {
			await handleLeave(interaction);
		}
	} catch (err) {
		console.error(`[cmd:${interaction.commandName}] Error:`, err);
		const msg = 'Terjadi error saat menjalankan perintah ini.';
		try {
			if (interaction.deferred || interaction.replied) {
				await interaction.editReply(msg);
			} else {
				await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
			}
		} catch {
			// Interaction may have expired; ignore secondary reply failure.
		}
	}
});

client.on(Events.Error, (err) => {
	console.error('[bot] Client error:', err.message);
});

process.on('unhandledRejection', (err) => {
	console.error('[process] Unhandled rejection:', err);
});

function shutdown() {
	console.log('[bot] Shutting down...');
	for (const guildId of sessions.keys()) {
		cleanupSession(guildId);
	}
	client.destroy();
	process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.login(config.discordToken).catch((err) => {
	console.error('[bot] Login failed:', err.message);
	process.exit(1);
});

