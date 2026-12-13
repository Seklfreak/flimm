-- Per-channel SponsorBlock overrides: what a category does on one channel,
-- where the viewer wants it different from their global `sponsor_actions`
-- (a channel whose sponsor reads they like, say). Only the overridden
-- categories are stored; anything absent follows the global setting.
--
-- channel_id is a TubeArchivist id and deliberately not a foreign key, as in
-- pinned_channels (009).
CREATE TABLE channel_sponsor_actions (
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    channel_id text NOT NULL,
    actions    jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, channel_id)
);
