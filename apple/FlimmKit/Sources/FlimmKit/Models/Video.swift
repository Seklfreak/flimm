import Foundation

public enum VideoKind: String, Codable, Sendable, CaseIterable {
    case video
    case short
    case stream
}

/// The channel stub embedded in a `VideoSummary` — id, name and thumbnail
/// only. The full object is ``ChannelSummary``.
public struct VideoChannelRef: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let thumbUrl: String

    public init(id: String, name: String, thumbUrl: String) {
        self.id = id
        self.name = name
        self.thumbUrl = thumbUrl
    }
}

/// A video as it appears in any list.
///
/// `watched`, `position`, `progress` and `lastPlayedAt` are per user. A
/// playlist marked `music` reports none of them, so they all decode with a
/// zero fallback rather than being optional at every call site.
public struct VideoSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let channel: VideoChannelRef
    public let thumbUrl: String
    public let duration: Double
    public let published: Date?
    public let downloaded: Date?
    public let type: VideoKind
    /// Archived subtitle tracks; empty when the video has none.
    public let subtitleLangs: [String]
    public let hasAutoSubtitles: Bool
    public let watched: Bool
    /// Taken out of every feed and out of *up next* without being watched —
    /// Flimm's own per-user state, never written to TubeArchivist, and
    /// unrelated to `watched`. Feeds never return a dismissed video, so this
    /// is only ever `true` on a channel, playlist, search or history result,
    /// which is where a viewer finds one again and puts it back.
    public let dismissed: Bool
    /// Resume position in seconds, 0 when there is none.
    public let position: Double
    /// `position / duration`; 0 or 1 once watched.
    public let progress: Double
    public let lastPlayedAt: Date?

    /// Any position on an unwatched video means "in progress" — the card shows
    /// a resume pill and every route into the player resumes from it. There is
    /// no threshold to reimplement client-side.
    public var isInProgress: Bool { !watched && position > 0 }

    /// A copy with only ``dismissed`` changed — the local patch every client
    /// applies after a dismiss/undismiss round trip, since every list but a
    /// feed keeps showing the video afterward rather than dropping it.
    public func withDismissed(_ dismissed: Bool) -> VideoSummary {
        VideoSummary(
            id: id, title: title, channel: channel, thumbUrl: thumbUrl, duration: duration,
            published: published, downloaded: downloaded, type: type, subtitleLangs: subtitleLangs,
            hasAutoSubtitles: hasAutoSubtitles, watched: watched, dismissed: dismissed,
            position: position, progress: progress, lastPlayedAt: lastPlayedAt
        )
    }

    /// A copy with ``watched`` flipped, patched the way `POST /videos/{id}/watched`
    /// leaves the video: marking it seen keeps the recorded position (it is
    /// started over, not resumed) and puts `progress` at 1; marking it unseen
    /// clears both. `lastPlayedAt` is untouched either way, because the server
    /// deliberately does not bump it — toggling from a list must not reorder
    /// history.
    public func withWatched(_ watched: Bool) -> VideoSummary {
        VideoSummary(
            id: id, title: title, channel: channel, thumbUrl: thumbUrl, duration: duration,
            published: published, downloaded: downloaded, type: type, subtitleLangs: subtitleLangs,
            hasAutoSubtitles: hasAutoSubtitles, watched: watched, dismissed: dismissed,
            position: watched ? position : 0, progress: watched ? 1 : 0, lastPlayedAt: lastPlayedAt
        )
    }

    public init(
        id: String,
        title: String,
        channel: VideoChannelRef,
        thumbUrl: String,
        duration: Double,
        published: Date? = nil,
        downloaded: Date? = nil,
        type: VideoKind = .video,
        subtitleLangs: [String] = [],
        hasAutoSubtitles: Bool = false,
        watched: Bool = false,
        dismissed: Bool = false,
        position: Double = 0,
        progress: Double = 0,
        lastPlayedAt: Date? = nil
    ) {
        self.id = id
        self.title = title
        self.channel = channel
        self.thumbUrl = thumbUrl
        self.duration = duration
        self.published = published
        self.downloaded = downloaded
        self.type = type
        self.subtitleLangs = subtitleLangs
        self.hasAutoSubtitles = hasAutoSubtitles
        self.watched = watched
        self.dismissed = dismissed
        self.position = position
        self.progress = progress
        self.lastPlayedAt = lastPlayedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        channel = try c.decode(VideoChannelRef.self, forKey: .channel)
        thumbUrl = try c.decode(.thumbUrl, or: "")
        duration = try c.decode(.duration, or: 0)
        published = try c.decodeIfPresent(Date.self, forKey: .published)
        downloaded = try c.decodeIfPresent(Date.self, forKey: .downloaded)
        type = try c.decode(.type, or: VideoKind.video)
        subtitleLangs = try c.decode(.subtitleLangs, or: [])
        hasAutoSubtitles = try c.decode(.hasAutoSubtitles, or: false)
        watched = try c.decode(.watched, or: false)
        dismissed = try c.decode(.dismissed, or: false)
        position = try c.decode(.position, or: 0)
        progress = try c.decode(.progress, or: 0)
        lastPlayedAt = try c.decodeIfPresent(Date.self, forKey: .lastPlayedAt)
    }
}

public enum SubtitleSource: String, Codable, Sendable {
    case user
    case auto
}

public struct SubtitleTrack: Codable, Sendable, Hashable {
    public let lang: String
    public let source: SubtitleSource
    public let url: String

    public init(lang: String, source: SubtitleSource, url: String) {
        self.lang = lang
        self.source = source
        self.url = url
    }
}

/// What a player may do with a ``SponsorSegment``.
///
/// `other` is not a server value: it is what an unrecognised action decodes
/// to, and it is deliberately inert — a segment whose action this build does
/// not understand is shown but never acted on.
public enum SponsorAction: String, Codable, Sendable, CaseIterable {
    /// Seek past it.
    case skip
    /// Keep playing, without the audio: the picture still matters there.
    case mute
    /// A single point of interest ("the highlight"), where start == end.
    case poi
    /// Labels the whole video rather than a range of it.
    case full
    /// A crowd-sourced chapter. These never reach ``Video/sponsorblock`` —
    /// they come back from `GET /videos/{id}/chapters` instead.
    case chapter
    case other

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = SponsorAction(rawValue: raw) ?? .other
    }
}

public struct SponsorSegment: Codable, Sendable, Hashable {
    public let category: String
    /// `.skip` on a backend that predates action types, which only ever sent
    /// skippable segments.
    public let actionType: SponsorAction
    public let start: Double
    public let end: Double

    public init(category: String, actionType: SponsorAction = .skip, start: Double, end: Double) {
        self.category = category
        self.actionType = actionType
        self.start = start
        self.end = end
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        category = try c.decode(.category, or: "")
        actionType = try c.decode(.actionType, or: SponsorAction.skip)
        start = try c.decode(.start, or: 0)
        end = try c.decode(.end, or: 0)
    }
}

/// One source rendition of the archived file, as TubeArchivist parsed it.
/// Flimm never re-muxes, so this describes what `mediaUrl` actually contains.
///
/// Use `codec` to decide whether `mediaUrl` plays directly in AVFoundation:
/// H.264 (`avc1`) video with AAC (`mp4a`) audio always does; VP9 (`vp09`) and
/// AV1 (`av01`) video, or Opus audio, are device-dependent.
public struct MediaStream: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable {
        case video
        case audio
    }

    public let type: Kind
    public let codec: String
    public let width: Int
    public let height: Int
    public let bitrate: Int

    public init(type: Kind, codec: String, width: Int = 0, height: Int = 0, bitrate: Int = 0) {
        self.type = type
        self.codec = codec
        self.width = width
        self.height = height
        self.bitrate = bitrate
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(Kind.self, forKey: .type)
        codec = try c.decode(.codec, or: "")
        width = try c.decode(.width, or: 0)
        height = try c.decode(.height, or: 0)
        bitrate = try c.decode(.bitrate, or: 0)
    }

    /// True for the combination AVFoundation is guaranteed to decode.
    public var isNativelyPlayable: Bool {
        switch type {
        case .video: codec.hasPrefix("avc1") || codec.hasPrefix("avc3") || codec.hasPrefix("hvc1") || codec.hasPrefix("hev1")
        case .audio: codec.hasPrefix("mp4a") || codec.hasPrefix("alac")
        }
    }
}

public struct VideoStats: Codable, Sendable, Hashable {
    public let views: Int
    public let likes: Int
    /// The dislike count, or nil when nobody knows it: the deployment has not
    /// enabled Return YouTube Dislike, or that service has never seen this
    /// video. Never confuse it with zero — a video with no dislikes and a video
    /// nothing has counted look nothing alike to a viewer.
    public let dislikes: Int?

    public init(views: Int = 0, likes: Int = 0, dislikes: Int? = nil) {
        self.views = views
        self.likes = likes
        self.dislikes = dislikes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        views = try c.decode(.views, or: 0)
        likes = try c.decode(.likes, or: 0)
        dislikes = try c.decodeIfPresent(Int.self, forKey: .dislikes)
    }
}

/// A playlist the video belongs to, as listed on the video detail.
public struct VideoPlaylistRef: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let position: Int
    public let count: Int

    public init(id: String, name: String, position: Int, count: Int) {
        self.id = id
        self.name = name
        self.position = position
        self.count = count
    }
}

/// `GET /videos/{id}` — everything in ``VideoSummary`` plus the detail fields.
public struct Video: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let title: String
    /// The detail carries the full channel object, not the list stub.
    public let channel: ChannelSummary
    public let thumbUrl: String
    public let duration: Double
    public let published: Date?
    public let downloaded: Date?
    public let type: VideoKind
    public let subtitleLangs: [String]
    public let hasAutoSubtitles: Bool
    public let watched: Bool
    /// See ``VideoSummary/dismissed``.
    public let dismissed: Bool
    public let position: Double
    public let progress: Double
    public let lastPlayedAt: Date?

    public let description: String
    public let height: Int
    public let mediaUrl: String
    /// Derived on first request and cached server-side; Opus in WebM, which
    /// browsers play but AVFoundation cannot decode. Native clients use
    /// ``nativeAudioURL`` instead.
    public let audioUrl: String
    /// The same audio, re-encoded to AAC in MP4 — the rendition AVFoundation
    /// can actually play. Optional: the field arrives with a later backend
    /// release, so a client built against it must not break on a server
    /// without it. Prefer ``nativeAudioURL`` over reading this directly.
    public let audioAacURL: String?
    /// The compatible H.264/AAC rendition, delivered as HLS — what to play
    /// when ``streams`` says this device cannot decode the archived file.
    /// Always present on a server that has it, whether or not the rendition
    /// exists yet; optional here because the field arrives with a later
    /// backend release. Prefer ``compatibleVideoURL``.
    public let hlsURL: String?
    /// Where that rendition stands. `nil` on a backend without `hls_url`.
    public let hlsState: HLSState?
    /// The whole quality ladder, tallest first — what a quality picker picks
    /// from. Optional: the field arrives with a later backend release, and a
    /// server without it offers ``hlsURL`` and nothing else. Prefer
    /// ``hlsLadder``.
    public let hlsVariants: [HLSVariant]?
    /// The WebVTT track of scrub-preview stills, `/media/preview/{id}/…`.
    /// Asking for it is what starts deriving it, so a 404 means "not yet" and
    /// not "never". Optional: the field arrives with a later backend release.
    /// Prefer ``scrubPreviewPath``.
    public let previewURL: String?
    public let youtubeUrl: String
    /// Source renditions. Optional: the field arrives with a later backend
    /// release, so a client built against it must not break on a server
    /// without it.
    public let streams: [MediaStream]?
    public let subtitles: [SubtitleTrack]
    public let sponsorblock: [SponsorSegment]
    /// What each SponsorBlock category does in *this* video: the viewer's
    /// global `sponsor_actions` with their overrides for its channel on top,
    /// merged by the server. Nil on a server older than channel overrides;
    /// read it through ``Prefs/forVideo(_:)`` rather than directly.
    public let sponsorActions: [String: SponsorSetting]?
    public let stats: VideoStats
    public let tags: [String]
    public let playlists: [VideoPlaylistRef]

    public var isInProgress: Bool { !watched && position > 0 }

    /// The audio-only rendition AVFoundation can actually decode. `audioUrl`
    /// (Opus in WebM) never plays here, so every native audio-only path —
    /// music playlists and the codec-gate fallback alike — must go through
    /// this instead of `audioUrl`. `nil` means the field is missing (an older
    /// backend) or empty, not just that decoding failed.
    public var nativeAudioURL: String? {
        guard let audioAacURL, !audioAacURL.isEmpty else { return nil }
        return audioAacURL
    }

    /// The compatible rendition to play instead of ``mediaUrl`` when the
    /// device has no decoder for what was archived. `nil` means the server
    /// predates `hls_url` — the only case where an unplayable video is still
    /// a dead end.
    public var compatibleVideoURL: String? {
        guard let hlsURL, !hlsURL.isEmpty else { return nil }
        return hlsURL
    }

    /// The preview track to load, or `nil` on a backend that has none — where
    /// the scrubber simply has no stills.
    public var scrubPreviewPath: String? {
        guard let previewURL, !previewURL.isEmpty else { return nil }
        return previewURL
    }

    /// The offered renditions, tallest first and with anything unusable
    /// dropped (a height of 0, an empty URL). Empty on a backend that predates
    /// `hls_variants` — which is the signal to fall back to ``hlsURL``.
    public var hlsLadder: [HLSVariant] {
        (hlsVariants ?? [])
            .filter { $0.height > 0 && !$0.url.isEmpty }
            .sorted { $0.height > $1.height }
    }

    /// The stub form, for the places that take a list item.
    public var summary: VideoSummary {
        VideoSummary(
            id: id,
            title: title,
            channel: VideoChannelRef(id: channel.id, name: channel.name, thumbUrl: channel.thumbUrl),
            thumbUrl: thumbUrl,
            duration: duration,
            published: published,
            downloaded: downloaded,
            type: type,
            subtitleLangs: subtitleLangs,
            hasAutoSubtitles: hasAutoSubtitles,
            watched: watched,
            dismissed: dismissed,
            position: position,
            progress: progress,
            lastPlayedAt: lastPlayedAt
        )
    }

    /// `.convertFromSnakeCase` turns `audio_aac_url` into `audioAacUrl` (a
    /// lowercase `rl`, not the `URL` acronym form used everywhere else in
    /// this file), so the property needs an explicit raw value or the key
    /// silently fails to match and `audioAacURL` decodes as `nil` on every
    /// server, gated or not. `hls_url` → `hlsUrl` is the same trap.
    private enum CodingKeys: String, CodingKey {
        case id, title, channel, thumbUrl, duration, published, downloaded, type
        case subtitleLangs, hasAutoSubtitles, watched, dismissed, position, progress, lastPlayedAt
        case description, height, mediaUrl, audioUrl
        case audioAacURL = "audioAacUrl"
        case hlsURL = "hlsUrl"
        case hlsState, hlsVariants
        case previewURL = "previewUrl"
        case youtubeUrl, streams, subtitles, sponsorblock, sponsorActions, stats, tags, playlists
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        channel = try c.decode(ChannelSummary.self, forKey: .channel)
        thumbUrl = try c.decode(.thumbUrl, or: "")
        duration = try c.decode(.duration, or: 0)
        published = try c.decodeIfPresent(Date.self, forKey: .published)
        downloaded = try c.decodeIfPresent(Date.self, forKey: .downloaded)
        type = try c.decode(.type, or: VideoKind.video)
        subtitleLangs = try c.decode(.subtitleLangs, or: [])
        hasAutoSubtitles = try c.decode(.hasAutoSubtitles, or: false)
        watched = try c.decode(.watched, or: false)
        dismissed = try c.decode(.dismissed, or: false)
        position = try c.decode(.position, or: 0)
        progress = try c.decode(.progress, or: 0)
        lastPlayedAt = try c.decodeIfPresent(Date.self, forKey: .lastPlayedAt)
        description = try c.decode(.description, or: "")
        height = try c.decode(.height, or: 0)
        mediaUrl = try c.decode(.mediaUrl, or: "")
        audioUrl = try c.decode(.audioUrl, or: "")
        audioAacURL = try c.decodeIfPresent(String.self, forKey: .audioAacURL)
        hlsURL = try c.decodeIfPresent(String.self, forKey: .hlsURL)
        hlsState = try c.decodeIfPresent(HLSState.self, forKey: .hlsState)
        hlsVariants = try c.decodeIfPresent([HLSVariant].self, forKey: .hlsVariants)
        previewURL = try c.decodeIfPresent(String.self, forKey: .previewURL)
        youtubeUrl = try c.decode(.youtubeUrl, or: "")
        streams = try c.decodeIfPresent([MediaStream].self, forKey: .streams)
        subtitles = try c.decode(.subtitles, or: [])
        sponsorblock = try c.decode(.sponsorblock, or: [])
        // A category value this client does not know counts as "off", the
        // same reading Prefs gives one.
        sponsorActions = (try? c.decodeIfPresent([String: String].self, forKey: .sponsorActions))?
            .map { raw in raw.mapValues { SponsorSetting(rawValue: $0) ?? .off } }
        stats = try c.decode(.stats, or: VideoStats())
        tags = try c.decode(.tags, or: [])
        playlists = try c.decode(.playlists, or: [])
    }
}

/// `POST /videos/{id}/progress` response.
public struct ProgressResult: Codable, Sendable, Hashable {
    public let position: Double
    public let watched: Bool

    public init(position: Double, watched: Bool) {
        self.position = position
        self.watched = watched
    }
}

/// `POST` / `DELETE /videos/{id}/dismiss` response — the dismissal state
/// after the call, which is also all the call itself needs to report.
public struct DismissResult: Codable, Sendable, Hashable {
    public let dismissed: Bool

    public init(dismissed: Bool) {
        self.dismissed = dismissed
    }
}

/// One archived comment, from `GET /videos/{id}/comments`.
///
/// Normalised by the server, so nothing here is TubeArchivist's spelling and
/// no client parses upstream's keys. There is deliberately **no author
/// avatar**: the archive holds a Google CDN URL for it, and loading that would
/// tell a third party which videos are being watched — the one thing showing
/// archived comments otherwise avoids entirely.
public struct VideoComment: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let author: String
    public let authorID: String
    public let text: String
    public let likes: Int
    /// When it was written, when the archive recorded that. Nil on an older
    /// download that kept only ``timeText``.
    public let published: Date?
    /// Upstream's own relative wording ("2 days ago"), the fallback for
    /// ``published``.
    public let timeText: String
    /// Hearted by the uploader.
    public let hearted: Bool
    /// Written by the channel that published the video.
    public let fromUploader: Bool
    /// Replies, in the order the archive holds them. A thread travels with its
    /// parent rather than being paged on its own.
    public let replies: [VideoComment]

    public init(
        id: String,
        author: String,
        authorID: String = "",
        text: String,
        likes: Int = 0,
        published: Date? = nil,
        timeText: String = "",
        hearted: Bool = false,
        fromUploader: Bool = false,
        replies: [VideoComment] = []
    ) {
        self.id = id
        self.author = author
        self.authorID = authorID
        self.text = text
        self.likes = likes
        self.published = published
        self.timeText = timeText
        self.hearted = hearted
        self.fromUploader = fromUploader
        self.replies = replies
    }

    /// `.convertFromSnakeCase` makes `author_id` into `authorId`, which does
    /// not match a property spelled `authorID` — the same trap the video
    /// detail's URL keys carry.
    private enum CodingKeys: String, CodingKey {
        case authorID = "authorId"
        case id, author, text, likes, published, timeText, hearted, fromUploader, replies
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(.id, or: "")
        author = try c.decode(.author, or: "")
        authorID = try c.decode(.authorID, or: "")
        text = try c.decode(.text, or: "")
        likes = try c.decode(.likes, or: 0)
        published = try c.decodeIfPresent(Date.self, forKey: .published)
        timeText = try c.decode(.timeText, or: "")
        hearted = try c.decode(.hearted, or: false)
        fromUploader = try c.decode(.fromUploader, or: false)
        replies = try c.decode(.replies, or: [])
    }

    /// What to show under the author's name: the archived date where there is
    /// one, else upstream's own wording, else nothing. The *choice* lives here
    /// so the phone and the TV cannot make it differently; only the date
    /// formatting is the caller's, because that is the app's house style.
    public func when(_ format: (Date) -> String) -> String {
        if let published { return format(published) }
        return timeText
    }

    /// The letter drawn in place of an avatar. Author names arrive as
    /// "@someone", and the @ is not an initial.
    public var initial: String {
        let name = author.drop { $0 == "@" }.trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? "?" : String(name.prefix(1)).uppercased()
    }
}
