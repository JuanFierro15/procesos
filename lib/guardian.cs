using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

// Sostiene un Job Object con KILL_ON_JOB_CLOSE. Protocolo por stdin/stdout:
//   al arrancar:    "listo" | "error <win32>"
//   "asignar <pid>" -> "ok" | "error <win32>"
//   "cerrar"        -> "cerrados <pid,pid,...>" (termina el job) y sale
//   EOF             -> sale; al cerrarse el handle Windows mata a los miembros
public static class Guardian {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinWs, MaxWs; public uint ActiveProcessLimit; public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic Basic; public Io Io; public UIntPtr p1, p2, p3, p4; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Extended i, int len);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr i, int len, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  static string Miembros(IntPtr job) {
    int len = 8 + IntPtr.Size * 4096;
    IntPtr buf = Marshal.AllocHGlobal(len);
    try {
      if (!QueryInformationJobObject(job, 3, buf, len, IntPtr.Zero)) return "";
      int n = Marshal.ReadInt32(buf, 4);
      var pids = new List<string>();
      for (int i = 0; i < n; i++) pids.Add(Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64().ToString());
      return string.Join(",", pids.ToArray());
    } finally { Marshal.FreeHGlobal(buf); }
  }

  static void Decir(string s) { Console.Out.Write(s + "\n"); Console.Out.Flush(); }

  public static void Correr() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var info = new Extended();
    info.Basic.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE, sin BREAKAWAY
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(Extended)))) {
      Decir("error " + Marshal.GetLastWin32Error()); return; }
    Decir("listo");
    string linea;
    while ((linea = Console.In.ReadLine()) != null) {
      if (linea.StartsWith("asignar ")) {
        int pid;
        if (!int.TryParse(linea.Substring(8), out pid)) {
          Decir("error 87"); // ERROR_INVALID_PARAMETER: no se cae el ayudante
          continue;
        }
        IntPtr p = OpenProcess(0x0101, false, pid); // SET_QUOTA | TERMINATE
        if (p != IntPtr.Zero && AssignProcessToJobObject(job, p)) Decir("ok");
        else Decir("error " + Marshal.GetLastWin32Error());
        if (p != IntPtr.Zero) CloseHandle(p);
      } else if (linea == "cerrar") {
        string antes = Miembros(job);
        TerminateJobObject(job, 1);
        Decir("cerrados " + antes);
        return;
      }
    }
  }
  public static int Main() { Correr(); return 0; }
}
