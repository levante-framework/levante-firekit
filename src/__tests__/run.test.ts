import { FirebaseError } from '@firebase/util';
import { getAuth } from 'firebase/auth';
import { collection, doc, setDoc, writeBatch } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ComputedScores,
  RoarRun,
  SCORING_TIMEOUT_MS,
  convertTrialToFirestore,
  retryOnPermissionDenied,
} from '../firestore/app/run';

vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  doc: vi.fn(),
  setDoc: vi.fn(),
  writeBatch: vi.fn(),
  increment: vi.fn(),
  arrayUnion: vi.fn(),
  getDoc: vi.fn(),
  updateDoc: vi.fn(),
  serverTimestamp: vi.fn(() => 'server-timestamp'),
}));

describe('convertTrialToFirestore', () => {
  it('removes all undefined properties', () => {
    const trialData = {
      a: 1,
      b: undefined,
      c: {
        d: 2,
        e: undefined,
        f: {
          g: 3,
          h: undefined,
        },
      },
    };

    const expected = {
      a: 1,
      c: {
        d: 2,
        f: {
          g: 3,
        },
      },
    };

    expect(convertTrialToFirestore(trialData)).toEqual(expected);
  });
});

describe('retryOnPermissionDenied', () => {
  it('does not refresh auth when the write succeeds', async () => {
    const operation = vi.fn().mockResolvedValue(undefined);
    const refreshAuth = vi.fn();

    await retryOnPermissionDenied(operation, refreshAuth);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(refreshAuth).not.toHaveBeenCalled();
  });

  it('refreshes auth and writes the same trial again after permission-denied', async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new FirebaseError('permission-denied', 'Missing or insufficient permissions.'))
      .mockResolvedValueOnce(undefined);
    const refreshAuth = vi.fn().mockResolvedValue(undefined);

    await retryOnPermissionDenied(operation, refreshAuth);

    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('throws when the retry is also denied', async () => {
    const denied = new FirebaseError('permission-denied', 'Missing or insufficient permissions.');
    const operation = vi.fn().mockRejectedValue(denied);
    const refreshAuth = vi.fn().mockResolvedValue(undefined);

    await expect(retryOnPermissionDenied(operation, refreshAuth)).rejects.toBe(denied);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('does not retry other Firestore errors', async () => {
    const unavailable = new FirebaseError('unavailable', 'The client is offline.');
    const operation = vi.fn().mockRejectedValue(unavailable);
    const refreshAuth = vi.fn();

    await expect(retryOnPermissionDenied(operation, refreshAuth)).rejects.toBe(unavailable);
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(operation).toHaveBeenCalledTimes(1);
  });
});

describe('writeTrial trial ref', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Guards the duplicate-trial invariant: the trial doc ref must be generated
  // once (outside the retry) so a permission-denied retry overwrites the same
  // document instead of creating a second trial.
  it('reuses the same trial doc ref when retrying after permission-denied', async () => {
    const trialRef = { path: 'runs/run-1/trials/trial-1' };
    vi.mocked(collection).mockReturnValue({} as never);
    vi.mocked(doc).mockReturnValue(trialRef as never);
    vi.mocked(setDoc)
      .mockRejectedValueOnce(new FirebaseError('permission-denied', 'Missing or insufficient permissions.'))
      .mockResolvedValueOnce(undefined as never);

    const getIdToken = vi.fn().mockResolvedValue('token');
    vi.mocked(getAuth).mockReturnValue({ currentUser: { getIdToken } } as never);

    // Build on the real prototype so private helpers (refreshIdToken) resolve.
    const fakeRun = Object.assign(Object.create(RoarRun.prototype), {
      started: true,
      aborted: false,
      task: { taskId: 'task-1' },
      runRef: { id: 'run-1' },
      user: { db: { app: {} }, userRef: {} },
    });

    // assessment_stage is neither 'test_response' nor 'practice_response', so
    // this takes the trial-only setDoc path.
    await RoarRun.prototype.writeTrial.call(fakeRun as never, {
      assessment_stage: 'instructions',
      correct: true,
    });

    expect(doc).toHaveBeenCalledTimes(1);
    expect(setDoc).toHaveBeenCalledTimes(2);
    expect(vi.mocked(setDoc).mock.calls[0][0]).toBe(trialRef);
    expect(vi.mocked(setDoc).mock.calls[1][0]).toBe(trialRef);
    expect(getIdToken).toHaveBeenCalledWith(true);
  });
});

describe('writeTrial scoring', () => {
  // Each committed batch, as [trial document, run score update].
  let commits: [Record<string, unknown>, Record<string, unknown>][];
  let run: RoarRun;

  const trial = (item: number) => ({ assessment_stage: 'test_response', correct: true, item });
  const neverSettles = () => new Promise<ComputedScores>(() => undefined);
  const savedItems = () => commits.map(([trialDoc]) => trialDoc.item);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    commits = [];
    vi.mocked(collection).mockReturnValue({} as never);
    vi.mocked(doc).mockReturnValue({ path: 'trial' } as never);
    vi.mocked(writeBatch).mockImplementation(() => {
      const set = vi.fn();
      const update = vi.fn();
      const commit = async () => {
        commits.push([set.mock.calls[0][1], update.mock.calls[0][1]]);
      };
      return { set, update, commit } as never;
    });

    run = new RoarRun({
      user: { db: {}, userRef: {} },
      task: { taskId: 'pa', taskRef: {} },
    } as never);
    run.started = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('saves the computed scores with the trial when scoring works', async () => {
    await run.writeTrial(trial(1), async () => ({ composite: 42 }));

    expect(savedItems()).toEqual([1]);
    expect(commits[0][1]).toMatchObject({
      'scores.raw.composite.test.numAttempted': 1,
      'scores.computed.composite': 42,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('saves the trial and raw scores when scoring fails', async () => {
    await run.writeTrial(trial(1), () => Promise.reject(new Error('no table')));

    expect(savedItems()).toEqual([1]);
    expect(commits[0][1]).toHaveProperty(['scores.raw.composite.test.numAttempted'], 1);
    expect(commits[0][1]).not.toHaveProperty(['scores.computed.composite']);
  });

  it('saves waiting trials together and in order when scoring never finishes', async () => {
    const first = run.writeTrial(trial(1), neverSettles);
    await vi.advanceTimersByTimeAsync(SCORING_TIMEOUT_MS - 1000);
    const second = run.writeTrial(trial(2), neverSettles);
    expect(savedItems()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, second]);
    expect(savedItems()).toEqual([1, 2]);

    // Later trials do not wait at all.
    const callback = vi.fn(neverSettles);
    await run.writeTrial(trial(3), callback);
    expect(savedItems()).toEqual([1, 2, 3]);
    expect(callback).not.toHaveBeenCalled();
  });

  it('resumes scoring when a slow callback eventually finishes', async () => {
    let finishSlowScoring: (scores: ComputedScores) => void = () => undefined;
    const slow = () => new Promise<ComputedScores>((resolve) => (finishSlowScoring = resolve));

    const first = run.writeTrial(trial(1), slow);
    await vi.advanceTimersByTimeAsync(SCORING_TIMEOUT_MS);
    await first;

    finishSlowScoring({ composite: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await run.writeTrial(trial(2), async () => ({ composite: 2 }));

    expect(savedItems()).toEqual([1, 2]);
    expect(commits[0][1]).not.toHaveProperty(['scores.computed.composite']);
    expect(commits[1][1]).toHaveProperty(['scores.computed.composite'], 2);
  });
});
