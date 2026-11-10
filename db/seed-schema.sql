-- Optional scenario context. Public snapshots and SSE still use the stage 01 tables.
CREATE TABLE IF NOT EXISTS seed_scenarios (
    room_id     TEXT PRIMARY KEY REFERENCES rooms(id),
    brief_json  TEXT NOT NULL CHECK (json_valid(brief_json) AND json_type(brief_json) = 'object')
) STRICT;

CREATE TABLE IF NOT EXISTS seed_guest_profiles (
    room_id           TEXT NOT NULL REFERENCES seed_scenarios(room_id),
    guest_id          TEXT NOT NULL,
    position          INTEGER NOT NULL CHECK (position >= 1),
    occupation        TEXT NOT NULL CHECK (length(trim(occupation)) > 0),
    change_condition  TEXT NOT NULL CHECK (length(trim(change_condition)) > 0),
    PRIMARY KEY (room_id, guest_id),
    UNIQUE (room_id, position),
    FOREIGN KEY (room_id, guest_id) REFERENCES guests(room_id, id)
) STRICT;
