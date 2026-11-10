-- One local database can host many live rooms. Keys below are local to a room.
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS rooms (
    id               TEXT PRIMARY KEY CHECK (length(id) > 0),
    topic            TEXT NOT NULL CHECK (
        length(topic) BETWEEN 1 AND 300 AND instr(topic, char(0)) = 0
        AND topic = trim(topic, char(9,10,11,12,13,32,160,5760,8192,8193,8194,
            8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))
    ),
    expert_count     INTEGER NOT NULL DEFAULT 4 CHECK (expert_count BETWEEN 2 AND 6),
    step_limit       INTEGER NOT NULL DEFAULT 6 CHECK (step_limit BETWEEN 1 AND 12),
    status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
        ('draft', 'generating', 'awaiting_confirmation', 'live', 'ended', 'failed')),
    -- Lowercase hex SHA-256 of the high-entropy owner token. Private to the backend.
    owner_token_hash TEXT NOT NULL CHECK (
        length(owner_token_hash) = 64 AND owner_token_hash NOT GLOB '*[^0-9a-f]*'
    ),
    failure_phase    TEXT CHECK (failure_phase IN ('generation', 'live')),
    failure_message  TEXT CHECK (length(trim(failure_message)) > 0 AND instr(failure_message, char(0)) = 0),
    summary          TEXT CHECK (length(trim(summary)) > 0 AND instr(summary, char(0)) = 0),
    checkpoint_json  TEXT NOT NULL DEFAULT '{}' CHECK (
        json_valid(checkpoint_json) AND json_type(checkpoint_json) = 'object'
    ),
    CHECK ((status = 'failed') = (failure_phase IS NOT NULL)),
    CHECK ((status = 'failed') = (failure_message IS NOT NULL)),
    CHECK ((status = 'ended') = (summary IS NOT NULL))
) STRICT;

CREATE TABLE IF NOT EXISTS guests (
    room_id  TEXT NOT NULL REFERENCES rooms(id),
    id       TEXT NOT NULL CHECK (length(id) > 0),
    role     TEXT NOT NULL CHECK (role IN ('host', 'expert')),
    name     TEXT NOT NULL CHECK (length(trim(name)) > 0 AND instr(name, char(0)) = 0),
    occupation TEXT CHECK (length(trim(occupation)) > 0 AND instr(occupation, char(0)) = 0),
    title    TEXT NOT NULL CHECK (length(trim(title)) > 0 AND instr(title, char(0)) = 0),
    stance   TEXT NOT NULL CHECK (length(trim(stance)) > 0 AND instr(stance, char(0)) = 0),
    color    TEXT NOT NULL CHECK (color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
    state    TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'ready', 'speaking', 'finished')),
    focus    TEXT CHECK (length(trim(focus)) > 0 AND instr(focus, char(0)) = 0),
    PRIMARY KEY (room_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS guests_one_host ON guests(room_id) WHERE role = 'host';

CREATE TABLE IF NOT EXISTS events (
    room_id      TEXT NOT NULL REFERENCES rooms(id),
    seq          INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
    type         TEXT NOT NULL CHECK (type IN ('room.state', 'roster.ready', 'room.started',
                        'guest.state', 'speech.published', 'insight.published', 'room.ended', 'room.failed')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)
        AND json_type(payload_json) = 'object'
        AND json_type(payload_json, '$.roomId') IS 'text'
        AND json_extract(payload_json, '$.roomId') = room_id),
    PRIMARY KEY (room_id, seq),
    -- Typed publication foreign keys below also distinguish a speech from a state event.
    UNIQUE (room_id, seq, type)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS events_one_start ON events(room_id) WHERE type = 'room.started';

CREATE TRIGGER IF NOT EXISTS events_next_sequence BEFORE INSERT ON events
WHEN NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE room_id = NEW.room_id)
BEGIN
    SELECT RAISE(ABORT, 'expected next room event sequence');
END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN
    SELECT RAISE(ABORT, 'public events are append-only');
END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN
    SELECT RAISE(ABORT, 'public events are append-only');
END;

-- Only the adjudicated, broadcast text belongs here. Insert the public rows and
-- their event in one transaction. The typed FK is checked at COMMIT.
CREATE TABLE IF NOT EXISTS published_speeches (
    room_id    TEXT NOT NULL,
    id         TEXT NOT NULL CHECK (length(id) > 0),
    guest_id   TEXT NOT NULL,
    text       TEXT NOT NULL CHECK (length(trim(text)) > 0 AND instr(text, char(0)) = 0),
    seq        INTEGER NOT NULL,
    event_type TEXT GENERATED ALWAYS AS ('speech.published') VIRTUAL,
    PRIMARY KEY (room_id, id),
    UNIQUE (room_id, seq),
    FOREIGN KEY (room_id, guest_id) REFERENCES guests(room_id, id),
    FOREIGN KEY (room_id, seq, event_type) REFERENCES events(room_id, seq, type)
        DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE IF NOT EXISTS insights (
    room_id    TEXT NOT NULL,
    id         TEXT NOT NULL CHECK (length(id) > 0),
    kind       TEXT NOT NULL CHECK (kind IN ('disagreement', 'consensus')),
    text       TEXT NOT NULL CHECK (length(trim(text)) > 0 AND instr(text, char(0)) = 0),
    seq        INTEGER NOT NULL,
    event_type TEXT GENERATED ALWAYS AS ('insight.published') VIRTUAL,
    PRIMARY KEY (room_id, id),
    UNIQUE (room_id, seq),
    FOREIGN KEY (room_id, seq, event_type) REFERENCES events(room_id, seq, type)
        DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE IF NOT EXISTS citations (
    room_id    TEXT NOT NULL,
    insight_id TEXT NOT NULL,
    speech_id  TEXT NOT NULL,
    position   INTEGER NOT NULL CHECK (position >= 1),
    PRIMARY KEY (room_id, insight_id, speech_id),
    UNIQUE (room_id, insight_id, position),
    FOREIGN KEY (room_id, insight_id) REFERENCES insights(room_id, id),
    FOREIGN KEY (room_id, speech_id) REFERENCES published_speeches(room_id, id)
) STRICT;

-- Insert a vetted speech, then append its identically worded event in the same transaction.
CREATE TRIGGER IF NOT EXISTS events_require_speech BEFORE INSERT ON events
WHEN NEW.type = 'speech.published' AND NOT EXISTS (
    SELECT 1 FROM published_speeches AS s
    WHERE s.room_id = NEW.room_id AND s.seq = NEW.seq
      AND json_extract(NEW.payload_json, '$.speech.seq') = NEW.seq
      AND s.id = json_extract(NEW.payload_json, '$.speech.speechId')
      AND s.guest_id = json_extract(NEW.payload_json, '$.speech.guestId')
      AND s.text = json_extract(NEW.payload_json, '$.speech.text')
)
BEGIN
    SELECT RAISE(ABORT, 'speech event must match the published words and speaker');
END;

CREATE TRIGGER IF NOT EXISTS speeches_no_update BEFORE UPDATE ON published_speeches
BEGIN
    SELECT RAISE(ABORT, 'published words are immutable');
END;
CREATE TRIGGER IF NOT EXISTS speeches_no_delete BEFORE DELETE ON published_speeches
BEGIN
    SELECT RAISE(ABORT, 'published words are immutable');
END;

CREATE TRIGGER IF NOT EXISTS citations_require_prior_speech BEFORE INSERT ON citations
WHEN EXISTS (
    SELECT 1 FROM insights i
    JOIN published_speeches s ON s.room_id = i.room_id
    WHERE i.room_id = NEW.room_id AND i.id = NEW.insight_id
      AND s.id = NEW.speech_id AND s.seq >= i.seq
)
BEGIN
    SELECT RAISE(ABORT, 'citation must refer to an earlier speech');
END;

-- Immutable public frames retain each published version, including the sources shown at that time.
CREATE TRIGGER IF NOT EXISTS events_require_insight BEFORE INSERT ON events
WHEN NEW.type = 'insight.published' AND NOT EXISTS (
    SELECT 1 FROM insights i
    WHERE i.room_id = NEW.room_id AND i.seq = NEW.seq
      AND i.seq = json_extract(NEW.payload_json, '$.insight.seq')
      AND i.id = json_extract(NEW.payload_json, '$.insight.insightId')
      AND i.kind = json_extract(NEW.payload_json, '$.insight.kind')
      AND i.text = json_extract(NEW.payload_json, '$.insight.text')
      AND json_extract(NEW.payload_json, '$.insight.citations') = (
          SELECT json_group_array(json_object('speechId', c.speech_id) ORDER BY c.position)
          FROM citations c WHERE c.room_id = i.room_id AND c.insight_id = i.id)
      AND 2 <= (SELECT COUNT(DISTINCT s.guest_id) FROM citations c
          JOIN published_speeches s ON s.room_id = c.room_id AND s.id = c.speech_id
          WHERE c.room_id = i.room_id AND c.insight_id = i.id AND s.seq < i.seq)
)
BEGIN
    SELECT RAISE(ABORT, 'insight event must match its record and ordered sources from two speakers');
END;

-- A withdrawal keeps the previous claim and citations. Its extra reference
-- must point to a later broadcast by one of those same speakers in this room.
CREATE TRIGGER IF NOT EXISTS events_require_withdrawal_evidence BEFORE INSERT ON events
WHEN NEW.type = 'insight.published'
  AND json_type(NEW.payload_json, '$.insight.withdrawnBy') IS NOT NULL
  AND (json_type(NEW.payload_json, '$.insight.withdrawnBy') <> 'text' OR NOT EXISTS (
    SELECT 1 FROM citations c
    JOIN published_speeches old ON old.room_id = c.room_id AND old.id = c.speech_id
    JOIN published_speeches later ON later.room_id = old.room_id AND later.guest_id = old.guest_id
    WHERE c.room_id = NEW.room_id AND c.insight_id = json_extract(NEW.payload_json, '$.insight.insightId')
      AND later.id = json_extract(NEW.payload_json, '$.insight.withdrawnBy')
      AND old.seq < later.seq AND later.seq < NEW.seq)
  OR NOT EXISTS (
    SELECT 1 FROM (
      SELECT e.payload_json AS prior FROM events e
      WHERE e.room_id = NEW.room_id AND e.type = 'insight.published'
        AND json_extract(e.payload_json, '$.insight.insightId') = json_extract(NEW.payload_json, '$.insight.insightId')
      ORDER BY e.seq DESC LIMIT 1)
    WHERE json_type(prior, '$.insight.withdrawnBy') IS NULL
      AND json_extract(prior, '$.insight.kind') = json_extract(NEW.payload_json, '$.insight.kind')
      AND json_extract(prior, '$.insight.text') = json_extract(NEW.payload_json, '$.insight.text')
      AND json_extract(prior, '$.insight.citations') = json_extract(NEW.payload_json, '$.insight.citations')))
BEGIN
    SELECT RAISE(ABORT, 'withdrawal must identify the original finding and a later speech by a cited speaker');
END;

-- A revision must claim a fresh event sequence before replacing the current citations.
CREATE TRIGGER IF NOT EXISTS insights_revision_sequence BEFORE UPDATE ON insights
WHEN NEW.room_id <> OLD.room_id OR NEW.id <> OLD.id
  OR NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE room_id = OLD.room_id)
BEGIN
    SELECT RAISE(ABORT, 'insight revision requires a new publication');
END;
CREATE TRIGGER IF NOT EXISTS insights_no_delete BEFORE DELETE ON insights
BEGIN
    SELECT RAISE(ABORT, 'published insights cannot be deleted');
END;
CREATE TRIGGER IF NOT EXISTS citations_no_late_insert BEFORE INSERT ON citations
WHEN EXISTS (
    SELECT 1 FROM insights i JOIN events e ON e.room_id = i.room_id AND e.seq = i.seq
    JOIN published_speeches s ON s.room_id = i.room_id AND s.id = NEW.speech_id AND s.seq < i.seq
    JOIN events se ON se.room_id = s.room_id AND se.seq = s.seq AND se.type = 'speech.published'
    WHERE i.room_id = NEW.room_id AND i.id = NEW.insight_id)
BEGIN
    SELECT RAISE(ABORT, 'citation changes require a new insight publication');
END;
CREATE TRIGGER IF NOT EXISTS citations_no_update BEFORE UPDATE ON citations
BEGIN
    SELECT RAISE(ABORT, 'citation changes require a new insight publication');
END;
CREATE TRIGGER IF NOT EXISTS citations_no_published_delete BEFORE DELETE ON citations
WHEN EXISTS (
    SELECT 1 FROM insights i JOIN events e ON e.room_id = i.room_id AND e.seq = i.seq
    WHERE i.room_id = OLD.room_id AND i.id = OLD.insight_id)
BEGIN
    SELECT RAISE(ABORT, 'citation changes require a new insight publication');
END;

-- The model can reuse candidate IDs in different calls. A room and the input cursor identify
-- the call whose result was committed. Invalid/model-only candidates have no public speech ID.
CREATE TABLE IF NOT EXISTS model_candidates (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    request_cursor INTEGER NOT NULL,
    step_no INTEGER NOT NULL,
    candidate_id TEXT NOT NULL,
    speaker_id TEXT NOT NULL,
    intent TEXT NOT NULL,
    reply_to TEXT,
    text TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('selected','not_selected','invalid','silent')),
    speech_id TEXT,
    PRIMARY KEY (room_id, step_no, request_cursor, candidate_id),
    UNIQUE (room_id, speech_id),
    CHECK ((decision = 'selected') = (speech_id IS NOT NULL)),
    FOREIGN KEY (room_id, speech_id) REFERENCES published_speeches(room_id, id)
) STRICT;

COMMIT;
