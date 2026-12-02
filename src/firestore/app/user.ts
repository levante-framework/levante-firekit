import {
  DocumentData,
  DocumentReference,
  Firestore,
  arrayUnion,
  doc,
  getDoc,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import _extend from 'lodash/extend';
import { UserType } from '../../interfaces';
import { removeUndefined } from '../util';
import type { CoarseLocation } from '@levante-framework/levante-zod';

export interface UserInfo {
  roarUid?: string;
  assessmentPid?: string;
  userType: UserType;
  userMetadata?: { [key: string]: unknown };
  testData?: boolean;
  demoData?: boolean;
  offlineEnabled?: boolean;
  offlineTasks?: string[];
  offlineAdministrations?: string[];
}

export interface UserInput extends UserInfo {
  db: Firestore;
}

export interface UserUpdateInput {
  /** These are keys that all users can update */
  tasks?: string[];
  variants?: string[];
  location?: CoarseLocation;
  assessmentPid?: string;
  [key: string]: unknown;
}

/** This interface holds data that the user can update on Firestore */
interface FirestoreUserUpdate {
  /** These are keys that all users can update */
  tasks?: ReturnType<typeof arrayUnion>;
  variants?: ReturnType<typeof arrayUnion>;
  location?: CoarseLocation;
  lastUpdated?: ReturnType<typeof serverTimestamp>;
  assessmentPid?: string;
  [key: string]: unknown;
}

/** Class representing a ROAR user */
export class RoarAppUser {
  db: Firestore;
  roarUid?: string;
  assessmentPid?: string;
  userData?: DocumentData;
  userType: UserType;
  onFirestore?: boolean;
  userRef: DocumentReference;
  userMetadata: { [key: string]: unknown };
  testData: boolean;
  demoData: boolean;
  offlineEnabled: boolean;
  offlineTasks: string[];
  offlineAdministrations: string[];
  /** Create a ROAR user
   * @param {object} input
   * @param {Firestore} input.db - The assessment Firestore instance to which this user's data will be written
   * @param {string} input.roarUid - The ROAR ID of the user
   * @param {string} input.assessmentPid - The assessment PID of the user
   * @param {string} input.userType - The user type. Must be either 'admin', 'educator', 'student', 'caregiver', or 'researcher.'
   * @param {object} input.userMetadata - An object containing additional user metadata
   * @param {string} input.testData = Boolean flag indicating test data
   * @param {string} input.demoData = Boolean flag indicating demo data
   * @param {string} input.offlineEnabled = Boolean flag indicating whether user has enrolled in Offline ROAR
   * @param {string[]} input.offlineTasks = Array of task IDs that user will need access to offline
   * @param {string[]} input.offlineAdministrations = Array of administration IDs that user will need access to offline
   */
  constructor({
    db,
    roarUid,
    assessmentPid,
    userType,
    userMetadata = {},
    testData = false,
    demoData = false,
    offlineEnabled = false,
    offlineTasks = [],
    offlineAdministrations = [],
  }: UserInput) {
    const allowedUserCategories = Object.values(UserType);
    if (!allowedUserCategories.includes(userType)) {
      throw new Error(`User category must be one of ${allowedUserCategories.join(', ')}.`);
    }

    if (roarUid === undefined) {
      throw new Error('All LEVANTE users must be created with a LEVANTE UID.');
    }

    if (assessmentPid === undefined) {
      throw new Error('All LEVANTE users must have an assessment PID on instantiation.');
    }

    this.db = db;
    this.roarUid = roarUid;
    this.assessmentPid = assessmentPid;
    this.userType = userType;
    this.userMetadata = userMetadata;
    this.testData = testData;
    this.demoData = demoData;
    this.offlineEnabled = offlineEnabled;
    this.offlineTasks = offlineTasks;
    this.offlineAdministrations = offlineAdministrations;

    this.userRef = doc(this.db, 'users', roarUid);
  }

  async init() {
    const docSnap = await getDoc(this.userRef);
    this.onFirestore = docSnap.exists();

    if (this.onFirestore) {
      // If so, retrieve their data.
      this.userData = docSnap.data();
    }
  }

  async checkUserExists() {
    if (!this.onFirestore) {
      await this.init();
    }

    if (!this.onFirestore) {
      throw new Error('This user is not in Firestore.');
    }
  }

  /**
   * Update the user's data (both locally and in Firestore)
   * @param {object} input
   * @param {string[]} input.tasks - The tasks to be added to the user doc
   * @param {string[]} input.variants - The variants to be added to the user doc
   * @param {CoarseLocation} input.location - The user's location
   * @param {string} input.assessmentPid - The assessment PID of the user
   * @param {*} input.userMetadata - Any additional user metadata
   * @method
   * @async
   */
  async updateUser({ tasks, variants, location, assessmentPid, ...userMetadata }: UserUpdateInput): Promise<void> {
    await this.checkUserExists();

    const userData: FirestoreUserUpdate = {
      lastUpdated: serverTimestamp(),
    };

    if (tasks) userData.tasks = arrayUnion(...tasks);
    if (variants) userData.variants = arrayUnion(...variants);
    if (location) userData.location = location;

    // NOTE: `assessmentPid` and `userMetadata` are intentionally NOT written to Firestore here.
    // They used to be persisted only via the (now-removed) guest branch. We keep accepting them
    // and merge them into local state below so the method signature stays compatible with
    // @levante-framework/core-tasks; removing the params would be a breaking interface change
    // requiring a coordinated core-tasks PR. Revisit on the next major version bump.
    this.userData = _extend(this.userData, {
      ...userMetadata,
      tasks,
      variants,
      location,
      assessmentPid,
    });

    return await updateDoc(this.userRef, removeUndefined(userData));
  }
}
