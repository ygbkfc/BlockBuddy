using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Media.Media3D;
using System.Windows.Threading;
using Microsoft.Win32;

[assembly: AssemblyTitle("BlockBuddy 方块伙伴")]
[assembly: AssemblyDescription("Minecraft AI 陪玩机器人，Blockbox 家族")]
[assembly: AssemblyCompany("小乂656")]
[assembly: AssemblyProduct("BlockBuddy 方块伙伴")]
[assembly: AssemblyCopyright("Copyright © 2026 小乂656 (guibin)")]
[assembly: AssemblyTrademark("BlockBuddy")]
[assembly: AssemblyVersion("1.3.0.0")]
[assembly: AssemblyFileVersion("1.3.0.0")]

namespace BlockBuddy
{
    public class App : Application
    {
        [STAThread]
        public static void Main(string[] args)
        {
            // 必须软件渲染: 本机显卡驱动下硬件加速整个窗口白屏(离屏正常, 2026-12-17 真机实证);
            // 人物用 WPF 内置 Media3D (Viewport3D) 保留模式渲染, 软件光栅下同样走这条管线
            RenderOptions.ProcessRenderMode = RenderMode.SoftwareOnly;
            try
            {
                App app = new App();
                MainWin win = new MainWin(args);
                app.Run(win.Win);
            }
            catch (Exception ex)
            {
                try { File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "crash.log"), ex.ToString()); } catch { }
                throw;
            }
        }
    }

    public class MainWin
    {
        Window win;
        string appDir, settingsFile, skinDir, runtimeDir, logFile, cmdFile;
        Dictionary<string, object> settings;
        Process botProc, viaProc;
        DateTime stoppedAtUtc = DateTime.MinValue; // 手动停止后旧心跳90秒内不冒充运行中
        double yaw = 0.5, pitch = 0.12, camDist = 58, yawTarget = double.NaN;
        double squash = 0, squashVel = 0, dragDist = 0; bool capeOn = false;
        string animMode = "idle";
        bool dragging; Point lastMouse;
        string curSkin = "卫衣少年.png";
        DispatcherTimer statusTimer;
        bool updatingVersions = false;
        string latestOfficialVersion = "";

        T F<T>(string name) where T : class { return win.FindName(name) as T; }

        string startPage = "", shotPath = "", skinArg = "", themeArg = "";
        public MainWin(string[] args)
        {
            foreach (string a in args)
            {
                if (a.StartsWith("--page=")) startPage = a.Substring(7);
                if (a.StartsWith("--memcat=")) memCat = a.Substring(9);
                if (a.StartsWith("--shot=")) shotPath = a.Substring(7);
                if (a.StartsWith("--skin=")) skinArg = a.Substring(7);
                if (a.StartsWith("--theme=")) themeArg = a.Substring(8);
                if (a == "--front") { yaw = 0; pitch = 0.05; }
                if (a == "--cape") capeOn = true;
                if (a == "--bottom") { yaw = 0.4; pitch = -0.85; }
            }
            appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            // exe 放在软件根目录时 settings/skins/runtime 就在旁边
            settingsFile = Path.Combine(appDir, "settings.json");
            skinDir = Path.Combine(appDir, "skins");
            runtimeDir = Path.Combine(appDir, "runtime");
            Directory.CreateDirectory(skinDir); Directory.CreateDirectory(runtimeDir);
            logFile = Path.Combine(runtimeDir, "bot.log");
            cmdFile = Path.Combine(runtimeDir, "commands.txt");
            LoadSettings();
            if (themeArg != "") settings["theme"] = themeArg; // 验收截图指定主题, 本身不落盘

            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("MainWindow.xaml"))
            {
                win = (Window)XamlReader.Load(s);
            }
            try
            {
                using (Stream ls = Assembly.GetExecutingAssembly().GetManifestResourceStream("blockbuddy.png"))
                {
                    if (ls != null)
                    {
                        BitmapImage logo = new BitmapImage();
                        logo.BeginInit(); logo.CacheOption = BitmapCacheOption.OnLoad;
                        logo.StreamSource = ls; logo.EndInit(); logo.Freeze();
                        F<Image>("LogoImg").Source = logo;
                    }
                }
            }
            catch { }
            ApplyTheme();
            WireUi();
            if (Array.IndexOf(args, "--memtest") >= 0) { MemSelfTest(); return; }
            if (capeOn) F<CheckBox>("ChkCape").IsChecked = true;
            Build3D();
            FillUi();
            LoadVersionCache();
            RefreshVersions(false);
            LoadSkin(curSkin);
            RefreshSkinList();
            statusTimer = new DispatcherTimer();
            statusTimer.Interval = TimeSpan.FromSeconds(3);
            statusTimer.Tick += delegate { RefreshStatus(); };
            statusTimer.Start();
            RefreshStatus();
            // 入场动画: 窗口淡入上浮 (启动器质感)
            win.Opacity = 0;
            win.Loaded += delegate
            {
                if (SystemParameters.ClientAreaAnimation)
                {
                    DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(200));
                    win.BeginAnimation(Window.OpacityProperty, fade);
                }
                else win.Opacity = 1;
                if (shotPath != "")
                {
                    DispatcherTimer t = new DispatcherTimer();
                    t.Interval = TimeSpan.FromMilliseconds(2500);
                    bool shotOpened = false;
                    t.Tick += delegate
                    {
                        // 验收用: --open-version 先展开游戏版本下拉, 下一拍再截图合成
                        if (!shotOpened && Array.IndexOf(args, "--open-version") >= 0)
                        {
                            shotOpened = true;
                            F<ComboBox>("CmbVersion").IsDropDownOpen = true;
                            t.Interval = TimeSpan.FromMilliseconds(900);
                            return;
                        }
                        t.Stop();
                        try
                        {
                            int w = (int)win.ActualWidth, h = (int)win.ActualHeight;
                            RenderTargetBitmap rtb = new RenderTargetBitmap(w, h, 96, 96, PixelFormats.Pbgra32);
                            rtb.Render(win);
                            if (shotOpened)
                            {
                                ComboBox cmb = F<ComboBox>("CmbVersion");
                                System.Windows.Controls.Primitives.Popup pop =
                                    cmb.Template.FindName("PART_Popup", cmb) as System.Windows.Controls.Primitives.Popup;
                                if (pop != null && pop.Child != null)
                                {
                                    FrameworkElement child = (FrameworkElement)pop.Child;
                                    child.UpdateLayout();
                                    RenderTargetBitmap prtb = new RenderTargetBitmap(
                                        Math.Max(1, (int)child.ActualWidth), Math.Max(1, (int)child.ActualHeight),
                                        96, 96, PixelFormats.Pbgra32);
                                    prtb.Render(child);
                                    Point pos = cmb.TranslatePoint(new Point(0, cmb.ActualHeight), win);
                                    DrawingVisual dv = new DrawingVisual();
                                    using (DrawingContext dc = dv.RenderOpen())
                                    {
                                        dc.DrawImage(rtb, new Rect(0, 0, w, h));
                                        dc.DrawImage(prtb, new Rect(pos.X, pos.Y, child.ActualWidth, child.ActualHeight));
                                    }
                                    RenderTargetBitmap comp = new RenderTargetBitmap(w, h, 96, 96, PixelFormats.Pbgra32);
                                    comp.Render(dv);
                                    rtb = comp;
                                }
                            }
                            using (FileStream fs = new FileStream(shotPath, FileMode.Create))
                            {
                                PngBitmapEncoder enc = new PngBitmapEncoder();
                                enc.Frames.Add(BitmapFrame.Create(rtb));
                                enc.Save(fs);
                            }
                        }
                        catch (Exception ex)
                        {
                            try { File.WriteAllText(shotPath + ".log", ex.ToString()); } catch { }
                        }
                        try
                        {
                            File.WriteAllText(Path.Combine(appDir, "shot-diag.txt"),
                                "skin=" + curSkin + " quads=" + skinQuads.Count +
                                " frameMs=" + frameMsAvg.ToString("0.00") +
                                " yaw=" + yaw + " pitch=" + pitch + " camDist=" + camDist);
                        }
                        catch { }
                        Application.Current.Shutdown();
                    };
                    t.Start();
                }
            };
        }

        public Window Win { get { return win; } }

        // ---------- 设置 ----------
        Dictionary<string, object> Defaults()
        {
            Dictionary<string, object> b = new Dictionary<string, object>();
            b["chatFrequency"] = 5;
            b["buildHouse"] = false; b["homeX"] = ""; b["homeZ"] = "";
            b["markX"] = ""; b["markZ"] = ""; // 标记点由用户自己填, 默认留空 b["followDistance"] = 2; b["autoSurvival"] = true;
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["serverHost"] = ""; d["serverPort"] = 25565; d["serverVersion"] = "26.4";
            d["useViaProxy"] = true; d["viaProxyPort"] = 25568; d["botName"] = "BlockBuddy"; d["ownerName"] = "";
            d["coreDir"] = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "core"); // 发布包自带 bot 核心
            d["aiEnabled"] = false; d["aiBaseUrl"] = "https://api.openai.com/v1"; d["aiApiKey"] = "";
            d["aiModel"] = "gpt-4o-mini"; d["personality"] = "playful"; d["role"] = "default"; d["personalityCustom"] = "";
            d["behavior"] = b; d["skin"] = "卫衣少年.png"; d["theme"] = "system";
            return d;
        }
        void LoadSettings()
        {
            settings = Defaults();
            try
            {
                // 主文件损坏自动退 .bak 恢复(与 server.js 同一份规则), 都坏才用默认值
                string loadFile = settingsFile;
                if (File.Exists(settingsFile))
                {
                    try { new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(settingsFile, Encoding.UTF8)); }
                    catch { if (File.Exists(settingsFile + ".bak")) loadFile = settingsFile + ".bak"; }
                }
                if (File.Exists(loadFile))
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> raw = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(loadFile, Encoding.UTF8));
                    foreach (KeyValuePair<string, object> kv in raw)
                    {
                        if (kv.Key == "behavior" && kv.Value is Dictionary<string, object>)
                        {
                            Dictionary<string, object> b = (Dictionary<string, object>)settings["behavior"];
                            foreach (KeyValuePair<string, object> bk in (Dictionary<string, object>)kv.Value) b[bk.Key] = bk.Value;
                        }
                        else settings[kv.Key] = kv.Value;
                    }
                }
            }
            catch { }
            // 旧版默认机器人名 Muse 迁移为软件名 BlockBuddy, 其他自定义名不动
            if (S("botName") == "" || string.Equals(S("botName"), "Muse", StringComparison.OrdinalIgnoreCase))
                settings["botName"] = "BlockBuddy";
            curSkin = skinArg != "" ? skinArg : S("skin");
            if (curSkin == "" || !File.Exists(Path.Combine(skinDir, curSkin))) curSkin = "卫衣少年.png";
        }
        string S(string k) { object v; return settings.TryGetValue(k, out v) && v != null ? v.ToString() : ""; }
        bool B(string k) { object v; return settings.TryGetValue(k, out v) && v is bool && (bool)v; }
        Dictionary<string, object> Beh() { return (Dictionary<string, object>)settings["behavior"]; }
        string BS(string k) { object v; return Beh().TryGetValue(k, out v) && v != null ? v.ToString() : ""; }
        bool BB(string k) { object v; return Beh().TryGetValue(k, out v) && v is bool && (bool)v; }
        const string KeyMask = "••••••••••••••••"; // 已保存掩码: 显示圆点让玩家看出已连接; CleanKey 会去掉圆点, 保存时变空不覆盖真密钥
        string CleanKey(string k)
        {
            if (k == null) return "";
            k = k.Trim().Trim('"', '\'', '“', '”');
            k = Regex.Replace(k, @"[\s\u0000-\u001F\u007F\u200B-\u200D\uFEFF•·]", "");
            return k;
        }
        int ToInt(string s, int def) { int n; return int.TryParse((s ?? "").Trim(), out n) ? n : def; }

        // 机器人直连支持的版本 (Mineflayer testedVersions, 最高 26.1); 其余版本靠 ViaProxy 翻译 (支持到 26.4)
        static readonly string[] DirectVersions = { "1.8.8","1.9.4","1.10.2","1.11.2","1.12.2","1.13.2","1.14.4","1.15.2","1.16.5","1.17.1","1.18.2","1.19","1.19.2","1.19.3","1.19.4","1.20.1","1.20.2","1.20.4","1.20.6","1.21.1","1.21.3","1.21.4","1.21.5","1.21.6","1.21.8","1.21.9","1.21.11","26.1" };
        static bool NeedsVia(string v) { return Array.IndexOf(DirectVersions, (v ?? "").Trim()) < 0; }
        static int[] VerParts(string v)
        {
            string[] ps = (v ?? "").Trim().Split('.'); int[] r = new int[3];
            for (int i = 0; i < ps.Length && i < 3; i++) int.TryParse(ps[i], out r[i]);
            return r;
        }
        static bool NewerThan(string v, string limit)
        {
            int[] a = VerParts(v), b = VerParts(limit);
            for (int i = 0; i < 3; i++) { if (a[i] != b[i]) return a[i] > b[i]; }
            return false;
        }
        void UpdateVersionHint(bool autoEnableVia)
        {
            string v = F<ComboBox>("CmbVersion").Text.Trim();
            if (v == "") v = "26.4";
            CheckBox chk = F<CheckBox>("ChkVia");
            if (NeedsVia(v) && autoEnableVia) chk.IsChecked = true;
            string hint;
            if (!NeedsVia(v))
                hint = v + " 机器人能直接进，不用翻译工具（开了也能进，多绕一层）。";
            else if (NewerThan(v, "26.4"))
                hint = v + " 是官方新版，翻译工具目前支持到 26.4，这个版本可能进不去，技能兼容性也待验证，不假装全支持。";
            else if (NewerThan(v, "26.1"))
                hint = v + " 不能直连，已开翻译工具转 26.1。新版技能兼容待验证。";
            else
                hint = v + " 不能直连，已开翻译工具（机器人说 26.1 转 " + v + " 进服）。";
            if (NeedsVia(v) && chk.IsChecked != true)
                hint += "你把翻译工具关了，这样进不去（除非服务器自己装了跨版本插件）。";
            F<TextBlock>("VersionHint").Text = hint;
        }

        // ---------- 官方游戏版本同步 (Mojang version_manifest) ----------
        // 只拉官方公开版本清单, 不带任何个人数据; 本地缓存, 离线用缓存/内置列表兜底, 失败不打扰。
        static readonly string[] BuiltinVersions = { "26.4","26.3","26.2","26.1","1.21.11","1.21.9","1.21.8","1.21.6","1.21.5","1.21.4","1.21.3","1.21.1","1.20.6","1.20.4","1.20.2","1.20.1","1.19.4","1.19.3","1.19.2","1.19","1.18.2","1.17.1","1.16.5","1.15.2","1.14.4","1.13.2","1.12.2","1.11.2","1.10.2","1.9.4","1.8.8" };
        string VersionCacheFile { get { return Path.Combine(runtimeDir, "version-cache.json"); } }
        void PopulateVersions(List<string> versions, string latest, string syncNote)
        {
            if (versions == null || versions.Count == 0) versions = new List<string>(BuiltinVersions);
            ComboBox cmb = F<ComboBox>("CmbVersion");
            string cur = cmb.Text.Trim();
            if (cur == "") cur = S("serverVersion") == "" ? "26.4" : S("serverVersion");
            updatingVersions = true;
            try
            {
                cmb.Items.Clear();
                foreach (string v in versions) cmb.Items.Add(new ComboBoxItem { Content = v });
                if (!versions.Contains(cur)) cmb.Items.Insert(0, new ComboBoxItem { Content = cur });
                cmb.Text = cur;
            }
            finally { updatingVersions = false; }
            if (!string.IsNullOrEmpty(latest)) latestOfficialVersion = latest;
            try { F<TextBlock>("VersionSync").Text = syncNote ?? ""; } catch { }
            UpdateVersionHint(false);
        }
        void LoadVersionCache()
        {
            try
            {
                if (File.Exists(VersionCacheFile))
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> doc = js.Deserialize<Dictionary<string, object>>(
                        File.ReadAllText(VersionCacheFile, Encoding.UTF8));
                    List<string> vs = new List<string>();
                    object raw;
                    if (doc.TryGetValue("versions", out raw) && raw is ArrayList)
                        foreach (object o in (ArrayList)raw) if (o != null) vs.Add(o.ToString());
                    string latest = doc.ContainsKey("latest") && doc["latest"] != null ? doc["latest"].ToString() : "";
                    string at = doc.ContainsKey("fetchedAt") && doc["fetchedAt"] != null ? doc["fetchedAt"].ToString() : "";
                    if (vs.Count > 0)
                    {
                        PopulateVersions(vs, latest, "官方版本列表（缓存" + (at.Length >= 10 ? " " + at.Substring(0, 10) : "") + "），最新正式版 " + latest + "。点刷新同步官方。");
                        return;
                    }
                }
            }
            catch { }
            PopulateVersions(new List<string>(BuiltinVersions), "26.4", "内置版本列表，点刷新同步 Mojang 官方最新正式版。");
        }
        void RefreshVersions(bool manual)
        {
            Button btn = null;
            try { btn = F<Button>("BtnRefreshVersions"); } catch { }
            if (manual && btn != null) { btn.IsEnabled = false; btn.Content = "刷新中"; }
            Thread th = new Thread(new ThreadStart(delegate
            {
                string error = null; List<string> vs = null; string latest = "";
                try
                {
                    ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(
                        "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
                    req.Method = "GET"; req.Timeout = 8000; req.ReadWriteTimeout = 8000;
                    req.UserAgent = "BlockBuddy";
                    string json;
                    using (WebResponse resp = req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        json = sr.ReadToEnd();
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    js.MaxJsonLength = 8 * 1024 * 1024;
                    Dictionary<string, object> doc = js.Deserialize<Dictionary<string, object>>(json);
                    Dictionary<string, object> lat = doc["latest"] as Dictionary<string, object>;
                    if (lat != null && lat.ContainsKey("release")) latest = lat["release"].ToString();
                    vs = new List<string>();
                    foreach (object o in (ArrayList)doc["versions"])
                    {
                        Dictionary<string, object> v = o as Dictionary<string, object>;
                        if (v == null || !v.ContainsKey("type") || v["type"].ToString() != "release") continue;
                        string id = v["id"].ToString();
                        if (NewerThan("1.8.8", id)) continue; // 太老的正式版不进下拉
                        if (!vs.Contains(id)) vs.Add(id);
                    }
                    if (vs.Count == 0) throw new Exception("官方清单为空");
                    Dictionary<string, object> cache = new Dictionary<string, object>();
                    cache["fetchedAt"] = DateTime.Now.ToString("yyyy-MM-dd HH:mm");
                    cache["latest"] = latest; cache["versions"] = vs;
                    try { File.WriteAllText(VersionCacheFile, js.Serialize(cache), new UTF8Encoding(false)); } catch { }
                }
                catch (Exception ex) { error = ex.Message; }
                win.Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (btn != null) { btn.IsEnabled = true; btn.Content = "刷新"; }
                    if (error == null)
                        PopulateVersions(vs, latest, "已同步 Mojang 官方，最新正式版 " + latest + "（" + DateTime.Now.ToString("MM-dd HH:mm") + "）。");
                    else if (manual)
                    {
                        try { F<TextBlock>("VersionSync").Text = "官方清单没拉到（网络问题），先用缓存/内置列表，不影响选版本。"; } catch { }
                    }
                    // 启动自动检查失败不打扰: 保持缓存/内置列表和原提示
                }));
            }));
            th.IsBackground = true; th.Start();
        }

        // 地址框粘贴了「域名:端口号」整段时自动拆开: 冒号前是地址, 冒号后是端口
        bool SplitHostPort(string raw)
        {
            string s = (raw ?? "").Trim();
            int scheme = s.IndexOf("://");
            if (scheme >= 0) s = s.Substring(scheme + 3);
            s = s.TrimEnd('/');
            string host = s, port = null;
            if (s.StartsWith("["))
            {
                int close = s.IndexOf(']');
                if (close > 0)
                {
                    host = s.Substring(1, close - 1);
                    if (close + 1 < s.Length && s[close + 1] == ':') port = s.Substring(close + 2);
                }
            }
            else
            {
                int colon = s.LastIndexOf(':');
                if (colon > 0 && colon < s.Length - 1)
                {
                    string tail = s.Substring(colon + 1);
                    int p;
                    if (int.TryParse(tail, out p) && p >= 1 && p <= 65535)
                    { host = s.Substring(0, colon); port = tail; }
                }
            }
            if (port == null) return false;
            F<TextBox>("TxtHost").Text = host.Trim();
            F<TextBox>("TxtPort").Text = port.Trim();
            return true;
        }
        void WriteSettingsFile()
        {
            // 原子写: 先写临时文件再替换, 旧版留 .bak, 崩溃/断电不写坏 settings.json
            JavaScriptSerializer js = new JavaScriptSerializer();
            string tmpFile = settingsFile + ".tmp";
            File.WriteAllText(tmpFile, js.Serialize(settings), new UTF8Encoding(false));
            if (File.Exists(settingsFile)) File.Replace(tmpFile, settingsFile, settingsFile + ".bak");
            else File.Move(tmpFile, settingsFile);
        }
        void SaveSettings()
        {
            SplitHostPort(F<TextBox>("TxtHost").Text);
            settings["serverHost"] = F<TextBox>("TxtHost").Text.Trim();
            settings["serverPort"] = ToInt(F<TextBox>("TxtPort").Text, 25565);
            string ver = F<ComboBox>("CmbVersion").Text.Trim();
            settings["serverVersion"] = ver == "" ? "26.4" : ver;
            string botName = F<TextBox>("TxtBotName").Text.Trim();
            settings["botName"] = (botName == "" || string.Equals(botName, "Muse", StringComparison.OrdinalIgnoreCase)) ? "BlockBuddy" : botName;
            settings["ownerName"] = F<TextBox>("TxtOwner").Text.Trim();
            settings["useViaProxy"] = F<CheckBox>("ChkVia").IsChecked == true;
            settings["coreDir"] = F<TextBox>("TxtCoreDir").Text.Trim();
            settings["aiEnabled"] = F<CheckBox>("ChkAi").IsChecked == true;
            string aiUrlErr = "";
            {
                string wantUrl = F<TextBox>("TxtAiUrl").Text.Trim();
                string normSaveUrl;
                aiUrlErr = ValidateAiBaseUrl(wantUrl, false, out normSaveUrl);
                if (aiUrlErr.StartsWith("NEED_CONFIRM:"))
                {
                    string host = aiUrlErr.Substring("NEED_CONFIRM:".Length);
                    if (MessageBox.Show("接口域名 " + host + " 不在常用服务商白名单里。\n确认这是你的服务商, 并把密钥发到这个地址吗?",
                            "BlockBuddy AI 接口确认", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes)
                        aiUrlErr = ValidateAiBaseUrl(wantUrl, true, out normSaveUrl);
                    else aiUrlErr = "已取消保存新接口地址, 密钥不会发到未确认域名";
                }
                if (aiUrlErr == "") settings["aiBaseUrl"] = normSaveUrl; // 不合格保留旧地址, 不落盘
            }
            string key = CleanKey(F<PasswordBox>("TxtAiKey").Password);
            string oldKey = CleanKey(S("aiApiKey"));
            bool keyRejected = false;
            if (key != "")
            {
                // 防截断/脱敏串覆盖完整密钥: 太短、或明显比已保存完整密钥短一半以上, 不覆盖
                if (key.Length < 20 || (oldKey.Length >= 40 && key.Length < oldKey.Length / 2))
                    keyRejected = true;
                else settings["aiApiKey"] = key;
            }
            settings["aiModel"] = F<ComboBox>("CmbAiModel").Text.Trim();
            ComboBoxItem prov = F<ComboBox>("CmbAiProvider").SelectedItem as ComboBoxItem;
            settings["aiProvider"] = prov != null ? prov.Content.ToString() : "DeepSeek";
            ComboBoxItem item = F<ComboBox>("CmbPersonality").SelectedItem as ComboBoxItem;
            settings["personality"] = item != null ? item.Tag.ToString() : "playful";
            settings["personalityCustom"] = F<TextBox>("TxtPersonalityCustom").Text.Trim();
            var roleItem = F<ComboBox>("CmbRole").SelectedItem as ComboBoxItem;
            settings["role"] = roleItem != null ? roleItem.Tag.ToString() : "default";
            settings["skin"] = curSkin;
            Dictionary<string, object> b = Beh();
            b["autoSurvival"] = F<CheckBox>("ChkAutoSurvival").IsChecked == true;
            b["buildHouse"] = F<CheckBox>("ChkBuildHouse").IsChecked == true;
            b["chatFrequency"] = ToInt(F<TextBox>("TxtChatFreq").Text, 5);
            b["followDistance"] = ToInt(F<TextBox>("TxtFollow").Text, 2);
            b["homeX"] = F<TextBox>("TxtHomeX").Text.Trim(); b["homeZ"] = F<TextBox>("TxtHomeZ").Text.Trim();
            b["markX"] = F<TextBox>("TxtMarkX").Text.Trim();
            b["markZ"] = F<TextBox>("TxtMarkZ").Text.Trim();
            WriteSettingsFile();
            F<PasswordBox>("TxtAiKey").Password = S("aiApiKey") != "" ? KeyMask : "";
            F<TextBlock>("RunMsg").Text = "设置已保存";
            F<TextBlock>("AiMsg").Text = aiUrlErr != "" ? ("接口地址没保存: " + aiUrlErr + "（旧地址保留）")
                : keyRejected
                ? "刚才填的密钥太短像被截断，已保留原完整密钥（长度 " + CleanKey(S("aiApiKey")).Length + "），没有覆盖。"
                : (S("aiApiKey") != "" ? "已保存密钥 ●●●●（长度 " + CleanKey(S("aiApiKey")).Length + "），已连接云端 AI。掩码不用改，填新密钥会覆盖。" : "还没保存密钥。");
        }
        void FillUi()
        {
            F<TextBox>("TxtHost").Text = S("serverHost");
            F<TextBox>("TxtPort").Text = S("serverPort");
            F<ComboBox>("CmbVersion").Text = S("serverVersion") == "" ? "26.4" : S("serverVersion");
            UpdateVersionHint(false);
            F<TextBox>("TxtBotName").Text = S("botName");
            F<TextBox>("TxtOwner").Text = S("ownerName");
            F<CheckBox>("ChkVia").IsChecked = B("useViaProxy");
            F<TextBox>("TxtCoreDir").Text = S("coreDir");
            F<CheckBox>("ChkAi").IsChecked = B("aiEnabled");
            F<TextBox>("TxtAiUrl").Text = S("aiBaseUrl");
            F<PasswordBox>("TxtAiKey").Password = S("aiApiKey") != "" ? KeyMask : "";
            if (S("aiApiKey") != "")
                F<TextBlock>("AiMsg").Text = "已保存密钥 ●●●●（长度 " + CleanKey(S("aiApiKey")).Length + "），已连接云端 AI。掩码不用改，填新密钥会覆盖。";
            string aiModel = S("aiModel");
            if (aiModel == "deepseek" || aiModel == "") aiModel = S("aiBaseUrl").Contains("deepseek") ? "deepseek-chat" : aiModel;
            F<ComboBox>("CmbAiModel").Text = aiModel;
            foreach (ComboBoxItem it in F<ComboBox>("CmbAiProvider").Items)
                if (it.Tag.ToString() == S("aiBaseUrl") || it.Content.ToString() == S("aiProvider"))
                    F<ComboBox>("CmbAiProvider").SelectedItem = it;
            foreach (ComboBoxItem it in F<ComboBox>("CmbPersonality").Items)
                if (it.Tag.ToString() == S("personality")) F<ComboBox>("CmbPersonality").SelectedItem = it;
            F<TextBox>("TxtPersonalityCustom").Text = S("personalityCustom");
            foreach (ComboBoxItem it in F<ComboBox>("CmbRole").Items)
                if (it.Tag.ToString() == (S("role") == "" ? "default" : S("role"))) F<ComboBox>("CmbRole").SelectedItem = it;
            F<CheckBox>("ChkAutoSurvival").IsChecked = BB("autoSurvival");
            F<CheckBox>("ChkBuildHouse").IsChecked = BB("buildHouse");
            F<TextBox>("TxtChatFreq").Text = BS("chatFrequency");
            F<TextBox>("TxtFollow").Text = BS("followDistance");
            F<TextBox>("TxtHomeX").Text = BS("homeX"); F<TextBox>("TxtHomeZ").Text = BS("homeZ");
            F<TextBox>("TxtMarkX").Text = BS("markX"); F<TextBox>("TxtMarkZ").Text = BS("markZ");
            foreach (ComboBoxItem it in F<ComboBox>("CmbSkinModel").Items)
                if (it.Tag.ToString() == (S("skinModel") == "" ? "auto" : S("skinModel")))
                    F<ComboBox>("CmbSkinModel").SelectedItem = it;
        }

        // ---------- 界面 ----------
        // ---------- 十二节: 深色主题(默认跟随系统, 侧栏可切浅色/深色) ----------
        // 颜色令牌与 MainWindow.xaml 的 DynamicResource 同名; 切换即整套替换资源, 绑定不动。
        static readonly string[][] LightPalette =
        {
            new string[] { "Paper", "#F5F4ED" },
            new string[] { "Surface", "#FCFCF7" },
            new string[] { "SurfaceAlt", "#EFEFE3" },
            new string[] { "Field", "#FDFDF9" },
            new string[] { "Ink", "#272A21" },
            new string[] { "Ink2", "#4A4D43" },
            new string[] { "Muted", "#6E7163" },
            new string[] { "Line", "#DFDECF" },
            new string[] { "FieldLine", "#C8C8B6" },
            new string[] { "FieldHover", "#A9AB9C" },
            new string[] { "Accent", "#4E8F3C" },
            new string[] { "AccentHover", "#579A45" },
            new string[] { "AccentPressed", "#3B6E2D" },
            new string[] { "AccentText", "#3B6E2D" },
            new string[] { "AccentSoft", "#E6EFE0" },
            new string[] { "Hover", "#F0F1E5" },
            new string[] { "Pressed", "#E3E5D5" },
            new string[] { "PillBg", "#ECEBE0" },
            new string[] { "DangerText", "#B03A2E" },
            new string[] { "DangerSoft", "#F7E9E6" },
            new string[] { "LogBg", "#22241F" },
            new string[] { "LogFg", "#D8DBCE" },
            new string[] { "NavText", "#C7CBC0" },
            new string[] { "NavTextOn", "#F2F3EC" },
            new string[] { "NavHover", "#394036" },
            new string[] { "NavPressed", "#2A2F27" },
            new string[] { "NavOn", "#454E40" },
            new string[] { "SidebarText", "#D8DBCE" },
            new string[] { "SidebarMuted", "#9AA08F" },
            new string[] { "SidebarFaint", "#7C8172" },
            new string[] { "SidebarCard", "#333A31" },
            new string[] { "SidebarCardLine", "#434B3F" },
            new string[] { "SidebarBg", "#30362E,#272C25" }
        };
        static readonly string[][] DarkPalette =
        {
            new string[] { "Paper", "#1D201B" },
            new string[] { "Surface", "#262A23" },
            new string[] { "SurfaceAlt", "#22261F" },
            new string[] { "Field", "#2A2E27" },
            new string[] { "Ink", "#ECEEE4" },
            new string[] { "Ink2", "#C9CCBE" },
            new string[] { "Muted", "#A3A793" },
            new string[] { "Line", "#363B31" },
            new string[] { "FieldLine", "#454B3E" },
            new string[] { "FieldHover", "#5A6152" },
            new string[] { "Accent", "#5C9647" },
            new string[] { "AccentHover", "#679A52" },
            new string[] { "AccentPressed", "#4E7A3A" },
            new string[] { "AccentText", "#A8D18F" },
            new string[] { "AccentSoft", "#2E3D28" },
            new string[] { "Hover", "#2E332B" },
            new string[] { "Pressed", "#383E33" },
            new string[] { "PillBg", "#2A2E27" },
            new string[] { "DangerText", "#E89A8C" },
            new string[] { "DangerSoft", "#3A2A26" },
            new string[] { "LogBg", "#161915" },
            new string[] { "LogFg", "#D8DBCE" },
            new string[] { "NavText", "#C7CBC0" },
            new string[] { "NavTextOn", "#F2F3EC" },
            new string[] { "NavHover", "#333A30" },
            new string[] { "NavPressed", "#2B3128" },
            new string[] { "NavOn", "#454E40" },
            new string[] { "SidebarText", "#D8DBCE" },
            new string[] { "SidebarMuted", "#9AA08F" },
            new string[] { "SidebarFaint", "#7C8172" },
            new string[] { "SidebarCard", "#2B3128" },
            new string[] { "SidebarCardLine", "#3A4134" },
            new string[] { "SidebarBg", "#252A22,#1E231C" }
        };
        bool SystemDark()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    object v = k != null ? k.GetValue("AppsUseLightTheme") : null;
                    return v is int && (int)v == 0;
                }
            }
            catch { return false; }
        }
        void ApplyTheme()
        {
            string mode = S("theme");
            if (mode != "light" && mode != "dark") mode = "system";
            bool dark = mode == "dark" || (mode == "system" && SystemDark());
            foreach (string[] kv in dark ? DarkPalette : LightPalette)
            {
                if (kv[0] == "SidebarBg")
                {
                    string[] stops = kv[1].Split(',');
                    LinearGradientBrush g = new LinearGradientBrush(
                        (Color)ColorConverter.ConvertFromString(stops[0]),
                        (Color)ColorConverter.ConvertFromString(stops[1]), 90);
                    g.Freeze(); win.Resources[kv[0]] = g;
                }
                else
                {
                    SolidColorBrush b = new SolidColorBrush((Color)ColorConverter.ConvertFromString(kv[1]));
                    b.Freeze(); win.Resources[kv[0]] = b;
                }
            }
            try { F<TextBlock>("ThemeLabel").Text = mode == "system" ? "跟随系统" : mode == "light" ? "浅色" : "深色"; }
            catch { }
        }

        void ShowPage(string page, string title)
        {
            string[] pages = { "PageHome", "PageSkin", "PageSettings", "PageAi", "PageMemory", "PageBlueprint", "PageLog" };
            foreach (string p in pages)
            {
                FrameworkElement el = F<FrameworkElement>(p);
                bool on = p == page;
                if (on && el.Visibility != Visibility.Visible)
                {
                    el.Visibility = Visibility.Visible;
                    // 十二节: 页面淡入 180ms + 8px 上浮; 系统关了动画就直接显示
                    if (SystemParameters.ClientAreaAnimation)
                    {
                        el.Opacity = 0;
                        TranslateTransform tt = new TranslateTransform(0, 8);
                        el.RenderTransform = tt;
                        DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(180));
                        fade.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
                        DoubleAnimation rise = new DoubleAnimation(8, 0, TimeSpan.FromMilliseconds(180));
                        rise.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
                        el.BeginAnimation(UIElement.OpacityProperty, fade);
                        tt.BeginAnimation(TranslateTransform.YProperty, rise);
                    }
                    else { el.Opacity = 1; el.RenderTransform = null; }
                }
                else if (!on) el.Visibility = Visibility.Collapsed;
            }
            F<TextBlock>("PageTitle").Text = title;
            string sub = page == "PageHome" ? "选好服务器，点启动就能进服陪玩"
                : page == "PageSkin" ? "选一款皮肤，或导入你自己的 MC 皮肤"
                : page == "PageSettings" ? "性格和行为都在这里调，改完保存"
                : page == "PageAi" ? "AI 只走云端 API，不填密钥用基础模式陪玩"
                : page == "PageMemory" ? "它记住的玩家、地点、教训、计划和知识都在这里"
                : page == "PageBlueprint" ? "内置自建蓝图，缺料先收集，逐层建造实查验收"
                : "游戏聊天和机器人日志都在这里";
            try { F<TextBlock>("PageSub").Text = sub; } catch { }
            string[] navs = { "NavHome", "NavSkin", "NavSettings", "NavAi", "NavMemory", "NavBlueprint", "NavLog" };
            for (int i = 0; i < navs.Length; i++)
            {
                Button btn = F<Button>(navs[i]);
                bool on = pages[i] == page;
                if (on) btn.SetResourceReference(Button.BackgroundProperty, "NavOn");
                else btn.Background = Brushes.Transparent;
                btn.SetResourceReference(Button.ForegroundProperty, on ? "NavTextOn" : "NavText");
                btn.Tag = on ? "on" : "";
                btn.FontWeight = on ? FontWeights.SemiBold : FontWeights.Normal;
            }
        }

        List<Dictionary<string, object>> bpDocs = new List<Dictionary<string, object>>();
        void RefreshBlueprints()
        {
            try
            {
                string file = Path.Combine(appDir, "core", "blueprints.json");
                if (!File.Exists(file)) { F<TextBox>("BpPreview").Text = "蓝图库文件不在软件目录 core/blueprints.json"; return; }
                JavaScriptSerializer js = new JavaScriptSerializer(); js.MaxJsonLength = 8 * 1024 * 1024;
                Dictionary<string, object> doc = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(file, Encoding.UTF8));
                bpDocs.Clear(); F<ListBox>("BpList").Items.Clear();
                foreach (object o in (ArrayList)doc["blueprints"])
                {
                    Dictionary<string, object> bp = (Dictionary<string, object>)o; bpDocs.Add(bp);
                    F<ListBox>("BpList").Items.Add(bp["name"] + "（" + bp["category"] + "）");
                }
                F<ListBox>("BpList").SelectionChanged -= BpSel; F<ListBox>("BpList").SelectionChanged += BpSel;
                if (bpDocs.Count > 0) F<ListBox>("BpList").SelectedIndex = 0;
                F<Button>("BtnBuildBp").Click -= BpBuild; F<Button>("BtnBuildBp").Click += BpBuild;
            }
            catch (Exception ex) { F<TextBox>("BpPreview").Text = "蓝图库读取失败: " + ex.Message; }
        }
        void BpSel(object sender, SelectionChangedEventArgs e)
        {
            int i = F<ListBox>("BpList").SelectedIndex; if (i < 0 || i >= bpDocs.Count) return;
            Dictionary<string, object> bp = bpDocs[i];
            Dictionary<string, object> legend = (Dictionary<string, object>)bp["legend"];
            Dictionary<string, int> mats = new Dictionary<string, int>();
            foreach (object layerObj in (ArrayList)bp["layers"])
                foreach (object rowObj in (ArrayList)layerObj)
                    foreach (char ch in (string)rowObj)
                        if (ch != '.') { string n = (string)legend[ch.ToString()]; mats[n] = mats.ContainsKey(n) ? mats[n] + 1 : 1; }
            StringBuilder sb = new StringBuilder();
            sb.AppendLine(bp["name"] + " · " + bp["category"] + " · " + bp["author"] + " · " + bp["license"]);
            sb.AppendLine((string)bp["desc"]); sb.AppendLine("阶段: " + bp["stage"]); sb.AppendLine("材料清单预览:");
            foreach (KeyValuePair<string, int> kv in mats) sb.AppendLine("  " + kv.Key + " x" + kv.Value);
            ArrayList manual = bp["requiresManual"] as ArrayList;
            if (manual != null && manual.Count > 0) sb.AppendLine("还需玩家配合: " + string.Join(", ", manual.ToArray()));
            F<TextBox>("BpPreview").Text = sb.ToString();
        }
        void BpBuild(object sender, RoutedEventArgs e)
        {
            int i = F<ListBox>("BpList").SelectedIndex; if (i < 0 || i >= bpDocs.Count) return;
            string id = (string)bpDocs[i]["id"];
            File.AppendAllText(cmdFile, "skill build_blueprint {\"id\":\"" + id + "\",\"confirmedByUser\":true}\n", Encoding.UTF8);
            F<TextBox>("BpPreview").Text += "\n已派发建造指令，缺料先收集，进度看聊天与日志。";
        }
        void WireUi()
        {
            F<Button>("NavHome").Click += delegate { ShowPage("PageHome", "首页启动"); };
            F<Button>("NavSkin").Click += delegate { ShowPage("PageSkin", "皮肤衣柜"); };
            F<Button>("NavSettings").Click += delegate { ShowPage("PageSettings", "服务器与行为"); };
            F<Button>("NavAi").Click += delegate { ShowPage("PageAi", "AI 大脑"); };
            F<Button>("NavMemory").Click += delegate { ShowPage("PageMemory", "记忆"); RefreshMemory(); };
            F<Button>("NavBlueprint").Click += delegate { ShowPage("PageBlueprint", "蓝图库"); RefreshBlueprints(); };
            F<Button>("NavLog").Click += delegate { ShowPage("PageLog", "聊天与日志"); RefreshStatus(); };
            ShowPage("PageHome", "首页启动");
            if (startPage == "ai") ShowPage("PageAi", "AI 大脑");
            else if (startPage == "skin") ShowPage("PageSkin", "皮肤衣柜");
            else if (startPage == "settings") ShowPage("PageSettings", "服务器与行为");
            else if (startPage == "memory") { ShowPage("PageMemory", "记忆"); RefreshMemory(); }
            else if (startPage == "log") ShowPage("PageLog", "聊天与日志");
            F<Button>("BtnMin").Click += delegate { win.WindowState = WindowState.Minimized; };
            F<Button>("BtnMax").Click += delegate
            {
                win.WindowState = win.WindowState == WindowState.Maximized
                    ? WindowState.Normal : WindowState.Maximized;
            };
            F<Button>("BtnClose").Click += delegate { win.Close(); };
            // WindowChrome 在本机驱动下白屏/隐形已移除, 顶栏拖动走 DragMove, 双击最大化
            F<Grid>("TitleBar").MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                if (e.ClickCount == 2)
                    win.WindowState = win.WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
                else if (win.WindowState == WindowState.Normal) win.DragMove();
            };
            win.StateChanged += delegate
            {
                bool max = win.WindowState == WindowState.Maximized;
                F<Button>("BtnMax").Content = max ? "❐" : "□";
                // 最大化时窗口比工作区大一圈 ResizeBorder, 根边框补 6 内边距防四边内容被裁
                F<Border>("RootBorder").Margin = max ? new Thickness(6) : new Thickness(0);
            };
            F<Button>("BtnTheme").Click += delegate
            {
                string mode = S("theme");
                settings["theme"] = mode == "system" ? "light" : mode == "light" ? "dark" : "system";
                ApplyTheme();
                try { WriteSettingsFile(); } catch { }
            };
            SystemEvents.UserPreferenceChanged += delegate
            {
                if (S("theme") == "system" || S("theme") == "") ApplyTheme();
            };
            F<Button>("BtnSaveHost").Click += delegate
            {
                SaveSettings();
                Button b = F<Button>("BtnSaveHost");
                b.Content = "✓ 已保存";
                DispatcherTimer t = new DispatcherTimer();
                t.Interval = TimeSpan.FromMilliseconds(1800);
                t.Tick += delegate { t.Stop(); b.Content = "保存"; };
                t.Start();
            };
            F<TextBox>("TxtHost").TextChanged += delegate { F<Button>("BtnSaveHost").Content = "保存"; };
            // 粘贴整段「域名:端口号」自动拆分到地址/端口两框
            DataObject.AddPastingHandler(F<TextBox>("TxtHost"), delegate(object s, DataObjectPastingEventArgs e)
            {
                string text = e.DataObject.GetDataPresent(DataFormats.Text)
                    ? e.DataObject.GetData(DataFormats.Text) as string : null;
                if (text != null && SplitHostPort(text)) e.CancelCommand();
            });
            F<TextBox>("TxtHost").LostFocus += delegate { SplitHostPort(F<TextBox>("TxtHost").Text); };
            F<Button>("BtnSave1").Click += delegate { SaveSettings(); };
            F<Button>("BtnSave2").Click += delegate { SaveSettings(); };
            F<Button>("BtnSave3").Click += delegate { SaveSettings(); };
            F<Button>("BtnLaunch").Click += delegate { SaveSettings(); StartBot(); };
            F<Button>("BtnStop").Click += delegate { StopBot(); };
            F<Button>("BtnCopyLog").Click += delegate { try { Clipboard.SetText(F<TextBox>("TxtLog").Text); } catch { } };
            F<Button>("BtnClearLog").Click += delegate { ClearLog(); };
            F<Button>("MemCatPlayers").Click += delegate { SwitchMemCat("players"); };
            F<Button>("MemCatPlaces").Click += delegate { SwitchMemCat("places"); };
            F<Button>("MemCatLessons").Click += delegate { SwitchMemCat("lessons"); };
            F<Button>("MemCatPlans").Click += delegate { SwitchMemCat("plans"); };
            F<Button>("MemCatKnowledge").Click += delegate { SwitchMemCat("knowledge"); };
            F<Button>("BtnMemRefresh").Click += delegate { RefreshMemory(); };
            F<Button>("BtnMemAdd").Click += delegate { AddMemory(); };
            F<Button>("BtnMemSave").Click += delegate { SaveMemoryEdit(); };
            F<Button>("BtnMemDelete").Click += delegate { DeleteMemory(); };
            F<ListBox>("MemList").SelectionChanged += delegate { FillMemEditor(); };
            F<Button>("BtnSay").Click += delegate { SendCmd("say " + F<TextBox>("TxtSay").Text.Trim()); };
            F<Button>("BtnSurvival").Click += delegate { SendCmd("survival"); };
            F<Button>("BtnStopCmd").Click += delegate { SendCmd("stop"); };
            F<Button>("BtnTestAi").Click += delegate { SaveSettings(); TestAi(); };
            F<Button>("BtnReadModels").Click += delegate { ReadModels(); };
            F<ComboBox>("CmbAiModel").SelectionChanged += delegate
            {
                ComboBoxItem mi = F<ComboBox>("CmbAiModel").SelectedItem as ComboBoxItem;
                if (mi != null && mi.Tag != null) F<ComboBox>("CmbAiModel").Text = mi.Tag.ToString();
            };
            F<ComboBox>("CmbAiProvider").SelectionChanged += delegate
            {
                ComboBoxItem it = F<ComboBox>("CmbAiProvider").SelectedItem as ComboBoxItem;
                if (it != null && it.Tag.ToString() != "") F<TextBox>("TxtAiUrl").Text = it.Tag.ToString();
                if (it != null)
                {
                    string[][] defModels = new string[][] {
                        new string[]{"DeepSeek","deepseek-chat"}, new string[]{"通义千问","qwen-plus"},
                        new string[]{"智谱","glm-4-flash"}, new string[]{"Kimi","moonshot-v1-8k"},
                        new string[]{"OpenAI","gpt-4o-mini"}, new string[]{"硅基流动","deepseek-ai/DeepSeek-V3"} };
                    string cur = F<ComboBox>("CmbAiModel").Text.Trim();
                    foreach (string[] dm in defModels)
                        if (dm[0] == it.Content.ToString() && (cur == "" || cur == "deepseek"))
                            F<ComboBox>("CmbAiModel").Text = dm[1];
                }
            };
            F<Button>("BtnImportSkin").Click += delegate { ImportSkin(); };
            F<ComboBox>("CmbSkinModel").SelectionChanged += delegate
            {
                ComboBoxItem it = F<ComboBox>("CmbSkinModel").SelectedItem as ComboBoxItem;
                if (it == null) return;
                settings["skinModel"] = it.Tag.ToString();
                LoadSkin(curSkin);
            };
            F<Button>("BtnExportSkin").Click += delegate { ExportSkin(); };
            F<Button>("BtnIdle").Click += delegate { animMode = "idle"; };
            F<Button>("BtnWalk").Click += delegate { animMode = "walk"; };
            F<Button>("BtnFront").Click += delegate { yawTarget = 0; };
            F<Button>("BtnBack").Click += delegate { yawTarget = Math.PI; };
            F<CheckBox>("ChkCape").Click += delegate { capeOn = F<CheckBox>("ChkCape").IsChecked == true; LoadSkin(curSkin); };
            F<Button>("BtnRefreshVersions").Click += delegate { RefreshVersions(true); };
            F<ComboBox>("CmbVersion").SelectionChanged += delegate
            {
                if (updatingVersions) return;
                ComboBoxItem it = F<ComboBox>("CmbVersion").SelectedItem as ComboBoxItem;
                if (it != null) F<ComboBox>("CmbVersion").Text = it.Content.ToString();
                UpdateVersionHint(true);
            };
            F<ComboBox>("CmbVersion").LostFocus += delegate { UpdateVersionHint(true); };
            F<CheckBox>("ChkVia").Click += delegate { UpdateVersionHint(false); };
            Border host = F<Border>("ViewportHost");
            host.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            { dragging = true; dragDist = 0; lastMouse = e.GetPosition(host); host.CaptureMouse(); yawTarget = double.NaN; };
            host.MouseMove += delegate(object s, MouseEventArgs e)
            {
                if (!dragging) return;
                Point p = e.GetPosition(host);
                dragDist += Math.Abs(p.X - lastMouse.X) + Math.Abs(p.Y - lastMouse.Y);
                yaw -= (p.X - lastMouse.X) * 0.012; // 左右跟手: 往左拖人物往左转 (相机轨道, 符号与直觉相反); pitch 上下不变
                pitch = Math.Max(-1.2, Math.Min(1.2, pitch + (p.Y - lastMouse.Y) * 0.012));
                lastMouse = p;
            };
            host.MouseLeftButtonUp += delegate {
                dragging = false; host.ReleaseMouseCapture();
                if (dragDist < 6) squashVel = -2.0; // 点击轻压, 弹簧回弹 (幅度收小, 不廉价)
                else if (F<CheckBox>("ChkAutoRotate").IsChecked != true) yawTarget = 0.5; // 松手回正到展示角度
            };
            host.MouseWheel += delegate(object s, MouseWheelEventArgs e)
            { camDist = Math.Max(34, Math.Min(110, camDist - e.Delta * 0.05)); };
        }

        // ---------- 人物渲染 (WPF 内置 Media3D, 现有技术不自创) ----------
        // FCL 是 OpenGL GLSurfaceView + 最近邻采样贴图; Windows/WPF 对应成熟管线是
        // Viewport3D + MeshGeometry3D + DiffuseMaterial(ImageBrush), 默认 4x MSAA 只平滑
        // 几何边缘。皮肤纹理先最近邻整数倍放大到 >=1024, 采样插值只发生在同色块内部,
        // 像素边缘保持锐利 (原版/FCL 的 GL_NEAREST 效果), 不再自研 CPU 光栅+盒式降采样(发糊)。
        // 本机驱动硬件加速白屏, 全局 SoftwareOnly 下 Media3D 走 WPF 软件光栅, 模型仅几十面片。
        Viewport3D skinViewport;
        PerspectiveCamera skinCamera;
        Model3DGroup skinRoot;
        AxisAngleRotation3D[] groupRot = new AxisAngleRotation3D[7];
        ScaleTransform3D rootScale;
        TranslateTransform3D rootMove;
        byte[] skinPx;
        int skinImgW = 64, skinImgH = 64;
        double skinScale = 1;   // HD 倍数: UV 用 64 坐标系
        double frameMsAvg = 0;
        class SkinQuad
        {
            public double[] P = new double[12]; // 4 顶点 xyz (模型坐标, y 向上 0..32)
            public double[] U = new double[4];  // 皮肤像素坐标
            public double[] V = new double[4];
            public double Nx, Ny, Nz;
            public int Group;                   // 0身体 1头 2右臂 3左臂 4右腿 5左腿 6披风
            public bool Cull = true;
            public int Solid = -1;              // >=0 时纯色 (披风), 0xRRGGBB
        }
        List<SkinQuad> skinQuads = new List<SkinQuad>();

        void Build3D()
        {
            skinViewport = F<Viewport3D>("SkinViewport");
            skinCamera = new PerspectiveCamera();
            skinCamera.FieldOfView = 40;
            skinCamera.NearPlaneDistance = 1;
            skinCamera.FarPlaneDistance = 300;
            skinViewport.Camera = skinCamera;
            Model3DGroup lights = new Model3DGroup();
            lights.Children.Add(new AmbientLight(Color.FromRgb(168, 168, 168)));
            DirectionalLight sun = new DirectionalLight(Colors.White, new Vector3D(0.35, -0.65, -0.67));
            lights.Children.Add(sun);
            skinViewport.Children.Add(new ModelVisual3D { Content = lights });
            skinRoot = new Model3DGroup();
            Transform3DGroup rootT = new Transform3DGroup();
            rootScale = new ScaleTransform3D(1, 1, 1, 0, 0, 0);
            rootMove = new TranslateTransform3D(0, 0, 0);
            rootT.Children.Add(rootScale);
            rootT.Children.Add(rootMove);
            skinRoot.Transform = rootT;
            skinViewport.Children.Add(new ModelVisual3D { Content = skinRoot });
            CompositionTarget.Rendering += delegate { Animate3D(); };
        }

        // 皮肤四边形数据 -> Media3D 网格: 每组一个 GeometryModel3D, 组旋转绕原版枢轴。
        // 基础层先画、外层后画 (同网格内按三角形顺序), 外层透明像素靠材质 alpha 混合剔除。
        void BuildModel3D(BitmapSource src)
        {
            int factor = Math.Max(1, 1024 / Math.Max(1, src.PixelWidth));
            BitmapSource tex = factor > 1 ? NearestUpscale(src, factor) : src;
            ImageBrush brush = new ImageBrush(tex);
            // 纹理坐标 0..1 对应整张皮肤图: Viewbox/Viewport 用默认相对映射, 不要设 Absolute
            RenderOptions.SetBitmapScalingMode(brush, BitmapScalingMode.NearestNeighbor);
            Material skinMat = new DiffuseMaterial(brush);
            Material capeMat = new DiffuseMaterial(new SolidColorBrush(Color.FromRgb(0x8E, 0x2F, 0x35)));
            double[][] pivot = {
                new[]{0.0,0,0}, new[]{0.0,24,0}, new[]{-5.0,22,0}, new[]{5.0,22,0},
                new[]{-2.0,12,0}, new[]{2.0,12,0}, new[]{0.0,23,-2.6} };
            skinRoot.Children.Clear();
            for (int g = 0; g < 7; g++)
            {
                MeshGeometry3D mesh = new MeshGeometry3D();
                List<SkinQuad> quads = skinQuads.FindAll(q => q.Group == g);
                quads.Sort(delegate(SkinQuad a, SkinQuad b) { return a.Cull.CompareTo(b.Cull); });
                foreach (SkinQuad q in quads)
                {
                    int baseIdx = mesh.Positions.Count;
                    for (int i = 0; i < 4; i++)
                    {
                        mesh.Positions.Add(new Point3D(q.P[i * 3], q.P[i * 3 + 1], q.P[i * 3 + 2]));
                        mesh.Normals.Add(new Vector3D(q.Nx, q.Ny, q.Nz));
                        mesh.TextureCoordinates.Add(new Point(q.U[i] / 64.0, q.V[i] / 64.0));
                    }
                    mesh.TriangleIndices.Add(baseIdx); mesh.TriangleIndices.Add(baseIdx + 1); mesh.TriangleIndices.Add(baseIdx + 2);
                    mesh.TriangleIndices.Add(baseIdx); mesh.TriangleIndices.Add(baseIdx + 2); mesh.TriangleIndices.Add(baseIdx + 3);
                }
                if (mesh.Positions.Count == 0) { groupRot[g] = null; continue; }
                // WPF 会把网格用到的 UV 范围拉伸到整张贴图 (已知行为): 加退化三角形
                // 把 UV 包围盒撑满 0..1, 皮肤图集坐标才不被重映射打乱。位置同点零面积不渲染。
                int dummy = mesh.Positions.Count;
                double[,] corners = { {0,0}, {1,0}, {1,1}, {0,1} };
                for (int i = 0; i < 4; i++)
                {
                    mesh.Positions.Add(new Point3D(0, -100, 0));
                    mesh.Normals.Add(new Vector3D(0, 0, 1));
                    mesh.TextureCoordinates.Add(new Point(corners[i,0], corners[i,1]));
                }
                mesh.TriangleIndices.Add(dummy); mesh.TriangleIndices.Add(dummy + 1); mesh.TriangleIndices.Add(dummy + 2);
                mesh.TriangleIndices.Add(dummy); mesh.TriangleIndices.Add(dummy + 2); mesh.TriangleIndices.Add(dummy + 3);
                mesh.Freeze();
                GeometryModel3D model = new GeometryModel3D();
                model.Geometry = mesh;
                model.Material = g == 6 ? capeMat : skinMat;
                model.BackMaterial = model.Material; // 脚底/内侧面也渲染, 不透视见里面
                AxisAngleRotation3D rot = new AxisAngleRotation3D(
                    g == 1 ? new Vector3D(0, 1, 0) : new Vector3D(1, 0, 0), 0);
                groupRot[g] = rot;
                model.Transform = new RotateTransform3D(rot, pivot[g][0], pivot[g][1], pivot[g][2]);
                skinRoot.Children.Add(model);
            }
        }

        // 一个方块部件: 基础层与外层都是整盒贴图 (原版式)。
        // 外层透明像素靠光栅时 alpha 剔除, 全透明的面建模时直接跳过;
        // 不再逐像素体素化 (面片几千->几十, 边缘靠 2x 超采样抗锯齿)。
        void AddPart(double w, double h, double d, double u, double v,
                     double cx, double cy, double cz, int group, bool overlay, int solid)
        {
            double pw = overlay ? w - 0.5 : w, ph = overlay ? h - 0.5 : h, pd = overlay ? d - 0.5 : d;
            double x = w / 2, y = h / 2, z = d / 2;
            // 6 个面: 法线 / 4 角 (从面外看左下,右下,右上,左上) / 贴图矩形 (64 坐标系)
            double[][] normals = new double[][] {
                new[]{0.0,0,1}, new[]{0.0,0,-1}, new[]{-1.0,0,0},
                new[]{1.0,0,0}, new[]{0.0,1,0}, new[]{0.0,-1,0} };
            double[][][] corners = new double[][][] {
                new[]{ new[]{-x,-y,z}, new[]{x,-y,z}, new[]{x,y,z}, new[]{-x,y,z} },       // 前
                new[]{ new[]{x,-y,-z}, new[]{-x,-y,-z}, new[]{-x,y,-z}, new[]{x,y,-z} },   // 后
                new[]{ new[]{-x,-y,-z}, new[]{-x,-y,z}, new[]{-x,y,z}, new[]{-x,y,-z} },   // 左
                new[]{ new[]{x,-y,z}, new[]{x,-y,-z}, new[]{x,y,-z}, new[]{x,y,z} },       // 右
                new[]{ new[]{-x,y,z}, new[]{x,y,z}, new[]{x,y,-z}, new[]{-x,y,-z} },       // 顶
                new[]{ new[]{-x,-y,-z}, new[]{x,-y,-z}, new[]{x,-y,z}, new[]{-x,-y,z} } }; // 底 (脚底面也在)
            double[][] rects = new double[][] {
                new[]{u+pd, v+pd, pw, ph}, new[]{u+pd+pw+pd, v+pd, pw, ph},
                new[]{u, v+pd, pd, ph}, new[]{u+pd+pw, v+pd, pd, ph},
                new[]{u+pd, v, pw, pd}, new[]{u+pd+pw, v, pw, pd} };
            for (int f = 0; f < 6; f++)
            {
                double[] r = rects[f];
                if (overlay && solid < 0 && skinPx != null)
                {
                    // 外层全透明面整面跳过 (alpha 剔除的第一层, 省面片)
                    bool any = false;
                    int tx0 = Math.Max(0, (int)(r[0] * skinScale)), tx1 = Math.Min(skinImgW, (int)Math.Ceiling((r[0] + r[2]) * skinScale));
                    int ty0 = Math.Max(0, (int)(r[1] * skinScale)), ty1 = Math.Min(skinImgH, (int)Math.Ceiling((r[1] + r[3]) * skinScale));
                    for (int ty = ty0; ty < ty1 && !any; ty++)
                        for (int tx = tx0; tx < tx1; tx++)
                            if (skinPx[(ty * skinImgW + tx) * 4 + 3] >= 10) { any = true; break; }
                    if (!any) continue;
                }
                SkinQuad q = new SkinQuad();
                q.Group = group; q.Cull = overlay; q.Solid = solid; // 明暗渲染时按法线实时算
                q.Nx = normals[f][0]; q.Ny = normals[f][1]; q.Nz = normals[f][2];
                double[] fu = { 0, 1, 1, 0 }, fv = { 1, 1, 0, 0 };
                for (int i = 0; i < 4; i++)
                {
                    q.P[i * 3] = cx + corners[f][i][0];
                    q.P[i * 3 + 1] = cy + corners[f][i][1];
                    q.P[i * 3 + 2] = cz + corners[f][i][2];
                    q.U[i] = r[0] + fu[i] * r[2];
                    q.V[i] = r[1] + fv[i] * r[3];
                }
                skinQuads.Add(q);
            }
        }

        void LoadSkin(string file)
        {
            if (skinViewport == null) return;
            string path = Path.Combine(skinDir, file);
            if (!File.Exists(path)) { F<TextBlock>("SkinMsg").Text = "皮肤文件不存在: " + file; return; }
            BitmapImage bmp = new BitmapImage();
            bmp.BeginInit(); bmp.CacheOption = BitmapCacheOption.OnLoad;
            bmp.UriSource = new Uri(path); bmp.EndInit(); bmp.Freeze();
            bool wasLegacy = bmp.PixelHeight * 2 == bmp.PixelWidth; // 64x32 及 HD 旧布局 (128x64 等)
            BitmapSource src = wasLegacy ? ConvertLegacy(bmp) : bmp; // 旧格式转现代布局, 分辨率不降
            // HD 保留原分辨率采样, 不再统一缩到 64 宽; UV 仍是 64 坐标系, 采样乘 skinScale
            int sw = src.PixelWidth, sh = src.PixelHeight;
            skinImgW = sw; skinImgH = sh; skinScale = sw / 64.0;
            skinPx = new byte[sw * sh * 4];
            new FormatConvertedBitmap(src, PixelFormats.Bgra32, null, 0).CopyPixels(skinPx, sw * 4, 0);
            bool legacy = false;
            bool slim = DetectSlim(bmp);
            string modelPref = S("skinModel");
            if (modelPref == "slim") slim = true;
            else if (modelPref == "classic") slim = false;
            double armW = slim ? 3 : 4;
            double armX = slim ? 5.5 : 6;
            skinQuads.Clear();
            // 身体+衣服层 (中心 y=18, 跨 12..24)
            AddPart(8, 12, 4, 16, 16, 0, 18, 0, 0, false, -1);
            if (!legacy) AddPart(8.5, 12.5, 4.5, 16, 32, 0, 18, 0, 0, true, -1);
            // 头+帽子层 (中心 y=28, 跨 24..32)
            AddPart(8, 8, 8, 0, 0, 0, 28, 0, 1, false, -1);
            AddPart(8.5, 8.5, 8.5, 32, 0, 0, 28, 0, 1, true, -1);
            // 手臂+袖子 (枢轴 y=22, 中心 y=18)
            AddPart(armW, 12, 4, 40, 16, -armX, 18, 0, 2, false, -1);
            AddPart(armW, 12, 4, legacy ? 40 : 32, legacy ? 16 : 48, armX, 18, 0, 3, false, -1);
            if (!legacy)
            {
                AddPart(armW + 0.5, 12.5, 4.5, 40, 32, -armX, 18, 0, 2, true, -1);
                AddPart(armW + 0.5, 12.5, 4.5, 48, 48, armX, 18, 0, 3, true, -1);
            }
            // 腿+裤子 (枢轴 y=12, 中心 y=6, 脚底 y=0 贴地)
            AddPart(4, 12, 4, 4, 16, -2, 6, 0, 4, false, -1);
            AddPart(4, 12, 4, legacy ? 4 : 16, legacy ? 16 : 48, 2, 6, 0, 5, false, -1);
            if (!legacy)
            {
                AddPart(4.5, 12.5, 4.5, 4, 32, -2, 6, 0, 4, true, -1);
                AddPart(4.5, 12.5, 4.5, 0, 48, 2, 6, 0, 5, true, -1);
            }
            if (capeOn) AddPart(10, 16, 0.6, 0, 0, 0, 15, -2.6, 6, false, 0x8E2F35);
            BuildModel3D(src);
            F<TextBlock>("SkinMsg").Text = file.Replace(".png", "") + " · " + (slim ? "纤细手臂" : "经典手臂") + (wasLegacy ? " · 旧格式" : "");
            lastAnimMs = 0;
            Animate3D();
        }

        // 逐像素最近邻整数倍放大 (皮肤页预览图用)
        BitmapSource NearestUpscale(BitmapSource src, int factor)
        {
            int w = src.PixelWidth, h = src.PixelHeight;
            byte[] px = new byte[w * h * 4];
            new FormatConvertedBitmap(src, PixelFormats.Bgra32, null, 0).CopyPixels(px, w * 4, 0);
            int ow = w * factor, oh = h * factor;
            byte[] outPx = new byte[ow * oh * 4];
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int si = (y * w + x) * 4;
                    for (int dy = 0; dy < factor; dy++)
                    {
                        int di = ((y * factor + dy) * ow + x * factor) * 4;
                        for (int dx = 0; dx < factor; dx++)
                            Array.Copy(px, si, outPx, di + dx * 4, 4);
                    }
                }
            WriteableBitmap wb = new WriteableBitmap(ow, oh, 96, 96, PixelFormats.Bgra32, null);
            wb.WritePixels(new Int32Rect(0, 0, ow, oh), outPx, ow * 4, 0);
            wb.Freeze();
            return wb;
        }

        double lastAnimMs = 0; CheckBox chkAutoRotate;
        void Animate3D()
        {
            if (skinViewport == null || skinQuads.Count == 0) return;
            double nowMs = DateTime.Now.TimeOfDay.TotalMilliseconds;
            bool active = animMode == "walk" || dragging || !double.IsNaN(yawTarget) ||
                (chkAutoRotate != null && chkAutoRotate.IsChecked == true);
            double elapsed = nowMs - lastAnimMs;
            if (elapsed < 0) elapsed = 1000; // 跨午夜 TimeOfDay 回绕
            if (elapsed < (active ? 16 : 33)) return; // 活动60fps, 待机30fps (面片已降到几十个)
            if (win.WindowState == WindowState.Minimized || !skinViewport.IsVisible) return;
            lastAnimMs = nowMs;
            double dt = Math.Min(0.05, Math.Max(0.001, elapsed / 1000.0)); // 动画按真实时间走, 不随帧率变速
            double s = DateTime.Now.TimeOfDay.TotalSeconds;
            bool walk = animMode == "walk";
            double swing = walk ? Math.Sin(s * 7) * 0.75 : Math.Sin(s * 1.6) * 0.05;
            double bob = walk ? Math.Abs(Math.Sin(s * 7)) * 0.25 : 0; // 待机不浮, 脚底贴地
            if (chkAutoRotate == null) chkAutoRotate = F<CheckBox>("ChkAutoRotate");
            if (chkAutoRotate != null && chkAutoRotate.IsChecked == true) yaw += 0.36 * dt;
            if (!double.IsNaN(yawTarget))
            {
                double diff = yawTarget - yaw;
                while (diff > Math.PI) diff -= 2 * Math.PI;
                while (diff < -Math.PI) diff += 2 * Math.PI;
                yaw += diff * Math.Min(1, dt * 3.8);
                if (Math.Abs(diff) < 0.01) { yaw = yawTarget; yawTarget = double.NaN; }
            }
            squashVel += (-squash * 90 - squashVel * 7) * dt;
            squash += squashVel * dt;
            if (Math.Abs(squash) > 0.12) squash = Math.Sign(squash) * 0.12; // 挤压幅度收小
            double breathe = walk ? 0 : Math.Sin(s * 1.6) * 0.004;
            double headYaw = walk ? 0 : Math.Sin(s * 0.7) * 0.22;
            double capeAngle = (walk ? 14 + Math.Sin(s * 7) * 5 : 5 + Math.Sin(s * 1.6) * 2) * Math.PI / 180;
            ApplyPose(swing, bob, breathe, headYaw, capeAngle);
        }

        // 姿态/相机更新 (保留模式, 只改变换不重建网格): 相机绕人物轨道旋转 (FCL 同式),
        // 部件绕枢轴摆动, 点击挤压弹簧, 脚底 y=0 贴地不浮。
        void ApplyPose(double swing, double bob, double breathe, double headYaw, double capeAngle)
        {
            Stopwatch sw = Stopwatch.StartNew();
            double rad = 180.0 / Math.PI;
            double[] ang = { 0, headYaw, swing, -swing, -swing, swing, capeAngle };
            for (int g = 0; g < 7; g++)
                if (groupRot[g] != null) groupRot[g].Angle = ang[g] * rad;
            rootScale.ScaleX = 1 - squash * 0.55 + breathe;
            rootScale.ScaleY = 1 + squash;
            rootScale.ScaleZ = rootScale.ScaleX;
            rootMove.OffsetY = bob;
            double cp = Math.Cos(pitch), sp = Math.Sin(pitch);
            Point3D center = new Point3D(0, 18, 0); // 脚底落在草地阴影上
            Point3D eye = new Point3D(
                center.X + camDist * Math.Sin(yaw) * cp,
                center.Y + camDist * sp,
                center.Z + camDist * Math.Cos(yaw) * cp);
            skinCamera.Position = eye;
            skinCamera.LookDirection = center - eye;
            skinCamera.UpDirection = new Vector3D(0, 1, 0);
            sw.Stop();
            frameMsAvg = frameMsAvg == 0 ? sw.Elapsed.TotalMilliseconds
                : frameMsAvg * 0.9 + sw.Elapsed.TotalMilliseconds * 0.1;
        }

        BitmapSource ConvertLegacy(BitmapSource src)
        {
            int W = src.PixelWidth, H = W;
            int s = Math.Max(1, W / 64);
            byte[] px = new byte[W * H * 4];
            byte[] old = new byte[W * (H / 2) * 4];
            new FormatConvertedBitmap(src, PixelFormats.Bgra32, null, 0).CopyPixels(old, W * 4, 0);
            Array.Copy(old, px, old.Length);
            // 面矩形: top,bottom,right,front,left,back (u,v,w,d,h)
            Func<double, double, double, double, double, int[][]> faces =
                delegate(double u, double v, double w, double d, double h)
                {
                    return new int[][] {
                        new int[]{(int)(u+d),(int)v,(int)w,(int)d},
                        new int[]{(int)(u+d+w),(int)v,(int)w,(int)d},
                        new int[]{(int)u,(int)(v+d),(int)d,(int)h},
                        new int[]{(int)(u+d),(int)(v+d),(int)w,(int)h},
                        new int[]{(int)(u+d+w),(int)(v+d),(int)d,(int)h},
                        new int[]{(int)(u+d+w+d),(int)(v+d),(int)w,(int)h} };
                };
            Action<int[], int[]> copyFlip = delegate(int[] sr, int[] dr)
            {
                for (int y = 0; y < sr[3]; y++)
                    for (int x = 0; x < sr[2]; x++)
                    {
                        int si = ((sr[1] + y) * W + sr[0] + x) * 4;
                        int di = ((dr[1] + y) * W + dr[0] + (dr[2] - 1 - x)) * 4;
                        Array.Copy(px, si, px, di, 4);
                    }
            };
            Action<int[][], int[][]> mirrorLimb = delegate(int[][] sf, int[][] df)
            {
                copyFlip(sf[0], df[0]); copyFlip(sf[1], df[1]);
                copyFlip(sf[2], df[4]); copyFlip(sf[4], df[2]);
                copyFlip(sf[3], df[3]); copyFlip(sf[5], df[5]);
            };
            mirrorLimb(faces(4*s, 16*s, 4*s, 4*s, 12*s), faces(16*s, 48*s, 4*s, 4*s, 12*s));   // 左腿
            mirrorLimb(faces(40*s, 16*s, 4*s, 4*s, 12*s), faces(32*s, 48*s, 4*s, 4*s, 12*s)); // 左臂
            // 外层: 衣服/袖子/裤子复制对应基础层 (帽子旧格式已有)
            Action<int, int, int, int> copyRegion = delegate(int sx, int sy, int dx, int dy)
            {
                for (int y = 0; y < 16 * s; y++)
                    Array.Copy(px, ((sy + y) * W + sx) * 4, px, ((dy + y) * W + dx) * 4, 16 * s * 4);
            };
            copyRegion(16*s, 16*s, 16*s, 32*s); // 身体->衣服 (宽24, 下行补)
            for (int y = 0; y < 16 * s; y++)
                Array.Copy(px, ((16*s + y) * W + 32*s) * 4, px, ((32*s + y) * W + 32*s) * 4, 8 * s * 4);
            copyRegion(40*s, 16*s, 40*s, 32*s); // 右臂->右袖
            copyRegion(4*s, 16*s, 4*s, 32*s);   // 右腿->右裤
            copyRegion(32*s, 48*s, 48*s, 48*s); // 左臂->左袖
            copyRegion(16*s, 48*s, 0, 48*s);    // 左腿->左裤
            WriteableBitmap wb = new WriteableBitmap(W, H, 96, 96, PixelFormats.Bgra32, null);
            wb.WritePixels(new Int32Rect(0, 0, W, H), px, W * 4, 0);
            wb.Freeze();
            return wb;
        }

        bool DetectSlim(BitmapSource bmp)
        {
            // 纤细手臂 UV 只用 3 宽, 右臂展开图最右两列 (54-55,20-31) 为透明; HD 按倍数缩放查
            try
            {
                int w = bmp.PixelWidth, h = bmp.PixelHeight;
                if (w < 64 || w % 64 != 0 || h * 2 == w) return false;
                int s = w / 64;
                byte[] px = new byte[w * h * 4];
                new FormatConvertedBitmap(bmp, PixelFormats.Bgra32, null, 0).CopyPixels(px, w * 4, 0);
                for (int y = 20 * s; y < 32 * s && y < h; y++)
                    for (int x = 54 * s; x < 56 * s; x++)
                        if (px[(y * w + x) * 4 + 3] > 10) return false;
                return true;
            }
            catch { return false; }
        }

        BitmapSource SkinFrontPreview(string path)
        {
            try
            {
                BitmapImage bmp = new BitmapImage(new Uri(path));
                int w = bmp.PixelWidth, h = bmp.PixelHeight;
                int scale = Math.Max(1, w / 64);
                bool legacy = h == w / 2;
                FormatConvertedBitmap fc = new FormatConvertedBitmap(bmp, PixelFormats.Bgra32, null, 0);
                byte[] px = new byte[w * h * 4];
                fc.CopyPixels(px, w * 4, 0);
                byte[] outPx = new byte[16 * 32 * 4];
                byte[] outerMask = new byte[16 * 32]; bool markOuter = false;
                // 源矩形 (64 坐标系) -> 目标位置; slim 手臂 3 宽靠透明列判断
                bool slim = false;
                if (!legacy)
                {
                    bool colClear = true;
                    for (int y = 20; y < 32; y++) if (px[((y * scale) * w + 47 * scale) * 4 + 3] > 10) colClear = false;
                    slim = colClear;
                }
                int armW = slim ? 3 : 4;
                Action<int,int,int,int,int,int,bool> blit = delegate(int sx, int sy, int sw, int sh, int dx, int dy, bool flip)
                {
                    for (int y = 0; y < sh; y++)
                        for (int x = 0; x < sw; x++)
                        {
                            int srcX = (sx + (flip ? sw - 1 - x : x)) * scale;
                            int srcY = (sy + y) * scale;
                            if (srcX >= w || srcY >= h) continue;
                            int si = (srcY * w + srcX) * 4;
                            byte a = px[si + 3];
                            if (a < 10) continue;
                            int di = ((dy + y) * 16 + dx + x) * 4;
                            if (markOuter) outerMask[(dy + y) * 16 + dx + x] = 1;
                            if (a > 245) { Array.Copy(px, si, outPx, di, 4); }
                            else
                            {
                                double af = a / 255.0;
                                for (int c = 0; c < 3; c++)
                                    outPx[di + c] = (byte)(px[si + c] * af + outPx[di + c] * (1 - af));
                                outPx[di + 3] = 255;
                            }
                        }
                };
                blit(8, 8, 8, 8, 4, 0, false);          // 头
                markOuter = true; blit(40, 8, 8, 8, 4, 0, false); markOuter = false; // 帽子层
                blit(20, 20, 8, 12, 4, 8, false);       // 身体
                blit(44, 20, armW, 12, 4 - armW, 8, false); // 右臂
                blit(4, 20, 4, 12, 4, 20, false);       // 右腿
                if (legacy)
                {
                    blit(44, 20, armW, 12, 12, 8, true);
                    blit(4, 20, 4, 12, 8, 20, true);
                }
                else
                {
                    markOuter = true;
                    blit(20, 32, 8, 12, 4, 8, false);   // 衣服层
                    blit(44, 32, armW, 12, 4 - armW, 8, false);
                    blit(36, 52, armW, 12, 12, 8, false); // 左臂
                    blit(52, 52, armW, 12, 12, 8, false);
                    blit(4, 32, 4, 12, 4, 20, false);   // 裤子层
                    blit(20, 52, 4, 12, 8, 20, false);  // 左腿
                    blit(4, 52, 4, 12, 8, 20, false);
                    markOuter = false;
                }
                // 体素侧面感: 外层像素右/下边缘压暗, 像小方块的侧面
                for (int y = 0; y < 32; y++)
                    for (int x = 0; x < 16; x++)
                    {
                        if (outerMask[y * 16 + x] == 0) continue;
                        bool edge = (x == 15 || outerMask[y * 16 + x + 1] == 0) ||
                                    (y == 31 || outerMask[(y + 1) * 16 + x] == 0);
                        if (!edge) continue;
                        int di = (y * 16 + x) * 4;
                        for (int c = 0; c < 3; c++) outPx[di + c] = (byte)(outPx[di + c] * 0.72);
                    }
                WriteableBitmap wb = new WriteableBitmap(16, 32, 96, 96, PixelFormats.Bgra32, null);
                wb.WritePixels(new Int32Rect(0, 0, 16, 32), outPx, 16 * 4, 0);
                wb.Freeze();
                return NearestUpscale(wb, 8); // 128x256 实色像素块, 显示时整数倍缩放不糊
            }
            catch { return null; }
        }
        void RefreshSkinList()
        {
            WrapPanel panel = F<WrapPanel>("SkinList");
            panel.Children.Clear();
            string[] files = Directory.GetFiles(skinDir, "*.png");
            Array.Sort(files);
            foreach (string f in files)
            {
                string name = Path.GetFileName(f);
                bool selected = name == curSkin;
                StackPanel tile = new StackPanel();
                Border previewHost = new Border();
                previewHost.Background = new SolidColorBrush(Color.FromRgb(0xDE, 0xEA, 0xD0));
                previewHost.CornerRadius = new CornerRadius(8);
                previewHost.Height = 152;
                previewHost.ClipToBounds = true;
                Grid scene = new Grid();
                Border ground = new Border();
                ground.Height = 24; ground.VerticalAlignment = VerticalAlignment.Bottom;
                ground.Background = new SolidColorBrush(Color.FromRgb(0x8A, 0x6A, 0x4B));
                ground.BorderBrush = new SolidColorBrush(Color.FromRgb(0x6F, 0xA6, 0x53));
                ground.BorderThickness = new Thickness(0, 8, 0, 0);
                scene.Children.Add(ground);
                System.Windows.Shapes.Ellipse shadow = new System.Windows.Shapes.Ellipse();
                shadow.Width = 72; shadow.Height = 13;
                shadow.Fill = new SolidColorBrush(Color.FromArgb(46, 0x2E, 0x40, 0x23));
                shadow.HorizontalAlignment = HorizontalAlignment.Center;
                shadow.VerticalAlignment = VerticalAlignment.Bottom;
                shadow.Margin = new Thickness(0, 0, 0, 20);
                scene.Children.Add(shadow);
                Image img = new Image();
                img.Source = SkinFrontPreview(f);
                img.Width = 64; img.Height = 128; img.Stretch = Stretch.Fill;
                img.HorizontalAlignment = HorizontalAlignment.Center;
                img.VerticalAlignment = VerticalAlignment.Bottom;
                img.Margin = new Thickness(0, 0, 0, 24);
                RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.NearestNeighbor);
                scene.Children.Add(img);
                previewHost.Child = scene;
                tile.Children.Add(previewHost);
                TextBlock label = new TextBlock();
                label.Text = name.Replace(".png", "") + (selected ? "  ·  使用中" : "");
                label.FontSize = 13;
                label.SetResourceReference(TextBlock.ForegroundProperty, selected ? "AccentText" : "Ink");
                label.FontWeight = selected ? FontWeights.SemiBold : FontWeights.Normal;
                label.HorizontalAlignment = HorizontalAlignment.Center;
                label.Margin = new Thickness(0, 8, 0, 0);
                tile.Children.Add(label);
                Button btn = new Button();
                btn.Content = tile;
                btn.Width = 268; btn.Padding = new Thickness(12);
                btn.Margin = new Thickness(0, 0, 16, 16);
                btn.Cursor = Cursors.Hand;
                btn.SetResourceReference(Button.BackgroundProperty, "Surface");
                btn.SetResourceReference(Button.BorderBrushProperty, selected ? "Accent" : "Line");
                btn.BorderThickness = new Thickness(selected ? 2 : 1);
                btn.Template = SkinTileTemplate();
                string captured = name;
                btn.Click += delegate { curSkin = captured; LoadSkin(curSkin); RefreshSkinList(); SaveSettings(); };
                panel.Children.Add(btn);
            }
        }
        ControlTemplate SkinTileTemplate()
        {
            string xaml = "<ControlTemplate xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" TargetType=\"Button\">"
                + "<Border x:Name=\"bd\" CornerRadius=\"8\" Background=\"{TemplateBinding Background}\" "
                + "BorderBrush=\"{TemplateBinding BorderBrush}\" BorderThickness=\"{TemplateBinding BorderThickness}\" "
                + "Padding=\"{TemplateBinding Padding}\" RenderTransformOrigin=\"0.5,0.5\">"
                + "<Border.Effect><DropShadowEffect Color=\"#3A3D34\" BlurRadius=\"12\" ShadowDepth=\"2\" Opacity=\"0.08\"/></Border.Effect>"
                + "<ContentPresenter/></Border>"
                + "<ControlTemplate.Triggers>"
                + "<Trigger Property=\"IsMouseOver\" Value=\"True\"><Setter TargetName=\"bd\" Property=\"Background\" Value=\"{DynamicResource Hover}\"/></Trigger>"
                + "<Trigger Property=\"IsPressed\" Value=\"True\"><Setter TargetName=\"bd\" Property=\"RenderTransform\">"
                + "<Setter.Value><ScaleTransform ScaleX=\"0.99\" ScaleY=\"0.985\"/></Setter.Value></Setter></Trigger>"
                + "</ControlTemplate.Triggers></ControlTemplate>";
            return (ControlTemplate)XamlReader.Parse(xaml);
        }
        void ImportSkin()
        {
            OpenFileDialog dlg = new OpenFileDialog();
            dlg.Filter = "Minecraft 皮肤 PNG|*.png";
            if (dlg.ShowDialog() != true) return;
            try
            {
                BitmapImage bmp = new BitmapImage(new Uri(dlg.FileName));
                int w = bmp.PixelWidth, h = bmp.PixelHeight;
                bool isNew = w % 64 == 0 && h == w;
                bool isOld = w % 64 == 0 && h == w / 2;
                if (!isNew && !isOld)
                {
                    MessageBox.Show("这不是 Minecraft 皮肤格式: " + w + "x" + h +
                        "。要 64x64 新格式或 64x32 旧格式（128 等倍放大也可以）。");
                    return;
                }
                string name = Path.GetFileNameWithoutExtension(dlg.FileName) + ".png";
                string dest = Path.Combine(skinDir, name);
                BitmapSource src = bmp;
                if (w != 64)
                {
                    // HD 皮肤等比缩小到 64 宽 (最近邻保像素)
                    TransformedBitmap tb = new TransformedBitmap(bmp, new ScaleTransform(64.0 / w, 64.0 / w));
                    src = tb;
                }
                if (isOld)
                {
                    BitmapSource converted = ConvertLegacy(src);
                    using (FileStream fs = new FileStream(dest, FileMode.Create))
                    {
                        PngBitmapEncoder enc = new PngBitmapEncoder();
                        enc.Frames.Add(BitmapFrame.Create(converted));
                        enc.Save(fs);
                    }
                    MessageBox.Show("旧格式 64x32 皮肤已自动转换成 64x64 新格式，3D 预览已更新。");
                }
                else if (w != 64)
                {
                    using (FileStream fs = new FileStream(dest, FileMode.Create))
                    {
                        PngBitmapEncoder enc = new PngBitmapEncoder();
                        enc.Frames.Add(BitmapFrame.Create(src));
                        enc.Save(fs);
                    }
                }
                else File.Copy(dlg.FileName, dest, true);
                curSkin = name; LoadSkin(curSkin); RefreshSkinList(); SaveSettings();
                ShowPage("PageHome", "首页启动");
            }
            catch (Exception ex) { MessageBox.Show("导入失败: " + ex.Message); }
        }
        void ExportSkin()
        {
            SaveFileDialog dlg = new SaveFileDialog();
            dlg.FileName = curSkin; dlg.Filter = "PNG 皮肤|*.png";
            if (dlg.ShowDialog() == true) File.Copy(Path.Combine(skinDir, curSkin), dlg.FileName, true);
        }

        // ---------- 启停机器人 ----------
        bool PortListening(int port)
        {
            try { using (TcpClient c = new TcpClient()) { c.Connect("127.0.0.1", port); return true; } }
            catch { return false; }
        }
        void AppendLog(string line)
        {
            try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("s") + "] [app] " + line + "\n"); } catch { }
        }
        void ClearLog()
        {
            List<string> targets = new List<string>();
            targets.Add(logFile);
            string coreLog = Path.Combine(S("coreDir"), "bot.log");
            if (!string.Equals(Path.GetFullPath(coreLog), Path.GetFullPath(logFile), StringComparison.OrdinalIgnoreCase))
                targets.Add(coreLog);
            List<string> failed = new List<string>();
            foreach (string target in targets)
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    File.WriteAllText(target, "", new UTF8Encoding(false));
                }
                catch { failed.Add(target); }
            }
            F<TextBox>("TxtLog").Text = "还没聊天记录";
            RefreshStatus();
            if (failed.Count > 0)
                MessageBox.Show("有日志文件被占用，没清掉：\n" + string.Join("\n", failed.ToArray()),
                    "清空日志", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        // 机器人可能由面板/旧入口启动, 不只认本窗口拉起的进程; bot.pid 活着就是在运行
        int ExternalBotPid()
        {
            try
            {
                string pidFile = Path.Combine(S("coreDir"), "bot.pid");
                if (!File.Exists(pidFile)) return 0;
                int pid = ToInt(File.ReadAllText(pidFile), 0);
                if (pid <= 0) return 0;
                Process p = Process.GetProcessById(pid);
                return (!p.HasExited && p.ProcessName.ToLowerInvariant().Contains("node")) ? pid : 0;
            }
            catch { return 0; }
        }
        bool HeartbeatFresh()
        {
            try
            {
                string[] lines = Tail(logFile, 400);
                DateTime last = DateTime.MinValue;
                foreach (string l in lines)
                {
                    if (!l.Contains("[heartbeat]")) continue;
                    Match ts = Regex.Match(l, @"^\[([0-9T:\.\-]+Z)\]");
                    DateTime parsed;
                    if (ts.Success && DateTime.TryParse(ts.Groups[1].Value, null,
                        System.Globalization.DateTimeStyles.AdjustToUniversal, out parsed)) last = parsed;
                }
                return last != DateTime.MinValue && (DateTime.UtcNow - last).TotalSeconds < 90;
            }
            catch { return false; }
        }
        bool BotRunning()
        {
            // 与状态显示同一口径: 本窗口进程/bot.pid/90秒内心跳任一成立=运行中, 停止按钮不再矛盾无效果
            return (botProc != null && !botProc.HasExited) || ExternalBotPid() > 0 ||
                (HeartbeatFresh() && (DateTime.UtcNow - stoppedAtUtc).TotalSeconds > 120);
        }
        // 资源限额: BelowNormal + 尾部4逻辑线程(i9 E核区), 其余留MC服务器/游戏
        static void LimitResources(Process p)
        {
            try
            {
                p.PriorityClass = ProcessPriorityClass.BelowNormal;
                int n = Environment.ProcessorCount;
                if (n >= 4 && n <= 30)
                {
                    int count = n >= 16 ? 4 : n >= 8 ? 2 : 1;
                    p.ProcessorAffinity = (IntPtr)(((1 << count) - 1) << (n - count));
                }
            }
            catch { }
        }
        void StartBot()
        {
            if (BotRunning()) { Msg("机器人已经在运行"); return; }
            stoppedAtUtc = DateTime.MinValue;
            if (S("serverHost") == "") { Msg("先填服务器地址再启动"); return; }
            if (NeedsVia(S("serverVersion")) && !B("useViaProxy"))
            {
                settings["useViaProxy"] = true;
                F<CheckBox>("ChkVia").IsChecked = true;
                UpdateVersionHint(false);
                Msg(S("serverVersion") + " 需要翻译工具，已自动打开");
            }
            string core = S("coreDir");
            if (!File.Exists(Path.Combine(core, "bot.js"))) { Msg("找不到机器人核心: " + core); return; }
            // 已有旧双击机器人时拒绝重复启动防顶号
            try
            {
                string pidFile = Path.Combine(core, "bot.pid");
                if (File.Exists(pidFile))
                {
                    int pid = ToInt(File.ReadAllText(pidFile), 0);
                    if (pid > 0) { Process.GetProcessById(pid); Msg("已有机器人在运行（旧双击启动），先停掉它再用软件启动"); return; }
                }
            }
            catch { }
            Thread th = new Thread(delegate()
            {
                try
                {
                    int viaPort = ToInt(S("viaProxyPort"), 25568);
                    if (B("useViaProxy") && !PortListening(viaPort))
                    {
                        string jar = Path.Combine(core, @"viaproxy\ViaProxy-3.5.0.jar");
                        if (!File.Exists(jar)) { Msg("找不到 ViaProxy: " + jar); return; }
                        ProcessStartInfo vpsi = new ProcessStartInfo("java",
                            "-Xms32M -Xmx256M -XX:ActiveProcessorCount=2 -jar \"" + jar + "\" cli --bind-address 127.0.0.1:" + viaPort +
                            " --backend-address " + S("serverHost") + ":" + S("serverPort") +
                            " --backend-version \"\\\"" + S("serverVersion") + "\\\"\"" +
                            " --auth-method NONE --frontend-online-mode false --log-ips false");
                        vpsi.WorkingDirectory = Path.Combine(core, "viaproxy");
                        vpsi.UseShellExecute = false; vpsi.CreateNoWindow = true;
                        viaProc = Process.Start(vpsi); LimitResources(viaProc);
                        for (int i = 0; i < 30 && !PortListening(viaPort); i++) Thread.Sleep(1000);
                        if (!PortListening(viaPort)) { Msg("翻译工具 ViaProxy 没起来，检查服务器地址和 Java"); return; }
                    }
                    File.WriteAllText(cmdFile, "");
                    ProcessStartInfo psi = new ProcessStartInfo("node", "--max-old-space-size=256 \"" + Path.Combine(core, "bot.js") + "\"");
                    psi.WorkingDirectory = core; psi.UseShellExecute = false; psi.CreateNoWindow = true;
                    psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;
                    psi.EnvironmentVariables["MC_HOST"] = B("useViaProxy") ? "127.0.0.1" : S("serverHost");
                    psi.EnvironmentVariables["MC_PORT"] = B("useViaProxy") ? viaPort.ToString() : S("serverPort");
                    psi.EnvironmentVariables["MC_VERSION"] = B("useViaProxy") ? "26.1" : S("serverVersion");
                    psi.EnvironmentVariables["MC_USERNAME"] = S("botName") == "" ? "BlockBuddy" : S("botName");
                    psi.EnvironmentVariables["MC_CMD_FILE"] = cmdFile;
                    psi.EnvironmentVariables["MC_LOG_FILE"] = logFile;
                    if (S("ownerName") != "") psi.EnvironmentVariables["MC_OWNER"] = S("ownerName");
                    if (!BB("autoSurvival")) psi.EnvironmentVariables["MC_NO_AUTO"] = "1";
                    psi.EnvironmentVariables["UV_THREADPOOL_SIZE"] = "2";
                    botProc = Process.Start(psi); LimitResources(botProc);
                    try { File.WriteAllText(Path.Combine(core, "bot.pid"), botProc.Id.ToString()); } catch { }
                    botProc.OutputDataReceived += delegate(object s2, DataReceivedEventArgs e)
                    { if (e.Data != null) try { File.AppendAllText(logFile, e.Data + "\n"); } catch { } };
                    botProc.ErrorDataReceived += delegate(object s2, DataReceivedEventArgs e)
                    { if (e.Data != null) try { File.AppendAllText(logFile, "[stderr] " + e.Data + "\n"); } catch { } };
                    botProc.BeginOutputReadLine(); botProc.BeginErrorReadLine();
                    AppendLog("软件启动机器人 " + S("botName"));
                    Msg("机器人启动中，等运行状态变成已进服");
                }
                catch (Exception ex) { Msg("启动失败: " + ex.Message); }
            });
            th.IsBackground = true; th.Start();
        }
        void StopBot()
        {
            if (!BotRunning()) { Msg("机器人没在运行"); RefreshStatus(); return; }
            stoppedAtUtc = DateTime.UtcNow;
            Msg("正在停止机器人…");
            try { File.AppendAllText(cmdFile, "quit\n"); } catch { }
            Process p = (botProc != null && !botProc.HasExited) ? botProc : null;
            if (p == null) { try { p = Process.GetProcessById(ExternalBotPid()); } catch { } }
            botProc = null;
            Thread th = new Thread(delegate()
            {
                // 先通知面板手动停止(取消自动拉起+杀外部进程), 再自己杀进程兜底, 最后验真停
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8791/api/stop");
                    req.Method = "POST"; req.Timeout = 5000; req.ContentLength = 0;
                    // 面板鉴权 token: server.js 启动时写 runtime/panel-token.txt, 停止按钮带上
                    try {
                        string tokFile = Path.Combine(runtimeDir, "panel-token.txt");
                        if (File.Exists(tokFile)) req.Headers["X-BlockBuddy-Token"] = File.ReadAllText(tokFile).Trim();
                    } catch { }
                    req.GetResponse().Close();
                }
                catch { }
                Thread.Sleep(1200);
                try { if (p != null && !p.HasExited) p.Kill(); } catch { }
                try
                {
                    int pid = ExternalBotPid();
                    if (pid > 0) Process.GetProcessById(pid).Kill();
                }
                catch { }
                try { if (viaProc != null && !viaProc.HasExited) viaProc.Kill(); } catch { }
                try { File.Delete(Path.Combine(S("coreDir"), "bot.pid")); } catch { }
                // 验真停: 等进程消失(心跳90秒过期前先以进程为准), 没停掉如实报不假报已停止
                bool stopped = false;
                for (int i = 0; i < 10; i++)
                {
                    Thread.Sleep(500);
                    if ((p == null || p.HasExited) && ExternalBotPid() == 0) { stopped = true; break; }
                }
                Msg(stopped ? "已停止机器人（真停，不自动拉起）" : "停止没完全生效：进程还在，再点一次停止");
                win.Dispatcher.BeginInvoke(new Action(delegate { RefreshStatus(); }));
            });
            th.IsBackground = true; th.Start();
        }
        void SendCmd(string cmd)
        {
            if (!BotRunning()) { Msg("机器人没运行，先启动"); return; }
            File.AppendAllText(cmdFile, cmd + "\n");
            Msg("指令已发: " + cmd);
        }
        void Msg(string text)
        {
            win.Dispatcher.BeginInvoke(new Action(delegate { F<TextBlock>("RunMsg").Text = text; }));
        }
        // AI 接口地址校验: 与 core/ai-url.js 同口径。密钥绝不发未确认地址:
        // https 硬线, 本机/内网(含 IPv6/映射/尾点)确认也不行, 白名单外域名需二次确认,
        // 非标端口/query/账号密码拒绝。返回 ""=通过(规范化地址写回 normalized),
        // "NEED_CONFIRM"=需弹窗确认, 其他=拒绝原因。
        static readonly string[] AiProviderHosts = new string[] {
            "api.openai.com", "api.deepseek.com", "dashscope.aliyuncs.com", "open.bigmodel.cn",
            "api.moonshot.cn", "ark.cn-beijing.volces.com", "api.siliconflow.cn",
            "generativelanguage.googleapis.com", "openrouter.ai", "api.groq.com",
            "api.together.xyz", "api.mistral.ai", "api.x.ai" };
        static bool IsPrivateIpv4(byte[] b)
        {
            int a = b[0], c = b[1];
            return a == 10 || a == 127 || a == 0 || (a == 172 && c >= 16 && c <= 31)
                || (a == 192 && c == 168) || (a == 169 && c == 254)
                || (a == 100 && c >= 64 && c <= 127) || (a == 192 && c == 0 && b[2] == 0)
                || (a == 198 && (c == 18 || c == 19)) || a >= 240;
        }
        static bool IsPrivateAiHost(string host)
        {
            string h = (host ?? "").Trim().ToLowerInvariant().TrimEnd('.');
            if (h == "") return true;
            if (h == "localhost" || h.EndsWith(".localhost") || h.EndsWith(".local")
                || h.EndsWith(".internal") || h.EndsWith(".intranet") || h.EndsWith(".home.arpa")) return true;
            IPAddress ip;
            if (IPAddress.TryParse(h, out ip))
            {
                if (IPAddress.IsLoopback(ip)) return true;
                if (ip.AddressFamily == AddressFamily.InterNetwork) return IsPrivateIpv4(ip.GetAddressBytes());
                if (ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast) return true;
                byte[] b = ip.GetAddressBytes();
                bool mapped = true;
                for (int i = 0; i < 10; i++) if (b[i] != 0) mapped = false;
                if (mapped && b[10] == 0xff && b[11] == 0xff)
                    return IsPrivateIpv4(new byte[] { b[12], b[13], b[14], b[15] });
                if ((b[0] & 0xfe) == 0xfc) return true; // fc00::/7 唯一本地
                bool allZero = true;
                foreach (byte x in b) if (x != 0) allZero = false;
                return allZero; // ::
            }
            return !h.Contains("."); // 单标签主机名按内网
        }
        string ValidateAiBaseUrl(string raw, bool confirm, out string normalized)
        {
            normalized = "";
            Uri u;
            if (!Uri.TryCreate((raw ?? "").Trim(), UriKind.Absolute, out u))
                return "AI 接口地址不对, 要填完整的 https:// 地址";
            if (u.Scheme != "https")
                return "AI 接口地址必须用 https://（http 会明文泄露密钥）, 本机地址也不支持, 请选云端服务商";
            if (u.UserInfo != "") return "AI 接口地址不能带账号密码";
            if (u.Query != "" || u.Fragment != "") return "AI 接口地址不能带 ?参数 或 #片段, 只填到 /v1 这类路径";
            if (!u.IsDefaultPort && u.Port != 443)
                return "AI 接口地址只支持标准 https 端口(443), 非标端口已拒绝（防密钥被发到冒充服务）";
            string host = u.IdnHost.ToLowerInvariant().TrimEnd('.'); // Unicode 同形域名转 punycode, 不冒充白名单
            if (IsPrivateAiHost(host))
                return "不支持本地/内网 AI: 接口地址不能是本机或内网地址, 请选云端服务商";
            bool known = Array.IndexOf(AiProviderHosts, host) >= 0;
            if (!known && !confirm) return "NEED_CONFIRM:" + host;
            string path = u.AbsolutePath.TrimEnd('/');
            normalized = "https://" + host + path;
            return "";
        }
        void TestAi()
        {
            F<TextBlock>("AiMsg").Text = "测试中…";
            Thread th = new Thread(delegate()
            {
                string result;
                try
                {
                    string normUrl;
                    string urlErr = ValidateAiBaseUrl(S("aiBaseUrl"), true, out normUrl);
                    if (urlErr != "") throw new Exception(urlErr);
                    string apiKey = CleanKey(S("aiApiKey"));
                    if (apiKey == "") throw new Exception("还没填云端 AI 密钥，现在是基础模式");
                    if (S("aiBaseUrl").Contains("deepseek") && !apiKey.StartsWith("sk-"))
                        throw new Exception("密钥格式不对：DeepSeek 密钥是 sk- 开头，你填的不是。去 DeepSeek 开放平台复制 API Key 重新填，不要填账号密码。");
                    string baseUrl = normUrl;
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/chat/completions");
                    req.AllowAutoRedirect = false; // 禁重定向: 已确认域名也不能把带密钥请求转到别处
                    req.Method = "POST"; req.ContentType = "application/json"; req.Timeout = 20000;
                    req.Headers["Authorization"] = "Bearer " + apiKey;
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> body = new Dictionary<string, object>();
                    body["model"] = S("aiModel"); body["max_tokens"] = 100;
                    // 隐私: 测试接口只发一句固定话, 不带记忆/聊天/状态等任何个人数据
                    body["messages"] = new object[] {
                        new Dictionary<string, object> { { "role", "system" },
                            { "content", "你是 Minecraft 陪玩机器人 BlockBuddy。" } },
                        new Dictionary<string, object> {
                        { "role", "user" }, { "content", "用一句话介绍你自己，你是 Minecraft 陪玩机器人。" } } };
                    byte[] data = Encoding.UTF8.GetBytes(js.Serialize(body));
                    using (Stream st = req.GetRequestStream()) st.Write(data, 0, data.Length);
                    using (WebResponse resp = req.GetResponse())
                    using (StreamReader rd = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        Dictionary<string, object> outObj = js.Deserialize<Dictionary<string, object>>(rd.ReadToEnd());
                        ArrayList choices = (ArrayList)outObj["choices"];
                        Dictionary<string, object> msg = (Dictionary<string, object>)((Dictionary<string, object>)choices[0])["message"];
                        result = "AI 通了：" + msg["content"];
                    }
                }
                catch (WebException wex)
                {
                    HttpWebResponse hr = wex.Response as HttpWebResponse;
                    int code = hr != null ? (int)hr.StatusCode : 0;
                    if (code == 401) result = "密钥不对（401 未经授权）：检查密钥是不是 DeepSeek 开放平台的 API Key（sk- 开头），有没有复制全。";
                    else if (code == 400) result = "请求不对（400）：多半是模型名不对，DeepSeek 模型填 deepseek-chat，点读取模型选一个。";
                    else if (code == 404) result = "接口地址不对（404）：检查服务商和接口地址。";
                    else if (code == 402) result = "账号余额不足（402），去服务商平台充值。";
                    else result = "AI 接口连不上（" + code + "）: " + wex.Message;
                }
                catch (Exception ex) { result = "AI 接口连不上: " + ex.Message; }
                win.Dispatcher.BeginInvoke(new Action(delegate { F<TextBlock>("AiMsg").Text = result; }));
            });
            th.IsBackground = true; th.Start();
        }

        void ReadModels()
        {
            string baseUrl = F<TextBox>("TxtAiUrl").Text.Trim().TrimEnd('/');
            string key = CleanKey(F<PasswordBox>("TxtAiKey").Password);
            string savedKey = CleanKey(S("aiApiKey"));
            if (key == "" || key.Length < 20 || (savedKey.Length >= 40 && key.Length < savedKey.Length / 2)) key = savedKey;
            if (baseUrl == "") { F<TextBlock>("AiMsg").Text = "先选云端服务商"; return; }
            string normModelsUrl;
            string modelsErr = ValidateAiBaseUrl(baseUrl, false, out normModelsUrl);
            if (modelsErr.StartsWith("NEED_CONFIRM:"))
            {
                string host = modelsErr.Substring("NEED_CONFIRM:".Length);
                if (MessageBox.Show("接口域名 " + host + " 不在常用服务商白名单里。\n确认这是你的服务商, 并把密钥发到这个地址吗?",
                        "BlockBuddy AI 接口确认", MessageBoxButton.YesNo, MessageBoxImage.Warning) != MessageBoxResult.Yes)
                { F<TextBlock>("AiMsg").Text = "已取消, 密钥没有发出"; return; }
                modelsErr = ValidateAiBaseUrl(baseUrl, true, out normModelsUrl);
            }
            if (modelsErr != "") { F<TextBlock>("AiMsg").Text = modelsErr; return; }
            baseUrl = normModelsUrl;
            if (key == "") { F<TextBlock>("AiMsg").Text = "先填密钥，再点读取模型"; return; }
            F<TextBlock>("AiMsg").Text = "正在读取模型列表…";
            string curModel = F<ComboBox>("CmbAiModel").Text.Trim();
            Thread th = new Thread(delegate()
            {
                List<string> models = new List<string>();
                string error = "";
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/models");
                    req.AllowAutoRedirect = false; // 禁重定向, 同 TestAi
                    req.Method = "GET"; req.Timeout = 20000;
                    req.Headers["Authorization"] = "Bearer " + key;
                    using (WebResponse resp = req.GetResponse())
                    using (StreamReader rd = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        JavaScriptSerializer js = new JavaScriptSerializer();
                        Dictionary<string, object> obj = js.Deserialize<Dictionary<string, object>>(rd.ReadToEnd());
                        ArrayList data = obj.ContainsKey("data") ? obj["data"] as ArrayList : null;
                        if (data != null)
                            foreach (object o in data)
                            {
                                Dictionary<string, object> m = o as Dictionary<string, object>;
                                if (m != null && m.ContainsKey("id")) models.Add(m["id"].ToString());
                            }
                    }
                    models.Sort();
                    // 智谱 /models 不返回免费模型: 合并已知全量清单, 免费排前面标注, 其余收费
                    if (baseUrl.Contains("open.bigmodel.cn"))
                    {
                        string[][] known = new string[][] {
                            new string[]{"glm-4-flash","免费"}, new string[]{"glm-4.7-flash","免费·限流"},
                            new string[]{"glm-4-flash-250414","免费"}, new string[]{"glm-4.5-flash","免费"},
                            new string[]{"glm-z1-flash","免费"}, new string[]{"glm-4.6v-flash","免费·视觉"},
                            new string[]{"glm-4v-flash","免费·视觉"}, new string[]{"glm-4.1v-thinking-flash","免费·视觉"},
                            new string[]{"glm-4.5","收费"}, new string[]{"glm-4.5-air","收费"},
                            new string[]{"glm-4.6","收费"}, new string[]{"glm-4.7","收费"},
                            new string[]{"glm-4.7-flashx","收费"}, new string[]{"glm-5","收费"},
                            new string[]{"glm-5-turbo","收费"}, new string[]{"glm-5.1","收费"},
                            new string[]{"glm-5.2","收费"}, new string[]{"glm-5.3","收费"},
                            new string[]{"glm-5.3-flash","收费"} };
                        List<string> merged = new List<string>();
                        foreach (string[] k in known) merged.Add(k[0] + "|" + k[1]);
                        foreach (string m in models)
                        {
                            bool dup = false;
                            foreach (string[] k in known) if (k[0] == m) dup = true;
                            if (!dup) merged.Add(m + "|收费");
                        }
                        models = merged;
                    }
                    else
                    {
                        List<string> plain = new List<string>();
                        foreach (string m in models) plain.Add(m + "|");
                        models = plain;
                    }
                    if (models.Count == 0) error = "接口没返回模型列表，可以手填模型名";
                }
                catch (WebException wex)
                {
                    HttpWebResponse hr = wex.Response as HttpWebResponse;
                    if (hr != null && (int)hr.StatusCode == 401) error = "密钥不对（401），检查密钥填对没有";
                    else if (hr != null && (int)hr.StatusCode == 404) error = "接口地址不对（404），检查服务商和地址";
                    else if (hr != null) error = "读取失败，接口返回 " + (int)hr.StatusCode + "，可以手填模型名";
                    else error = "连不上接口，检查网络和地址，可以手填模型名";
                }
                catch (Exception ex) { error = "读取失败: " + ex.Message + "，可以手填模型名"; }
                win.Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (error != "") { F<TextBlock>("AiMsg").Text = error; return; }
                    ComboBox cmb = F<ComboBox>("CmbAiModel");
                    cmb.Items.Clear();
                    bool hasCur = false;
                    foreach (string m in models)
                    {
                        string[] parts = m.Split('|');
                        ComboBoxItem item = new ComboBoxItem();
                        item.Tag = parts[0];
                        item.Content = parts.Length > 1 && parts[1] != "" ? parts[0] + "（" + parts[1] + "）" : parts[0];
                        cmb.Items.Add(item);
                        if (parts[0] == curModel) hasCur = true;
                    }
                    cmb.Text = hasCur ? curModel : models[0].Split('|')[0];
                    cmb.IsDropDownOpen = true;
                    F<TextBlock>("AiMsg").Text = "读到 " + models.Count + " 个模型（含免费模型），点下拉框选一个，也可以手填，保存后生效";
                }));
            });
            th.IsBackground = true; th.Start();
        }

        // ---------- 记忆页: 长期记忆分类管理 ----------
        // 数据与机器人核心共用: coreDir/memory.json(玩家/地点/教训/计划) + knowledge.json(知识要点)。
        // 只增改自己认识的字段, 其他字段原样保留; 机器人自己学到的默默记, 这里给主人看和管。
        class MemEntry
        {
            public string Cat, Source, Title, Body, Meta, RefKey;
            public int Index;
            public bool Locked; // 基础生存默认知识: 界面锁定不可删改
            // 列表模板绑定用(虚拟化回收, 不再手工逐条建控件)
            static string Short(string s, int n)
            {
                s = (s ?? "").Replace("\r", " ").Replace("\n", " ");
                return s.Length <= n ? s : s.Substring(0, n) + "…";
            }
            public string DispTitle { get { return !string.IsNullOrEmpty(Title) ? Title : Short(Body, 34); } }
            public string DispBody { get { return Short(Body, 90); } }
            public string DispMeta { get { return Meta ?? ""; } }
            public Visibility BodyVis { get { return !string.IsNullOrEmpty(Body) && !string.IsNullOrEmpty(Title) ? Visibility.Visible : Visibility.Collapsed; } }
            public Visibility MetaVis { get { return !string.IsNullOrEmpty(Meta) ? Visibility.Visible : Visibility.Collapsed; } }
            // 十二节记忆徽标: 来源/锁定一眼可辨, 普通条目不挂徽标免得满屏胶囊
            public string BadgeText
            {
                get
                {
                    return Locked ? "默认锁定" : Source == "taught" ? "玩家教的"
                        : Source == "knowledge" ? "知识库" : Source == "home" ? "家地点"
                        : Source == "markedLocation" ? "标记地点" : Source == "routes" ? "路线" : "";
                }
            }
            public Visibility BadgeVis { get { return BadgeText != "" ? Visibility.Visible : Visibility.Collapsed; } }
        }
        string memCat = "players";
        List<MemEntry> memEntries = new List<MemEntry>();
        Dictionary<string, object> memDoc, knowDoc;
        Dictionary<string, object> memBase, knowBase; // 加载时快照, 写时字段合并基准
        // 卡顿修复缓存: 默认知识只读一次(key集合查HashSet), memory/knowledge按mtime+大小判变化不重读
        Dictionary<string, object> bundledDoc;
        HashSet<string> bundledKeys;
        string bundledStamp = "", memStamp = "", knowStamp = "";
        bool memLoading = false, memListWired = false;
        int memGen = 0;
        string memMsgBase = "";
        System.Collections.ObjectModel.ObservableCollection<MemEntry> memShown =
            new System.Collections.ObjectModel.ObservableCollection<MemEntry>();

        string MemFile() { return Path.Combine(S("coreDir"), "memory.json"); }
        string KnowFile() { return Path.Combine(S("coreDir"), "knowledge.json"); }
        // 基础生存默认知识随软件自带(appDir/core/knowledge.json, source=default), 记忆栏必显且锁定
        string BundledFile() { return Path.Combine(appDir, "core", "knowledge.json"); }
        // 文件指纹: 路径+大小+mtime, 没变就不重读重解析
        string FileStamp(string file)
        {
            try
            {
                FileInfo fi = new FileInfo(file);
                return fi.Exists ? file + "|" + fi.Length + "|" + fi.LastWriteTimeUtc.Ticks : file + "|none";
            }
            catch { return file + "|err"; }
        }
        void SetBundled(Dictionary<string, object> doc, string stamp)
        {
            bundledDoc = doc ?? new Dictionary<string, object>();
            bundledStamp = stamp;
            bundledKeys = new HashSet<string>();
            foreach (KeyValuePair<string, object> kv in bundledDoc)
            {
                Dictionary<string, object> o = kv.Value as Dictionary<string, object>;
                if (o != null && ((DStr(o, "source") == "default" || DStr(o, "source") == "official" || DStr(o, "source") == "community") || DStr(o, "locked").ToLowerInvariant() == "true"))
                    bundledKeys.Add(kv.Key);
            }
        }
        void EnsureBundled()
        {
            if (bundledDoc == null) SetBundled(ReadJsonDoc(BundledFile()), FileStamp(BundledFile()));
        }
        Dictionary<string, object> BundledKnowDoc()
        {
            EnsureBundled();
            return new Dictionary<string, object>(bundledDoc); // 副本, 调用方合并改动不污染缓存
        }
        bool IsDefaultKnowledge(string key)
        {
            if (string.IsNullOrEmpty(key)) return false;
            EnsureBundled();
            return bundledKeys.Contains(key); // 只查集合, 不再每次读盘解析
        }
        bool MemCacheHit()
        {
            return memDoc != null && knowDoc != null && bundledDoc != null
                && memStamp == FileStamp(MemFile()) && knowStamp == FileStamp(KnowFile())
                && bundledStamp == FileStamp(BundledFile());
        }
        // 增删改前确保数据已在内存(后台加载没完就同步补读, 免得拿空数据覆盖文件); 不渲染不清编辑框
        void EnsureMemLoadedSync()
        {
            if (MemCacheHit()) return;
            memGen++; memLoading = false; // 作废在途后台加载
            memDoc = ReadJsonDoc(MemFile()); memStamp = FileStamp(MemFile()); memBase = CloneDoc(memDoc);
            knowDoc = ReadJsonDoc(KnowFile()); knowStamp = FileStamp(KnowFile()); knowBase = CloneDoc(knowDoc);
            if (bundledDoc == null || bundledStamp != FileStamp(BundledFile()))
                SetBundled(ReadJsonDoc(BundledFile()), FileStamp(BundledFile()));
        }
        Dictionary<string, object> ReadJsonDoc(string file)
        {
            try
            {
                if (!File.Exists(file)) return new Dictionary<string, object>();
                string raw = File.ReadAllText(file, Encoding.UTF8).TrimStart('\uFEFF');
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> d = js.Deserialize<Dictionary<string, object>>(raw);
                return d ?? new Dictionary<string, object>();
            }
            catch { return new Dictionary<string, object>(); }
        }
        Dictionary<string, object> CloneDoc(Dictionary<string, object> doc)
        {
            if (doc == null) return null;
            JavaScriptSerializer js = new JavaScriptSerializer();
            return js.Deserialize<Dictionary<string, object>>(js.Serialize(doc));
        }
        // 统一写入(与 core/memory-store.js 同口径): 写前重读磁盘最新版, 只把相对加载
        // 快照改动/删除的顶层字段应用上去(机器人/面板期间写的新字段不被冲掉);
        // 原子写(临时文件+替换), 上一版留 .bak, 首次另留 .bak-memorypage。
        void WriteJsonDoc(string file, Dictionary<string, object> doc)
        {
            try
            {
                string bak = file + ".bak-memorypage";
                if (File.Exists(file) && !File.Exists(bak)) File.Copy(file, bak);
            }
            catch { }
            Dictionary<string, object> baseDoc = file == MemFile() ? memBase
                : file == KnowFile() ? knowBase : null;
            Dictionary<string, object> outDoc = doc;
            if (baseDoc != null)
            {
                JavaScriptSerializer js0 = new JavaScriptSerializer();
                Dictionary<string, object> current = ReadJsonDoc(file);
                foreach (KeyValuePair<string, object> kv in doc)
                {
                    object bv;
                    if (!baseDoc.TryGetValue(kv.Key, out bv)
                        || js0.Serialize(bv) != js0.Serialize(kv.Value))
                        current[kv.Key] = kv.Value;
                }
                List<string> deleted = new List<string>();
                foreach (string k in baseDoc.Keys) if (!doc.ContainsKey(k)) deleted.Add(k);
                foreach (string k in deleted) current.Remove(k);
                outDoc = current;
            }
            JavaScriptSerializer js = new JavaScriptSerializer();
            string tmpFile = file + ".tmp";
            File.WriteAllText(tmpFile, js.Serialize(outDoc), new UTF8Encoding(false));
            if (File.Exists(file)) File.Replace(tmpFile, file, file + ".bak");
            else File.Move(tmpFile, file);
            // 自己写的文件内存里就是最新版, 更新指纹与合并基准免得刷新时重读
            if (file == MemFile()) { memStamp = FileStamp(file); memBase = CloneDoc(outDoc); }
            else if (file == KnowFile()) { knowStamp = FileStamp(file); knowBase = CloneDoc(outDoc); }
        }
        ArrayList DocArr(Dictionary<string, object> doc, string key)
        {
            object v;
            if (doc.TryGetValue(key, out v) && v is ArrayList) return (ArrayList)v;
            ArrayList a = new ArrayList();
            doc[key] = a;
            return a;
        }
        string DStr(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? v.ToString() : "";
        }
        string MemDate(string at)
        {
            if (at == null || at.Length < 10) return "";
            return at.Substring(0, 10);
        }
        string Trunc(string s, int n)
        {
            s = (s ?? "").Replace("\r", " ").Replace("\n", " ");
            return s.Length <= n ? s : s.Substring(0, n) + "…";
        }

        ArrayList PeekArr(Dictionary<string, object> doc, string key)
        {
            object v;
            return doc != null && doc.TryGetValue(key, out v) ? v as ArrayList : null;
        }
        int DictCount(ArrayList a)
        {
            int n = 0;
            if (a != null) foreach (object o in a) if (o is Dictionary<string, object>) n++;
            return n;
        }
        // 分类计数只数个数, 不构建条目(与BuildMemEntries同口径)
        int CountMemEntries(string cat)
        {
            if (memDoc == null || knowDoc == null) return 0;
            if (cat == "players")
            {
                HashSet<string> noted = new HashSet<string>();
                int n = 0;
                ArrayList notes = PeekArr(memDoc, "playerNotes");
                if (notes != null) foreach (object o in notes)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d != null) { n++; noted.Add(DStr(d, "name")); }
                }
                ArrayList known = PeekArr(memDoc, "knownPlayers");
                if (known != null) foreach (object o in known)
                {
                    string name = o == null ? "" : o.ToString();
                    if (name != "" && !noted.Contains(name)) n++;
                }
                return n;
            }
            if (cat == "places")
            {
                bool hasMark = false, hasHome = false;
                ArrayList places = PeekArr(memDoc, "places");
                if (places != null) foreach (object o in places)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d == null) continue;
                    if (DStr(d, "name") == "标记地点") hasMark = true;
                    if (DStr(d, "name") == "家") hasHome = true;
                }
                int n = DictCount(places) + DictCount(PeekArr(memDoc, "routes"));
                object mv;
                if (!hasMark && memDoc.TryGetValue("markedLocation", out mv) && mv is Dictionary<string, object>) n++;
                if (!hasHome && BS("homeX") != "" && BS("homeZ") != "") n++;
                return n;
            }
            if (cat == "knowledge")
            {
                EnsureBundled();
                HashSet<string> merged = new HashSet<string>(bundledDoc.Keys);
                foreach (string k in knowDoc.Keys) if (!IsDefaultKnowledge(k)) merged.Add(k);
                return merged.Count + DictCount(PeekArr(memDoc, "taught"));
            }
            return DictCount(PeekArr(memDoc, cat)); // lessons / plans
        }

        List<MemEntry> BuildMemEntries(string cat)
        {
            List<MemEntry> list = new List<MemEntry>();
            if (cat == "players")
            {
                HashSet<string> noted = new HashSet<string>();
                ArrayList notes = DocArr(memDoc, "playerNotes");
                for (int i = 0; i < notes.Count; i++)
                {
                    Dictionary<string, object> n = notes[i] as Dictionary<string, object>;
                    if (n == null) continue;
                    noted.Add(DStr(n, "name"));
                    list.Add(new MemEntry { Cat = cat, Source = "playerNotes", Index = i,
                        Title = DStr(n, "name"), Body = DStr(n, "note"), Meta = MemDate(DStr(n, "at")) });
                }
                ArrayList known = DocArr(memDoc, "knownPlayers");
                for (int i = 0; i < known.Count; i++)
                {
                    string name = known[i] == null ? "" : known[i].ToString();
                    if (name == "" || noted.Contains(name)) continue;
                    list.Add(new MemEntry { Cat = cat, Source = "knownPlayers", Index = i,
                        Title = name, Body = "", Meta = "认识的玩家，还没记喜好规矩" });
                }
            }
            else if (cat == "places")
            {
                bool hasMark = false, hasHome = false;
                ArrayList places = DocArr(memDoc, "places");
                for (int i = 0; i < places.Count; i++)
                {
                    Dictionary<string, object> p = places[i] as Dictionary<string, object>;
                    if (p == null) continue;
                    string name = DStr(p, "name");
                    if (name == "标记地点") hasMark = true;
                    if (name == "家") hasHome = true;
                    string body = DStr(p, "x") + ", " + DStr(p, "z");
                    if (DStr(p, "note") != "") body += "；" + DStr(p, "note");
                    list.Add(new MemEntry { Cat = cat, Source = "places", Index = i,
                        Title = name, Body = body, Meta = (DStr(p, "category") != "" ? DStr(p, "category") + " " : "") + MemDate(DStr(p, "at")) });
                }
                ArrayList routes = DocArr(memDoc, "routes");
                for (int i = 0; i < routes.Count; i++)
                {
                    Dictionary<string, object> r = routes[i] as Dictionary<string, object>;
                    if (r == null) continue;
                    ArrayList wps = r.ContainsKey("waypoints") ? r["waypoints"] as ArrayList : null;
                    list.Add(new MemEntry { Cat = cat, Source = "routes", Index = i,
                        Title = "路线:" + DStr(r, "name"),
                        Body = (wps == null ? 0 : wps.Count) + "个路径点",
                        Meta = "route 复走 " + MemDate(DStr(r, "at")) });
                }
                object mv;
                if (!hasMark && memDoc.TryGetValue("markedLocation", out mv) && mv is Dictionary<string, object>)
                {
                    Dictionary<string, object> m = (Dictionary<string, object>)mv;
                    string body = DStr(m, "x") + ", " + DStr(m, "z");
                    if (DStr(m, "note") != "") body += "；" + DStr(m, "note");
                    list.Add(new MemEntry { Cat = cat, Source = "markedLocation", Index = -1,
                        Title = "标记地点", Body = body, Meta = "以后要去安家的位置，现在先不去" });
                }
                if (!hasHome && BS("homeX") != "" && BS("homeZ") != "")
                    list.Add(new MemEntry { Cat = cat, Source = "home", Index = -1,
                        Title = "家", Body = BS("homeX") + ", " + BS("homeZ"), Meta = "固定家地点" });
            }
            else if (cat == "lessons" || cat == "plans")
            {
                ArrayList arr = DocArr(memDoc, cat);
                for (int i = arr.Count - 1; i >= 0; i--) // 新的在前
                {
                    Dictionary<string, object> e = arr[i] as Dictionary<string, object>;
                    if (e == null) continue;
                    string from = DStr(e, "from");
                    list.Add(new MemEntry { Cat = cat, Source = cat, Index = i,
                        Title = cat == "plans" ? from : "",
                        Body = DStr(e, "text"),
                        Meta = (from != "" && cat == "lessons" ? from + " · " : "") + MemDate(DStr(e, "at")) });
                }
            }
            else if (cat == "knowledge")
            {
                // 默认自带基础知识 + 本地知识合并显示; 默认条目锁定, 本地同名不能覆盖
                Dictionary<string, object> merged = BundledKnowDoc();
                foreach (string k in knowDoc.Keys) if (!IsDefaultKnowledge(k)) merged[k] = knowDoc[k];
                List<string> keys = new List<string>(merged.Keys);
                keys.Sort(delegate(string a2, string b2) { int la = IsDefaultKnowledge(a2) ? 0 : 1; int lb = IsDefaultKnowledge(b2) ? 0 : 1; return la != lb ? la - lb : string.Compare(a2, b2); });
                foreach (string k in keys)
                {
                    Dictionary<string, object> kv = merged[k] as Dictionary<string, object>;
                    string kbody = kv != null ? DStr(kv, "text") : (merged[k] == null ? "" : merged[k].ToString());
                    string ksrc = kv != null ? DStr(kv, "source") : "";
                    bool locked = IsDefaultKnowledge(k) || DStr(kv, "locked").ToLowerInvariant() == "true" || ksrc == "official" || ksrc == "community" || ksrc == "default";
                    list.Add(new MemEntry { Cat = cat, Source = "knowledge", Index = -1, RefKey = k,
                        Title = k, Body = kbody, Locked = locked,
                        Meta = locked ? (ksrc == "official" ? "官方知识 · 已锁定" : ksrc == "community" ? "社区技巧 · 已锁定" : "默认自带 · 已锁定") : ksrc == "玩家教学" ? "玩家教的 · 可改" : "知识库" });
                }
                ArrayList taught = DocArr(memDoc, "taught");
                for (int i = taught.Count - 1; i >= 0; i--)
                {
                    Dictionary<string, object> e = taught[i] as Dictionary<string, object>;
                    if (e == null) continue;
                    list.Add(new MemEntry { Cat = cat, Source = "taught", Index = i,
                        Title = "玩家教的", Body = DStr(e, "text"),
                        Meta = (DStr(e, "from") != "" ? DStr(e, "from") + " · " : "") + MemDate(DStr(e, "at")) });
                }
            }
            return list;
        }

        string[] MemCatMeta(string cat)
        {
            // 标题, 说明, 标题框标签, 内容框标签
            if (cat == "places") return new string[] { "地点", "家/生存基地/生电基地/农场/刷怪塔/矿洞/村庄/传送门/路线，内容填「X, Z；备注」", "地点名（如生电基地）", "坐标 / 备注" };
            if (cat == "lessons") return new string[] { "经验教训", "死过、卡过、学乖了的事情，新的在前", "标题（可空）", "教训内容" };
            if (cat == "plans") return new string[] { "计划", "玩家说过的计划和它自己的打算，新的在前", "谁的计划", "计划内容" };
            if (cat == "knowledge") return new string[] { "知识要点", "基础生存默认知识默认自带已锁定不能删，另有 MC 小知识和玩家教它的东西", "知识点", "要点内容" };
            return new string[] { "玩家", "认识的玩家、喜好和规矩", "名字", "喜好 / 规矩" };
        }
        void SwitchMemCat(string cat)
        {
            memCat = cat;
            RefreshMemory(); // 数据已缓存时只渲染当前分类, 不重读文件
        }
        void UpdateMemCatHeader()
        {
            string[] cats = { "players", "places", "lessons", "plans", "knowledge" };
            string[] btns = { "MemCatPlayers", "MemCatPlaces", "MemCatLessons", "MemCatPlans", "MemCatKnowledge" };
            string[] cnts = { "MemCntPlayers", "MemCntPlaces", "MemCntLessons", "MemCntPlans", "MemCntKnowledge" };
            bool loaded = memDoc != null && knowDoc != null;
            for (int i = 0; i < cats.Length; i++)
            {
                F<Button>(btns[i]).Tag = cats[i] == memCat ? "on" : "";
                F<Button>(btns[i]).FontWeight = cats[i] == memCat ? FontWeights.SemiBold : FontWeights.Normal;
                F<TextBlock>(cnts[i]).Text = loaded ? CountMemEntries(cats[i]).ToString() : "·";
            }
            string[] meta = MemCatMeta(memCat);
            F<TextBlock>("MemCatTitle").Text = meta[0];
            F<TextBlock>("MemCatHint").Text = meta[1];
            F<TextBlock>("MemTitleLbl").Text = meta[2];
            F<TextBlock>("MemBodyLbl").Text = meta[3];
        }
        // 列表虚拟化+数据模板(只接一次): 先显示100条, 滚到底再续100条
        void EnsureMemList()
        {
            if (memListWired) return;
            memListWired = true;
            ListBox lb = F<ListBox>("MemList");
            // 虚拟化在 XAML 里设: Measure 后代码里改 VirtualizationMode 会崩 (真机验出)
            FrameworkElementFactory sp = new FrameworkElementFactory(typeof(StackPanel));
            FrameworkElementFactory head = new FrameworkElementFactory(typeof(StackPanel));
            head.SetValue(StackPanel.OrientationProperty, Orientation.Horizontal);
            FrameworkElementFactory t = new FrameworkElementFactory(typeof(TextBlock));
            t.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("DispTitle"));
            t.SetValue(TextBlock.FontSizeProperty, 14.0);
            t.SetValue(TextBlock.FontWeightProperty, FontWeights.SemiBold);
            t.SetResourceReference(TextBlock.ForegroundProperty, "Ink");
            t.SetValue(TextBlock.TextTrimmingProperty, TextTrimming.CharacterEllipsis);
            // 420: 最小窗口时标题+徽标(约72)不超出列表内宽(约512), 徽标不被截掉
            t.SetValue(FrameworkElement.MaxWidthProperty, 420.0);
            t.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
            head.AppendChild(t);
            FrameworkElementFactory badge = new FrameworkElementFactory(typeof(Border));
            badge.SetBinding(UIElement.VisibilityProperty, new System.Windows.Data.Binding("BadgeVis"));
            badge.SetResourceReference(Border.BackgroundProperty, "AccentSoft");
            badge.SetValue(Border.CornerRadiusProperty, new CornerRadius(12));
            badge.SetValue(Border.PaddingProperty, new Thickness(8, 4, 8, 4));
            badge.SetValue(FrameworkElement.MarginProperty, new Thickness(8, 0, 0, 0));
            badge.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
            FrameworkElementFactory bt = new FrameworkElementFactory(typeof(TextBlock));
            bt.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("BadgeText"));
            bt.SetValue(TextBlock.FontSizeProperty, 12.0);
            bt.SetValue(TextBlock.FontWeightProperty, FontWeights.SemiBold);
            bt.SetResourceReference(TextBlock.ForegroundProperty, "AccentText");
            badge.AppendChild(bt);
            head.AppendChild(badge);
            sp.AppendChild(head);
            FrameworkElementFactory b = new FrameworkElementFactory(typeof(TextBlock));
            b.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("DispBody"));
            b.SetBinding(UIElement.VisibilityProperty, new System.Windows.Data.Binding("BodyVis"));
            b.SetValue(TextBlock.FontSizeProperty, 13.0);
            b.SetResourceReference(TextBlock.ForegroundProperty, "Ink2");
            b.SetValue(TextBlock.TextWrappingProperty, TextWrapping.Wrap);
            b.SetValue(TextBlock.LineHeightProperty, 20.0);
            b.SetValue(FrameworkElement.MarginProperty, new Thickness(0, 4, 0, 0));
            sp.AppendChild(b);
            FrameworkElementFactory m = new FrameworkElementFactory(typeof(TextBlock));
            m.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("DispMeta"));
            m.SetBinding(UIElement.VisibilityProperty, new System.Windows.Data.Binding("MetaVis"));
            m.SetValue(TextBlock.FontSizeProperty, 12.0);
            m.SetResourceReference(TextBlock.ForegroundProperty, "Muted");
            m.SetValue(System.Windows.Documents.Typography.NumeralAlignmentProperty,
                FontNumeralAlignment.Tabular);
            m.SetValue(FrameworkElement.MarginProperty, new Thickness(0, 4, 0, 0));
            sp.AppendChild(m);
            DataTemplate dt = new DataTemplate();
            dt.VisualTree = sp;
            lb.ItemTemplate = dt;
            lb.ItemsSource = memShown;
            lb.AddHandler(ScrollViewer.ScrollChangedEvent, new ScrollChangedEventHandler(
                delegate(object s, ScrollChangedEventArgs e)
                {
                    if (memShown.Count >= memEntries.Count) return;
                    if (e.ExtentHeight > 0 && e.VerticalOffset + e.ViewportHeight >= e.ExtentHeight - 60)
                        ShowMoreMem();
                }));
        }
        void ShowMoreMem()
        {
            int target = Math.Min(memEntries.Count, memShown.Count + 100);
            for (int i = memShown.Count; i < target; i++) memShown.Add(memEntries[i]);
            ApplyMemMsg();
        }
        void ApplyMemMsg()
        {
            string s = memMsgBase;
            if (!memLoading && memEntries.Count > memShown.Count)
                s += (s != "" ? "；" : "") + "共" + memEntries.Count + "条，先显示" + memShown.Count + "条，往下滚继续加载";
            F<TextBlock>("MemMsg").Text = s;
        }
        // 只渲染: 计数不构建 + 当前分类构建一次 + 列表上限100条续载, 不读文件
        void RenderMemory()
        {
            EnsureMemList();
            UpdateMemCatHeader();
            memEntries = BuildMemEntries(memCat);
            memShown.Clear();
            int show = Math.Min(100, memEntries.Count);
            for (int i = 0; i < show; i++) memShown.Add(memEntries[i]);
            F<TextBlock>("MemEmpty").Visibility = memEntries.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
            F<TextBox>("MemTitle").Text = "";
            F<TextBox>("MemBody").Text = "";
            F<TextBox>("MemTitle").IsReadOnly = false;
            F<TextBox>("MemBody").IsReadOnly = false;
            F<Button>("BtnMemSave").IsEnabled = false;
            F<Button>("BtnMemDelete").IsEnabled = false;
            memMsgBase = BotRunning() ? "机器人运行中，改动可能被它覆盖，建议停下再改" : "";
            ApplyMemMsg();
        }
        void RefreshMemory()
        {
            UpdateMemCatHeader(); // 先响应点击, 标题/分类立刻切换
            if (MemCacheHit()) { RenderMemory(); return; } // 文件没变: 不重读, 直接渲染
            if (memLoading) { memMsgBase = "加载中…"; ApplyMemMsg(); return; }
            memLoading = true;
            int gen = ++memGen;
            string mf = MemFile(), kf = KnowFile(), bf = BundledFile();
            string ms = FileStamp(mf), ks = FileStamp(kf), bs = FileStamp(bf);
            memMsgBase = "加载中…"; ApplyMemMsg();
            Thread th = new Thread(new ThreadStart(delegate
            {
                Dictionary<string, object> md = ReadJsonDoc(mf);
                Dictionary<string, object> kd = ReadJsonDoc(kf);
                Dictionary<string, object> bd = ReadJsonDoc(bf);
                win.Dispatcher.BeginInvoke(new Action(delegate
                {
                    memLoading = false;
                    if (gen != memGen) return; // 已被同步加载/新一轮取代
                    memDoc = md; knowDoc = kd; memStamp = ms; knowStamp = ks; memBase = CloneDoc(md); knowBase = CloneDoc(kd);
                    SetBundled(bd, bs);
                    RenderMemory(); // 按当前分类渲染(加载途中切分类也对)
                }));
            }));
            th.IsBackground = true; th.Start();
        }
        void RefreshMemorySync() { EnsureMemLoadedSync(); RenderMemory(); }
        MemEntry SelectedMem()
        {
            return F<ListBox>("MemList").SelectedItem as MemEntry;
        }
        void FillMemEditor()
        {
            MemEntry e = SelectedMem();
            if (e == null) return;
            F<TextBox>("MemTitle").Text = e.Title;
            F<TextBox>("MemBody").Text = e.Body;
            // 基础生存默认知识界面锁定: 只读, 保存/删除禁用
            F<TextBox>("MemTitle").IsReadOnly = e.Locked;
            F<TextBox>("MemBody").IsReadOnly = e.Locked;
            F<Button>("BtnMemSave").IsEnabled = !e.Locked;
            F<Button>("BtnMemDelete").IsEnabled = !e.Locked;
            if (e.Locked) MemSay("基础生存默认知识，默认自带已锁定，不能删除或修改");
        }
        bool ParsePlaceBody(string body, out string x, out string z, out string note)
        {
            x = ""; z = ""; note = "";
            Match m = Regex.Match(body ?? "", @"(-?\d+)\s*[,，]\s*(-?\d+)\s*[；;]?\s*(.*)");
            if (!m.Success) return false;
            x = m.Groups[1].Value; z = m.Groups[2].Value; note = m.Groups[3].Value.Trim();
            return true;
        }
        Dictionary<string, object> NewMemObj(params string[] kv)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            for (int i = 0; i + 1 < kv.Length; i += 2) d[kv[i]] = kv[i + 1];
            return d;
        }
        string NowIso() { return DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"); }
        void MemSay(string s) { memMsgBase = s; ApplyMemMsg(); }

        void AddMemory()
        {
            string title = F<TextBox>("MemTitle").Text.Trim();
            string body = F<TextBox>("MemBody").Text.Trim();
            EnsureMemLoadedSync();
            if (memCat == "players")
            {
                if (title == "") { MemSay("先填玩家名字"); return; }
                DocArr(memDoc, "playerNotes").Add(NewMemObj("name", title, "note", body, "at", NowIso()));
                ArrayList known = DocArr(memDoc, "knownPlayers");
                bool has = false;
                foreach (object o in known) if (o != null && o.ToString() == title) has = true;
                if (!has) known.Add(title);
            }
            else if (memCat == "places")
            {
                string x, z, note;
                if (title == "") { MemSay("先填地点名"); return; }
                if (!ParsePlaceBody(body, out x, out z, out note)) { MemSay("坐标格式不对，填「X, Z；备注」"); return; }
                Dictionary<string, object> p = NewMemObj("name", title, "note", note, "at", NowIso());
                p["category"] = PlaceCategory(title, note);
                p["x"] = ToInt(x, 0); p["z"] = ToInt(z, 0);
                DocArr(memDoc, "places").Add(p);
            }
            else if (memCat == "lessons" || memCat == "plans")
            {
                if (body == "") { MemSay("先填内容"); return; }
                DocArr(memDoc, memCat).Add(NewMemObj("at", NowIso(), "from", title, "text", body));
            }
            else if (memCat == "knowledge")
            {
                if (title == "" || body == "") { MemSay("知识点和内容都要填"); return; }
                if (IsDefaultKnowledge(title)) { MemSay("基础生存默认知识已锁定，不能修改"); return; }
                knowDoc[title] = new Dictionary<string, object> { { "text", body }, { "source", "玩家教学" }, { "url", "" } };
                WriteJsonDoc(KnowFile(), knowDoc);
                RefreshMemory(); MemSay("已记住");
                return;
            }
            WriteJsonDoc(MemFile(), memDoc);
            RefreshMemory(); MemSay("已记住");
        }

        void SaveMemoryEdit()
        {
            MemEntry e = SelectedMem();
            if (e == null) { MemSay("先在上面选一条再改"); return; }
            if (e.Locked) { MemSay("基础生存默认知识已锁定，不能修改"); return; }
            string title = F<TextBox>("MemTitle").Text.Trim();
            string body = F<TextBox>("MemBody").Text.Trim();
            if (e.Source == "playerNotes")
            {
                if (title == "") { MemSay("名字不能空"); return; }
                Dictionary<string, object> n = DocArr(memDoc, "playerNotes")[e.Index] as Dictionary<string, object>;
                if (n != null) { n["name"] = title; n["note"] = body; }
            }
            else if (e.Source == "knownPlayers")
            {
                if (title == "") { MemSay("名字不能空"); return; }
                DocArr(memDoc, "knownPlayers")[e.Index] = title;
                if (body != "")
                    DocArr(memDoc, "playerNotes").Add(NewMemObj("name", title, "note", body, "at", NowIso()));
            }
            else if (e.Source == "places" || e.Source == "markedLocation" || e.Source == "home")
            {
                string x, z, note;
                if (!ParsePlaceBody(body, out x, out z, out note)) { MemSay("坐标格式不对，填「X, Z；备注」"); return; }
                if (e.Source == "places")
                {
                    Dictionary<string, object> p = DocArr(memDoc, "places")[e.Index] as Dictionary<string, object>;
                    if (p != null) { p["name"] = title; p["category"] = PlaceCategory(title, note); p["x"] = ToInt(x, 0); p["z"] = ToInt(z, 0); p["note"] = note; }
                }
                else if (e.Source == "markedLocation")
                {
                    Dictionary<string, object> m = NewMemObj("note", note);
                    m["x"] = ToInt(x, 0); m["z"] = ToInt(z, 0);
                    memDoc["markedLocation"] = m;
                    F<TextBox>("TxtMarkX").Text = x; F<TextBox>("TxtMarkZ").Text = z;
                    SaveSettings();
                }
                else
                {
                    F<TextBox>("TxtHomeX").Text = x; F<TextBox>("TxtHomeZ").Text = z;
                    SaveSettings();
                }
            }
            else if (e.Source == "lessons" || e.Source == "plans" || e.Source == "taught")
            {
                if (body == "") { MemSay("内容不能空"); return; }
                Dictionary<string, object> o = DocArr(memDoc, e.Source)[e.Index] as Dictionary<string, object>;
                if (o != null)
                {
                    o["text"] = body;
                    if (e.Source == "plans") o["from"] = title;
                }
            }
            else if (e.Source == "knowledge")
            {
                if (title == "" || body == "") { MemSay("知识点和内容都要填"); return; }
                Dictionary<string, object> prev = knowDoc.ContainsKey(e.RefKey) ? knowDoc[e.RefKey] as Dictionary<string, object> : null;
                if (title != e.RefKey) knowDoc.Remove(e.RefKey);
                if (prev != null) { prev["text"] = body; knowDoc[title] = prev; }
                else knowDoc[title] = new Dictionary<string, object> { { "text", body }, { "source", "玩家教学" }, { "url", "" } };
                WriteJsonDoc(KnowFile(), knowDoc);
                RefreshMemory(); MemSay("已保存");
                return;
            }
            WriteJsonDoc(MemFile(), memDoc);
            RefreshMemory(); MemSay("已保存");
        }

        string PlaceCategory(string title, string note)
        {
            string t = (title ?? "") + " " + (note ?? "");
            if (t.Contains("生电")) return "tech_base";
            if (t.Contains("生存基地")) return "survival_base";
            if (t.Contains("刷怪塔")) return "mob_farm";
            if (t.Contains("农场")) return "farm";
            if (t.Contains("矿洞")) return "mine";
            if (t.Contains("村庄")) return "village";
            if (t.Contains("传送门")) return "portal";
            if ((title ?? "").Trim() == "家") return "home";
            if (t.Contains("基地")) return "base";
            return "other";
        }

        void DeleteMemory()
        {
            MemEntry e = SelectedMem();
            if (e == null) { MemSay("先在上面选一条再删"); return; }
            if (e.Locked) { MemSay("基础生存默认知识已锁定，不能删除"); return; }
            string label = e.Title != "" ? e.Title : Trunc(e.Body, 20);
            if (MessageBox.Show("删除这条记忆？\n\n" + label, "BlockBuddy 记忆",
                MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
            if (e.Source == "knowledge")
            {
                knowDoc.Remove(e.RefKey);
                WriteJsonDoc(KnowFile(), knowDoc);
            }
            else if (e.Source == "markedLocation")
            {
                memDoc.Remove("markedLocation");
                WriteJsonDoc(MemFile(), memDoc);
            }
            else if (e.Source == "home")
            {
                F<TextBox>("TxtHomeX").Text = ""; F<TextBox>("TxtHomeZ").Text = "";
                SaveSettings();
            }
            else
            {
                ArrayList arr = DocArr(memDoc, e.Source);
                if (e.Index >= 0 && e.Index < arr.Count) arr.RemoveAt(e.Index);
                WriteJsonDoc(MemFile(), memDoc);
            }
            RefreshMemory(); MemSay("已删除");
        }

        // AI 决策时注入的长期记忆摘要 (与 server.js 同一份规则)
        string MemorySummary()
        {
            try
            {
                Dictionary<string, object> mem = MemCacheHit() ? memDoc : ReadJsonDoc(MemFile());
                List<string> parts = new List<string>();
                ArrayList notes = DocArr(mem, "playerNotes");
                foreach (object o in notes)
                {
                    Dictionary<string, object> n = o as Dictionary<string, object>;
                    if (n != null && DStr(n, "note") != "")
                        parts.Add("玩家" + DStr(n, "name") + ": " + Trunc(DStr(n, "note"), 60));
                }
                ArrayList places = DocArr(mem, "places");
                foreach (object o in places)
                {
                    Dictionary<string, object> p = o as Dictionary<string, object>;
                    if (p != null) parts.Add("地点" + DStr(p, "name") + "(" + DStr(p, "category") + ")在" + DStr(p, "x") + "," + DStr(p, "z"));
                }
                object mv;
                if (mem.TryGetValue("markedLocation", out mv) && mv is Dictionary<string, object>)
                {
                    Dictionary<string, object> m = (Dictionary<string, object>)mv;
                    parts.Add("标记地点" + DStr(m, "x") + "," + DStr(m, "z") + "(先不去)");
                }
                ArrayList lessons = DocArr(mem, "lessons");
                for (int i = Math.Max(0, lessons.Count - 5); i < lessons.Count; i++)
                {
                    Dictionary<string, object> e = lessons[i] as Dictionary<string, object>;
                    if (e != null) parts.Add("教训: " + Trunc(DStr(e, "text"), 60));
                }
                ArrayList plans = DocArr(mem, "plans");
                if (plans.Count > 0)
                {
                    Dictionary<string, object> e = plans[plans.Count - 1] as Dictionary<string, object>;
                    if (e != null) parts.Add("最近计划: " + Trunc(DStr(e, "text"), 80));
                }
                ArrayList taught = DocArr(mem, "taught");
                for (int i = Math.Max(0, taught.Count - 5); i < taught.Count; i++)
                {
                    Dictionary<string, object> e = taught[i] as Dictionary<string, object>;
                    if (e != null) parts.Add("玩家教过: " + Trunc(DStr(e, "text"), 60));
                }
                if (parts.Count > 24) parts = parts.GetRange(0, 24);
                return parts.Count == 0 ? "" : string.Join("；", parts.ToArray());
            }
            catch { return ""; }
        }


        // 记忆页自测: 对真实 memory.json 做添加->修改->删除往返, 测完清理, 结果写 memtest.log
        void MemSelfTest()
        {
            string log = "";
            try
            {
                memCat = "lessons";
                RefreshMemorySync();
                int before = memEntries.Count;
                F<TextBox>("MemTitle").Text = "自测";
                F<TextBox>("MemBody").Text = "记忆页自测条目（测完自动删）";
                AddMemory();
                bool added = memEntries.Count == before + 1;
                // 选中刚加的条目 (lessons 新的在前, 第一条)
                F<ListBox>("MemList").SelectedIndex = 0;
                FillMemEditor();
                F<TextBox>("MemBody").Text = "记忆页自测条目已修改（测完自动删）";
                SaveMemoryEdit();
                bool edited = memEntries.Count == before + 1 && memEntries[0].Body.Contains("已修改");
                F<ListBox>("MemList").SelectedIndex = 0;
                // 跳过确认框直接删: 复刻 DeleteMemory 的删除段
                MemEntry e = SelectedMem();
                ArrayList arr = DocArr(memDoc, e.Source);
                arr.RemoveAt(e.Index);
                WriteJsonDoc(MemFile(), memDoc);
                RefreshMemory();
                bool deleted = memEntries.Count == before;
                log = "before=" + before + " added=" + added + " edited=" + edited + " deleted=" + deleted
                    + " players=" + BuildMemEntries("players").Count
                    + " places=" + BuildMemEntries("places").Count
                    + " plans=" + BuildMemEntries("plans").Count
                    + " knowledge=" + BuildMemEntries("knowledge").Count
                    + " summaryLen=" + MemorySummary().Length;
            }
            catch (Exception ex) { log = "FAIL " + ex; }
            try { File.WriteAllText(Path.Combine(appDir, "memtest.log"), log); } catch { }
            Environment.Exit(log.Contains("added=True") && log.Contains("deleted=True") ? 0 : 1);
        }

        // ---------- 状态 ----------
        string tailCacheFile = "", tailCacheStamp = "";
        string[] tailCacheLines = null;
        string[] Tail(string file, int n)
        {
            string stamp = FileStamp(file);
            if (tailCacheLines != null && tailCacheFile == file && tailCacheStamp == stamp)
            {
                int s0 = Math.Max(0, tailCacheLines.Length - n);
                string[] slice = new string[tailCacheLines.Length - s0];
                Array.Copy(tailCacheLines, s0, slice, 0, slice.Length);
                return slice;
            }
            try
            {
                // 共享读尾部256KB: 日志被面板/机器人写着也能读, 不整文件读卡界面
                using (FileStream fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    long len = Math.Min(fs.Length, 256 * 1024);
                    fs.Seek(fs.Length - len, SeekOrigin.Begin);
                    byte[] buf = new byte[len];
                    int read = 0;
                    while (read < len) { int r = fs.Read(buf, read, (int)len - read); if (r <= 0) break; read += r; }
                    string[] lines = Encoding.UTF8.GetString(buf, 0, read).Split('\n');
                    List<string> keep = new List<string>();
                    foreach (string l in lines) if (l.Trim() != "") keep.Add(l.TrimEnd('\r'));
                    tailCacheFile = file; tailCacheStamp = stamp; tailCacheLines = keep.ToArray();
                    int start = Math.Max(0, keep.Count - n);
                    return keep.GetRange(start, keep.Count - start).ToArray();
                }
            }
            catch { return new string[0]; }
        }
        string statusSig = "", statusPlan = "", statusPlanStamp = "";
        static string SkillCn(string s)
        {
            switch (s)
            {
                case "hunt": return "打猎找食"; case "collect_log": return "砍树";
                case "collect_stone": return "挖石头"; case "collect": return "采集";
                case "craft": return "合成"; case "smelt": return "烤肉/冶炼";
                case "eat": return "吃东西"; case "flee": return "逃跑保命";
                case "hide": return "躲藏避险"; case "sleep": return "睡觉设重生点";
                case "camp": return "建营地"; case "store_food": return "存粮食进箱";
                case "retrieve_food": return "去箱子取食"; case "store": return "存东西进箱";
                case "retrieve": return "去箱子取东西"; case "develop": return "自主发育";
                case "fight": return "打怪"; case "mine": case "mine_system": return "挖矿";
                case "escape": return "脱困"; case "go_home": return "回营地";
                case "follow": return "跟随玩家"; case "come": return "去玩家身边";
                case "inspect_chest": return "查看箱子"; case "respawn_safe": return "重生后保命";
                case "leave_danger": return "撤离危险区"; case "travel": return "赶路";
                case "fish": return "钓鱼"; case "farm": return "种田";
                default: return s;
            }
        }
        void RefreshStatus()
        {
            bool running = BotRunning();
            // 状态签名没变(日志/memory/运行态/设置/日志页可见性)就跳过: 不重解析、不重写日志框
            string sig = running + "|" + FileStamp(logFile) + "|"
                + FileStamp(Path.Combine(S("coreDir"), "bot.log")) + "|"
                + FileStamp(Path.Combine(S("coreDir"), "memory.json")) + "|"
                + S("serverHost") + "|" + S("serverPort") + "|" + S("botName") + "|"
                + B("aiEnabled") + "|" + (S("aiApiKey") != "" ? "k" : "") + "|"
                + F<Grid>("PageLog").Visibility;
            if (sig == statusSig) return;
            statusSig = sig;
            string[] lines = Tail(logFile, 400);
            if (lines.Length == 0) lines = Tail(Path.Combine(S("coreDir"), "bot.log"), 200);
            string pos = "-", hp = "-", food = "-", plan = "", auditMain = "-", auditCur = "-", auditBlock = "-", auditScore = "-", devAction = "", devItem = "", devReason = "", skillNow = ""; int huntZero = 0;
            bool spawned = false;
            DateTime lastHeartbeatUtc = DateTime.MinValue;
            List<string> chat = new List<string>();
            foreach (string l in lines)
            {
                Match hb = l.Contains("[heartbeat]")
                    ? Regex.Match(l, @"\[heartbeat\]\s*(-?\d+),(-?\d+),(-?\d+)\s+hp\s+([\d.]+)\s+food\s+(\d+)")
                    : Match.Empty;
                if (hb.Success)
                {
                    pos = hb.Groups[1].Value + ", " + hb.Groups[2].Value + ", " + hb.Groups[3].Value;
                    hp = hb.Groups[4].Value; food = hb.Groups[5].Value;
                    spawned = true;
                    Match ts = Regex.Match(l, @"^\[([0-9T:\.\-]+Z)\]");
                    DateTime parsed;
                    if (ts.Success && DateTime.TryParse(ts.Groups[1].Value, null,
                        System.Globalization.DateTimeStyles.AdjustToUniversal, out parsed))
                        lastHeartbeatUtc = parsed;
                }
                if (l.Contains("spawned as")) spawned = true;
                if (l.Contains("[bot] disconnected") || l.Contains("[bot] kicked")) spawned = false;
                if (l.Contains("[主线]")) { int i = l.IndexOf("[主线]"); auditMain = l.Substring(i + 4).Trim(); }
                if (l.Contains("[评分]")) { int i = l.IndexOf("[评分]"); auditScore = l.Substring(i + 4).Trim(); if (auditScore.Length > 150) auditScore = auditScore.Substring(0, 150); }
                if (l.Contains("[develop]") && l.Contains("下一步")) { int i = l.IndexOf("下一步"); auditCur = l.Substring(i + 3).Trim(); if (auditCur.Length > 90) auditCur = auditCur.Substring(0, 90);
                    Match dm = Regex.Match(l, @"\[develop\] 阶段\S+ 下一步\s*(\S+)(?:\s+(\S+))?:\s*(.*)");
                    if (dm.Success) { devAction = dm.Groups[1].Value; devItem = dm.Groups[2].Value; devReason = dm.Groups[3].Value.Trim(); if (devReason.Length > 90) devReason = devReason.Substring(0, 90); } }
                { Match sm = Regex.Match(l, @"\[skill\] 开始\s+(\S+)"); if (sm.Success) skillNow = sm.Groups[1].Value; }
                if (l.Contains("[skill-result]") && l.Contains("\"skill\":\"hunt\"") && l.Contains("打猎0只")) huntZero++;
                if (l.Contains("[chat]"))
                {
                    Match c = Regex.Match(l, @"\[chat\]\s*<([^>]+)>\s*(.*)");
                    if (c.Success) chat.Add("<" + c.Groups[1].Value + "> " + c.Groups[2].Value);
                }
            }
            string planFile = Path.Combine(S("coreDir"), "memory.json");
            string planStamp = FileStamp(planFile);
            if (planStamp != statusPlanStamp)
            {
                statusPlanStamp = planStamp; statusPlan = "";
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> mem = js.Deserialize<Dictionary<string, object>>(
                        File.ReadAllText(planFile, Encoding.UTF8));
                    object dev;
                    if (mem.TryGetValue("development", out dev) && dev is Dictionary<string, object>)
                    {
                        object stage;
                        if (((Dictionary<string, object>)dev).TryGetValue("stage", out stage))
                            statusPlan = "发育阶段 " + stage;
                    }
                }
                catch { }
            }
            plan = statusPlan;
            // 心跳兜底: 90秒内有心跳就是在服里, 进程文件读不到也不误报没运行
            if (!running && spawned && (DateTime.UtcNow - lastHeartbeatUtc).TotalSeconds < 90 &&
                (DateTime.UtcNow - stoppedAtUtc).TotalSeconds > 120)
                running = true;
            if (!running) { pos = "-"; hp = "-"; food = "-"; spawned = false; }
            string stateText = running ? (spawned ? "已进服" : "启动中") : "没运行";
            string aiMode = B("aiEnabled") && S("aiApiKey") != "" ? "云端 AI 已启用" : "基础模式（没填云端 API 密钥也能玩）";
            F<TextBlock>("TopStatus").Text = stateText;
            Color dotColor = !running ? Color.FromRgb(0x8A, 0x8D, 0x7E)
                : spawned ? Color.FromRgb(0x4C, 0x8C, 0x3A) : Color.FromRgb(0xC0, 0x39, 0x2B);
            // 启动中用琥珀色, 没运行灰色, 已进服绿色
            if (running && !spawned) dotColor = Color.FromRgb(0xD4, 0x8B, 0x0F);
            F<System.Windows.Shapes.Ellipse>("StatusDot").Fill = new SolidColorBrush(dotColor);
            F<System.Windows.Shapes.Ellipse>("SideDot").Fill = new SolidColorBrush(dotColor);
            F<Button>("BtnStop").IsEnabled = running;
            F<Button>("BtnLaunch").IsEnabled = !running;
            string host = S("serverHost");
            F<TextBlock>("LaunchSub").Text = running ? ("机器人" + stateText + " · " + S("botName"))
                : host == "" ? "未填服务器地址" : (S("botName") + " → " + host + ":" + S("serverPort"));
            F<TextBlock>("SideStatus").Text = "运行状态：" + stateText;
            F<TextBlock>("SidePos").Text = "位置：" + pos;
            auditBlock = huntZero >= 2 ? "猎区零收获" + huntZero + "轮，扩圈探索/换食物来源"
                : auditMain.Contains("食物16←当前") ? "食物储备卡点，先烤肉到16"
                : auditMain.Contains("石套←当前") ? "石套未齐，先挖石合成核心件"
                : auditMain.Contains("营地←当前") ? "营地/床未建成" : "主线推进中";
            // 首页目标卡: 真实日志派生, 没运行/没数据如实显示不编造
            string doingSkill = (skillNow != "" && skillNow != "develop") ? skillNow : devAction;
            string seg = ""; { Match gm = Regex.Match(auditMain, @"\S*←当前[^\s]*"); if (gm.Success) seg = gm.Value.Replace("←当前", ""); }
            F<TextBlock>("GoalText").Text = !running ? "还没启动机器人"
                : seg != "" ? "主线推进到「" + seg + "」这一步"
                : auditMain != "-" ? "主线：" + auditMain : "暂无主线日志（启动后生成）";
            F<TextBlock>("DoingText").Text = !running ? "-"
                : doingSkill != "" ? SkillCn(doingSkill) + (devItem != "" && doingSkill == devAction ? "（" + devItem + "）" : "")
                : "暂无正在执行的技能";
            F<TextBlock>("WhyText").Text = !running ? "-" : (devReason != "" ? devReason : auditBlock);
            F<TextBlock>("NextText").Text = !running ? "-" : "做完这步按主线重新评估；当前卡点：" + auditBlock;
            F<TextBlock>("StatText").Text =
                "运行状态：" + stateText + "\n大脑模式：" + aiMode +
                "\n位置：" + pos + "    血量/饥饿：" + hp + " / " + food +
                "\n当前计划：" + (plan == "" ? "-" : plan) +
                "\n行为审计 评分：" + auditScore;
            List<string> logLines = new List<string>();
            if (chat.Count > 0) { logLines.AddRange(chat.GetRange(Math.Max(0, chat.Count - 30), Math.Min(30, chat.Count))); logLines.Add(""); }
            logLines.AddRange(Tail(logFile, 60)); // 日志上限: 聊天30+日志60, 且走Tail缓存
            string logText = logLines.Count > 0 ? string.Join("\n", logLines.ToArray()) : "还没聊天记录";
            if (F<TextBox>("TxtLog").Text != logText)
            {
                F<TextBox>("TxtLog").Text = logText;
                if (F<Grid>("PageLog").Visibility == Visibility.Visible) F<TextBox>("TxtLog").ScrollToEnd();
            }
        }
    }
}
