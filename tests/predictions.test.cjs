// node --test tests/predictions.test.cjs
// Only explicitly injected imports are available. No Firebase client is initialized.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const ts = require('typescript');

function load(file, imports, globals = {}) {
  const source = readFileSync(resolve(__dirname, '../src', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const result = {};
  const mockRequire = key => {
    assert.ok(Object.hasOwn(imports, key), 'Unexpected import ' + key);
    return imports[key];
  };
  new Function('exports', 'require', ...Object.keys(globals), outputText)(result, mockRequire, ...Object.values(globals));
  return result;
}

const user = { uid: 'u', email: 'test@example.invalid' };
const player = 'season/s/playerBets/u';
const bets = player + '/roundBetsCollection/16';
const round = 'season/s/rounds/16';
const change = (matchId, homeScore = 1, previous = null) => ({ round: 16, matchId, homeScore, awayScore: 0, previous });
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const docs = {
    'config/season': { activeSeasonId: 's', seasonOpen: true },
    [round]: { startTime: 100 },
  };
  const env = { docs, now: 10, attempts: 0, commits: 0, auth: { currentUser: user } };
  const firestore = {
    doc: (...parts) => parts.filter(p => p !== 'root').join('/'),
    async runTransaction(db, fn) {
      if (env.error) throw { code: env.error };
      for (let attempt = 0; attempt < 5; attempt++) {
        env.attempts++;
        const snapshot = structuredClone(docs);
        const reads = new Set();
        const writes = {};
        const response = await fn({
          async get(path) {
            assert.equal(Object.keys(writes).length, 0);
            reads.add(path);
            return { exists: () => !!snapshot[path], data: () => snapshot[path] };
          },
          set(path, value) { writes[path] = value; },
          update(path, value) {
            assert.ok(snapshot[path]);
            writes[path] = { ...snapshot[path], ...value };
          },
        });
        await env.beforeCommit?.();
        if ([...reads].some(path => JSON.stringify(snapshot[path]) !== JSON.stringify(docs[path]))) continue;
        if (Object.keys(writes).length) env.commits++;
        Object.assign(docs, writes);
        return response;
      }
      throw { code: 'aborted' };
    },
  };
  const predictions = load('lib/predictionSave.ts', {
    'firebase/firestore': firestore,
    './firebase': { db: 'root', auth: env.auth },
    './season': { normalizeSeasonConfig: value => value },
    './serverTime': {
      ensureServerTimeSynced: async () => {},
      getEffectiveDeadlineForUser: (start, uid, extensions) => Math.max(start, extensions?.[uid] ?? 0),
      isDeadlinePassed: deadline => env.now >= deadline,
      getTrustedNow: () => env.now,
    },
  });
  env.save = (...changes) => predictions.savePredictions('s', user, 16, changes, () => true);
  class Storage {
    getItem(id) { return this[id] ?? null; }
    setItem(id, value) { this[id] = value; }
    removeItem(id) { delete this[id]; }
  }
  env.storage = new Storage();
  env.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  env.navigator = { onLine: true };
  const { PredictionQueue } = load('lib/pendingBets.ts', { './predictionSave': predictions }, {
    localStorage: env.storage, window: env.window, navigator: env.navigator, crypto: require('node:crypto').webcrypto,
  });
  env.queue = (season = 's', account = user) => new PredictionQueue(season, account);
  env.reconnect = () => {
    env.navigator.onLine = true;
    env.window.dispatchEvent(new Event('online'));
  };
  return env;
}

test('seven rapid entries persist synchronously, then drain without losing another match', async () => {
  const f = fixture();
  const q = f.queue();
  const stop = q.start();
  for (let i = 0; i < 7; i++) q.submit(change(String(i), i));
  assert.equal(Object.keys(f.storage).length, 7);
  assert.equal(q.snapshot().jobs['16:0'].status, 'saving');
  assert.equal(q.snapshot().confirmed[16], undefined);
  await tick();
  assert.equal(f.docs[player].totalPoints, 0);
  assert.deepEqual(f.docs[bets].bets.map(b => b.homeScore), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(q.snapshot().confirmed[16].length, 7);
  assert.equal(Object.keys(f.storage).length, 0);
  stop();
});

test('competing devices retry from fresh data and preserve existing metadata', async () => {
  const f = fixture();
  const original = { matchId: 'old', points: 3, isUniqueBet: true };
  f.docs[bets] = { bets: [original], createdAt: 1, custom: 42 };
  await Promise.all([f.save(change('a')), f.save(change('b'))]);
  assert.equal(f.attempts, 3);
  assert.deepEqual(f.docs[bets].bets.map(b => b.matchId).sort(), ['a', 'b', 'old']);
  assert.deepEqual(f.docs[bets].bets[0], original);
  assert.equal(f.docs[bets].createdAt, 1);
  assert.equal(f.docs[bets].custom, 42);
});

test('same-match conflicts are explicit and do not block unrelated matches', async () => {
  const f = fixture();
  await f.save(change('a'));
  const prior = { homeScore: 1, awayScore: 0 };
  const results = await Promise.all([f.save(change('a', 2, prior)), f.save(change('a', 3, prior), change('b'))]);
  assert.deepEqual(results.map(r => r.results.get('a')).sort(), ['conflict', 'saved']);
  assert.equal(f.docs[bets].bets.length, 2);
});

test('offline reload only restores the correct user and season, then respects deadline and extension', async () => {
  const f = fixture();
  f.navigator.onLine = false;
  const q = f.queue();
  const stop = q.start();
  q.submit(change('a'));
  assert.equal(q.snapshot().jobs['16:a'].status, 'pending');
  stop();
  for (const other of [f.queue('other'), f.queue('s', { uid: 'other' })]) {
    const end = other.start();
    assert.deepEqual(other.snapshot().jobs, {});
    end();
  }
  f.now = 100;
  const restored = f.queue();
  const end = restored.start();
  f.reconnect();
  await tick();
  assert.equal(restored.snapshot().jobs['16:a'].status, 'closed');
  assert.equal(f.commits, 0);
  f.docs[round].bettingExtensions = { u: 120 };
  restored.submit(change('a'));
  await tick();
  assert.equal(f.commits, 1);
  end();
});

test('a revoked extension causes a transaction retry and prevents a late commit', async () => {
  const f = fixture();
  f.now = 101;
  f.docs[round].bettingExtensions = { u: 150 };
  f.beforeCommit = () => { delete f.docs[round].bettingExtensions; };
  assert.equal((await f.save(change('a'))).results.get('a'), 'closed');
  assert.equal(f.attempts, 2);
  assert.equal(f.commits, 0);
});

test('closing before acknowledgement recovers an already committed score even after closing time', async () => {
  const f = fixture();
  const q = f.queue();
  const stop = q.start();
  f.beforeCommit = stop;
  q.submit(change('a'));
  await tick();
  assert.equal(Object.keys(f.storage).length, 1);
  f.now = 120;
  const restored = f.queue();
  const end = restored.start();
  await tick();
  assert.equal(f.commits, 1);
  assert.equal(Object.keys(f.storage).length, 0);
  assert.deepEqual(restored.snapshot().jobs, {});
  end();
});

test('transient failures retry and permanent failures never report success', async () => {
  const f = fixture();
  const q = f.queue();
  const stop = q.start();
  f.error = 'unavailable';
  q.submit(change('a'));
  await tick();
  assert.equal(q.snapshot().jobs['16:a'].status, 'pending');
  assert.equal(Object.keys(f.storage).length, 1);
  f.error = 'permission-denied';
  f.reconnect();
  await tick();
  assert.equal(q.snapshot().jobs['16:a'].status, 'failed');
  assert.equal(q.snapshot().confirmed[16], undefined);
  f.error = null;
  q.submit(change('a'));
  await tick();
  assert.equal(q.snapshot().confirmed[16][0].homeScore, 1);
  stop();
});

test('a rejected edit survives refresh without retrying or obscuring the server score', async () => {
  const f = fixture();
  const q = f.queue();
  const stop = q.start();
  await f.save(change('a', 2));
  q.submit(change('a', 3));
  await tick();
  stop();
  const restored = f.queue();
  const end = restored.start();
  restored.confirm(16, f.docs[bets].bets);
  await tick();
  assert.equal(f.attempts, 2);
  assert.equal(restored.snapshot().jobs['16:a'].status, 'conflict');
  assert.equal(restored.snapshot().confirmed[16][0].homeScore, 2);
  restored.dismiss('16:a');
  assert.equal(Object.keys(f.storage).length, 0);
  end();
});

test('no writes after an account switch or season closure', async () => {
  const f = fixture();
  f.auth.currentUser = { uid: 'other' };
  await assert.rejects(f.save(change('a')), /Session changed/);
  f.auth.currentUser = user;
  f.docs['config/season'].seasonOpen = false;
  assert.equal((await f.save(change('a'))).results.get('a'), 'closed');
  assert.equal(f.commits, 0);
});

test('unavailable local storage still permits an online save', async () => {
  const f = fixture();
  f.storage.setItem = () => { throw new Error('quota'); };
  const q = f.queue();
  const stop = q.start();
  q.submit(change('a'));
  assert.equal(q.snapshot().jobs['16:a'].durable, false);
  await tick();
  assert.equal(q.snapshot().confirmed[16][0].homeScore, 1);
  stop();
});

test('a delayed response cannot replace a newer server snapshot', async () => {
  const f = fixture();
  const q = f.queue();
  const stop = q.start();
  q.submit(change('a'));
  q.confirm(16, [change('a', 4), change('b')]);
  await tick();
  assert.equal(q.snapshot().confirmed[16][0].homeScore, 4);
  assert.equal(q.snapshot().confirmed[16].length, 2);
  stop();
});

test('match card ignores cache and pending writes and separates entered and saved scores', async () => {
  const { renderToStaticMarkup } = require('react-dom/server');
  const f = fixture();
  const queue = f.queue();
  const stop = queue.start();
  const state = [];
  const effects = [];
  let cursor, sendBets;
  const Panel = load('components/RoundBettingPanel.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    react: {
      useEffect: fn => effects.push(fn),
      useCallback: fn => fn,
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = initial;
        return [state[i], value => { state[i] = value; }];
      },
    },
    '@/contexts/AuthContext': { useAuth: () => ({ user }) },
    '@/contexts/PredictionContext': { usePredictions: () => ({ queue, ...queue.snapshot() }) },
    '@/components/ui/card': { Card: 'div', CardContent: 'div' },
    '@/components/TeamLogo': { default: () => null },
    '@/components/layout/StatusBanner': { default: () => null },
    '@/components/layout/EmptyState': {},
    'lucide-react': require('lucide-react'),
    '@/lib/season': { getSeasonPath: () => 'season/s' },
    '@/lib/firebase': {},
    '@/lib/pendingBets': { predictionKey: (r, id) => r + ':' + id },
    '@/lib/predictionSave': {},
    '@/lib/israelTime': {},
    '@/lib/sorting': { sortMatchesByStartTime: rows => rows },
    '@/lib/serverTime': { ensureServerTimeSynced: async () => {} },
    '@/lib/utils': { cn: () => '' },
    'firebase/firestore': {
      doc: () => ({}), collection: () => ({}),
      getDocs: async () => ({ docs: [{ id: 'a', data: () => ({}) }] }),
      onSnapshot(ref, options, callback) {
        if (options.includeMetadataChanges) sendBets = metadata => callback({ metadata, data: () => ({ bets: [change('a')] }) });
        else options({ exists: () => true, data: () => ({}) });
      },
    },
  }).default;
  const render = () => {
    cursor = 0;
    return renderToStaticMarkup(Panel({ roundNumber: 16, teams: [], roundLabel: '16' }));
  };
  render();
  effects.forEach(fn => fn());
  await tick();
  sendBets({ fromCache: true });
  sendBets({ hasPendingWrites: true });
  assert.doesNotMatch(render(), /נשמר/);
  sendBets({});
  assert.match(render(), /נשמר/);
  f.navigator.onLine = false;
  queue.submit(change('a', 3, { homeScore: 1, awayScore: 0 }));
  assert.match(render(), /ממתין לסנכרון/);
  assert.match(render(), /value="3"/);
  assert.match(render(), /ניחוש שמור: <bdi>1 : 0/);
  assert.doesNotMatch(render(), /נשמר/);
  f.error = 'permission-denied';
  f.reconnect();
  assert.match(render(), /שומר…/);
  await tick();
  assert.match(render(), /השמירה נכשלה/);
  assert.doesNotMatch(render(), /נשמר/);
  stop();
});
