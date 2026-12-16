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
            // 部分显卡驱动下 WPF 硬件加速 3D 会把模型渲染成几条线, 强制软件渲染保 3D 皮肤正常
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
        // 3D
        Viewport3D viewport;
        Model3DGroup rootGroup, headGroup, armR, armL, legR, legL;
        PerspectiveCamera camera;
        double yaw = 0.5, pitch = 0.12, camDist = 58, yawTarget = double.NaN;
        double squash = 0, squashVel = 0, dragDist = 0; bool capeOn = false;
        Model3DGroup capeGroup;
        string animMode = "idle";
        bool dragging; Point lastMouse;
        string curSkin = "卫衣少年.png";
        DispatcherTimer statusTimer;
        bool updatingVersions = false;
        string latestOfficialVersion = "";

        T F<T>(string name) where T : class { return win.FindName(name) as T; }

        string startPage = "", shotPath = "", skinArg = "";
        public MainWin(string[] args)
        {
            foreach (string a in args)
            {
                if (a.StartsWith("--page=")) startPage = a.Substring(7);
                if (a.StartsWith("--shot=")) shotPath = a.Substring(7);
                if (a.StartsWith("--skin=")) skinArg = a.Substring(7);
                if (a == "--front") { yaw = 0; pitch = 0.05; }
                if (a == "--cape") capeOn = true;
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
                DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(420));
                win.BeginAnimation(Window.OpacityProperty, fade);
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
                                "skin=" + curSkin + " viewport=" + viewport.ActualWidth + "x" + viewport.ActualHeight +
                                " bounds=" + rootGroup.Bounds + " children=" + rootGroup.Children.Count +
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
            b["survivalFirst"] = true; b["chatFrequency"] = 5; b["prankFrequency"] = 2;
            b["developmentStage"] = 1; b["buildHouse"] = false; b["homeX"] = ""; b["homeZ"] = "";
            b["markX"] = 1337; b["markZ"] = -1577; b["followDistance"] = 2; b["autoSurvival"] = true;
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["serverHost"] = ""; d["serverPort"] = 25565; d["serverVersion"] = "26.4";
            d["useViaProxy"] = true; d["viaProxyPort"] = 25568; d["botName"] = "BlockBuddy"; d["ownerName"] = "";
            d["coreDir"] = @"D:\ygb13\Documents\work\muse-bot";
            d["aiEnabled"] = false; d["aiBaseUrl"] = "https://api.openai.com/v1"; d["aiApiKey"] = "";
            d["aiModel"] = "gpt-4o-mini"; d["personality"] = "playful"; d["personalityCustom"] = "";
            d["behavior"] = b; d["skin"] = "卫衣少年.png";
            return d;
        }
        void LoadSettings()
        {
            settings = Defaults();
            try
            {
                if (File.Exists(settingsFile))
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> raw = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(settingsFile, Encoding.UTF8));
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
        string CleanKey(string k)
        {
            if (k == null) return "";
            k = k.Trim().Trim('"', '\'', '“', '”');
            k = Regex.Replace(k, @"[\s\u200B-\u200D\uFEFF]", "");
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
            settings["aiBaseUrl"] = F<TextBox>("TxtAiUrl").Text.Trim();
            string key = CleanKey(F<PasswordBox>("TxtAiKey").Password);
            if (key != "") settings["aiApiKey"] = key;
            settings["aiModel"] = F<ComboBox>("CmbAiModel").Text.Trim();
            ComboBoxItem prov = F<ComboBox>("CmbAiProvider").SelectedItem as ComboBoxItem;
            settings["aiProvider"] = prov != null ? prov.Content.ToString() : "DeepSeek";
            ComboBoxItem item = F<ComboBox>("CmbPersonality").SelectedItem as ComboBoxItem;
            settings["personality"] = item != null ? item.Tag.ToString() : "playful";
            settings["personalityCustom"] = F<TextBox>("TxtPersonalityCustom").Text.Trim();
            settings["skin"] = curSkin;
            Dictionary<string, object> b = Beh();
            b["survivalFirst"] = F<CheckBox>("ChkSurvivalFirst").IsChecked == true;
            b["autoSurvival"] = F<CheckBox>("ChkAutoSurvival").IsChecked == true;
            b["buildHouse"] = F<CheckBox>("ChkBuildHouse").IsChecked == true;
            b["chatFrequency"] = ToInt(F<TextBox>("TxtChatFreq").Text, 5);
            b["prankFrequency"] = ToInt(F<TextBox>("TxtPrankFreq").Text, 2);
            b["followDistance"] = ToInt(F<TextBox>("TxtFollow").Text, 2);
            b["developmentStage"] = ToInt(F<TextBox>("TxtStage").Text, 1);
            b["homeX"] = F<TextBox>("TxtHomeX").Text.Trim(); b["homeZ"] = F<TextBox>("TxtHomeZ").Text.Trim();
            b["markX"] = ToInt(F<TextBox>("TxtMarkX").Text, 1337);
            b["markZ"] = ToInt(F<TextBox>("TxtMarkZ").Text, -1577);
            JavaScriptSerializer js = new JavaScriptSerializer();
            File.WriteAllText(settingsFile, js.Serialize(settings), new UTF8Encoding(false));
            F<TextBlock>("RunMsg").Text = "设置已保存";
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
            if (S("aiApiKey") != "")
                F<TextBlock>("AiMsg").Text = "已保存密钥（长度 " + CleanKey(S("aiApiKey")).Length + "），留空不改，填新密钥会覆盖。";
            string aiModel = S("aiModel");
            if (aiModel == "deepseek" || aiModel == "") aiModel = S("aiBaseUrl").Contains("deepseek") ? "deepseek-chat" : aiModel;
            F<ComboBox>("CmbAiModel").Text = aiModel;
            foreach (ComboBoxItem it in F<ComboBox>("CmbAiProvider").Items)
                if (it.Tag.ToString() == S("aiBaseUrl") || it.Content.ToString() == S("aiProvider"))
                    F<ComboBox>("CmbAiProvider").SelectedItem = it;
            foreach (ComboBoxItem it in F<ComboBox>("CmbPersonality").Items)
                if (it.Tag.ToString() == S("personality")) F<ComboBox>("CmbPersonality").SelectedItem = it;
            F<TextBox>("TxtPersonalityCustom").Text = S("personalityCustom");
            F<CheckBox>("ChkSurvivalFirst").IsChecked = BB("survivalFirst");
            F<CheckBox>("ChkAutoSurvival").IsChecked = BB("autoSurvival");
            F<CheckBox>("ChkBuildHouse").IsChecked = BB("buildHouse");
            F<TextBox>("TxtChatFreq").Text = BS("chatFrequency");
            F<TextBox>("TxtPrankFreq").Text = BS("prankFrequency");
            F<TextBox>("TxtFollow").Text = BS("followDistance");
            F<TextBox>("TxtStage").Text = BS("developmentStage");
            F<TextBox>("TxtHomeX").Text = BS("homeX"); F<TextBox>("TxtHomeZ").Text = BS("homeZ");
            F<TextBox>("TxtMarkX").Text = BS("markX"); F<TextBox>("TxtMarkZ").Text = BS("markZ");
            foreach (ComboBoxItem it in F<ComboBox>("CmbSkinModel").Items)
                if (it.Tag.ToString() == (S("skinModel") == "" ? "auto" : S("skinModel")))
                    F<ComboBox>("CmbSkinModel").SelectedItem = it;
        }

        // ---------- 界面 ----------
        void ShowPage(string page, string title)
        {
            string[] pages = { "PageHome", "PageSkin", "PageSettings", "PageAi", "PageMemory", "PageLog" };
            foreach (string p in pages)
            {
                FrameworkElement el = F<FrameworkElement>(p);
                bool on = p == page;
                if (on && el.Visibility != Visibility.Visible)
                {
                    el.Visibility = Visibility.Visible;
                    el.Opacity = 0;
                    TranslateTransform tt = new TranslateTransform(0, 14);
                    el.RenderTransform = tt;
                    DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(320));
                    fade.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
                    DoubleAnimation rise = new DoubleAnimation(14, 0, TimeSpan.FromMilliseconds(320));
                    rise.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
                    el.BeginAnimation(UIElement.OpacityProperty, fade);
                    tt.BeginAnimation(TranslateTransform.YProperty, rise);
                }
                else if (!on) el.Visibility = Visibility.Collapsed;
            }
            F<TextBlock>("PageTitle").Text = title;
            string sub = page == "PageHome" ? "选好服务器，点启动就能进服陪玩"
                : page == "PageSkin" ? "选一款皮肤，或导入你自己的 MC 皮肤"
                : page == "PageSettings" ? "性格和行为都在这里调，改完保存"
                : page == "PageAi" ? "AI 只走云端 API，不填密钥用基础模式陪玩"
                : page == "PageMemory" ? "它记住的玩家、地点、教训、计划和知识都在这里"
                : "游戏聊天和机器人日志都在这里";
            try { F<TextBlock>("PageSub").Text = sub; } catch { }
            string[] navs = { "NavHome", "NavSkin", "NavSettings", "NavAi", "NavMemory", "NavLog" };
            for (int i = 0; i < navs.Length; i++)
            {
                Button btn = F<Button>(navs[i]);
                bool on = pages[i] == page;
                btn.Background = on ? new SolidColorBrush(Color.FromRgb(0x45, 0x4E, 0x40)) : Brushes.Transparent;
                btn.Foreground = on ? new SolidColorBrush(Color.FromRgb(0xF2, 0xF3, 0xEC)) : new SolidColorBrush(Color.FromRgb(0xC7, 0xCB, 0xC0));
                btn.Tag = on ? "on" : "";
                btn.FontWeight = on ? FontWeights.Bold : FontWeights.Normal;
            }
        }
        void WireUi()
        {
            F<Button>("NavHome").Click += delegate { ShowPage("PageHome", "首页启动"); };
            F<Button>("NavSkin").Click += delegate { ShowPage("PageSkin", "皮肤衣柜"); };
            F<Button>("NavSettings").Click += delegate { ShowPage("PageSettings", "服务器与行为"); };
            F<Button>("NavAi").Click += delegate { ShowPage("PageAi", "AI 大脑"); };
            F<Button>("NavMemory").Click += delegate { ShowPage("PageMemory", "记忆"); RefreshMemory(); };
            F<Button>("NavLog").Click += delegate { ShowPage("PageLog", "聊天与日志"); RefreshStatus(); };
            ShowPage("PageHome", "首页启动");
            if (startPage == "ai") ShowPage("PageAi", "AI 大脑");
            else if (startPage == "skin") ShowPage("PageSkin", "皮肤衣柜");
            else if (startPage == "settings") ShowPage("PageSettings", "服务器与行为");
            else if (startPage == "memory") { ShowPage("PageMemory", "记忆"); RefreshMemory(); }
            else if (startPage == "log") ShowPage("PageLog", "聊天与日志");
            F<Button>("BtnMin").Click += delegate { win.WindowState = WindowState.Minimized; };
            F<Button>("BtnClose").Click += delegate { win.Close(); };
            F<Grid>("TitleBar").MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            { if (e.ButtonState == MouseButtonState.Pressed) win.DragMove(); };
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
                yaw += (p.X - lastMouse.X) * 0.012;
                pitch = Math.Max(-1.2, Math.Min(1.2, pitch + (p.Y - lastMouse.Y) * 0.012));
                lastMouse = p;
            };
            host.MouseLeftButtonUp += delegate {
                dragging = false; host.ReleaseMouseCapture();
                if (dragDist < 6) squashVel = -3.2; // 点击压扁, 弹簧回弹 (FCL 式交互)
                else if (F<CheckBox>("ChkAutoRotate").IsChecked != true) yawTarget = 0.5; // 松手回正到展示角度
            };
            host.MouseWheel += delegate(object s, MouseWheelEventArgs e)
            { camDist = Math.Max(34, Math.Min(110, camDist - e.Delta * 0.05)); };
        }

        // ---------- 3D 皮肤 ----------
        void Build3D()
        {
            viewport = F<Viewport3D>("SkinViewport");
            RenderOptions.SetBitmapScalingMode(viewport, BitmapScalingMode.NearestNeighbor);
            camera = new PerspectiveCamera(new Point3D(0, 17, camDist), new Vector3D(0, 0, -1), new Vector3D(0, 1, 0), 42);
            camera.NearPlaneDistance = 1; camera.FarPlaneDistance = 300;
            viewport.Camera = camera;
            Model3DGroup lights = new Model3DGroup();
            lights.Children.Add(new AmbientLight(Color.FromRgb(232, 232, 232)));
            lights.Children.Add(new DirectionalLight(Color.FromRgb(90, 90, 90), new Vector3D(-0.4, -0.8, -1)));
            viewport.Children.Add(new ModelVisual3D { Content = lights });
            rootGroup = new Model3DGroup();
            viewport.Children.Add(new ModelVisual3D { Content = rootGroup });
            CompositionTarget.Rendering += delegate { Animate3D(); };
        }
        MeshGeometry3D BoxMesh(double w, double h, double d, double u, double v, double imgH, BitmapSource alphaBmp, double pw, double ph, double pd)
        {
            double x = w / 2, y = h / 2, z = d / 2;
            double[][] uv = new double[][]
            {
                Rect(u + pd, v, pw, pd, imgH), Rect(u + pd + pw, v, pw, pd, imgH),
                Rect(u, v + pd, pd, ph, imgH), Rect(u + pd, v + pd, pw, ph, imgH),
                Rect(u + pd + pw, v + pd, pd, ph, imgH), Rect(u + pd + pw + pd, v + pd, pw, ph, imgH)
            };
            Point3D[][] faces = new Point3D[][]
            {
                new[]{ P(-x,-y,z),P(x,-y,z),P(x,y,z),P(-x,y,z) },
                new[]{ P(x,-y,-z),P(-x,-y,-z),P(-x,y,-z),P(x,y,-z) },
                new[]{ P(-x,-y,z),P(-x,-y,-z),P(-x,y,-z),P(-x,y,z) },
                new[]{ P(x,-y,-z),P(x,y,-z),P(x,y,z),P(x,-y,z) },
                new[]{ P(-x,y,z),P(x,y,z),P(x,y,-z),P(-x,y,-z) },
                new[]{ P(-x,-y,-z),P(x,-y,-z),P(x,-y,z),P(-x,-y,z) }
            };
            int[] order = { 3, 5, 4, 2, 0, 1 };
            MeshGeometry3D mesh = new MeshGeometry3D();
            byte[] alpha = null;
            if (alphaBmp != null)
            {
                alpha = new byte[64 * (int)imgH * 4];
                new FormatConvertedBitmap(alphaBmp, PixelFormats.Bgra32, null, 0).CopyPixels(alpha, 64 * 4, 0);
            }
            for (int f = 0; f < 6; f++)
            {
                double[] r = uv[order[f]];
                Vector3D n = Vector3D.CrossProduct(faces[f][1] - faces[f][0], faces[f][2] - faces[f][0]);
                n.Normalize();
                if (alpha == null)
                {
                    Point[] quadUv = { new Point(r[0], r[3]), new Point(r[2], r[3]), new Point(r[2], r[1]), new Point(r[0], r[1]) };
                    int baseIdx = mesh.Positions.Count;
                    for (int i = 0; i < 4; i++) { mesh.Positions.Add(faces[f][i]); mesh.TextureCoordinates.Add(quadUv[i]); mesh.Normals.Add(n); }
                    foreach (int i in new[] { 0, 1, 2, 0, 2, 3 }) mesh.TriangleIndices.Add(baseIdx + i);
                }
                else
                {
                    int cols = (int)Math.Round((r[2] - r[0]) * 64);
                    int rows = (int)Math.Round((r[3] - r[1]) * imgH);
                    int px0 = (int)Math.Round(r[0] * 64), py0 = (int)Math.Round(r[1] * imgH);
                    for (int cy = 0; cy < rows; cy++)
                        for (int cx = 0; cx < cols; cx++)
                        {
                            if (px0 + cx >= 64 || py0 + cy >= (int)imgH) continue;
                            if (alpha[((py0 + cy) * 64 + px0 + cx) * 4 + 3] < 10) continue;
                            double fx0 = (double)cx / cols, fx1 = (double)(cx + 1) / cols;
                            double fy0 = (double)cy / rows, fy1 = (double)(cy + 1) / rows;
                            Func<double, double, Point3D> at = delegate(double fx, double fy)
                            {
                                Point3D top = Lerp(faces[f][3], faces[f][2], fx);
                                Point3D bot = Lerp(faces[f][0], faces[f][1], fx);
                                return Lerp(top, bot, fy);
                            };
                            Point3D[] quad = { at(fx0, fy1), at(fx1, fy1), at(fx1, fy0), at(fx0, fy0) };
                            double u0 = r[0] + (r[2] - r[0]) * fx0, u1 = r[0] + (r[2] - r[0]) * fx1;
                            double v0 = r[1] + (r[3] - r[1]) * fy0, v1 = r[1] + (r[3] - r[1]) * fy1;
                            Point[] quadUv = { new Point(u0, v1), new Point(u1, v1), new Point(u1, v0), new Point(u0, v0) };
                            // 第二层体素化 (学 FCL): 每像素不是平面面片, 是向外凸起的小方块,
                            // 正面贴该像素, 侧面取像素中心色, 转到侧面能看到头发/衣服的厚度
                            double depth = 0.45;
                            Point3D[] back = new Point3D[4];
                            for (int i = 0; i < 4; i++)
                                back[i] = new Point3D(quad[i].X - n.X * depth, quad[i].Y - n.Y * depth, quad[i].Z - n.Z * depth);
                            Point centerUv = new Point((u0 + u1) / 2, (v0 + v1) / 2);
                            AddQuad(mesh, quad, quadUv, n);
                            for (int e = 0; e < 4; e++)
                            {
                                int e2 = (e + 1) % 4;
                                Point3D[] side = { quad[e], quad[e2], back[e2], back[e] };
                                Point[] sideUv = { centerUv, centerUv, centerUv, centerUv };
                                Vector3D sn = Vector3D.CrossProduct(side[1] - side[0], side[2] - side[0]);
                                if (sn.Length > 0) sn.Normalize();
                                AddQuad(mesh, side, sideUv, sn);
                            }
                        }
                }
            }
            return mesh;
        }
        void AddQuad(MeshGeometry3D mesh, Point3D[] quad, Point[] quadUv, Vector3D n)
        {
            int baseIdx = mesh.Positions.Count;
            for (int i = 0; i < 4; i++) { mesh.Positions.Add(quad[i]); mesh.TextureCoordinates.Add(quadUv[i]); mesh.Normals.Add(n); }
            foreach (int i in new[] { 0, 1, 2, 0, 2, 3 }) mesh.TriangleIndices.Add(baseIdx + i);
        }
        // 逐像素最近邻整数倍放大: 每像素复制成 factor x factor 实色块, 边缘锐利不插值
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
        double[] Rect(double rx, double ry, double rw, double rh, double imgH)
        { return new double[] { rx / 64, ry / imgH, (rx + rw) / 64, (ry + rh) / imgH }; }
        Point3D P(double x, double y, double z) { return new Point3D(x, y, z); }
        Point3D Lerp(Point3D a, Point3D b, double t)
        { return new Point3D(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t, a.Z + (b.Z - a.Z) * t); }

        Model3DGroup Part(Brush brush, double w, double h, double d, double u, double v, double imgH,
                          double px, double py, double cy)
        { return Part(brush, w, h, d, u, v, imgH, px, py, cy, null); }
        Model3DGroup Part(Brush brush, double w, double h, double d, double u, double v, double imgH,
                          double px, double py, double cy, BitmapSource alphaBmp)
        {
            GeometryModel3D geo = new GeometryModel3D();
            geo.Geometry = BoxMesh(w, h, d, u, v, imgH, alphaBmp, alphaBmp == null ? w : w - 0.5, alphaBmp == null ? h : h - 0.5, alphaBmp == null ? d : d - 0.5);
            MaterialGroup mat = new MaterialGroup();
            mat.Children.Add(new DiffuseMaterial(brush));
            geo.Material = mat; geo.BackMaterial = mat;
            Model3DGroup inner = new Model3DGroup();
            inner.Children.Add(geo);
            inner.Transform = new TranslateTransform3D(0, cy, 0);
            Model3DGroup pivot = new Model3DGroup();
            pivot.Children.Add(inner);
            pivot.Transform = new TranslateTransform3D(px, py, 0);
            pivot.SetValue(FrameworkElement.TagProperty, new double[] { px, py });
            return pivot;
        }
        void LoadSkin(string file)
        {
            if (rootGroup == null) return;
            string path = Path.Combine(skinDir, file);
            if (!File.Exists(path)) { F<TextBlock>("SkinMsg").Text = "皮肤文件不存在: " + file; return; }
            BitmapImage bmp = new BitmapImage();
            bmp.BeginInit(); bmp.CacheOption = BitmapCacheOption.OnLoad;
            bmp.UriSource = new Uri(path); bmp.EndInit(); bmp.Freeze();
            double imgH = bmp.PixelHeight;
            bool legacy = imgH == 32;
            bool slim = DetectSlim(bmp);
            string modelPref = S("skinModel");
            if (modelPref == "slim") slim = true;
            else if (modelPref == "classic") slim = false;
            double armW = slim ? 3 : 4;
            double armX = slim ? 5.5 : 6;
            Brush brush;
            if (Environment.GetCommandLineArgs().ToString().Contains("solid3d") ||
                string.Join(" ", Environment.GetCommandLineArgs()).Contains("--solid3d"))
                brush = new SolidColorBrush(Color.FromRgb(0x22, 0xC5, 0x5E));
            else
            {
                // 皮肤逐像素最近邻放大 16 倍 (学 FCL 的 GL_NEAREST):
                // 不能用 TransformedBitmap, 它默认双线性插值, 放大时贴图就先糊了,
                // 事后设 BitmapScalingMode 也救不回来。手动复制像素保证每格都是实色方块。
                BitmapSource big = NearestUpscale(bmp, 16);
                ImageBrush ib = new ImageBrush(big);
                ib.Stretch = Stretch.Fill;
                ib.TileMode = TileMode.None;
                ib.ViewportUnits = BrushMappingMode.Absolute;
                ib.Viewport = new Rect(0, 0, 1, 1);
                RenderOptions.SetBitmapScalingMode(ib, BitmapScalingMode.NearestNeighbor);
                brush = ib;
            }
            rootGroup.Children.Clear();
            // 身体+外层
            rootGroup.Children.Add(Part(brush, 8, 12, 4, 16, 16, imgH, 0, 12, 6));
            if (!legacy) rootGroup.Children.Add(Part(brush, 8.5, 12.5, 4.5, 16, 32, imgH, 0, 12, 6, bmp));
            // 头+帽子
            headGroup = new Model3DGroup();
            headGroup.Children.Add(Part(brush, 8, 8, 8, 0, 0, imgH, 0, 0, 4));
            headGroup.Children.Add(Part(brush, 8.5, 8.5, 8.5, 32, 0, imgH, 0, 0, 4, bmp));
            headGroup.Transform = new TranslateTransform3D(0, 24, 0);
            rootGroup.Children.Add(headGroup);
            // 手臂+袖子 (外层挂同一枢轴, 走路一起摆)
            armR = Part(brush, armW, 12, 4, 40, 16, imgH, -armX, 22, -4);
            armL = Part(brush, armW, 12, 4, legacy ? 40 : 32, legacy ? 16 : 48, imgH, armX, 22, -4);
            if (!legacy)
            {
                armR.Children.Add(Part(brush, armW + 0.5, 12.5, 4.5, 40, 32, imgH, 0, 0, -4, bmp));
                armL.Children.Add(Part(brush, armW + 0.5, 12.5, 4.5, 48, 48, imgH, 0, 0, -4, bmp));
            }
            rootGroup.Children.Add(armR); rootGroup.Children.Add(armL);
            // 腿+裤子
            legR = Part(brush, 4, 12, 4, 4, 16, imgH, -2, 12, -6);
            legL = Part(brush, 4, 12, 4, legacy ? 4 : 16, legacy ? 16 : 48, imgH, 2, 12, -6);
            if (!legacy)
            {
                legR.Children.Add(Part(brush, 4.5, 12.5, 4.5, 4, 32, imgH, 0, 0, -6, bmp));
                legL.Children.Add(Part(brush, 4.5, 12.5, 4.5, 0, 48, imgH, 0, 0, -6, bmp));
            }
            rootGroup.Children.Add(legR); rootGroup.Children.Add(legL);
            // 披风 (可选): 背后一块, 颜色取皮肤衣服主色, 走路时摆动
            capeGroup = null;
            if (capeOn)
            {
                SolidColorBrush capeBrush = new SolidColorBrush(Color.FromRgb(0x8E, 0x2F, 0x35));
                capeGroup = Part(capeBrush, 10, 16, 0.6, 0, 0, imgH, 0, 23, -8);
                capeGroup.Transform = new TranslateTransform3D(0, 23, -2.6);
                rootGroup.Children.Add(capeGroup);
            }
            F<TextBlock>("SkinMsg").Text = file.Replace(".png", "") + " · " + (slim ? "纤细手臂" : "经典手臂") + (legacy ? " · 旧格式" : "") + "，拖动旋转，滚轮缩放";
        }
        void SetSwing(Model3DGroup part, double angle)
        {
            if (part == null) return;
            double[] t = (double[])part.GetValue(FrameworkElement.TagProperty);
            Transform3DGroup g = new Transform3DGroup();
            g.Children.Add(new RotateTransform3D(new AxisAngleRotation3D(new Vector3D(1, 0, 0), angle * 180 / Math.PI)));
            g.Children.Add(new TranslateTransform3D(t[0], t[1], 0));
            part.Transform = g;
        }
        void Animate3D()
        {
            if (rootGroup == null || camera == null) return;
            double s = DateTime.Now.TimeOfDay.TotalSeconds;
            bool walk = animMode == "walk";
            double swing = walk ? Math.Sin(s * 7) * 0.75 : Math.Sin(s * 1.6) * 0.05;
            double bob = walk ? Math.Abs(Math.Sin(s * 7)) * 0.7 : Math.Sin(s * 1.6) * 0.18;
            if (F<CheckBox>("ChkAutoRotate").IsChecked == true) yaw += 0.012;
            if (!double.IsNaN(yawTarget))
            {
                double diff = yawTarget - yaw;
                while (diff > Math.PI) diff -= 2 * Math.PI;
                while (diff < -Math.PI) diff += 2 * Math.PI;
                yaw += diff * 0.12;
                if (Math.Abs(diff) < 0.01) { yaw = yawTarget; yawTarget = double.NaN; }
            }
            // 压扁弹簧: 点击给初速度, 阻尼振荡回弹
            squashVel += (-squash * 90 - squashVel * 7) * 0.016;
            squash += squashVel * 0.016;
            if (Math.Abs(squash) > 0.22) squash = Math.Sign(squash) * 0.22;
            double breathe = walk ? 0 : Math.Sin(s * 1.6) * 0.006; // 待机呼吸
            Transform3DGroup g = new Transform3DGroup();
            g.Children.Add(new TranslateTransform3D(0, -16 + bob, 0));
            g.Children.Add(new ScaleTransform3D(1 - squash * 0.55 + breathe, 1 + squash, 1 - squash * 0.55 + breathe));
            g.Children.Add(new RotateTransform3D(new AxisAngleRotation3D(new Vector3D(0, 1, 0), yaw * 180 / Math.PI)));
            g.Children.Add(new RotateTransform3D(new AxisAngleRotation3D(new Vector3D(1, 0, 0), pitch * 180 / Math.PI)));
            g.Children.Add(new TranslateTransform3D(0, 16, 0));
            rootGroup.Transform = g;
            if (capeGroup != null)
            {
                Transform3DGroup cg = new Transform3DGroup();
                cg.Children.Add(new RotateTransform3D(new AxisAngleRotation3D(new Vector3D(1, 0, 0),
                    (walk ? 14 + Math.Sin(s * 7) * 5 : 5 + Math.Sin(s * 1.6) * 2))));
                cg.Children.Add(new TranslateTransform3D(0, 23, -2.6));
                capeGroup.Transform = cg;
            }
            camera.Position = new Point3D(0, 17, camDist);
            SetSwing(armR, swing); SetSwing(armL, -swing);
            SetSwing(legR, -swing); SetSwing(legL, swing);
            // 外层袖子/裤子跟随 (root 子项顺序固定, 简单同步角度)
            if (headGroup != null)
            {
                Transform3DGroup hg = new Transform3DGroup();
                hg.Children.Add(new RotateTransform3D(new AxisAngleRotation3D(new Vector3D(0, 1, 0),
                    (walk ? 0 : Math.Sin(s * 0.7) * 0.22) * 180 / Math.PI)));
                hg.Children.Add(new TranslateTransform3D(0, 24, 0));
                headGroup.Transform = hg;
            }
        }
        bool DetectSlim(BitmapSource bmp)
        {
            // 纤细手臂 UV 只用 3 宽, 右臂展开图最右两列 (54-55,20-31) 为透明
            try
            {
                if (bmp.PixelWidth != 64) return false;
                int h = bmp.PixelHeight;
                byte[] px = new byte[64 * h * 4];
                new FormatConvertedBitmap(bmp, PixelFormats.Bgra32, null, 0).CopyPixels(px, 64 * 4, 0);
                for (int y = 20; y < 32 && y < h; y++)
                    for (int x = 54; x < 56; x++)
                        if (px[(y * 64 + x) * 4 + 3] > 10) return false;
                return true;
            }
            catch { return false; }
        }
        // 64x32 旧格式 -> 64x64: 左肢镜像右肢, 外层复制基础层
        BitmapSource ConvertLegacy(BitmapSource src)
        {
            int W = 64, H = 64;
            byte[] px = new byte[W * H * 4];
            byte[] old = new byte[64 * 32 * 4];
            new FormatConvertedBitmap(src, PixelFormats.Bgra32, null, 0).CopyPixels(old, 64 * 4, 0);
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
                        int si = ((sr[1] + y) * 64 + sr[0] + x) * 4;
                        int di = ((dr[1] + y) * 64 + dr[0] + (dr[2] - 1 - x)) * 4;
                        Array.Copy(px, si, px, di, 4);
                    }
            };
            Action<int[][], int[][]> mirrorLimb = delegate(int[][] sf, int[][] df)
            {
                copyFlip(sf[0], df[0]); copyFlip(sf[1], df[1]);
                copyFlip(sf[2], df[4]); copyFlip(sf[4], df[2]);
                copyFlip(sf[3], df[3]); copyFlip(sf[5], df[5]);
            };
            mirrorLimb(faces(4, 16, 4, 4, 12), faces(16, 48, 4, 4, 12));   // 左腿
            mirrorLimb(faces(40, 16, 4, 4, 12), faces(32, 48, 4, 4, 12)); // 左臂
            // 外层: 衣服/袖子/裤子复制对应基础层 (帽子旧格式已有)
            Action<int, int, int, int> copyRegion = delegate(int sx, int sy, int dx, int dy)
            {
                for (int y = 0; y < 16; y++)
                    Array.Copy(px, ((sy + y) * 64 + sx) * 4, px, ((dy + y) * 64 + dx) * 4, 16 * 4);
            };
            copyRegion(16, 16, 16, 32); // 身体->衣服 (宽24, 下行补)
            for (int y = 0; y < 16; y++)
                Array.Copy(px, ((16 + y) * 64 + 32) * 4, px, ((32 + y) * 64 + 32) * 4, 8 * 4);
            copyRegion(40, 16, 40, 32); // 右臂->右袖
            copyRegion(4, 16, 4, 32);   // 右腿->右裤
            copyRegion(32, 48, 48, 48); // 左臂->左袖
            copyRegion(16, 48, 0, 48);  // 左腿->左裤
            WriteableBitmap wb = new WriteableBitmap(W, H, 96, 96, PixelFormats.Bgra32, null);
            wb.WritePixels(new Int32Rect(0, 0, W, H), px, W * 4, 0);
            wb.Freeze();
            return wb;
        }
        // 皮肤正面预览: 把头/身体/手臂/腿的正面拼成小人图 (含外层)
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
                previewHost.CornerRadius = new CornerRadius(6);
                previewHost.Height = 152;
                previewHost.ClipToBounds = true;
                Grid scene = new Grid();
                Border ground = new Border();
                ground.Height = 26; ground.VerticalAlignment = VerticalAlignment.Bottom;
                ground.Background = new SolidColorBrush(Color.FromRgb(0x8A, 0x6A, 0x4B));
                ground.BorderBrush = new SolidColorBrush(Color.FromRgb(0x6F, 0xA6, 0x53));
                ground.BorderThickness = new Thickness(0, 9, 0, 0);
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
                label.Foreground = new SolidColorBrush(selected ? Color.FromRgb(0x3E, 0x75, 0x30) : Color.FromRgb(0x3A, 0x3D, 0x34));
                label.FontWeight = selected ? FontWeights.Bold : FontWeights.Normal;
                label.HorizontalAlignment = HorizontalAlignment.Center;
                label.Margin = new Thickness(0, 10, 0, 3);
                tile.Children.Add(label);
                Button btn = new Button();
                btn.Content = tile;
                btn.Width = 268; btn.Padding = new Thickness(13, 13, 13, 11);
                btn.Margin = new Thickness(0, 0, 16, 16);
                btn.Cursor = Cursors.Hand;
                btn.Background = new SolidColorBrush(Color.FromRgb(0xFC, 0xFC, 0xF7));
                btn.BorderBrush = new SolidColorBrush(selected ? Color.FromRgb(0x4E, 0x8F, 0x3C) : Color.FromRgb(0xDF, 0xDE, 0xCF));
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
                + "<Border x:Name=\"bd\" CornerRadius=\"7\" Background=\"{TemplateBinding Background}\" "
                + "BorderBrush=\"{TemplateBinding BorderBrush}\" BorderThickness=\"{TemplateBinding BorderThickness}\" "
                + "Padding=\"{TemplateBinding Padding}\" RenderTransformOrigin=\"0.5,0.5\">"
                + "<Border.Effect><DropShadowEffect Color=\"#3A3D34\" BlurRadius=\"8\" ShadowDepth=\"1\" Opacity=\"0.10\"/></Border.Effect>"
                + "<ContentPresenter/></Border>"
                + "<ControlTemplate.Triggers>"
                + "<Trigger Property=\"IsMouseOver\" Value=\"True\"><Setter TargetName=\"bd\" Property=\"Background\" Value=\"#F4F6EE\"/></Trigger>"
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
        void StartBot()
        {
            if (botProc != null && !botProc.HasExited) { Msg("机器人已经在运行"); return; }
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
                            "-Xms128M -Xmx512M -jar \"" + jar + "\" cli --bind-address 127.0.0.1:" + viaPort +
                            " --backend-address " + S("serverHost") + ":" + S("serverPort") +
                            " --backend-version \"\\\"" + S("serverVersion") + "\\\"\"" +
                            " --auth-method NONE --frontend-online-mode false --log-ips false");
                        vpsi.WorkingDirectory = Path.Combine(core, "viaproxy");
                        vpsi.UseShellExecute = false; vpsi.CreateNoWindow = true;
                        viaProc = Process.Start(vpsi);
                        for (int i = 0; i < 30 && !PortListening(viaPort); i++) Thread.Sleep(1000);
                        if (!PortListening(viaPort)) { Msg("翻译工具 ViaProxy 没起来，检查服务器地址和 Java"); return; }
                    }
                    File.WriteAllText(cmdFile, "");
                    ProcessStartInfo psi = new ProcessStartInfo("node", "\"" + Path.Combine(core, "bot.js") + "\"");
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
                    botProc = Process.Start(psi);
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
            if (botProc == null || botProc.HasExited) { Msg("机器人没在运行（软件启动的）"); return; }
            try { File.AppendAllText(cmdFile, "quit\n"); } catch { }
            Process p = botProc; botProc = null;
            Thread th = new Thread(delegate()
            {
                Thread.Sleep(1500);
                try { if (!p.HasExited) p.Kill(); } catch { }
                try { if (viaProc != null && !viaProc.HasExited) viaProc.Kill(); } catch { }
            });
            th.IsBackground = true; th.Start();
            Msg("已停止机器人");
        }
        void SendCmd(string cmd)
        {
            if (botProc == null || botProc.HasExited) { Msg("机器人没运行，先启动"); return; }
            File.AppendAllText(cmdFile, cmd + "\n");
            Msg("指令已发: " + cmd);
        }
        void Msg(string text)
        {
            win.Dispatcher.BeginInvoke(new Action(delegate { F<TextBlock>("RunMsg").Text = text; }));
        }
        bool IsLocalAiUrl(string url)
        {
            string u = (url ?? "").Trim().ToLowerInvariant();
            return u.Contains("://localhost") || u.Contains("://127.") || u.Contains("://[::1]") || u.Contains("://0.0.0.0");
        }
        void TestAi()
        {
            F<TextBlock>("AiMsg").Text = "测试中…";
            Thread th = new Thread(delegate()
            {
                string result;
                try
                {
                    if (IsLocalAiUrl(S("aiBaseUrl"))) throw new Exception("不支持本地运行 AI：接口地址不能是本机地址，请选云端服务商");
                    string apiKey = CleanKey(S("aiApiKey"));
                    if (apiKey == "") throw new Exception("还没填云端 AI 密钥，现在是基础模式");
                    if (S("aiBaseUrl").Contains("deepseek") && !apiKey.StartsWith("sk-"))
                        throw new Exception("密钥格式不对：DeepSeek 密钥是 sk- 开头，你填的不是。去 DeepSeek 开放平台复制 API Key 重新填，不要填账号密码。");
                    string baseUrl = S("aiBaseUrl").TrimEnd('/');
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/chat/completions");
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
            if (key == "") key = CleanKey(S("aiApiKey"));
            if (baseUrl == "") { F<TextBlock>("AiMsg").Text = "先选云端服务商"; return; }
            if (IsLocalAiUrl(baseUrl)) { F<TextBlock>("AiMsg").Text = "不支持本地运行 AI：接口地址不能是本机地址，请选云端服务商"; return; }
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
                    foreach (string m in models) cmb.Items.Add(m);
                    cmb.Text = models.Contains(curModel) ? curModel : models[0];
                    cmb.IsDropDownOpen = true;
                    F<TextBlock>("AiMsg").Text = "读到 " + models.Count + " 个模型，点下拉框选一个，保存后生效";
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
        }
        string memCat = "players";
        List<MemEntry> memEntries = new List<MemEntry>();
        Dictionary<string, object> memDoc, knowDoc;

        string MemFile() { return Path.Combine(S("coreDir"), "memory.json"); }
        string KnowFile() { return Path.Combine(S("coreDir"), "knowledge.json"); }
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
        void WriteJsonDoc(string file, Dictionary<string, object> doc)
        {
            try
            {
                string bak = file + ".bak-memorypage";
                if (File.Exists(file) && !File.Exists(bak)) File.Copy(file, bak);
            }
            catch { }
            JavaScriptSerializer js = new JavaScriptSerializer();
            File.WriteAllText(file, js.Serialize(doc), new UTF8Encoding(false));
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
                List<string> keys = new List<string>(knowDoc.Keys);
                keys.Sort();
                foreach (string k in keys)
                {
                    Dictionary<string, object> kv = knowDoc[k] as Dictionary<string, object>;
                    string kbody = kv != null ? DStr(kv, "text") : (knowDoc[k] == null ? "" : knowDoc[k].ToString());
                    string ksrc = kv != null ? DStr(kv, "source") : "";
                    list.Add(new MemEntry { Cat = cat, Source = "knowledge", Index = -1, RefKey = k,
                        Title = k, Body = kbody,
                        Meta = ksrc == "official" ? "官方知识" : ksrc == "community" ? "社区技巧" : "知识库" });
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
            if (cat == "knowledge") return new string[] { "知识要点", "MC 小知识和玩家教它的东西", "知识点", "要点内容" };
            return new string[] { "玩家", "认识的玩家、喜好和规矩", "名字", "喜好 / 规矩" };
        }
        void SwitchMemCat(string cat)
        {
            memCat = cat;
            RefreshMemory();
        }
        void RefreshMemory()
        {
            memDoc = ReadJsonDoc(MemFile());
            knowDoc = ReadJsonDoc(KnowFile());
            string[] cats = { "players", "places", "lessons", "plans", "knowledge" };
            string[] btns = { "MemCatPlayers", "MemCatPlaces", "MemCatLessons", "MemCatPlans", "MemCatKnowledge" };
            string[] cnts = { "MemCntPlayers", "MemCntPlaces", "MemCntLessons", "MemCntPlans", "MemCntKnowledge" };
            for (int i = 0; i < cats.Length; i++)
            {
                F<Button>(btns[i]).Tag = cats[i] == memCat ? "on" : "";
                F<Button>(btns[i]).FontWeight = cats[i] == memCat ? FontWeights.Bold : FontWeights.Normal;
                F<TextBlock>(cnts[i]).Text = BuildMemEntries(cats[i]).Count.ToString();
            }
            string[] meta = MemCatMeta(memCat);
            F<TextBlock>("MemCatTitle").Text = meta[0];
            F<TextBlock>("MemCatHint").Text = meta[1];
            F<TextBlock>("MemTitleLbl").Text = meta[2];
            F<TextBlock>("MemBodyLbl").Text = meta[3];
            memEntries = BuildMemEntries(memCat);
            ListBox lb = F<ListBox>("MemList");
            lb.Items.Clear();
            foreach (MemEntry e in memEntries)
            {
                StackPanel sp = new StackPanel();
                TextBlock t = new TextBlock();
                t.Text = e.Title != "" ? e.Title : Trunc(e.Body, 34);
                t.FontSize = 13.5; t.FontWeight = FontWeights.Bold;
                t.Foreground = new SolidColorBrush(Color.FromRgb(0x2F, 0x33, 0x2A));
                t.TextTrimming = TextTrimming.CharacterEllipsis;
                sp.Children.Add(t);
                if (e.Body != "" && e.Title != "")
                {
                    TextBlock b = new TextBlock();
                    b.Text = Trunc(e.Body, 90);
                    b.FontSize = 12.5; b.Foreground = new SolidColorBrush(Color.FromRgb(0x5B, 0x5E, 0x53));
                    b.TextWrapping = TextWrapping.Wrap; b.Margin = new Thickness(0, 3, 0, 0);
                    sp.Children.Add(b);
                }
                if (e.Meta != "")
                {
                    TextBlock m = new TextBlock();
                    m.Text = e.Meta; m.FontSize = 11.5;
                    m.Foreground = new SolidColorBrush(Color.FromRgb(0x8A, 0x8D, 0x7E));
                    m.Margin = new Thickness(0, 3, 0, 0);
                    sp.Children.Add(m);
                }
                ListBoxItem item = new ListBoxItem();
                item.Content = sp;
                item.Tag = e;
                lb.Items.Add(item);
            }
            F<TextBlock>("MemEmpty").Visibility = memEntries.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
            F<TextBox>("MemTitle").Text = "";
            F<TextBox>("MemBody").Text = "";
            bool running = botProc != null && !botProc.HasExited;
            F<TextBlock>("MemMsg").Text = running ? "机器人运行中，改动可能被它覆盖，建议停下再改" : "";
        }
        MemEntry SelectedMem()
        {
            ListBoxItem item = F<ListBox>("MemList").SelectedItem as ListBoxItem;
            return item == null ? null : item.Tag as MemEntry;
        }
        void FillMemEditor()
        {
            MemEntry e = SelectedMem();
            if (e == null) return;
            F<TextBox>("MemTitle").Text = e.Title;
            F<TextBox>("MemBody").Text = e.Body;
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
        void MemSay(string s) { F<TextBlock>("MemMsg").Text = s; }

        void AddMemory()
        {
            string title = F<TextBox>("MemTitle").Text.Trim();
            string body = F<TextBox>("MemBody").Text.Trim();
            if (memDoc == null) RefreshMemory();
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
                knowDoc[title] = new Dictionary<string, object> { { "text", body }, { "source", "community" }, { "url", "" } };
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
                else knowDoc[title] = new Dictionary<string, object> { { "text", body }, { "source", "community" }, { "url", "" } };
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
                Dictionary<string, object> mem = ReadJsonDoc(MemFile());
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
                RefreshMemory();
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
        string[] Tail(string file, int n)
        {
            try
            {
                string[] lines = File.ReadAllLines(file, Encoding.UTF8);
                int start = Math.Max(0, lines.Length - n);
                string[] outLines = new string[lines.Length - start];
                Array.Copy(lines, start, outLines, 0, outLines.Length);
                return outLines;
            }
            catch { return new string[0]; }
        }
        void RefreshStatus()
        {
            bool running = botProc != null && !botProc.HasExited;
            string[] lines = Tail(logFile, 400);
            if (lines.Length == 0) lines = Tail(Path.Combine(S("coreDir"), "bot.log"), 200);
            string pos = "-", hp = "-", food = "-", plan = "";
            bool spawned = false;
            List<string> chat = new List<string>();
            foreach (string l in lines)
            {
                Match hb = Regex.Match(l, @"\[heartbeat\]\s*(-?\d+),(-?\d+),(-?\d+)\s+hp\s+([\d.]+)\s+food\s+(\d+)");
                if (hb.Success)
                {
                    pos = hb.Groups[1].Value + ", " + hb.Groups[2].Value + ", " + hb.Groups[3].Value;
                    hp = hb.Groups[4].Value; food = hb.Groups[5].Value;
                }
                if (l.Contains("spawned as")) spawned = true;
                Match c = Regex.Match(l, @"\[chat\]\s*<([^>]+)>\s*(.*)");
                if (c.Success) chat.Add("<" + c.Groups[1].Value + "> " + c.Groups[2].Value);
            }
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> mem = js.Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(Path.Combine(S("coreDir"), "memory.json"), Encoding.UTF8));
                object dev;
                if (mem.TryGetValue("development", out dev) && dev is Dictionary<string, object>)
                {
                    object stage;
                    if (((Dictionary<string, object>)dev).TryGetValue("stage", out stage))
                        plan = "发育阶段 " + stage;
                }
            }
            catch { }
            if (!running) { pos = "-"; hp = "-"; food = "-"; }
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
            F<TextBlock>("StatText").Text =
                "运行状态：" + stateText + "\n大脑模式：" + aiMode +
                "\n位置：" + pos + "    血量/饥饿：" + hp + " / " + food +
                "\n当前计划：" + (plan == "" ? "-" : plan);
            List<string> logLines = new List<string>();
            if (chat.Count > 0) { logLines.AddRange(chat.GetRange(Math.Max(0, chat.Count - 30), Math.Min(30, chat.Count))); logLines.Add(""); }
            logLines.AddRange(Tail(logFile, 60));
            F<TextBox>("TxtLog").Text = logLines.Count > 0 ? string.Join("\n", logLines.ToArray()) : "还没聊天记录";
            F<TextBox>("TxtLog").ScrollToEnd();
        }
    }
}
