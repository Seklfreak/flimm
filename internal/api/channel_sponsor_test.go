package api

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Seklfreak/flimm/internal/db/sqlc"
	"github.com/Seklfreak/flimm/internal/ta"
)

// A per-channel override is stored per user and channel, comes back on the
// channel page, and is what every video of that channel carries merged over
// the global settings.
func TestChannelSponsorActions(t *testing.T) {
	client := ta.NewFake()
	client.Channels["UC1"] = &ta.Channel{ChannelID: "UC1", ChannelName: "One"}
	client.Channels["UC2"] = &ta.Channel{ChannelID: "UC2", ChannelName: "Two"}
	client.Videos["v1"] = &ta.Video{YoutubeID: "v1", Title: "One's", Channel: ta.Channel{ChannelID: "UC1", ChannelName: "One"}}
	client.Videos["v2"] = &ta.Video{YoutubeID: "v2", Title: "Two's", Channel: ta.Channel{ChannelID: "UC2", ChannelName: "Two"}}

	type key struct {
		user    uuid.UUID
		channel string
	}
	stored := map[key][]byte{}
	q := newEventStore().querier()
	q.GetChannelSponsorActionsFn = func(_ context.Context, arg sqlc.GetChannelSponsorActionsParams) ([]byte, error) {
		raw, ok := stored[key{arg.UserID, arg.ChannelID}]
		if !ok {
			return nil, pgx.ErrNoRows
		}
		return raw, nil
	}
	q.SetChannelSponsorActionsFn = func(_ context.Context, arg sqlc.SetChannelSponsorActionsParams) error {
		stored[key{arg.UserID, arg.ChannelID}] = arg.Actions
		return nil
	}
	q.DeleteChannelSponsorActionsFn = func(_ context.Context, arg sqlc.DeleteChannelSponsorActionsParams) error {
		delete(stored, key{arg.UserID, arg.ChannelID})
		return nil
	}
	h := newTestServer(client, q).Router()

	for body, want := range map[string]int{
		`{}`: http.StatusBadRequest,
		`{"sponsor_actions":{"sponsor":"maybe"}}`: http.StatusBadRequest,
		`{"sponsor_actions":{"nonsense":"off"}}`:  http.StatusBadRequest,
	} {
		if rec := do(t, h, http.MethodPut, "/api/v1/channels/UC1/sponsor_actions", body); rec.Code != want {
			t.Errorf("PUT %s = %d, want %d", body, rec.Code, want)
		}
	}
	if rec := do(t, h, http.MethodPut, "/api/v1/channels/nope/sponsor_actions", `{"sponsor_actions":{"sponsor":"off"}}`); rec.Code != http.StatusNotFound {
		t.Errorf("unknown channel = %d, want 404", rec.Code)
	}

	// Nothing set: the channel page has an empty map, and the video carries
	// the global defaults.
	if d := decode[ChannelDetail](t, do(t, h, http.MethodGet, "/api/v1/channels/UC1", "")); d.SponsorActions == nil || len(d.SponsorActions) != 0 {
		t.Errorf("no overrides = %#v, want an empty map", d.SponsorActions)
	}
	if v := decode[VideoDetail](t, do(t, h, http.MethodGet, "/api/v1/videos/v1", "")); v.SponsorActions["sponsor"] != "skip" || v.SponsorActions["intro"] != "ask" {
		t.Errorf("default video sponsor_actions = %v", v.SponsorActions)
	}

	if rec := do(t, h, http.MethodPut, "/api/v1/channels/UC1/sponsor_actions", `{"sponsor_actions":{"sponsor":"off","intro":"skip"}}`); rec.Code != http.StatusOK {
		t.Fatalf("set = %d: %s", rec.Code, rec.Body.String())
	}
	if _, ok := stored[key{DevUserID, "UC1"}]; !ok {
		t.Fatal("overrides not stored under the caller's user id")
	}
	d := decode[ChannelDetail](t, do(t, h, http.MethodGet, "/api/v1/channels/UC1", ""))
	if len(d.SponsorActions) != 2 || d.SponsorActions["sponsor"] != "off" || d.SponsorActions["intro"] != "skip" {
		t.Errorf("channel overrides = %v", d.SponsorActions)
	}
	v1 := decode[VideoDetail](t, do(t, h, http.MethodGet, "/api/v1/videos/v1", ""))
	if v1.SponsorActions["sponsor"] != "off" || v1.SponsorActions["intro"] != "skip" || v1.SponsorActions["selfpromo"] != "skip" {
		t.Errorf("overridden video sponsor_actions = %v", v1.SponsorActions)
	}
	// Another channel is untouched.
	if v2 := decode[VideoDetail](t, do(t, h, http.MethodGet, "/api/v1/videos/v2", "")); v2.SponsorActions["sponsor"] != "skip" {
		t.Errorf("other channel's video sponsor_actions = %v", v2.SponsorActions)
	}

	// An empty map clears them.
	if rec := do(t, h, http.MethodPut, "/api/v1/channels/UC1/sponsor_actions", `{"sponsor_actions":{}}`); rec.Code != http.StatusOK {
		t.Fatalf("clear = %d", rec.Code)
	}
	if len(stored) != 0 {
		t.Errorf("after clear, stored = %v", stored)
	}
}
