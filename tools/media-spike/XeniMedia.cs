// XeniMedia: a small helper that reads the current Windows media session (System Media Transport
// Controls) and controls it, for Xeni's media feature (F3 spike).
//
// Protocol (UTF-8, one JSON object per line):
//   stdout  {"type":"state", ...}   the current session, printed only when something changed
//           {"type":"result", ...}  the answer to one command
//           {"type":"error", ...}   a line on stdin that could not be understood
//   stdin   {"cmd":"play"|"pause"|"toggle"|"next"|"previous"|"restart"} or
//           {"cmd":"seek","seconds":42.5}; an optional "id" is echoed back in the result
//
// It only reads the media session and sends it commands. It never touches the network, other
// windows or files, except the optional album art: a PNG of about 256 px (at most MAX_ART_BYTES) with a random
// name in %TEMP%\xeni-media, created new (never overwriting or following an existing file),
// replaced when the art changes and deleted on exit. Nothing is logged.
// It exits when stdin closes, so it can't outlive the app that started it.
//
// Build (no SDK needed: the C# 5 compiler and WinRT metadata ship with Windows 10/11): see build.cmd.

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Control;
using Windows.Storage.Streams;

internal static class XeniMedia
{
    const int MAX_SOURCE_BYTES = 2 * 1024 * 1024; // the player's own thumbnail, before downscaling
    const int MAX_ART_BYTES = 512 * 1024;         // the PNG written out (about 256 px, so far smaller)
    const uint ART_TARGET = 256;                  // longest side of the written thumbnail
    const uint MAX_ART_DIMENSION = 4096;
    const ulong MAX_ART_PIXELS = 4096UL * 4096UL; // at most 64 MiB for BGRA pixels
    const int CALL_TIMEOUT_MS = 3000; // a player that doesn't answer can't block the helper
    const int SETTLE_MS = 40; // one player action fires several events: read once they settle

    static readonly object Gate = new object();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly string ArtDir = Path.Combine(Path.GetTempPath(), "xeni-media");

    static GlobalSystemMediaTransportControlsSessionManager manager;
    static GlobalSystemMediaTransportControlsSession session;
    static string lastKey;       // the last state printed, without the computed position
    static string artKey;        // which track the current art file is for
    static string artPath;       // the current art file, or null
    static bool artAvailable;
    static bool artHadThumb;     // whether the player offered a thumbnail when the art was last read
    static Timer settleTimer;    // one-shot, armed by an event; never runs while nothing happens
    static bool refreshPending;

    static int Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            manager = Wait(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
        }
        catch (Exception e)
        {
            Emit(new Dictionary<string, object> { { "type", "fatal" }, { "error", e.GetType().Name } });
            return 1;
        }
        settleTimer = new Timer(_ => { lock (Gate) { refreshPending = false; } Refresh(); }, null, Timeout.Infinite, Timeout.Infinite);
        manager.CurrentSessionChanged += (s, e) => Attach();
        manager.SessionsChanged += (s, e) => Changed();
        Attach();

        // Commands until stdin closes (the parent quit or closed the pipe): then exit at once.
        // Environment.Exit, not a return: the runtime would otherwise wait on the WinRT event
        // registrations (and any player call in flight) before the process ends.
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line.Trim().Length > 0) Command(line);
        }
        Cleanup();
        Environment.Exit(0);
        return 0;
    }

    // --- Session -----------------------------------------------------------------------------

    // The current session changed (or at start): move the event handlers to the new one.
    static void Attach()
    {
        lock (Gate)
        {
            GlobalSystemMediaTransportControlsSession next = null;
            try { next = manager.GetCurrentSession(); } catch { }
            if (session != null && !Same(session, next))
            {
                try
                {
                    session.MediaPropertiesChanged -= OnMediaProperties;
                    session.PlaybackInfoChanged -= OnPlaybackInfo;
                    session.TimelinePropertiesChanged -= OnTimeline;
                }
                catch { }
                session = null;
            }
            if (next != null && session == null)
            {
                session = next;
                try
                {
                    session.MediaPropertiesChanged += OnMediaProperties;
                    session.PlaybackInfoChanged += OnPlaybackInfo;
                    session.TimelinePropertiesChanged += OnTimeline;
                }
                catch { }
            }
        }
        Refresh();
    }

    static bool Same(GlobalSystemMediaTransportControlsSession a, GlobalSystemMediaTransportControlsSession b)
    {
        if (a == null || b == null) return false;
        try { return a.SourceAppUserModelId == b.SourceAppUserModelId && ReferenceEquals(a, b); } catch { return false; }
    }

    static void OnMediaProperties(GlobalSystemMediaTransportControlsSession s, MediaPropertiesChangedEventArgs e) { Changed(); }
    static void OnPlaybackInfo(GlobalSystemMediaTransportControlsSession s, PlaybackInfoChangedEventArgs e) { Changed(); }
    static void OnTimeline(GlobalSystemMediaTransportControlsSession s, TimelinePropertiesChangedEventArgs e) { Changed(); }

    // Something changed: read it once the burst of events for one action has settled.
    static void Changed()
    {
        lock (Gate)
        {
            if (refreshPending) return;
            refreshPending = true;
        }
        settleTimer.Change(SETTLE_MS, Timeout.Infinite);
    }

    // Read everything and print it if it differs from what was printed last. Every call into the
    // player is guarded: a player that closes mid-read gives "no session", never a crash.
    static void Refresh()
    {
        lock (Gate)
        {
            Dictionary<string, object> state = new Dictionary<string, object>();
            state["type"] = "state";
            state["sessions"] = SessionApps();
            state["session"] = session == null ? null : ReadSession(session);

            Dictionary<string, object> current = state["session"] as Dictionary<string, object>;
            object positionNow = null;
            if (current != null)
            {
                positionNow = current["positionNow"];
                current.Remove("positionNow");
            }
            string key = Json.Serialize(state);
            if (key == lastKey) return;
            lastKey = key;
            if (current != null) current["positionNow"] = positionNow;
            Emit(state);
        }
    }

    static List<string> SessionApps()
    {
        List<string> apps = new List<string>();
        try
        {
            foreach (GlobalSystemMediaTransportControlsSession s in manager.GetSessions()) apps.Add(s.SourceAppUserModelId);
        }
        catch { }
        return apps;
    }

    static Dictionary<string, object> ReadSession(GlobalSystemMediaTransportControlsSession s)
    {
        Dictionary<string, object> d = new Dictionary<string, object>();
        try { d["app"] = s.SourceAppUserModelId; } catch { d["app"] = null; }

        GlobalSystemMediaTransportControlsSessionMediaProperties props = null;
        try { props = Wait(s.TryGetMediaPropertiesAsync()); } catch { }
        d["title"] = props == null ? null : props.Title;
        d["artist"] = props == null ? null : props.Artist;
        d["album"] = props == null ? null : props.AlbumTitle;

        string playback = "closed";
        double rate = 1;
        Dictionary<string, object> controls = new Dictionary<string, object>();
        try
        {
            GlobalSystemMediaTransportControlsSessionPlaybackInfo info = s.GetPlaybackInfo();
            playback = info.PlaybackStatus.ToString().ToLowerInvariant();
            if (info.PlaybackRate.HasValue) rate = info.PlaybackRate.Value;
            GlobalSystemMediaTransportControlsSessionPlaybackControls c = info.Controls;
            controls["play"] = c.IsPlayEnabled;
            controls["pause"] = c.IsPauseEnabled;
            controls["toggle"] = c.IsPlayPauseToggleEnabled;
            controls["next"] = c.IsNextEnabled;
            controls["previous"] = c.IsPreviousEnabled;
            controls["seek"] = c.IsPlaybackPositionEnabled;
        }
        catch { }
        d["status"] = playback;
        d["rate"] = rate;
        d["controls"] = controls;

        // Timeline: the position as of lastUpdated. While playing, the position now is
        // position + (now - lastUpdated) * rate; no polling needed.
        try
        {
            GlobalSystemMediaTransportControlsSessionTimelineProperties t = s.GetTimelineProperties();
            d["start"] = Seconds(t.StartTime);
            d["end"] = Seconds(t.EndTime);
            d["position"] = Seconds(t.Position);
            d["lastUpdated"] = t.LastUpdatedTime.ToUnixTimeMilliseconds();
            double now = t.Position.TotalSeconds;
            if (playback == "playing")
            {
                now += (DateTimeOffset.UtcNow - t.LastUpdatedTime).TotalSeconds * rate;
                if (t.EndTime > TimeSpan.Zero) now = Math.Min(now, t.EndTime.TotalSeconds);
            }
            d["positionNow"] = Math.Round(Math.Max(0, now), 3);
        }
        catch
        {
            d["start"] = d["end"] = d["position"] = d["lastUpdated"] = d["positionNow"] = null;
        }

        UpdateArt(props, (string)d["app"] + "|" + d["title"] + "|" + d["artist"] + "|" + d["album"]);
        d["artAvailable"] = artAvailable;
        d["art"] = artPath;
        return d;
    }

    static double Seconds(TimeSpan t) { return Math.Round(t.TotalSeconds, 3); }

    // --- Album art -----------------------------------------------------------------------------
    // Read once per track: the thumbnail is decoded, downscaled to about 256 px and re-encoded as PNG (so the file is always a
    // PNG, whatever the player sends), size-capped before and after, written to %TEMP%\xeni-media
    // under a random name (a GUID) with FileMode.CreateNew: an existing file or link at that
    // name is an error, never overwritten or followed. The previous art file is deleted first.

    static void UpdateArt(GlobalSystemMediaTransportControlsSessionMediaProperties props, string key)
    {
        // Once per track; again only if the player adds (or drops) its thumbnail after the title.
        bool hasThumb = props != null && props.Thumbnail != null;
        if (key == artKey && hasThumb == artHadThumb) return;
        artKey = key;
        artHadThumb = hasThumb;
        DeleteArt();
        artAvailable = hasThumb;
        if (!artAvailable) return;
        try
        {
            using (IRandomAccessStreamWithContentType source = Wait(props.Thumbnail.OpenReadAsync()))
            {
                if (source.Size == 0 || source.Size > (ulong)MAX_SOURCE_BYTES) return;
                BitmapDecoder decoder = Wait(BitmapDecoder.CreateAsync(source));
                if (decoder.PixelWidth == 0 || decoder.PixelHeight == 0 ||
                    decoder.PixelWidth > MAX_ART_DIMENSION || decoder.PixelHeight > MAX_ART_DIMENSION ||
                    (ulong)decoder.PixelWidth * decoder.PixelHeight > MAX_ART_PIXELS) return;
                // Decoded straight to about ART_TARGET px on the longest side (never enlarged).
                BitmapTransform transform = new BitmapTransform();
                uint longest = Math.Max(decoder.PixelWidth, decoder.PixelHeight);
                if (longest > ART_TARGET)
                {
                    transform.ScaledWidth = (uint)Math.Max(1, (long)decoder.PixelWidth * ART_TARGET / longest);
                    transform.ScaledHeight = (uint)Math.Max(1, (long)decoder.PixelHeight * ART_TARGET / longest);
                    transform.InterpolationMode = BitmapInterpolationMode.Fant;
                }
                else
                {
                    transform.ScaledWidth = decoder.PixelWidth;
                    transform.ScaledHeight = decoder.PixelHeight;
                }
                using (SoftwareBitmap bitmap = Wait(decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
                    transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage)))
                using (InMemoryRandomAccessStream png = new InMemoryRandomAccessStream())
                {
                    BitmapEncoder encoder = Wait(BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, png));
                    encoder.SetSoftwareBitmap(bitmap);
                    Wait(encoder.FlushAsync());
                    if (png.Size == 0 || png.Size > (ulong)MAX_ART_BYTES) return;
                    byte[] bytes;
                    using (DataReader reader = new DataReader(png.GetInputStreamAt(0)))
                    {
                        uint loaded = Wait(reader.LoadAsync((uint)png.Size));
                        bytes = new byte[loaded];
                        reader.ReadBytes(bytes);
                    }
                    Directory.CreateDirectory(ArtDir);
                    string path = Path.Combine(ArtDir, "art-" + Guid.NewGuid().ToString("N") + ".png");
                    using (FileStream file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        file.Write(bytes, 0, bytes.Length);
                    }
                    artPath = path;
                }
            }
        }
        catch
        {
            artPath = null; // art is optional: any failure just means no file
        }
    }

    static void DeleteArt()
    {
        if (artPath == null) return;
        try { File.Delete(artPath); } catch { }
        artPath = null;
    }

    // Not under Gate: a refresh stuck on a slow player must not delay the exit.
    static void Cleanup()
    {
        string path = artPath;
        if (path != null) { try { File.Delete(path); } catch { } }
        try { if (Directory.Exists(ArtDir) && Directory.GetFiles(ArtDir).Length == 0) Directory.Delete(ArtDir); } catch { }
    }

    // --- Commands ------------------------------------------------------------------------------

    static void Command(string line)
    {
        Dictionary<string, object> request;
        try { request = Json.Deserialize<Dictionary<string, object>>(line); }
        catch
        {
            Emit(new Dictionary<string, object> { { "type", "error" }, { "error", "bad json" } });
            return;
        }
        if (request == null)
        {
            Emit(new Dictionary<string, object> { { "type", "error" }, { "error", "bad json" } });
            return;
        }
        object id = request.ContainsKey("id") ? request["id"] : null;
        string cmd = request.ContainsKey("cmd") ? request["cmd"] as string : null;
        Dictionary<string, object> result = new Dictionary<string, object>();
        result["type"] = "result";
        result["id"] = id;
        result["cmd"] = cmd;

        GlobalSystemMediaTransportControlsSession s;
        lock (Gate) { s = session; }
        if (s == null)
        {
            result["ok"] = false;
            result["error"] = "no session";
            Emit(result);
            return;
        }

        try
        {
            bool ok;
            switch (cmd)
            {
                case "play": ok = Wait(s.TryPlayAsync()); break;
                case "pause": ok = Wait(s.TryPauseAsync()); break;
                case "toggle": ok = Wait(s.TryTogglePlayPauseAsync()); break;
                case "next": ok = Wait(s.TrySkipNextAsync()); break;
                case "previous": ok = Wait(s.TrySkipPreviousAsync()); break;
                case "restart": ok = Seek(s, 0); break;
                case "seek":
                    double seconds;
                    if (!request.ContainsKey("seconds") || !TryNumber(request["seconds"], out seconds) || seconds < 0)
                    {
                        result["ok"] = false;
                        result["error"] = "seconds missing";
                        Emit(result);
                        return;
                    }
                    ok = Seek(s, seconds);
                    break;
                default:
                    result["ok"] = false;
                    result["error"] = "unknown cmd";
                    Emit(result);
                    return;
            }
            result["ok"] = ok;
        }
        catch (Exception e)
        {
            result["ok"] = false;
            result["error"] = e is TimeoutException ? "timeout" : "player error";
        }
        Emit(result);
    }

    // Seconds from the start of the track; the player wants ticks (100 ns) on its own timeline.
    static bool Seek(GlobalSystemMediaTransportControlsSession s, double seconds)
    {
        TimeSpan start = TimeSpan.Zero;
        try { start = s.GetTimelineProperties().StartTime; } catch { }
        long ticks = (start + TimeSpan.FromSeconds(seconds)).Ticks;
        return Wait(s.TryChangePlaybackPositionAsync(ticks));
    }

    static bool TryNumber(object value, out double number)
    {
        number = 0;
        if (value == null) return false;
        try { number = Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture); }
        catch { return false; }
        return !double.IsNaN(number) && !double.IsInfinity(number);
    }

    // --- Plumbing ------------------------------------------------------------------------------

    // Block until a WinRT async call completes, at most CALL_TIMEOUT_MS. Done with the call's own
    // Completed handler (WinRT calls it at once if the call has already finished), so no extra
    // interop assembly is needed.
    static T Wait<T>(IAsyncOperation<T> operation)
    {
        object completionGate = new object();
        bool waiting = true;
        bool consumed = false;
        using (ManualResetEventSlim done = new ManualResetEventSlim(false))
        {
            try
            {
                operation.Completed = (op, status) =>
                {
                    lock (completionGate)
                    {
                        if (waiting) done.Set();
                        else
                        {
                            // A timed-out decode can still finish with an owned bitmap/stream.
                            try { IDisposable value = (object)op.GetResults() as IDisposable; if (value != null) value.Dispose(); } catch { }
                            try { op.Close(); } catch { }
                        }
                    }
                };
                if (!done.Wait(CALL_TIMEOUT_MS))
                {
                    try { operation.Cancel(); } catch { }
                    throw new TimeoutException();
                }
                T result = operation.GetResults();
                consumed = true;
                return result;
            }
            finally
            {
                lock (completionGate)
                {
                    waiting = false; // late callbacks cannot touch done after this lock
                    if (done.IsSet)
                    {
                        if (!consumed)
                        {
                            try { IDisposable value = (object)operation.GetResults() as IDisposable; if (value != null) value.Dispose(); } catch { }
                        }
                        try { operation.Close(); } catch { }
                    }
                }
            }
        }
    }

    static void Wait(IAsyncAction action)
    {
        object completionGate = new object();
        bool waiting = true;
        using (ManualResetEventSlim done = new ManualResetEventSlim(false))
        {
            try
            {
                action.Completed = (op, status) =>
                {
                    lock (completionGate)
                    {
                        if (waiting) done.Set();
                        else { try { op.Close(); } catch { } }
                    }
                };
                if (!done.Wait(CALL_TIMEOUT_MS))
                {
                    try { action.Cancel(); } catch { }
                    throw new TimeoutException();
                }
                action.GetResults();
            }
            finally
            {
                lock (completionGate)
                {
                    waiting = false;
                    if (done.IsSet) { try { action.Close(); } catch { } }
                }
            }
        }
    }

    static readonly object OutGate = new object();

    static void Emit(Dictionary<string, object> value)
    {
        string line = Json.Serialize(value);
        lock (OutGate)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }
    }
}
