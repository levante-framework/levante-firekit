import { getAuth } from 'firebase/auth';
import {
  FieldValue,
  arrayUnion,
  collection,
  doc,
  DocumentReference,
  getDoc,
  increment,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import _intersection from 'lodash/intersection';
import _mapValues from 'lodash/mapValues';
import _pick from 'lodash/pick';
import _set from 'lodash/set';
import dot from 'dot-object';
import { RoarTaskVariant } from './task';
import { RoarAppUser } from './user';
import { OrgLists } from '../../interfaces';
import { removeUndefined, retryOperation } from '../util';
import { FirebaseError } from '@firebase/util';

/**
 * Convert a trial data to allow storage on Cloud Firestore.
 *
 * This function leaves all other trial data intact but converts
 * any URL object to a string.
 *
 * @function
 * @param {Object} trialData - Trial data to convert
 * @returns {Object} Converted trial data
 */
export const convertTrialToFirestore = (trialData: object): object => {
  return removeUndefined(
    Object.fromEntries(
      Object.entries(trialData).map(([key, value]) => {
        if (value instanceof URL) {
          return [key, value.toString()];
        } else if (typeof value === 'object' && value !== null) {
          return [key, convertTrialToFirestore(value)];
        } else {
          return [key, value];
        }
      }),
    ),
  );
};

const requiredTrialFields = ['assessment_stage', 'correct'];

/** How long a trial write waits for the task's scoring callback. */
export const SCORING_TIMEOUT_MS = 5000;

interface SummaryScores {
  thetaEstimate: number | null;
  thetaSE: number | null;
  numAttempted: number;
  numCorrect: number;
  numIncorrect: number;
}

export interface RawScores {
  [key: string]: {
    practice: SummaryScores;
    test: SummaryScores;
  };
}

export interface ComputedScores {
  [key: string]: unknown;
}

interface RunScores {
  raw: RawScores;
  computed: ComputedScores;
}

export interface RunInput {
  user: RoarAppUser;
  task: RoarTaskVariant;
  assigningOrgs?: OrgLists;
  readOrgs?: OrgLists;
  assignmentId?: string;
  runId?: string;
  testData?: boolean;
  demoData?: boolean;
  trialContainer?: 'runs' | 'surveyResponses';
}

interface ScoreUpdate {
  [key: string]: number | FieldValue | null | undefined;
}

type ThetaValue = number | null | undefined;
const castToTheta = (value: ThetaValue) => {
  if (value === undefined || value === null) {
    return null;
  }
  return value as number;
};

/**
 * Runs `operation`, and if it fails with `permission-denied`, refreshes the auth
 * token and retries exactly once.
 *
 * IMPORTANT: this must stay restricted to `permission-denied` only. A
 * `permission-denied` is a server-side rules rejection, which guarantees the
 * write was NOT committed, so retrying applies the operation exactly once. Trial
 * writes use relative `increment()` score updates, so retrying on an ambiguous
 * error (e.g. `unavailable`/`deadline-exceeded`, where the commit may have
 * landed but the ack was lost) could double-count scores and silently corrupt
 * data. Do not widen this to other error codes.
 */
export async function retryOnPermissionDenied(operation: () => Promise<void>, refreshAuth: () => Promise<void>) {
  try {
    await operation();
  } catch (error) {
    if (!(error instanceof FirebaseError) || error.code !== 'permission-denied') {
      throw error;
    }
    console.warn('[writeTrial] permission-denied; forcing token refresh and retrying');
    await refreshAuth();
    try {
      await operation();
      console.warn('[writeTrial] retry after token refresh succeeded');
    } catch (retryError) {
      console.warn('[writeTrial] retry after token refresh still failed', retryError);
      throw retryError;
    }
  }
}

export type StopReason =
  | 'earlyCompletion'
  | 'errorOut'
  | 'sufficientTrials'
  | 'taskAbort'
  | 'timeOut'
  | 'experimenterExit'
  | 'blockExhausted';

/**
 * Class representing a ROAR run.
 *
 * A run is a globally unique collection of successive trials that constitute
 * one user "running" through a single assessment one time.
 */
export class RoarRun {
  user: RoarAppUser;
  task: RoarTaskVariant;
  runRef: DocumentReference;
  assigningOrgs?: OrgLists;
  readOrgs?: OrgLists;
  assignmentId?: string;
  started: boolean;
  completed: boolean;
  aborted: boolean;
  testData: boolean;
  demoData: boolean;
  scores: RunScores;
  private scoringStalled = false;
  private trialsAwaitingScores = new Set<() => void>();
  /** Create a ROAR run
   * @param {RunInput} input
   * @param {RoarAppUser} input.user - The user running the task
   * @param {RoarTaskVariant} input.task - The task variant being run
   * @param {OrgLists} input.assigningOrgs - The IDs of the orgs to which this run belongs
   * @param {OrgLists} input.readOrgs - The IDs of the orgs which can read this run
   * @param {string} input.assignmentId = The ID of the assignment
   * @param {string} input.runId = The ID of the run. If undefined, a new run will be created.
   * @param {string} input.testData = Boolean flag indicating test data
   * @param {string} input.demoData = Boolean flag indicating demo data
   */
  constructor({
    user,
    task,
    assigningOrgs,
    readOrgs,
    assignmentId,
    runId,
    testData = false,
    demoData = false,
    trialContainer = 'runs',
  }: RunInput) {
    this.user = user;
    this.task = task;
    this.assigningOrgs = assigningOrgs;
    this.readOrgs = readOrgs ?? assigningOrgs;
    this.assignmentId = assignmentId;
    this.testData = testData;
    this.demoData = demoData;

    // {trialContainer}/{runId OR assignmentId}/trials
    const trialContainerCollection = collection(this.user.userRef, trialContainer);
    if (runId && trialContainer === 'runs') {
      this.runRef = doc(trialContainerCollection, runId);
    } else if (assignmentId && trialContainer === 'surveyResponses') {
      this.runRef = doc(trialContainerCollection, assignmentId);
    } else {
      this.runRef = doc(trialContainerCollection);
    }

    if (!this.task.taskRef) {
      throw new Error('Task refs not set. Please use the task.setRefs method first.');
    }
    this.started = false;
    this.completed = false;
    this.aborted = false;

    this.scores = {
      raw: {},
      computed: {},
    };
  }

  /**
   * Create a new run on Firestore
   * @method
   * @async
   */
  async startRun(additionalRunMetadata?: { [key: string]: unknown }) {
    await this.user.checkUserExists();

    if (!this.task.variantRef) {
      await this.task.setVariantRef();
    }

    const userDocSnap = await getDoc(this.user.userRef);
    if (!userDocSnap.exists()) {
      // This should never happen because of ``this.user.checkUserExists`` above. But just in case:
      throw new Error('User does not exist');
    }

    if (this.assigningOrgs) {
      const userDocData = userDocSnap.data();
      const userOrgs = _pick(userDocData, Object.keys(this.assigningOrgs));
      for (const orgName of Object.keys(userOrgs)) {
        this.assigningOrgs[orgName] = _intersection(userOrgs[orgName]?.current, this.assigningOrgs[orgName]);
        if (this.readOrgs) {
          this.readOrgs[orgName] = _intersection(userOrgs[orgName]?.current, this.readOrgs[orgName]);
        }
      }
    }

    // TODO: Check if grade and schoolLevel are needed for levante.
    const userDocData = _pick(userDocSnap.data(), ['grade', 'assessmentPid', 'birthMonth', 'birthYear', 'schoolLevel']);

    // Grab the testData and demoData flags from the user document.
    // TODO: Check if testData and demoData are needed for levante.
    const { testData: isTestUser, demoData: isDemoUser } = userDocSnap.data();

    // Update testData and demoData for this instance based on the test/demo
    // flags for the user and task.
    // Explanation: The constructor input flags could be passed in for a normal
    // (non-test) user who is just taking a test assessment. But if the entire user
    // is a test or demo user, then we want those flags to propagate to ALL
    // of their runs, regardless of what the constructor input flags were.
    // Likewise for the test and demo flags for the task.
    // We also want to update the internal state because we will use it later in
    // the `writeTrial` method.
    if (isTestUser) this.testData = true;
    if (isDemoUser) this.demoData = true;

    const runData = {
      ...additionalRunMetadata,
      id: this.runRef.id,
      assignmentId: this.assignmentId ?? null,
      assigningOrgs: this.assigningOrgs ?? null,
      readOrgs: this.readOrgs ?? null,
      taskId: this.task.taskId,
      taskVersion: this.task.taskVersion,
      variantId: this.task.variantId,
      completed: false,
      timeStarted: serverTimestamp(),
      timeFinished: null,
      reliable: false,
      userData: userDocData,
      variantParams: this.task.variantParams,
      // Use conditional spreading to add the testData flag only if it exists on
      // the userDoc and is true.
      // Explaination: We use the && operator to return the object only when
      // condition is true. If the object is returned then it will be spread
      // into runData.
      ...(this.testData && { testData: true }),
      // Same for demoData
      ...(this.demoData && { demoData: true }),
    };

    const batch = writeBatch(this.user.db);
    batch.set(this.runRef, removeUndefined(runData));
    // TODO: Check if this next update is needed for levante.
    batch.update(this.user.userRef, {
      tasks: arrayUnion(this.task.taskId),
      variants: arrayUnion(this.task.variantId),
      lastUpdated: serverTimestamp(),
    });

    await retryOperation(() => batch.commit(), { operationName: 'startRun batch commit' });

    this.started = true;
  }

  /**
   * Add engagement flags to a run.
   * @method
   * @async
   * @param {string[]} engagementFlags - Engagement flags to add to the run
   * @param {boolean} markAsReliable - Whether or not to mark the run as reliable, defaults to false
   * @param {Object} reliableByBlock - Stores the reliability of the run by block
   * This is an optional parameter that needs only to be passed in for block scoped tasks
   * For Example: {DEL: false, FSM: true, LSM: false}
   *
   * Please note that calling this function with a new set of engagement flags will
   * overwrite the previous set.
   */
  async addEngagementFlags(engagementFlags: string[], markAsReliable = false, reliableByBlock = undefined) {
    if (!this.started) {
      throw new Error('Run has not been started yet. Use the startRun method first.');
    }

    const engagementObj = engagementFlags.reduce((acc: { [x: string]: unknown }, flag) => {
      acc[flag] = true;
      return acc;
    }, {});

    if (!this.aborted) {
      // In cases that the run is non-block-scoped and should only have the reliable attribute stored
      if (reliableByBlock === undefined) {
        return await updateDoc(this.runRef, { engagementFlags: engagementObj, reliable: markAsReliable });
      }
      // In cases we want to store reliability by block, we need to store the reliable attribute as well as the reliableByBlock attribute
      else {
        return await updateDoc(this.runRef, {
          engagementFlags: engagementObj,
          reliable: markAsReliable,
          reliableByBlock: reliableByBlock,
        });
      }
    } else {
      throw new Error('Run has already been aborted.');
    }
  }

  /**
   * Mark this run as complete on Firestore
   * @method
   * @async
   * @param {Object} [finishingMetaData={}] - Optional metadata to include when marking the run as complete.
   * @returns {Promise<boolean | undefined>} - Resolves when the run has been marked as complete.
   * @throws {Error} - Throws an error if the run has not been started yet.
   */
  async finishRun(finishingMetaData: { [key: string]: unknown } = {}): Promise<boolean | undefined> {
    if (!this.started) {
      throw new Error('Run has not been started yet. Use the startRun method first.');
    }

    if (!this.aborted) {
      const finishingData = {
        ...finishingMetaData,
        completed: true,
        timeFinished: serverTimestamp(),
      };

      try {
        await updateDoc(this.runRef, finishingData);
        this.completed = true;
        return true;
      } catch (error) {
        console.log('Error finishing run:', error);
        throw error;
      }
    }
  }

  /**
   * Abort this run, preventing it from completing
   * @method
   */
  abortRun() {
    if (!this.started) {
      throw new Error('Run has not been started yet. Use the startRun method first.');
    }

    this.aborted = true;
  }

  private async refreshIdToken() {
    const currentUser = getAuth(this.user.db.app).currentUser;
    if (currentUser) {
      await currentUser.getIdToken(true);
    }
  }

  /**
   * Run the task's scoring callback without letting it block the trial write.
   * Resolves to `undefined` if the callback fails or takes too long.
   *
   * After a timeout, later trials skip scoring until a pending callback settles.
   * All waiting trials are released together, in order: the first trial of a
   * subtask sets its raw counts to 1 and later ones increment them, so an earlier
   * trial must not be written after a later one.
   */
  private async computeScoresWithTimeout(
    computedScoreCallback: (rawScores: RawScores) => Promise<ComputedScores>,
  ): Promise<ComputedScores | undefined> {
    if (this.scoringStalled) return undefined;

    return new Promise((resolve) => {
      const saveWithoutScores = () => resolve(undefined);
      this.trialsAwaitingScores.add(saveWithoutScores);

      const timer = setTimeout(() => {
        // Already released by an earlier trial's timeout.
        if (!this.trialsAwaitingScores.has(saveWithoutScores)) return;
        console.error('[writeTrial] scoring timed out; saving trials without computed scores');
        this.scoringStalled = true;
        this.trialsAwaitingScores.forEach((release) => release());
        this.trialsAwaitingScores.clear();
      }, SCORING_TIMEOUT_MS);

      const score = async () => {
        try {
          resolve(await computedScoreCallback(this.scores.raw));
        } catch (error) {
          console.error('[writeTrial] scoring failed; saving trial without computed scores', error);
          resolve(undefined);
        } finally {
          clearTimeout(timer);
          this.trialsAwaitingScores.delete(saveWithoutScores);
          this.scoringStalled = false;
        }
      };
      void score();
    });
  }

  /**
   * Add a new trial to this run on Firestore
   * @method
   * @async
   * @param {*} trialData - An object containing trial data.
   */
  async writeTrial(
    trialData: Record<string, unknown>,
    computedScoreCallback?: (rawScores: RawScores) => Promise<ComputedScores>,
  ) {
    if (!this.started) {
      throw new Error('Run has not been started yet. Use the startRun method first.');
    }

    if (this.aborted) {
      return;
    }

    // Check that the trial has all of the required reserved keys
    if (
      !requiredTrialFields.every((key) => {
        return key in trialData && trialData[key] != undefined;
      })
    ) {
      throw new Error(
        'All ROAR trials saved to Firestore must have the following reserved keys: ' +
          `${requiredTrialFields}.` +
          'The current trial is missing the following required keys: ' +
          `${requiredTrialFields.filter((key) => !(key in trialData))}.`,
      );
    }

    const trialRef = doc(collection(this.runRef, 'trials'));
    const trialDoc = {
      ...convertTrialToFirestore(trialData),
      taskId: this.task.taskId,
      ...(this.testData && { testData: true }),
      ...(this.demoData && { demoData: true }),
      serverTimestamp: serverTimestamp(),
      createdAt: serverTimestamp(),
      // Trial documents are never updated, but for standardization, adding this field.
      updatedAt: serverTimestamp(),
    };

    const scoredAssessmentStageValues = [
      'test_response',
      'practice_response',
      'first_response',
      'second_response',
      'third_response',
      'fourth_response',
    ];

    // Only update scores if the trial was a test or a practice response.
    const shouldUpdateScores = scoredAssessmentStageValues.includes(trialData.assessment_stage as string);

    if (!shouldUpdateScores) {
      // Just write the trial, no score updates needed
      try {
        await retryOnPermissionDenied(
          () => setDoc(trialRef, trialDoc),
          () => this.refreshIdToken(),
        );
      } catch (error) {
        console.error('Error writing trial to Firestore:', {
          error,
          trialRefPath: trialRef.path,
          trialData: trialDoc,
        });
        throw error;
      }
      return;
    }

    // Here we update the scores for this run. We create scores for each subtask in the task.
    // E.g., ROAR-PA has three subtasks: FSM, LSM, and DEL. Each subtask has its own score.
    // Conversely, ROAR-SWR has no subtasks. It's scores are stored in the 'composite' score field.
    // If no subtask is specified, the scores for the 'composite' subtask will be updated.
    const defaultSubtask = 'composite';
    const subtask = (trialData.subtask || defaultSubtask) as string;
    const stage: 'test' | 'practice' =
      (trialData.assessment_stage as string).split('_')[0] === 'practice' ? 'practice' : 'test';

    const isCorrect = Boolean(trialData.correct);

    // Extract theta values
    const thetaEstimate = castToTheta(trialData.thetaEstimate as ThetaValue);
    const thetaSE = castToTheta(trialData.thetaSE as ThetaValue);

    // Helper function to update composite scores
    const updateCompositeScores = (isInitializing: boolean) => {
      if (subtask === defaultSubtask) return {};

      if (isInitializing) {
        _set(this.scores.raw, [defaultSubtask, stage], {
          numAttempted: 1,
          numCorrect: isCorrect ? 1 : 0,
          numIncorrect: isCorrect ? 0 : 1,
          thetaEstimate: null,
          thetaSE: null,
        });

        return {
          [`scores.raw.${defaultSubtask}.${stage}.numAttempted`]: 1,
          [`scores.raw.${defaultSubtask}.${stage}.numCorrect`]: isCorrect ? 1 : 0,
          [`scores.raw.${defaultSubtask}.${stage}.numIncorrect`]: isCorrect ? 0 : 1,
          [`scores.raw.${defaultSubtask}.${stage}.thetaEstimate`]: null,
          [`scores.raw.${defaultSubtask}.${stage}.thetaSE`]: null,
        };
      } else {
        this.scores.raw[defaultSubtask][stage] = {
          numAttempted: (this.scores.raw[defaultSubtask][stage]?.numAttempted || 0) + 1,
          numCorrect: (this.scores.raw[defaultSubtask][stage]?.numCorrect || 0) + +isCorrect,
          numIncorrect: (this.scores.raw[defaultSubtask][stage]?.numIncorrect || 0) + +!isCorrect,
          thetaEstimate: null,
          thetaSE: null,
        };

        return {
          [`scores.raw.${defaultSubtask}.${stage}.numAttempted`]: increment(1),
          [`scores.raw.${defaultSubtask}.${stage}.numCorrect`]: isCorrect ? increment(1) : undefined,
          [`scores.raw.${defaultSubtask}.${stage}.numIncorrect`]: isCorrect ? undefined : increment(1),
        };
      }
    };

    let scoreUpdate: ScoreUpdate;

    if (subtask in this.scores.raw) {
      // Then this subtask has already been added to this run.
      // Simply update the block's scores.
      this.scores.raw[subtask][stage] = {
        thetaEstimate,
        thetaSE,
        numAttempted: (this.scores.raw[subtask][stage]?.numAttempted || 0) + 1,
        numCorrect: (this.scores.raw[subtask][stage]?.numCorrect || 0) + +isCorrect,
        numIncorrect: (this.scores.raw[subtask][stage]?.numIncorrect || 0) + +!isCorrect,
      };

      // Populate the score update for Firestore.
      scoreUpdate = {
        [`scores.raw.${subtask}.${stage}.thetaEstimate`]: thetaEstimate,
        [`scores.raw.${subtask}.${stage}.thetaSE`]: thetaSE,
        [`scores.raw.${subtask}.${stage}.numAttempted`]: increment(1),
        [`scores.raw.${subtask}.${stage}.numCorrect`]: isCorrect ? increment(1) : undefined,
        [`scores.raw.${subtask}.${stage}.numIncorrect`]: isCorrect ? undefined : increment(1),
        ...updateCompositeScores(false),
      };
    } else {
      // This is the first time this subtask has been added to this run.
      // Initialize the subtask scores.
      _set(this.scores.raw, [subtask, stage], {
        thetaEstimate,
        thetaSE,
        numAttempted: 1,
        numCorrect: isCorrect ? 1 : 0,
        numIncorrect: isCorrect ? 0 : 1,
      });

      // Populate the score update for Firestore.
      scoreUpdate = {
        [`scores.raw.${subtask}.${stage}.thetaEstimate`]: thetaEstimate,
        [`scores.raw.${subtask}.${stage}.thetaSE`]: thetaSE,
        [`scores.raw.${subtask}.${stage}.numAttempted`]: 1,
        [`scores.raw.${subtask}.${stage}.numCorrect`]: isCorrect ? 1 : 0,
        [`scores.raw.${subtask}.${stage}.numIncorrect`]: isCorrect ? 0 : 1,
        ...updateCompositeScores(true),
      };
    }

    let hasComputedScores = true;
    if (computedScoreCallback) {
      // Use the user-provided callback to compute the computed scores.
      const computedScores = await this.computeScoresWithTimeout(computedScoreCallback);
      if (computedScores) {
        this.scores.computed = computedScores;
      } else {
        hasComputedScores = false;
      }
    } else {
      // If no computedScoreCallback is provided, we default to
      // numCorrect - numIncorrect for each subtask.
      this.scores.computed = _mapValues(this.scores.raw, (subtaskScores) => {
        const numCorrect = subtaskScores.test?.numCorrect || 0;
        const numIncorrect = subtaskScores.test?.numIncorrect || 0;
        return numCorrect - numIncorrect;
      });
    }

    if (hasComputedScores) {
      // Use dot-object to convert the computed scores into dotted-key/value pairs.
      const fullUpdatePath = {
        scores: {
          computed: this.scores.computed,
        },
      };
      scoreUpdate = {
        ...scoreUpdate,
        ...dot.dot(fullUpdatePath),
      };
    }

    const commitTrialBatch = async () => {
      const batch = writeBatch(this.user.db);
      batch.set(trialRef, trialDoc);
      batch.update(this.runRef, removeUndefined(scoreUpdate));
      batch.update(this.user.userRef, { lastUpdated: serverTimestamp() });
      await batch.commit();
    };

    try {
      await retryOnPermissionDenied(commitTrialBatch, () => this.refreshIdToken());
    } catch (error) {
      // Catch the "Unsupported field value: undefined" error and
      // provide a more helpful error message to the ROAR app developer.
      if (
        error instanceof FirebaseError &&
        error.message.toLowerCase().includes('unsupported field value: undefined')
      ) {
        throw new Error(
          'The computed or normed scores that you provided contained an undefined value. ' +
            'Firestore does not support storing undefined values. ' +
            'Please remove this value or convert it to ``null``.',
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Persist the `stopReason` field to this run's Firestore document. Throws an
   * error if the run has not been started yet, or if it has already been aborted
   * and `stopReason` is anything other than `'taskAbort'`.
   *
   * @param stopReason - The reason the run was stopped (see {@link StopReason}).
   */
  async updateStopReason(stopReason: StopReason) {
    if (!this.started) {
      throw new Error('Run has not been started yet. Use the startRun method first.');
    } else if (this.aborted && stopReason !== 'taskAbort') {
      throw new Error(
        'Run has already been aborted. Only "taskAbort" is allowed as a stop reason after a run has been aborted.',
      );
    } else {
      await updateDoc(this.runRef, { stopReason });
    }
  }
}
