import Foundation

/// "Skipped the sponsor · Go back": the note a player shows right after
/// SponsorBlock skipped a segment for the viewer, so they can still watch it.
///
/// It hides itself after ``window`` seconds of playback past the segment, and
/// as soon as playback leaves that stretch — a seek elsewhere answers it. Both
/// Apple players hold one, and the web client mirrors it in `chapterMath.ts`
/// and `Player.tsx`.
public struct SkipNotice: Sendable, Equatable {
    /// Seconds of playback past the skipped segment's end.
    public static let window: TimeInterval = 6

    private var skipped: SponsorSegment?
    /// Whether playback has reached the far side of the skip. A seek is not
    /// instant, and until it lands the clock still reads from inside the
    /// segment, which would retire the note before it was ever drawn.
    private var landed = false

    public init() {}

    /// The segment to offer going back to, once the skip has landed.
    public var segment: SponsorSegment? { landed ? skipped : nil }

    /// SponsorBlock just skipped `segment`.
    public mutating func skipped(_ segment: SponsorSegment) {
        skipped = segment
        landed = false
    }

    /// Playback is at `currentTime`.
    public mutating func update(currentTime: Double) {
        guard let segment = skipped else { return }
        let inWindow = Self.isInWindow(segment, currentTime: currentTime)
        if !landed {
            landed = inWindow
        } else if !inWindow {
            clear()
        }
    }

    /// The viewer answered it, or a new video started.
    public mutating func clear() {
        skipped = nil
        landed = false
    }

    /// Whether `currentTime` is in the few seconds after `segment`. The
    /// second of slack before the end allows for the seek past it landing a
    /// hair short.
    public static func isInWindow(_ segment: SponsorSegment, currentTime: Double) -> Bool {
        let since = currentTime - segment.end
        return since >= -1 && since < window
    }
}
