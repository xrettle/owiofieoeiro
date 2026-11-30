/**
 * Duolingo Helper Utilities
 */

// Native fetch in Node 18+, or fallback to node-fetch if available
const fetch = globalThis.fetch || ((...args) => import('node-fetch').then(({ default: f }) => f(...args)));

/**
 * Strips quotes and surrounding whitespace
 */
function cleanString(str) {
    if (!str || typeof str !== 'string') return '';
    let cleaned = str.trim();
    if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || 
        (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    return cleaned;
}

/**
 * Cleans Duolingo JWT authentication token
 */
function cleanToken(token) {
    if (!token) return '';
    let cleaned = cleanString(token);
    if (cleaned.startsWith('jwt_token=')) {
        cleaned = cleaned.replace(/^jwt_token=/, '').trim();
    }
    if (cleaned.toLowerCase().startsWith('bearer ')) {
        cleaned = cleaned.slice(7).trim();
    }
    cleaned = cleanString(cleaned);
    return cleaned;
}

/**
 * Safely decodes base64url string to utf-8 text
 */
function decodeBase64Url(str) {
    try {
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(str, 'base64url').toString('utf8');
        }
        if (typeof atob !== 'undefined') {
            let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
            while (base64.length % 4) {
                base64 += '=';
            }
            return decodeURIComponent(escape(atob(base64)));
        }
    } catch {
        // Fallback or ignore
    }
    return null;
}

/**
 * Inspects a Duolingo JWT token and checks format, sub, and expiration
 */
function inspectToken(token) {
    if (!token) {
        return { valid: false, error: 'No token provided' };
    }
    const cleaned = cleanToken(token);
    const parts = cleaned.split('.');
    if (parts.length < 2) {
        return { valid: false, error: 'Token is not a valid JWT format (expected 3 dot-separated segments)' };
    }
    const payloadJson = decodeBase64Url(parts[1]);
    if (!payloadJson) {
        return { valid: false, error: 'Unable to decode JWT payload' };
    }
    try {
        const payload = JSON.parse(payloadJson);
        const nowSec = Math.floor(Date.now() / 1000);
        const exp = payload.exp ? Number(payload.exp) : null;
        const isExpired = exp ? exp < nowSec : false;
        const expiredDate = exp ? new Date(exp * 1000) : null;

        return {
            valid: true,
            sub: payload.sub ? String(payload.sub) : null,
            username: payload.username || null,
            exp,
            isExpired,
            expiredDate,
            payload
        };
    } catch (e) {
        return { valid: false, error: `Invalid JSON in JWT payload: ${e.message}` };
    }
}

/**
 * Extracts the user ID (sub claim) from a Duolingo JWT token payload
 */
function getUserIdFromToken(token) {
    const info = inspectToken(token);
    return info.valid && info.sub ? info.sub : null;
}

/**
 * Resolves token and userId from environment variables or JWT payload
 */
function getCredentials() {
    const rawToken = process.env.TOKEN || process.env.token || process.env.DUOLINGO_JWT || process.env.jwt_token || '';
    const token = cleanToken(rawToken);

    let rawUserId = process.env.USER_ID || process.env.userId || process.env.DUOLINGO_USER_ID || process.env.logged_out_uuid || '';
    rawUserId = cleanString(rawUserId);

    const subFromToken = getUserIdFromToken(token);
    // The JWT token's 'sub' claim is ALWAYS the authoritative account ID.
    // If present in the token, we use it directly to prevent any credentials mismatch.
    const userId = subFromToken || rawUserId;

    return { token, userId };
}

/**
 * Returns HTTP headers for Duolingo API requests
 */
function getHeaders(token) {
    const cleaned = cleanToken(token);
    return {
        "accept": "application/json",
        "accept-language": "en-US,en;q=0.9",
        "authorization": `Bearer ${cleaned}`,
        "cookie": `jwt_token=${cleaned}`,
        "content-type": "application/json",
        "origin": "https://www.duolingo.com",
        "referer": "https://www.duolingo.com/practice",
        "referrer-policy": "strict-origin-when-cross-origin",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    };
}

/**
 * Extracts normalized local date and time parts for a given Date and IANA TimeZone
 */
function getLocalTimeInfo(date = new Date(), timeZone = 'America/Los_Angeles') {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = formatter.formatToParts(date);
    const map = {};
    parts.forEach(p => map[p.type] = p.value);

    let hour = parseInt(map.hour, 10);
    if (hour === 24) hour = 0;
    const minute = parseInt(map.minute, 10);
    const second = parseInt(map.second, 10);
    const dateStr = `${map.year}-${map.month}-${map.day}`;
    const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
    const totalMinutes = hour * 60 + minute;
    const totalSeconds = totalMinutes * 60 + second;

    return { dateStr, timeStr, hour, minute, second, totalMinutes, totalSeconds };
}

/**
 * Parses a YYYY-MM-DD (or ISO) string into a UTC Date at noon (12:00:00 UTC)
 */
function parseDateUtc(dateStr) {
    if (!dateStr || typeof dateStr !== 'string' || !dateStr.trim()) return null;
    const trimmed = dateStr.trim();
    const parts = trimmed.split('-');
    if (parts.length === 3 && /^\d{4}$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1]) && /^\d{1,2}$/.test(parts[2])) {
        const year = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const day = parseInt(parts[2], 10);
        const d = new Date(Date.UTC(year, month, day, 12, 0, 0, 0));
        if (!isNaN(d.getTime()) && d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day) {
            return d;
        }
        return null;
    }
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) {
        d.setUTCHours(12, 0, 0, 0);
        return d;
    }
    return null;
}

/**
 * Checks if the user has already completed today's practice on Duolingo
 */
function hasPracticedToday(userInfo, targetDateStr, timeZone = 'America/Los_Angeles') {
    if (!userInfo) return false;

    // 1. Check streakData.currentStreak.endDate (authoritative streak date)
    const currentStreak = userInfo.streakData?.currentStreak;
    if (currentStreak && currentStreak.endDate) {
        if (currentStreak.endDate === targetDateStr) {
            return true;
        }
    }

    // 2. Check xpGains for an actual XP gain on targetDateStr
    if (Array.isArray(userInfo.xpGains) && userInfo.xpGains.length > 0) {
        for (let i = userInfo.xpGains.length - 1; i >= 0; i--) {
            const gain = userInfo.xpGains[i];
            if (gain && gain.time && (typeof gain.xp !== 'number' || gain.xp > 0)) {
                const ms = gain.time < 1e11 ? gain.time * 1000 : gain.time;
                const gainLocalStr = getLocalTimeInfo(new Date(ms), timeZone).dateStr;
                if (gainLocalStr === targetDateStr) {
                    return true;
                }
            }
        }
    }

    // 3. Fallback to streakData.updatedTimestamp ONLY when currentStreak.endDate is absent
    if (!currentStreak?.endDate) {
        const updatedTs = userInfo.streakData?.updatedTimestamp;
        if (updatedTs) {
            const ms = updatedTs < 1e11 ? updatedTs * 1000 : updatedTs;
            const updatedDate = new Date(ms);
            const updatedLocalStr = getLocalTimeInfo(updatedDate, timeZone).dateStr;
            if (updatedLocalStr === targetDateStr) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Fetches user languages, streak, and profile data from Duolingo API
 */
async function getUserLanguages(customToken, customUserId) {
    const { token, userId } = (customToken && customUserId) 
        ? { token: cleanToken(customToken), userId: cleanString(customUserId) }
        : getCredentials();

    if (!token) {
        throw new Error(
            'Duolingo auth token is required. Please set the TOKEN repository secret in GitHub Settings > Secrets and variables > Actions.'
        );
    }

    const tokenInfo = inspectToken(token);
    if (!tokenInfo.valid) {
        throw new Error(
            `Invalid Duolingo auth token format: ${tokenInfo.error}.\n` +
            `Please ensure you copied the entire jwt_token cookie value without quotes.`
        );
    }

    if (tokenInfo.isExpired) {
        const expiredStr = tokenInfo.expiredDate ? tokenInfo.expiredDate.toUTCString() : 'in the past';
        throw new Error(
            `\n============================================================\n` +
            `YOUR DUOLINGO AUTH TOKEN HAS EXPIRED.\n` +
            `Token expiration date: ${expiredStr}\n\n` +
            `Duolingo JWT tokens expire every few months and return HTTP 401 once expired.\n\n` +
            `How to fix this:\n` +
            `1. Open https://www.duolingo.com in your browser and make sure you are logged in.\n` +
            `2. Open Developer Tools Console (F12 or Cmd+Option+J on Mac).\n` +
            `3. Run this command:\n` +
            `   document.cookie.split('; ').find(row => row.startsWith('jwt_token='))?.split('=')[1];\n` +
            `4. Copy the output string.\n` +
            `5. In your GitHub repo: Settings > Secrets and variables > Actions > update 'TOKEN'.\n` +
            `============================================================`
        );
    }

    if (!userId) {
        throw new Error('Duolingo User ID could not be determined from your token. Please verify your token.');
    }

    const headers = getHeaders(token);
    // Request standard scalar fields
    const url = `https://www.duolingo.com/2017-06-30/users/${userId}?fields=fromLanguage,learningLanguage,streak,currentCourse,username,name`;

    const res = await fetch(url, {
        headers,
        method: "GET"
    });

    if (!res.ok) {
        const text = await res.text();
        if (res.status === 401) {
            throw new Error(
                `Duolingo Authentication Failed (HTTP 401 Unauthorized).\n` +
                `Duolingo rejected your TOKEN as invalid, expired, or revoked.\n\n` +
                `How to fix this:\n` +
                `1. Open https://www.duolingo.com in your browser and log in.\n` +
                `2. Open Developer Tools Console (F12 or Cmd+Option+J on Mac) and run:\n` +
                `   document.cookie.split('; ').find(row => row.startsWith('jwt_token='))?.split('=')[1];\n` +
                `3. Copy the token string (without quotes).\n` +
                `4. Go to GitHub repo Settings > Secrets and variables > Actions > update 'TOKEN'.`
            );
        }
        throw new Error(`Failed to fetch user data (HTTP ${res.status}): ${text}`);
    }

    const data = await res.json();

    const learningLanguage = data.learningLanguage || data.currentCourse?.learningLanguage;
    const fromLanguage = data.fromLanguage || data.currentCourse?.fromLanguage;

    if (!learningLanguage || !fromLanguage) {
        throw new Error(`Could not determine languages from user profile: ${JSON.stringify(data)}`);
    }

    const streak = typeof data.streak === 'number' 
        ? data.streak 
        : (data.streakData?.currentStreak?.length ?? 0);

    // Fetch streakData separately with subfields so it never blocks profile loading
    let streakData = data.streakData || null;
    let xpGains = data.xpGains || null;
    try {
        const sdRes = await fetch(`https://www.duolingo.com/2017-06-30/users/${userId}?fields=streakData{currentStreak,previousStreak,updatedTimestamp},xpGains`, {
            headers,
            method: "GET"
        });
        if (sdRes.ok) {
            const sdJson = await sdRes.json();
            if (sdJson.streakData) streakData = sdJson.streakData;
            if (sdJson.xpGains) xpGains = sdJson.xpGains;
        }
    } catch {
        // Optional metadata
    }

    return {
        fromLanguage,
        learningLanguage,
        streak,
        streakData,
        xpGains,
        username: data.username || data.name || userId,
        userId
    };
}

/**
 * Attempts to create a practice session on Duolingo
 */
async function createPracticeSession(headers, userLanguages) {
    const sessionConfigs = [
        {
            name: "GLOBAL_PRACTICE (Standard)",
            body: {
                challengeTypes: [],
                fromLanguage: userLanguages.fromLanguage,
                isFinalLevel: false,
                isV2: true,
                juicy: true,
                learningLanguage: userLanguages.learningLanguage,
                smartTipsVersion: 2,
                type: "GLOBAL_PRACTICE"
            }
        },
        {
            name: "LISTEN_PRACTICE",
            body: {
                challengeTypes: ["listen"],
                fromLanguage: userLanguages.fromLanguage,
                isFinalLevel: false,
                isV2: true,
                juicy: true,
                learningLanguage: userLanguages.learningLanguage,
                smartTipsVersion: 2,
                type: "LISTEN_PRACTICE"
            }
        },
        {
            name: "GLOBAL_PRACTICE (Full challenge set)",
            body: {
                challengeTypes: ["listen", "translate", "assist", "name", "select"],
                fromLanguage: userLanguages.fromLanguage,
                isFinalLevel: false,
                isV2: true,
                juicy: true,
                learningLanguage: userLanguages.learningLanguage,
                smartTipsVersion: 2,
                type: "GLOBAL_PRACTICE"
            }
        }
    ];

    let lastError = null;

    for (const config of sessionConfigs) {
        try {
            const res = await fetch("https://www.duolingo.com/2017-06-30/sessions", {
                headers,
                method: 'POST',
                body: JSON.stringify(config.body),
            });

            if (res.ok) {
                const session = await res.json();
                if (session && session.id) {
                    return session;
                }
            } else {
                const text = await res.text();
                lastError = new Error(`HTTP ${res.status} for ${config.name}: ${text}`);
            }
        } catch (err) {
            lastError = err;
        }
    }

    throw lastError || new Error('Failed to create session with all supported configurations.');
}

/**
 * Generates a random integer between min and max (inclusive).
 */
function randomInt(min, max, rng = Math.random) {
    return Math.floor(rng() * (max - min + 1)) + min;
}

/**
 * Generates a random lesson XP value between 14 and 44 with weighted buckets:
 * - 10% chance: less than 20 XP (14 to 19)
 * - 60% chance: 21 to 33 XP
 * - 20% chance: 34 to 38 XP
 * - 10% chance: 39 to 44 XP
 *
 * @param {number} [roll] Optional [0, 1) bucket roll for testing
 * @param {Function} [rng] Optional random generator for value within bucket
 * @returns {number}
 */
function generateRandomLessonXp(roll = Math.random(), rng = Math.random) {
    if (roll < 0.10) {
        return randomInt(14, 19, rng);
    }
    if (roll < 0.70) {
        return randomInt(21, 33, rng);
    }
    if (roll < 0.90) {
        return randomInt(34, 38, rng);
    }
    return randomInt(39, 44, rng);
}

/**
 * Submits the completed session payload. Supports an optional custom targetTimestamp
 * to allow backdating lessons.
 */
async function submitPracticeSession(headers, session, targetTimestamp, options = {}) {
    const endTime = typeof targetTimestamp === 'number'
        ? Math.floor(targetTimestamp)
        : Math.floor(Date.now() / 1000);
    const durationSec = randomInt(55, 135);
    const startTime = endTime - durationSec;
    const targetXp = typeof options.targetXp === 'number'
        ? options.targetXp
        : generateRandomLessonXp();

    const submissionPayload = {
        ...session,
        heartsLeft: session.heartsLeft ?? 5,
        startTime,
        endTime,
        failed: false,
        maxInLessonStreak: options.maxInLessonStreak ?? randomInt(10, 20),
        shouldLearnThings: true,
        enableBonusPoints: true,
        xpPromised: targetXp,
    };

    const res = await fetch(`https://www.duolingo.com/2017-06-30/sessions/${session.id}`, {
        headers,
        method: 'PUT',
        body: JSON.stringify(submissionPayload),
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Session submission failed (HTTP ${res.status}): ${text}`);
    }

    return await res.json();
}

/**
 * Official Duolingo League Tiers (0 to 9)
 */
const LEAGUE_NAMES = [
    'Bronze',   // 0
    'Silver',   // 1
    'Gold',     // 2
    'Sapphire', // 3
    'Ruby',     // 4
    'Emerald',  // 5
    'Amethyst', // 6
    'Pearl',    // 7
    'Obsidian', // 8
    'Diamond'   // 9
];

/**
 * Parses raw Duolingo leaderboard API JSON payload
 *
 * @param {object} data Raw JSON from duolingo-leaderboards-prod
 * @param {string|number} userId Target user's account ID
 * @returns {object} Normalized leaderboard status
 */
function parseLeaderboardData(data, userId) {
    if (!data || typeof data !== 'object') {
        return {
            valid: false,
            error: 'Empty or invalid leaderboard payload',
            hasActiveCohort: false
        };
    }

    const tier = typeof data.tier === 'number' ? data.tier : 0;
    const leagueNames = Array.isArray(data.league_ids) && data.league_ids.length > 0
        ? data.league_ids
        : LEAGUE_NAMES;
    const leagueName = leagueNames[tier] || `Tier ${tier}`;

    const streakInTier = typeof data.streak_in_tier === 'number' ? data.streak_in_tier : 0;
    const topThreeFinishes = typeof data.top_three_finishes === 'number' ? data.top_three_finishes : 0;
    const numWins = typeof data.num_wins === 'number' ? data.num_wins : 0;

    const active = data.active;
    if (!active || !active.cohort || !Array.isArray(active.cohort.rankings)) {
        return {
            valid: true,
            tier,
            leagueName,
            streakInTier,
            topThreeFinishes,
            numWins,
            hasActiveCohort: false,
            message: 'User is not currently placed in an active weekly cohort (complete 1 lesson to join).'
        };
    }

    const rawRankings = active.cohort.rankings;
    const strUserId = userId ? String(userId) : null;

    const rankings = rawRankings.map((r, idx) => ({
        rank: idx + 1,
        userId: String(r.user_id),
        displayName: r.display_name || `User ${r.user_id}`,
        score: typeof r.score === 'number' ? r.score : 0,
        avatarUrl: r.avatar_url || null,
        hasRecentActivity: Boolean(r.has_recent_activity_15),
        streakExtendedToday: Boolean(r.streak_extended_today),
        isCurrentUser: strUserId ? String(r.user_id) === strUserId : false
    }));

    const totalUsers = rankings.length;
    let currentUser = rankings.find(r => r.isCurrentUser);

    if (!currentUser && strUserId) {
        // Fallback if user is in active payload directly
        currentUser = {
            rank: totalUsers + 1,
            userId: strUserId,
            displayName: 'You',
            score: typeof active.score === 'number' ? active.score : 0,
            avatarUrl: null,
            hasRecentActivity: false,
            streakExtendedToday: false,
            isCurrentUser: true
        };
    }

    const currentRank = currentUser ? currentUser.rank : null;
    const userScore = currentUser ? currentUser.score : 0;

    // Ruleset evaluation for promotion & demotion
    const ruleset = active.contest?.ruleset || data.leaderboard?.ruleset || {};

    // 1. Promoted count
    let promotedCount = 0;
    if (typeof ruleset.num_promoted === 'number') {
        promotedCount = ruleset.num_promoted;
    } else if (Array.isArray(ruleset.num_promoted)) {
        promotedCount = ruleset.num_promoted.length === 1 && typeof ruleset.num_promoted[0] === 'number' && ruleset.num_promoted[0] < 15
            ? ruleset.num_promoted[0]
            : ruleset.num_promoted.length;
    } else if (typeof ruleset.num_winners === 'number') {
        promotedCount = ruleset.num_winners;
    }
    // Default promotion count if not specified
    if (promotedCount === 0 && totalUsers > 0 && tier < 9) {
        promotedCount = Math.min(7, totalUsers);
    }
    const promotionCutoffRank = promotedCount > 0 ? promotedCount : null;

    // 2. Demoted count
    let demotedCount = 0;
    if (typeof ruleset.num_demoted === 'number') {
        demotedCount = ruleset.num_demoted;
    } else if (Array.isArray(ruleset.num_demoted)) {
        demotedCount = ruleset.num_demoted.length === 1 && typeof ruleset.num_demoted[0] === 'number' && ruleset.num_demoted[0] < 15
            ? ruleset.num_demoted[0]
            : ruleset.num_demoted.length;
    } else if (typeof ruleset.num_losers === 'number') {
        demotedCount = ruleset.num_losers;
    }
    // Bronze tier (0) has no demotion
    if (tier === 0) {
        demotedCount = 0;
    } else if (demotedCount === 0 && totalUsers >= 10) {
        demotedCount = Math.min(5, Math.floor(totalUsers / 3));
    }
    const demotionCutoffRank = (demotedCount > 0 && totalUsers >= demotedCount)
        ? (totalUsers - demotedCount + 1)
        : null;

    // Status flags: rank relative to cutoffs is the ground truth
    const isInDemotionZone = tier > 0 && Boolean(
        demotionCutoffRank && currentRank
            ? currentRank >= demotionCutoffRank
            : active.is_demoted
    );

    const isInPromotionZone = Boolean(
        promotionCutoffRank && currentRank
            ? currentRank <= promotionCutoffRank
            : active.is_promoted
    );

    const isSafe = !isInDemotionZone;

    // Target 5th Place (or highest possible rank in small cohort)
    const targetRank = Math.min(5, totalUsers || 5);
    const fifthPlaceUser = totalUsers >= targetRank ? rankings[targetRank - 1] : null;
    const fifthPlaceScore = fifthPlaceUser ? fifthPlaceUser.score : 0;

    let xpNeededForFifth = 0;
    if (currentRank && currentRank > targetRank) {
        xpNeededForFifth = Math.max(15, (fifthPlaceScore - userScore) + 15);
    }

    return {
        valid: true,
        hasActiveCohort: true,
        tier,
        leagueName,
        streakInTier,
        topThreeFinishes,
        numWins,
        totalUsers,
        rankings,
        currentUser,
        currentRank,
        userScore,
        promotedCount,
        promotionCutoffRank,
        demotedCount,
        demotionCutoffRank,
        isInPromotionZone,
        isInDemotionZone,
        isSafe,
        targetRank,
        fifthPlaceUser,
        fifthPlaceScore,
        xpNeededForFifth,
        contestStart: active.contest?.contest_start ? new Date(active.contest.contest_start) : null,
        contestEnd: active.contest?.contest_end ? new Date(active.contest.contest_end) : null
    };
}

/**
 * Fetches current Duolingo leaderboard status from production microservice
 */
async function getLeaderboardStatus(customToken, customUserId) {
    const { token, userId } = (customToken && customUserId)
        ? { token: cleanToken(customToken), userId: cleanString(customUserId) }
        : getCredentials();

    if (!token) {
        throw new Error('Duolingo auth token (TOKEN) is required to check leaderboards.');
    }
    if (!userId) {
        throw new Error('Duolingo user ID is required to check leaderboards.');
    }

    const headers = getHeaders(token);
    const leaderboardIds = [
        '7d9f5dd1-8423-491a-91f2-2532052038ce', // Standard leagues
        '4b668ba6-288d-4b78-81a3-7b213175ae2c'  // Diamond Tournament fallback
    ];

    let lastError = null;
    for (const lbId of leaderboardIds) {
        try {
            const url = `https://duolingo-leaderboards-prod.duolingo.com/leaderboards/${lbId}/users/${userId}?client_unlocked=true&get_reactions=true`;
            const res = await fetch(url, { headers, method: 'GET' });
            if (res.ok) {
                const data = await res.json();
                return parseLeaderboardData(data, userId);
            }
            if (res.status === 401) {
                throw new Error('Duolingo Authentication Failed (HTTP 401 Unauthorized) when checking leaderboards.');
            }
            const errText = await res.text();
            lastError = new Error(`HTTP ${res.status}: ${errText}`);
        } catch (err) {
            lastError = err;
        }
    }

    throw lastError || new Error('Failed to fetch leaderboard data.');
}

/**
 * Sleep helper for pacing requests
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Determines whether a reward object is strictly a gem reward
 * (filters out avatar skins, streak freezes, XP boosts, cosmetics, etc.)
 */
function isGemReward(r) {
    if (!r || typeof r !== 'object') return false;
    const id = String(r.id || r.rewardId || '');
    const type = String(r.rewardType || r.type || '');
    const currency = String(r.currency || '');

    const lowerId = id.toLowerCase();
    const lowerType = type.toLowerCase();

    // Explicitly exclude non-gem items: avatar skins, freezes, XP boosts/cards, energy, hearts
    if (
        lowerType.includes('avatar') ||
        lowerId.includes('avatar_skin') ||
        lowerId.includes('world_cup') ||
        lowerType.includes('skin') ||
        lowerId.includes('streak_freeze') ||
        lowerId.includes('xp_boost') ||
        lowerId.includes('xp_card') ||
        lowerId.includes('energy') ||
        lowerId.includes('hearts_refill')
    ) {
        return false;
    }

    // Explicitly match gem currency
    if (currency.toUpperCase() === 'GEMS' || currency.toUpperCase() === 'GEM' || currency.toUpperCase() === 'LINGOTS') {
        return true;
    }
    if (lowerType.includes('gem') || lowerType === 'currency_bundle') {
        return true;
    }
    if (lowerId.endsWith('-gems') || lowerId.includes('-gems-') || lowerId.includes('_gem')) {
        return true;
    }

    return false;
}

/**
 * Fetches user profile along with inventory, gemsConfig, and lingots
 */
async function getUserInventoryAndGems(customToken, customUserId) {
    const { token, userId } = (customToken && customUserId)
        ? { token: cleanToken(customToken), userId: cleanString(customUserId) }
        : getCredentials();

    if (!token || !userId) {
        throw new Error('Duolingo auth token and User ID are required.');
    }

    const headers = getHeaders(token);
    const primaryFields = 'gems,gemsConfig,lingots,inventory,streakData,fromLanguage,learningLanguage,username,name,rewards,rewardBundles,achievements';
    const fallbackFields = 'gemsConfig,lingots,inventory,streakData,fromLanguage,learningLanguage,username,name,rewards';

    let data;
    try {
        const url = `https://www.duolingo.com/2017-06-30/users/${userId}?fields=${primaryFields}`;
        const res = await fetch(url, { headers, method: 'GET' });
        if (res.ok) {
            data = await res.json();
        } else {
            const fallbackUrl = `https://www.duolingo.com/2017-06-30/users/${userId}?fields=${fallbackFields}`;
            const fallbackRes = await fetch(fallbackUrl, { headers, method: 'GET' });
            if (!fallbackRes.ok) {
                const text = await fallbackRes.text();
                throw new Error(`Failed to fetch inventory and gems (HTTP ${fallbackRes.status}): ${text}`);
            }
            data = await fallbackRes.json();
        }
    } catch (fetchErr) {
        if (!data) {
            throw fetchErr;
        }
    }

    const gems = typeof data.gems === 'number'
        ? data.gems
        : (typeof data.gemsConfig?.gems === 'number'
            ? data.gemsConfig.gems
            : (typeof data.lingots === 'number' ? data.lingots : 0));

    const inventory = data.inventory || {};
    const regularFreezes = inventory.streak_freeze?.quantity || 0;
    const societyFreezes = inventory.society_streak_freeze?.quantity || 0;
    const totalFreezes = regularFreezes + societyFreezes;

    const pendingRewards = [];
    const seenRewardIds = new Set();

    function addPendingReward(r) {
        if (!r || typeof r !== 'object') return;
        const id = r.id || r.rewardId;
        if (!id || seenRewardIds.has(id)) return;
        // Strictly filter to unconsumed GEM rewards, preserving non-gem items & chests
        if (!r.consumed && isGemReward(r)) {
            seenRewardIds.add(id);
            pendingRewards.push({
                id,
                rewardType: r.rewardType || r.type || 'REWARD',
                currency: r.currency || 'GEMS',
                amount: typeof r.amount === 'number' ? r.amount : (r.gemAmount || null),
                ...r
            });
        }
    }

    // 1. Process standard rewards list
    const rawRewards = data.rewards || [];
    if (Array.isArray(rawRewards)) {
        rawRewards.forEach(addPendingReward);
    } else if (typeof rawRewards === 'object' && rawRewards !== null) {
        Object.entries(rawRewards).forEach(([id, r]) => {
            if (r && typeof r === 'object') {
                addPendingReward({ id: r.id || id, ...r });
            }
        });
    }

    // 2. Process rewardBundles (modern Duolingo rewards)
    const rawBundles = data.rewardBundles || [];
    if (Array.isArray(rawBundles)) {
        rawBundles.forEach(bundle => {
            if (bundle && Array.isArray(bundle.rewards)) {
                bundle.rewards.forEach(addPendingReward);
            }
        });
    }

    // 3. Process achievements for unclaimed tiers
    const unclaimedAchievements = [];
    const rawAchievements = data.achievements || [];
    if (Array.isArray(rawAchievements)) {
        rawAchievements.forEach(ach => {
            if (ach && ach.name) {
                const tier = typeof ach.tier === 'number' ? ach.tier : 0;
                const claimedTier = typeof ach.claimedTier === 'number' ? ach.claimedTier : 0;
                if (tier > claimedTier || ach.hasUnclaimedReward) {
                    unclaimedAchievements.push({
                        name: ach.name,
                        tier,
                        claimedTier,
                        ...ach
                    });
                }
            }
        });
    }

    return {
        userId,
        username: data.username || data.name || userId,
        gems,
        lingots: data.lingots ?? 0,
        gemsConfig: data.gemsConfig || null,
        inventory,
        regularFreezes,
        societyFreezes,
        totalFreezes,
        fromLanguage: data.fromLanguage || 'en',
        learningLanguage: data.learningLanguage || 'es',
        streak: data.streakData?.currentStreak?.length || 0,
        streakData: data.streakData || null,
        rewards: data.rewards || null,
        rewardBundles: data.rewardBundles || null,
        achievements: data.achievements || null,
        pendingRewards,
        unclaimedAchievements
    };
}

/**
 * Claims a gem reward via Duolingo rewards PATCH endpoint
 */
async function claimGemReward(headers, userId, rewardId, languages = {}) {
    const fromLanguage = languages.fromLanguage || 'en';
    const learningLanguage = languages.learningLanguage || 'fr';
    const endpoints = [
        `https://www.duolingo.com/2017-06-30/users/${userId}/rewards/${encodeURIComponent(rewardId)}`,
        `https://www.duolingo.com/2023-05-23/users/${userId}/rewards/${encodeURIComponent(rewardId)}`
    ];

    const payload = {
        consumed: true,
        fromLanguage,
        learningLanguage
    };

    let lastError = null;
    for (const url of endpoints) {
        try {
            const res = await fetch(url, {
                headers,
                method: 'PATCH',
                body: JSON.stringify(payload)
            });

            if (res.ok) {
                try {
                    return await res.json();
                } catch {
                    return { ok: true };
                }
            }
            const text = await res.text();
            lastError = new Error(`Failed to claim reward ${rewardId} (HTTP ${res.status}): ${text}`);
        } catch (err) {
            lastError = err;
        }
    }

    // Fallback: try PUT on rewards consumer endpoint
    try {
        const altUrl = `https://www.duolingo.com/2017-06-30/rewards/users/${userId}/consume/${encodeURIComponent(rewardId)}`;
        const altRes = await fetch(altUrl, {
            headers,
            method: 'PUT',
            body: JSON.stringify(payload)
        });
        if (altRes.ok) {
            return await altRes.json().catch(() => ({ ok: true }));
        }
    } catch {
        // fallback error handled below
    }

    if (lastError) throw lastError;
    throw new Error(`Failed to claim reward ${rewardId}`);
}

/**
 * Claims an achievement tier reward via Duolingo achievements PATCH endpoint
 */
async function claimAchievement(headers, userId, achievementName, languages = {}) {
    const fromLanguage = languages.fromLanguage || 'en';
    const learningLanguage = languages.learningLanguage || 'es';
    const payload = {
        claimed: true,
        fromLanguage,
        learningLanguage
    };

    const endpoints = [
        `https://www.duolingo.com/2017-06-30/users/${userId}/achievements/${encodeURIComponent(achievementName)}`,
        `https://www.duolingo.com/2023-05-23/users/${userId}/achievements/${encodeURIComponent(achievementName)}/claim`
    ];

    for (const url of endpoints) {
        try {
            const res = await fetch(url, {
                headers,
                method: 'PATCH',
                body: JSON.stringify(payload)
            });
            if (res.ok) {
                return await res.json().catch(() => ({ ok: true }));
            }
        } catch {
            // try next endpoint
        }
    }
    return null;
}

/**
 * Purchases or equips a shop item (e.g. streak_freeze, society_streak_freeze)
 */
async function purchaseShopItem(headers, userId, itemName, languages = {}, options = {}) {
    const isFree = options.isFree !== false; // default true for free bypass
    const fromLanguage = languages.fromLanguage || 'en';
    const learningLanguage = languages.learningLanguage || 'fr';

    const endpoints = [
        `https://www.duolingo.com/2023-05-23/users/${userId}/shop-items`,
        `https://www.duolingo.com/2017-06-30/users/${userId}/shop-items`
    ];

    const basePayload = {
        itemName,
        isFree,
        consumed: true,
        fromLanguage,
        learningLanguage
    };

    let lastError = null;
    for (const url of endpoints) {
        try {
            const res = await fetch(url, {
                headers,
                method: 'POST',
                body: JSON.stringify(basePayload)
            });

            if (res.ok) {
                try {
                    return await res.json();
                } catch {
                    return { success: true, itemName };
                }
            }

            const text = await res.text();
            lastError = new Error(`Failed to acquire shop item ${itemName} (HTTP ${res.status}): ${text}`);

            // If isFree failed, try standard purchase if allowed
            if (isFree && options.fallbackPaid !== false) {
                try {
                    const paidRes = await fetch(url, {
                        headers,
                        method: 'POST',
                        body: JSON.stringify({
                            itemName,
                            isFree: false,
                            fromLanguage,
                            learningLanguage
                        })
                    });
                    if (paidRes.ok) {
                        return await paidRes.json();
                    }
                } catch {
                    // ignore and continue
                }
            }
        } catch (err) {
            lastError = err;
        }
    }

    if (lastError) throw lastError;
    throw new Error(`Failed to acquire shop item ${itemName}`);
}

module.exports = {
    fetch,
    cleanString,
    cleanToken,
    decodeBase64Url,
    inspectToken,
    getUserIdFromToken,
    getCredentials,
    getHeaders,
    getLocalTimeInfo,
    parseDateUtc,
    hasPracticedToday,
    getUserLanguages,
    createPracticeSession,
    submitPracticeSession,
    generateRandomLessonXp,
    LEAGUE_NAMES,
    parseLeaderboardData,
    getLeaderboardStatus,
    getUserInventoryAndGems,
    isGemReward,
    claimGemReward,
    claimAchievement,
    purchaseShopItem,
    sleep,
    removeQuotes: cleanString,
    // Dynamic backward-compatible getter for legacy code
    get headers() {
        const { token } = getCredentials();
        return getHeaders(token);
    }
};
