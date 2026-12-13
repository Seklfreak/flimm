import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HLSState, Prefs, SponsorSegment, SubtitleTrack, Video, VideoSummary } from "@/lib/api";
import { fmtDuration } from "@/lib/format";
import { refreshMediaSession, retryMediaUrl } from "@/lib/media";
import { trackPlay } from "@/lib/analytics";
import { CUE_LINE, cueFontSize, cueLineOverChrome, useCueLift, useCueSize } from "./cueSize";
import { usePreviewTiles } from "./preview";
import { playbackEnd } from "./playbackEnd";
import { useLoudness, useLoudnessGain } from "./loudness";
import { CheckIcon, HeadphonesIcon, MediaImg, Popover, Spinner } from "@/components/ui";
import { useChapters } from "@/lib/queries";
import { useSponsorSkip } from "./useSponsorSkip";
import { useProgressHeartbeat } from "./useProgressHeartbeat";
import { useStallReport } from "./useStallReport";
import { useRendition } from "./useRendition";
import { Scrubber } from "./Scrubber";
import { PlaybackStats } from "./PlaybackStats";
import { currentChapterIndex, highlightToOffer, inSkipNoticeWindow, nextChapterStart, prevChapterStart, segmentToOffer, sponsorCategoryLabel } from "./chapterMath";
import { HLS_CONFIG, loadHls } from "./hls";
import {
  archivePlays,
  canPlayVariant,
  codecFamily,
  codecLabel,
  decide,
  detectCapabilities,
  loadQuality,
  qualityLabel,
  saveQuality,
  videoStreams,
  type DeviceCapabilities,
  type QualityPreference,
} from "./codecGate";

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SIZES: Prefs["subtitle_size"][] = ["small", "medium", "large"];
/** How long the resume chip stays up, in seconds of playback past the resume
 *  point. Mirrors `ResumeNotice.window` in FlimmKit. */
const RESUME_NOTICE_SECONDS = 60;
/** How many fatal network errors to ride out before giving up on a rendition.
 *  A playlist the server cannot open yet answers 503 + Retry-After, and a
 *  segment the encoder has not reached blocks for up to a minute — both are
 *  "come back", not "broken". */
const HLS_NETWORK_RETRIES = 8;

/** Append `?from=<seconds>` to an HLS playlist URL — see `playerFrom` below. */
function withFrom(url: string, from: number): string {
  return `${url}${url.includes("?") ? "&" : "?"}from=${from}`;
}

export interface PlayerProps {
  video: Video;
  prefs: Prefs;
  startAt?: number; // explicit ?t= override
  onPrefs: (patch: Partial<Prefs>) => void;
  onWatched: () => void;
  onStartOver: () => Promise<void>;
  onEnded: () => void;
  /** Fires only when the current chapter changes (including to/from -1 = none). */
  onChapterChange?: (index: number) => void;
  /**
   * Step through the surrounding playlist/feed/channel. Present only when the
   * video was opened with a context; a handler is undefined at either end of
   * the list, which disables that button rather than hiding it so the control
   * bar doesn't shift as you move through.
   */
  nav?: { onPrev?: () => void; onNext?: () => void };
  /**
   * What plays after this one in the current context — exactly what autoplay
   * would have taken — offered on the end card when it isn't taken
   * automatically. Absent at the end of a list, or with no context at all.
   */
  upNext?: { video: VideoSummary; onPlay: () => void };
  /** `audio=1` in the URL — the live audio/video mode for this video. */
  audioOnly: boolean;
  /** Flips the mode; the caller owns persisting it into the URL. */
  onToggleAudioOnly: () => void;
  /**
   * The playlist this video is being played *from* (the play context), so
   * progress heartbeats can carry it — the server needs it to recognize
   * playback from a music playlist and skip recording watch state.
   */
  playlistId?: string;
}

export interface PlayerHandle {
  seek: (time: number) => void;
  /** Where playback is, in seconds. */
  currentTime: () => number;
  pause: () => void;
}

// HTML5 player with custom controls per the Player artboard: resume chip,
// progress scrubber, play / ±10s, time, CC menu, speed menu, mute, fullscreen.
export const Player = forwardRef<PlayerHandle, PlayerProps>(function Player(
  { video, prefs, startAt, onPrefs, onWatched, onStartOver, onEnded, onChapterChange, nav, upNext, audioOnly, onToggleAudioOnly, playlistId },
  ref,
) {
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  // The control bar and the player box, both measured, because where a caption
  // sits depends on the size of each (see the useCueLift call below).
  const [controlBar, setControlBar] = useState<HTMLDivElement | null>(null);
  const [controlBarHeight, setControlBarHeight] = useState(0);
  const [playerHeight, setPlayerHeight] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(video.duration);
  const [muted, setMuted] = useState(false);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);
  const [menu, setMenu] = useState<"cc" | "speed" | "quality" | null>(null);
  // What the player is doing, on screen. Off by default and per session: it is
  // a thing to reach for when something looks wrong, not a thing to live with.
  const [showStats, setShowStats] = useState(false);
  const [ccAnchor, setCcAnchor] = useState<HTMLButtonElement | null>(null);
  const [speedAnchor, setSpeedAnchor] = useState<HTMLButtonElement | null>(null);
  const [qualityAnchor, setQualityAnchor] = useState<HTMLButtonElement | null>(null);
  const [idle, setIdle] = useState(false);
  // True while the element wants to play but has no frame to show: the fetch
  // has not delivered enough yet, or it stalled mid-stream. Distinct from
  // `playing`, which the browser reports the moment play() is called — long
  // before anything is on screen.
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The video played to its end and nothing took over: the end card is up.
  const [ended, setEnded] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  // One `play` event per video, not one per resume after a pause.
  const reportedPlayRef = useRef<string | null>(null);
  const prevAudioOnlyRef = useRef(audioOnly);

  // ---- what plays here ------------------------------------------------------
  // What this browser decodes and how tall a picture it can show. Probed once:
  // it cannot change while the tab is open, and each probe builds an element.
  const [caps] = useState<DeviceCapabilities>(detectCapabilities);
  // Per device, never per account (see codecGate) — an old laptop and a 4K
  // desktop want different answers from the same login.
  const [quality, setQuality] = useState<QualityPreference>(loadQuality);
  const decision = useMemo(() => decide(video, quality, audioOnly, caps), [video, quality, audioOnly, caps]);
  const isHls = decision.kind === "hls";
  const sourceUrl = decision.kind === "native" || decision.kind === "hls" ? decision.url : null;
  const variant = decision.kind === "hls" ? decision.variant : null;
  // A cache-busted retry URL after a media 401; cleared whenever the source
  // itself changes.
  const [retryUrl, setRetryUrl] = useState<string | null>(null);

  // Where playback should begin for the source being loaded: the saved resume
  // position on the first load, and the clock the viewer was at when they
  // switched audio mode or quality. It is also the `from` the encoder is
  // aimed at, so a resume at 40:00 transcodes 40:00 first.
  const startPosRef = useRef<number>(startAt ?? (!video.watched && video.position > 0 ? video.position : 0));
  const firstLoadRef = useRef(true);

  // The URL handed to the player. A rendition carries `?from=<pos>` so the
  // server returns a media playlist with `#EXT-X-START` and the player begins
  // at the resume point — fetching the resume segment first (the transcode
  // produces it first) instead of blocking on seg 0. `startPosRef` is already
  // the clock the viewer was at on a quality switch, so the switched-to
  // rendition starts there too. The plain archive path takes no `from`.
  const playerFrom = isHls ? Math.floor(startPosRef.current) : 0;
  const playerSource = sourceUrl && playerFrom > 0 ? withFrom(sourceUrl, playerFrom) : sourceUrl;
  const url = retryUrl ?? playerSource;

  const rendition = useRendition({
    videoId: video.id,
    active: isHls,
    height: variant?.height ?? null,
    from: startPosRef.current,
    el,
  });

  // Active subtitle track: prefs.subtitle_lang → matching archived track first,
  // then auto.
  const activeLang = prefs.subtitle_lang;
  const activeTrack = pickTrack(video.subtitles, activeLang);

  // The rungs worth offering: the ones this browser can decode. A machine
  // without an HEVC decoder is not shown 1440p and 2160p, because picking one
  // would only fall back to a shorter rung anyway.
  const ladder = useMemo(
    () => (video.hls_variants ?? []).filter((v) => canPlayVariant(v.codec, caps)).sort((a, b) => b.height - a.height),
    [video.hls_variants, caps],
  );
  const sourceStreams = useMemo(() => videoStreams(video), [video]);
  const sourceHeight = Math.max(0, video.height, ...sourceStreams.map((st) => st.height));
  const sourceCodec = sourceStreams[0]?.codec ?? "";
  const sourcePlays = archivePlays(video, caps);

  useEffect(() => {
    if (prevAudioOnlyRef.current !== audioOnly && el) startPosRef.current = el.currentTime;
    prevAudioOnlyRef.current = audioOnly;
    setResumedFrom(null);
    setRetryUrl(null);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.id, video.media_url, video.audio_url, audioOnly]);

  // Attach the source. One effect owns the element's src for both paths:
  // hls.js swaps in a blob URL of its own, so leaving `src` as a React prop
  // would have the two clobber each other on the next render.
  //
  // Safari plays HLS natively, so it stays on the plain assignment and never
  // downloads hls.js; everywhere else the library is imported the first time a
  // rendition is actually chosen. Either way the transcode is started first
  // (`rendition.started`), so the encoder is already aimed at the resume
  // position when the first segment is asked for.
  useEffect(() => {
    if (!el || !url) return;
    if (isHls && !rendition.started) return;
    if (!isHls || caps.nativeHLS) {
      el.src = url;
      return;
    }
    let destroyed = false;
    let hls: { destroy: () => void; startLoad: () => void; recoverMediaError: () => void } | null = null;
    let networkRetries = 0;
    let retriedAuth = false;
    let retryTimer: number | undefined;
    void loadHls()
      .then((Hls) => {
        if (destroyed) return;
        if (!Hls.isSupported()) {
          setError("This browser can't play the compatible version.");
          return;
        }
        // `startPosition` is belt-and-suspenders for the EXT-X-START the media
        // playlist already carries: it makes hls.js request the resume segment
        // first even before it has parsed the playlist. -1 is its default
        // (start at the beginning) for a start-over.
        const instance = new Hls({ ...HLS_CONFIG, startPosition: playerFrom > 0 ? playerFrom : -1 });
        hls = instance;
        instance.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          // The media cookie expired: refresh it once and pick up where the
          // loader stopped, exactly as the direct path does.
          if (data.response?.code === 401 && !retriedAuth) {
            retriedAuth = true;
            void refreshMediaSession().then(() => {
              if (!destroyed) instance.startLoad();
            });
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < HLS_NETWORK_RETRIES) {
            networkRetries += 1;
            retryTimer = window.setTimeout(() => {
              if (!destroyed) instance.startLoad();
            }, 2_000);
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            instance.recoverMediaError();
            return;
          }
          setError("Could not load the compatible version.");
        });
        instance.loadSource(url);
        instance.attachMedia(el);
      })
      .catch(() => setError("Could not load the compatible version."));
    return () => {
      destroyed = true;
      window.clearTimeout(retryTimer);
      hls?.destroy();
    };
  }, [el, url, isHls, caps.nativeHLS, rendition.started, playerFrom]);

  // Unmounting the player is not the same as releasing it.
  //
  // React takes the <video> out of the DOM and the browser pauses it, and that
  // looks like enough — but the element itself outlives the page for as long as
  // anything still references it. It keeps its request to /media open
  // (`networkState` stays NETWORK_LOADING), and it stays the tab's media
  // session: the lock screen, the keyboard's play key and Control Center all
  // still point at a video the viewer walked away from, and pressing play
  // starts it again with nothing on screen. Dropping the source and reloading
  // is what actually lets it go — and it must run *after* the source effect
  // above, so hls.js has already detached from the element.
  useEffect(() => {
    if (!el) return;
    return () => {
      try {
        el.pause();
        el.removeAttribute("src");
        // Without this the element keeps the resource it already fetched; the
        // load algorithm is what aborts it and returns it to NETWORK_EMPTY.
        el.load();
      } catch {
        /* already torn down by the browser */
      }
    };
  }, [el]);

  // Seek to resume point / ?t= once metadata is known; apply speed.
  useEffect(() => {
    if (!el) return;
    el.playbackRate = prefs.playback_speed || 1;
    const onMeta = () => {
      const dur = el.duration || video.duration;
      setDuration(dur);
      const t = startPosRef.current;
      const first = firstLoadRef.current;
      firstLoadRef.current = false;
      // Resume is the default action from every entry point — the card, the
      // title and the Resume button all link here, so any saved position is
      // honoured (matching the "Resume · m:ss" pill the card shows). A
      // reload after an audio or quality switch resumes the clock it was at
      // instead, which is why the tail margin is tighter there.
      if (t > 0 && t < dur - (first ? 5 : 0.5)) {
        el.currentTime = t;
        if (first && startAt === undefined) setResumedFrom(t);
      }
      void el.play().catch(() => {
        /* autoplay may be blocked; user presses play */
      });
    };
    if (el.readyState >= 1) onMeta();
    else el.addEventListener("loadedmetadata", onMeta, { once: true });
    return () => el.removeEventListener("loadedmetadata", onMeta);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [el, video.id, url, isHls]);

  useEffect(() => {
    if (el) el.playbackRate = prefs.playback_speed || 1;
  }, [el, prefs.playback_speed]);

  // "Resumed from 12:31 · Start over" is an offer, not a status: it is worth
  // making while the viewer is still deciding where they are, and it is in
  // the way after that. A minute of playback past the resume point retires
  // it, measured in playback rather than wall clock so a paused player keeps
  // the offer up. The Apple clients apply the same rule (FlimmKit's
  // ResumeNotice).
  useEffect(() => {
    if (resumedFrom === null) return;
    if (time - resumedFrom >= RESUME_NOTICE_SECONDS) setResumedFrom(null);
  }, [time, resumedFrom]);

  // Toggle native text tracks to match the chosen one.
  useEffect(() => {
    if (!el) return;
    const tracks = el.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const on = activeTrack && t.language === activeTrack.lang && t.label === trackLabel(activeTrack);
      t.mode = on ? "showing" : "disabled";
    }
  }, [el, activeTrack, video.subtitles]);

  // Cue size follows the player box, not the browser's idea of an em, and
  // cues sit a couple of lines above the bottom edge rather than on it.
  // Chrome is up when the player is idle-less, paused or waiting — so a paused
  // player always has it, which is exactly when someone is reading a caption.
  const showControls = !idle || !playing || waiting;
  // Both boxes, measured: a caption's position depends on the size of each.
  //
  // Measured on layout *and* on resize. The observer alone is not enough: it
  // reports the first size a frame late, and a browser throttles it outright in
  // a background tab — either of which leaves the first cue placed as though
  // there were no controls at all.
  useLayoutEffect(() => {
    if (controlBar) setControlBarHeight(controlBar.getBoundingClientRect().height);
    if (el) setPlayerHeight(el.getBoundingClientRect().height);
  }, [controlBar, el, showControls, audioOnly]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (controlBar) setControlBarHeight(controlBar.getBoundingClientRect().height);
      if (el) setPlayerHeight(el.getBoundingClientRect().height);
    });
    if (controlBar) observer.observe(controlBar);
    if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [controlBar, el]);
  useCueSize(el, prefs.subtitle_size);
  // Captions clear the control bar while it is up — which, whenever playback is
  // paused, is always. The bar is measured rather than assumed: it is one
  // height in a window and another in fullscreen. See cueLineOverChrome.
  useCueLift(el, showControls ? cueLineOverChrome(controlBarHeight, cueFontSize(playerHeight, prefs.subtitle_size)) : CUE_LINE);
  // Scrub previews, once the player is actually playing: asking for the track
  // is what starts a full decode of the file server-side, and a video someone
  // opened and closed again does not need one.
  // `showStats` quickens both polls below: the panel is the only reader that
  // wants a percentage to move, and the gaps are otherwise sized for nobody
  // waiting on the answer.
  const preview = usePreviewTiles(video.preview_url, playing || time > 0, showStats);
  // Loudness normalisation: the server measures the video and says how far to
  // turn it down, and the element's volume is where that lands. Asking starts
  // the measurement, so it waits for playback like the previews do.
  const loudnessOn = prefs.normalize_loudness !== false;
  useLoudnessGain(el, video.id, loudnessOn && (playing || time > 0));
  // The same query the line above runs on, read for the stats panel. React
  // Query hands back the one cached answer, so this is a second reader and not
  // a second request.
  const loudness = useLoudness(video.id, loudnessOn && (playing || time > 0), showStats).data;
  // The video's own map has the viewer's overrides for this channel merged
  // in by the server; the prefs are only a fallback for an older server.
  const sponsorActions = video.sponsor_actions ?? prefs.sponsor_actions ?? {};
  // "Skipped the sponsor · Go back", for a few seconds after an automatic
  // skip: the segment is only skipped once, so going back plays it.
  // `landed` waits for `time` to catch up with the seek past the segment:
  // until then it still reads from inside it, which would retire the note
  // before it was ever drawn.
  const [skipped, setSkipped] = useState<{ segment: SponsorSegment; landed: boolean } | null>(null);
  const onSponsorSkip = useCallback((segment: SponsorSegment) => setSkipped({ segment, landed: false }), []);
  useSponsorSkip(el, video.id, video.sponsorblock, prefs.skip_sponsors, sponsorActions, onSponsorSkip);
  const inWindow = skipped ? inSkipNoticeWindow(skipped.segment, time) : false;
  useEffect(() => {
    if (!skipped) return;
    if (!skipped.landed && inWindow) setSkipped({ ...skipped, landed: true });
    else if (skipped.landed && !inWindow) setSkipped(null);
  }, [skipped, inWindow]);
  const skippedShown = skipped?.landed ? skipped.segment : null;
  useEffect(() => setSkipped(null), [video.id]);
  // A category the viewer set to "ask" is a button, not a jump: offered while
  // playback is inside the segment, gone the moment it is past.
  const offer = prefs.skip_sponsors ? segmentToOffer(video.sponsorblock, time, sponsorActions) : undefined;
  const highlight = highlightToOffer(video.sponsorblock, time);
  useProgressHeartbeat(el, video.id, onWatched, playlistId);
  // Why the picture stopped is a question only the server can answer; see
  // useStallReport. 0 says the archived file is playing directly.
  useStallReport(el, video.id, isHls ? (variant?.height ?? 0) : 0);

  // Chapters degrade silently: an empty list or a failed request just means
  // no marks/title/list, never an error or a blocking spinner. Memoized so a
  // stable empty array doesn't retrigger effects/memos below every render.
  const chaptersData = useChapters(video.id).data?.chapters;
  const chapters = useMemo(() => chaptersData ?? [], [chaptersData]);
  const chapterIdx = useMemo(() => currentChapterIndex(chapters, time), [chapters, time]);
  const currentChapter = chapterIdx >= 0 ? chapters[chapterIdx] : null;
  useEffect(() => {
    onChapterChange?.(chapterIdx);
  }, [chapterIdx, onChapterChange]);

  const togglePlay = useCallback(() => {
    if (!el) return;
    if (el.paused) void el.play();
    else el.pause();
  }, [el]);
  // Replay is a plain rewind, not "start over": the video *was* watched, and
  // saying otherwise would take it out of the feeds it has earned its way out
  // of. Only the resume chip clears server-side progress.
  const replay = useCallback(() => {
    if (!el) return;
    el.currentTime = 0;
    setEnded(false);
    void el.play();
  }, [el]);
  const seekTo = useCallback(
    (t: number) => {
      if (el) el.currentTime = Math.max(0, Math.min(el.duration || duration, t));
    },
    [el, duration],
  );
  const seekBy = useCallback(
    (d: number) => {
      if (el) seekTo(el.currentTime + d);
    },
    [el, seekTo],
  );
  useImperativeHandle(
    ref,
    () => ({
      seek: seekTo,
      currentTime: () => el?.currentTime ?? 0,
      pause: () => el?.pause(),
    }),
    [seekTo, el],
  );
  const toggleFullscreen = useCallback(() => {
    const w = wrapRef.current;
    if (!w) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void w.requestFullscreen?.();
  }, []);
  const toggleCC = useCallback(() => {
    if (activeTrack) onPrefs({ subtitle_lang: SUBTITLE_OFF });
    else {
      const first = video.subtitles[0];
      if (first) onPrefs({ subtitle_lang: first.lang });
    }
  }, [activeTrack, onPrefs, video.subtitles]);
  // Switching quality is a reload of a different source, so remember the clock
  // first: the new one is seeked back to it as soon as it has metadata, and
  // the encoder is aimed there rather than at 0:00.
  const changeQuality = useCallback(
    (q: QualityPreference) => {
      if (el) startPosRef.current = el.currentTime;
      firstLoadRef.current = false;
      setQuality(q);
      saveQuality(q);
      setRetryUrl(null);
      setError(null);
      setMenu(null);
    },
    [el],
  );

  // Media Session: lock-screen / hardware-key controls while playing audio
  // only. navigator.mediaSession is missing in some browsers (and in jsdom),
  // so every access is guarded and never allowed to throw. The previous
  // effect run's cleanup clears the handlers when audioOnly turns off or the
  // component unmounts.
  useEffect(() => {
    const ms = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    if (!ms) return;
    if (audioOnly) {
      try {
        if (typeof MediaMetadata !== "undefined") {
          ms.metadata = new MediaMetadata({
            title: video.title,
            artist: video.channel.name,
            artwork: video.thumb_url ? [{ src: video.thumb_url }] : [],
          });
        }
        ms.setActionHandler("play", () => {
          void el?.play().catch(() => {});
        });
        ms.setActionHandler("pause", () => el?.pause());
        ms.setActionHandler("seekbackward", () => seekBy(-10));
        ms.setActionHandler("seekforward", () => seekBy(10));
        ms.setActionHandler("previoustrack", () => nav?.onPrev?.());
        ms.setActionHandler("nexttrack", () => nav?.onNext?.());
      } catch {
        /* an unsupported action or metadata shape in this browser */
      }
    }
    return () => {
      try {
        ms.metadata = null;
        ms.setActionHandler("play", null);
        ms.setActionHandler("pause", null);
        ms.setActionHandler("seekbackward", null);
        ms.setActionHandler("seekforward", null);
        ms.setActionHandler("previoustrack", null);
        ms.setActionHandler("nexttrack", null);
      } catch {
        /* ignore */
      }
    };
  }, [audioOnly, video.title, video.channel.name, video.thumb_url, el, seekBy, nav]);

  // Keyboard: space/k play, j/l ±10s, f fullscreen, c CC, m mute, arrows ±5s,
  // [ / ] previous/next chapter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      switch (e.key) {
        case " ":
        case "k":
          e.preventDefault();
          togglePlay();
          break;
        case "j":
          seekBy(-10);
          break;
        case "l":
          seekBy(10);
          break;
        case "ArrowLeft":
          seekBy(-5);
          break;
        case "ArrowRight":
          seekBy(5);
          break;
        case "f":
          toggleFullscreen();
          break;
        case "c":
          toggleCC();
          break;
        case "m":
          if (el) {
            el.muted = !el.muted;
            setMuted(el.muted);
          }
          break;
        case "[": {
          const target = prevChapterStart(chapters, el?.currentTime ?? time);
          if (target !== null) seekTo(target);
          break;
        }
        case "]": {
          const target = nextChapterStart(chapters, el?.currentTime ?? time);
          if (target !== null) seekTo(target);
          break;
        }
        // Step through the surrounding list. Lower case only: shifted keys are
        // left alone so they stay available for text entry elsewhere.
        case "p":
          nav?.onPrev?.();
          break;
        case "n":
          nav?.onNext?.();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [el, togglePlay, seekBy, toggleFullscreen, toggleCC, chapters, time, seekTo, nav]);

  const bumpIdle = () => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2500);
  };

  // Controls stay up while nothing is actually on screen. Hiding them 2.5s
  // after play() leaves a black rectangle with no visible affordance, which
  // reads as a broken player rather than a loading one.

  return (
    <>
      <div
        ref={wrapRef}
        className="group relative aspect-video w-full overflow-hidden rounded-2xl bg-black text-white"
        onMouseMove={bumpIdle}
        onPointerDown={bumpIdle}
        style={{ cursor: showControls ? "default" : "none" }}
      >
        {/* No `src` prop: the effect above owns the element's source, because
            hls.js assigns one of its own and React would fight it. */}
        <video
          ref={setEl}
          className={`h-full w-full ${audioOnly ? "invisible" : ""}`}
          playsInline
          preload="metadata"
          onClick={togglePlay}
          onPlay={(e) => {
            setPlaying(true);
            setEnded(false);
            // HAVE_FUTURE_DATA or better means there is a frame to show.
            setWaiting(e.currentTarget.readyState < 3);
            if (reportedPlayRef.current !== video.id) {
              reportedPlayRef.current = video.id;
              trackPlay(video.type, audioOnly);
            }
          }}
          onPause={() => setPlaying(false)}
          onWaiting={() => setWaiting(true)}
          onStalled={() => setWaiting(true)}
          onPlaying={() => setWaiting(false)}
          onCanPlay={() => setWaiting(false)}
          onLoadedData={() => setWaiting(false)}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onDurationChange={(e) => setDuration(e.currentTarget.duration || video.duration)}
          onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
          onEnded={() => {
            // The page navigates on the same rule when autoplay takes over, so
            // the card is raised only for an ending that stays put.
            if (playbackEnd(prefs.autoplay, !!upNext) === "finished") setEnded(true);
            onEnded();
          }}
          onSeeking={() => setEnded(false)}
          onError={() => {
            // hls.js reports its own errors (and clears the element's src while
            // recovering), so only the direct path answers here.
            if (isHls && !caps.nativeHLS) return;
            // Likely an expired media cookie: refresh it once and reload. Retry
            // the `?from`-bearing URL so a native-HLS resume keeps its offset.
            if (!playerSource) return;
            void retryMediaUrl(playerSource).then((next) => {
              if (next) setRetryUrl(next);
              else setError(audioOnly ? "Could not load the audio." : "Could not load the video.");
            });
          }}
        >
          {video.subtitles.map((t) => (
            <track key={`${t.source}-${t.lang}`} kind="subtitles" srcLang={t.lang} label={trackLabel(t)} src={t.url} default={activeTrack === t} />
          ))}
        </video>

        {/* Same aspect box as the video, so toggling audio mode never reflows
            the page — only what's painted inside it changes. */}
        {audioOnly && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center" onClick={togglePlay}>
            <div className="aspect-square h-full max-h-[65%] overflow-hidden rounded-2xl bg-thumb shadow-modal">
              {video.thumb_url && <MediaImg src={video.thumb_url} alt="" className="h-full w-full object-cover" />}
            </div>
            <div className="flex max-w-md flex-col gap-1">
              <p className="truncate text-[16px] font-extrabold text-white">{video.title}</p>
              <p className="truncate text-[13px] font-semibold text-white/70">{video.channel.name}</p>
            </div>
          </div>
        )}

        {error && (
          <div className="absolute inset-0 flex items-center justify-center text-sm font-semibold text-white/80">{error}</div>
        )}

        {/* The codec wall. Only a server with no compatible rendition at all
            gets here — otherwise the gate has already picked one. */}
        {!error && (decision.kind === "audioOnly" || decision.kind === "unplayable") && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
            <p className="text-sm font-semibold text-white/85">
              This video's codec ({decision.issue.videoCodec}) can't be played in this browser.
            </p>
            {decision.issue.audioAvailable ? (
              <button className="btn pri" onClick={onToggleAudioOnly}>
                <HeadphonesIcon size={14} />
                Play audio only
              </button>
            ) : (
              <p className="text-[13px] font-medium text-white/60">There is no compatible version to fall back to.</p>
            )}
          </div>
        )}

        {/* A rendition that has produced nothing yet. The playlist is a complete
            VOD list from the first request, so this comes down as soon as there
            is a frame — long before the transcode finishes. */}
        {!error && isHls && rendition.preparing && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
            <Spinner />
            <p className="text-[13px] font-semibold text-white/80">
              Preparing a compatible version…
              {rendition.progress !== null ? ` ${Math.round(rendition.progress * 100)}%` : ""}
            </p>
          </div>
        )}

        {/* "Jump to the highlight": a SponsorBlock point of interest is offered,
            never taken for the viewer, and offered whatever `skip_sponsors`
            says — this is a click, not a skip. It goes as soon as playback
            reaches it, and does not wait for the controls: a highlight nobody
            sees is a highlight nobody uses. */}
        {highlight && (
          <button
            className="absolute right-3.5 top-3.5 flex items-center gap-1.5 rounded-full bg-[rgba(23,24,26,0.85)] py-1.5 pl-3 pr-3 text-[12px] font-bold"
            onClick={() => seekTo(highlight.start)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2l2.2 5.8L20 10l-5.8 2.2L12 18l-2.2-5.8L4 10l5.8-2.2z" />
            </svg>
            <span>Jump to the highlight</span>
            <span className="font-semibold text-white/60">{fmtDuration(highlight.start)}</span>
          </button>
        )}

        {/* "Skip the intro": the other half of a per-category setting. The
            viewer asked to be offered this one rather than have it taken, so it
            sits where the highlight does and disappears with the segment. */}
        {offer && (
          <button
            className="absolute bottom-16 right-3.5 flex items-center gap-1.5 rounded-full bg-[rgba(23,24,26,0.85)] py-1.5 pl-3 pr-3 text-[12px] font-bold"
            onClick={() => seekTo(offer.end)}
          >
            <span>Skip {sponsorCategoryLabel(offer.category).toLowerCase()}</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path d="M5 5l7 7-7 7M13 5l7 7-7 7" />
            </svg>
          </button>
        )}

        {/* "Skipped the sponsor · Go back": light with dark text, unlike the
            chips around it, because it has to be read in a few seconds. Top
            left, where captions never reach; below "Resumed from" if both are
            up. */}
        {skippedShown && !ended && (
          <button
            className={`absolute left-3.5 ${resumedFrom !== null ? "top-14" : "top-3.5"} flex items-center gap-1.5 rounded-full bg-white/95 py-1.5 pl-3 pr-3 text-[12px] font-bold text-neutral-900 shadow`}
            onClick={() => {
              setSkipped(null);
              seekTo(skippedShown.start);
            }}
          >
            <span className="font-semibold text-neutral-600">
              Skipped {sponsorCategoryLabel(skippedShown.category).toLowerCase()}
            </span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" />
            </svg>
            <span>Go back</span>
          </button>
        )}

        {/* Buffering, on every path — not just the transcoded one. The archive
            streams straight from the server and can take a moment on a cold
            cache or a slow link; without this the player shows a black box and
            a frozen 0:00, which is indistinguishable from a failure. */}
        {!error && waiting && !(isHls && rendition.preparing) && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Spinner />
          </div>
        )}

        {resumedFrom !== null && (
          <div className="absolute left-3.5 top-3.5 flex items-center gap-2 rounded-full bg-[rgba(23,24,26,0.85)] py-1.5 pl-3 pr-2.5 text-[12px] font-bold">
            <span>Resumed from {fmtDuration(resumedFrom)}</span>
            <button
              className="text-accent-soft"
              onClick={() => {
                void onStartOver().then(() => {
                  startPosRef.current = 0;
                  if (el) el.currentTime = 0;
                  setResumedFrom(null);
                });
              }}
            >
              Start over
            </button>
          </div>
        )}

        {/* The end of the video, said out loud. Without it a finished video is a
            still frame, which is exactly what a paused one looks like. It sits
            above the picture but below the control bar (which follows it in the
            DOM), so scrubbing back out of it stays one click away, and any of
            play, seek or a new video takes it down again. */}
        {ended && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 px-5 pb-20 text-center">
            <p className="flex items-center gap-2 text-[13px] font-bold uppercase tracking-[0.14em] text-white/65">
              <CheckIcon size={14} />
              Finished
            </p>
            {upNext && (
              <button
                className="flex w-full max-w-xs items-center gap-2.5 rounded-xl bg-white/10 p-2 text-left transition-colors hover:bg-white/20"
                onClick={upNext.onPlay}
              >
                <div className="aspect-video w-20 flex-none overflow-hidden rounded-lg bg-thumb">
                  {upNext.video.thumb_url && <MediaImg src={upNext.video.thumb_url} alt="" className="h-full w-full object-cover" />}
                </div>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[11px] font-bold uppercase tracking-[0.12em] text-white/55">Up next</span>
                  <span className="line-clamp-2 text-[12.5px] font-extrabold leading-snug text-white">{upNext.video.title}</span>
                  <span className="truncate text-[12px] font-semibold text-white/60">{upNext.video.channel.name}</span>
                </span>
              </button>
            )}
            <button className="btn" onClick={replay}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                <path d="M4 12a8 8 0 1 1 3 6.2" />
                <path d="M4 18v-6h6" />
              </svg>
              Replay
            </button>
          </div>
        )}

        <div
          ref={setControlBar}
          className={`absolute inset-x-0 bottom-0 flex flex-col gap-2.5 bg-gradient-to-t from-black/75 to-transparent px-4 pb-3 pt-6 transition-opacity ${showControls ? "opacity-100" : "opacity-0"}`}
        >
          <Scrubber
            time={time}
            duration={duration}
            chapters={chapters}
            sponsorblock={video.sponsorblock}
            onSeek={seekTo}
            preview={preview.tiles}
          />
          <div className="flex items-center gap-4 text-[12px] font-bold">
            {nav && (
              <button onClick={nav.onPrev} disabled={!nav.onPrev} aria-label="Previous video" className="disabled:opacity-35">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h2v14H7zM19 5v14l-9-7z" /></svg>
              </button>
            )}
            <button onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>
              {playing ? (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg>
              ) : (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l12 8-12 8z" /></svg>
              )}
            </button>
            <button onClick={() => seekBy(-10)} aria-label="Back 10 seconds">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 12a8 8 0 1 1 3 6.2" /><path d="M4 18v-6h6" /></svg>
            </button>
            <button onClick={() => seekBy(10)} aria-label="Forward 10 seconds">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M20 12a8 8 0 1 0-3 6.2" /><path d="M20 18v-6h-6" /></svg>
            </button>
            {nav && (
              <button onClick={nav.onNext} disabled={!nav.onNext} aria-label="Next video" className="disabled:opacity-35">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M15 5h2v14h-2zM5 5l9 7-9 7z" /></svg>
              </button>
            )}
            <span className="tabular-nums">
              {fmtDuration(time)} / {fmtDuration(duration)}
            </span>
            {currentChapter && (
              <span className="min-w-0 max-w-[160px] truncate text-white/70 sm:max-w-[300px]" title={currentChapter.title}>
                · {currentChapter.title}
              </span>
            )}
            <div className="ml-auto flex items-center gap-4">
              {!audioOnly && (
                <button
                  ref={setCcAnchor}
                  onClick={() => setMenu(menu === "cc" ? null : "cc")}
                  aria-label="Subtitles"
                  aria-expanded={menu === "cc"}
                  className={`rounded px-[7px] py-[3px] text-[11px] font-extrabold ${activeTrack ? "bg-white text-[#17181a]" : "border border-white/60"}`}
                >
                  CC
                </button>
              )}
              <button ref={setSpeedAnchor} onClick={() => setMenu(menu === "speed" ? null : "speed")} aria-label="Playback speed" aria-expanded={menu === "speed"}>
                {fmtSpeed(prefs.playback_speed)}
              </button>
              {!audioOnly && ladder.length > 0 && (
                <button
                  ref={setQualityAnchor}
                  onClick={() => setMenu(menu === "quality" ? null : "quality")}
                  aria-label="Video quality"
                  aria-expanded={menu === "quality"}
                >
                  {qualityLabel(quality)}
                </button>
              )}
              <button
                onClick={() => {
                  if (el) startPosRef.current = el.currentTime;
                  firstLoadRef.current = false;
                  onToggleAudioOnly();
                }}
                aria-label={audioOnly ? "Switch to video" : "Switch to audio only"}
                aria-pressed={audioOnly}
                className={`rounded px-[7px] py-[3px] ${audioOnly ? "bg-white text-[#17181a]" : ""}`}
              >
                <HeadphonesIcon size={16} />
              </button>
              <button
                onClick={() => {
                  if (el) {
                    el.muted = !el.muted;
                    setMuted(el.muted);
                  }
                }}
                aria-label={muted ? "Unmute" : "Mute"}
              >
                {muted ? (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 9h4l5-4v14l-5-4H4z" /><path d="M17 9l4 6M21 9l-4 6" /></svg>
                ) : (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 9h4l5-4v14l-5-4H4z" /><path d="M16 9a4 4 0 0 1 0 6" /></svg>
                )}
              </button>
              <button
                onClick={() => setShowStats((on) => !on)}
                aria-label="Playback stats"
                aria-pressed={showStats}
                className={`rounded px-[7px] py-[3px] ${showStats ? "bg-white text-[#17181a]" : ""}`}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                  <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
                </svg>
              </button>
              {!audioOnly && (
                <button onClick={toggleFullscreen} aria-label="Fullscreen">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg>
                </button>
              )}
            </div>
          </div>
        </div>

        {!audioOnly && menu === "cc" && (
          <Popover anchor={ccAnchor} onClose={() => setMenu(null)} width={220}>
            <div className="pop">
              <span className="sec px-2.5 pb-1 pt-1.5 !text-muted-3">Subtitles</span>
              <button className={`pop-item ${!activeTrack ? "on" : ""}`} onClick={() => onPrefs({ subtitle_lang: SUBTITLE_OFF })}>
                <span>Off</span>
                {!activeTrack && <CheckIcon size={14} />}
              </button>
              {video.subtitles.map((t) => (
                <button key={`${t.source}-${t.lang}`} className={`pop-item ${activeTrack === t ? "on" : ""}`} onClick={() => onPrefs({ subtitle_lang: t.lang })}>
                  <span>{langName(t.lang)}</span>
                  {activeTrack === t ? <CheckIcon size={14} /> : t.source === "auto" ? <span className="text-[11px] text-[#c9c6bd]">auto</span> : null}
                </button>
              ))}
              {video.subtitles.length === 0 && <span className="px-2.5 py-2 text-[#c9c6bd]">No subtitles archived</span>}
              <div className="mt-1 flex items-center justify-between border-t border-white/15 px-2.5 pt-2.5 text-[#c9c6bd]">
                <span>Size</span>
                <span className="flex gap-1">
                  {SIZES.map((s) => (
                    <button key={s} onClick={() => onPrefs({ subtitle_size: s })} className={`rounded px-1.5 py-0.5 capitalize ${prefs.subtitle_size === s ? "bg-white/15 text-white" : ""}`}>
                      {s}
                    </button>
                  ))}
                </span>
              </div>
            </div>
          </Popover>
        )}
        {menu === "speed" && (
          <Popover anchor={speedAnchor} onClose={() => setMenu(null)} width={160}>
            <div className="pop">
              <span className="sec px-2.5 pb-1 pt-1.5 !text-muted-3">Speed</span>
              {SPEEDS.map((s) => (
                <button key={s} className={`pop-item ${prefs.playback_speed === s ? "on" : ""}`} onClick={() => onPrefs({ playback_speed: s })}>
                  <span>{fmtSpeed(s)}</span>
                  {prefs.playback_speed === s && <CheckIcon size={14} />}
                </button>
              ))}
            </div>
          </Popover>
        )}
        {!audioOnly && menu === "quality" && (
          <Popover anchor={qualityAnchor} onClose={() => setMenu(null)} width={230}>
            <div className="pop">
              <span className="sec px-2.5 pb-1 pt-1.5 !text-muted-3">Quality</span>
              <button className={`pop-item ${quality === "auto" ? "on" : ""}`} onClick={() => changeQuality("auto")}>
                <span>Auto</span>
                {quality === "auto" && <CheckIcon size={14} />}
              </button>
              {/* What Auto plays when the archive decodes here: the original
                  file, full quality, and nothing for the server to transcode.
                  A label, not a choice — "Auto" above already is it. */}
              {sourcePlays && (
                <span className="px-2.5 pb-1 pl-5 text-[11px] text-[#c9c6bd]">
                  Source{sourceHeight > 0 ? ` · ${sourceHeight}p` : ""}
                  {sourceCodec ? ` · ${codecLabel(sourceCodec)}` : ""}
                </span>
              )}
              {ladder.map((v) => (
                <button key={v.height} className={`pop-item ${quality === v.height ? "on" : ""}`} onClick={() => changeQuality(v.height)}>
                  <span>
                    {v.height}p{codecFamily(v.codec) === "hevc" ? " · HEVC" : ""}
                  </span>
                  <span className="flex items-center gap-1.5">
                    {variantHint(v.state) && <span className="text-[11px] text-[#c9c6bd]">{variantHint(v.state)}</span>}
                    {quality === v.height && <CheckIcon size={14} />}
                  </span>
                </button>
              ))}
              <span className="mt-1 block border-t border-white/15 px-2.5 pt-2 text-[11px] text-[#c9c6bd]">
                Kept on this device only.
              </span>
            </div>
          </Popover>
        )}
      </div>

      {/* Below the box, not over it: the readings are a page's worth and the
          player is a few hundred pixels tall. See PlaybackStats. */}
      {showStats && (
        <PlaybackStats
          video={video}
          el={el}
          caps={caps}
          decision={{ kind: decision.kind, reason: decision.reason, url }}
          variant={variant}
          rendition={rendition}
          preview={preview}
          loudness={loudness}
          loudnessEnabled={loudnessOn}
          audioOnly={audioOnly}
          startedAt={startPosRef.current}
          onClose={() => setShowStats(false)}
        />
      )}
    </>
  );
});

export const SUBTITLE_OFF = "off";

// Resolve the preferred language to a track: exact match first (archived
// before auto-generated), then the same base language ("en" matches "en-US").
export function pickTrack(tracks: SubtitleTrack[], lang: string | null): SubtitleTrack | null {
  if (!lang || lang === SUBTITLE_OFF) return null;
  const base = lang.split("-")[0].toLowerCase();
  const sameBase = (t: SubtitleTrack) => t.lang.split("-")[0].toLowerCase() === base;
  return (
    tracks.find((t) => t.lang === lang && t.source === "user") ??
    tracks.find((t) => t.lang === lang) ??
    tracks.find((t) => sameBase(t) && t.source === "user") ??
    tracks.find(sameBase) ??
    null
  );
}

export function trackLabel(t: SubtitleTrack): string {
  return t.source === "auto" ? `${langName(t.lang)} (auto)` : langName(t.lang);
}

/**
 * The rung's own state as a one-word hint. `pending` is the normal state of
 * most of the ladder — nothing has asked for it — so it says nothing rather
 * than implying something is wrong.
 */
export function variantHint(state: HLSState): string {
  switch (state) {
    case "done":
      return "ready";
    case "running":
      return "preparing";
    case "failed":
      return "failed";
    default:
      return "";
  }
}

export function fmtSpeed(s: number): string {
  return `${Number.isInteger(s) ? s : s.toFixed(2).replace(/0$/, "")}×`;
}

const names: Record<string, string> = { en: "English", de: "Deutsch", fr: "Français", es: "Español", it: "Italiano", pt: "Português", nl: "Nederlands", ja: "日本語", ko: "한국어", zh: "中文", ru: "Русский" };
export function langName(code: string): string {
  const base = code.toLowerCase().split("-")[0];
  try {
    return names[base] ?? new Intl.DisplayNames([navigator.language], { type: "language" }).of(code) ?? code.toUpperCase();
  } catch {
    return names[base] ?? code.toUpperCase();
  }
}
