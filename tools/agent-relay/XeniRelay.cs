// XeniRelay: the hook command that Claude Code and Codex run for Xeni's agent status feature.
//
//   XeniRelay.exe <agent> <profileId> <hookName>      (the hook's JSON arrives on stdin)
//
// It forwards the hook to the running Xeni over loopback HTTP and, for the one permission hook
// (PermissionRequest), prints the answer Xeni gives. Contract:
//   - It never prints anything except that answer, never throws, and exits 0 whatever happens
//     (Xeni not running, stale or missing agent-hub.json, bad arguments, any error). The one
//     other exit code is the one Xeni sends back with a permission answer.
//   - Status hooks: connect timeout 300 ms, 500 ms in total. Xeni answers 204.
//   - PermissionRequest: no timeout of its own; the agent kills it at the hook's timeout.
//     200 {stdout, exitCode} = print stdout, exit with exitCode. 204 or anything else = no
//     decision: print nothing, exit 0 (the agent shows its normal prompt).
//   - It reads %APPDATA%\Xeni\agent-hub.json = { port, token, pid }, sends header X-Xeni-Token,
//     and talks to 127.0.0.1 only, with a plain socket (no proxy lookup, fast start).
//   - Built as a Windows (GUI subsystem) program so that no console window can flash when an
//     agent starts it; standard input and output still work through the agent's pipes.
//   - The request body also carries "t": the moment this process started (milliseconds since
//     1970). Status hooks run in the background and may arrive out of order; Xeni uses "t" to
//     ignore a late, older event.
//   - If XENI_AGENT_DEBUG=1, the raw payload and the result are appended to
//     %APPDATA%\Xeni\agent-debug.log (1 MB cap, rotated once to agent-debug.log.old).
//
// Build: see build.cmd (C# 5 compiler that ships with Windows; no SDK needed).

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Web.Script.Serialization;

internal static class XeniRelay
{
    const int MAX_STDIN_BYTES = 256 * 1024;
    const int CONNECT_TIMEOUT_MS = 300;
    const int STATUS_TOTAL_MS = 500;
    const long DEBUG_CAP_BYTES = 1024 * 1024;

    static bool debug;
    static string debugPath;

    static int Main(string[] args)
    {
        try
        {
            return Run(args);
        }
        catch
        {
            return 0;
        }
    }

    static int Run(string[] args)
    {
        // A runner that ignores "args", or a malformed hook line: do nothing, harmlessly.
        if (args == null || args.Length != 3) return 0;
        string agent = args[0], profileId = args[1], hook = args[2];
        if (!Safe(agent) || !Safe(profileId) || !Safe(hook)) return 0;
        bool permission = hook == "PermissionRequest";

        string appData = Environment.GetEnvironmentVariable("APPDATA");
        if (string.IsNullOrEmpty(appData)) return 0;
        string dir = Path.Combine(appData, "Xeni");
        debug = Environment.GetEnvironmentVariable("XENI_AGENT_DEBUG") == "1";
        debugPath = Path.Combine(dir, "agent-debug.log");

        bool oversize;
        string payload = ReadStdin(out oversize);
        if (payload == null) { Log(hook, null, "stdin unreadable"); return 0; }
        payload = payload.Trim();
        if (payload.Length < 2 || payload[0] != '{') { Log(hook, payload, "payload is not an object"); return 0; }

        int port; string token;
        if (!ReadHubFile(Path.Combine(dir, "agent-hub.json"), out port, out token)) { Log(hook, payload, "no hub file, or its Xeni is not running"); return 0; }

        // A payload over the limit is not forwarded (it could be megabytes), but Xeni is told that
        // the hook happened: hook name, session id and folder (read from the start of the
        // payload) and "oversize": true. Xeni treats an oversize Stop as done and an oversize
        // PermissionRequest as no decision.
        if (oversize)
        {
            string sid = FirstString(payload, "session_id", 256);
            string cwd = FirstString(payload, "cwd", 1000);
            payload = sid == null ? "{}" : "{\"session_id\":\"" + sid + "\"" + (cwd == null ? "" : ",\"cwd\":\"" + cwd + "\"") + "}";
        }

        // The payload comes first: if a repeated key ever appeared, the later fields win.
        long started = ProcessStartMs();
        string body = "{\"payload\":" + payload + (oversize ? ",\"oversize\":true" : "") + ",\"agent\":\"" + agent + "\",\"profileId\":\"" + profileId +
            "\",\"hook\":\"" + hook + "\",\"t\":" + started + "}";

        string stdout; int exitCode;
        int status = Post(port, token, body, permission, out stdout, out exitCode);
        if (permission && status == 200 && stdout != null)
        {
            Log(hook, payload, "200 exit " + exitCode + " stdout " + stdout);
            WriteStdout(stdout);
            return exitCode;
        }
        Log(hook, payload, "status " + status);
        return 0;
    }

    static bool Safe(string s)
    {
        if (string.IsNullOrEmpty(s) || s.Length > 64) return false;
        foreach (char c in s)
        {
            bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.';
            if (!ok) return false;
        }
        return true;
    }

    // The hook JSON, at most MAX_STDIN_BYTES of it; oversize = there was more (the rest is not read).
    static string ReadStdin(out bool oversize)
    {
        oversize = false;
        try
        {
            using (Stream input = Console.OpenStandardInput())
            using (MemoryStream all = new MemoryStream())
            {
                byte[] buffer = new byte[16384];
                int n;
                while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    all.Write(buffer, 0, n);
                    if (all.Length > MAX_STDIN_BYTES) { oversize = true; break; }
                }
                return new UTF8Encoding(false).GetString(all.ToArray());
            }
        }
        catch
        {
            return null;
        }
    }

    // The raw (still JSON-escaped) text of the first "key":"value" string in the start of a
    // payload, or null. Stops at the first unescaped quote, so it can be copied into JSON as is.
    static string FirstString(string json, string key, int max)
    {
        int at = json.IndexOf("\"" + key + "\"", StringComparison.Ordinal);
        if (at < 0) return null;
        int colon = json.IndexOf(':', at + key.Length + 2);
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.Length && json[i] == ' ') i++;
        if (i >= json.Length || json[i] != '"') return null;
        int start = ++i;
        while (i < json.Length && i - start <= max)
        {
            if (json[i] == '\\') { i += 2; continue; }
            if (json[i] == '"') return json.Substring(start, i - start);
            if (json[i] < 32) return null;
            i++;
        }
        return null;
    }

    // Is the Xeni that wrote agent-hub.json still running? A file left by a crash names a process
    // that is gone (or whose number another program now has), and its port may belong to
    // anything: nothing is sent there.
    static bool Alive(int pid)
    {
        try
        {
            using (Process p = Process.GetProcessById(pid)) return !p.HasExited;
        }
        catch
        {
            return false;
        }
    }

    // A tiny reader for the two fields of agent-hub.json (written by Xeni; no JSON library load).
    static bool ReadHubFile(string file, out int port, out string token)
    {
        port = 0; token = null;
        try
        {
            FileInfo info = new FileInfo(file);
            if (!info.Exists || info.Length > 4096) return false;
            string text = File.ReadAllText(file, Encoding.UTF8);
            int p = text.IndexOf("\"port\"", StringComparison.Ordinal);
            int t = text.IndexOf("\"token\"", StringComparison.Ordinal);
            if (p < 0 || t < 0) return false;
            p = text.IndexOf(':', p) + 1;
            while (p < text.Length && text[p] == ' ') p++;
            int q = p;
            while (q < text.Length && text[q] >= '0' && text[q] <= '9') q++;
            if (q == p || !int.TryParse(text.Substring(p, q - p), out port) || port < 1 || port > 65535) return false;
            t = text.IndexOf('"', text.IndexOf(':', t) + 1) + 1;
            int e = text.IndexOf('"', t);
            if (t <= 0 || e < 0 || e - t < 16 || e - t > 128) return false;
            token = text.Substring(t, e - t);
            foreach (char c in token)
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
            // The file's pid must be a running process (a stale file after a crash: no connection).
            int k = text.IndexOf("\"pid\"", StringComparison.Ordinal);
            if (k < 0) return false;
            k = text.IndexOf(':', k) + 1;
            while (k < text.Length && text[k] == ' ') k++;
            int m = k;
            while (m < text.Length && text[m] >= '0' && text[m] <= '9') m++;
            int pid;
            if (m == k || !int.TryParse(text.Substring(k, m - k), out pid)) return false;
            return Alive(pid);
        }
        catch
        {
            return false;
        }
    }

    static long ProcessStartMs()
    {
        DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        try
        {
            return (long)(Process.GetCurrentProcess().StartTime.ToUniversalTime() - epoch).TotalMilliseconds;
        }
        catch
        {
            return (long)(DateTime.UtcNow - epoch).TotalMilliseconds;
        }
    }

    // Returns the HTTP status (0 = no answer). For a 200 the body is read as { stdout, exitCode }.
    static int Post(int port, string token, string body, bool permission, out string stdout, out int exitCode)
    {
        stdout = null; exitCode = 0;
        Stopwatch clock = Stopwatch.StartNew();
        Socket socket = null;
        try
        {
            socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
            socket.NoDelay = true;
            IAsyncResult connecting = socket.BeginConnect(new IPEndPoint(IPAddress.Loopback, port), null, null);
            if (!connecting.AsyncWaitHandle.WaitOne(CONNECT_TIMEOUT_MS)) return 0;
            socket.EndConnect(connecting);

            byte[] content = new UTF8Encoding(false).GetBytes(body);
            string head = "POST /v1/hook HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Xeni-Token: " + token +
                "\r\nContent-Type: application/json\r\nContent-Length: " + content.Length + "\r\nConnection: close\r\n\r\n";
            byte[] headBytes = Encoding.ASCII.GetBytes(head);

            if (!permission)
            {
                int left = STATUS_TOTAL_MS - (int)clock.ElapsedMilliseconds;
                if (left < 50) return 0;
                socket.SendTimeout = left;
            }
            socket.Send(headBytes);
            socket.Send(content);

            MemoryStream response = new MemoryStream();
            byte[] buffer = new byte[8192];
            while (true)
            {
                if (!permission)
                {
                    int left = STATUS_TOTAL_MS - (int)clock.ElapsedMilliseconds;
                    if (left < 10) break;
                    socket.ReceiveTimeout = left;
                }
                int n;
                try { n = socket.Receive(buffer); }
                catch (SocketException) { break; }
                if (n <= 0) break;
                response.Write(buffer, 0, n);
                if (response.Length > 64 * 1024) break;
                if (Complete(response)) break;
            }
            return Parse(response.ToArray(), out stdout, out exitCode);
        }
        catch
        {
            return 0;
        }
        finally
        {
            try { if (socket != null) socket.Close(); } catch { }
        }
    }

    static int HeaderEnd(byte[] data, int length)
    {
        for (int i = 0; i + 3 < length; i++)
            if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10) return i + 4;
        return -1;
    }

    static int ContentLength(string head)
    {
        foreach (string line in head.Split('\n'))
        {
            string l = line.Trim();
            if (l.StartsWith("content-length:", StringComparison.OrdinalIgnoreCase))
            {
                int v;
                if (int.TryParse(l.Substring(15).Trim(), out v)) return v;
            }
        }
        return -1;
    }

    static bool Complete(MemoryStream response)
    {
        byte[] data = response.GetBuffer();
        int length = (int)response.Length;
        int end = HeaderEnd(data, length);
        if (end < 0) return false;
        int cl = ContentLength(Encoding.ASCII.GetString(data, 0, end));
        // 204 has no body: the headers are the whole answer.
        if (cl < 0) return Encoding.ASCII.GetString(data, 0, Math.Min(12, end)).Contains(" 204");
        return length - end >= cl;
    }

    static int Parse(byte[] data, out string stdout, out int exitCode)
    {
        stdout = null; exitCode = 0;
        int end = HeaderEnd(data, data.Length);
        if (end < 0) return 0;
        string head = Encoding.ASCII.GetString(data, 0, end);
        string[] parts = head.Split(' ');
        int status;
        if (parts.Length < 2 || !int.TryParse(parts[1], out status)) return 0;
        if (status != 200) return status;
        int cl = ContentLength(head);
        int available = data.Length - end;
        int count = cl >= 0 ? Math.Min(cl, available) : available;
        try
        {
            string json = new UTF8Encoding(false).GetString(data, end, count);
            Dictionary<string, object> map = new JavaScriptSerializer().DeserializeObject(json) as Dictionary<string, object>;
            if (map == null) return 0;
            object o;
            if (!map.TryGetValue("stdout", out o) || !(o is string)) return 0;
            stdout = (string)o;
            if (map.TryGetValue("exitCode", out o) && o is int) exitCode = (int)o;
            return 200;
        }
        catch
        {
            stdout = null;
            return 0;
        }
    }

    static void WriteStdout(string text)
    {
        try
        {
            byte[] bytes = new UTF8Encoding(false).GetBytes(text);
            using (Stream output = Console.OpenStandardOutput())
            {
                output.Write(bytes, 0, bytes.Length);
                output.Flush();
            }
        }
        catch { }
    }

    static void Log(string hook, string payload, string result)
    {
        if (!debug) return;
        try
        {
            FileInfo info = new FileInfo(debugPath);
            if (info.Exists && info.Length > DEBUG_CAP_BYTES)
            {
                string old = debugPath + ".old";
                if (File.Exists(old)) File.Delete(old);
                File.Move(debugPath, old);
            }
            string line = DateTime.UtcNow.ToString("o") + " " + hook + " " + (payload ?? "") + " => " + result + "\r\n";
            File.AppendAllText(debugPath, line, new UTF8Encoding(false));
        }
        catch { }
    }
}
