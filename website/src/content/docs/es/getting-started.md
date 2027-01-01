---
title: Primeros pasos
description: Descarga la app Browxai para Mac o instala la CLI en un servidor, máquina virtual, Linux o Windows, conéctala a tu cliente MCP y ejecuta un primer flujo.
---

browxai es un servidor [MCP](https://modelcontextprotocol.io/) que permite a un
agente de IA controlar páginas web y apps nativas con las mismas herramientas.
Funciona sobre stdio y sirve con cualquier cliente MCP.

## Paso 1: elige cómo instalarlo

En un Mac personal, empieza con la app Browxai firmada. En un servidor, máquina
virtual, Linux o Windows, o si prefieres la línea de comandos en Mac, instala
la CLI.

### Mac personal: descarga la app

`Browxai.app` está firmada y notarizada para macOS 13 o posterior. Incluye
Node, ejecuta el servicio en segundo plano al iniciar sesión, te pregunta en la
barra de menús antes de acciones que necesitan tu aprobación y conecta tus
herramientas de IA en pocos clics.

Instala con Homebrew (elige automáticamente Apple Silicon o Intel y añade `browxai` a tu `PATH`):

```bash
brew install --cask kalebteccom/tap/browxai
```

O descarga el zip de la versión oficial (ejecuta `uname -m`: `arm64` es Apple Silicon, `x86_64` es Intel):

1. Abre el [último lanzamiento en GitHub](https://github.com/kalebteccom/browxai/releases/latest)
   y descarga `browxai-<version>-macos-arm64.zip` (Apple Silicon) o
   `browxai-<version>-macos-x64.zip` (Intel) junto con su archivo `.sha256`.
2. Comprueba la suma SHA-256 (cambia `<arch>` por `arm64` o `x64`):

   ```bash
   shasum -a 256 -c browxai-<version>-macos-<arch>.zip.sha256
   ```

3. Descomprime el archivo, arrastra `Browxai.app` a `Aplicaciones` y ábrelo
   desde allí.

Al abrirlo por primera vez, Browxai aparece en la barra de menús y te guía para
iniciar el servicio en segundo plano, conceder los permisos de escritorio que
actives y conectar Claude Code, Codex, Cursor o Claude Desktop.

Cuando activas el control de apps de escritorio (requiere macOS 14 o posterior),
los agentes pueden pedir usar cualquier app de tu Mac que no hayas bloqueado.
Cada app que aún no está en la lista te pregunta con Touch ID o tu contraseña;
si marcas **No preguntar por `<app>`** (o añades una app en **Apps que se abren
sin preguntar**), los agentes la abren sin preguntar hasta que la quites, con un
aviso y una línea de registro en cada uso para navegadores, terminales y
gestores de contraseñas. Las apps en **Apps bloqueadas**, las ventanas de
Browxai, Ajustes del Sistema y las pantallas de seguridad de macOS nunca se
abren para un agente. Consulta
[Desktop app permissions in Browxai.app](/concepts/capabilities-and-safety/#desktop-app-permissions-in-browxaiapp) (en inglés).

Para actualizar una instalación de Homebrew, ejecuta
`brew upgrade --cask browxai`. Si instalaste desde el zip, descarga la versión
más reciente y reemplaza la copia en `Aplicaciones`. Consulta
[The macOS app](/guides/runtime-updates/#the-macos-app) (en inglés) para ver cómo funcionan
las actualizaciones.

¿Prefieres la línea de comandos en tu Mac? Sigue la
[ruta de línea de comandos](#servidor-vm-linux-o-windows-línea-de-comandos) más
abajo.

### Servidor, VM, Linux o Windows: línea de comandos

Necesitas Node 22 o posterior (`node --version` te dice cuál tienes). browxai
usa el Google Chrome que ya tienes instalado, así que un equipo con Chrome no
necesita descargar otro navegador.

```bash
npm install -g browxai
browxai doctor
```

En Linux y macOS, `npm install -g` puede fallar con `EACCES` cuando el prefijo
global de npm está en una carpeta propiedad de root. No uses `sudo`. Puedes
omitir la instalación global y usar `npx -y browxai` como comando del cliente
([cómo conectarlo a un cliente](#conéctalo-a-un-cliente-mcp)), o dar a npm un
prefijo dentro de tu carpeta personal:

```bash
npm config set prefix ~/.npm-global
```

Después añade `~/.npm-global/bin` a tu `PATH` y vuelve a ejecutar la
instalación.

Si quieres mantener tus clientes en la última versión sin editar sus archivos,
también puedes instalar un runtime gestionado con
`npx -y browxai runtime install`: consulta
[Keep browxai current with a runtime](/guides/runtime-updates/) (en inglés).

`browxai doctor` revisa este equipo e imprime una línea por área, con el
siguiente paso debajo de lo que falle. Devuelve 0 cuando todo está en orden.
`browxai doctor --verbose` muestra todas las comprobaciones.

En un equipo sin Google Chrome, doctor falla hasta que añadas un navegador:
instala Chrome o descarga el Chromium empaquetado y actívalo con
`BROWX_CHANNEL=chromium`. La descarga pesa unos 300 MB y ocupa unos 700 MB en
disco (Chromium más su shell headless).

```bash
npx playwright-core@1.65.1 install chromium
```

Una imagen mínima de Linux tampoco trae las bibliotecas del sistema que
Chromium necesita. Añade `--with-deps` al comando anterior para instalarlas
(requiere root).

Las sesiones de Firefox y WebKit usan sus propias compilaciones de Playwright
(`npx playwright-core@1.65.1 install firefox webkit`).

browxai busca Google Chrome en su ruta por defecto en cada sistema, así que no
detecta un paquete Chromium de la distribución. Sin Chrome, una sesión se
rechaza con `chrome-not-installed` salvo que `BROWX_CHANNEL=chromium` esté
definido en el entorno del servidor (o la sesión pase `channel: "chromium"`).
`browxai doctor` indica qué navegador abrirá cada sesión.

La instalación global coloca `browxai` en tu `PATH` para que un cliente MCP lo
ejecute por nombre (`command: "browxai"`). Cuando un cliente MCP lanza `browxai`
sobre stdio (o con `--stdio`), arranca el servidor MCP directamente. Si lo
ejecutas a mano en una terminal interactiva sin argumentos, `browxai` muestra un
menú corto encabezado por `browxai setup` (el asistente guiado de CLI). También
puedes ejecutar `browxai setup` directamente para completar la configuración, o
`browxai doctor` para revisar Node, el navegador, el espacio de trabajo y tus
ajustes.

### Instalar en Linux y servidores

En Linux (`x64` o `arm64`) cada versión trae su propio Node, así que la máquina
no necesita Node ni `sudo`. Descarga el script, revísalo y ejecútalo:

```bash
curl -fsSLO --proto '=https' --proto-redir '=https' --tlsv1.2 https://browxai.com/install.sh
curl -fsSLO --proto '=https' --proto-redir '=https' --tlsv1.2 https://browxai.com/install.sh.sha256
sha256sum -c install.sh.sha256
less install.sh
sh install.sh
```

`https://browxai.com/install.sh` redirige al `install.sh` adjunto a la última
versión estable en GitHub. El archivo `.sha256` sale de la misma versión, así
que `sha256sum -c` detecta una descarga dañada. No demuestra quién construyó el
script: léelo y deja que el instalador compruebe la atestación de la versión
(abajo). `sh install.sh --dry-run` muestra cada paso y no cambia nada.

El instalador:

- se ejecuta como tu usuario y se niega a ejecutarse como root, en CI o en un
  Mac (en un Mac, usa la app de arriba; en CI o para agentes automatizados,
  instala el paquete de npm);
- instala en `~/.local/share/browxai` (o `$XDG_DATA_HOME/browxai`) y enlaza
  `browxai` en un directorio seguro de tu `PATH`, normalmente `~/.local/bin`. Si
  no hay ninguno, imprime la línea `export` que debes añadir y no toca tu perfil
  de shell;
- verifica el SHA-256 del tarball de la versión y, cuando la CLI de GitHub (`gh`)
  está instalada y con sesión iniciada, también ejecuta `gh attestation verify`.
  Sin `gh` lo indica, y solo el SHA-256 protegió la descarga;
- arranca una vez el Node incluido (`node --version`) antes de cambiar a la
  versión nueva. Si falla, no instala nada, deja intacta cualquier instalación
  anterior y explica el motivo.

El Node incluido es la compilación oficial con glibc. Necesita glibc 2.28 o
posterior, así que Alpine y otras distribuciones con musl no son compatibles
(usa el paquete de npm ahí). Una imagen mínima también puede carecer de las
bibliotecas del sistema que enlaza: `libatomic` (paquete `libatomic1` en Debian
y Ubuntu, `libatomic` en Fedora y RHEL), además de `libstdc++` y `libgcc`, que
la mayoría de las imágenes ya traen. En un `debian:bookworm-slim` limpio,
ejecuta antes `apt-get install libatomic1`. El instalador nombra la biblioteca
que falta cuando Node no arranca.

## Conéctalo a un cliente MCP

Si instalaste `Browxai.app` en un Mac, abre **Browxai** desde la barra de menús
y usa **MCP Clients** para conectar Claude Code, Codex, Cursor o Claude Desktop
con un clic. Cada entrada pasa por `browxai bridge` hacia el servicio en
segundo plano de la app para compartir sus ajustes y aprobaciones.

Desde la línea de comandos, la forma más rápida es un solo comando en tu
proyecto:

```bash
browxai init .
```

Crea una carpeta `.browxai/` y un archivo `.mcp.json` en ese directorio, con
una entrada `browxai` y otra `browxai-attached` para conectarte a tu propio
Chrome. Ambas fijan `BROWX_WORKSPACE` en `.browxai/` para que el proyecto
conserve su propio perfil y ajustes. Si `.mcp.json` ya existe, init lo deja
intacto e imprime las entradas para añadirlas a mano. Claude Code lee
`.mcp.json` desde la carpeta en la que lo abres.

Después, init detecta las herramientas de IA instaladas en tu equipo (Claude
Code, Cursor, Codex y Claude Desktop) e imprime el comando o fragmento exacto
para cada una. También añade browxai a la configuración de usuario de Cursor,
Codex y Claude Desktop cuando las encuentra, por ejemplo `~/.cursor/mcp.json`.
Muestra el cambio antes de escribirlo, combina con el archivo existente y
guarda una copia como `<config>.browxai-bak`. Pasa `--no-write-user-config`
para no tocar esos archivos, o `--no-write` para imprimir todo sin escribir
nada. Un antiguo `--write-user-config` sigue funcionando y no hace nada
adicional.

Un archivo que init no vaya a editar (no es JSON válido o ya tiene una entrada
browxai) se deja como está. Un error de lectura o escritura en una configuración
hace que init termine con código 1, después de probar cada cliente.

Por último, init abre una sesión privada headless en una página en blanco, toma
un snapshot y la cierra, e imprime `✓ first snapshot in N ms`. Si falla, te
indica qué corregir y sale con código 1. Pasa `--no-smoke` para omitir esa
comprobación. `--no-write` también la omite.

Para hacerlo a mano, añade browxai a la configuración MCP de tu cliente. En
Claude Code basta un comando:

```bash
claude mcp add browxai -- browxai
```

Reinicia el cliente después de cualquier cambio y comprueba que `browxai`
aparece conectado (en Claude Code, ejecuta `/mcp`).

En macOS y Linux, todos los clientes de abajo ejecutan el mismo comando,
`browxai` (sin instalación global, usa `npx -y browxai`, por ejemplo
`claude mcp add browxai -- npx -y browxai`). En Windows, Node 22+ rechaza
ejecutar scripts `.cmd` sin shell, así que usa `browxai init .` o las entradas
con `node.exe` de [Windows](/guides/windows/#connect-an-mcp-client) (en inglés).

### Codex

Añade esto a `~/.codex/config.toml` o a `.codex/config.toml` en un proyecto.
También puedes ejecutar `codex mcp add browxai -- browxai`.

```toml
[mcp_servers.browxai]
command = "browxai"
startup_timeout_sec = 30
tool_timeout_sec = 120
```

El tiempo de arranque más largo ayuda cuando el cliente lanza browxai mediante
`npx -y`, que tarda un poco más la primera vez. Las variables van en una tabla
`env`: `env = { BROWX_HEADLESS = "1" }`.

### Cursor

Añade esto a `~/.cursor/mcp.json` para todos tus proyectos, o a
`.cursor/mcp.json` en uno concreto:

```json
{
  "mcpServers": {
    "browxai": {
      "command": "browxai"
    }
  }
}
```

### Otros clientes

Cada cliente guarda sus servidores bajo su propia clave y archivo:

- **Claude Desktop**: clave `mcpServers`.
  macOS `~/Library/Application Support/Claude/claude_desktop_config.json`,
  Windows `%APPDATA%\Claude\claude_desktop_config.json`.
- **VS Code**: clave `servers`, en `.vscode/mcp.json`.
- **Windsurf**: clave `mcpServers`, en `~/.codeium/windsurf/mcp_config.json`.
- **Zed**: clave `context_servers`, en `settings.json`. Su entrada tiene otra
  forma; cópiala desde la documentación MCP de Zed.

En los tres clientes JSON, la entrada bajo esa clave es
`"browxai": { "command": "browxai" }`, igual que en el ejemplo de Cursor.

Por defecto, el servidor abre un Chrome gestionado con el perfil del espacio de
trabajo (`<workspace>/profile`, para conservar tus sesiones iniciadas), con
ventana visible y con las capacidades base (`read`, `navigation`, `action`,
`human`). Cualquier otra capacidad queda desactivada hasta que la actives.

Un navegador con ventana necesita pantalla. En un servidor Linux o un
contenedor sin pantalla, la primera sesión fallará hasta que definas
`BROWX_HEADLESS=1` en el entorno del servidor. En una configuración JSON es una
clave `env` junto a `command`: `"env": { "BROWX_HEADLESS": "1" }`. En Claude
Code, ejecuta `claude mcp add --env BROWX_HEADLESS=1 browxai -- browxai`.

### Variables de entorno habituales

| Variable             | Para qué sirve                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROWX_WORKSPACE`    | Carpeta del espacio de trabajo (por defecto `~/.browxai/`, o `<dir>/.browxai` en las entradas que escribe `browxai init`). Nunca `cwd`.                                           |
| `BROWX_HEADLESS`     | `1` o `true` ejecuta el navegador en modo headless.                                                                                                                               |
| `BROWX_CAPABILITIES` | Lista completa de capacidades separadas por comas. Sustituye a las base, así que conserva `read,navigation,action,human` y añade `eval`, `network-body`, `clipboard` o `file-io`. |
| `BROWX_ENGINE`       | Motor por defecto (`chromium` si no se indica). También `--engine <kind>`. Los valores están en las [FAQ](/reference/faq/) (en inglés).                                           |
| `BROWX_ATTACH_CDP`   | Dirección CDP local para conectarte a un Chrome ya abierto (BYOB). También necesita `byob-attach` en `BROWX_CAPABILITIES`: `read,navigation,action,human,byob-attach`.            |

Consulta [CLI and configuration](/reference/tool-reference/cli-and-configuration/) (en inglés)
en la referencia de herramientas para ver todas las claves y variables.

Las capacidades se leen al arrancar el servidor, así que cambiarlas requiere
reiniciarlo.

## Un primer flujo

Un ciclo habitual del agente:

1. **`navigate`** para abrir una URL.
2. **`snapshot`** para leer el árbol de accesibilidad y el recorrido del DOM; cada nodo lleva una referencia estable `[ref=eN]`.
3. **`find`** para describir un elemento en lenguaje natural y recibir candidatos ordenados con `stability`, `actionable` y `bbox`.
4. **`click` / `fill` / ...** para actuar sobre un `ref`; cada acción devuelve un `ActionResult` con la navegación, los cambios de estructura y los registros recientes de consola y red.

Para comprobar estados usa `text_search`, `inspect` y las herramientas de
lectura; para interfaces cambiantes usa `wait_for`, `sample` y `act_and_sample`.

Pruébalo con una petición como "abre https://example.com, toma un snapshot y
dime qué pone la página". El agente llama a `navigate` y `snapshot`. En un
equipo con pantalla se abre una ventana de Chrome; en modo headless no se abre
ninguna ventana.

## Si algo no funciona

Ejecuta `browxai doctor`. Para un mensaje de error concreto, consulta
[Troubleshooting](/guides/troubleshooting/) (en inglés).

## Dónde seguir

El resto de la documentación está en inglés:

- **[Tool reference](/reference/tool-reference/)** recoge todas las herramientas con sus entradas, salidas, ejemplos y política de estabilidad.
- **[Agent guidance](https://github.com/kalebteccom/browxai/blob/main/docs/agent-guidance.md)** resume los errores frecuentes de los agentes y qué herramienta usar en cada caso.
- **[Configuration](/guides/configuration/)** y **[Recipes](/guides/recipes/)** cubren las capas de configuración y flujos listos para adaptar.
- **[Security and threat model](/security/threat-model/)** explica el modelo de capacidades, qué protege browxai y qué queda fuera de su alcance.
