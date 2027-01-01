#!/usr/bin/env python3
"""Partner search rules (partner-search specs: every partner collection is
server only). Run via run-partners.sh (emulator, project demo-tm).
PHASE=1 checks firestore.rules, PHASE=3 firestore.rules.phase3: both must
agree. Seeds with the owner token, then checks that signed-out users, other
users and even the doc's own owner/member can't read or write directly."""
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


def run_query(uid, collection, field=None, value=None, op="EQUAL"):
    sq = {"from": [{"collectionId": collection}]}
    if field:
        sq["where"] = {"fieldFilter": {"field": {"fieldPath": field}, "op": op, "value": {"stringValue": value}}}
    r = urllib.request.Request(f"{BASE}/{D}:runQuery", data=json.dumps({"structuredQuery": sq}).encode(), method="POST")
    r.add_header("Content-Type", "application/json")
    if uid:
        r.add_header("Authorization", "Bearer " + tok(uid))
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code


KID = "KID00000-0000-0000-0000-0000000000AA"
DOCS = {
    "eventListings/EV1": ({"source": "external", "name": "Austin Junior Open", "sport": "badminton", "createdByUid": "alice"}, "createdByUid", "alice"),
    "partnerPosts/P1": ({"ownerUid": "alice", "eventId": "EV1", "status": "open", "isJunior": False}, "ownerUid", "alice"),
    "partnerRequests/R1": ({"fromUid": "bob", "toUid": "alice", "postId": "P1", "status": "pending"}, "toUid", "alice"),
    "partnerShareCodes/ABCDEFGHJK": ({"postId": "P1", "ownerUid": "alice"}, "ownerUid", "alice"),
    "partnerChats/a_R1": ({"memberUids": ["alice", "bob"], "kind": "adult", "title": "Austin Junior Open"}, None, None),
    "partnerChats/a_R1/messages/M1": ({"senderUid": "bob", "text": "hi"}, None, None),
    "partnerBlocks/alice": ({"blockedUids": ["carol"]}, None, None),
    f"partnerCards/{KID}": ({"ownerUid": "alice", "kidId": KID, "displayName": "Arjun P.", "birthYear": 2015, "status": "active",
                             "sports": {"badminton": {"visible": True, "openToRequests": True}}}, "ownerUid", "alice"),
    f"kidLookingFor/{KID}_EV1": ({"kidId": KID, "ownerUid": "alice", "eventListingId": "EV1", "status": "looking"}, "ownerUid", "alice"),
    f"kidPartnerRequests/X_{KID}_EV1": ({"fromUid": "bob", "toUid": "alice", "toKidId": KID, "status": "pending"}, "toUid", "alice"),
}

for path, (data, _, _) in DOCS.items():
    expect(set_doc(path, "owner", data), 200, f"seed {path}")

# Kid partner search switched on for everyone must not open any direct read.
expect(set_doc("config/app", "owner", {"family": True, "partners": True, "kidPartners": True}), 200, "config/app all partner switches on")

for path, (data, field, value) in DOCS.items():
    expect(get(path, None), 403, f"signed out can't read {path}")
    expect(get(path, "stranger"), 403, f"another user can't read {path}")
    expect(get(path, "alice"), 403, f"even alice (owner/member) can't read {path} directly")
    expect(get(path, "bob"), 403, f"bob (other party) can't read {path} directly")
    expect(set_doc(path, "alice", data), 403, f"alice can't write {path}")
    expect(merge(path, "alice", {"status": "accepted"}), 403, f"alice can't edit {path}")
    expect(delete(path, "alice"), 403, f"alice can't delete {path}")
    expect(set_doc(path + "X", "alice", data), 403, f"alice can't create a new doc next to {path}")
    collection = path.split("/")[-2]
    if field:
        expect(run_query("alice", collection, field, value), 403, f"alice's own {field} query on {collection} denied")
    expect(run_query(None, collection), 403, f"signed-out list of {collection} denied")

expect(run_query("alice", "partnerChats", "memberUids", "alice", "ARRAY_CONTAINS"), 403, "member query on partnerChats denied (callables only)")
expect(delete("config/app", "owner"), 200, "clean up config/app")

print(f"\n{'FAILURES: ' + str(failures) if failures else 'All rules checks passed'} [phase {PHASE}]")
raise SystemExit(1 if failures else 0)
