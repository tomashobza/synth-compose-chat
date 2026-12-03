CREATE TABLE messages (
    id         uuid        PRIMARY KEY,
    channel_id uuid        NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
    author_id  uuid        NOT NULL REFERENCES users (id),
    body       text        NOT NULL,
    flagged    boolean     NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL,
    edited_at  timestamptz,
    deleted_at timestamptz,
    search     tsvector GENERATED ALWAYS AS (to_tsvector('english', body)) STORED
);

-- Keyset pagination walks (created_at, id) in both directions.
CREATE INDEX messages_channel_created_idx ON messages (channel_id, created_at, id);
CREATE INDEX messages_search_idx ON messages USING gin (search);

CREATE TABLE message_edits (
    message_id    uuid        NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    previous_body text        NOT NULL,
    edited_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX message_edits_message_idx ON message_edits (message_id, edited_at);

CREATE TABLE reactions (
    message_id uuid        NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    emoji      text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, user_id, emoji)
);
