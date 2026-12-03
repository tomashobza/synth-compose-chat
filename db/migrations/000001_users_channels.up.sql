CREATE TABLE users (
    id            uuid PRIMARY KEY,
    username      text        NOT NULL,
    display_name  text        NOT NULL,
    password_hash text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- Usernames are case-insensitive for login but keep the casing the user chose.
CREATE UNIQUE INDEX users_username_lower_idx ON users (lower(username));

CREATE TABLE channels (
    id         uuid PRIMARY KEY,
    name       text        NOT NULL,
    topic      text        NOT NULL DEFAULT '',
    is_private boolean     NOT NULL DEFAULT false,
    created_by uuid        NOT NULL REFERENCES users (id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX channels_name_lower_idx ON channels (lower(name));

CREATE TABLE channel_members (
    channel_id uuid        NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
    user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role       text        NOT NULL DEFAULT 'member',
    joined_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX channel_members_user_idx ON channel_members (user_id);
