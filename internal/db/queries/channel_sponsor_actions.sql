-- name: GetChannelSponsorActions :one
SELECT actions FROM channel_sponsor_actions WHERE user_id = $1 AND channel_id = $2;

-- name: SetChannelSponsorActions :exec
INSERT INTO channel_sponsor_actions (user_id, channel_id, actions, updated_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (user_id, channel_id) DO UPDATE SET actions = EXCLUDED.actions, updated_at = now();

-- name: DeleteChannelSponsorActions :exec
DELETE FROM channel_sponsor_actions WHERE user_id = $1 AND channel_id = $2;
