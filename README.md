# procesos

Herramienta para lanzar comandos sin dejar procesos colgados.
Probada en Windows 11. En Linux y macOS corre, con los límites que dice
"Límites conocidos". Usa Node.js, sin dependencias externas.

## In English

`procesos` is a dependency-free Node.js tool for Windows (it also runs on Linux
and macOS, with the limits listed below) that solves one problem: when you
close a process on Windows, its children stay alive. For example, `timeout`
from Git Bash kills `claude.exe` but not the test suite it started.

`con-limite.mjs` launches a command, records its process tree and, at the end
(on normal exit, on timeout or on a signal), closes everything left alive from that
tree. `huerfanos.mjs` finds what is still alive from `con-limite` runs that
died abruptly, plus abandoned headless browsers, and lists or closes them.

The rest of this README is in Spanish.

## Para qué sirve

En Windows, cerrar un proceso no cierra a sus hijos: quedan vivos, sin dueño y
gastando memoria. Por ejemplo, `timeout 1200 claude -p ...` (el `timeout` de Git
Bash) corta solo `claude.exe`, y la suite de pruebas que claude había lanzado
sigue corriendo sola. En una prueba e2e, cortar el comando por tiempo puede
dejar diez Chrome headless huérfanos.

Además, en Git Bash muchos procesos que siguen trabajando aparecen con el padre
muerto (por cómo Git Bash emula `exec`). Por eso no sirve cerrar "todo lo que
tenga el padre muerto": se cerrarían trabajos vivos de otras sesiones.

Esta herramienta registra lo que lanza y cierra solo eso:

- `con-limite.mjs` lanza un comando, registra el árbol de procesos que va
  creando y, al terminar (bien, por tiempo o por una señal), cierra todo lo que
  quede vivo de ese árbol.
- `huerfanos.mjs` encuentra lo que quedó vivo de corridas de `con-limite` que
  murieron de golpe, y los navegadores headless abandonados. Los lista o los
  cierra.
- `lib/procesos.mjs` tiene la biblioteca compartida: lista procesos, los
  observa, arma el árbol, elige huérfanos y cierra.

Un equipo nunca tiene cero procesos, así que una lista de procesos vacía es un
error, igual que una consulta que falla. Si la consulta falla en menos de 5 s,
se reintenta una sola vez. La primera tiene un límite de 30 s y el reintento, de
10 s. Una consulta que no responde a tiempo no se reintenta.

Cuando el comando acaba, vence el tiempo o llega una señal, `con-limite` termina
en 30 s como máximo. Listar, cerrar y comprobar comparten un solo plazo de 18 s;
el resto queda para el job, la salida y el log. Si no puede comprobar que todo se
cerró, o algo sigue vivo, el registro queda para `huerfanos.mjs` y se avisa por
los errores.

## Instalación

Clona el repositorio (en esa ruta lo busca la skill `ciclo-verificado`; si no la usas, puede ir en cualquier carpeta):

```
git clone https://github.com/JuanFierro15/procesos.git "$HOME/.claude/herramientas/procesos"
```

Necesitas Node.js (probado con la versión 24). No hay dependencias que
instalar.

La usa la skill `ciclo-verificado` de
[claude-skills](https://github.com/JuanFierro15/claude-skills), que busca la herramienta en
`~/.claude/herramientas/procesos`.

## `con-limite.mjs`

```
node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] -- <comando> [args...]
```

- Con un solo argumento después de `--` corre el comando en la shell del sistema
  (`cmd.exe` en Windows, `/bin/sh` en otros). Con varios, lo lanza sin shell.
- En Windows, el comando corre dentro de un Job Object con `KILL_ON_JOB_CLOSE` y
  sin `BREAKAWAY_OK`: todo lo que nazca de él queda en el job, aunque el
  intermediario que lo lanzó muera enseguida, y al cerrar el job Windows lo
  cierra. Un ayudante de PowerShell (`lib/guardian.ps1`) sostiene el job y
  `lib/lanzador.mjs` lanza el comando recién cuando ya está asignado; si
  `con-limite` muere de golpe, el ayudante cae con él y Windows cierra el job.
  El observador y el registro siguen siendo el respaldo cuando no hay job.
- Sin shell, Windows no lanza un `.cmd` ni un `.bat`. Los comandos que instala
  npm (`codegraph`, `npx`, `npm`) son `.cmd`, y fallan con
  `spawn <nombre> ENOENT`. Para esos, pasar el comando entero como un solo
  argumento entre comillas: `-- "codegraph index -f"`.
- El comando arranca con la entrada estándar cerrada.
- Sin `--log`, la salida y los errores del comando salen por la salida y los
  errores de `con-limite`. Con `--log`, los dos van al archivo (se crea o se
  trunca) y el archivo termina con una línea como
  `[con-limite] fin codigo=0 segundos=3 cerrados=0`.
- `--minutos <n>` acepta decimales y debe ser mayor que 0. Si el comando no
  termina a tiempo, se cierra el comando y sus descendientes, se escribe
  `[con-limite] tiempo agotado tras <n> min` en el log (o en los errores) y se
  sale con 124.
- Si llega SIGINT, SIGTERM o SIGHUP, cierra el comando y sus descendientes y
  sale con 130.
- Mientras corre, guarda el registro `<estado>/<pid>-<inicioMs>.json` con el
  comando, la carpeta, la etiqueta y los descendientes que fue viendo, incluido
  el propio comando lanzado (una sola vez: el proceso real si ya lo vio, o uno
  provisional con la hora del lanzamiento si todavía no). El registro se escribe
  de forma atómica y se borra al terminar.
- El observador guarda los procesos vivos, sus antepasados y el comando lanzado;
  a los demás los olvida cuando faltan en 120 listas seguidas (cerca de un minuto).

Ejemplos:

```
node con-limite.mjs -- "npm test"
node con-limite.mjs --minutos 20 --log salida.log --etiqueta pruebas -- node --test
node con-limite.mjs -- node servidor.mjs --puerto 3000
```

Un proceso se identifica por PID **y** hora de inicio, porque Windows reutiliza
los PID. Cerrar un proceso significa cerrar su árbol: `taskkill /PID <pid> /T /F`
en Windows, `SIGKILL` en los demás.

## `huerfanos.mjs`

```
node huerfanos.mjs            # lista
node huerfanos.mjs --cerrar   # cierra y borra los registros abandonados
node huerfanos.mjs --resumen  # una línea, para avisos
```

- `huerfanos.mjs` lee los registros de `<estado>`, consulta la lista de procesos,
  imprime una línea por huérfano
  (`<pid> <nombre> <minutos> min <origen> <comando>`) y un total
  (`<n> procesos huerfanos`). No cierra nada.
- `--cerrar` cierra con su árbol cada proceso de la lista, borra los registros
  abandonados (también los que ya no tienen procesos vivos) e imprime
  `cerrados: <n>`. Nunca borra el registro de un `con-limite` vivo ni un
  registro inválido. Si falla un listado, el de antes o el de después de cerrar,
  no borra ningún registro y lo avisa por los errores; el siguiente `--cerrar`
  los borra.
  Si un proceso de un registro sigue vivo después de cerrar (no se dejó cerrar, o
  es un antepasado del propio `huerfanos.mjs`), ese registro queda y se avisa
  cuál es por los errores.
- `--resumen` no imprime nada si no hay huérfanos. Si los hay, imprime una sola
  línea con el total, los nombres y el comando para cerrarlos.
- Un argumento que no sea `--cerrar` ni `--resumen` termina con 2, sin listar ni
  cerrar nada, y muestra el uso. `--cerrar` y `--resumen` juntos también
  terminan con 2.

Un registro se considera abandonado cuando su `con-limite` (por PID y hora de
inicio) ya no está en la lista de procesos. De esos registros se listan solo los
descendientes que siguen vivos con el mismo PID y la misma hora de inicio. Como
el comando lanzado también queda en `descendientes`, si sigue vivo después de la
muerte de su `con-limite` también se lista y `--cerrar` lo cierra con su árbol.
También se listan los navegadores headless (`chrome`, `msedge`, `chromium`,
`headless_shell`) con `--headless`, sin `--type=`, cuyo padre ya no existe y que
llevan más de `PROCESOS_EDAD_NAVEGADOR_MIN` minutos vivos.

## Variables de entorno

- `PROCESOS_ESTADO`: carpeta de los registros. Por defecto, `estado/` junto a la
  herramienta.
- `PROCESOS_POLL_MS`: cada cuántos milisegundos se reescribe el registro. Por
  defecto 2000. Un valor no numérico, 0 o negativo usa 2000. No controla la
  observación de procesos: esa corre cada `min(PROCESOS_POLL_MS, 250)` ms, con
  un mínimo de 50 ms en Windows y de 100 ms en los demás sistemas.
- `PROCESOS_EDAD_NAVEGADOR_MIN`: edad mínima en minutos para considerar
  huérfano a un navegador headless. Por defecto 10.
- `PROCESOS_SIN_JOB`: si vale `1`, no se usa el Job Object aunque sea Windows;
  queda el observador y el registro como respaldo.
- `PROCESOS_PRUEBA_FALLA_LISTA`: solo para pruebas. Si vale `1`, la lista final
  de procesos de `con-limite` falla de forma simulada (el observador no se
  afecta), el registro queda para `huerfanos.mjs` y se avisa por los errores.
- `PROCESOS_PRUEBA_LISTADO`: solo para pruebas. Lista separada por comas con lo
  que pasa en cada consulta de procesos, en orden: `vacia` (devuelve `[]`),
  `falla` (termina con código 1), `cuelga` (no responde) o `bien` (la real). Acabada la lista, todas son
  reales. Un valor desconocido es un error. No afecta al observador de Windows.
- `PROCESOS_PRUEBA_SIN_OBSERVADOR`: solo para pruebas. Si vale `1`,
  `con-limite` no arranca el observador, para que una prueba del job no pase
  porque el observador alcanzó a ver al intermediario.
- `PROCESOS_PRUEBA_FALLA_JOB`: solo para pruebas. Si vale `1`, el ayudante del
  job se lanza con la ruta de un `.ps1` que no existe, para probar el camino de
  un ayudante que no arranca.
- `PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS`: solo para pruebas. Espera esa cantidad de
  milisegundos antes de asignar el comando al job.

## Límites conocidos

- En Linux, macOS y el modo sin job, un intermediario que vive menos que
  `PROCESOS_POLL_MS` y deja hijos vivos no se ve, así que sus hijos no se
  reconocen como descendientes. La excepción es el comando lanzado, que se
  reconoce desde el inicio y queda en el registro. En Windows con job no pasa:
  todo lo que nace dentro del job queda en el job.
- En Windows, lo que no nace del árbol del comando escapa al job: procesos
  creados por WMI, tareas programadas y servicios.
- Un programa que pide `CREATE_BREAKAWAY_FROM_JOB` sin consultar antes el job
  falla con el error 5.
- Los demonios que antes a veces sobrevivían (Gradle, adb) ahora se cierran
  siempre.
- Si el ayudante del job muere (antivirus, alguien lo mata), el comando muere
  con él y `con-limite` lo informa como fallo.
- El job suma unos 80 MB de memoria y entre 0,4 y 1 s más por corrida en
  Windows.
- En Windows, las señales llegan solo con Ctrl+C o al cerrarse la consola. Si a
  `con-limite` lo matan de golpe, su registro queda para `huerfanos.mjs`.
- En Linux y macOS, `ps` da la hora de inicio con precisión de segundos: un hijo
  que nace en el mismo segundo que el comando puede no reconocerse si el comando
  muere antes de la primera observación.
- En macOS, si la ruta de un navegador tiene espacios, su nombre no se reconoce
  como navegador headless.
- En Linux y macOS, `huerfanos.mjs --cerrar`
  cierra cada proceso registrado, no su subárbol.
- Las fallas de la lista de procesos se prueban de forma simulada, con
  `PROCESOS_PRUEBA_LISTADO` y `PROCESOS_PRUEBA_FALLA_LISTA`.

## Pruebas

```
node --test "pruebas/**/*.test.mjs"
```

Las pruebas usan una carpeta temporal en `PROCESOS_ESTADO` y
`PROCESOS_EDAD_NAVEGADOR_MIN=1000000`, para no tocar el estado real ni los
navegadores reales del equipo.

## Por qué no se usa el `timeout` de Git Bash

El `timeout` de Git Bash corta el proceso que lanzó, pero no su árbol: en
Windows los hijos siguen vivos y sin dueño. Tampoco permite cerrar por PID y
hora de inicio, ni distinguir los procesos de esta corrida de los de otras
sesiones. `con-limite` registra el árbol desde que arranca y cierra exactamente
esos procesos, incluso si un intermediario ya murió.

## Licencia

MIT. Ver [LICENSE](LICENSE).
