// XeniOcr: a small helper that reads the text in one picture with the OCR engine built into Windows
// (Windows.Media.Ocr), for Xeni's screen OCR. It does one job and exits.
//
// Protocol (UTF-8):
//   stdin   one line: the picture (a PNG) as base64. At most MAX_IMAGE_BYTES of picture (40 MB).
//   stdout  exactly one JSON line:
//             {"ok":true,"lines":["first line","second line"]}   (lines in reading order, [] if no text)
//             {"ok":false,"error":"..."}                       (a short fixed message)
//   The exit code is 0 after an answer was written, 1 if even that could not be.
//
// The picture only ever lives in memory: no file is written anywhere, nothing is logged, nothing
// touches the network. Before recognition the picture is enlarged 2x with bicubic interpolation (small
// interface text reads far better); a picture whose enlarged size would be over the engine's limit is
// enlarged less (or reduced) to fit.
//
// Engine: the user's profile languages; if none of them has an OCR engine, English if it is installed;
// otherwise the error "no OCR language".
//
// Build (no SDK needed: the C# 5 compiler and the WinRT metadata ship with Windows 10/11): see build.cmd.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

internal static class XeniOcr
{
    const int MAX_IMAGE_BYTES = 40 * 1024 * 1024;
    // base64 is 4 characters for every 3 bytes (plus the line end)
    const int MAX_LINE_BYTES = MAX_IMAGE_BYTES / 3 * 4 + 16;
    const int TOTAL_TIMEOUT_MS = 8000; // the parent kills the process at 10 s
    const double UPSCALE = 2.0;

    sealed class Failure : Exception
    {
        public Failure(string message) : base(message) { }
    }

    static int Main()
    {
        string json;
        try
        {
            json = Run();
        }
        catch (Failure f)
        {
            json = Error(f.Message);
        }
        catch
        {
            json = Error("recognition failed");
        }
        try
        {
            byte[] bytes = new UTF8Encoding(false).GetBytes(json + "\n");
            Stream output = Console.OpenStandardOutput();
            output.Write(bytes, 0, bytes.Length);
            output.Flush();
        }
        catch
        {
            Environment.Exit(1);
        }
        // Environment.Exit: the runtime would otherwise wait on the WinRT objects before the process ends.
        Environment.Exit(0);
        return 0;
    }

    static string Run()
    {
        Stopwatch clock = Stopwatch.StartNew();
        byte[] image = ReadImage();

        OcrEngine engine = CreateEngine();
        if (engine == null) throw new Failure("no OCR language");

        using (InMemoryRandomAccessStream stream = new InMemoryRandomAccessStream())
        {
            try
            {
                DataWriter writer = new DataWriter(stream);
                writer.WriteBytes(image);
                Wait(writer.StoreAsync(), clock);
                writer.DetachStream();
            }
            catch (TimeoutException) { throw new Failure("timed out"); }
            catch { throw new Failure("could not read the picture"); }
            stream.Seek(0);

            BitmapDecoder decoder;
            try
            {
                decoder = Wait(BitmapDecoder.CreateAsync(stream), clock);
            }
            catch (TimeoutException) { throw new Failure("timed out"); }
            catch { throw new Failure("could not read the picture"); }

            uint width = decoder.PixelWidth, height = decoder.PixelHeight;
            if (width == 0 || height == 0) throw new Failure("could not read the picture");
            double limit = OcrEngine.MaxImageDimension;
            double scale = Math.Min(UPSCALE, limit / Math.Max(width, height));
            uint scaledWidth = (uint)Math.Max(1, Math.Round(width * scale));
            uint scaledHeight = (uint)Math.Max(1, Math.Round(height * scale));

            BitmapTransform transform = new BitmapTransform();
            transform.ScaledWidth = scaledWidth;
            transform.ScaledHeight = scaledHeight;
            transform.InterpolationMode = BitmapInterpolationMode.Cubic;

            SoftwareBitmap bitmap;
            try
            {
                bitmap = Wait(decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
                    transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage), clock);
            }
            catch (TimeoutException) { throw new Failure("timed out"); }
            catch { throw new Failure("could not read the picture"); }

            using (bitmap)
            {
                OcrResult result;
                try
                {
                    result = Wait(engine.RecognizeAsync(bitmap), clock);
                }
                catch (TimeoutException) { throw new Failure("timed out"); }
                catch { throw new Failure("recognition failed"); }

                StringBuilder json = new StringBuilder("{\"ok\":true,\"lines\":[");
                bool first = true;
                foreach (OcrLine line in result.Lines)
                {
                    string text = line.Text;
                    if (string.IsNullOrWhiteSpace(text)) continue;
                    if (!first) json.Append(',');
                    first = false;
                    AppendString(json, text.Trim());
                }
                json.Append("]}");
                return json.ToString();
            }
        }
    }

    // One line of base64 from stdin, decoded. Over the limit: rejected without reading on.
    static byte[] ReadImage()
    {
        MemoryStream line = new MemoryStream();
        Stream input = Console.OpenStandardInput();
        byte[] buffer = new byte[65536];
        bool end = false;
        while (!end)
        {
            int n = input.Read(buffer, 0, buffer.Length);
            if (n <= 0) break;
            for (int i = 0; i < n; i++)
            {
                if (buffer[i] == (byte)'\n') { n = i; end = true; break; }
            }
            if (line.Length + n > MAX_LINE_BYTES) throw new Failure("picture too large");
            line.Write(buffer, 0, n);
        }
        if (line.Length == 0) throw new Failure("no picture");
        byte[] image;
        try
        {
            byte[] raw = line.GetBuffer();
            int length = (int)line.Length;
            int start = length >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF ? 3 : 0; // a UTF-8 byte order mark
            image = Convert.FromBase64String(Encoding.ASCII.GetString(raw, start, length - start).Trim());
        }
        catch
        {
            throw new Failure("bad picture data");
        }
        if (image.Length == 0) throw new Failure("no picture");
        if (image.Length > MAX_IMAGE_BYTES) throw new Failure("picture too large");
        return image;
    }

    static OcrEngine CreateEngine()
    {
        OcrEngine engine = null;
        try { engine = OcrEngine.TryCreateFromUserProfileLanguages(); } catch { engine = null; }
        if (engine != null) return engine;
        foreach (string tag in new string[] { "en-US", "en" })
        {
            try
            {
                Language english = new Language(tag);
                if (OcrEngine.IsLanguageSupported(english))
                {
                    engine = OcrEngine.TryCreateFromLanguage(english);
                    if (engine != null) return engine;
                }
            }
            catch { }
        }
        return null;
    }

    // Block until a WinRT async call completes (done with the call's own Completed handler, so no extra
    // interop assembly is needed), at most what is left of TOTAL_TIMEOUT_MS.
    static T Wait<T>(IAsyncOperation<T> operation, Stopwatch clock)
    {
        using (ManualResetEventSlim done = new ManualResetEventSlim(false))
        {
            operation.Completed = (op, status) => { try { done.Set(); } catch { } };
            int left = TOTAL_TIMEOUT_MS - (int)clock.ElapsedMilliseconds;
            if (left < 1 || !done.Wait(left)) throw new TimeoutException();
            if (operation.Status != AsyncStatus.Completed) throw new InvalidOperationException();
            return operation.GetResults();
        }
    }

    static string Error(string message)
    {
        StringBuilder json = new StringBuilder("{\"ok\":false,\"error\":");
        AppendString(json, message);
        json.Append('}');
        return json.ToString();
    }

    // A JSON string: quotes, backslashes and control characters escaped (and the line and paragraph
    // separators), so the answer is always exactly one line.
    static void AppendString(StringBuilder json, string text)
    {
        json.Append('"');
        foreach (char c in text)
        {
            switch (c)
            {
                case '"': json.Append("\\\""); break;
                case '\\': json.Append("\\\\"); break;
                case '\n': json.Append("\\n"); break;
                case '\r': json.Append("\\r"); break;
                case '\t': json.Append("\\t"); break;
                default:
                    if (c < 32 || c == (char)0x2028 || c == (char)0x2029 || c == (char)0x7f) json.Append((char)92).Append('u').Append(((int)c).ToString("x4"));
                    else json.Append(c);
                    break;
            }
        }
        json.Append('"');
    }
}
