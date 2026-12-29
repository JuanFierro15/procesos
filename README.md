# procesos

Herramienta para lanzar comandos sin dejar procesos colgados.
Probada en Windows 11. En Linux y macOS corre, con los límites que dice
"Límites conocidos". Usa Node.js, sin dependencias externas.

## In English

`procesos` is a dependency-free Node.js tool for Windows (it also runs on Linux
and macOS, with the limits listed below) that solves one problem: when you
close a process on Windows, its children stay alive. For example, `timeout`
from Git Bash kills `claude.exe` but not the test suite it started.

`con-limite.mjs` launches a command, records the processes it creates and, at the
end (on normal exit, on timeout or on a signal), closes the ones left alive. It
only closes a process after checking that it belongs to the run; when in doubt, it
warns and leaves it alone. `huerfanos.mjs` finds what is still alive from `con-limite` runs that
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

- `con-limite.mjs` lanza un comando, registra los procesos que va creando y, al
  terminar (bien, por tiempo o por una señal), cierra los que queden vivos.
- `huerfanos.mjs` encuentra lo que quedó vivo de corridas de `con-limite` que
  murieron de golpe, y los navegadores headless abandonados. Los lista o los
  cierra.
- Con `--turno`, `con-limite` espera a que ninguna otra corrida del equipo tenga ese
  turno. `turnos.mjs` muestra quién tiene cada uno y quién sigue.
- `lib/turnos.mjs` es la fila de los turnos, y `lib/procesos.mjs` tiene la biblioteca compartida: lista procesos, los
  observa, reconoce los de una corrida, elige huérfanos y cierra.

Solo se cierra un proceso si se comprobó que es de la corrida. En la duda, se avisa
y no se cierra: es preferible que quede uno vivo a cerrar el de otro programa.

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
node con-limite.mjs [--minutos <n>] [--log <archivo>] [--etiqueta <texto>] [--turno <turno>[,<turno>] [--espera <min>]] -- <comando> [args...]
```

- Con un solo argumento después de `--` corre el comando en la shell del sistema
  (`cmd.exe` en Windows, `/bin/sh` en otros). Con varios, lo lanza sin shell.
- En Windows, el comando corre dentro de un Job Object con `KILL_ON_JOB_CLOSE` y
  sin `BREAKAWAY_OK`: todo lo que nazca de él queda en el job, aunque el
  intermediario que lo lanzó muera enseguida, y al cerrar el job Windows lo
  cierra. Un ayudante de PowerShell (`lib/guardian.ps1`) sostiene el job y
  `lib/lanzador.mjs` lanza el comando recién cuando ya está asignado; si
  `con-limite` muere de golpe, el ayudante cae con él y Windows cierra el job.
  Al terminar, lo que se cierra lo decide solo el job. Mientras corre, el registro se
  arma con lo que el ayudante dice que hay en el job, cada 250 ms como máximo. Sin job,
  lo arma un observador que lista todos los procesos del equipo (ver "Cómo se sabe de
  quién es un proceso"): en Windows gasta alrededor de un quinto de un núcleo por
  corrida, así que solo corre mientras no haya job o si el ayudante deja de contestar.
- Sin shell, Windows no lanza un `.cmd` ni un `.bat`. Los comandos que instala
  npm (`codegraph`, `npx`, `npm`) son `.cmd`, y fallan con
  `spawn <nombre> ENOENT`. Para esos, pasar el comando entero como un solo
  argumento entre comillas: `-- "codegraph index -f"`.
- El comando arranca con la entrada estándar cerrada.
- Sin `--log`, la salida y los errores del comando salen por la salida y los
  errores de `con-limite`. Con `--log`, los dos van al archivo (se crea o se
  trunca) y el archivo termina con una línea como
  `[con-limite] fin codigo=0 segundos=3 cerrados=0`.
- Por cada proceso que cierra escribe una línea en el log, o en los errores si no
  hay `--log`:
  `[con-limite] cerrado pid=1234 nombre=node.exe inicio=2026-01-02T03:04:05.678Z`.
  El inicio es `desconocido` si no se pudo leer. El host de consola
  (`conhost.exe`) que Windows crea solo no se nombra ni se cuenta.
- `--minutos <n>` acepta decimales y debe ser mayor que 0. Si el comando no
  termina a tiempo, se cierran el comando y los demás de la corrida, se escribe
  `[con-limite] tiempo agotado tras <n> min` en el log (o en los errores) y se
  sale con 124.
- Si llega SIGINT, SIGTERM o SIGHUP, cierra el comando y los demás de la corrida y
  sale con 130.
- Mientras corre, guarda el registro `<estado>/<pid>-<inicioMs>.json` con su
  versión (`"version": 2`), el comando, la carpeta, la etiqueta y, en
  `descendientes`, los procesos reconocidos que seguían vivos en la última lista. Si
  al terminar no se pudo comprobar el cierre, también los que informó el job con su
  hora de inicio. El
  propio comando aparece cuando una lista lo trae. El registro se escribe de forma
  atómica y se borra al terminar.

Ejemplos:

```
node con-limite.mjs -- "npm test"
node con-limite.mjs --minutos 20 --log salida.log --etiqueta pruebas -- node --test
node con-limite.mjs -- node servidor.mjs --puerto 3000
```

## Turnos

Para lo que no puede correr dos veces a la vez en el mismo PC, aunque lo lancen sesiones
distintas:

```
node con-limite.mjs --turno suite --minutos 20 -- "npm test"
node con-limite.mjs --turno suite,navegador --espera 90 -- "npm run e2e"
node turnos.mjs   # quién tiene cada turno, desde cuándo, qué corre y quién sigue
```

Hay tres: `gemini` (revisiones con cuota compartida), `navegador` y `suite` (pruebas
completas). Otro nombre es un error, para que uno mal escrito no pase por un turno
distinto.

- Si el turno está ocupado, espera y arranca solo, por orden de llegada. Avisa por los
  errores a quién espera.
- `--espera <min>` es el tope de la fila: 60 si no se dice. Al cumplirse sale con **75**,
  dice quién lo tenía y no corre nada. También sale con 75 si no pudo tomar el turno por
  otra causa. Nunca corre sin turno.
- `--minutos` cuenta desde que arranca el comando, no desde que hace fila. El log se abre
  también en ese momento: mientras espera, y si se rinde, no lo toca.
- El turno se suelta solo cuando la corrida termina, falla, la cierran de golpe o se
  reinicia el PC. Si murió y dejó algo corriendo, el siguiente espera a que termine, dice
  qué proceso es y cómo cerrarlo (`huerfanos.mjs --cerrar`).
- Dos turnos se piden juntos, separados por comas, y se toman siempre en el mismo orden:
  así dos corridas no se quedan esperando la una a la otra. Mientras espera el segundo ya
  tiene el primero.
- Una corrida dentro de otra que ya tiene el turno no la espera; con otras de adentro sí
  hace fila. Desde adentro se puede sumar uno que va después en la lista (`suite` con
  `navegador` afuera), pero no uno anterior: sale con 75 y pide que vayan juntos.

**Cómo se garantiza.** Un turno es de quien tiene tomado un nombre del sistema operativo,
que se lo da a un solo proceso y lo suelta cuando ese proceso muere: un tubo con nombre
en Windows, un socket abstracto en Linux y un archivo bloqueado en macOS. No hay un
archivo que diga quién lo tiene, así que no puede quedar tomado por un muerto. La
carpeta de los turnos guarda solo el orden de llegada y lo que muestra `turnos.mjs`: si
no se puede usar, se avisa y se pierde el orden, no el turno.

## Cómo se sabe de quién es un proceso

Un proceso se identifica por PID **y** hora de inicio, porque Windows reutiliza los
PID. En Windows la hora tiene que ser exacta, en milisegundos; en Linux y macOS, que
la dan en segundos, se admiten 2 s de diferencia.

**En Windows, con job,** son de la corrida los procesos que Windows tiene en el job.
Al terminar se cierra el job y nada más. El ayudante solo mete en él al proceso que
lanzó el mismo `con-limite`, y a su host de consola. Si no puede asignarlo o no
responde, cierra al ayudante y a `lib/lanzador.mjs`, que todavía no corrió nada y pudo
quedar en ese job, y lanza el comando directo, sin job.

**Sin job** (en Linux y macOS siempre) se mira cada lista de procesos. Uno es de la
corrida si:

- su padre ya se reconoció y la misma lista los trae vivos a los dos. En Windows,
  además, el padre tiene que haber empezado antes. En Linux y macOS no hace falta:
  ahí el sistema cambia el padre de un proceso cuando el suyo muere; o
- lo lanzó el propio comando, mientras el comando seguía vivo. En Windows, uno
  nacido hasta 20 ms después del lanzamiento no cuenta por esta vía: el reloj de Node
  puede ir atrasado, y ese PID todavía podía ser de otro.

Una lista pedida antes de lanzar el comando no cuenta, aunque llegue después: ahí su
PID podía ser de otro. Si un PID falta en una lista, o vuelve con otra hora, deja de
ser de la corrida.

Al terminar se cierra el comando y luego, en una sola pasada, los reconocidos. En
Windows se abre cada proceso, se compara su hora exacta y se termina ese mismo
proceso; en los demás se compara con una lista recién tomada y se manda `SIGKILL`.
Lo que siga vivo se avisa por su nombre y queda en el registro.

## `huerfanos.mjs`

```
node huerfanos.mjs            # lista
node huerfanos.mjs --cerrar   # cierra y borra los registros abandonados
node huerfanos.mjs --resumen  # una o dos líneas, para avisos
```

- `huerfanos.mjs` lee los registros de `<estado>`, consulta la lista de procesos,
  imprime una línea por huérfano
  (`<pid> <nombre> <minutos> min <origen> <comando>`) y un total
  (`<n> procesos huerfanos`). No cierra nada.
- `--cerrar` cierra cada proceso de la lista, si todavía es el mismo que dice el
  registro (en Windows, con la hora exacta), pero no a los hijos que el registro no
  nombra. Borra los registros
  abandonados (también los que ya no tienen procesos vivos) e imprime
  `cerrados: <n>`. Nunca borra el registro de un `con-limite` vivo ni un
  registro inválido. Si falla un listado, el de antes o el de después de cerrar,
  no borra ningún registro y lo avisa por los errores; el siguiente `--cerrar`
  los borra.
  Si un proceso de un registro sigue vivo después de cerrar (no se dejó cerrar, o
  es un antepasado del propio `huerfanos.mjs`), ese registro queda y se avisa
  cuál es por los errores. Pasa lo mismo con uno que se anotó mientras
  `huerfanos.mjs` corría: lo cierra el siguiente `--cerrar`.
- `--resumen` no imprime nada si no hay huérfanos. Si los hay, imprime una sola
  línea con el total, los nombres y el comando para cerrarlos. Si hay procesos de
  registros viejos, agrega otra línea con el comando para mirarlos.
- Un argumento que no sea `--cerrar` ni `--resumen` termina con 2, sin listar ni
  cerrar nada, y muestra el uso. `--cerrar` y `--resumen` juntos también
  terminan con 2.

Un registro se considera abandonado cuando su `con-limite` (por PID y hora de
inicio) ya no está en la lista de procesos. En Linux también cuenta como vivo si el
comando de ese PID lleva `--` entre espacios, como el de todo `con-limite`, aunque la
hora sea otra: cuando salta el reloj del equipo, `ps` corre la de todos. De esos
registros se listan solo los
descendientes que siguen vivos con el mismo PID y la misma hora de inicio. Como
el comando lanzado también queda en `descendientes`, si sigue vivo después de la
muerte de su `con-limite` también se lista y `--cerrar` lo cierra.
También se listan los navegadores headless (`chrome`, `msedge`, `chromium`,
`headless_shell`) con `--headless`, sin `--type=`, cuyo padre ya no existe y que
llevan más de `PROCESOS_EDAD_NAVEGADOR_MIN` minutos vivos.

### Si tienes registros viejos

Las versiones anteriores escribían registros sin `version`, que pueden nombrar
procesos de otros programas. Por eso ya no se cierra nada de ellos:

- el listado los muestra aparte, después del total, y `--resumen` los cuenta en su
  propia línea;
- `--cerrar` los deja vivos, avisa cuáles son y conserva el registro. Cuando ya no
  queda ninguno vivo, borra el registro.

Mira el listado y cierra a mano los que reconozcas como tuyos.

## Variables de entorno

- `PROCESOS_ESTADO`: carpeta de los registros. Por defecto, `estado/` junto a la
  herramienta.
- `PROCESOS_TURNOS`: carpeta de los turnos. Por defecto, `.procesos-turnos` en la
  carpeta del usuario, la misma para todas las copias de la herramienta. Con otra
  carpeta, los turnos son otros.
- `PROCESOS_TURNOS_HEREDADOS`: la pone `con-limite` para las corridas que van dentro de
  la suya. No se escribe a mano.
- `PROCESOS_POLL_MS`: cada cuántos milisegundos se reescribe el registro. Por
  defecto 2000. Un valor no numérico, 0 o negativo usa 2000. No controla la
  observación de procesos: esa corre cada `min(PROCESOS_POLL_MS, 250)` ms, con
  un mínimo de 50 ms en Windows y de 100 ms en los demás sistemas. La consulta al job
  usa ese mismo intervalo.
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
  reales. Un valor desconocido es un error. No afecta al observador. En Linux y
  macOS, cerrar a otros además del comando pide una lista más.
- `PROCESOS_PRUEBA_FALLA_CIERRE`: solo para pruebas. Si vale `1`, el cierre por PID
  y hora de inicio no cierra ninguno, como si no se dejaran. No afecta al job ni al
  cierre del comando.
- `PROCESOS_PRUEBA_SIN_OBSERVADOR`: solo para pruebas. Si vale `1`,
  `con-limite` no arranca el observador ni le pregunta al job quiénes están adentro,
  para que una prueba del cierre no pase porque alguno alcanzó a ver al intermediario.
- `PROCESOS_PRUEBA_FALLA_JOB`: solo para pruebas. Si vale `1`, el ayudante del
  job se lanza con la ruta de un `.ps1` que no existe, para probar el camino de
  un ayudante que no arranca.
- `PROCESOS_PRUEBA_ESPERA_ASIGNAR_MS`: solo para pruebas. Espera esa cantidad de
  milisegundos antes de asignar el comando al job.

## Límites conocidos

- Los turnos valen para un PC y un usuario. No se comparten entre dos PC, ni con un
  contenedor o WSL, y un turno no reserva cuota de ningún servicio.
- Un turno solo ordena a quien lo pide: un comando lanzado sin `--turno` no espera.
- Si a `con-limite` lo matan antes de que su registro nombre al comando y no hay job
  (en Linux y macOS siempre), ese comando sigue corriendo y el turno se suelta igual.
- Si el reloj del equipo salta, el orden de la fila puede cambiar.
- Si una corrida tiene dos turnos y lanza a la vez dos que los piden anidados y al revés
  (una `navegador` y adentro `gemini`; la otra, lo contrario), esas dos se esperan hasta
  que se cumple su `--espera`.
- En macOS queda un archivo vacío en `~/.procesos-turnos-nombres` por cada corrida con
  turno que lanza otras con ese mismo turno.
- Si se cierra la sesión que lanzó una corrida que hace fila, la corrida sigue en ella y
  arranca cuando le toca.
- Sin job (en Linux y macOS siempre) quedan vivos, sin que se pueda avisar cuáles
  son:
  - el proceso cuyo padre murió antes de que una lista los trajera vivos a los dos,
    y todo lo que cuelgue de él. En Windows se salvan los hijos directos del comando, menos el que
    nazca en sus primeros 20 ms: ese, y lo que cuelgue de él, se pierde si el comando
    termina antes de que una lista los traiga juntos;
  - el que nace mientras se está cerrando a su padre;
  - el que faltó en una lista, si después su padre ya no está.

  En Windows con job no pasa: todo lo que nace dentro del job queda en el job.
- Sin job, si el comando ya terminó y uno de la corrida recibió su PID, `con-limite` no
  lo cierra: avisa que sigue vivo y deja el registro para `huerfanos.mjs --cerrar`.
- En Windows sin job, si el reloj del sistema se cambia durante la corrida, la
  comparación de horas puede fallar: puede no reconocer a uno de la corrida o tomar
  por suyo a otro. Pasa lo mismo si la hora de Node se atrasa más de 20 ms respecto a
  la de Windows. Con job, lo único que puede quedar vivo es el host de consola del
  lanzador.
- En Windows, dos procesos con el mismo PID que nacieron en el mismo milisegundo no
  se distinguen.
- En Windows, lo que no nace del árbol del comando escapa al job: procesos
  creados por WMI, tareas programadas y servicios.
- Un programa que pide `CREATE_BREAKAWAY_FROM_JOB` sin consultar antes el job
  falla con el error 5.
- Los demonios que antes a veces sobrevivían (Gradle, adb) ahora se cierran
  siempre.
- Si el ayudante del job muere (antivirus, alguien lo mata), el comando muere
  con él y `con-limite` lo informa como fallo.
- Con job, el registro no nombra al host de consola del comando si quedó fuera del job.
- El job suma unos 80 MB de memoria y entre 0,4 y 1 s más por corrida en
  Windows.
- En Windows, las señales llegan solo con Ctrl+C o al cerrarse la consola. Si a
  `con-limite` lo matan de golpe, su registro queda para `huerfanos.mjs`.
- En Linux y macOS, `ps` da la hora de inicio con precisión de segundos: si un PID
  se reutiliza en menos de 2 s, no se distingue al proceso nuevo del anterior.
- En Linux, si el reloj del equipo salta más de 2 s, quedan vivos sin cerrar:
  - los procesos de un `con-limite` que ya había muerto antes del salto;
  - si el salto es durante la corrida, los que ya habían perdido a su padre, y los
    que se estaban cerrando en ese momento.

  Si además el sistema oculta los procesos de otros usuarios (`hidepid`), un navegador
  headless que perdió a su padre antes del salto parece abandonado, y `--cerrar` lo
  cierra aunque su corrida siga viva.

- En Linux hay dos casos en que `ps` no muestra el `--` de un `con-limite` vivo. Sin un
  salto del reloj no pasa nada, porque se reconoce por la hora. Si además el reloj salta
  más de 2 s durante la corrida, parece muerto, y `--cerrar` cierra los procesos de esa
  corrida y borra su registro:
  - algo le cambió el título al proceso, como la opción `--title` de Node: `ps` muestra
    el título en vez del comando;
  - hay cerca de 128 KB o más antes del `--`, por ejemplo en `--etiqueta`: `ps` corta ahí
    el comando.
- En Linux, si un `con-limite` murió y su PID es ahora de otro proceso con `--` entre
  espacios en su comando, el registro queda y no se cierra nada de él hasta que ese
  proceso termine.
- En macOS, si la ruta de un navegador tiene espacios, su nombre no se reconoce
  como navegador headless.
- `huerfanos.mjs --cerrar` cierra cada proceso registrado, no su subárbol.
- En Windows, `huerfanos.mjs` reconoce a sus antepasados por el PID del padre, sin
  mirar la hora. Si uno de ellos ya murió y un huérfano recibió su PID, no lo lista ni
  lo cierra. Si está en un registro, `--cerrar` avisa que sigue vivo y el registro
  queda: se cierra al correrlo desde otra terminal. Es a propósito: mirar la hora
  podría hacer que cerrara a un antepasado verdadero.
- Las fallas de la lista de procesos se prueban de forma simulada, con
  `PROCESOS_PRUEBA_LISTADO` y `PROCESOS_PRUEBA_FALLA_LISTA`.

## Pruebas

```
node --test "pruebas/**/*.test.mjs"
```

En cada PR y en `main` las corre GitHub, en Windows y en Linux. En macOS, solo las de
los turnos.

Las pruebas usan carpetas temporales en `PROCESOS_ESTADO` y `PROCESOS_TURNOS`, y
`PROCESOS_EDAD_NAVEGADOR_MIN=1000000`, para no tocar el estado real ni los
navegadores reales del equipo.

## Por qué no se usa el `timeout` de Git Bash

El `timeout` de Git Bash corta el proceso que lanzó, pero no su árbol: en
Windows los hijos siguen vivos y sin dueño. Tampoco permite cerrar por PID y
hora de inicio, ni distinguir los procesos de esta corrida de los de otras
sesiones. `con-limite` cierra solo los que comprobó que son suyos y, con el job de
Windows, también los que dejó un intermediario que ya murió.

## Licencia

MIT. Ver [LICENSE](LICENSE).
