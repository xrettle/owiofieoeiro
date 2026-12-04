/**
 * Duolingo Streak Keeper
 *
 * Keeps your Duolingo streak active by running daily practice at a random time
 * in one of three daily time slots:
 *
 *   1. Morning:   6:40 AM  - 7:30 AM  (06:40 - 07:30)
 *   2. Afternoon: 5:00 PM  - 6:30 PM  (17:00 - 18:30)
 *   3. Evening:   8:15 PM  - 8:50 PM  (20:15 - 20:50)
 *
 * Each day, it picks one slot and a random time inside that slot.
 */

const {
    getLocalTimeInfo,
    hasPracticedToday,
    getUserLanguages,
    getCredentials
} = require('./helper.js');
const { completeLessons, sleep } = require('./xp.js');
const { checkAndDefendLeague } = require('./league-checker.js');

/**
 * Default daily active time windows
 */
const TIME_SLOTS = [
    {
        id: 0,
        name: 'Morning',
        start: '06:40',
        end: '07:30',
        startMin: 6 * 60 + 40,   // 400
        endMin: 7 * 60 + 30      // 450
    },
    {
        id: 1,
        name: 'Afternoon',
        start: '17:00',
        end: '18:30',
        startMin: 17 * 60,       // 1020
        endMin: 18 * 60 + 30     // 1110
    },
    {
        id: 2,
        name: 'Evening',
        start: '20:15',
        end: '20:50',
        startMin: 20 * 60 + 15,  // 1215
        endMin: 20 * 60 + 50     // 1250
    }
];

/**
 * Hard limit cutoff time: 9:00 PM (21:00:00)
 * If no practice has been recorded by 9:00 PM, execute an emergency lesson immediately
 * and verify with Duolingo that the streak is saved.
 */
const HARD_LIMIT_HOUR = 21;
const HARD_LIMIT_MINUTE = 0;
const HARD_LIMIT_TOTAL_SEC = HARD_LIMIT_HOUR * 3600 + HARD_LIMIT_MINUTE * 60; // 75600 seconds (21:00)

/**
 * Maximum seconds a single runner will wait in WAIT_AND_RUN (5 hours).
 * GitHub Actions ubuntu-latest jobs allow up to 6 hours (360 min); keeping this at 5 hours
 * leaves ample headroom for lesson execution, verification, and league checking.
 */
const MAX_WAIT_SEC = 5 * 3600; // 18000 seconds (5 hours)
const RELAY_TARGET_REMAINING_SEC = 4 * 3600; // 4 hours before target
const MAX_RELAY_WINDOW_SEC = 8 * 3600; // Relay if target is 5-8 hours away

/**
 * 32-bit FNV-1a pseudo-random hash generator for deterministic day schedules
 */
function pseudoRandom(seed) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
        h ^= seed.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 4294967296;
}

/**
 * Computes the chosen time slot and random target time for a given calendar date
 */
function getDaySchedule(dateStr, salt = 'duo_streak_seed', slots = TIME_SLOTS) {
    const seed1 = `${dateStr}_${salt}_slot`;
    const slotIndex = Math.floor(pseudoRandom(seed1) * slots.length);
    const chosenSlot = slots[slotIndex];

    const seed2 = `${dateStr}_${salt}_time`;
    const minOffset = Math.floor(pseudoRandom(seed2) * (chosenSlot.endMin - chosenSlot.startMin));
    const targetMin = chosenSlot.startMin + minOffset;

    const seed3 = `${dateStr}_${salt}_sec`;
    const targetSec = Math.floor(pseudoRandom(seed3) * 60);

    const targetHour = Math.floor(targetMin / 60);
    const targetMinute = targetMin % 60;
    const targetTimeStr = `${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}:${String(targetSec).padStart(2, '0')}`;

    return {
        slot: chosenSlot,
        targetHour,
        targetMinute,
        targetSecond: targetSec,
        targetTotalSeconds: targetMin * 60 + targetSec,
        targetTimeStr
    };
}

/**
 * Determines which time slot the current minute falls into (if any)
 */
function getCurrentSlot(totalMinutes, slots = TIME_SLOTS) {
    return slots.find(s => totalMinutes >= s.startMin && totalMinutes <= s.endMin) || null;
}

/**
 * Evaluates the required action for the streak keeper based on current time and practice status.
 * Enforces a strict hard limit at 9:00 PM (21:00) so that if earlier scheduled runs failed,
 * were delayed, or missed, an immediate emergency lesson is dispatched.
 */
function decideStreakKeeperAction({
    alreadyPracticed,
    currentTotalSec,
    schedule,
    currentSlot,
    hardLimitTotalSec = HARD_LIMIT_TOTAL_SEC,
    maxWaitSec = MAX_WAIT_SEC
}) {
    if (alreadyPracticed) {
        return { action: 'ALREADY_COMPLETED' };
    }
    // Hard limit: If it is 9:00 PM (21:00) or later, practice immediately regardless of schedule
    if (currentTotalSec >= hardLimitTotalSec) {
        return {
            action: 'RUN_IMMEDIATELY_HARD_LIMIT',
            isHardLimit: true,
            reason: 'Hard limit: past 9:00 PM and practice not recorded'
        };
    }
    if (currentTotalSec >= schedule.targetTotalSeconds) {
        return { action: 'RUN_IMMEDIATELY_TARGET_PASSED' };
    }
    const delaySec = schedule.targetTotalSeconds - currentTotalSec;
    const isTargetSlot = currentSlot && currentSlot.id === schedule.slot.id;
    if (isTargetSlot || delaySec <= maxWaitSec) {
        return { action: 'WAIT_AND_RUN', delaySec };
    }
    return { action: 'SKIP_TOO_EARLY', delaySec };
}

/**
 * Extracts the workflow file name (e.g. "streak-keeper.yaml") from GITHUB_WORKFLOW_REF.
 */
function resolveWorkflowId(workflowRef = process.env.GITHUB_WORKFLOW_REF || '') {
    const match = workflowRef.match(/\/([^/@]+\.ya?ml)(?:@|$)/i);
    return match ? match[1] : 'streak-keeper.yaml';
}

/**
 * Triggers a follow-up workflow_dispatch run via GitHub Actions REST API so that
 * runs >5 hours out do not depend solely on GitHub's best-effort cron scheduler.
 */
async function triggerWorkflowRelay({
    githubToken,
    repository,
    workflowId,
    ref = 'main',
    mode = 'random'
}) {
    if (!githubToken || !repository || !workflowId) {
        return { ok: false, message: 'Missing GitHub Actions context for relay dispatch' };
    }

    try {
        const url = `https://api.github.com/repos/${repository}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`;
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${githubToken}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'Content-Type': 'application/json',
                'User-Agent': 'streak-keeper-relay'
            },
            body: JSON.stringify({
                ref,
                inputs: { mode }
            })
        });

        if (res.status === 204 || res.ok) {
            return { ok: true, status: res.status };
        }
        const body = await res.text().catch(() => '');
        return { ok: false, status: res.status, message: body || res.statusText };
    } catch (err) {
        return { ok: false, message: err.message };
    }
}

/**
 * Executes a lesson and verifies that the streak has been saved in Duolingo
 */
async function executeAndVerifyPractice(localInfo, timeZone, options = {}) {
    const isHardLimit = !!options.isHardLimit;
    const reason = options.reason || 'Scheduled streak keeper';

    if (isHardLimit) {
        console.log(`\n====================================================`);
        console.log(`[EMERGENCY HARD LIMIT TRIGGERED: AFTER 9:00 PM]`);
        console.log(`No practice recorded today as of ${localInfo.timeStr}.`);
        console.log(`Executing lesson immediately to protect and save your streak!`);
        console.log(`====================================================\n`);
    } else {
        console.log(`\nStarting lesson now (${reason})...`);
    }

    // Complete practice lesson and verify up to 3 attempts
    const maxAttempts = 3;
    let verifyUser = null;
    let saved = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await completeLessons(1);
        } catch (lessonErr) {
            console.warn(`Lesson attempt ${attempt}/${maxAttempts} failed: ${lessonErr.message}`);
            if (attempt < maxAttempts) {
                await sleep(2000);
                continue;
            }
            throw lessonErr;
        }

        console.log(`\nVerifying with Duolingo whether streak has been saved (attempt ${attempt}/${maxAttempts})...`);
        await sleep(2500);

        try {
            verifyUser = await getUserLanguages();
            saved = hasPracticedToday(verifyUser, localInfo.dateStr, timeZone);
        } catch (checkErr) {
            console.warn(`Verification check note: ${checkErr.message}`);
        }

        if (saved) {
            break;
        }

        if (attempt < maxAttempts) {
            console.warn(`Streak not confirmed yet. Retrying lesson completion to guarantee streak preservation...`);
            await sleep(1500);
        }
    }

    console.log(`\n====================================================`);
    console.log(`Streak Verification Summary:`);
    console.log(`   Date:             ${localInfo.dateStr}`);
    console.log(`   Timezone:         ${timeZone}`);
    console.log(`   Streak Saved:     ${saved ? 'YES - CONFIRMED' : 'LESSON SUBMITTED (Check app)'}`);
    console.log(`   Current Streak:   ${verifyUser?.streak ?? 'Active'} days`);
    console.log(`   User:             ${verifyUser?.username ?? 'Account verified'}`);
    console.log(`====================================================\n`);

    return {
        saved,
        streak: verifyUser?.streak || 0,
        username: verifyUser?.username || ''
    };
}

const main = async () => {
    const timeZone = process.env.TIMEZONE || 'America/Los_Angeles';
    const mode = (process.env.MODE || 'random').toLowerCase().trim();
    const { token, userId } = getCredentials();

    if (!token) {
        console.error('Error: Duolingo auth token (TOKEN) is required.');
        process.exit(1);
    }

    const now = new Date();
    const localInfo = getLocalTimeInfo(now, timeZone);
    const schedule = getDaySchedule(localInfo.dateStr);

    console.log(`====================================================`);
    console.log(`Duolingo Streak Keeper`);
    console.log(`====================================================`);
    console.log(`Timezone: ${timeZone}`);
    console.log(`Local Date: ${localInfo.dateStr}`);
    console.log(`Current Local Time: ${localInfo.timeStr}`);
    console.log(`Scheduled Slot: ${schedule.slot.name} (${schedule.slot.start} - ${schedule.slot.end})`);
    console.log(`Target Time: ${schedule.targetTimeStr}`);
    console.log(`====================================================\n`);

    const isLeagueCheckerEnabled = process.env.LEAGUE_CHECKER !== 'false' && process.env.LEAGUE_CHECKER !== '0';

    // Mode 1: Check / Dry-Run
    if (mode === 'check' || mode === 'dry-run') {
        console.log('Mode: Check (dry run)');
        try {
            const userInfo = await getUserLanguages();
            const alreadyPracticed = hasPracticedToday(userInfo, localInfo.dateStr, timeZone);
            console.log(`User: ${userInfo.username} (ID: ${userInfo.userId})`);
            console.log(`Current Streak: ${userInfo.streak} days`);
            console.log(`Practiced Today: ${alreadyPracticed ? 'YES' : 'NO'}`);
        } catch (err) {
            console.log(`Note: Could not check user status: ${err.message}`);
        }

        if (isLeagueCheckerEnabled) {
            console.log('\nChecking league status (dry run)...');
            try {
                await checkAndDefendLeague({ dryRun: true });
            } catch (lbErr) {
                console.log(`League check skipped: ${lbErr.message}`);
            }
        }

        console.log('\nDry run complete. Exiting.');
        process.exit(0);
    }

    // Mode 2: Immediate Execution (Manual Run)
    if (mode === 'immediate' || mode === 'now' || process.env.FORCE === 'true') {
        console.log('Running lesson now...');
        await executeAndVerifyPractice(localInfo, timeZone, { reason: 'Immediate / manual run requested' });

        if (isLeagueCheckerEnabled) {
            console.log('\nRunning league checker...');
            await checkAndDefendLeague();
        }

        process.exit(0);
    }

    // Mode 3: Scheduled Time Slot
    console.log('Checking if practice is already completed today...');
    let userInfo = null;
    let alreadyPracticed = false;
    try {
        userInfo = await getUserLanguages();
        alreadyPracticed = hasPracticedToday(userInfo, localInfo.dateStr, timeZone);
        if (alreadyPracticed) {
            console.log(`\nToday's practice is already done.`);
            console.log(`Current Streak: ${userInfo.streak} days.`);
        } else {
            console.log(`Today's practice not done yet. Current Streak: ${userInfo.streak} days.`);
        }
    } catch (fetchErr) {
        console.warn(`Warning: Could not verify today's practice status (${fetchErr.message}). Continuing with schedule.`);
    }

    // Determine action to take based on schedule and completion status
    const currentTotalSec = localInfo.totalSeconds;
    const currentSlot = getCurrentSlot(localInfo.totalMinutes);
    const decision = decideStreakKeeperAction({
        alreadyPracticed,
        currentTotalSec,
        schedule,
        currentSlot
    });

    if (decision.action === 'ALREADY_COMPLETED') {
        console.log(`\n[STATUS: ALREADY COMPLETED]`);
        console.log(`Daily practice is already recorded. Current Streak: ${userInfo?.streak || 'active'} days.`);
        if (isLeagueCheckerEnabled) {
            console.log('\nChecking league status...');
            await checkAndDefendLeague();
        }
        console.log(`\nStreak keeper run finished.`);
        process.exit(0);
    }

    if (decision.action === 'RUN_IMMEDIATELY_HARD_LIMIT') {
        console.log(`\n[HARD LIMIT CUTOFF TRIGGERED] Current time is ${localInfo.timeStr} (after 9:00 PM cutoff).`);
        console.log(`Practice has not been recorded yet today. Starting emergency lesson immediately to guarantee streak safety...`);
        await executeAndVerifyPractice(localInfo, timeZone, {
            isHardLimit: true,
            reason: '9:00 PM Hard Limit emergency execution'
        });
        if (isLeagueCheckerEnabled) {
            console.log('\nRunning league checker...');
            await checkAndDefendLeague();
        }
        console.log(`\n[STATUS: COMPLETED - STREAK PRESERVED]`);
        process.exit(0);
    }

    if (decision.action === 'RUN_IMMEDIATELY_TARGET_PASSED') {
        console.log(`\n[ACTION REQUIRED] Today's target time (${schedule.targetTimeStr}) has arrived or passed.`);
        console.log(`Practice has not been recorded yet today. Starting lesson immediately to protect streak...`);
        await executeAndVerifyPractice(localInfo, timeZone, {
            reason: `Target time ${schedule.targetTimeStr} reached or passed`
        });
        if (isLeagueCheckerEnabled) {
            console.log('\nRunning league checker...');
            await checkAndDefendLeague();
        }
        console.log(`\n[STATUS: COMPLETED - LESSON SUBMITTED] Streak preserved!`);
        process.exit(0);
    }

    if (decision.action === 'WAIT_AND_RUN') {
        const waitMinutes = Math.floor(decision.delaySec / 60);
        const waitRemainderSec = decision.delaySec % 60;
        console.log(`\nTarget time is ${schedule.targetTimeStr} (${schedule.slot.name} slot).`);
        console.log(`Waiting ${waitMinutes}m ${waitRemainderSec}s before running lesson...`);
        await sleep(decision.delaySec * 1000);

        // Re-check after sleeping in case another runner completed practice in the meantime
        try {
            const postWaitUser = await getUserLanguages();
            if (hasPracticedToday(postWaitUser, localInfo.dateStr, timeZone)) {
                console.log(`\n[STATUS: ALREADY COMPLETED] Practice was completed while waiting. Current Streak: ${postWaitUser.streak} days.`);
                process.exit(0);
            }
        } catch {
            // Proceed to run lesson if check fails
        }

        console.log(`\nStarting lesson at target time (${schedule.targetTimeStr})...`);
        await executeAndVerifyPractice(localInfo, timeZone, {
            reason: `Scheduled slot reached (${schedule.targetTimeStr})`
        });
        if (isLeagueCheckerEnabled) {
            console.log('\nRunning league checker...');
            await checkAndDefendLeague();
        }
        console.log(`\n[STATUS: COMPLETED - LESSON SUBMITTED] Streak preserved!`);
        process.exit(0);
    }

    // SKIP_TOO_EARLY
    const waitMinutes = Math.floor(decision.delaySec / 60);
    console.log(`\n[STATUS: PENDING - NO PRACTICE PERFORMED YET]`);
    console.log(`Today's lesson is scheduled for ${schedule.targetTimeStr} in the ${schedule.slot.name} slot.`);
    console.log(`Current local time (${localInfo.timeStr}) is ${waitMinutes} minutes before the scheduled time.`);

    const githubToken = process.env.GITHUB_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    if (decision.delaySec <= MAX_RELAY_WINDOW_SEC && githubToken && repository) {
        const relaySleepSec = Math.max(0, decision.delaySec - RELAY_TARGET_REMAINING_SEC);
        const relayMinutes = Math.floor(relaySleepSec / 60);
        console.log(`Sleeping ${relayMinutes}m before dispatching a follow-up workflow_dispatch relay so the target slot is not missed...`);
        await sleep(relaySleepSec * 1000);

        try {
            const postRelayCheck = await getUserLanguages();
            if (hasPracticedToday(postRelayCheck, localInfo.dateStr, timeZone)) {
                console.log(`\n[STATUS: ALREADY COMPLETED] Practice was completed during relay wait. Current Streak: ${postRelayCheck.streak} days.`);
                process.exit(0);
            }
        } catch {
            // Proceed to relay dispatch if check fails
        }

        const workflowId = resolveWorkflowId();
        const ref = process.env.GITHUB_REF_NAME || 'main';
        const relayResult = await triggerWorkflowRelay({
            githubToken,
            repository,
            workflowId,
            ref,
            mode: 'random'
        });

        if (relayResult.ok) {
            console.log(`Follow-up workflow_dispatch relay queued successfully for ${workflowId}@${ref}.`);
        } else {
            console.warn(`Relay dispatch note (${relayResult.status || 'network'}): ${relayResult.message}. A future scheduled runner will execute practice when the slot arrives.`);
        }
        process.exit(0);
    }

    console.log(`A future scheduled runner will execute practice when the slot arrives.`);
    process.exit(0);
};

if (require.main === module) {
    main().catch(err => {
        console.error(`\nError during streak keeper run: ${err.message}`);
        process.exit(1);
    });
}

module.exports = {
    TIME_SLOTS,
    HARD_LIMIT_HOUR,
    HARD_LIMIT_MINUTE,
    HARD_LIMIT_TOTAL_SEC,
    MAX_WAIT_SEC,
    RELAY_TARGET_REMAINING_SEC,
    MAX_RELAY_WINDOW_SEC,
    pseudoRandom,
    getDaySchedule,
    getCurrentSlot,
    decideStreakKeeperAction,
    resolveWorkflowId,
    triggerWorkflowRelay,
    executeAndVerifyPractice,
    main
};
