import { FirebaseError } from '@firebase/util';
import { getAuth } from 'firebase/auth';
import { collection, doc, setDoc } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RoarRun, convertTrialToFirestore, retryOnPermissionDenied } from '../firestore/app/run';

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
