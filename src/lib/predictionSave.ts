import { doc, runTransaction } from 'firebase/firestore';
import type { Bet, PlayerBets, User } from '../types';
import { auth, db } from './firebase';
import { normalizeSeasonConfig } from './season';
import { ensureServerTimeSynced, getEffectiveDeadlineForUser, getTrustedNow, isDeadlinePassed } from './serverTime';

export type Score = Pick<Bet, 'homeScore' | 'awayScore'>;
export interface Prediction extends Score {
  matchId: string;
  round: number;
  previous: Score | null;
}

export function sameScore(a?: Score | null, b?: Score | null) {
  return a?.homeScore === b?.homeScore && a?.awayScore === b?.awayScore;
}

export function validScore(score: Score) {
  return [score.homeScore, score.awayScore].every(n => Number.isInteger(n) && n >= 0 && n <= 20);
}

export type SaveResult = 'saved' | 'conflict' | 'closed' | 'failed';

// Drain one round at a time. Firestore reruns the entire callback on contention,
// including the deadline and original-score checks.
export async function savePredictions(
  season: string, user: User, round: number, changes: Prediction[], active: () => boolean
) {
  await ensureServerTimeSynced(user.uid);
  const roundRef = doc(db, 'season', season, 'rounds', String(round));
  const playerRef = doc(db, 'season', season, 'playerBets', user.uid);
  const betsRef = doc(playerRef, 'roundBetsCollection', String(round));
  const displayName = user.displayName || user.email;

  return runTransaction(db, async tx => {
    const [config, roundDoc, betsDoc] = await Promise.all([
      tx.get(doc(db, 'config/season')), tx.get(roundRef), tx.get(betsRef),
    ]);
    const player = betsDoc.exists() ? undefined : await tx.get(playerRef);
    if (!active() || auth.currentUser?.uid !== user.uid) throw new Error('Session changed');
    const { activeSeasonId, seasonOpen } = normalizeSeasonConfig(config.data() ?? {});
    const data = roundDoc.data();
    const deadline = data?.startTime && getEffectiveDeadlineForUser(data.startTime, user.uid, data.bettingExtensions);
    const closed = !seasonOpen || activeSeasonId !== season || !data || (deadline && isDeadlinePassed(deadline));
    const bets: Bet[] = [...(betsDoc.data()?.bets ?? [])];
    const results = new Map<string, SaveResult>();
    let changed = false;
    for (const change of changes) {
      const { matchId, homeScore, awayScore, previous } = change;
      const index = bets.findIndex(b => b.matchId === matchId);
      const existing = bets[index];
      // A prior commit may have succeeded just before the browser closed.
      if (sameScore(existing, change)) {
        results.set(matchId, 'saved');
      } else if (closed) {
        results.set(matchId, 'closed');
      } else if (!validScore(change) || (Array.isArray(data.matches) && !data.matches.includes(matchId))) {
        results.set(matchId, 'failed');
      } else if (!sameScore(existing, previous)) {
        results.set(matchId, 'conflict');
      } else {
        bets[index < 0 ? bets.length : index] = {
          userId: user.uid, round, matchId, homeScore, awayScore,
          points: 0, isExactResult: false, isCorrectDirection: false,
        };
        changed = true;
        results.set(matchId, 'saved');
      }
    }

    if (changed) {
      const now = getTrustedNow();
      const fields = { displayName, updatedAt: now };
      if (player) {
        if (player.exists()) {
          tx.update(playerRef, fields);
        } else {
          const initial: PlayerBets = {
            ...fields, seasonId: season, seasonName: season, createdAt: now,
            preSeasonBets: {}, totalPoints: 0, preSeasonPoints: 0, roundPoints: {},
            correctPredictions: 0, exactPredictions: 0,
          };
          tx.set(playerRef, initial);
        }
        tx.set(betsRef, { ...fields, bets, createdAt: now });
      } else {
        tx.update(betsRef, { ...fields, bets });
      }
    }
    return { results, bets };
  });
}
