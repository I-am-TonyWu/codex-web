using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace CodexWebTray {
    internal static class Preview {
        private const int Port = 18955;
        private const string Url = "http://127.0.0.1:18955/";
        private static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexWebTrayPreview", Program.Version);

        private static bool Healthy(Process child) {
            if (child.HasExited) return false;
            try {
                var request = (HttpWebRequest)WebRequest.Create(Url);
                request.Proxy = null;
                request.Timeout = 500;
                using (var response = (HttpWebResponse)request.GetResponse()) return response.StatusCode == HttpStatusCode.OK;
            } catch (WebException) { return false; }
        }
        private static void Open(string address) {
            Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
        }

        internal static int Run(bool openBrowser, bool checkOnly) {
            try {
                if (IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(listener => listener.Port == Port))
                    throw new IOException("预览端口 18955 已占用。");
                var codex = Runtime.FindDesktopCodex();
                if (String.IsNullOrEmpty(codex)) throw new IOException("未找到桌面 Codex CLI。");
                Directory.CreateDirectory(Root);
                var payload = Paths.Extract(Root);
                var home = Path.Combine(Root, "codex-home");
                var workspace = Path.Combine(Root, "workspace");
                Directory.CreateDirectory(home);
                Directory.CreateDirectory(workspace);
                var info = new ProcessStartInfo(Path.Combine(payload, "node.exe"),
                    "\"" + Path.Combine(payload, "bootstrap.cjs") + "\" --host 127.0.0.1 --port " + Port +
                    " --no-password --no-open --no-tunnel --no-login --no-memories --sandbox-mode read-only --approval-policy on-request");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WorkingDirectory = workspace;
                info.RedirectStandardInput = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                info.StandardOutputEncoding = Encoding.UTF8;
                info.StandardErrorEncoding = Encoding.UTF8;
                info.EnvironmentVariables["CODEX_HOME"] = home;
                info.EnvironmentVariables["CODEXUI_CODEX_COMMAND"] = codex;
                info.EnvironmentVariables["CODEX_TRAY_APP_ROOT"] = Path.Combine(payload, "app");
                using (var job = new Job())
                using (var child = new Process { StartInfo = info }) {
                    child.OutputDataReceived += (_, eventArgs) => { };
                    child.ErrorDataReceived += (_, eventArgs) => {
                        if (eventArgs.Data != null) Log(eventArgs.Data);
                    };
                    child.Start();
                    job.Assign(child);
                    child.BeginOutputReadLine();
                    child.BeginErrorReadLine();
                    child.StandardInput.WriteLine("GO");
                    child.StandardInput.Flush();
                    for (var i = 0; i < 60 && !Healthy(child); i++) {
                        if (child.HasExited) throw new IOException("预览服务启动失败，请查看预览日志。");
                        Thread.Sleep(100);
                    }
                    if (!Healthy(child)) throw new IOException("预览服务未就绪。");
                    if (checkOnly) {
                        var request = (HttpWebRequest)WebRequest.Create(Url + "api/v2/bootstrap");
                        request.Proxy = null;
                        request.Timeout = 10000;
                        using (var response = (HttpWebResponse)request.GetResponse())
                        using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8)) {
                            if (!reader.ReadToEnd().Contains("\"threads\"")) throw new IOException("预览工作区接口未就绪。");
                        }
                        File.WriteAllText(Path.Combine(Root, "verified.txt"), Program.Version + "\n" + Url + "\nworkspace bootstrap OK");
                        return 0;
                    }
                    using (var icon = Icons.Make(Lamp.Healthy))
                    using (var context = new ApplicationContext())
                    using (var tray = new NotifyIcon { Icon = icon, Text = "Codex Web " + Program.Version + " 预览", Visible = true })
                    using (var menu = new ContextMenuStrip())
                    using (var timer = new System.Windows.Forms.Timer { Interval = 1000 }) {
                        menu.Items.Add("打开预览", null, (_, eventArgs) => Open(Url));
                        menu.Items.Add("退出预览", null, (_, eventArgs) => context.ExitThread());
                        tray.ContextMenuStrip = menu;
                        tray.DoubleClick += (_, eventArgs) => Open(Url);
                        timer.Tick += (_, eventArgs) => { if (child.HasExited) context.ExitThread(); };
                        timer.Start();
                        if (openBrowser) Open(Url);
                        Application.Run(context);
                        tray.Visible = false;
                    }
                }
                return 0;
            } catch (Exception error) {
                Log(error.Message);
                if (!checkOnly) MessageBox.Show(error.Message, "Codex Web " + Program.Version + " 预览", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        private static void Log(string message) {
            try { File.AppendAllText(Path.Combine(Root, "preview.log"), message + Environment.NewLine, Encoding.UTF8); }
            catch (IOException) { }
        }
    }
}
