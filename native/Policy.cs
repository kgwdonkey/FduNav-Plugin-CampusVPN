using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;

sealed class Failure : Exception
{
    public Failure(string code) : base(code) {}
}

sealed class Command
{
    public string action { get; set; }
    public string id { get; set; }
    public string url { get; set; }
    public string[] allowedOrigins { get; set; }
    public string method { get; set; }
    public Dictionary<string,string> headers { get; set; }
    public string body { get; set; }
    public string requestId { get; set; }
    public int? timeoutMs { get; set; }

    public int Timeout(int max)
    {
        if (timeoutMs.HasValue && (timeoutMs < 1 || timeoutMs > max)) throw new Failure("INVALID");
        return timeoutMs ?? max;
    }
}

sealed class Policy
{
    const string Portal = "https://webvpn.fudan.edu.cn";
    const string Identity = "https://id.fudan.edu.cn";
    const string Legacy = "https://uis.fudan.edu.cn";
    const string Card = "https://ecard.fudan.edu.cn";
    const string ProxyLogin = "/login?cas_login=true";
    readonly HashSet<string> origins = new HashSet<string>();
    readonly string origin;
    static readonly Regex UnsafePath = new Regex(@"//|%(?:25|2f|5c|2e|00)|(?:^|/)\.{1,2}(?:/|$)", RegexOptions.IgnoreCase);
    static readonly Regex Tunnel = new Regex(@"^/(?:https?|wss?|connection)(?:[-/]|$)", RegexOptions.IgnoreCase);

    public static bool Identifier(string value)
    {
        return value != null && Regex.IsMatch(value, @"\A[a-zA-Z0-9._-]{1,64}\z");
    }

    static Uri Parse(string value)
    {
        Uri uri;
        if (String.IsNullOrEmpty(value) || value.Length > 8192 || Regex.IsMatch(value, @"[\s\\\p{Cc}]") ||
            !Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.UserInfo != "" ||
            UnsafePath.IsMatch(value.Split('?', '#')[0].Substring(value.IndexOf(':') + 1).TrimStart('/')) ||
            !value.StartsWith(uri.GetLeftPart(UriPartial.Authority) + "/", StringComparison.Ordinal)) return null;
#if LOCAL_TEST
        if (uri.Scheme != "http" || uri.Host != "127.0.0.1" || uri.IsDefaultPort) return null;
#else
        if (uri.Scheme != "https" || !uri.IsDefaultPort) return null;
#endif
        return uri;
    }

    static string Site(Uri uri)
    {
        return uri.GetLeftPart(UriPartial.Authority);
    }

    static string Service(Uri uri, out string path)
    {
        path = uri.AbsolutePath;
        if (Site(uri) != Portal || !Tunnel.IsMatch(path)) return Site(uri);
        foreach (var item in Sites.Routes)
        {
            if (!path.StartsWith(item.Key, StringComparison.Ordinal)) continue;
            path = path.Substring(item.Key.Length - 1);
            return item.Value;
        }
        return "";
    }

    static bool School(string name)
    {
        return Regex.IsMatch(name, @"^https://(?:fdjwgl|yzsfwapp|my|zlapp|ecard|yjsxk|mlibrary)\.fudan\.edu\.cn$");
    }

    static bool IsLogin(string site)
    {
        return site == Identity || site == Legacy;
    }

    static bool Landing(string path)
    {
        return Regex.IsMatch(path, @"^/(?:index(?:\.html)?|portal(?:/.*)?|vpn/index(?:\.html)?|welcome)?/?$", RegexOptions.IgnoreCase);
    }

    public Policy(Command input)
    {
        var uri = Parse(input.url);
        if (uri == null) throw new Failure("DENIED");
        origin = Site(uri);
#if !LOCAL_TEST
        if (origin != Portal && !School(origin)) throw new Failure("DENIED");
#endif
        if (input.allowedOrigins == null || input.allowedOrigins.Length > 3) throw new Failure("DENIED");
        foreach (string item in input.allowedOrigins)
        {
            if (item != origin && !IsLogin(item)) throw new Failure("DENIED");
            origins.Add(item);
        }
        if (!origins.Contains(origin)) throw new Failure("DENIED");
        Open(input, true);
    }

    public void Open(Command input, bool first)
    {
        var uri = Parse(input.url);
        if (uri == null || Site(uri) != origin || uri.Fragment != "") throw new Failure("DENIED");
        if (!first && input.allowedOrigins != null)
            foreach (var item in input.allowedOrigins) if (!origins.Contains(item)) throw new Failure("DENIED");
#if !LOCAL_TEST
        if (first && origin == Portal)
        {
            if (uri.PathAndQuery != ProxyLogin) throw new Failure("DENIED");
            return;
        }
        string path;
        var service = Service(uri, out path);
        if (!School(service) || !(Query(service, path, "GET") ||
            (service == "https://my.fudan.edu.cn" && path == "/") ||
            (service == "https://zlapp.fudan.edu.cn" && path == "/fudanbus/wap/default/lists") ||
            (service == "https://mlibrary.fudan.edu.cn" && path == "/api/common/h5/getspaceseat"))) throw new Failure("DENIED");
#endif
    }

    public bool Interactive(string url, string start)
    {
        var uri = Parse(url);
        if (uri == null || !origins.Contains(Site(uri))) return false;
        if (Site(uri) != Portal) return true;
        string path;
        var service = Service(uri, out path);
        if (service == Portal || IsLogin(service)) return true;
        return service != "" && service == Service(new Uri(start), out path);
    }

    public bool Returned(string start, string current, string target)
    {
        var source = Parse(current);
        var expected = Parse(target);
        if (source == null || expected == null || Site(source) != origin || Site(expected) != origin ||
            expected.Query != "" || expected.Fragment != "") return false;
        if (start == Portal + ProxyLogin) return expected.AbsolutePath == "/" && Landing(source.AbsolutePath);
        return new Uri(start).AbsolutePath == expected.AbsolutePath && source.AbsolutePath == expected.AbsolutePath;
    }

    static bool Query(string service, string path, string method)
    {
        if (method == "POST")
        {
            switch (service)
            {
                case "https://zlapp.fudan.edu.cn": return path == "/fudanbus/wap/default/lists";
                case "https://my.fudan.edu.cn": return path == "/data_tables/ykt_xszsqyydqk.json" || path == "/data_tables/bks_xx_cj.json";
                case Card: return path == "/epay/consume/query";
                case "https://mlibrary.fudan.edu.cn": return path == "/api/common/h5/getspaceseat";
                case "https://auth.fduhole.com": return path == "/api/login" || path == "/api/refresh";
                default: return false;
            }
        }
        switch (service)
        {
            case Portal: return Landing(path);
            case "https://fdjwgl.fudan.edu.cn":
                return Regex.IsMatch(path, @"^/student/for-std/(?:course-table(?:/semester/[0-9]{1,12}/print-data)?|grade/(?:sheet/(?:semester-index|info)/[0-9]+|my-gpa/(?:search-index/[0-9]+|search)))$");
            case "https://yjsxk.fudan.edu.cn": return path == "/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do";
            case "https://yzsfwapp.fudan.edu.cn": return path == "/gsapp/sys/wdcjapp/*default/index.do" || path == "/gsapp/sys/wdcjapp/modules/xscjcx/jdjscjcx.do";
            case "https://zlapp.fudan.edu.cn": return path == "/fudanelec/wap/default/info";
            case "https://my.fudan.edu.cn": return path == "/simple_list/stqk";
            case Card: return path == "/epay" || path == "/epay/" || path == "/epay/consume/index" || path == "/epay/myepay/index";
            case "http://10.64.130.6": return path == "/" || path == "/daystatus.asp";
            case "https://forum.fduhole.com": return Regex.IsMatch(path, @"^/api/(?:floors/search|holes(?:/[1-9][0-9]{0,18}(?:/floors)?)?)$");
            case "https://danke.fduhole.com": return Regex.IsMatch(path, @"^/api/(?:v3/course_groups/(?:search|[1-9][0-9]{0,18})|courses/[A-Za-z0-9_-]{1,64}/reviews)$");
            case "https://image.fduhole.com": return path.Length > 1;
            default: return false;
        }
    }

    public string Fetch(Command input)
    {
        var uri = Parse(input.url);
        input.method = input.method ?? "GET";
        if (uri == null || Site(uri) != origin || uri.Fragment != "" ||
            !(input.method == "GET" || input.method == "POST") ||
            (input.method == "GET" && input.body != null)) throw new Failure("DENIED");
        if (input.body != null && Encoding.UTF8.GetByteCount(input.body) > 128 * 1024) throw new Failure("TOO_LARGE");
        string path;
        var site = Service(uri, out path);
#if !LOCAL_TEST
        if (!Query(site, path, input.method) || input.method == "POST" && uri.Query != "") throw new Failure("DENIED");
#endif
        var names = new HashSet<string>();
        string source = "";
        if (input.headers != null) foreach (var item in input.headers)
        {
            var key = item.Key.ToLowerInvariant();
            var value = item.Value;
            if (!names.Add(key) || value == null || value.Length > 8192 || Regex.IsMatch(value, @"[^\x20-\x7e]")) throw new Failure("DENIED");
            bool allowed;
            switch (key)
            {
                case "accept": allowed = true; break;
                case "content-type":
                    allowed = input.method == "POST" && Regex.IsMatch(value, @"^application/(json|x-www-form-urlencoded)(?:; *charset=utf-8)?$", RegexOptions.IgnoreCase);
                    break;
                case "x-requested-with": allowed = value == "XMLHttpRequest"; break;
                case "authorization":
#if LOCAL_TEST
                    allowed = value == "Bearer fixture";
#else
                    allowed = site.EndsWith(".fduhole.com", StringComparison.Ordinal);
#endif
                    break;
                case "referer":
                    string refPath;
                    var referer = Parse(value);
                    allowed = referer != null && Site(referer) == origin && site == Card && Service(referer, out refPath) == Card &&
                        refPath == "/epay/consume/index" && referer.Query == "" && referer.Fragment == "";
                    break;
                default: allowed = false; break;
            }
            if (!allowed) throw new Failure("DENIED");
            if (key == "referer") source = value;
        }
        return source;
    }
}
