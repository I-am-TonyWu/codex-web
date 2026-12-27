using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Management;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace CodexWebTray {
    // Called only on the existing serialized monitor worker. No external scheduler or shell.
    internal sealed class VersionWatch {
        internal string Status = "waiting";
        internal DateTime Checked;
        DateTime next, deadline;
        string candidate, verifying;
        readonly string stamp;
        internal VersionWatch(string root) { stamp = Path.Combine(root, "version-watch", "attempt.txt"); }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern int GetPackagesByPackageFamily(string family, ref uint count, IntPtr names, ref uint length, IntPtr buffer);
        static bool Registered(string fullName) {
            string family = "OpenAI.Codex_" + fullName.Substring(fullName.LastIndexOf('_') + 1);
            uint count=0, length=0;
            if (GetPackagesByPackageFamily(family, ref count, IntPtr.Zero, ref length, IntPtr.Zero)!=122 || count!=1) return false;
            IntPtr names=Marshal.AllocHGlobal(IntPtr.Size), buffer=Marshal.AllocHGlobal(checked((int)length*2));
            try {
                return GetPackagesByPackageFamily(family, ref count, names, ref length, buffer)==0 && count==1 &&
                    String.Equals(fullName, Marshal.PtrToStringUni(Marshal.ReadIntPtr(names)), StringComparison.OrdinalIgnoreCase);
            } finally { Marshal.FreeHGlobal(buffer); Marshal.FreeHGlobal(names); }
        }
        internal static string Target() {
            var paths = Runtime.DesktopPaths().Select(p => Path.GetDirectoryName(p)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (paths.Length!=1) return null;
            var app = new DirectoryInfo(paths[0]);
            if (app.Parent==null || !app.Parent.Name.StartsWith("OpenAI.Codex_",StringComparison.OrdinalIgnoreCase) ||
                !Registered(app.Parent.Name)) return null;
            string folder=Path.Combine(app.FullName,"resources"), exe=Path.Combine(folder,"codex.exe");
            return File.Exists(exe) && File.Exists(Path.Combine(folder,"codex-code-mode-host.exe")) ? exe : null;
        }
        internal static string Server(int node, out int pid) {
            pid=0;
            string path=null;
            using (var query = new ManagementObjectSearcher("SELECT Name,ExecutablePath,CommandLine,ProcessId FROM Win32_Process WHERE ParentProcessId="+node))
            using (var rows=query.Get()) {
                foreach (ManagementObject child in rows) using (child) {
                    string name=(string)child["Name"];
                    if (String.Equals(name,"conhost.exe",StringComparison.OrdinalIgnoreCase)) continue;
                    if (pid!=0 || !String.Equals(name,"codex.exe",StringComparison.OrdinalIgnoreCase) ||
                        !Convert.ToString(child["CommandLine"]).Contains("app-server")) return null;
                    path=(string)child["ExecutablePath"]; pid=Convert.ToInt32(child["ProcessId"]);
                }
            }
            return path;
        }
        static Map Api(string route, object body=null) {
            var json=new JavaScriptSerializer();
            var req=(HttpWebRequest)WebRequest.Create(Paths.Url+"codex-api/"+route);
            req.Proxy=null; req.AllowAutoRedirect=false; req.Timeout=2000; req.ReadWriteTimeout=2000;
            if (body!=null) {
                req.Method="POST"; req.ContentType="application/json";
                byte[] data=Encoding.UTF8.GetBytes(json.Serialize(body));
                using(var s=req.GetRequestStream()) s.Write(data,0,data.Length);
            }
            using(var response=req.GetResponse())
            using(var reader=new StreamReader(response.GetResponseStream())) return (Map)json.DeserializeObject(reader.ReadToEnd());
        }
        static Map Loaded() {
            return (Map)Api("rpc",new {method="thread/loaded/list", @params=new {limit=100}})["result"];
        }
        internal static bool Idle(Map queue, object[] pending, Map loaded, Func<string,string> status) {
            if (queue==null || pending==null || pending.Length!=0 || loaded==null ||
                queue.Values.Any(v=>!(v is object[]) || ((object[])v).Length!=0)) return false;
            object cursor, data;
            if ((loaded.TryGetValue("nextCursor",out cursor) && cursor!=null) ||
                !loaded.TryGetValue("data",out data) || !(data is object[])) return false;
            foreach (var id in (object[])data) {
                if (!(id is string)) return false;
                string state=status((string)id);
                if (state!="idle" && state!="notLoaded") return false;
            }
            return true;
        }
        internal static bool Quiet() {
            var start=System.Diagnostics.Stopwatch.StartNew();
            return Idle(Api("thread-queue-state")["data"] as Map, Api("server-requests/pending")["data"] as object[], Loaded(), id=>{
                if (start.ElapsedMilliseconds>5000) return null;
                var result=(Map)Api("rpc",new {method="thread/read", @params=new {threadId=id,includeTurns=false}})["result"];
                return (string)((Map)((Map)result["thread"])["status"])["type"];
            });
        }
        internal bool Confirm(DateTime now, string key) {
            string previous=candidate; candidate=null;
            if (key==null || now < File.GetLastWriteTimeUtc(stamp).AddMinutes(10)) return false;
            if (previous!=key) { candidate=key; next=now.AddSeconds(3); return false; }
            Directory.CreateDirectory(Path.GetDirectoryName(stamp));
            File.WriteAllText(stamp,key);
            return true;
        }
        internal void Poll(Runtime runtime, Monitor monitor, Func<bool> cancelled) {
            DateTime now=DateTime.UtcNow;
            if (verifying==null && (monitor.State!=Lamp.Healthy || !monitor.Desktop || cancelled())) {
                candidate=null; next=DateTime.MinValue; Status="waiting"; return;
            }
            if (now<next) return;
            next=now.AddMinutes(2); Checked=now;
            try {
                if (verifying!=null) {
                    if (now>=deadline) { verifying=null; Status="verification timeout"; Paths.Log("Version watch: "+Status); return; }
                    next=now.AddSeconds(3);
                    int newPid;
                    if (monitor.State==Lamp.Healthy && runtime.Healthy() && Loaded()["data"] is object[] &&
                        String.Equals(Server(runtime.ServicePid,out newPid),verifying,StringComparison.OrdinalIgnoreCase)) {
                        verifying=null; Status="verified"; Paths.Log("Version watch verified app-server "+newPid);
                        next=now.AddMinutes(2);
                    }
                    return;
                }
                Status="deferred";
                int node=runtime.ServicePid, pid;
                string target=Target(), path=Server(node,out pid);
                if (target==null || String.IsNullOrEmpty(path)) { candidate=null; return; }
                if (String.Equals(path,target,StringComparison.OrdinalIgnoreCase)) { candidate=null; Status="current"; return; }
                int again;
                if (!Quiet() || !runtime.Healthy() || node!=runtime.ServicePid || Server(node,out again)!=path ||
                    again!=pid || Target()!=target || cancelled()) { candidate=null; Status="busy or changed"; return; }
                if (!Confirm(now,node+"|"+pid+"|"+target)) { Status=candidate==null?"cooldown":"rechecking"; return; }
                if (cancelled()) return;
                verifying=target; Status="verifying"; deadline=now.AddSeconds(45); next=now.AddSeconds(3);
                Paths.Log("Version watch restarting owned node "+node+" for "+target);
                runtime.Stop(); monitor.Retry(); monitor.Tick(DateTime.UtcNow);
            } catch (Exception ex) {
                candidate=null; Status="deferred: "+ex.GetType().Name;
                Paths.Log("Version watch "+Status);
            }
        }
    }
}
