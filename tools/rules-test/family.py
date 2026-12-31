#!/usr/bin/env python3
"""My Family rules (family-design.md 9, 15). Run via run-family.sh
(emulator, project demo-tm). PHASE=1 checks firestore.rules, PHASE=3
firestore.rules.phase3: both must agree."""
import json
import os
import urllib.error
import urllib.request

from fsrest import set_doc, merge, delete, get, BASE, D, tok

PHASE = int(os.environ.get("PHASE", "1"))
failures = 0


def expect(got, want, name):
    global failures
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'} [phase {PHASE}] {name} ({got}{'' if ok else f', want {want}'})")


def run_query(uid, collection, field=None, value=None):
    sq = {"from": [{"collectionId": collection}]}
    if field:
        sq["where"] = {"fieldFilter": {"field": {"fieldPath": field}, "op": "EQUAL", "value": {"stringValue": value}}}
    r = urllib.request.Request(f"{BASE}/{D}:runQuery", data=json.dumps({"structuredQuery": sq}).encode(), method="POST")
    r.add_header("Content-Type", "application/json")
    if uid:
        r.add_header("Authorization", "Bearer " + tok(uid))
    try:
        with urllib.request.urlopen(r) as resp:
            rows = json.loads(resp.read())
            return resp.status, [row["document"]["name"].split("/")[-1] for row in rows if "document" in row]
    except urllib.error.HTTPError as e:
        return e.code, []


KID = "KID00000-0000-0000-0000-000000000001"
fam = {"managedByUid": "parent", "managedByPlayerId": "P1", "nickname": "Maya", "lastInitial": "R", "birthYear": 2016}
stub = {"name": "Maya R.", "avatarId": "flame", "elo": 1200, "streak": 0, "email": "", "playerKind": "junior"}
expect(set_doc(f"familyMembers/{KID}", "owner", fam), 200, "seed family doc")
expect(set_doc(f"players/{KID}", "owner", stub), 200, "seed junior stub")

# familyMembers reads
expect(get(f"familyMembers/{KID}", None), 403, "signed out can't read a kid profile")
expect(get(f"familyMembers/{KID}", "stranger"), 403, "another user can't read a kid profile")
expect(get(f"familyMembers/{KID}", "parent"), 200, "parent reads their kid")
expect(run_query("parent", "familyMembers", "managedByUid", "parent"), (200, [KID]), "parent's managedByUid query allowed")
expect(run_query("parent", "familyMembers")[0], 403, "unfiltered list denied")
expect(run_query("stranger", "familyMembers", "managedByUid", "parent")[0], 403, "querying another parent's kids denied")

# familyMembers writes (callables only)
expect(set_doc(f"familyMembers/NEW", "parent", {**fam}), 403, "parent can't create a family doc")
expect(merge(f"familyMembers/{KID}", "parent", {"birthYear": 2010}), 403, "parent can't edit directly")
expect(delete(f"familyMembers/{KID}", "parent"), 403, "parent can't delete directly")

# Junior stubs: signed-in read only (B1), no client writes (no firebaseUid to match)
expect(get(f"players/{KID}", None), 403, "signed out can't read a junior stub")
expect(get(f"players/{KID}", "stranger"), 200, "signed-in user reads a junior stub")
expect(merge(f"players/{KID}", "parent", {"name": "Hacked"}), 403, "parent can't edit the stub directly")
expect(set_doc("players/KID00000-0000-0000-0000-000000000002", "parent", {**stub, "firebaseUid": "other"}), 403,
       "can't create a stub for another uid")
expect(delete(f"players/{KID}", "parent"), 403, "parent can't delete the stub directly")

# activityLogs / familyProgress: owner read with filter, no client writes
for coll, doc in [("activityLogs", "LOG1"), ("familyProgress", "PROG1")]:
    expect(set_doc(f"{coll}/{doc}", "owner", {"ownerUid": "parent", "playerId": KID, "sport": "badminton"}), 200, f"seed {coll}")
    expect(get(f"{coll}/{doc}", None), 403, f"signed out can't read {coll}")
    expect(get(f"{coll}/{doc}", "stranger"), 403, f"another user can't read {coll}")
    expect(get(f"{coll}/{doc}", "parent"), 200, f"owner reads {coll}")
    expect(run_query("parent", coll, "ownerUid", "parent"), (200, [doc]), f"owner's ownerUid query on {coll} allowed")
    expect(run_query("parent", coll)[0], 403, f"unfiltered list of {coll} denied")
    expect(run_query("stranger", coll, "ownerUid", "parent")[0], 403, f"querying another owner's {coll} denied")
    expect(merge(f"{coll}/{doc}", "parent", {"sessions": 99}), 403, f"owner can't write {coll} directly")
    expect(set_doc(f"{coll}/NEW", "parent", {"ownerUid": "parent"}), 403, f"owner can't create {coll}")

# Coach notes (slice 4): parent read only; coach links server only
NOTE = f"familyMembers/{KID}/coachNotes/N1"
expect(set_doc(NOTE, "owner", {"text": "Great footwork", "coachName": "Coach Ravi", "status": "pending"}), 200, "seed coach note")
expect(get(NOTE, None), 403, "signed out can't read a coach note")
expect(get(NOTE, "stranger"), 403, "another user can't read a coach note")
expect(get(NOTE, "parent"), 200, "parent reads their kid's coach note")
expect(set_doc(f"familyMembers/{KID}/coachNotes/N2", "parent", {"text": "fake", "status": "shown"}), 403, "parent can't write a note")
expect(merge(NOTE, "parent", {"status": "shown"}), 403, "parent can't show a note directly")
expect(set_doc(f"familyMembers/{KID}/coachNotes/N3", None, {"text": "spam"}), 403, "signed out can't write a note")
expect(set_doc("coachLinks/K7P2QX9MDA", "owner", {"kidId": KID, "parentUid": "parent"}), 200, "seed coach link")
expect(get("coachLinks/K7P2QX9MDA", "parent"), 403, "parent can't read a coach link doc")
expect(get("coachLinks/K7P2QX9MDA", None), 403, "signed out can't read a coach link doc")
expect(set_doc("safetyReports/R1", "owner", {"reporterUid": "parent", "targetId": "S1"}), 200, "seed safety report")
expect(get("safetyReports/R1", "parent"), 403, "reporter can't read their safety report")
expect(get("safetyReports/R1", None), 403, "signed out can't read a safety report")
expect(set_doc("safetyReports/R2", "parent", {"reporterUid": "parent"}), 403, "client can't write a safety report")
expect(set_doc("coachLinks/NEWCODE000", "parent", {"kidId": KID, "parentUid": "parent"}), 403, "parent can't create a link directly")

# B1: signed-out visitors never see kids (players / playSessions / registrations / matches)
ADULT = "ADULT000-0000-0000-0000-000000000001"
expect(set_doc(f"players/{ADULT}", "owner", {"name": "Sam T.", "avatarId": "flame", "elo": 1200, "streak": 0, "email": ""}), 200, "seed adult player")
for sid, aud in [("SESS-EVERYONE", None), ("SESS-ADULTS", "adults"), ("SESS-KIDS", "kids"), ("SESS-FAMILY", "family")]:
    doc = {"hostId": "host", "venue": "Court 1", "sportType": "tennis", "attendeeIds": [KID] if aud in ("kids", "family") else [ADULT]}
    if aud:
        doc["audience"] = aud
    expect(set_doc(f"playSessions/{sid}", "owner", doc), 200, f"seed session {sid}")
expect(set_doc("registrations/REG1", "owner", {"tournamentId": "T1", "playerId": KID}), 200, "seed registration")
expect(set_doc("matches/M1", "owner", {"tournamentId": "T1", "statusRaw": "scheduled"}), 200, "seed match")

# Single-doc reads (always on, family flag or not)
expect(get(f"players/{ADULT}", None), 200, "signed out still reads an adult player")
expect(get("players/MISSING-PLAYER", None), 404, "signed out: missing player is not-found (apps retry lower-case id)")
expect(get("playSessions/SESS-EVERYONE", None), 200, "signed out still reads an everyone session")
expect(get("playSessions/SESS-ADULTS", None), 200, "signed out still reads an adults session")
expect(get("playSessions/SESS-KIDS", None), 403, "signed out can't read a Kids & juniors session")
expect(get("playSessions/SESS-FAMILY", None), 403, "signed out can't read a Family-friendly session")
expect(get("playSessions/SESS-KIDS", "stranger"), 200, "signed-in user reads a Kids & juniors session")
expect(get("playSessions/MISSING-SESSION", None), 404, "signed out: missing session is not-found")
expect(get("registrations/REG1", None), 200, "single registration get stays public")
expect(get("matches/M1", None), 200, "single match get stays public")

# Lists while family is off (no config/app, no pilots): unchanged for guests
expect(run_query(None, "playSessions")[0], 200, "family off: guest can list sessions")
expect(run_query(None, "players", "name", "Sam T.")[0], 200, "family off: guest can list players")

# Family live via a pilot uid: guest lists refused, signed-in lists fine
expect(set_doc("config/app", "owner", {"family": False, "familyPilotUids": ["parent"]}), 200, "seed config/app with a pilot")
expect(run_query(None, "players", "name", "Sam T.")[0], 403, "family live: guest can't list players")
expect(run_query(None, "playSessions")[0], 403, "family live: guest can't list sessions")
expect(run_query(None, "registrations", "tournamentId", "T1")[0], 403, "family live: guest can't list registrations")
expect(run_query(None, "matches", "tournamentId", "T1")[0], 403, "family live: guest can't list matches")
expect(run_query("stranger", "players", "playerKind", "junior")[0], 200, "family live: signed-in can list players")
expect(run_query("stranger", "playSessions")[0], 200, "family live: signed-in can list sessions")
expect(run_query("stranger", "registrations", "tournamentId", "T1")[0], 200, "family live: signed-in can list registrations")
expect(run_query("stranger", "matches", "tournamentId", "T1")[0], 200, "family live: signed-in can list matches")
expect(get(f"players/{ADULT}", None), 200, "family live: guest still reads an adult player by id")
expect(get("playSessions/SESS-EVERYONE", None), 200, "family live: guest still reads an everyone session by id")

# Family on for everyone: same
expect(set_doc("config/app", "owner", {"family": True, "familyPilotUids": []}), 200, "config/app family on")
expect(run_query(None, "playSessions")[0], 403, "family on: guest can't list sessions")
expect(run_query("stranger", "playSessions")[0], 200, "family on: signed-in can list sessions")

# Family off again, no pilots: guest lists work
expect(set_doc("config/app", "owner", {"family": False, "familyPilotUids": []}), 200, "config/app family off, no pilots")
expect(run_query(None, "playSessions")[0], 200, "family off again: guest can list sessions")
expect(delete("config/app", "owner"), 200, "clean up config/app")

print(f"\n{'FAILURES: ' + str(failures) if failures else 'All rules checks passed'} [phase {PHASE}]")
raise SystemExit(1 if failures else 0)
