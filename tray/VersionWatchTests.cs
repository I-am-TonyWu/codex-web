using System;
using System.IO;
using Map = System.Collections.Generic.Dictionary<string,object>;
namespace CodexWebTray {
    internal static class VersionWatchTests {
        static void Check(bool ok,string name) {
            if(!ok) throw new Exception(name);
            Console.WriteLine("PASS: "+name);
        }
        static int Main(string[] args) {
            if (args.Length==1) {
                int pid;
                var target=VersionWatch.Target();
                var actual=VersionWatch.Server(Int32.Parse(args[0]),out pid);
                Console.WriteLine("Desktop="+target+" Web="+actual+" PID="+pid);
                Check(target!=null && actual==target,"live version");
                Check(VersionWatch.Quiet(),"live idle");
                return 0;
            }
            var empty=new object[0]; object[] one={"thread"};
            var queue=new Map(); var loaded=new Map{{"data",one}};
            Check(VersionWatch.Idle(queue,empty,loaded,id=>"idle"),"idle");
            Check(!VersionWatch.Idle(queue,empty,loaded,id=>"active"),"busy");
            Check(!VersionWatch.Idle(queue,empty,loaded,id=>null),"unknown");
            Check(!VersionWatch.Idle(queue,one,loaded,id=>"idle"),"approval");
            Check(!VersionWatch.Idle(new Map{{"thread",one}},empty,loaded,id=>"idle"),"queued");
            loaded["nextCursor"]="more";
            Check(!VersionWatch.Idle(queue,empty,loaded,id=>"idle"),"partial list");
            var path=Path.Combine(Path.GetTempPath(),Guid.NewGuid().ToString("N"));
            var w=new VersionWatch(path); var now=DateTime.UtcNow;
            Check(!w.Confirm(now,"a") && !w.Confirm(now.AddSeconds(3),"b"),"changed owner");
            Check(w.Confirm(now.AddSeconds(6),"b"),"confirmed");
            w=new VersionWatch(path);
            Check(!w.Confirm(now.AddMinutes(9),"b") && !w.Confirm(now.AddMinutes(9).AddSeconds(3),"b"),"persistent cooldown");
            Check(!w.Confirm(now.AddMinutes(11),"b") && w.Confirm(now.AddMinutes(11).AddSeconds(3),"b"),"retry");
            File.Delete(Path.Combine(path,"version-watch","attempt.txt"));
            Directory.Delete(Path.Combine(path,"version-watch")); Directory.Delete(path);
            return 0;
        }
    }
}
