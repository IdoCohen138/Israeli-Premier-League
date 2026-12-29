import { useState, useEffect, useCallback } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { useAuth } from "@/contexts/AuthContext";
import { Check, Clock, ListX, LoaderCircle, CloudOff, CircleAlert } from "lucide-react";
import { Match, Round, Bet, Team } from "@/types";
import { collection, doc, getDocs, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { getSeasonPath } from "@/lib/season";
import { usePredictions } from "@/contexts/PredictionContext";
import { predictionKey } from "@/lib/pendingBets";
import { validScore, type Score } from "@/lib/predictionSave";
import { sortMatchesByStartTime } from "@/lib/sorting";
import {
    ensureServerTimeSynced,
    isDeadlinePassed,
    getEffectiveDeadlineForUser,
    getRemainingTimeLabel,
} from "@/lib/serverTime";
import { formatIsraelDateTime } from "@/lib/israelTime";
import TeamLogo from "@/components/TeamLogo";
import StatusBanner from "@/components/layout/StatusBanner";
import EmptyState from "@/components/layout/EmptyState";
import { cn } from "@/lib/utils";

interface Draft {
    home: string;
    away: string;
    previous: Score | null;
}

interface RoundBettingPanelProps {
    roundNumber: number;
    teams: Team[];
    roundLabel: string;
}

export default function RoundBettingPanel({
    roundNumber,
    teams,
    roundLabel,
}: RoundBettingPanelProps) {
    const { user } = useAuth();
    const [currentRound, setCurrentRound] = useState<Round | null>(null);
    const { queue, jobs, confirmed } = usePredictions();
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    const [syncError, setSyncError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [isBettingAllowed, setIsBettingAllowed] = useState(true);
    const [timeRemaining, setTimeRemaining] = useState('');
    const [hasExtension, setHasExtension] = useState(false);
    const [extensionUntil, setExtensionUntil] = useState('');

    useEffect(() => {
        if (!user) return;
        const ref = doc(db, getSeasonPath(), 'playerBets', user.uid, 'roundBetsCollection', String(roundNumber));
        return onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
            if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
            queue.confirm(roundNumber, (snap.data()?.bets ?? []) as Bet[]);
            setSyncError(false);
        }, () => setSyncError(true));
    }, [queue, roundNumber, user]);

    useEffect(() => {
        if (!user) return;

        let cancelled = false;
        let matchesCache: Match[] | null = null;
        const seasonPath = getSeasonPath();
        const roundRef = doc(db, seasonPath, 'rounds', roundNumber.toString());

        const buildRound = (
            data: Record<string, unknown>,
            matches: Match[]
        ): Round => ({
            number: roundNumber,
            name: (data.name as string) || `מחזור ${roundNumber}`,
            matches: matches.map((m) => m.uid),
            matchesDetails: matches,
            startTime: (data.startTime as string) || '',
            isActive: (data.isActive as boolean) || false,
            bettingExtensions: (data.bettingExtensions as Record<string, string>) || {},
        });

        const applyRound = async (data: Record<string, unknown>) => {
            if (!matchesCache) {
                const matchesSnapshot = await getDocs(
                    collection(db, seasonPath, 'rounds', roundNumber.toString(), 'matches')
                );
                if (cancelled) return;

                matchesCache = sortMatchesByStartTime(
                    matchesSnapshot.docs.map((matchDoc) => ({
                        uid: matchDoc.id,
                        ...matchDoc.data(),
                    })) as Match[]
                );
            }

            const roundData = buildRound(data, matchesCache);
            setCurrentRound(roundData);
            setError(null);
            setLoading(false);
        };

        setLoading(true);
        setError(null);

        ensureServerTimeSynced(user.uid).catch(() => undefined);

        const unsubscribe = onSnapshot(
            roundRef,
            (snapshot) => {
                if (cancelled) return;
                if (!snapshot.exists()) {
                    setCurrentRound(null);
                    setError('המחזור לא קיים');
                    setLoading(false);
                    return;
                }
                applyRound(snapshot.data()).catch((loadError) => {
                    console.error('Error loading round data:', loadError);
                    if (!cancelled) {
                        setError('שגיאה בטעינת נתוני המחזור');
                        setLoading(false);
                    }
                });
            },
            (subError) => {
                console.error('Error subscribing to round:', subError);
                if (!cancelled) {
                    setError('שגיאה בטעינת נתוני המחזור');
                    setLoading(false);
                }
            }
        );

        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [roundNumber, user]);

    const checkBettingStatus = useCallback((round: Round) => {
        if (!round.startTime) {
            setIsBettingAllowed(true);
            setTimeRemaining('');
            setHasExtension(false);
            setExtensionUntil('');
            return;
        }

        try {
            const userExtensionRaw = user?.uid ? round.bettingExtensions?.[user.uid] : undefined;
            const effectiveDeadline = getEffectiveDeadlineForUser(
                round.startTime,
                user?.uid,
                round.bettingExtensions
            );

            const userHasActiveExtension = Boolean(
                userExtensionRaw &&
                    effectiveDeadline === userExtensionRaw &&
                    !isDeadlinePassed(effectiveDeadline)
            );

            if (isDeadlinePassed(effectiveDeadline)) {
                setIsBettingAllowed(false);
                setTimeRemaining('');
                setHasExtension(userHasActiveExtension);
                setExtensionUntil(
                    userHasActiveExtension && typeof effectiveDeadline === 'string'
                        ? effectiveDeadline
                        : ''
                );
                return;
            }

            setIsBettingAllowed(true);
            setTimeRemaining(getRemainingTimeLabel(effectiveDeadline));
            setHasExtension(userHasActiveExtension);
            setExtensionUntil(
                userHasActiveExtension && typeof effectiveDeadline === 'string'
                    ? effectiveDeadline
                    : ''
            );
        } catch (statusError) {
            console.error('Error checking betting status:', statusError);
            setIsBettingAllowed(true);
            setTimeRemaining('');
            setHasExtension(false);
            setExtensionUntil('');
        }
    }, [user?.uid]);

    useEffect(() => {
        if (!currentRound) return;
        checkBettingStatus(currentRound);
        if (!currentRound.startTime || !isBettingAllowed) return;
        const interval = setInterval(() => checkBettingStatus(currentRound), 60000);
        return () => clearInterval(interval);
    }, [currentRound, isBettingAllowed, checkBettingStatus]);

    const editScore = (matchId: string, draft: Draft) => {
        const score = { homeScore: Number(draft.home), awayScore: Number(draft.away) };
        if (!isBettingAllowed) return;
        if (!draft.home || !draft.away || !validScore(score)) {
            setDrafts(prev => ({ ...prev, [matchId]: draft }));
            queue.dismiss(predictionKey(roundNumber, matchId));
            return;
        }
        setDrafts(prev => {
            const next = { ...prev };
            delete next[matchId];
            return next;
        });
        queue.submit({ ...score, matchId, round: roundNumber, previous: draft.previous });
    };

    const getTeamName = (teamId: string) =>
        teams.find((team) => team.uid === teamId)?.name || 'קבוצה לא ידועה';

    const formatDateTime = (dateTimeString: string) =>
        dateTimeString ? formatIsraelDateTime(dateTimeString) : 'לא נקבע';

    if (loading) {
        return (
            <div className="round-betting-panel round-betting-panel--loading">
                <p className="text-sm text-muted-foreground">טוען {roundLabel}...</p>
            </div>
        );
    }

    if (error && !currentRound) {
        return (
            <div className="round-betting-panel">
                <div className="status-banner status-closed text-sm">{error}</div>
            </div>
        );
    }

    return (
        <div className="round-betting-panel">
            {currentRound && currentRound.startTime && (
                <StatusBanner
                    variant={isBettingAllowed ? 'open' : 'closed'}
                    icon={Clock}
                    title={
                        isBettingAllowed
                            ? hasExtension
                                ? 'חלון הימורים פתוח עבורך'
                                : 'הימורים פעילים'
                            : 'ההימורים נסגרו'
                    }
                    description={
                        isBettingAllowed
                            ? hasExtension
                                ? `המנהל פתח עבורך את ההימורים. נותרו ${timeRemaining}`
                                : `נותרו ${timeRemaining} עד סגירה`
                            : 'לא ניתן לשנות או להוסיף הימורים'
                    }
                    meta={
                        hasExtension && extensionUntil
                            ? `הוארך עד: ${formatDateTime(extensionUntil)}`
                            : formatDateTime(currentRound.startTime)
                    }
                />
            )}

            {currentRound && !currentRound.startTime && (
                <StatusBanner
                    variant="info"
                    icon={Clock}
                    title="שעת נעילה לא נקבעה"
                    description="לא ניתן לדעת מתי ייסגרו ההימורים"
                />
            )}

            {syncError && (
                <div role="alert" className="text-sm text-destructive">לא ניתן לעדכן את הניחושים מהשרת. נסו לרענן את הדף.</div>
            )}

            {error && (
                <div className="status-banner status-closed text-sm">{error}</div>
            )}

            {currentRound && (
                <div className="space-y-2">
                    {(currentRound.matchesDetails?.length ?? 0) === 0 ? (
                        <EmptyState
                            icon={ListX}
                            title="אין משחקים במחזור"
                            description="למחזור זה עדיין לא שויכו משחקים. כשהמנהל יוסיף משחקים, תוכל להזין הימורים כאן."
                        />
                    ) : (
                    currentRound.matchesDetails?.map((match) => {
                        const key = predictionKey(roundNumber, match.uid);
                        const savedBet = confirmed[roundNumber]?.find(b => b.matchId === match.uid);
                        const job = jobs[key];
                        const score = job ?? savedBet;
                        const previous = savedBet ? { homeScore: savedBet.homeScore, awayScore: savedBet.awayScore } : null;
                        const draft = drafts[match.uid] ?? {
                            home: String(score?.homeScore ?? ''),
                            away: String(score?.awayScore ?? ''),
                            previous,
                        };
                        const isPending = job?.status === 'saving' || job?.status === 'pending';
                        const isSaved = Boolean(savedBet && !job && !drafts[match.uid]);

                        return (
                            <Card
                                key={match.uid}
                                className={cn(
                                    'match-bet-card',
                                    isPending && 'match-bet-card--pending'
                                )}
                            >
                                <CardContent className="match-bet-card-content">
                                    <div className="match-bet-grid">
                                        <div className="match-bet-side">
                                            <TeamLogo teamId={match.homeTeamId} size="sm" />
                                            <span className="match-bet-team-name">
                                                {getTeamName(match.homeTeamId)}
                                            </span>
                                        </div>

                                        <div className="match-bet-scores">
                                            <input
                                                type="number"
                                                min="0"
                                                max="20"
                                                data-match={`${roundNumber}-${match.uid}-home`}
                                                className="bet-input bet-input--match"
                                                placeholder="?"
                                                value={draft.home}
                                                disabled={!isBettingAllowed || isPending}
                                                aria-label={`תוצאה בית ${getTeamName(match.homeTeamId)}`}
                                                onChange={e => editScore(match.uid, { ...draft, home: e.target.value })}
                                            />
                                            <span className="match-bet-colon" aria-hidden="true">
                                                {isSaved ? <Check size={12} strokeWidth={3} className="match-bet-saved-icon" /> : ':'}
                                            </span>
                                            <input
                                                type="number"
                                                min="0"
                                                max="20"
                                                data-match={`${roundNumber}-${match.uid}-away`}
                                                className="bet-input bet-input--match"
                                                placeholder="?"
                                                value={draft.away}
                                                disabled={!isBettingAllowed || isPending}
                                                aria-label={`תוצאה חוץ ${getTeamName(match.awayTeamId)}`}
                                                onChange={e => editScore(match.uid, { ...draft, away: e.target.value })}
                                            />
                                        </div>

                                        <div className="match-bet-side">
                                            <TeamLogo teamId={match.awayTeamId} size="sm" />
                                            <span className="match-bet-team-name">
                                                {getTeamName(match.awayTeamId)}
                                            </span>
                                        </div>
                                    </div>
                                    <div role="status" className="mt-1 flex flex-wrap items-center justify-center gap-x-2 text-xs text-muted-foreground empty:hidden">
                                        {isSaved && <span className="match-bet-saved-icon">נשמר</span>}
                                        {job?.status === 'saving' && (
                                            <span className="inline-flex items-center gap-1"><LoaderCircle size={12} className="animate-spin" />שומר…</span>
                                        )}
                                        {job?.status === 'pending' && (
                                            <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                                                <CloudOff size={12} />ממתין לסנכרון
                                            </span>
                                        )}
                                        {isPending && !job.durable && <span>יש להשאיר את הדף פתוח</span>}
                                        {job && !isPending && (
                                            <>
                                                <span className="inline-flex items-center gap-1 text-destructive">
                                                    <CircleAlert size={12} />השמירה נכשלה
                                                    {job.status === 'closed' && ' — ההימורים נסגרו'}
                                                    {job.status === 'conflict' && ' — הניחוש השתנה במכשיר אחר'}
                                                </span>
                                                {isBettingAllowed && job.status !== 'closed' && (
                                                    <button type="button" className="underline" onClick={() => editScore(match.uid, draft)}>
                                                        {job.status === 'conflict' ? 'שמור בכל זאת' : 'נסה שוב'}
                                                    </button>
                                                )}
                                                <button type="button" className="underline" onClick={() => queue.dismiss(key)}>בטל שינוי</button>
                                            </>
                                        )}
                                        {drafts[match.uid] && <span>{draft.home && draft.away ? 'יש להזין מספר שלם בין 0 ל־20' : 'ניחוש חלקי'}</span>}
                                        {!isSaved && (job || drafts[match.uid]) && (
                                            savedBet ? <span>ניחוש שמור: <bdi>{savedBet.homeScore} : {savedBet.awayScore}</bdi></span>
                                                : <span>אין אישור שמירה</span>
                                        )}
                                    </div>
                                </CardContent>
                            </Card>
                        );
                    })
                    )}
                </div>
            )}
        </div>
    );
}

