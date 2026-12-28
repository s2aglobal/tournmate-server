#!/usr/bin/env python3
"""Private Open Play rules (private-open-play-design.md 5, 13). Run via
run-private-sessions.sh (emulator, project demo-tm). PHASE=1 checks
firestore.rules, PHASE=3 firestore.rules.phase3: both must agree."""
import json
import os
import urllib.error
import urllib.request

from fsrest import Ts, set_doc, merge, delete, get, BASE, D, tok

PHASE = int(os.environ.get("PHASE", "1"))
failures = 0


def expect(got, want, name):
    global failures
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'} [phase {PHASE}] {name} ({got}{'' if ok else f', want {want}'})")


def run_query(uid, collection, field=None, op="EQUAL", value=None):
    sq = {"from": [{"collectionId": collection}]}
    if field:
        sq["where"] = {"fieldFilter": {"field": {"fieldPath": field}, "op": op, "value": {"stringValue": value}}}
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


SID = "PRIV0000-0000-0000-0000-000000000001"
PUB = "PUBL0000-0000-0000-0000-000000000001"
when = Ts("2030-01-01T18:00:00Z")
private_doc = {
    "title": "Tuesday", "venue": "Club", "date": when, "status": "active", "hostId": "host",
    "sportType": "badminton", "attendeeIds": ["P1", "P2"], "attendeeUids": ["host", "member"],
    "waitlistIds": [], "visibility": "private", "memberUids": ["host", "member"],
    "invitedUids": ["invitee"], "invitedPlayerIds": ["P3"], "inviteCode": "K7P2QX9MDA",
}
expect(set_doc(f"privateSessions/{SID}", "owner", private_doc), 200, "seed private session")
expect(set_doc(f"privateSessions/{SID}/hostOnly/state", "owner", {"removedUids": ["gone"]}), 200, "seed host state")
expect(set_doc("privateSessionInvites/K7P2QX9MDA", "owner", {"sessionId": SID, "hostUid": "host"}), 200, "seed invite")
expect(set_doc(f"playSessions/{PUB}", "owner", {"title": "Public", "venue": "Club", "date": when, "status": "active",
                                               "hostId": "host", "attendeeIds": ["P1"]}), 200, "seed public session")

# Reads of the private doc
expect(get(f"privateSessions/{SID}", None), 403, "signed out can't read a private session")
expect(get(f"privateSessions/{SID}", "stranger"), 403, "non-member can't read")
expect(get(f"privateSessions/{SID}", "host"), 200, "host reads")
expect(get(f"privateSessions/{SID}", "member"), 200, "member reads")
expect(get(f"privateSessions/{SID}", "invitee"), 200, "invited player reads")
expect(get(f"privateSessions/{SID}", "gone"), 403, "removed player can't read")

# Queries
status, ids = run_query("member", "privateSessions", "memberUids", "ARRAY_CONTAINS", "member")
expect((status, ids), (200, [SID]), "memberUids array-contains me query allowed")
status, ids = run_query("invitee", "privateSessions", "invitedUids", "ARRAY_CONTAINS", "invitee")
expect((status, ids), (200, [SID]), "invitedUids array-contains me query allowed")
expect(run_query("member", "privateSessions")[0], 403, "unfiltered list of privateSessions denied")
expect(run_query("stranger", "privateSessions", "memberUids", "ARRAY_CONTAINS", "member")[0], 403,
       "querying someone else's memberUids denied")

# Old-app regression: unfiltered playSessions still works and holds no private doc
status, ids = run_query("stranger", "playSessions")
expect(status, 200, "unfiltered playSessions list (old apps) still allowed")
expect(SID in ids, False, "private session never appears in playSessions")
status, ids = run_query(None, "playSessions")
expect(status, 200, "signed-out playSessions list still allowed")

# Writes: all denied
expect(set_doc(f"privateSessions/{SID}", "host", private_doc), 403, "host can't write the doc directly")
expect(merge(f"privateSessions/{SID}", "member", {"memberUids": ["member", "friend"]}), 403, "member can't add people")
expect(set_doc("privateSessions/NEW00000-0000-0000-0000-000000000001", "host", private_doc), 403, "client can't create")
expect(delete(f"privateSessions/{SID}", "host"), 403, "client can't delete")

# hostOnly
expect(get(f"privateSessions/{SID}/hostOnly/state", "host"), 200, "host reads host-only state")
expect(get(f"privateSessions/{SID}/hostOnly/state", "member"), 403, "member can't read host-only state")
expect(merge(f"privateSessions/{SID}/hostOnly/state", "host", {"removedUids": []}), 403, "host can't write host-only state")

# Invite codes: server-only
expect(get("privateSessionInvites/K7P2QX9MDA", "host"), 403, "invite codes unreadable")
expect(get("privateSessionInvites/K7P2QX9MDA", None), 403, "invite codes unreadable signed out")
expect(set_doc("privateSessionInvites/AAAAAAAAAA", "host", {"sessionId": SID}), 403, "invite codes unwritable")

print(f"\n{'All' if failures == 0 else failures} {'private session rules checks passed' if failures == 0 else 'FAILED'}")
raise SystemExit(1 if failures else 0)
