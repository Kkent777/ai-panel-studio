"""Validate docs/openapi.yaml and its runnable examples (Python 3.10+)."""

import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote

import yaml
from openapi_schema_validator import OAS31Validator
from openapi_spec_validator import OpenAPIV31SpecValidator, validate


def require(condition, message):
    if not condition:
        raise ValueError(message)


def resolve(document, node):
    """Resolve a document-local Reference Object, including JSON Pointer escaping."""
    seen = set()
    while isinstance(node, dict) and "$ref" in node:
        ref = node["$ref"]
        require(ref.startswith("#/") and ref not in seen, f"Invalid local reference: {ref}")
        seen.add(ref)
        node = document
        for part in unquote(ref[2:]).split("/"):
            key = part.replace("~1", "/").replace("~0", "~")
            node = node[int(key) if isinstance(node, list) else key]
    return node


def examples(document, media):
    if "example" in media:
        yield media["example"]
    for entry in media.get("examples", {}).values():
        yield resolve(document, entry)["value"]


def check_examples(document, validator):
    count = 0
    for path, item in document["paths"].items():
        for method, op in item.items():
            if not isinstance(op, dict) or "responses" not in op:
                continue
            bodies = dict(op["responses"])
            if "requestBody" in op:
                bodies["request"] = op["requestBody"]
            for status, body in bodies.items():
                for mime, media in resolve(document, body).get("content", {}).items():
                    schema = validator.evolve(schema=media["schema"])
                    for index, value in enumerate(examples(document, media), 1):
                        error = next(schema.iter_errors(value), None)
                        if error:
                            raise ValueError(
                                f"{method.upper()} {path} {status} {mime} example {index} "
                                f"at {error.json_path}: {error.message}"
                            )
                        count += 1
    return count


def frames(wire):
    # EventSource dispatches a data frame only after its terminating blank line.
    wire = wire.replace("\r\n", "\n").replace("\r", "\n")
    require(wire.endswith("\n\n"), "Incomplete SSE example: missing final blank line")
    for block in wire.split("\n\n"):
        fields = {}
        data = []
        for line in block.split("\n"):
            name, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if name == "data":
                data.append(value)
            elif name in ("id", "event"):
                fields[name] = value
        if not fields and not data:  # Heartbeat comment or empty block.
            continue
        require(data and fields.get("event"), "SSE frame lacks event or data")
        require(re.fullmatch(r"[0-9]+", fields.get("id", "")), "Invalid SSE sequence ID")
        yield int(fields["id"]), fields["event"], json.loads("\n".join(data))


def check_stream(document, media, validator, snapshot_cursors):
    event_schemas = media["x-event-data-schemas"]
    for schema in event_schemas.values():
        resolve(document, schema)
    count = 0
    resumes_snapshot = False
    for wire in examples(document, media):
        room_id = None
        previous = None
        for seq, event, data in frames(wire):
            require(seq > 0 and (previous is None or seq == previous + 1),
                    "SSE IDs must be positive and consecutive within a stream")
            require(event in event_schemas, f"Undocumented SSE event: {event}")
            validator.evolve(schema=event_schemas[event]).validate(data)
            require(isinstance(data["roomId"], str) and data["roomId"], "Missing SSE roomId")
            require(room_id in (None, data["roomId"]), "SSE stream contains multiple rooms")
            if previous is None and (data["roomId"], seq - 1) in snapshot_cursors:
                resumes_snapshot = True
            if "startSeq" in data:
                require(data["startSeq"] == seq, f"{event}: startSeq differs from SSE id")
            for field in ("speech", "insight"):
                if field in data:
                    require(data[field]["seq"] == seq, f"{event}: object seq differs from SSE id")
            room_id, previous = data["roomId"], seq
            count += 1
    require(count, "Missing text/event-stream wire example")
    require(resumes_snapshot, "Missing SSE example starting immediately after a same-room snapshot")
    return count


def check_snapshots(snapshots):
    found_disagreement = False
    for snapshot in snapshots:
        room = snapshot["roomId"]
        cursor = snapshot["cursor"]
        guests = {guest["guestId"] for guest in snapshot["guests"]}
        speeches = {speech["speechId"]: speech for speech in snapshot["speeches"]}
        require(len(speeches) == len(snapshot["speeches"]), f"{room}: duplicate speechId")
        if snapshot["startSeq"] is not None:
            require(0 < snapshot["startSeq"] <= cursor, f"{room}: startSeq outside cursor")
        for speech in speeches.values():
            require(speech["guestId"] in guests, f"{room}: unknown speaking guest")
            require(0 < speech["seq"] <= cursor, f"{room}: speech outside snapshot cursor")
        for insight in snapshot["insights"]:
            seq = insight["seq"]
            require(0 < seq <= cursor, f"{room}: insight outside snapshot cursor")
            speakers = set()
            for citation in insight["citations"]:
                speech_id = citation["speechId"]
                require(speech_id in speeches, f"{room}: unknown cited speech {speech_id}")
                speech = speeches[speech_id]
                require(speech["seq"] < seq, f"{room}: citation precedes speech publication")
                speakers.add(speech["guestId"])
            if insight["kind"] == "disagreement":
                require(len(speakers) >= 2, f"{room}: disagreement needs two speakers")
                found_disagreement = True
    require(found_disagreement, "Missing snapshot disagreement citing two published speakers")


def check(path, snapshot_file=None):
    with path.open(encoding="utf-8") as source:
        document = yaml.safe_load(source)
    validate(document, base_uri=path.resolve().as_uri(), cls=OpenAPIV31SpecValidator)
    validator = OAS31Validator(document, format_checker=OAS31Validator.FORMAT_CHECKER)
    example_count = check_examples(document, validator)
    root = "/rooms/{roomId}"
    paths = document["paths"]
    bearer_schemes = {
        name for name, scheme in document["components"]["securitySchemes"].items()
        if resolve(document, scheme).get("scheme", "").lower() == "bearer"
    }
    for endpoint, method, public in (
        ("/rooms", "get", True),
        ("/rooms", "post", True),
        (root + "/roster", "post", False),
        (root + "/start", "post", False),
        (root + "/snapshot", "get", True),
        (root + "/events", "get", True),
    ):
        operation = paths[endpoint][method]
        security = operation.get("security", document.get("security", []))
        require((not security or {} in security) == public, f"{method} {endpoint}: access mismatch")
        if not public:
            require(all(bearer_schemes.intersection(option) for option in security),
                    f"{method} {endpoint}: owner bearer required")

    def response(operation, code, mime="application/json"):
        return resolve(document, operation["responses"][code])["content"][mime]

    start = paths[root + "/start"]["post"]
    started = list(examples(document, response(start, "200")))
    first = {(x["roomId"], x["startSeq"]) for x in started if x["replayed"] is False}
    again = {(x["roomId"], x["startSeq"]) for x in started if x["replayed"] is True}
    require(first & again, "Start 200 needs first/replayed examples sharing a room and startSeq")
    require(len(first | again) == len({x["roomId"] for x in started}),
            "Start replies use different startSeq values for the same room")
    conflicts = list(examples(document, response(start, "409")))
    require(conflicts and all(x["code"] == "INVALID_STATE" and x["roomId"] for x in conflicts),
            "Start 409 needs room-scoped INVALID_STATE examples")
    snapshot = response(paths[root + "/snapshot"]["get"], "200")
    snapshots = list(examples(document, snapshot))
    check_snapshots(snapshots)
    if snapshot_file:
        with snapshot_file.open(encoding="utf-8") as source:
            exported = json.load(source)
        validator.evolve(schema=snapshot["schema"]).validate(exported)
        check_snapshots([exported])
        print(f"Exported snapshot OK: {exported['roomId']}, cursor {exported['cursor']}")
    events = paths[root + "/events"]
    params = [resolve(document, p) for p in events.get("parameters", [])
              + events["get"].get("parameters", [])]
    names = {(p["in"], p["name"].lower() if p["in"] == "header" else p["name"]) for p in params}
    require({("query", "after"), ("header", "last-event-id")} <= names,
            "Events endpoint needs after and Last-Event-ID cursors")
    stream = response(events["get"], "200", "text/event-stream")
    snapshot_cursors = {(s["roomId"], s["cursor"]) for s in snapshots}
    frame_count = check_stream(document, stream, validator, snapshot_cursors)
    print(f"OpenAPI 3.1 OK; {example_count} media examples, {frame_count} SSE frames. "
          "Start, snapshot citations, room cursors and access checked.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", type=Path,
                        default=Path(__file__).resolve().parents[1] / "docs/openapi.yaml")
    parser.add_argument("--snapshot", type=Path, help="Validate an exported room A JSON snapshot")
    args = parser.parse_args()
    try:
        check(args.path, args.snapshot)
    except Exception as exc:
        # Some reference errors append a repr of the entire API document.
        detail = str(exc).split("\n", 1)[0]
        print(f"Contract validation failed: {detail[:400]}", file=sys.stderr)
        sys.exit(1)
