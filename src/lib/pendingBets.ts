import type { Bet, User } from '../types';
import { sameScore, savePredictions, validScore, type Prediction, type SaveResult } from './predictionSave';

type Failure = Exclude<SaveResult, 'saved'>;
type Job = Prediction & {
  id: string;
  status: 'saving' | 'pending' | Failure;
  durable: boolean;
};

interface State {
  jobs: Record<string, Job>;
  confirmed: Record<number, Bet[]>;
}

export const predictionKey = (round: number, matchId: string) => round + ':' + matchId;

const transient = new Set([
  'unavailable', 'aborted', 'deadline-exceeded', 'resource-exhausted', 'internal', 'unknown', 'cancelled',
]);

function forget(job: Job) {
  if (!job.durable) return;
  try { localStorage.removeItem(job.id); } catch { /* A replay checks the server first. */ }
}

// One instance per signed-in user and season, outside the route lifecycle.
export class PredictionQueue {
  private prefix: string;
  private state: State = { jobs: {}, confirmed: {} };
  private listeners = new Set<() => void>();
  private running = new Set<number>();
  private retry = new Map<number, number>();
  private delays = new Map<number, number>();
  private active = false;

  constructor(private season: string, private user: User) {
    this.prefix = 'prediction:v1:' + JSON.stringify([season, user.uid]) + ':';
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(jobs: State['jobs'], confirmed = this.state.confirmed) {
    this.state = { jobs, confirmed };
    this.listeners.forEach(listener => listener());
  }

  confirm(round: number, bets: Bet[]) {
    const jobs = { ...this.state.jobs };
    for (const bet of bets) {
      const key = predictionKey(round, bet.matchId);
      const job = jobs[key];
      if (job && job.status !== 'saving' && job.status !== 'pending' && sameScore(job, bet)) {
        forget(job);
        delete jobs[key];
      }
    }
    this.publish(jobs, { ...this.state.confirmed, [round]: bets });
  }

  start = () => {
    this.active = true;
    const jobs = { ...this.state.jobs };
    try {
      for (const id of Object.keys(localStorage)) {
        if (!id.startsWith(this.prefix)) continue;
        try {
          const p: Prediction & { failure?: Failure } = JSON.parse(localStorage.getItem(id) ?? 'null');
          if (!p || !Number.isInteger(p.round) || typeof p.matchId !== 'string' ||
              !validScore(p) || !(p.previous === null || (p.previous && validScore(p.previous)))) continue;
          const key = predictionKey(p.round, p.matchId);
          // An older failed draft from another tab must not block an unsent edit.
          if (!jobs[key] || (!p.failure && !['pending', 'saving'].includes(jobs[key].status))) {
            jobs[key] = { ...p, id, status: p.failure ?? 'pending', durable: true };
          }
        } catch { /* One corrupt entry must not block recovery of other matches. */ }
      }
    } catch { /* Storage may be disabled. Online saves still work. */ }
    this.publish(jobs);
    window.addEventListener('online', this.resume);
    window.addEventListener('pageshow', this.resume);
    window.addEventListener('offline', this.offline);
    this.resume();
    return () => {
      this.active = false;
      window.removeEventListener('online', this.resume);
      window.removeEventListener('pageshow', this.resume);
      window.removeEventListener('offline', this.offline);
      this.retry.forEach(timer => window.clearTimeout(timer));
      this.retry.clear();
    };
  };

  private offline = () => {
    const jobs = { ...this.state.jobs };
    for (const [key, job] of Object.entries(jobs)) {
      if (job.status === 'saving') jobs[key] = { ...job, status: 'pending' };
    }
    this.publish(jobs);
  };

  private resume = () => {
    this.retry.forEach(timer => window.clearTimeout(timer));
    this.retry.clear();
    for (const job of Object.values(this.state.jobs)) {
      if (job.status === 'pending') void this.flush(job.round);
    }
  };

  submit(change: Prediction) {
    const key = predictionKey(change.round, change.matchId);
    const current = this.state.jobs[key];
    if (current?.status === 'saving' || current?.status === 'pending') return;
    // Separate keys prevent one tab's acknowledgement deleting another tab's edit.
    const id = this.prefix + crypto.getRandomValues(new Uint32Array(4)).join('-');
    let durable = true;
    try { localStorage.setItem(id, JSON.stringify(change)); }
    catch { durable = false; }
    if (current) forget(current);
    const job: Job = { ...change, id, durable, status: 'pending' };
    this.publish({ ...this.state.jobs, [key]: job });
    void this.flush(change.round);
  }

  dismiss(key: string) {
    const jobs = { ...this.state.jobs };
    if (jobs[key]?.status === 'pending' || jobs[key]?.status === 'saving') return;
    if (jobs[key]) forget(jobs[key]);
    delete jobs[key];
    this.publish(jobs);
  }

  private async flush(round: number) {
    if (!this.active || !navigator.onLine || this.running.has(round) || this.retry.has(round)) return;
    const batch = Object.entries(this.state.jobs).filter(([, j]) => j.round === round && j.status === 'pending');
    if (!batch.length) return;

    this.running.add(round);
    const jobs = { ...this.state.jobs };
    for (const [key, job] of batch) jobs[key] = { ...job, status: 'saving' };
    this.publish(jobs);
    const before = this.state.confirmed[round];
    let response: Awaited<ReturnType<typeof savePredictions>> | undefined;
    let retry = false;
    try {
      response = await savePredictions(this.season, this.user, round, batch.map(([, j]) => j), () => this.active);
    } catch (error) {
      retry = !navigator.onLine || transient.has((error as { code?: string })?.code ?? '');
    }
    this.running.delete(round);
    if (!this.active) return;

    const next = { ...this.state.jobs };
    for (const [key, job] of batch) {
      const status = response?.results.get(job.matchId) ?? (retry ? 'pending' : 'failed');
      if (status === 'saved') {
        forget(job);
        delete next[key];
      } else {
        next[key] = { ...job, status };
        if (status !== 'pending' && job.durable) {
          // Retain a rejected draft for review across reloads, never auto-retry it.
          try { localStorage.setItem(job.id, JSON.stringify({ ...job, failure: status })); }
          catch { forget(job); }
        }
      }
    }
    // A listener may have received a newer server snapshot while awaiting the commit.
    const confirmed = this.state.confirmed;
    let bets = response?.bets;
    if (bets && confirmed[round] !== before) {
      bets = [...confirmed[round]];
      for (const [, job] of batch) {
        const saved = response?.bets.find(b => b.matchId === job.matchId);
        const index = bets.findIndex(b => b.matchId === job.matchId);
        if (saved && sameScore(bets[index], job.previous)) bets[index < 0 ? bets.length : index] = saved;
      }
    }
    this.publish(next, bets ? { ...confirmed, [round]: bets } : confirmed);
    if (retry) {
      const delay = Math.min((this.delays.get(round) ?? 500) * 2, 30000);
      this.delays.set(round, delay);
      this.retry.set(round, window.setTimeout(() => {
        this.retry.delete(round);
        void this.flush(round);
      }, delay));
    } else {
      this.delays.delete(round);
      void this.flush(round);
    }
  }
}
