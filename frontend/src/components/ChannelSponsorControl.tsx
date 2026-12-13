import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type Channel } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { Modal, Segmented } from "@/components/ui";
import { SPONSOR_CATEGORIES, SPONSOR_HINTS, sponsorCategoryLabel } from "@/player/chapterMath";

const ACTION_LABELS: Record<string, string> = { skip: "Skip", ask: "Ask", off: "Off" };

// "SponsorBlock" on a channel page: what each category does on this channel
// where the viewer wants it different from Settings — a channel whose sponsor
// reads they actually like, say. "Default" follows Settings; anything else is
// an override the server stores per user and channel and merges into every
// video of the channel (`sponsor_actions` on the video), so every player
// obeys it without knowing it exists.
export function ChannelSponsorControl({ channel }: { channel: Channel }) {
  const [open, setOpen] = useState(false);
  const overrides = channel.sponsor_actions ?? {};
  const count = Object.keys(overrides).length;
  return (
    <>
      <button
        className={`seg ${count > 0 ? "on" : ""}`}
        onClick={() => setOpen(true)}
        title="What SponsorBlock does on this channel"
      >
        {count > 0 ? `SponsorBlock · ${count} changed` : "SponsorBlock"}
      </button>
      {open && <ChannelSponsorDialog channel={channel} onClose={() => setOpen(false)} />}
    </>
  );
}

function ChannelSponsorDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const global = me.data?.prefs.sponsor_actions ?? {};
  const [overrides, setOverrides] = useState<Record<string, string>>(channel.sponsor_actions ?? {});
  const [error, setError] = useState<string | null>(null);

  const set = async (category: string, value: string) => {
    const next = { ...overrides };
    if (value === "default") delete next[category];
    else next[category] = value;
    const before = overrides;
    setOverrides(next);
    setError(null);
    try {
      await api.setChannelSponsorActions(channel.id, next);
      await qc.invalidateQueries({ queryKey: ["channels", channel.id] });
      // Every video of the channel carries the merged map.
      await qc.invalidateQueries({ queryKey: ["videos"] });
    } catch {
      setOverrides(before);
      setError("Could not save. Try again.");
    }
  };

  return (
    <Modal onClose={onClose} label={`SponsorBlock on ${channel.name}`} width={560}>
      <div className="flex flex-none items-center justify-between border-b border-hair px-5 py-4 md:px-7 md:py-[22px]">
        <div className="flex min-w-0 flex-col">
          <span className="text-[20px] font-extrabold tracking-[-0.02em]">SponsorBlock on this channel</span>
          <span className="meta truncate">{channel.name} · Default follows Settings</span>
        </div>
        <button className="btn" onClick={onClose}>
          Done
        </button>
      </div>
      {error && <p className="px-7 pt-3 text-sm font-semibold text-danger">{error}</p>}
      {me.data && !me.data.prefs.skip_sponsors && (
        <p className="px-5 pt-3 text-[13px] font-semibold text-muted md:px-7">
          SponsorBlock is off in Settings, so none of this applies until it is turned back on.
        </p>
      )}
      <div className="flex flex-col divide-y divide-hair overflow-y-auto px-5 md:px-7">
        {SPONSOR_CATEGORIES.map((category) => (
          <div key={category} className="flex flex-col gap-2 py-3.5">
            <div className="flex flex-col">
              <span className="text-[14px] font-bold">{sponsorCategoryLabel(category)}</span>
              <span className="meta text-[12px]">{SPONSOR_HINTS[category]}</span>
            </div>
            <Segmented
              size="sm"
              value={overrides[category] ?? "default"}
              onChange={(v) => void set(category, v)}
              options={[
                { value: "default", label: `Default (${ACTION_LABELS[global[category] ?? "off"] ?? "Off"})` },
                { value: "skip", label: "Skip" },
                { value: "ask", label: "Ask" },
                { value: "off", label: "Off" },
              ]}
            />
          </div>
        ))}
      </div>
    </Modal>
  );
}
