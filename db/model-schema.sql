-- One private row per upstream attempt, including attempts consumed before a crash.
CREATE TABLE IF NOT EXISTS model_attempts (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
    phase TEXT NOT NULL CHECK (phase IN ('roster','opening','discussion','summary')),
    retry INTEGER NOT NULL CHECK (retry >= 0),
    latency_ms INTEGER CHECK (latency_ms >= 0),
    outcome TEXT NOT NULL CHECK (outcome IN ('started','waiting','success','interrupted','failed')),
    PRIMARY KEY (room_id, attempt_no)
) STRICT;
