using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Sostiene un Job Object con KILL_ON_JOB_CLOSE. Protocolo por stdin/stdout:
//   al arrancar:    "listo" | "error <win32>"
//   "asignar <pid>" -> "ok" | "error <win32>"; 5 si no es hijo del mismo padre
//   "mirar"         -> una linea "vivo <pid> <ppid> <inicioMs> <comando> <nombre>" por
//                      miembro que pudo abrir (el comando, en base64 de UTF-8, o "-")
//                      y "vistos <n>", o "error" si no se pudo: la corrida sigue
//   "cerrar"        -> una linea "miembro <pid> <inicioMs> <nombre>" por miembro
//                      (inicio 0 si no se pudo abrir), "cerrados <pid,pid,...>"
//                      (termina el job) y sale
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
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool dentro);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr p, out long inicio, out long fin, out long kernel, out long usuario);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr p, int formato, StringBuilder ruta, ref int largo);
  [StructLayout(LayoutKind.Sequential)] struct Basica {
    public IntPtr Salida, Peb, Afinidad, Prioridad, Pid, Padre; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int clase, ref Basica b, int largo, IntPtr ret);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int clase, ref IntPtr valor, int largo, IntPtr ret);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr p, int clase, IntPtr valor, int largo, out int ret);

  const uint CONSULTAR = 0x1000; // QUERY_LIMITED_INFORMATION

  // Hora de inicio de un proceso abierto (100 ns desde 1601), o 0.
  static long Inicio(IntPtr p) {
    long inicio, fin, kernel, usuario;
    return GetProcessTimes(p, out inicio, out fin, out kernel, out usuario) ? inicio : 0;
  }

  // Archivo que ejecuta un proceso abierto, sin la carpeta, o "".
  static string Nombre(IntPtr p) {
    var ruta = new StringBuilder(32768);
    int largo = ruta.Capacity;
    return QueryFullProcessImageName(p, 0, ruta, ref largo) ? Path.GetFileName(ruta.ToString()) : "";
  }

  // PID del padre de un proceso abierto, o 0.
  static long Padre(IntPtr p) {
    var b = new Basica();
    return NtQueryInformationProcess(p, 0, ref b, Marshal.SizeOf(typeof(Basica)), IntPtr.Zero) == 0 ? b.Padre.ToInt64() : 0;
  }

  static int Asignar(IntPtr job, int pid) {
    IntPtr p = OpenProcess(0x0101 | CONSULTAR, false, pid); // SET_QUOTA | TERMINATE
    if (p == IntPtr.Zero) return Marshal.GetLastWin32Error();
    try {
      long padre = Padre(p);
      if (padre == 0 || padre != Padre(GetCurrentProcess())) return 5; // ERROR_ACCESS_DENIED
      if (!AssignProcessToJobObject(job, p)) return Marshal.GetLastWin32Error();
      AsignarConsola(job, p, pid);
      return 0;
    } finally { CloseHandle(p); }
  }

  // Windows no cambia el padre de un proceso cuando ese padre muere: el host de una
  // consola compartida puede nombrar a uno anterior con el mismo PID. Si nacio
  // despues que el, con los dos abiertos, es su hijo.
  static bool EsSuConsola(IntPtr h, IntPtr p, int pid) {
    long inicio = Inicio(p);
    return inicio > 0 && Inicio(h) > inicio && Padre(h) == pid
      && Nombre(h).Equals("conhost.exe", StringComparison.OrdinalIgnoreCase);
  }

  // El host de consola del asignado puede quedar fuera del job, y si se traba nadie
  // mas lo cierra. Windows dice cual es, y se comprueba que sea el suyo: en la duda
  // queda fuera. Nace un momento despues que el: se lo espera hasta medio segundo.
  static void AsignarConsola(IntPtr job, IntPtr p, int pid) {
    long conLimite = Padre(GetCurrentProcess());
    for (int i = 0; i < 50; i++) {
      if (i > 0) System.Threading.Thread.Sleep(10);
      // Mientras el proceso arranca, la consulta falla o da a quien lo lanzo.
      IntPtr host = IntPtr.Zero;
      if (NtQueryInformationProcess(p, 49, ref host, IntPtr.Size, IntPtr.Zero) != 0) continue; // ConsoleHostProcess
      int pidHost = (int)(host.ToInt64() & 0x7FFFFFFC); // los 2 bits bajos son marcas
      if (pidHost == conLimite) continue;
      IntPtr h = OpenProcess(0x0101 | CONSULTAR, false, pidHost);
      if (h == IntPtr.Zero) continue;
      try {
        if (!EsSuConsola(h, p, pid)) continue;
        AssignProcessToJobObject(job, h);
        return;
      } finally { CloseHandle(h); }
    }
  }

  // Linea de comandos de un proceso abierto, en base64 de UTF-8, o "-".
  static string Comando(IntPtr p) {
    int largo;
    NtQueryInformationProcess(p, 60, IntPtr.Zero, 0, out largo); // ProcessCommandLineInformation
    if (largo <= 0) return "-";
    IntPtr buf = Marshal.AllocHGlobal(largo);
    try {
      if (NtQueryInformationProcess(p, 60, buf, largo, out largo) != 0) return "-";
      // UNICODE_STRING: el largo en bytes y, alineado, el puntero al texto.
      int bytes = (ushort)Marshal.ReadInt16(buf);
      IntPtr texto = Marshal.ReadIntPtr(buf, IntPtr.Size);
      if (bytes == 0 || texto == IntPtr.Zero) return "-";
      return Convert.ToBase64String(Encoding.UTF8.GetBytes(Marshal.PtrToStringUni(texto, bytes / 2)));
    } finally { Marshal.FreeHGlobal(buf); }
  }

  // Un miembro del job, o null si no se pudo abrir. `completo`: tambien su padre y su
  // comando.
  static string Miembro(IntPtr job, string pid, bool completo) {
    IntPtr p = OpenProcess(CONSULTAR, false, int.Parse(pid));
    if (p == IntPtr.Zero) return null;
    try {
      // Pudo morir despues de la consulta y dejar su PID a otro.
      bool dentro;
      if (!IsProcessInJob(p, job, out dentro) || !dentro) return null;
      long inicio = Inicio(p);
      if (inicio == 0) return null;
      // De FILETIME a milisegundos desde 1970.
      string hora = (inicio - 116444736000000000L) / 10000 + " ";
      return completo
        ? "vivo " + pid + " " + Padre(p) + " " + hora + Comando(p) + " " + Nombre(p)
        : "miembro " + pid + " " + hora + Nombre(p);
    } finally { CloseHandle(p); }
  }

  // Los PID del job separados por comas, o null si no se pudo consultar.
  static string Miembros(IntPtr job) {
    int len = 8 + IntPtr.Size * 4096;
    IntPtr buf = Marshal.AllocHGlobal(len);
    try {
      if (!QueryInformationJobObject(job, 3, buf, len, IntPtr.Zero)) return null;
      int n = Marshal.ReadInt32(buf, 4);
      var pids = new List<string>();
      for (int i = 0; i < n; i++) pids.Add(Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64().ToString());
      return string.Join(",", pids.ToArray());
    } finally { Marshal.FreeHGlobal(buf); }
  }

  // En bytes: Console.Out usa la pagina de codigos de la consola, y cambiarla a
  // UTF-8 puede poner un BOM delante de la primera linea.
  static readonly Stream salida = Console.OpenStandardOutput();
  static void Decir(string s) {
    byte[] b = new UTF8Encoding(false).GetBytes(s + "\n");
    salida.Write(b, 0, b.Length);
    salida.Flush();
  }

  static void Mirar(IntPtr job) {
    string ahora = Miembros(job);
    if (ahora == null) { Decir("error"); return; }
    int vistos = 0;
    if (ahora != "") foreach (string pid in ahora.Split(',')) {
      string vivo = Miembro(job, pid, true);
      if (vivo == null) continue;
      Decir(vivo);
      vistos++;
    }
    Decir("vistos " + vistos);
  }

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
        int error = Asignar(job, pid);
        Decir(error == 0 ? "ok" : "error " + error);
      } else if (linea == "mirar") {
        // Si el ayudante se cae, Windows cierra la corrida: aqui no sale ningun error.
        try { Mirar(job); } catch (Exception) { Decir("error"); }
      } else if (linea == "cerrar") {
        string antes = Miembros(job);
        if (!string.IsNullOrEmpty(antes)) foreach (string pid in antes.Split(',')) Decir(Miembro(job, pid, false) ?? "miembro " + pid + " 0 ");
        TerminateJobObject(job, 1);
        Decir("cerrados " + antes);
        return;
      }
    }
  }
  public static int Main() { Correr(); return 0; }
}
