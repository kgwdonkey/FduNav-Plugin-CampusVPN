using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

sealed class Session
{
    const int MaxBody = 8 * 1024 * 1024;
    const int MaxEncoded = (MaxBody + 2) / 3 * 4;
    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 12 * 1024 * 1024, RecursionLimit = 8 };
    readonly StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    readonly Form keeper = new Form { ShowInTaskbar = false };
    readonly string directory = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "CampusSession-" + Guid.NewGuid().ToString("N")));
    bool created;
    readonly Dictionary<string, CancellationTokenSource> jobs = new Dictionary<string, CancellationTokenSource>();
    readonly TaskCompletionSource<bool> stopped = Pending<bool>();
    CoreWebView2Environment environment;
    Policy policy;
    Login login;
    bool ready, opening, waiting, closing;
    int pending;

    static TaskCompletionSource<T> Pending<T>()
    {
        return new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    [STAThread]
    static void Main()
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var app = new Session();
        Application.ThreadException += (s, e) => app.Stop();
        var handle = app.keeper.Handle;
        new Thread(app.Read) { IsBackground = true }.Start();
        Application.Run();
    }

    void Read()
    {
        try
        {
            using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
            {
                for (;;)
                {
                    string line = input.ReadLine();
                    if (line == null || line.Length > 256 * 1024 || Interlocked.Increment(ref pending) > 24) break;
                    keeper.BeginInvoke(new Action<string>(Run), line);
                }
            }
        }
        catch {}
        if (!keeper.IsDisposed) keeper.BeginInvoke(new Action(Stop));
    }

    void Reply(object result)
    {
        try { output.WriteLine(json.Serialize(result)); }
        catch { Stop(); }
    }

    async void Run(string line)
    {
        if (closing) return;
        string id = "";
        try
        {
            Command cmd;
            try { cmd = json.Deserialize<Command>(line); }
            catch { throw new Failure("INVALID"); }
            if (cmd == null || !Policy.Identifier(cmd.id)) throw new Failure("INVALID");
            id = cmd.id;
            var key = cmd.requestId ?? id;
            if (!Policy.Identifier(key)) throw new Failure("INVALID");
            object data = null;
            switch (cmd.action)
            {
                case "open":
                    if (opening || waiting || login != null || jobs.Count != 0) throw new Failure("BUSY");
                    opening = true;
                    try
                    {
                        if (policy == null) policy = new Policy(cmd);
                        else policy.Open(cmd, !ready);
                        if (environment == null) await Initialize();
                        if (closing) return;
                        login = new Login(this, cmd.url);
                        await login.Open(!ready);
                    }
                    catch
                    {
                        ResetLogin();
                        throw;
                    }
                    finally { opening = false; }
                    break;
                case "wait":
                    if (opening || waiting) throw new Failure("BUSY");
                    if (login == null) throw new Failure("CLOSED");
                    waiting = true;
                    try
                    {
                        await login.Wait(cmd.url, cmd.Timeout(240000));
                        ready = true;
                    }
                    finally
                    {
                        waiting = false;
                        ResetLogin();
                    }
                    break;
                case "fetch":
                    if (!ready) throw new Failure("CLOSED");
                    if (opening || login != null || jobs.Count >= 4 || jobs.ContainsKey(key)) throw new Failure("BUSY");
                    var referer = policy.Fetch(cmd);
                    var timeout = cmd.timeoutMs == null ? 20000 : cmd.Timeout(60000);
                    var cancel = new CancellationTokenSource();
                    jobs.Add(key, cancel);
                    try { data = await Fetch(cmd, referer, timeout, cancel.Token); }
                    finally
                    {
                        jobs.Remove(key);
                        cancel.Dispose();
                    }
                    break;
                case "abort":
                    CancellationTokenSource job;
                    if (jobs.TryGetValue(key, out job)) job.Cancel();
                    break;
                case "close":
                    Reply(new { id, ok = true });
                    Stop();
                    return;
                default: throw new Failure("INVALID");
            }
            if (!closing) Reply(new { id, ok = true, data });
        }
        catch (Exception ex)
        {
            if (!closing) Reply(new { id, ok = false, error = ex is Failure ? ex.Message : environment == null ? "RUNTIME" : "NETWORK" });
        }
        finally { Interlocked.Decrement(ref pending); }
    }

    async Task Initialize()
    {
        foreach (string name in Environment.GetEnvironmentVariables().Keys)
            if (name.StartsWith("WEBVIEW2_", StringComparison.OrdinalIgnoreCase)) Environment.SetEnvironmentVariable(name, null);
        var options = new CoreWebView2EnvironmentOptions {
            AllowSingleSignOnUsingOSPrimaryAccount = false,
            ExclusiveUserDataFolderAccess = true,
            AreBrowserExtensionsEnabled = false
        };
        if (Directory.Exists(directory) || File.Exists(directory)) throw new Failure("RUNTIME");
        Directory.CreateDirectory(directory);
        if (IsLink(directory)) throw new Failure("RUNTIME");
        created = true;
        environment = await CoreWebView2Environment.CreateAsync(null, directory, options);
        if (!String.Equals(Path.GetFullPath(environment.UserDataFolder).TrimEnd('\\'), Path.GetFullPath(directory),
            StringComparison.OrdinalIgnoreCase)) throw new Failure("RUNTIME");
        environment.BrowserProcessExited += (s, e) => stopped.TrySetResult(true);
        await View(keeper, false);
    }

    async Task<CoreWebView2> View(Form owner, bool interactive)
    {
        if (closing) throw new Failure("CLOSED");
        var view = new WebView2 { Dock = DockStyle.Fill };
        owner.Controls.Add(view);
        var handle = view.Handle;
        var options = environment.CreateCoreWebView2ControllerOptions();
        options.IsInPrivateModeEnabled = true;
        options.ProfileName = "CampusSession";
        await view.EnsureCoreWebView2Async(environment, options);
        if (closing || owner.IsDisposed) throw new Failure("CLOSED");
        var core = view.CoreWebView2;
        if (!core.Profile.IsInPrivateModeEnabled) throw new Failure("RUNTIME");
        core.Profile.IsPasswordAutosaveEnabled = false;
        core.Profile.IsGeneralAutofillEnabled = false;
        var settings = core.Settings;
        settings.IsScriptEnabled = interactive;
        settings.AreHostObjectsAllowed = false;
        settings.IsWebMessageEnabled = false;
        settings.AreDevToolsEnabled = false;
        settings.AreBrowserAcceleratorKeysEnabled = false;
        settings.AreDefaultContextMenusEnabled = false;
        settings.AreDefaultScriptDialogsEnabled = false;
        settings.IsBuiltInErrorPageEnabled = false;
        core.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NewWindowRequested += (s, e) => e.Handled = true;
        core.DownloadStarting += (s, e) => e.Cancel = true;
        core.ServerCertificateErrorDetected += (s, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        core.BasicAuthenticationRequested += (s, e) => e.Cancel = true;
        core.ClientCertificateRequested += (s, e) => e.Cancel = true;
        core.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
        return core;
    }

    void Block(CoreWebView2 core, Func<CoreWebView2WebResourceRequestedEventArgs,bool> permitted)
    {
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (s, e) =>
        {
            if (!permitted(e))
                e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "Content-Length: 0\r\n");
        };
    }

    sealed class Login
    {
        readonly Session session;
        readonly string initial;
        readonly TaskCompletionSource<string> finished = Pending<string>();
        Form window;
        string landed, target;

        public Login(Session session, string url)
        {
            this.session = session;
            initial = url;
        }

        public void Dispose()
        {
            finished.TrySetResult("CANCELLED");
            var form = window;
            window = null;
            if (form == null || form.IsDisposed) return;
            try
            {
                if (form.Controls.Count != 0) ((WebView2)form.Controls[0]).CoreWebView2.Stop();
            }
            catch {}
            form.Dispose();
        }

        static bool Transient(CoreWebView2WebErrorStatus status)
        {
            switch (status)
            {
                case CoreWebView2WebErrorStatus.ServerUnreachable:
                case CoreWebView2WebErrorStatus.Timeout:
                case CoreWebView2WebErrorStatus.ConnectionAborted:
                case CoreWebView2WebErrorStatus.ConnectionReset:
                case CoreWebView2WebErrorStatus.Disconnected:
                case CoreWebView2WebErrorStatus.CannotConnect:
                case CoreWebView2WebErrorStatus.HostNameNotResolved:
                    return true;
                default: return false;
            }
        }

        public async Task Open(bool retry)
        {
            for (;;)
            {
                var result = await Navigate();
                if (result == null) return;
                if (!retry || session.closing || finished.Task.IsCompleted || (result != "NETWORK" && result != "TIMEOUT"))
                    throw new Failure(result);
                retry = false;
                var previous = window;
                window = null;
                previous.Dispose();
            }
        }

        async Task<string> Navigate()
        {
            var start = Pending<string>();
            var form = window = new Form {
                Text = "复旦大学 · 统一身份认证", ClientSize = new Size(980, 760), StartPosition = FormStartPosition.CenterScreen
            };
            var core = await session.View(form, true);
            Func<string,bool> allowed = url => session.policy.Interactive(url, initial);
            session.Block(core, e => allowed(e.Request.Uri));
            form.FormClosed += (s, e) =>
            {
                if (window == form) finished.TrySetResult("CANCELLED");
            };
            core.WindowCloseRequested += (s, e) => finished.TrySetResult("CANCELLED");
            core.FrameNavigationStarting += (s, e) => e.Cancel = !allowed(e.Uri);
            core.NavigationStarting += (s, e) =>
            {
                if (form != window) { e.Cancel = true; return; }
                landed = null;
                if (allowed(e.Uri)) return;
                e.Cancel = true;
                finished.TrySetResult("DENIED");
            };
            core.ContentLoading += (s, e) =>
            {
                if (window != form || e.IsErrorPage || !allowed(core.Source) || !start.TrySetResult(null)) return;
#if !LOCAL_TEST
                form.Show();
#endif
            };
            core.NavigationCompleted += (s, e) =>
            {
                if (window != form || session.closing) return;
                if (!e.IsSuccess)
                {
                    if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                    if (!start.Task.IsCompleted && Transient(e.WebErrorStatus)) start.TrySetResult("NETWORK");
                    else finished.TrySetResult("NETWORK");
                    return;
                }
                if (e.HttpStatusCode < 200 || e.HttpStatusCode >= 300 || !allowed(core.Source))
                {
                    finished.TrySetResult("NETWORK");
                    return;
                }
                landed = core.Source;
                Check();
            };
            core.Navigate(initial);
            var done = await Task.WhenAny(start.Task, finished.Task, Task.Delay(10000));
            if (done == finished.Task) throw new Failure(await finished.Task);
            return done == start.Task ? await start.Task : "TIMEOUT";
        }

        void Check()
        {
            if (target != null && landed != null && session.policy.Returned(initial, landed, target))
                finished.TrySetResult(null);
        }

        public async Task Wait(string url, int timeout)
        {
            target = url;
            Check();
            if (await Task.WhenAny(finished.Task, Task.Delay(timeout)) != finished.Task) throw new Failure("TIMEOUT");
            var error = await finished.Task;
            if (error != null) throw new Failure(error);
        }
    }

    static object Response(string[] fields)
    {
        if (fields.Length == 2 && fields[1] == "redirect") return new { status = 0, headers = new object(), body = "", redirected = true };
        if (fields.Length == 2 && fields[1] == "large") throw new Failure("TOO_LARGE");
        int status;
        if (fields.Length != 5 || fields[1] != "response" || fields[2].Length != 3 ||
            !Int32.TryParse(fields[2], out status) || status < 200 || status > 599) throw new Failure("NETWORK");
        string type = fields[3], body = fields[4];
        if (type.Length > 1024 || body.Length > MaxEncoded) throw new Failure("TOO_LARGE");
        foreach (char c in type) if (c < 32 || c > 126) throw new Failure("NETWORK");
        if (body.Length % 4 != 0 || body.IndexOfAny(new[] {' ', '\t', '\r', '\n'}) >= 0) throw new Failure("NETWORK");
        if (Convert.FromBase64String(body).Length > MaxBody) throw new Failure("TOO_LARGE");
        var headers = new Dictionary<string,string>();
        if (type.Length != 0) headers["content-type"] = type;
        return new {status, headers, body};
    }

    async Task<object> Fetch(Command cmd, string referer, int timeout, CancellationToken token)
    {
        var complete = Pending<object>();
        var nonce = Guid.NewGuid().ToString("N");
        var address = new Uri(cmd.url).GetLeftPart(UriPartial.Authority) + "/.campus-session-" + Guid.NewGuid().ToString("N");
        string html = "<!doctype html><link rel='icon' href='data:,'><script nonce='" + nonce + "'>" +
            "const nonce='" + nonce + "', limit=" + MaxBody + @";
            const bridge = window.chrome.webview
            const send = value => bridge.postMessage(nonce + '\n' + value)
            bridge.addEventListener('message', async ({data}) => {
                if (data.nonce !== nonce) return
                try {
                    const result = await fetch(data.url, {
                        method:data.method, headers:data.headers, body:data.body, credentials:'same-origin',
                        redirect:'manual', mode:'same-origin', referrer:data.referrer,
                        referrerPolicy:'same-origin', cache:'no-store'
                    })
                    if (result.type === 'opaqueredirect') return send('redirect')
                    if (result.type !== 'basic' || result.redirected) return send('failed')
                    const type = result.headers.get('content-type') || ''
                    if (type.length > 1024) return send('large')
                    let bytes = ''
                    const reader = result.body?.getReader()
                    if (reader) for (;;) {
                        const {done, value} = await reader.read()
                        if (done) break
                        if (value.length > limit - bytes.length) {
                            void reader.cancel()
                            return send('large')
                        }
                        for (let i = 0; i < value.length; i += 16384)
                            bytes += String.fromCharCode(...value.subarray(i, i + 16384))
                    }
                    send('response\n' + result.status + '\n' + type + '\n' + btoa(bytes))
                } catch {send('failed')}
            }, {once:true})
            send('ready')
        </script>";
        using (var page = new Form { ShowInTaskbar = false })
        using (var source = new MemoryStream(Encoding.UTF8.GetBytes(html)))
        using (var deadline = new CancellationTokenSource(timeout))
        using (deadline.Token.Register(() => complete.TrySetException(new Failure("TIMEOUT"))))
        using (token.Register(() => complete.TrySetException(new Failure("CANCELLED"))))
        {
            var init = View(page, true);
            if (await Task.WhenAny(init, complete.Task) != init) return await complete.Task;
            var core = await init;
            if (complete.Task.IsCompleted) return await complete.Task;
            core.Settings.IsWebMessageEnabled = true;
            bool sent = false, supplied = false, started = false;
            Block(core, e =>
            {
                if (!supplied && e.ResourceContext == CoreWebView2WebResourceContext.Document && e.Request.Uri == address)
                {
                    supplied = true;
                    e.Response = environment.CreateWebResourceResponse(source, 200, "OK",
                        "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none';" +
                        " connect-src 'self'; script-src 'nonce-" + nonce + "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n");
                    return true;
                }
                if (!started || sent || complete.Task.IsCompleted || e.Request.Method != cmd.method || e.Request.Uri != cmd.url) return false;
                sent = true;
                return true;
            });
            core.FrameNavigationStarting += (s, e) => e.Cancel = true;
            core.NavigationStarting += (s, e) => e.Cancel = supplied || e.IsRedirected || e.Uri != address;
            core.WebMessageReceived += (s, e) =>
            {
                if (complete.Task.IsCompleted || !supplied || e.Source != address || core.Source != address) return;
                try
                {
                    string message = e.TryGetWebMessageAsString();
                    if (message.Length > MaxEncoded + 1152) throw new Failure("TOO_LARGE");
                    var fields = message.Split(new[] {'\n'}, 5);
                    if (fields.Length < 2 || fields[0] != nonce) throw new Failure("DENIED");
                    if (!started && fields.Length == 2 && fields[1] == "ready")
                    {
                        started = true;
                        var headers = new Dictionary<string,string>();
                        if (cmd.headers != null) foreach (var item in cmd.headers)
                            if (!item.Key.Equals("referer", StringComparison.OrdinalIgnoreCase)) headers.Add(item.Key, item.Value);
                        core.PostWebMessageAsJson(json.Serialize(new { nonce, cmd.url, cmd.method, headers, cmd.body, referrer = referer }));
                    }
                    else if (sent) complete.TrySetResult(Response(fields));
                    else complete.TrySetException(new Failure("NETWORK"));
                }
                catch (Exception ex) { complete.TrySetException(ex is Failure ? ex : new Failure("NETWORK")); }
            };
            core.NavigationCompleted += (s, e) =>
            {
                if (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && e.HttpStatusCode == 0)
                    complete.TrySetException(new Failure("NETWORK"));
            };
            core.Navigate(address);
            return await complete.Task;
        }
    }

    void ResetLogin()
    {
        if (login != null) login.Dispose();
        login = null;
    }

    static bool IsLink(string path)
    {
        return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
    }

    static bool SafeTree(string folder)
    {
        if (IsLink(folder)) return false;
        foreach (string entry in Directory.EnumerateFileSystemEntries(folder))
        {
            if (IsLink(entry) || (Directory.Exists(entry) && !SafeTree(entry))) return false;
        }
        return true;
    }

    async void Stop()
    {
        if (closing) return;
        closing = true;
        ResetLogin();
        foreach (var item in jobs.Values) item.Cancel();
        try
        {
            if (keeper.Controls.Count != 0)
            {
                var browser = ((WebView2)keeper.Controls[0]).CoreWebView2;
                if (browser != null && browser.Profile.IsInPrivateModeEnabled)
                    await Task.WhenAny(browser.Profile.ClearBrowsingDataAsync(), Task.Delay(800));
            }
        }
        catch {}
        keeper.Dispose();
        await Task.Yield();
        GC.Collect();
        GC.WaitForPendingFinalizers();
        if (environment != null) await Task.WhenAny(stopped.Task, Task.Delay(3500));
        for (int attempt = 0; attempt < 12; attempt++)
        {
            try
            {
                if (created && Directory.Exists(directory) && SafeTree(directory))
                    Directory.Delete(directory, true);
                break;
            }
            catch (IOException) {}
            catch (UnauthorizedAccessException) {}
            await Task.Delay(150);
        }
        Application.ExitThread();
    }
}
