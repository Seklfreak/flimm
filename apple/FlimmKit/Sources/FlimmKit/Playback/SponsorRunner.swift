import Foundation

/// What SponsorBlock does to one playback tick.
///
/// Every field is "nothing to do" when it is `nil`, so a player applies what it
/// is given and asks no questions.
public struct SponsorTick: Sendable, Hashable {
    /// Seek here: playback is inside a segment set to *skip*.
    public let skipTo: Double?
    /// Set the player's mute to this. It covers both ends of a `mute`
    /// segment — muting at the start, and giving the viewer their own setting
    /// back at the end.
    public let muted: Bool?
    /// The segment just skipped, for the "Skipped the sponsor · Go back"
    /// note (see ``SkipNotice``). Set on the tick that skips and never again.
    public let skipped: SponsorSegment?

    /// The label of ``skipped``.
    public var skippedLabel: String? { skipped.map { SponsorRules.label($0.category) } }

    public init(skipTo: Double? = nil, muted: Bool? = nil, skipped: SponsorSegment? = nil) {
        self.skipTo = skipTo
        self.muted = muted
        self.skipped = skipped
    }

    public static let nothing = SponsorTick()
}

/// SponsorBlock applied to playback, one tick at a time.
///
/// Both players drive it — the phone through `PlayerEngine`, the TV through
/// `AVPlayer` — which is the point of it living here: what a category does is
/// ``SponsorRules``' decision, remembering a `mute` segment across ticks is
/// ``SponsorMuteTracker``'s, and the order the two happen in was written twice
/// until this existed. It decides and returns; performing the seek is the
/// player's, because nothing else in this package knows what a player is.
///
/// Each segment is skipped once per video. A viewer who seeks back into one
/// after it was skipped wants to see it, so it plays; skipping it again would
/// make it impossible to reach. ``reset()`` — a new video — forgets them. The
/// web client does the same in `useSponsorSkip.ts`.
@MainActor
public final class SponsorRunner {
    private var mute = SponsorMuteTracker()
    private var skipped = Set<SponsorSegment>()

    public init() {}

    public func tick(
        at time: Double,
        segments: [SponsorSegment],
        prefs: Prefs,
        isMuted: Bool
    ) -> SponsorTick {
        var skip = SponsorRules.segmentToSkip(at: time, in: segments, prefs: prefs)
        if let segment = skip, !skipped.insert(segment).inserted {
            skip = nil
        }
        return SponsorTick(
            skipTo: skip?.end,
            muted: mute.mute(at: time, in: segments, prefs: prefs, isMuted: isMuted),
            skipped: skip
        )
    }

    /// A new video: forgets a `mute` segment in progress, so it starts with
    /// the viewer's own mute setting, and the segments already skipped.
    public func reset() {
        mute = SponsorMuteTracker()
        skipped = []
    }
}
