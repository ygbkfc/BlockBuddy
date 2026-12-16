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
            // 界面硬件加速; 人物不用 WPF 3D (驱动下塌线), 自研光栅贴图, 见 RenderCharacter
            RenderOptions.ProcessRenderMode = RenderMode.Default;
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

        string startPage = "", shotPath = "", skinArg = "";
        public MainWin(string[] args)
        {
            foreach (string a in args)
            {
                if (a.StartsWith("--page=")) startPage = a.Substring(7);
                if (a.StartsWith("--memcat=")) memCat = a.Substring(9);
                if (a.StartsWith("--shot=")) shotPath = a.Substring(7);
                if (a.StartsWith("--skin=")) skinArg = a.Substring(7);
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
            b["survivalFirst"] = true; b["chatFrequency"] = 5; b["prankFrequency"] = 2;
            b["developmentStage"] = 1; b["buildHouse"] = false; b["homeX"] = ""; b["homeZ"] = "";
            b["markX"] = 1337; b["markZ"] = -1577; b["followDistance"] = 2; b["autoSurvival"] = true;
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["serverHost"] = ""; d["serverPort"] = 25565; d["serverVersion"] = "26.4";
            d["useViaProxy"] = true; d["viaProxyPort"] = 25568; d["botName"] = "BlockBuddy"; d["ownerName"] = "";
            d["coreDir"] = @"D:\ygb13\Documents\work\muse-bot";
            d["aiEnabled"] = false; d["aiBaseUrl"] = "https://api.openai.com/v1"; d["aiApiKey"] = "";
            d["aiModel"] = "gpt-4o-mini"; d["personality"] = "playful"; d["role"] = "default"; d["personalityCustom"] = "";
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
            F<PasswordBox>("TxtAiKey").Password = S("aiApiKey") != "" ? KeyMask : "";
            F<TextBlock>("RunMsg").Text = "设置已保存";
            F<TextBlock>("AiMsg").Text = keyRejected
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

        // ---------- 人物渲染 (自研光栅, FCL 式) ----------
        // 不用 WPF Viewport3D: 这台显卡驱动下硬件加速 3D 把人物塌成一条线,
        // 全软件渲染又单核吃满掉帧。改为 CPU 光栅化到 WriteableBitmap 再贴图:
        // 界面其余部分走硬件加速, 人物每帧只算几千个面片, 30fps 不卡也不塌。
        int RW = 384, RH = 456; // 缓冲按宿主实际像素尺寸动态定, 1:1 显示不缩放不模糊不拉长
        Image skinImage;
        WriteableBitmap skinBmp;
        int[] framePx;
        float[] depthBuf;
        byte[] skinPx;
        int skinImgH = 64;
        double frameMsAvg = 0;
        int prevMinX = 0, prevMinY = 0, prevMaxX = -1, prevMaxY = -1;
        class SkinQuad
        {
            public double[] P = new double[12]; // 4 顶点 xyz (模型坐标, y 向上 0..32)
            public double[] U = new double[4];  // 皮肤像素坐标
            public double[] V = new double[4];
            public double Nx, Ny, Nz;
            public int Group;                   // 0身体 1头 2右臂 3左臂 4右腿 5左腿 6披风
            public double Shade = 1;
            public bool Cull = true;
            public int Solid = -1;              // >=0 时纯色 (披风), 0xRRGGBB
        }
        List<SkinQuad> skinQuads = new List<SkinQuad>();

        void Build3D()
        {
            skinImage = F<Image>("SkinImage");
            skinBmp = new WriteableBitmap(RW, RH, 96, 96, PixelFormats.Bgra32, null);
            framePx = new int[RW * RH];
            depthBuf = new float[RW * RH];
            skinImage.Source = skinBmp;
            RenderOptions.SetBitmapScalingMode(skinImage, BitmapScalingMode.NearestNeighbor);
            Border host = F<Border>("ViewportHost");
            host.SizeChanged += delegate { ResizeSkinBuffer(host); };
            ResizeSkinBuffer(host);
            CompositionTarget.Rendering += delegate { Animate3D(); };
        }

        void ResizeSkinBuffer(Border host)
        {
            if (host.ActualWidth < 50 || host.ActualHeight < 50) return;
            double dpi = 1.0;
            try
            {
                PresentationSource ps = PresentationSource.FromVisual(win);
                if (ps != null) dpi = ps.CompositionTarget.TransformToDevice.M11;
            }
            catch { }
            int nw = Math.Max(200, (int)Math.Round(host.ActualWidth * dpi));
            int nh = Math.Max(200, (int)Math.Round(host.ActualHeight * dpi));
            if (nw == RW && nh == RH && skinBmp != null) return;
            RW = nw; RH = nh;
            skinBmp = new WriteableBitmap(RW, RH, 96, 96, PixelFormats.Bgra32, null);
            framePx = new int[RW * RH];
            depthBuf = new float[RW * RH];
            skinImage.Source = skinBmp;
            lastAnimMs = 0;
        }

        // 一个方块部件: 基础层整面贴图, 外层逐像素体素化 (每像素凸起小方块, 学 FCL)
        void AddPart(double w, double h, double d, double u, double v,
                     double cx, double cy, double cz, int group, bool overlay, int solid)
        {
            double pw = overlay ? w - 0.5 : w, ph = overlay ? h - 0.5 : h, pd = overlay ? d - 0.5 : d;
            double x = w / 2, y = h / 2, z = d / 2;
            // 6 个面: 法线 / 4 角 (从面外看左下,右下,右上,左上) / 贴图矩形 / 明暗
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
            double[] shades = { 1.0, 0.88, 0.80, 0.80, 1.06, 0.62 };
            for (int f = 0; f < 6; f++)
            {
                double[] r = rects[f];
                if (!overlay)
                {
                    SkinQuad q = new SkinQuad();
                    q.Group = group; q.Shade = shades[f]; q.Cull = false; q.Solid = solid;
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
                else
                {
                    int cols = (int)Math.Round(r[2]), rows = (int)Math.Round(r[3]);
                    if (cols <= 0 || rows <= 0) continue;
                    for (int cyy = 0; cyy < rows; cyy++)
                        for (int cxx = 0; cxx < cols; cxx++)
                        {
                            int tx = (int)r[0] + cxx, ty = (int)r[1] + cyy;
                            if (tx < 0 || tx >= 64 || ty < 0 || ty >= skinImgH) continue;
                            if (skinPx[(ty * 64 + tx) * 4 + 3] < 10) continue;
                            double fx0 = (double)cxx / cols, fx1 = (double)(cxx + 1) / cols;
                            double fb0 = 1.0 - (double)(cyy + 1) / rows, fb1 = 1.0 - (double)cyy / rows;
                            double[][] cell = new double[4][];
                            double[][] fr = { new[]{fx0, fb0}, new[]{fx1, fb0}, new[]{fx1, fb1}, new[]{fx0, fb1} };
                            for (int i = 0; i < 4; i++)
                            {
                                cell[i] = new double[3];
                                for (int a = 0; a < 3; a++)
                                {
                                    double bot = corners[f][0][a] + (corners[f][1][a] - corners[f][0][a]) * fr[i][0];
                                    double top = corners[f][3][a] + (corners[f][2][a] - corners[f][3][a]) * fr[i][0];
                                    cell[i][a] = bot + (top - bot) * fr[i][1];
                                }
                            }
                            SkinQuad q = new SkinQuad();
                            q.Group = group; q.Shade = shades[f]; q.Cull = true;
                            q.Nx = normals[f][0]; q.Ny = normals[f][1]; q.Nz = normals[f][2];
                            double[] uu = { tx, tx + 1, tx + 1, tx }, vv = { ty + 1, ty + 1, ty, ty };
                            for (int i = 0; i < 4; i++)
                            {
                                q.P[i * 3] = cx + cell[i][0];
                                q.P[i * 3 + 1] = cy + cell[i][1];
                                q.P[i * 3 + 2] = cz + cell[i][2];
                                q.U[i] = uu[i]; q.V[i] = vv[i];
                            }
                            skinQuads.Add(q);
                            // 体素侧面: 向内收 0.45, 侧面取像素中心色, 转侧面看得到厚度
                            double depth = 0.45;
                            double[][] back = new double[4][];
                            for (int i = 0; i < 4; i++)
                                back[i] = new[] {
                                    cell[i][0] - normals[f][0] * depth,
                                    cell[i][1] - normals[f][1] * depth,
                                    cell[i][2] - normals[f][2] * depth };
                            for (int e = 0; e < 4; e++)
                            {
                                int e2 = (e + 1) % 4;
                                double[][] side = { cell[e], cell[e2], back[e2], back[e] };
                                double e1x = side[1][0] - side[0][0], e1y = side[1][1] - side[0][1], e1z = side[1][2] - side[0][2];
                                double e2x = side[2][0] - side[0][0], e2y = side[2][1] - side[0][1], e2z = side[2][2] - side[0][2];
                                double snx = e1y * e2z - e1z * e2y, sny = e1z * e2x - e1x * e2z, snz = e1x * e2y - e1y * e2x;
                                double len = Math.Sqrt(snx * snx + sny * sny + snz * snz);
                                if (len < 1e-9) continue;
                                SkinQuad sq = new SkinQuad();
                                sq.Group = group; sq.Shade = shades[f] * 0.78; sq.Cull = true;
                                sq.Nx = snx / len; sq.Ny = sny / len; sq.Nz = snz / len;
                                for (int i = 0; i < 4; i++)
                                {
                                    sq.P[i * 3] = cx + side[i][0];
                                    sq.P[i * 3 + 1] = cy + side[i][1];
                                    sq.P[i * 3 + 2] = cz + side[i][2];
                                    sq.U[i] = tx + 0.5; sq.V[i] = ty + 0.5;
                                }
                                skinQuads.Add(sq);
                            }
                        }
                }
            }
        }

        void LoadSkin(string file)
        {
            if (skinImage == null) return;
            string path = Path.Combine(skinDir, file);
            if (!File.Exists(path)) { F<TextBlock>("SkinMsg").Text = "皮肤文件不存在: " + file; return; }
            BitmapImage bmp = new BitmapImage();
            bmp.BeginInit(); bmp.CacheOption = BitmapCacheOption.OnLoad;
            bmp.UriSource = new Uri(path); bmp.EndInit(); bmp.Freeze();
            BitmapSource src = bmp;
            if (bmp.PixelHeight == 32) src = ConvertLegacy(bmp);
            // 统一到 64 宽像素数组 (HD 皮肤整数倍缩小, 最近邻保像素)
            int sw = src.PixelWidth, sh = src.PixelHeight;
            byte[] raw = new byte[sw * sh * 4];
            new FormatConvertedBitmap(src, PixelFormats.Bgra32, null, 0).CopyPixels(raw, sw * 4, 0);
            skinImgH = Math.Max(32, sh * 64 / Math.Max(1, sw));
            skinPx = new byte[64 * skinImgH * 4];
            for (int yy = 0; yy < skinImgH; yy++)
                for (int xx = 0; xx < 64; xx++)
                {
                    int sx = Math.Min(sw - 1, xx * sw / 64), sy = Math.Min(sh - 1, yy * sh / skinImgH);
                    Array.Copy(raw, (sy * sw + sx) * 4, skinPx, (yy * 64 + xx) * 4, 4);
                }
            bool legacy = false; bool wasLegacy = bmp.PixelHeight == 32; // 旧格式已转 64x64, 按现代布局渲染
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
            F<TextBlock>("SkinMsg").Text = file.Replace(".png", "") + " · " + (slim ? "纤细手臂" : "经典手臂") + (wasLegacy ? " · 旧格式" : "") + "，拖动旋转，滚轮缩放";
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
            if (skinImage == null || skinQuads.Count == 0) return;
            double nowMs = DateTime.Now.TimeOfDay.TotalMilliseconds;
            bool active = animMode == "walk" || dragging || !double.IsNaN(yawTarget) ||
                (chkAutoRotate != null && chkAutoRotate.IsChecked == true);
            if (nowMs - lastAnimMs < (active ? 33 : 50)) return; // 活动30fps, 待机20fps, 不跟165Hz空转
            if (win.WindowState == WindowState.Minimized || !skinImage.IsVisible) return;
            lastAnimMs = nowMs;
            double s = DateTime.Now.TimeOfDay.TotalSeconds;
            bool walk = animMode == "walk";
            double swing = walk ? Math.Sin(s * 7) * 0.75 : Math.Sin(s * 1.6) * 0.05;
            double bob = walk ? Math.Abs(Math.Sin(s * 7)) * 0.25 : 0; // 待机不浮, 脚底贴地
            if (chkAutoRotate == null) chkAutoRotate = F<CheckBox>("ChkAutoRotate");
            if (chkAutoRotate != null && chkAutoRotate.IsChecked == true) yaw += 0.012;
            if (!double.IsNaN(yawTarget))
            {
                double diff = yawTarget - yaw;
                while (diff > Math.PI) diff -= 2 * Math.PI;
                while (diff < -Math.PI) diff += 2 * Math.PI;
                yaw += diff * 0.12;
                if (Math.Abs(diff) < 0.01) { yaw = yawTarget; yawTarget = double.NaN; }
            }
            squashVel += (-squash * 90 - squashVel * 7) * 0.033;
            squash += squashVel * 0.033;
            if (Math.Abs(squash) > 0.22) squash = Math.Sign(squash) * 0.22;
            double breathe = walk ? 0 : Math.Sin(s * 1.6) * 0.006;
            double headYaw = walk ? 0 : Math.Sin(s * 0.7) * 0.22;
            double capeAngle = (walk ? 14 + Math.Sin(s * 7) * 5 : 5 + Math.Sin(s * 1.6) * 2) * Math.PI / 180;
            RenderCharacter(swing, bob, breathe, headYaw, capeAngle);
        }

        void RenderCharacter(double swing, double bob, double breathe, double headYaw, double capeAngle)
        {
            Stopwatch sw = Stopwatch.StartNew();
            Array.Clear(framePx, 0, framePx.Length);
            for (int i = 0; i < depthBuf.Length; i++) depthBuf[i] = -1e9f;
            double sxScale = 1 - squash * 0.55 + breathe, syScale = 1 + squash;
            double cosYaw = Math.Cos(yaw), sinYaw = Math.Sin(yaw);
            double cosPitch = Math.Cos(pitch), sinPitch = Math.Sin(pitch);
            double[] groupAngle = { 0, headYaw, swing, -swing, -swing, swing, capeAngle };
            double[][] pivot = {
                new[]{0.0,0,0}, new[]{0.0,24,0}, new[]{-6.0,22,0}, new[]{6.0,22,0},
                new[]{-2.0,12,0}, new[]{2.0,12,0}, new[]{0.0,23,-2.6} };
            // 手臂枢轴 x 随经典/纤细略变, 用固定 ±6 近似摆动轴不影响外观
            double k = RW / 384.0;
            double focal = 520 * k, cx = RW / 2.0, cy = RH - 200 * k; // 脚底落在草地上, 比例不拉长
            double[] vx = new double[4], vy = new double[4], vz = new double[4];
            int curMinX = RW, curMinY = RH, curMaxX = -1, curMaxY = -1;
            foreach (SkinQuad q in skinQuads)
            {
                double ang = groupAngle[q.Group];
                double cosA = Math.Cos(ang), sinA = Math.Sin(ang);
                double[] pv = pivot[q.Group];
                // 法线变换 (只判朝向): 组旋转 -> yaw -> pitch
                double nx = q.Nx, ny = q.Ny, nz = q.Nz;
                if (q.Group == 1) { double t = nx * cosA + nz * sinA; nz = -nx * sinA + nz * cosA; nx = t; }
                else if (q.Group >= 2) { double t = ny * cosA - nz * sinA; nz = ny * sinA + nz * cosA; ny = t; }
                { double t = nx * cosYaw + nz * sinYaw; nz = -nx * sinYaw + nz * cosYaw; nx = t; }
                { double t = ny * cosPitch - nz * sinPitch; nz = ny * sinPitch + nz * cosPitch; ny = t; }
                if (q.Cull && nz <= 0.02) continue;
                bool behind = false;
                for (int i = 0; i < 4; i++)
                {
                    double px = q.P[i * 3], py = q.P[i * 3 + 1], pz = q.P[i * 3 + 2];
                    if (q.Group == 1)
                    {
                        double dx = px - pv[0], dz = pz - pv[2];
                        px = pv[0] + dx * cosA + dz * sinA;
                        pz = pv[2] - dx * sinA + dz * cosA;
                    }
                    else if (q.Group >= 2)
                    {
                        double dy = py - pv[1], dz = pz - pv[2];
                        py = pv[1] + dy * cosA - dz * sinA;
                        pz = pv[2] + dy * sinA + dz * cosA;
                    }
                    px *= sxScale; py = py * syScale + bob; pz *= sxScale;
                    py -= 16;
                    double tx = px * cosYaw + pz * sinYaw;
                    double tz = -px * sinYaw + pz * cosYaw;
                    double ty = py * cosPitch - tz * sinPitch;
                    tz = py * sinPitch + tz * cosPitch;
                    double denom = camDist - tz;
                    if (denom < 6) { behind = true; break; }
                    vx[i] = cx + tx * focal / denom;
                    vy[i] = cy - ty * focal / denom;
                    vz[i] = tz;
                }
                if (behind) continue;
                for (int i = 0; i < 4; i++)
                {
                    if (vx[i] < curMinX) curMinX = (int)Math.Floor(vx[i]);
                    if (vx[i] > curMaxX) curMaxX = (int)Math.Ceiling(vx[i]);
                    if (vy[i] < curMinY) curMinY = (int)Math.Floor(vy[i]);
                    if (vy[i] > curMaxY) curMaxY = (int)Math.Ceiling(vy[i]);
                }
                RasterTri(q, 0, 1, 2, vx, vy, vz);
                RasterTri(q, 0, 2, 3, vx, vy, vz);
            }
            // 只把人物所在区域交给 WPF 合成, 不整图上传
            int dMinX = Math.Max(0, Math.Min(curMinX, prevMaxX >= 0 ? prevMinX : curMinX));
            int dMinY = Math.Max(0, Math.Min(curMinY, prevMaxY >= 0 ? prevMinY : curMinY));
            int dMaxX = Math.Min(RW - 1, Math.Max(curMaxX, prevMaxX));
            int dMaxY = Math.Min(RH - 1, Math.Max(curMaxY, prevMaxY));
            if (dMaxX >= dMinX && dMaxY >= dMinY)
                skinBmp.WritePixels(new Int32Rect(dMinX, dMinY, dMaxX - dMinX + 1, dMaxY - dMinY + 1),
                    framePx, RW * 4, dMinY * RW + dMinX);
            prevMinX = curMinX; prevMinY = curMinY; prevMaxX = curMaxX; prevMaxY = curMaxY;
            sw.Stop();
            frameMsAvg = frameMsAvg == 0 ? sw.Elapsed.TotalMilliseconds
                : frameMsAvg * 0.9 + sw.Elapsed.TotalMilliseconds * 0.1;
        }

        void RasterTri(SkinQuad q, int i0, int i1, int i2, double[] vx, double[] vy, double[] vz)
        {
            double x0 = vx[i0], y0 = vy[i0], x1 = vx[i1], y1 = vy[i1], x2 = vx[i2], y2 = vy[i2];
            double area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
            if (Math.Abs(area) < 1e-9) return;
            int minX = Math.Max(0, (int)Math.Floor(Math.Min(x0, Math.Min(x1, x2))));
            int maxX = Math.Min(RW - 1, (int)Math.Ceiling(Math.Max(x0, Math.Max(x1, x2))));
            int minY = Math.Max(0, (int)Math.Floor(Math.Min(y0, Math.Min(y1, y2))));
            int maxY = Math.Min(RH - 1, (int)Math.Ceiling(Math.Max(y0, Math.Max(y1, y2))));
            double u0 = q.U[i0], u1 = q.U[i1], u2 = q.U[i2];
            double v0 = q.V[i0], v1 = q.V[i1], v2 = q.V[i2];
            double z0 = vz[i0], z1 = vz[i1], z2 = vz[i2];
            // 重心坐标增量递推, 内循环不做除法
            double dw0x = (y1 - y2) / area, dw0y = (x2 - x1) / area;
            double dw1x = (y2 - y0) / area, dw1y = (x0 - x2) / area;
            double dux = dw0x * (u0 - u2) + dw1x * (u1 - u2);
            double dvx = dw0x * (v0 - v2) + dw1x * (v1 - v2);
            double dzx = dw0x * (z0 - z2) + dw1x * (z1 - z2);
            for (int yy = minY; yy <= maxY; yy++)
            {
                double px = minX + 0.5, py = yy + 0.5;
                double w0 = ((x1 - px) * (y2 - py) - (y1 - py) * (x2 - px)) / area;
                double w1 = ((x2 - px) * (y0 - py) - (y2 - py) * (x0 - px)) / area;
                double uu = u2 + w0 * (u0 - u2) + w1 * (u1 - u2);
                double vv = v2 + w0 * (v0 - v2) + w1 * (v1 - v2);
                double zz = z2 + w0 * (z0 - z2) + w1 * (z1 - z2);
                int rowIdx = yy * RW;
                for (int xx = minX; xx <= maxX; xx++, w0 += dw0x, w1 += dw1x, uu += dux, vv += dvx, zz += dzx)
                {
                    if (w0 < -0.001 || w1 < -0.001 || w0 + w1 > 1.001) continue;
                    int idx = rowIdx + xx;
                    if (zz <= depthBuf[idx] - 0.01) continue;
                    int r, g, b, a;
                    if (q.Solid >= 0)
                    {
                        r = (q.Solid >> 16) & 255; g = (q.Solid >> 8) & 255; b = q.Solid & 255; a = 255;
                    }
                    else
                    {
                        int tx = (int)Math.Floor(uu), ty = (int)Math.Floor(vv);
                        if (tx < 0) tx = 0; if (tx > 63) tx = 63;
                        if (ty < 0) ty = 0; if (ty >= skinImgH) ty = skinImgH - 1;
                        int si = (ty * 64 + tx) * 4;
                        b = skinPx[si]; g = skinPx[si + 1]; r = skinPx[si + 2]; a = skinPx[si + 3];
                        if (a < 10) continue;
                    }
                    r = Math.Min(255, (int)(r * q.Shade));
                    g = Math.Min(255, (int)(g * q.Shade));
                    b = Math.Min(255, (int)(b * q.Shade));
                    if (a >= 250)
                    {
                        framePx[idx] = (255 << 24) | (r << 16) | (g << 8) | b;
                    }
                    else
                    {
                        int dst = framePx[idx];
                        int da = (dst >> 24) & 255;
                        int oa = a + da * (255 - a) / 255;
                        if (oa <= 0) continue;
                        int orr = (r * a + ((dst >> 16) & 255) * da * (255 - a) / 255) / oa;
                        int og = (g * a + ((dst >> 8) & 255) * da * (255 - a) / 255) / oa;
                        int ob = (b * a + (dst & 255) * da * (255 - a) / 255) / oa;
                        framePx[idx] = (oa << 24) | (orr << 16) | (og << 8) | ob;
                    }
                    if (a > 128) depthBuf[idx] = (float)zz;
                }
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
            string savedKey = CleanKey(S("aiApiKey"));
            if (key == "" || key.Length < 20 || (savedKey.Length >= 40 && key.Length < savedKey.Length / 2)) key = savedKey;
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
            public bool Locked; // 基础生存默认知识: 界面锁定不可删改
        }
        string memCat = "players";
        List<MemEntry> memEntries = new List<MemEntry>();
        Dictionary<string, object> memDoc, knowDoc;

        string MemFile() { return Path.Combine(S("coreDir"), "memory.json"); }
        string KnowFile() { return Path.Combine(S("coreDir"), "knowledge.json"); }
        // 基础生存默认知识随软件自带(appDir/core/knowledge.json, source=default), 记忆栏必显且锁定
        Dictionary<string, object> BundledKnowDoc()
        {
            return ReadJsonDoc(Path.Combine(appDir, "core", "knowledge.json"));
        }
        bool IsDefaultKnowledge(string key)
        {
            Dictionary<string, object> b = BundledKnowDoc();
            object v;
            if (key == null || !b.TryGetValue(key, out v)) return false;
            Dictionary<string, object> o = v as Dictionary<string, object>;
            return o != null && (DStr(o, "source") == "default" || DStr(o, "locked").ToLowerInvariant() == "true");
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
                    bool locked = IsDefaultKnowledge(k);
                    list.Add(new MemEntry { Cat = cat, Source = "knowledge", Index = -1, RefKey = k,
                        Title = k, Body = kbody, Locked = locked,
                        Meta = locked ? "默认自带 · 已锁定" : ksrc == "official" ? "官方知识" : ksrc == "community" ? "社区技巧" : "知识库" });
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
            F<TextBox>("MemTitle").IsReadOnly = false;
            F<TextBox>("MemBody").IsReadOnly = false;
            F<Button>("BtnMemSave").IsEnabled = true;
            F<Button>("BtnMemDelete").IsEnabled = true;
            bool running = BotRunning();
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
                if (IsDefaultKnowledge(title)) { MemSay("基础生存默认知识已锁定，不能修改"); return; }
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
                    int start = Math.Max(0, keep.Count - n);
                    return keep.GetRange(start, keep.Count - start).ToArray();
                }
            }
            catch { return new string[0]; }
        }
        void RefreshStatus()
        {
            bool running = BotRunning();
            string[] lines = Tail(logFile, 400);
            if (lines.Length == 0) lines = Tail(Path.Combine(S("coreDir"), "bot.log"), 200);
            string pos = "-", hp = "-", food = "-", plan = "";
            bool spawned = false;
            DateTime lastHeartbeatUtc = DateTime.MinValue;
            List<string> chat = new List<string>();
            foreach (string l in lines)
            {
                Match hb = Regex.Match(l, @"\[heartbeat\]\s*(-?\d+),(-?\d+),(-?\d+)\s+hp\s+([\d.]+)\s+food\s+(\d+)");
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
