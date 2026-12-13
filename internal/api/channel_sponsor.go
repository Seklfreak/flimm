package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Seklfreak/flimm/internal/db/sqlc"
)

// channelSponsorActions is what the viewer set differently for one channel:
// only the overridden categories, never nil. A row that will not parse counts
// as no overrides rather than failing the page — the global settings are a
// safe answer.
func (s *Server) channelSponsorActions(ctx context.Context, uid uuid.UUID, channelID string) (map[string]string, error) {
	raw, err := s.q.GetChannelSponsorActions(ctx, sqlc.GetChannelSponsorActionsParams{UserID: uid, ChannelID: channelID})
	if errors.Is(err, pgx.ErrNoRows) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	if err := json.Unmarshal(raw, &out); err != nil || validateSponsorActions(out) != nil {
		s.log.Warn("unreadable channel sponsor actions", "channel", channelID, "err", err)
		return map[string]string{}, nil
	}
	return out, nil
}

// effectiveSponsorActions is what each category does on this channel: the
// viewer's global setting, with the channel's overrides on top.
func effectiveSponsorActions(global, overrides map[string]string) map[string]string {
	out := maps.Clone(global)
	if out == nil {
		out = map[string]string{}
	}
	maps.Copy(out, overrides)
	return out
}

func validateSponsorActions(actions map[string]string) error {
	defaults := defaultSponsorActions()
	for category, action := range actions {
		if !validSponsorActions[action] {
			return fmt.Errorf("invalid sponsor_actions[%q]: %q", category, action)
		}
		if _, ok := defaults[category]; !ok {
			return fmt.Errorf("sponsor_actions has no category %q", category)
		}
	}
	return nil
}

// setChannelSponsorActions replaces the channel's overrides wholesale: the
// body is the complete map, and a category left out follows the global
// setting again. An empty map removes them all. Returns the stored map.
func (s *Server) setChannelSponsorActions(w http.ResponseWriter, r *http.Request) {
	uid := currentUserID(r.Context())
	id := chi.URLParam(r, "id")
	var req struct {
		SponsorActions map[string]string `json:"sponsor_actions"`
	}
	if err := decodeBody(r, &req); err != nil || req.SponsorActions == nil {
		writeError(w, http.StatusBadRequest, "sponsor_actions is required")
		return
	}
	if err := validateSponsorActions(req.SponsorActions); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// The same rule as a pin: no overrides for a channel TA does not know.
	if _, err := s.ta.GetChannel(r.Context(), id); err != nil {
		s.writeTAError(w, "get channel", err)
		return
	}
	if len(req.SponsorActions) == 0 {
		if err := s.q.DeleteChannelSponsorActions(r.Context(), sqlc.DeleteChannelSponsorActionsParams{UserID: uid, ChannelID: id}); err != nil {
			s.writeDBError(w, "clear channel sponsor actions", err)
			return
		}
	} else {
		raw, err := json.Marshal(req.SponsorActions)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "encode sponsor_actions")
			return
		}
		if err := s.q.SetChannelSponsorActions(r.Context(), sqlc.SetChannelSponsorActionsParams{UserID: uid, ChannelID: id, Actions: raw}); err != nil {
			s.writeDBError(w, "set channel sponsor actions", err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"sponsor_actions": req.SponsorActions})
}
