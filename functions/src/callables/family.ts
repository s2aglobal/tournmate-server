import { leaveKidSessions } from "./openPlay";
import { onCall } from "firebase-functions/v2/https";
import { DocumentData, FieldValue, Firestore, Timestamp, getFirestore } from "firebase-admin/firestore";
import { fail } from "./errors";
import { CALLABLE_OPTS, Data, dataOf, requirePlayer, requireString, requireUid } from "./shared";
import { DEFAULT_SPORTS_CONFIG, SPORTS_CONFIG_COLLECTION, SPORTS_CONFIG_DOC_ID } from "../config/sportsCatalog";
import { removeKidEntries, tournamentOpen } from "../services/accountCleanup";
import { SESSION_COLLECTIONS } from "../services/openPlay";
import { loadFamilySports } from "../config/familySports";
import { countRate } from "../services/privateSessions";
import { deleteCoachDataFor } from "../services/coachNotes";
import { deleteKidPartnerData } from "./kidPartners";
import { canonicalPlayerId } from "../services/identity";
import {
  ADD_KID_PER_DAY, CONSENT_VERSION, FAMILY_MEMBERS, JUNIOR_KIND, KID_LEVELS, KidLevel, MAX_KIDS, NICKNAME_MAX,
  checkBirthYear, cleanInitial, cleanName, displayName, newKidId, requireAdult, requireFamilyEnabled, requireOwnKid, removeKidData,
} from "../services/family";

/*
 * My Family callables (family-design.md §10). Kids are public player stubs
 * plus a parent-only familyMembers doc; see services/family.ts.
 *
 *   addKid({ nickname, lastInitial?, birthYear, sports[], level, genderRaw?, avatarId?, consent: true })
 *     -> { playerId }
 *   updateKid({ playerId, nickname?, lastInitial?, birthYear?, sports?, level?, genderRaw?, avatarId? })
 *     -> { playerId }
 *   removeKid({ playerId }) -> { removed: true }
 *   setPinned({ playerId | null }) -> { pinnedPlayerId }   (null or own id = pin "Me")
 */

const DAY_MS = 24 * 3600_000;
const GENDERS = ["male", "female"];
const MAX_SPORTS = 10;

/**
 * Sports kids can have: live in `config/sports` (default pickleball,
 * badminton, tennis) AND with a family sport pack in `config/familySports`.
 * A sport that is live but has no pack (cricket, incl. while it's gated by
 * `liveMinAppVersion`) isn't offered to kids until someone adds a pack.
 * "Soon" sports aren't live, so they're out too.
 */
export async function kidSports(db: Firestore): Promise<string[]> {
  const [snap, packs] = await Promise.all([
    db.collection(SPORTS_CONFIG_COLLECTION).doc(SPORTS_CONFIG_DOC_ID).get(),
    loadFamilySports(db),
  ]);
  const live = snap.get("live");
  const raw = Array.isArray(live) ? live.filter((s): s is string => typeof s === "string") : [];
  const liveList = raw.length > 0 ? raw : [...DEFAULT_SPORTS_CONFIG.live];
  return liveList.filter((s) => s !== "generic" && Object.prototype.hasOwnProperty.call(packs.sports, s));
}

function readSports(raw: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SPORTS) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick at least one sport.");
  }
  const sports = [...new Set(raw as unknown[])];
  for (const s of sports) {
    if (typeof s !== "string" || !allowed.includes(s)) {
      fail("invalid-argument", "INVALID_ARGUMENT", "Pick pickleball, tennis or badminton. Other sports are coming soon.");
    }
  }
  return sports as string[];
}

/**
 * AGE_LOCKED: a kid's birth year can't change while they're in something
 * age-limited — an entry in a tournament that hasn't been drawn or started
 * (kids enter junior age groups only), or an upcoming active Kids & juniors
 * session (attending or waitlisted). Leave those first.
 */
async function requireNoAgeLimitedEntries(db: Firestore, kidId: string): Promise<void> {
  const locked = () => fail("failed-precondition", "AGE_LOCKED",
    "Birth year can't change while this child is entered in a junior event or a Kids & juniors session. Withdraw first, then change it.");
  const open = new Map<string, boolean>();
  for (const field of ["playerId", "partnerId"]) {
    const regs = await db.collection("registrations").where(field, "==", kidId).get();
    for (const doc of regs.docs) {
      const tid = doc.get("tournamentId");
      if (typeof tid === "string" && tid && (await tournamentOpen(db, tid, open))) locked();
    }
  }
  const now = Date.now();
  for (const collection of SESSION_COLLECTIONS) {
    for (const field of ["attendeeIds", "waitlistIds"]) {
      const snap = await db.collection(collection).where(field, "array-contains", kidId).get();
      for (const doc of snap.docs) {
        const date = doc.get("date");
        if (!(date instanceof Timestamp) || date.toMillis() < now) continue;
        if ((doc.get("status") ?? "active") !== "active") continue;
        if (doc.get("audience") === "kids") locked();
      }
    }
  }
}

function readLevel(raw: unknown): KidLevel {
  if (typeof raw !== "string" || !(KID_LEVELS as readonly string[]).includes(raw)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Pick how it's going.");
  }
  return raw as KidLevel;
}

function readGender(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !GENDERS.includes(raw)) fail("invalid-argument", "INVALID_ARGUMENT", "Unknown gender.");
  return raw;
}

function readAvatar(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "defaultAvatar";
  if (typeof raw !== "string" || raw.length > 40 || !/^[A-Za-z0-9_.-]+$/.test(raw)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Unknown avatar.");
  }
  return raw;
}

/** Response shape for a family doc (dates as epoch milliseconds). */
export function kidResponse(id: string, d: DocumentData): Record<string, unknown> {
  const ms = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : null);
  return {
    playerId: id,
    nickname: d.nickname,
    lastInitial: d.lastInitial ?? "",
    birthYear: d.birthYear,
    sports: d.sports ?? [],
    level: d.level,
    genderRaw: d.genderRaw ?? null,
    avatarId: d.avatarId,
    pinned: d.pinned === true,
    createdAt: ms(d.createdAt),
  };
}

export const addKid = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  if (d.consent !== true) {
    fail("invalid-argument", "CONSENT_REQUIRED", "Confirm you're this child's parent or legal guardian.");
  }
  const nickname = cleanName(d.nickname, "nickname", NICKNAME_MAX);
  const me = await requirePlayer(db, uid);
  const lastInitial = d.lastInitial === undefined ? cleanInitial(initialFrom(me.data.name)) : cleanInitial(d.lastInitial);
  const birthYear = checkBirthYear(d.birthYear, new Date(), d.timeZone);
  const sports = readSports(d.sports, await kidSports(db));
  const level = readLevel(d.level);
  const genderRaw = readGender(d.genderRaw);
  const avatarId = readAvatar(d.avatarId);
  await requireAdult(db, me);
  await countRate(db, uid, "addKid", ADD_KID_PER_DAY, DAY_MS, "You've added a lot of profiles today. Try again tomorrow.");

  const kidId = newKidId();
  await db.runTransaction(async (tx) => {
    const existing = await tx.get(db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid));
    if (existing.size >= MAX_KIDS) fail("resource-exhausted", "KID_LIMIT", `You can add up to ${MAX_KIDS} kids.`);
    const now = Timestamp.now();
    const stub: DocumentData = {
      name: displayName(nickname, lastInitial),
      avatarId,
      elo: 1200,
      eloRatings: {},
      streak: 0,
      email: "",
      phone: "",
      genderRaw: genderRaw ?? "",
      preferredSport: sports[0],
      playerKind: JUNIOR_KIND,
      createdAt: now,
    };
    const family: DocumentData = {
      managedByUid: uid,
      managedByPlayerId: me.id,
      nickname,
      lastInitial,
      birthYear,
      sports,
      level,
      avatarId,
      pinned: false,
      consentAt: now,
      consentVersion: CONSENT_VERSION,
      createdAt: now,
      updatedAt: now,
    };
    if (genderRaw) family.genderRaw = genderRaw;
    tx.create(db.collection("players").doc(kidId), stub);
    tx.create(db.collection(FAMILY_MEMBERS).doc(kidId), family);
  });
  return { playerId: kidId };
});

export const updateKid = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const kidId = canonicalPlayerId(requireString(d, "playerId", 64));
  const famUpdate: DocumentData = {};
  const stubUpdate: DocumentData = {};
  if (d.nickname !== undefined) famUpdate.nickname = cleanName(d.nickname, "nickname", NICKNAME_MAX);
  if (d.lastInitial !== undefined) famUpdate.lastInitial = cleanInitial(d.lastInitial);
  if (d.birthYear !== undefined) famUpdate.birthYear = checkBirthYear(d.birthYear, new Date(), d.timeZone);
  if (d.sports !== undefined) {
    famUpdate.sports = readSports(d.sports, await kidSports(db));
    stubUpdate.preferredSport = (famUpdate.sports as string[])[0];
  }
  if (d.level !== undefined) famUpdate.level = readLevel(d.level);
  if (d.genderRaw !== undefined) {
    const g = readGender(d.genderRaw);
    famUpdate.genderRaw = g ?? FieldValue.delete();
    stubUpdate.genderRaw = g ?? "";
  }
  if (d.avatarId !== undefined) stubUpdate.avatarId = famUpdate.avatarId = readAvatar(d.avatarId);
  if (Object.keys(famUpdate).length === 0) fail("invalid-argument", "INVALID_ARGUMENT", "Nothing to change.");

  if (famUpdate.birthYear !== undefined) {
    const current = await requireOwnKid(db, uid, kidId);
    if (current.data.birthYear !== famUpdate.birthYear) await requireNoAgeLimitedEntries(db, current.id);
  }

  await db.runTransaction(async (tx) => {
    const kid = await requireOwnKid(db, uid, kidId, tx);
    if (famUpdate.nickname !== undefined || famUpdate.lastInitial !== undefined) {
      stubUpdate.name = displayName(
        (famUpdate.nickname as string | undefined) ?? kid.data.nickname,
        (famUpdate.lastInitial as string | undefined) ?? kid.data.lastInitial ?? "",
      );
    }
    famUpdate.updatedAt = Timestamp.now();
    tx.update(kid.ref, famUpdate);
    if (Object.keys(stubUpdate).length > 0) tx.set(db.collection("players").doc(kid.id), stubUpdate, { merge: true });
  });
  return { playerId: kidId };
});

export const removeKid = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const db = getFirestore();
  // No flag check: a parent can always remove a kid, even if the feature is switched off.
  const kid = await requireOwnKid(db, uid, requireString(d, "playerId", 64));
  await leaveKidSessions(db, kid.id, uid);
  await removeKidEntries(db, kid.id);
  await deleteCoachDataFor(db, kid.id);
  await deleteKidPartnerData(db, kid.id);
  await removeKidData(db, kid.id);
  return { removed: true };
});

export const setPinned = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req) as Data;
  const db = getFirestore();
  await requireFamilyEnabled(db, uid);
  const raw = d.playerId;
  const me = await requirePlayer(db, uid);
  const target = typeof raw === "string" && raw && canonicalPlayerId(raw) !== me.id ? canonicalPlayerId(raw) : null;
  await db.runTransaction(async (tx) => {
    if (target) await requireOwnKid(db, uid, target, tx);
    const kids = await tx.get(db.collection(FAMILY_MEMBERS).where("managedByUid", "==", uid));
    for (const k of kids.docs) {
      const want = k.id === target;
      if ((k.get("pinned") === true) !== want) tx.update(k.ref, { pinned: want, updatedAt: Timestamp.now() });
    }
  });
  return { pinnedPlayerId: target ?? me.id };
});

/** The first letter of the parent's last name ("Priya Rao" → "R"), or "". */
function initialFrom(name: unknown): string {
  if (typeof name !== "string") return "";
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return "";
  const first = [...parts[parts.length - 1]][0] ?? "";
  return /^\p{L}$/u.test(first) ? first : "";
}
