import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE_PATH = path.resolve(__dirname, '..', 'profile.json');

function getSystemTimezone() {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	} catch {
		return 'UTC';
	}
}

function resolveValidTimezone(candidate, fallback) {
	for (const tz of [candidate, fallback, 'UTC']) {
		if (!tz || typeof tz !== 'string') continue;
		const trimmed = tz.trim();
		if (!trimmed) continue;
		try {
			new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
			return trimmed;
		} catch {
			// Invalid IANA timezone; try next fallback.
		}
	}
	return 'UTC';
}

function formatCurrentTime(timeZone, now = new Date()) {
	const formatted = new Intl.DateTimeFormat('en-US', {
		timeZone,
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hour12: true,
		timeZoneName: 'short',
	}).format(now);
	return `${formatted} (${timeZone})`;
}

function cleanString(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function cleanList(value) {
	if (Array.isArray(value)) {
		return value
			.map((v) => cleanString(String(v ?? '')))
			.filter(Boolean)
			.join(', ');
	}
	return cleanString(value);
}

export function createContextProvider({
	profilePath = DEFAULT_PROFILE_PATH,
	defaultLocation = '',
	defaultTimezone = '',
} = {}) {
	const systemTimezone = getSystemTimezone();
	let cachedMtimeMs = -1;
	let cachedProfile = null;
	let warnedInvalid = false;

	function loadProfile() {
		let stat;
		try {
			stat = fs.statSync(profilePath);
		} catch {
			if (cachedProfile !== null) {
				cachedProfile = null;
				cachedMtimeMs = -1;
			}
			return null;
		}

		if (stat.mtimeMs === cachedMtimeMs) {
			return cachedProfile;
		}

		try {
			const raw = fs.readFileSync(profilePath, 'utf8');
			const parsed = JSON.parse(raw);
			cachedProfile = parsed && typeof parsed === 'object' ? parsed : null;
			cachedMtimeMs = stat.mtimeMs;
			warnedInvalid = false;
		} catch (err) {
			if (!warnedInvalid) {
				console.warn(
					`[context] Failed to parse ${profilePath}: ${err.message}`,
				);
				warnedInvalid = true;
			}
			cachedMtimeMs = stat.mtimeMs;
		}

		return cachedProfile;
	}

	function resolveUserProfile(data, userId) {
		if (!data) return { profile: {}, isDefaultOrOwner: true };

		const mappedUser =
			userId && data.users && typeof data.users === 'object'
				? data.users[userId]
				: null;
		if (mappedUser && typeof mappedUser === 'object') {
			return { profile: mappedUser, isDefaultOrOwner: false };
		}

		const ownerId = cleanString(data.ownerId);
		const defaultProfile =
			data.default && typeof data.default === 'object' ? data.default : null;

		if (ownerId) {
			if (userId === ownerId && defaultProfile) {
				return { profile: defaultProfile, isDefaultOrOwner: true };
			}
			// Another user opted in via /ikut — don't expose owner's private profile.
			return { profile: {}, isDefaultOrOwner: false };
		}

		if (defaultProfile) {
			return { profile: defaultProfile, isDefaultOrOwner: true };
		}

		return { profile: {}, isDefaultOrOwner: true };
	}

	return {
		hasProfileFile() {
			return loadProfile() !== null;
		},

		getActiveTimezone() {
			const data = loadProfile();
			const defaultTz = cleanString(data?.default?.timezone);
			return resolveValidTimezone(defaultTz || defaultTimezone, systemTimezone);
		},

		buildSystemContext({
			userId = '',
			displayName = '',
			username = '',
			channelName = '',
			now = new Date(),
		} = {}) {
			const data = loadProfile();
			const { profile, isDefaultOrOwner } = resolveUserProfile(data, userId);

			const fallbackTz = resolveValidTimezone(defaultTimezone, systemTimezone);
			const timeZone = resolveValidTimezone(cleanString(profile.timezone), fallbackTz);

			const name =
				cleanString(profile.nickname) ||
				cleanString(profile.name) ||
				cleanString(displayName) ||
				cleanString(username);

			const fullName = cleanString(profile.name);
			const nickname = cleanString(profile.nickname);
			const nameLabel =
				nickname && fullName && nickname.toLowerCase() !== fullName.toLowerCase()
					? `${nickname} (full name: ${fullName})`
					: name;

			const location =
				cleanString(profile.location) ||
				(isDefaultOrOwner ? cleanString(defaultLocation) : '');
			const bio = cleanString(profile.bio);
			const interests = cleanList(profile.interests);
			const languages = cleanList(profile.languages);
			const notes = cleanString(profile.notes);

			const lines = [
				"Live context (use naturally when relevant, don't force-mention it every turn):",
				`- Current local time: ${formatCurrentTime(timeZone, now)}`,
			];

			if (nameLabel) lines.push(`- Speaking with: ${nameLabel}`);
			if (location) lines.push(`- User location: ${location}`);
			if (channelName) lines.push(`- Discord voice channel: ${channelName}`);
			if (bio) lines.push(`- About user: ${bio}`);
			if (interests) lines.push(`- Interests: ${interests}`);
			if (languages) lines.push(`- Languages: ${languages}`);
			if (notes) lines.push(`- Extra notes: ${notes}`);

			return lines.join('\n');
		},
	};
}

