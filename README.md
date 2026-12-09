# procesos

Herramienta para lanzar comandos sin dejar procesos colgados.
Probada en Windows 11. En Linux y macOS corre, con los limites que dice
"Limites conocidos". Usa Node.js, sin dependencias externas.

## Para que sirve

En Windows, cerrar un proceso no cierra a sus hijos: quedan vivos, sin dueno y
gastando memoria. Por ejemplo, `timeout 1200 claude -p ...` (el `timeout` de Git
Bash) corta solo `claude.exe`, y la suite de pruebas que claude habia lanzado
sigue corriendo sola. En una prueba e2e, cortar el comando por tiempo puede
dejar diez Chrome headless huerfanos.

Ademas, en Git Bash muchos procesos que siguen trabajando aparecen con el padre
muerto (por como Git Bash emula `exec`). Por eso no sirve cerrar "todo lo que
tenga el padre muerto": se cerrarian trabajos vivos de otras sesiones.

Esta herramienta registra lo que lanza y cierra solo eso:

- `con-limite.mjs` lanza un comando, registra el arbol de procesos que va
  creando y, al terminar (bien, por tiempo o por una senal), cierra todo lo que
  quede vivo de ese arbol.
- `huerfanos.mjs` encuentra lo que quedo vivo de corridas de `con-limite` que
  murieron de golpe, y los navegadores headless abandonados. Los lista o los
  cierra.
- `lib/procesos.mjs` tiene la biblioteca compartida: lista procesos, los
  observa, arma el arbol, elige huerfanos y cierra.

## `con-limite.mjs`

```
node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] -- <comando> [args...]
```

- Con un solo argumento despues de `--` corre el comando en la shell del sistema
  (`cmd.exe` en Windows, `/bin/sh` en otros). Con varios, lo lanza sin shell.
- En Windows, el comando corre dentro de un Job Object con `KILL_ON_JOB_CLOSE` y
  sin `BREAKAWAY_OK`: todo lo que nazca de el queda en el job, aunque el
  intermediario que lo lanzo muera enseguida, y al cerrar el job Windows lo
  cierra. Un ayudante de PowerShell (`lib/guardian.ps1`) sostiene el job y
  `lib/lanzador.mjs` lanza el comando recien cuando ya esta asignado; si
  `con-limite` muere de golpe, el ayudante cae con el y Windows cierra el job.
  El observador y el registro siguen siendo el respaldo cuando no hay job.
- Sin shell, Windows no lanza un `.cmd` ni un `.bat`. Los comandos que instala
  npm (`codegraph`, `npx`, `npm`) son `.cmd`, y fallan con
  `spawn <nombre> ENOENT`. Para esos, pasar el comando entero como un solo
  argumento entre comillas: `-- "codegraph index -f"`.
- El comando arranca con la entrada estandar cerrada.
- Sin `--log`, la salida y los errores del comando salen por la salida y los
  errores de `con-limite`. Con `--log`, los dos van al archivo (se crea o se
  trunca) y el archivo termina con una linea como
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
  provisional con la hora del lanzamiento si todavia no). El registro se escribe
  de forma atomica y se borra al terminar.

Ejemplos:

```
node con-limite.mjs -- "npm test"
node con-limite.mjs --minutos 20 --log salida.log --etiqueta pruebas -- node --test
node con-limite.mjs -- node servidor.mjs --puerto 3000
```

Un proceso se identifica por PID **y** hora de inicio, porque Windows reutiliza
los PID. Cerrar un proceso significa cerrar su arbol: `taskkill /PID <pid> /T /F`
en Windows, `SIGKILL` en los demas.

## `huerfanos.mjs`

```
node huerfanos.mjs            # lista
node huerfanos.mjs --cerrar   # cierra y borra los registros abandonados
node huerfanos.mjs --resumen  # una linea, para avisos
```

- `huerfanos.mjs` lee los registros de `<estado>`, consulta la lista de procesos
  una sola vez, imprime una linea por huerfano
  (`<pid> <nombre> <minutos> min <origen> <comando>`) y un total
  (`<n> procesos huerfanos`). No cierra nada.
- `--cerrar` cierra con su arbol cada proceso de la lista, borra los registros
  abandonados (tambien los que ya no tienen procesos vivos) e imprime
  `cerrados: <n>`. Nunca borra el registro de un `con-limite` vivo ni un
  registro invalido.
- `--resumen` no imprime nada si no hay huerfanos. Si los hay, imprime una sola
  linea con el total, los nombres y el comando para cerrarlos.
- Un argumento que no sea `--cerrar` ni `--resumen` termina con 2, sin listar ni
  cerrar nada, y muestra el uso. `--cerrar` y `--resumen` juntos tambien
  terminan con 2.

Un registro se considera abandonado cuando su `con-limite` (por PID y hora de
inicio) ya no esta en la lista de procesos. De esos registros se listan solo los
descendientes que siguen vivos con el mismo PID y la misma hora de inicio. Como
el comando lanzado tambien queda en `descendientes`, si sigue vivo despues de la
muerte de su `con-limite` tambien se lista y `--cerrar` lo cierra con su arbol.
Tambien se listan los navegadores headless (`chrome`, `msedge`, `chromium`,
`headless_shell`) con `--headless`, sin `--type=`, cuyo padre ya no existe y que
llevan mas de `PROCESOS_EDAD_NAVEGADOR_MIN` minutos vivos.

## Variables de entorno

- `PROCESOS_ESTADO`: carpeta de los registros. Por defecto, `estado/` junto a la
  herramienta.
- `PROCESOS_POLL_MS`: cada cuantos milisegundos se reescribe el registro. Por
  defecto 2000. Un valor no numerico, 0 o negativo usa 2000. No controla la
  observacion de procesos: esa corre cada `min(PROCESOS_POLL_MS, 250)` ms, con
  un minimo de 50 ms en Windows y de 100 ms en los demas sistemas.
- `PROCESOS_EDAD_NAVEGADOR_MIN`: edad minima en minutos para considerar
  huerfano a un navegador headless. Por defecto 10.
- `PROCESOS_SIN_JOB`: si vale `1`, no se usa el Job Object aunque sea Windows;
  queda el observador y el registro como respaldo.
- `PROCESOS_PRUEBA_FALLA_LISTA`: solo para pruebas. Si vale `1`, la lista final
  de procesos de `con-limite` falla de forma simulada (el observador no se
  afecta), el registro queda para `huerfanos.mjs` y se avisa por los errores.
- `PROCESOS_PRUEBA_SIN_OBSERVADOR`: solo para pruebas. Si vale `1`,
  `con-limite` no arranca el observador, para que una prueba del job no pase
  porque el observador alcanzo a ver al intermediario.
- `PROCESOS_PRUEBA_FALLA_JOB`: solo para pruebas. Si vale `1`, el ayudante del
  job se lanza con la ruta de un `.ps1` que no existe, para probar el camino de
  un ayudante que no arranca.
- `PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS`: solo para pruebas. Espera esa cantidad de
  milisegundos antes de asignar el comando al job.

## Limites conocidos

- En Linux, macOS y el modo sin job, un intermediario que vive menos que
  `PROCESOS_POLL_MS` y deja hijos vivos no se ve, asi que sus hijos no se
  reconocen como descendientes. La excepcion es el comando lanzado, que se
  reconoce desde el inicio y queda en el registro. En Windows con job no pasa:
  todo lo que nace dentro del job queda en el job.
- En Windows, lo que no nace del arbol del comando escapa al job: procesos
  creados por WMI, tareas programadas y servicios.
- Un programa que pide `CREATE_BREAKAWAY_FROM_JOB` sin consultar antes el job
  falla con el error 5.
- Los demonios que antes a veces sobrevivian (Gradle, adb) ahora se cierran
  siempre.
- Si el ayudante del job muere (antivirus, alguien lo mata), el comando muere
  con el y `con-limite` lo informa como fallo.
- El job suma unos 80 MB de memoria y entre 0,4 y 1 s mas por corrida en
  Windows.
- En Windows, las senales llegan solo con Ctrl+C o al cerrarse la consola. Si a
  `con-limite` lo matan de golpe, su registro queda para `huerfanos.mjs`.
- En Linux y macOS, `ps` da la hora de inicio con precision de segundos: un hijo
  que nace en el mismo segundo que el comando puede no reconocerse si el comando
  muere antes de la primera observacion.
- En macOS, si la ruta de un navegador tiene espacios, su nombre no se reconoce
  como navegador headless.
- En Linux y macOS, `huerfanos.mjs --cerrar`
  cierra cada proceso registrado, no su subarbol.
- La falla de la lista de procesos solo se prueba de forma simulada, con
  `PROCESOS_PRUEBA_FALLA_LISTA`.

## Pruebas

```
node --test "pruebas/**/*.test.mjs"
```

Las pruebas usan una carpeta temporal en `PROCESOS_ESTADO` y
`PROCESOS_EDAD_NAVEGADOR_MIN=1000000`, para no tocar el estado real ni los
navegadores reales del equipo.

## Por que no se usa el `timeout` de Git Bash

El `timeout` de Git Bash corta el proceso que lanzo, pero no su arbol: en
Windows los hijos siguen vivos y sin dueno. Tampoco permite cerrar por PID y
hora de inicio, ni distinguir los procesos de esta corrida de los de otras
sesiones. `con-limite` registra el arbol desde que arranca y cierra exactamente
esos procesos, incluso si un intermediario ya murio.
