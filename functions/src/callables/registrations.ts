import { onCall } from "firebase-functions/v2/https";
import {
  getFirestore, FieldValue, Firestore, Timestamp, Transaction, DocumentData, DocumentReference,
  QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { randomUUID } from "crypto";
import { fail } from "./errors";
import {
  CALLABLE_OPTS, Data, dataOf, optionalString, optionalStringArray, requirePlayer, requireString, requireUid,
} from "./shared";
import { PlayerRef, playerById, resolveDocId, sameId } from "../services/identity";
import { notifyPlayer } from "../services/notifyPlayer";
import {
  FAMILY_MEMBERS, accountUidFor, actingPlayer, ageThisYear, isJunior, requireFamilyEnabled,
} from "../services/family";
import { dobFor } from "../services/playerPrivate";
import {
  TeamRoles, isPlayingRole, normalizeRoles, roleKey, rolesFromFirestore, rolesToFirestore, rosterKeys,
  PlayingRole,
} from "../services/teamRoles";
import { resolveCricketRules } from "../services/cricket";
import { loadDrawState } from "../services/draw/tournament";
import { finishIsFinal, isTournamentFinished } from "../services/tournamentProgress";
import { HttpsError } from "firebase-functions/v2/https";
import {
  AGE_GROUP_RULES, AgeGroup, TournamentDoc, TournamentFormat, isAgeEligible, isSinglesFormat, parseSportType,
} from "../types";

/*
 * Registration callables (shared spec: server-authority-spec.md →
 * Registration). Documents have exactly the shape iOS writes today
 * (FirestoreRegistrationRepository.encode): tournamentId, playerId,
 * partnerId?, teamId?, teamName?, rosterIds? (non-empty), guestNames?
 * (non-empty), captainId?, viceCaptainId?, keeperId?, playerRoles?,
 * createdAt — plus server-kept memberUids. Player ids are UPPER case.
 * Team entries also hold teamEntries/{tournamentId}_{playerId} (lower case).
 */

/** Substitutes allowed beyond the playing side (iOS `rosterLimit`). */
const ROSTER_EXTRA = 4;
const MAX_TEAM_NAME = 40;
const MAX_GUEST_NAME = 40;

interface Tournament {
  id: string;
  ref: DocumentReference;
  data: TournamentDoc;
}

interface Ctx {
  db: Firestore;
  tx: Transaction;
}

// ─── Reads ──────────────────────────────────────────────

async function getTournament({ db, tx }: Ctx, id: string): Promise<Tournament> {
  const ref = db.collection("tournaments").doc(await resolveDocId(db, "tournaments", id));
  const snap = await tx.get(ref);
  if (!snap.exists) fail("not-found", "NOT_FOUND", "This tournament no longer exists.");
  return { id: snap.id, ref, data: snap.data() as TournamentDoc };
}

async function getRegistration({ db, tx }: Ctx, id: string): Promise<QueryDocumentSnapshot> {
  const snap = await tx.get(db.collection("registrations").doc(await resolveDocId(db, "registrations", id)));
  if (!snap.exists) fail("not-found", "NOT_FOUND", "This registration no longer exists.");
  return snap as QueryDocumentSnapshot;
}

async function registrationsFor({ db, tx }: Ctx, tournamentId: string): Promise<QueryDocumentSnapshot[]> {
  return (await tx.get(db.collection("registrations").where("tournamentId", "==", tournamentId))).docs;
}

async function drawExists({ db, tx }: Ctx, tournamentId: string): Promise<boolean> {
  return !(await tx.get(db.collection("matches").where("tournamentId", "==", tournamentId).limit(1))).empty;
}

/**
 * Whether the tournament has finished for good (services/tournamentProgress.ts).
 * A Manual Draw never is: the organizer can add matches at any time.
 */
async function tournamentFinished({ db, tx }: Ctx, tournamentId: string): Promise<boolean> {
  const state = await loadDrawState(db, tournamentId, tx);
  if (!state) return false;
  const t = state.tournament;
  if (!finishIsFinal(t.matchFormat)) return false;
  return isTournamentFinished({
    matchFormat: t.matchFormat,
    swissRounds: t.config.swissRounds,
    advancingPerGroup: t.config.advancingPerGroup,
    formedTeamCount: state.formedTeams.length,
    matches: state.matches.map((m) => m.doc),
  });
}

const DRAW_MADE_REG_CLOSED = "Registration closed: the draw has already been made.";

/** Everyone a registration speaks for (player, partner, roster). */
function membersOf(reg: DocumentData): string[] {
  return [reg.playerId, reg.partnerId, ...(Array.isArray(reg.rosterIds) ? reg.rosterIds : [])]
    .filter((x): x is string => typeof x === "string" && x.length > 0);
}

function entryHolding(regs: QueryDocumentSnapshot[], playerId: string, exceptId?: string) {
  return regs.find((r) => r.id !== exceptId && membersOf(r.data()).some((m) => sameId(m, playerId)));
}

function entryName(reg: DocumentData): string {
  return typeof reg.teamName === "string" && reg.teamName ? reg.teamName : "another entry";
}

// ─── Rules ──────────────────────────────────────────────

function isCricket(t: TournamentDoc): boolean {
  return parseSportType(t.sportType) === "cricket";
}

function isOrganizer(t: TournamentDoc, uid: string): boolean {
  return !!t.createdBy && t.createdBy === uid;
}

/**
 * Registration closes at `registrationDeadline`. Docs without one (or with
 * the apps' "never set" far-future value) close when the tournament starts.
 */
function deadlineOf(t: TournamentDoc): Date {
  const date = t.date instanceof Timestamp ? t.date.toDate() : new Date(8.64e15);
  const d = t.registrationDeadline instanceof Timestamp ? t.registrationDeadline.toDate() : null;
  if (!d || d.getUTCFullYear() >= 3000) return date;
  return d;
}

function requireOpen(t: TournamentDoc): void {
  if (t.statusRaw === "cancelled") fail("failed-precondition", "REG_CLOSED", "This tournament was cancelled.");
  if (Date.now() >= deadlineOf(t).getTime()) {
    fail("failed-precondition", "REG_CLOSED", "Registration is closed for this tournament.");
  }
}

function maxParticipants(t: TournamentDoc): number | null {
  if (!t.formatConfigData) return null;
  try {
    const n = JSON.parse(t.formatConfigData)?.maxParticipants;
    return typeof n === "number" && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Who a call acts for: the caller, or with `forPlayerId` a kid they manage
 * (My Family, family-design.md §8.5). Old apps never send it.
 */
interface Acting {
  me: PlayerRef;
  isKid: boolean;
  birthYear?: number;
  /** The signed-in account's own player. */
  account: PlayerRef;
}

async function actingFor(db: Firestore, tx: Transaction, uid: string, d: Data): Promise<Acting> {
  const forPlayerId = optionalString(d, "forPlayerId", 64)?.trim() || undefined;
  if (!forPlayerId) {
    const me = await requirePlayer(db, uid, tx);
    return { me, isKid: false, account: me };
  }
  const a = await actingPlayer(db, uid, forPlayerId, tx);
  if (a.isKid) await requireFamilyEnabled(db, uid, tx);
  return { me: a.player, isKid: a.isKid, birthYear: a.birthYear, account: a.me };
}

/** u12…u19: an upper age limit and no lower one. Kids enter only these. */
export function isJuniorGroup(ageGroup: AgeGroup): boolean {
  const r = AGE_GROUP_RULES[ageGroup];
  return !!r && r.min === undefined && r.max !== undefined && r.max <= 19;
}

/** Junior divisions go by birth year: the age reached in the tournament's year. */
function tournamentYear(t: TournamentDoc): number {
  return t.date instanceof Timestamp ? t.date.toDate().getUTCFullYear() : new Date().getUTCFullYear();
}

/** "Under 13 in 2027" for junior groups, else null. */
export function juniorRule(t: TournamentDoc): string | null {
  const ageGroup = (t.ageGroupRaw || "open") as AgeGroup;
  if (!isJuniorGroup(ageGroup)) return null;
  return `Under ${AGE_GROUP_RULES[ageGroup].max} in ${tournamentYear(t)}`;
}

function firstName(p: PlayerRef): string {
  return String(p.data.name || "This player").split(" ")[0];
}

/** A kid's birth-year age check (KIDS_JUNIOR_ONLY / AGE_OUT_OF_RANGE). */
function checkKidAge(t: TournamentDoc, kid: PlayerRef, birthYear: number): void {
  const ageGroup = (t.ageGroupRaw || "open") as AgeGroup;
  if (!isJuniorGroup(ageGroup)) {
    fail("failed-precondition", "KIDS_JUNIOR_ONLY", "Kids can enter junior age-group events only. This one is for adults.");
  }
  const year = tournamentYear(t);
  const age = ageThisYear(birthYear, year);
  if (!isAgeEligible(age, ageGroup)) {
    fail("failed-precondition", "AGE_OUT_OF_RANGE",
      `${firstName(kid)} turns ${age} in ${year}. This event is for under ${AGE_GROUP_RULES[ageGroup].max}s.`);
  }
}

/** A junior stub's birth year from its family doc (read in `tx`). */
async function birthYearOf(db: Firestore, tx: Transaction, kid: PlayerRef): Promise<number | undefined> {
  const snap = await tx.get(db.collection(FAMILY_MEMBERS).doc(kid.id.toUpperCase()));
  const y = snap.get("birthYear");
  return typeof y === "number" ? y : undefined;
}

/** Age-group check for whoever the call acts for. Adults: DOB (private first, then legacy public) in `tx`. */
async function checkAge(db: Firestore, tx: Transaction, t: TournamentDoc, a: Acting): Promise<void> {
  if (a.isKid) return checkKidAge(t, a.me, a.birthYear!);
  const me = a.me;
  const ageGroup = (t.ageGroupRaw || "open") as AgeGroup;
  if (ageGroup === "open" || !AGE_GROUP_RULES[ageGroup]) return;
  const dob = await dobFor(db, me, tx);
  if (!dob) {
    fail("failed-precondition", "INVALID_ARGUMENT",
      "This tournament has an age restriction. Set your date of birth in your profile to register.");
  }
  const birth = dob.toDate();
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const m = today.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
  if (!isAgeEligible(age, ageGroup)) {
    fail("failed-precondition", "INVALID_ARGUMENT", `This tournament's age group doesn't include your age (${age}).`);
  }
}

const KID_PAIR_MESSAGE = "Kids can partner another kid, or their own parent or guardian.";

/** A junior pairs with another junior, or with the adult who manages them (PARTNER_NOT_ALLOWED). */
async function checkPair(db: Firestore, tx: Transaction, a: PlayerRef, b: PlayerRef): Promise<void> {
  const ja = isJunior(a.data);
  if (ja === isJunior(b.data)) return;
  const [kid, adult] = ja ? [a, b] : [b, a];
  const parentUid = await accountUidFor(db, kid.data, kid.id, tx);
  if (!parentUid || parentUid !== adult.data.firebaseUid) fail("failed-precondition", "PARTNER_NOT_ALLOWED", KID_PAIR_MESSAGE);
}

/**
 * Naming a junior as partner directly needs them in the caller's family.
 * Another family's kid joins through joinAsPartner (their parent opts in).
 */
async function checkPickedJunior(db: Firestore, tx: Transaction, uid: string, p: PlayerRef): Promise<void> {
  if (!isJunior(p.data)) return;
  if ((await accountUidFor(db, p.data, p.id, tx)) !== uid) {
    fail("failed-precondition", "PARTNER_NOT_ALLOWED",
      "You can add your own kids as partners. Another family's kid can join your entry from the Teams tab.");
  }
}

function rosterLimit(t: TournamentDoc): number {
  return resolveCricketRules(t.rulesData).playersPerSide + ROSTER_EXTRA;
}

function cleanGuestNames(raw: string[] | undefined): string[] {
  const out: string[] = [];
  for (const name of raw ?? []) {
    const n = name.trim();
    if (!n) continue;
    if (n.length > MAX_GUEST_NAME) fail("invalid-argument", "INVALID_ARGUMENT", "A guest name is too long.");
    if (!out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

function cleanTeamName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const n = raw.trim();
  if (!n) fail("invalid-argument", "INVALID_ARGUMENT", "Give the team a name.");
  if (n.length > MAX_TEAM_NAME) fail("invalid-argument", "INVALID_ARGUMENT", `Team names are up to ${MAX_TEAM_NAME} characters.`);
  return n;
}

/** Reads every roster player (UPPER-cased ids, de-duplicated); unknown ids fail. */
async function readRoster(ctx: Ctx, ids: string[]): Promise<PlayerRef[]> {
  const out: PlayerRef[] = [];
  for (const id of ids) {
    if (out.some((p) => sameId(p.id, id))) continue;
    const p = await playerById(ctx.db, id, ctx.tx);
    if (!p) fail("invalid-argument", "INVALID_ARGUMENT", "A player on the roster no longer exists.");
    if (isJunior(p.data)) fail("failed-precondition", "PARTNER_NOT_ALLOWED", "Kids can't be on team rosters yet.");
    out.push(p);
  }
  return out;
}

/** Roster players already playing for another entry in this tournament → ALREADY_ENTERED_TEAM. */
function checkRosterFree(regs: QueryDocumentSnapshot[], roster: PlayerRef[], exceptId?: string): void {
  for (const p of roster) {
    const other = entryHolding(regs, p.id, exceptId);
    if (other) {
      fail("failed-precondition", "ALREADY_ENTERED_TEAM",
        `${p.data.name || "A player"} already plays for ${entryName(other.data())} in this tournament.`);
    }
  }
}

function checkRosterSize(t: TournamentDoc, rosterCount: number): void {
  const limit = rosterLimit(t);
  if (rosterCount > limit) {
    fail("invalid-argument", "INVALID_ARGUMENT", `A team can name up to ${limit} players for this event.`);
  }
}

/** Roles from callable input ({ captainId, viceCaptainId, keeperId, playerRoles }). */
function rolesFromInput(d: Data): TeamRoles {
  const playing: Record<string, PlayingRole> = {};
  const raw = d.playerRoles;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "object" || Array.isArray(raw)) {
      fail("invalid-argument", "INVALID_ARGUMENT", "playerRoles must map players to roles.");
    }
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!isPlayingRole(v)) fail("invalid-argument", "INVALID_ARGUMENT", `Unknown playing role "${String(v)}".`);
      playing[roleKey(k)] = v;
    }
  }
  const key = (name: string) => {
    const v = optionalString(d, name, 100);
    return v ? roleKey(v) : undefined;
  };
  return { captain: key("captainId"), viceCaptain: key("viceCaptainId"), keeper: key("keeperId"), playing };
}

/** setRoles / updateRoster role checks against the side's keys (`rosterKeys`). */
function checkRolesInput(input: TeamRoles, keys: string[]): void {
  const inSide = new Set(keys);
  const notOnSide = (k?: string) => k !== undefined && !inSide.has(k);
  if (keys.length > 0 && !input.captain) fail("invalid-argument", "INVALID_ARGUMENT", "Pick a captain.");
  if ([input.captain, input.viceCaptain, input.keeper, ...Object.keys(input.playing)].some(notOnSide)) {
    fail("invalid-argument", "INVALID_ARGUMENT", "Roles can only go to players on the team sheet.");
  }
  if (input.viceCaptain && input.viceCaptain === input.captain) {
    fail("invalid-argument", "INVALID_ARGUMENT", "The captain can't also be vice-captain.");
  }
}

/** Role fields to write; roles that were set before and are now empty are deleted. */
function roleUpdate(roles: TeamRoles): DocumentData {
  const fields = rolesToFirestore(roles);
  const out: DocumentData = {};
  for (const k of ["captainId", "viceCaptainId", "keeperId", "playerRoles"]) {
    out[k] = fields[k] ?? FieldValue.delete();
  }
  return out;
}

/** Account uids for `memberUids`: each player's own, or a junior's parent (read in `tx`, before any write). */
async function uidsFor(db: Firestore, tx: Transaction, players: Array<PlayerRef | null | undefined>): Promise<string[]> {
  const out: string[] = [];
  for (const p of players) {
    if (!p) continue;
    const uid = await accountUidFor(db, p.data, p.id, tx);
    if (uid && !out.includes(uid)) out.push(uid);
  }
  return out;
}

function teamEntryLock(db: Firestore, tournamentId: string, playerId: string): DocumentReference {
  return db.collection("teamEntries").doc(`${tournamentId.toLowerCase()}_${playerId.toLowerCase()}`);
}

/** Captain or vice-captain (by role), whoever entered the team, or the organizer. */
function canManageTeam(reg: DocumentData, t: TournamentDoc, me: PlayerRef, uid: string): boolean {
  if (sameId(reg.playerId, me.id) || isOrganizer(t, uid)) return true;
  const roles = rolesFromFirestore(reg);
  const mine = roleKey(me.id);
  return roles.captain === mine || roles.viceCaptain === mine;
}

/**
 * One-entry-per-person locks (`teamEntries/{tid}_{pid}`, lower case) are
 * held by whoever entered the team and by every named roster player, all
 * pointing at the registration. Locks of other (live) entries never get
 * here: the roster checks refuse those players first.
 */
function lockPlayers(reg: { playerId: string; rosterIds?: string[] }): string[] {
  const out: string[] = [];
  for (const id of [reg.playerId, ...(reg.rosterIds ?? [])]) {
    if (typeof id === "string" && id && !out.some((x) => sameId(x, id))) out.push(id);
  }
  return out;
}

function isTeamEntry(reg: DocumentData): boolean {
  return reg.teamId !== undefined || reg.teamName !== undefined;
}

// ─── register ───────────────────────────────────────────

/**
 * register({ tournamentId, forPlayerId?, partnerId?, team?: { teamId?, teamName, rosterIds,
 *   guestNames?, captainId?, viceCaptainId?, keeperId?, playerRoles? } })
 *   -> { registrationId }
 * forPlayerId: a kid the caller manages enters (junior age groups only, by
 * birth year; partner a sibling or the caller; no team entries).
 */
export const register = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const tournamentId = requireString(d, "tournamentId", 64);
  const partnerIdRaw = optionalString(d, "partnerId", 64)?.trim() || undefined;
  const teamRaw = d.team;
  if (teamRaw !== undefined && teamRaw !== null && (typeof teamRaw !== "object" || Array.isArray(teamRaw))) {
    fail("invalid-argument", "INVALID_ARGUMENT", "team must be an object.");
  }
  const team = (teamRaw ?? undefined) as Data | undefined;
  const db = getFirestore();
  const registrationId = randomUUID().toUpperCase();

  await db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const t = await getTournament(ctx, tournamentId);
    const acting = await actingFor(db, tx, uid, d);
    const me = acting.me;
    const regs = await registrationsFor(ctx, t.id);
    const hasDraw = await drawExists(ctx, t.id);

    // Reads that depend on the entry type (all before any write).
    let partner: PlayerRef | null = null;
    let roster: PlayerRef[] = [];
    let teamDoc: DocumentData | undefined;
    let lockRef: DocumentReference | undefined;
    let lockTaken = false;
    if (team) {
      roster = await readRoster(ctx, optionalStringArray(team, "rosterIds", 60) ?? []);
      const teamId = optionalString(team, "teamId", 64)?.trim() || undefined;
      if (teamId) {
        const ts = await tx.get(db.collection("teams").doc(teamId));
        if (!ts.exists) fail("not-found", "NOT_FOUND", "That team no longer exists.");
        teamDoc = ts.data();
      }
      lockRef = teamEntryLock(db, t.id, me.id);
      // A lock left behind by a deleted registration doesn't count.
      const lock = await tx.get(lockRef);
      const heldBy = lock.exists ? lock.get("registrationId") : undefined;
      lockTaken = lock.exists && (typeof heldBy !== "string" || !heldBy ||
        (await tx.get(db.collection("registrations").doc(heldBy))).exists);
    } else if (partnerIdRaw) {
      partner = await playerById(db, partnerIdRaw, tx);
      if (!partner) fail("not-found", "NOT_FOUND", "That partner no longer exists.");
    }
    const partnerBirthYear = partner && isJunior(partner.data) ? await birthYearOf(db, tx, partner) : undefined;

    // Checks.
    if (t.data.statusRaw !== "cancelled" && hasDraw) fail("failed-precondition", "REG_CLOSED", DRAW_MADE_REG_CLOSED);
    requireOpen(t.data);
    if (acting.isKid && team) fail("failed-precondition", "SPORT_NOT_ALLOWED", "Kids can't enter teams yet.");
    await checkAge(db, tx, t.data, acting);
    if (isCricket(t.data) && !team) {
      fail("failed-precondition", "SPORT_NOT_ALLOWED", "Cricket tournaments take team entries. Register a team.");
    }
    if (!isCricket(t.data) && team) {
      fail("failed-precondition", "SPORT_NOT_ALLOWED", "Team entries are only for team sports.");
    }
    const mine = entryHolding(regs, me.id);
    if (mine) {
      fail("already-exists", isTeamEntry(mine.data()) ? "ALREADY_ENTERED_TEAM" : "ALREADY_REGISTERED",
        isTeamEntry(mine.data())
          ? `You already play for ${entryName(mine.data())} in this tournament.`
          : "You're already registered for this tournament.");
    }
    if (lockTaken) {
      fail("already-exists", "ALREADY_ENTERED_TEAM", "You've already entered a team in this tournament.");
    }
    const max = maxParticipants(t.data);
    if (max !== null && regs.length >= max) {
      fail("resource-exhausted", "REG_FULL", "This tournament is full.");
    }

    const doc: DocumentData = {
      tournamentId: t.id,
      playerId: me.id,
      createdAt: Timestamp.now(),
    };

    if (team) {
      const teamName = cleanTeamName(optionalString(team, "teamName", 200) ?? (teamDoc?.name as string | undefined));
      if (!teamName) fail("invalid-argument", "INVALID_ARGUMENT", "Give the team a name.");
      const guestNames = cleanGuestNames(optionalStringArray(team, "guestNames", 60));
      checkRosterSize(t.data, roster.length + guestNames.length);
      checkRosterFree(regs, roster);
      const rosterIds = roster.map((p) => p.id);
      const roles = normalizeRoles(rolesFromInput(team), rosterKeys(rosterIds, guestNames), me.id);
      const teamId = optionalString(team, "teamId", 64)?.trim();
      if (teamId) doc.teamId = teamId;
      doc.teamName = teamName;
      if (rosterIds.length > 0) doc.rosterIds = rosterIds;
      if (guestNames.length > 0) doc.guestNames = guestNames;
      Object.assign(doc, rolesToFirestore(roles));
      doc.memberUids = await uidsFor(db, tx, [me, ...roster]);
      tx.set(lockRef!, { tournamentId: t.id, playerId: me.id, registrationId });
      for (const p of roster) {
        if (sameId(p.id, me.id)) continue;
        tx.set(teamEntryLock(db, t.id, p.id), { tournamentId: t.id, playerId: p.id, registrationId });
      }
    } else {
      const format = t.data.formatRaw as TournamentFormat;
      if (partner) {
        if (isSinglesFormat(format)) fail("invalid-argument", "INVALID_ARGUMENT", "Singles events don't take partners.");
        if (t.data.randomPairing) {
          fail("invalid-argument", "INVALID_ARGUMENT", "Partners are paired randomly in this tournament.");
        }
        if (sameId(partner.id, me.id)) fail("invalid-argument", "INVALID_ARGUMENT", "You can't partner yourself.");
        if (entryHolding(regs, partner.id)) {
          fail("already-exists", "ALREADY_REGISTERED", `${partner.data.name || "Your partner"} is already registered.`);
        }
        checkMixedPair(format, me, partner);
        await checkPickedJunior(db, tx, uid, partner);
        await checkPair(db, tx, me, partner);
        if (isJunior(partner.data)) {
          if (partnerBirthYear === undefined) fail("failed-precondition", "PARTNER_NOT_ALLOWED", KID_PAIR_MESSAGE);
          checkKidAge(t.data, partner, partnerBirthYear);
        }
        doc.partnerId = partner.id;
      }
      doc.memberUids = await uidsFor(db, tx, [me, partner]);
    }
    tx.set(db.collection("registrations").doc(registrationId), doc);
  });
  return { registrationId };
});

// ─── previewEntry ───────────────────────────────────────

/**
 * previewEntry({ tournamentId, forPlayerId? }) -> { eligible, reason?, reasonCode?,
 *   ageRule, ageNote?, drawName }
 * Read-only. Feeds the eligibility box and draw-name preview in the apps'
 * Who's playing? step (family-design.md F9). Runs the same checks as
 * register for a solo entry; `reason` is register's message.
 */
export const previewEntry = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const tournamentId = requireString(d, "tournamentId", 64);
  const db = getFirestore();
  return db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const t = await getTournament(ctx, tournamentId);
    const acting = await actingFor(db, tx, uid, d);
    const regs = await registrationsFor(ctx, t.id);
    const hasDraw = await drawExists(ctx, t.id);
    const ageRule = juniorRule(t.data);
    const year = tournamentYear(t.data);
    const ageNote = acting.isKid && acting.birthYear !== undefined
      ? `${firstName(acting.me)} turns ${ageThisYear(acting.birthYear, year)} in ${year}` : undefined;
    let reason: string | undefined;
    let reasonCode: string | undefined;
    try {
      if (t.data.statusRaw !== "cancelled" && hasDraw) fail("failed-precondition", "REG_CLOSED", DRAW_MADE_REG_CLOSED);
      requireOpen(t.data);
      if (acting.isKid && isCricket(t.data)) fail("failed-precondition", "SPORT_NOT_ALLOWED", "Kids can't enter teams yet.");
      await checkAge(db, tx, t.data, acting);
      const held = entryHolding(regs, acting.me.id);
      if (held) {
        fail("already-exists", "ALREADY_REGISTERED", acting.isKid
          ? `${firstName(acting.me)} is already registered for this tournament.`
          : "You're already registered for this tournament.");
      }
      const max = maxParticipants(t.data);
      if (max !== null && regs.length >= max) fail("resource-exhausted", "REG_FULL", "This tournament is full.");
    } catch (err) {
      if (!(err instanceof HttpsError)) throw err;
      reason = err.message;
      reasonCode = (err.details as { reason?: string } | undefined)?.reason;
    }
    return {
      eligible: reason === undefined,
      ...(reason !== undefined ? { reason, reasonCode } : {}),
      ageRule,
      ...(ageNote ? { ageNote } : {}),
      drawName: String(acting.me.data.name || ""),
    };
  });
});

function checkMixedPair(format: TournamentFormat, a: PlayerRef, b: PlayerRef): void {
  if (format !== "mixedDoubles") return;
  const ga = a.data.genderRaw;
  const gb = b.data.genderRaw;
  const known = (g: string) => g === "male" || g === "female";
  if (!known(ga) || !known(gb)) {
    fail("failed-precondition", "GENDER_REQUIRED", "Mixed doubles needs both players' gender set.");
  }
  if (ga === gb) fail("failed-precondition", "INVALID_ARGUMENT", "Mixed doubles pairs one man and one woman.");
}

// ─── withdraw ───────────────────────────────────────────

/**
 * withdraw({ registrationId, forPlayerId? }) -> { result: "deleted" | "partnerCleared" | "leftRoster" }
 * Registrant or organizer deletes the entry (and its team lock); a partner
 * leaves (partnerId cleared); a roster player removes themself.
 */
export const withdraw = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const registrationId = requireString(d, "registrationId", 64);
  const db = getFirestore();

  const result = await db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const regSnap = await getRegistration(ctx, registrationId);
    const reg = regSnap.data();
    const t = await getTournament(ctx, reg.tournamentId);
    const me = (await actingFor(db, tx, uid, d)).me;
    const hasDraw = await drawExists(ctx, t.id);
    // Team locks (whoever entered + roster), read before any write.
    const locks = isTeamEntry(reg)
      ? await Promise.all(lockPlayers(reg as { playerId: string; rosterIds?: string[] }).map(async (id) => {
        const ref = teamEntryLock(db, reg.tournamentId, id);
        return { id, ref, snap: await tx.get(ref) };
      }))
      : [];
    const ownsLock = (l: (typeof locks)[number]) => l.snap.exists && sameId(l.snap.get("registrationId"), regSnap.id);
    // Uids of whoever stays, for memberUids (read before writes).
    const stay = async (ids: string[]) => {
      const out: PlayerRef[] = [];
      for (const id of ids) {
        const p = await playerById(db, id, tx);
        if (p) out.push(p);
      }
      return uidsFor(db, tx, out);
    };

    const isRegistrant = sameId(reg.playerId, me.id);
    const organizer = isOrganizer(t.data, uid);
    const isPartner = sameId(reg.partnerId, me.id);
    const rosterIds: string[] = Array.isArray(reg.rosterIds) ? reg.rosterIds : [];
    const onRoster = rosterIds.some((id) => sameId(id, me.id));
    if (!isRegistrant && !organizer && !isPartner && !onRoster) {
      fail("permission-denied", "NOT_PARTICIPANT", "You're not part of this entry.");
    }
    if (hasDraw) fail("failed-precondition", "DRAW_EXISTS", "You can't withdraw once the draw has been made.");

    if (isRegistrant || organizer) {
      tx.delete(regSnap.ref);
      for (const l of locks) if (ownsLock(l)) tx.delete(l.ref);
      return "deleted" as const;
    }
    if (isPartner) {
      const uids = await stay(membersOf({ ...reg, partnerId: undefined }));
      tx.update(regSnap.ref, { partnerId: FieldValue.delete(), memberUids: uids });
      return "partnerCleared" as const;
    }
    const remaining = rosterIds.filter((id) => !sameId(id, me.id));
    const guestNames: string[] = Array.isArray(reg.guestNames) ? reg.guestNames : [];
    const roles = normalizeRoles(rolesFromFirestore(reg), rosterKeys(remaining, guestNames), reg.playerId);
    const uids = await stay(membersOf({ ...reg, rosterIds: remaining }));
    tx.update(regSnap.ref, {
      rosterIds: remaining.length > 0 ? remaining : FieldValue.delete(),
      memberUids: uids,
      ...roleUpdate(roles),
    });
    for (const l of locks) if (sameId(l.id, me.id) && ownsLock(l)) tx.delete(l.ref);
    return "leftRoster" as const;
  });
  return { result };
});

// ─── joinAsPartner ──────────────────────────────────────

/**
 * joinAsPartner({ registrationId, forPlayerId? }) -> { registrationId }
 * Caller (or a kid they manage) becomes the partner on an open doubles
 * registration. If they had their own solo entry it is removed; if they
 * partnered someone else they leave that entry. Kids pair with kids (any
 * family: this is how two families partner up) or their own parent. The
 * registrant (a junior's parent) is told.
 */
export const joinAsPartner = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const registrationId = requireString(d, "registrationId", 64);
  const db = getFirestore();

  const joined = await db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const regSnap = await getRegistration(ctx, registrationId);
    const reg = regSnap.data();
    const t = await getTournament(ctx, reg.tournamentId);
    const acting = await actingFor(db, tx, uid, d);
    const me = acting.me;
    const regs = await registrationsFor(ctx, t.id);
    const hasDraw = await drawExists(ctx, t.id);
    const registrant = await playerById(db, reg.playerId, tx);
    // The caller's current entry and everyone's account uids, read before any write.
    const mine = entryHolding(regs, me.id, regSnap.id);
    const leftBehind = mine && sameId(mine.get("partnerId"), me.id) ? await playerById(db, mine.get("playerId"), tx) : null;
    const leftBehindUids = await uidsFor(db, tx, [leftBehind]);
    const pairUids = await uidsFor(db, tx, [registrant, me]);

    const format = t.data.formatRaw as TournamentFormat;
    if (isCricket(t.data) || isTeamEntry(reg) || isSinglesFormat(format)) {
      fail("failed-precondition", "INVALID_ARGUMENT", "This entry doesn't take a partner.");
    }
    if (t.data.statusRaw !== "cancelled" && hasDraw) fail("failed-precondition", "DRAW_EXISTS", DRAW_MADE_REG_CLOSED);
    requireOpen(t.data);
    if (sameId(reg.playerId, me.id)) fail("invalid-argument", "INVALID_ARGUMENT", "You can't partner yourself.");
    if (sameId(reg.partnerId, me.id)) return null;
    if (typeof reg.partnerId === "string" && reg.partnerId.length > 0) {
      fail("failed-precondition", "REG_FULL", "That player already has a partner.");
    }
    await checkAge(db, tx, t.data, acting);
    if (!registrant) fail("not-found", "NOT_FOUND", "That player no longer exists.");
    checkMixedPair(format, registrant, me);
    await checkPair(db, tx, registrant, me);

    if (mine) {
      const m = mine.data();
      if (sameId(m.playerId, me.id) && !m.partnerId) {
        tx.delete(mine.ref); // solo entry merges into this one
      } else if (sameId(m.partnerId, me.id)) {
        tx.update(mine.ref, { partnerId: FieldValue.delete(), memberUids: leftBehindUids });
      } else {
        fail("already-exists", "ALREADY_REGISTERED", "You're already on a team in this tournament. Withdraw first.");
      }
    }
    tx.update(regSnap.ref, { partnerId: me.id, memberUids: pairUids });
    return { t, registrant, me };
  });

  if (joined && joined.registrant.data.firebaseUid !== uid) {
    const name = joined.t.data.title ? `"${joined.t.data.title}"` : "the tournament";
    await notifyPlayer(db, joined.registrant.data, {
      type: "partner_added",
      title: "New Partner 🤝",
      body: `${joined.me.data.name || "A player"} is now your partner in ${name}.`,
      data: { tournamentId: joined.t.id, registrationId },
    }, joined.registrant.id);
  }
  return { registrationId };
});

// ─── changePartner ──────────────────────────────────────

/**
 * changePartner({ registrationId, partnerId, forPlayerId? }) -> { registrationId }
 * Registrant or organizer sets or swaps the partner on a doubles entry until
 * the draw is made. If the new partner has their own solo entry (no partner)
 * it merges into this one: deleted, with any lock, in the same transaction
 * (as the apps' "pick partner" from the solo list always allowed). A partner
 * already in a pair or team is refused. Old and new partner are told.
 * Kids (forPlayerId) follow the pairing rules: another kid, or the parent;
 * only the organizer can name another family's kid.
 */
export const changePartner = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const registrationId = requireString(d, "registrationId", 64);
  const partnerId = requireString(d, "partnerId", 64);
  const db = getFirestore();

  const result = await db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const regSnap = await getRegistration(ctx, registrationId);
    const reg = regSnap.data();
    const t = await getTournament(ctx, reg.tournamentId);
    const me = (await actingFor(db, tx, uid, d)).me;
    const regs = await registrationsFor(ctx, t.id);
    const hasDraw = await drawExists(ctx, t.id);
    const registrant = await playerById(db, reg.playerId, tx);
    const partner = await playerById(db, partnerId, tx);
    const pairUids = await uidsFor(db, tx, [registrant, partner]);
    const partnerBirthYear = partner && isJunior(partner.data) ? await birthYearOf(db, tx, partner) : undefined;
    const oldPartner = typeof reg.partnerId === "string" && reg.partnerId
      ? await playerById(db, reg.partnerId, tx) : null;
    // The new partner's current entry (and its lock, if any), read before any write.
    const partnerEntry = partner ? entryHolding(regs, partner.id, regSnap.id) : undefined;
    const partnerLockRef = partnerEntry && typeof partnerEntry.get("playerId") === "string"
      ? teamEntryLock(db, t.id, partnerEntry.get("playerId")) : undefined;
    const partnerLock = partnerLockRef ? await tx.get(partnerLockRef) : undefined;

    const organizer = isOrganizer(t.data, uid);
    if (!sameId(reg.playerId, me.id) && !organizer) {
      fail("permission-denied", "NOT_PARTICIPANT", "Only the player who entered (or the organizer) can change partners.");
    }
    const format = t.data.formatRaw as TournamentFormat;
    if (isCricket(t.data) || isTeamEntry(reg) || isSinglesFormat(format)) {
      fail("failed-precondition", "INVALID_ARGUMENT", "This entry doesn't take a partner.");
    }
    if (t.data.randomPairing && !organizer) {
      fail("invalid-argument", "INVALID_ARGUMENT", "Partners are paired randomly in this tournament.");
    }
    if (hasDraw) fail("failed-precondition", "DRAW_EXISTS", "Partners can't change once the draw has been made.");
    if (!partner) fail("not-found", "NOT_FOUND", "That partner no longer exists.");
    if (!registrant) fail("not-found", "NOT_FOUND", "That player no longer exists.");
    if (sameId(partner.id, reg.playerId)) fail("invalid-argument", "INVALID_ARGUMENT", "A player can't partner themself.");
    if (sameId(partner.id, reg.partnerId)) return { id: regSnap.id, changed: false, t, partner, oldPartner: null };
    let mergeSolo = false;
    if (partnerEntry) {
      const pe = partnerEntry.data();
      mergeSolo = sameId(pe.playerId, partner.id) && !pe.partnerId && !isTeamEntry(pe);
      if (!mergeSolo) {
        fail("already-exists", "ALREADY_REGISTERED", `${partner.data.name || "That player"} is already registered in this tournament.`);
      }
    }
    checkMixedPair(format, registrant, partner);
    if (!organizer) await checkPickedJunior(db, tx, uid, partner);
    await checkPair(db, tx, registrant, partner);
    if (isJunior(partner.data)) {
      if (partnerBirthYear === undefined) fail("failed-precondition", "PARTNER_NOT_ALLOWED", KID_PAIR_MESSAGE);
      checkKidAge(t.data, partner, partnerBirthYear);
    }
    if (mergeSolo && partnerEntry) {
      tx.delete(partnerEntry.ref); // their solo entry merges into this one
      if (partnerLockRef && partnerLock?.exists && sameId(partnerLock.get("registrationId"), partnerEntry.id)) {
        tx.delete(partnerLockRef);
      }
    }
    tx.update(regSnap.ref, { partnerId: partner.id, memberUids: pairUids });
    return { id: regSnap.id, changed: true, t, partner, oldPartner };
  });

  if (result.changed) {
    const name = result.t.data.title ? `"${result.t.data.title}"` : "the tournament";
    const data = { tournamentId: result.t.id, registrationId: result.id };
    await notifyPlayer(db, result.partner.data, {
      type: "partner_added",
      title: "New Partner 🤝",
      body: `You've been added as a partner in ${name}.`,
      data,
    }, result.partner.id);
    if (result.oldPartner && !sameId(result.oldPartner.id, result.partner.id)) {
      await notifyPlayer(db, result.oldPartner.data, {
        type: "partner_removed",
        title: "Partner Changed",
        body: `You're no longer partnered in ${name}.`,
        data,
      }, result.oldPartner.id);
    }
  }
  return { registrationId: result.id };
});

// ─── updateRoster ───────────────────────────────────────

/**
 * updateRoster({ registrationId, rosterIds, guestNames, teamName?, captainId?, viceCaptainId?,
 *   keeperId?, playerRoles? }) -> { registrationId }
 * Registrant, captain, vice-captain or organizer (by the roles stored before
 * the call), until the draw is made (then DRAW_EXISTS: only roles can change,
 * through setRoles). Roster, name and roles are saved together:
 * - with any role field, the roles are exactly the ones given, validated
 *   like setRoles against the new side (a captain while anyone plays, every
 *   role holder on the side, captain ≠ vice-captain);
 * - without role fields (older apps), the stored roles follow the new side:
 *   removed players lose their roles, and removing the captain is refused.
 * Team entry locks follow the roster.
 */
export const updateRoster = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const registrationId = requireString(d, "registrationId", 64);
  const rosterInput = optionalStringArray(d, "rosterIds", 60);
  if (!rosterInput) fail("invalid-argument", "INVALID_ARGUMENT", "Missing rosterIds.");
  const guestNames = cleanGuestNames(optionalStringArray(d, "guestNames", 60));
  const teamName = cleanTeamName(optionalString(d, "teamName", 200));
  const withRoles = ["captainId", "viceCaptainId", "keeperId", "playerRoles"].some((k) => d[k] !== undefined);
  const input = withRoles ? rolesFromInput(d) : undefined;
  const db = getFirestore();

  await db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const regSnap = await getRegistration(ctx, registrationId);
    const reg = regSnap.data();
    const t = await getTournament(ctx, reg.tournamentId);
    const me = await requirePlayer(db, uid, tx);
    const regs = await registrationsFor(ctx, t.id);
    const hasDraw = await drawExists(ctx, t.id);
    const roster = await readRoster(ctx, rosterInput);
    const registrant = await playerById(db, reg.playerId, tx);
    // Locks of players leaving the roster (read before any write).
    const oldRoster: string[] = Array.isArray(reg.rosterIds) ? reg.rosterIds : [];
    const leaving = oldRoster.filter((id) => !sameId(id, reg.playerId) && !roster.some((p) => sameId(p.id, id)));
    const leavingLocks = await Promise.all(leaving.map(async (id) => {
      const ref = teamEntryLock(db, reg.tournamentId, id);
      return { ref, snap: await tx.get(ref) };
    }));
    const memberUids = await uidsFor(db, tx, [registrant, ...roster]);

    if (!isTeamEntry(reg)) fail("failed-precondition", "INVALID_ARGUMENT", "Only team entries have a roster.");
    if (!canManageTeam(reg, t.data, me, uid)) {
      fail("permission-denied", "NOT_PARTICIPANT",
        "Only the captain, vice-captain, whoever entered the team, or the organizer can change the roster.");
    }
    if (hasDraw) {
      fail("failed-precondition", "DRAW_EXISTS", "The team sheet locks once the draw is made. You can still change roles.");
    }
    checkRosterSize(t.data, roster.length + guestNames.length);
    checkRosterFree(regs, roster, regSnap.id);

    const rosterIds = roster.map((p) => p.id);
    const keys = rosterKeys(rosterIds, guestNames);
    let wanted: TeamRoles;
    if (input) {
      checkRolesInput(input, keys);
      wanted = input;
    } else {
      wanted = rolesFromFirestore(reg);
      if (keys.length > 0 && wanted.captain && !keys.includes(wanted.captain)) {
        fail("invalid-argument", "INVALID_ARGUMENT", "Pick a new captain before removing the captain.");
      }
    }
    const roles = normalizeRoles(wanted, keys, reg.playerId);
    const update: DocumentData = {
      rosterIds: rosterIds.length > 0 ? rosterIds : FieldValue.delete(),
      guestNames: guestNames.length > 0 ? guestNames : FieldValue.delete(),
      memberUids,
      ...roleUpdate(roles),
    };
    if (teamName) update.teamName = teamName;
    tx.update(regSnap.ref, update);
    for (const l of leavingLocks) {
      if (l.snap.exists && sameId(l.snap.get("registrationId"), regSnap.id)) tx.delete(l.ref);
    }
    for (const p of roster) {
      if (sameId(p.id, reg.playerId) || oldRoster.some((id) => sameId(id, p.id))) continue;
      tx.set(teamEntryLock(db, t.id, p.id), { tournamentId: t.id, playerId: p.id, registrationId: regSnap.id });
    }
  });
  return { registrationId };
});

// ─── setRoles ───────────────────────────────────────────

/**
 * setRoles({ registrationId, captainId, viceCaptainId?, keeperId?, playerRoles? })
 *   -> { captainId?, viceCaptainId?, keeperId?, playerRoles? } (as stored)
 * Keys are player ids or `guest:<name>` and must be on the side. The captain
 * can't also be vice-captain; there is always a captain while anyone plays.
 * Registrant, captain, vice-captain or organizer; also after the draw, until
 * the tournament has finished (FIELDS_LOCKED).
 */
export const setRoles = onCall(CALLABLE_OPTS, async (req) => {
  const uid = requireUid(req);
  const d = dataOf(req);
  const registrationId = requireString(d, "registrationId", 64);
  const input = rolesFromInput(d);
  const db = getFirestore();

  return db.runTransaction(async (tx) => {
    const ctx = { db, tx };
    const regSnap = await getRegistration(ctx, registrationId);
    const reg = regSnap.data();
    const t = await getTournament(ctx, reg.tournamentId);
    const me = await requirePlayer(db, uid, tx);
    const finished = await tournamentFinished(ctx, t.id);

    if (!isTeamEntry(reg)) fail("failed-precondition", "INVALID_ARGUMENT", "Only team entries have roles.");
    if (!canManageTeam(reg, t.data, me, uid)) {
      fail("permission-denied", "NOT_PARTICIPANT",
        "Only the captain, vice-captain, whoever entered the team, or the organizer can set roles.");
    }
    if (finished) fail("failed-precondition", "FIELDS_LOCKED", "Roles lock once the tournament is finished.");
    const keys = rosterKeys(
      Array.isArray(reg.rosterIds) ? reg.rosterIds : [],
      Array.isArray(reg.guestNames) ? reg.guestNames : [],
    );
    checkRolesInput(input, keys);
    const roles = normalizeRoles(input, keys, reg.playerId);
    tx.update(regSnap.ref, roleUpdate(roles));
    return rolesToFirestore(roles);
  });
});
