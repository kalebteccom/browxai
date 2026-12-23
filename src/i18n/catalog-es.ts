// The Spanish CLI catalog (RFC 0024 section 6.4): neutral international Spanish,
// tuteo, no regional words. Same keys and placeholders as catalog-en.ts; the
// type below refuses a missing or extra key. A native speaker reviews each
// string before release. macOS pane and permission names follow the system's
// own Spanish wording.

import type { MessageKey } from "./catalog-en.js";
import { DESKTOP_ES } from "./catalog-desktop-es.js";

export const ES: Readonly<Record<MessageKey, string>> = {
  "ui.banner.tagline": "Controla webs y apps nativas para agentes de IA.",
  "ui.status.ok": "ok",
  "ui.status.warn": "aviso",
  "ui.status.fail": "error",
  "ui.next": "luego:",

  "doctor.install.node-too-old.title": "La versión de Node es demasiado antigua",
  "doctor.install.node-too-old.body": "browxai necesita Node 22 o posterior.",
  "doctor.install.incomplete.title": "La instalación está incompleta",
  "doctor.install.incomplete.body": "Faltan archivos de browxai, así que no puede iniciarse.",
  "doctor.install.app-signature-invalid.title": "Browxai no tiene la firma esperada",
  "doctor.install.app-signature-invalid.body":
    "Esta copia de Browxai no superó la comprobación de firma. Descárgala de nuevo desde la página oficial.",
  "doctor.install.app-not-in-applications.title": "Browxai no está en Aplicaciones",
  "doctor.install.app-not-in-applications.body":
    "Browxai se está ejecutando desde una carpeta de descargas o temporal. Muévelo a Aplicaciones para que siga funcionando después de reiniciar.",
  "doctor.command.not-on-path.title": "browxai no está en tu PATH",
  "doctor.command.not-on-path.body":
    "Si escribes browxai en una terminal nueva, todavía no encontrará esta instalación.",
  "doctor.command.shadowed.title": "Otro browxai tiene prioridad",
  "doctor.command.shadowed.body":
    "Al escribir browxai se ejecuta otra instalación, así que esta nunca se inicia.",
  "doctor.service.not-registered.title": "El servicio en segundo plano está desactivado",
  "doctor.service.not-registered.body":
    "El servicio en segundo plano de Browxai no está activado, así que tus herramientas de IA no pueden conectarse.",
  "doctor.service.needs-approval.title": "El servicio en segundo plano necesita tu aprobación",
  "doctor.service.needs-approval.body": "macOS espera a que permitas Browxai en Ítems de inicio.",
  "doctor.service.not-running.title": "El servicio en segundo plano no está en marcha",
  "doctor.service.not-running.body": "El servicio está activado, pero se detuvo.",
  "doctor.service.not-answering.title": "El servicio en segundo plano no responde",
  "doctor.service.not-answering.body":
    "El servicio está en marcha, pero no respondió en 5 segundos.",
  "doctor.helper.not-running.title": "El asistente de escritorio no está en marcha",
  "doctor.helper.not-running.body":
    "Las apps de escritorio están activadas, pero el asistente que las controla no responde.",
  "doctor.permission.accessibility-missing.title": "Falta el permiso de Accesibilidad",
  "doctor.permission.accessibility-missing.body":
    "Browxai Desktop Helper necesita Accesibilidad para usar apps de escritorio por ti.",
  "doctor.permission.screen-recording-missing.title": "Falta el permiso de Grabación de pantalla",
  "doctor.permission.screen-recording-missing.body":
    "Browxai Desktop Helper necesita Grabación de pantalla para ver las apps de escritorio.",
  "doctor.permission.screen-recording-relaunch.title": "Grabación de pantalla necesita un reinicio",
  "doctor.permission.screen-recording-relaunch.body":
    "Permitiste Grabación de pantalla. El asistente lo verá cuando se reinicie.",
  "doctor.approvals.channel-failed.title": "Las aprobaciones no están disponibles",
  "doctor.approvals.channel-failed.body":
    "Browxai no pudo abrir el canal que usa para preguntarte antes de una acción.",
  "doctor.approvals.another-copy.title": "Hay otra copia de Browxai en marcha",
  "doctor.approvals.another-copy.body":
    "Solo una copia puede pedirte aprobaciones. Cierra la otra.",
  "doctor.approvals.unsigned-build.title": "Esta copia no puede pedir aprobaciones",
  "doctor.approvals.unsigned-build.body":
    "Las aprobaciones necesitan la app Browxai firmada, y esta copia no lo está.",
  "doctor.approvals.token-unreadable.title": "Las aprobaciones no pueden iniciarse",
  "doctor.approvals.token-unreadable.body":
    "Falta un archivo del que dependen las aprobaciones o tiene permisos incorrectos. Al reiniciar Browxai se crea de nuevo.",
  "doctor.owner-auth.unavailable.title":
    "La verificación con Touch ID y contraseña no está disponible",
  "doctor.owner-auth.unavailable.body":
    "Este equipo no puede confirmar que eres tú, así que las respuestas que piden Touch ID o tu contraseña no funcionarán. Configura una contraseña de inicio de sesión.",
  "doctor.client.none-connected.title": "Aún no hay ninguna herramienta de IA conectada",
  "doctor.client.none-connected.body": "Conecta una para que pueda usar browxai.",
  "doctor.client.entry-stale.title": "La entrada de una herramienta de IA está desactualizada",
  "doctor.client.entry-stale.body":
    "Una de tus herramientas de IA apunta a un browxai que ya no existe.",
  "doctor.client.entry-own-server.title": "Una herramienta de IA inicia su propio browxai",
  "doctor.client.entry-own-server.body":
    "Cámbiala al servicio de Browxai para que use los ajustes y las aprobaciones de la app.",
  "doctor.consent.pending.title": "Revisa lo que pueden hacer los agentes",
  "doctor.consent.pending.body": "Confirma qué acciones pueden realizar los agentes con browxai.",
  "doctor.settings.file-invalid.title": "No se pudieron leer los ajustes",
  "doctor.settings.file-invalid.body":
    "Browxai se inició con valores seguros porque su archivo de ajustes no es válido.",
  "doctor.settings.saved-list-narrows.title": "Una lista guardada desactiva capacidades",
  "doctor.settings.saved-list-narrows.body":
    "Una lista de capacidades guardada es más limitada de lo que permite tu configuración, así que algunas capacidades siguen desactivadas.",
  "doctor.browser.unavailable.title": "No se encontró ningún navegador",
  "doctor.browser.unavailable.body":
    "browxai necesita Chrome o su propio Chromium para abrir páginas.",
  "doctor.workspace.not-writable.title": "No se puede escribir en el espacio de trabajo",
  "doctor.workspace.not-writable.body":
    "browxai no puede guardar archivos en la carpeta de su espacio de trabajo.",
  "doctor.desktop.no-apps-listed.title": "Aún no hay apps añadidas",
  "doctor.desktop.no-apps-listed.body": "Añade una para que los agentes puedan usarla.",
  "doctor.desktop.linux-atspi-off.title": "La accesibilidad del escritorio está desactivada",
  "doctor.desktop.linux-atspi-off.body":
    "browxai controla las apps de escritorio de Linux mediante AT-SPI2, y esta sesión no lo ofrece.",
  "doctor.credentials.provider-missing.title":
    "No se encontró la herramienta del gestor de contraseñas",
  "doctor.credentials.provider-missing.body":
    "Las credenciales están activadas, pero la herramienta de línea de comandos del gestor de contraseñas no está instalada.",
  "doctor.windows.long-paths-disabled.title": "Las rutas largas de Windows están desactivadas",
  "doctor.windows.long-paths-disabled.body":
    "La ruta del espacio de trabajo es larga o profunda y LongPathsEnabled está desactivado en Windows, así que los archivos anidados pueden no guardarse.",
  "doctor.windows.powershell-policy.title": "PowerShell bloquea el script de browxai",
  "doctor.windows.powershell-policy.body":
    "La política de ejecución de PowerShell bloquea el lanzador browxai.ps1 que instala npm.",
  "doctor.windows.path-shim-missing.title": "browxai.cmd no está en tu PATH",
  "doctor.windows.path-shim-missing.body":
    "Ninguna carpeta de tu PATH contiene browxai.cmd, así que el comando browxai no funcionará en una terminal nueva.",
  "doctor.windows.not-interactive-session.title":
    "Esta sesión no puede controlar apps de escritorio",
  "doctor.windows.not-interactive-session.body":
    "Este proceso se ejecuta por SSH, como servicio de Windows o en la sesión 0, donde windows-app no puede llegar al escritorio.",
  "doctor.windows.onedrive-workspace.title": "El espacio de trabajo está dentro de OneDrive",
  "doctor.windows.onedrive-workspace.body":
    "La sincronización de OneDrive puede bloquear archivos del perfil del navegador y de estado, y sube datos de sesión a la nube.",
  "doctor.windows.defender-quarantine-hint.title":
    "Seguridad de Windows puede bloquear el asistente de escritorio",
  "doctor.windows.defender-quarantine-hint.body":
    "El asistente de escritorio de Windows falta, está bloqueado o es una copia de desarrollo sin firma.",

  "doctor.fix.install-node":
    "Instala Node 22 o posterior desde nodejs.org y vuelve a ejecutar browxai.",
  "doctor.fix.reinstall": "Vuelve a instalar browxai de la misma forma que la primera vez.",
  "doctor.fix.move-to-applications":
    "Cierra Browxai, arrástralo a Aplicaciones y ábrelo desde allí.",
  "doctor.fix.command-shadowed":
    "Elimina o cambia el nombre del otro browxai, o mueve la carpeta de esta instalación antes en tu PATH. Ejecuta browxai doctor --verbose para ver cuál se ejecuta.",
  "doctor.fix.open-app-advanced": "Abre Browxai y ve a Ajustes, Avanzado, para repararlo.",
  "doctor.fix.reset-saved-list":
    "Pide a tu herramienta de IA que ejecute reset_config, o elimina la lista de capacidades guardada, y reinicia browxai.",
  "doctor.fix.install-chrome":
    "Instala Google Chrome desde google.com/chrome y vuelve a ejecutar browxai doctor.",
  "doctor.fix.workspace-writable":
    "Permite escribir en la carpeta del espacio de trabajo o elige otra. Ejecuta browxai doctor --verbose para ver dónde está.",
  "doctor.fix.add-desktop-app":
    "Añade la app a la lista de apps de escritorio. La guía de apps de escritorio explica cómo.",
  "doctor.fix.enable-atspi":
    "Instala at-spi2-core y dbus-daemon, e inicia el bus de accesibilidad de la sesión.",
  "doctor.fix.install-credentials-provider":
    "Instala la herramienta de línea de comandos de {provider} o desactiva las credenciales.",
  "doctor.fix.windows-enable-long-paths":
    "Activa LongPathsEnabled en la configuración de FileSystem de Windows o mueve el espacio de trabajo a una carpeta más corta.",
  "doctor.fix.windows-powershell-policy":
    "Ejecuta Set-ExecutionPolicy -Scope CurrentUser RemoteSigned en PowerShell, o usa browxai.cmd.",
  "doctor.fix.windows-add-path-shim":
    "Añade la carpeta global de npm a tu PATH de usuario en Variables de entorno de Windows y abre una terminal nueva.",
  "doctor.fix.windows-interactive-session":
    "Ejecuta browxai desde una consola desbloqueada o una sesión de Escritorio remoto para usar windows-app.",
  "doctor.fix.windows-move-workspace-off-onedrive":
    "Mueve el espacio de trabajo y el perfil del navegador de browxai a una carpeta local fuera de OneDrive.",
  "doctor.fix.windows-defender-quarantine":
    "Revisa el Historial de protección de Seguridad de Windows por si el asistente está en cuarentena, o instala un asistente publicado con firma.",

  "doctor.lead.not-set-up": "browxai aún no está configurado. Ejecuta {command}.",
  "doctor.first-run.row": "Aún sin configurar",
  "doctor.all-good": "Todo en orden.",
  "doctor.attention.one": "{count} cosa necesita tu atención",
  "doctor.attention.other": "{count} cosas necesitan tu atención",
  "doctor.fix-run.confirm": "¿Corregirlo ahora?",
  "doctor.fix-run.done": "Corregido",
  "doctor.fix-run.failed":
    "No se pudo corregir. Ejecuta browxai doctor --verbose para ver los detalles.",
  "doctor.fix-run.no-terminal":
    "Ejecuta browxai doctor --fix en una terminal, o indica un código de hallazgo.",
  "doctor.fix-run.unknown-code": "Código de hallazgo desconocido: {code}.",
  "doctor.fix-run.not-needed": "No hay nada que corregir para {code}.",
  "doctor.fix-run.not-auto":
    "Este hallazgo no se puede corregir automáticamente. Siguiente paso: {fix}",
  "doctor.fix-run.nothing": "No hay hallazgos corregibles en este equipo.",
  "doctor.fix-run.skipped": "Omitido.",
  "doctor.fix-run.confirm-write": "¿Actualizar la entrada de {client}?",
  "doctor.fix-run.confirm-replace":
    "¿Reemplazar el enlace existente de browxai por esta instalación?",
  "doctor.fix-run.export-path":
    "Añade esta línea a tu shell para ejecutar browxai por su nombre: {line}",
  "doctor.fix-run.hash-refresh":
    "Ejecuta hash -r en las terminales abiertas para que usen el comando browxai actualizado.",
  "doctor.fix-run.confirm-required":
    "Esta corrección actualiza un archivo y necesita confirmación en una terminal.",
  "doctor.fix-run.file-changed":
    "El archivo de configuración cambió durante la confirmación, así que no se escribió nada. Vuelve a ejecutar browxai doctor --fix.",

  "menu.setup": "Configurar browxai",
  "menu.check": "Revisar este equipo",
  "menu.serve": "Iniciar aquí el servidor MCP",
  "menu.help": "Ayuda",
  "menu.quit": "Salir",
  "menu.choose": "Elige una opción. Enter elige {default}.",
  "menu.setup-unavailable":
    "La configuración guiada aún no está en esta versión de browxai. Ejecuta browxai doctor para revisar este equipo.",

  "prompt.yes-no.default-yes": "[S/n]",
  "prompt.yes-no.default-no": "[s/N]",
  "prompt.yes-letter": "s",
  "prompt.no-letter": "n",

  "setup.nav.hint": "Enter acepta la opción por defecto, b vuelve atrás y q sale.",
  "setup.step.done": "Hecho",
  "setup.step.skip": "Omitir por ahora",
  "setup.step.done-in-cli": "Hecho en la línea de comandos el {date}",
  "setup.step.done-in-app": "Hecho en la app Browxai",
  "setup.step.retry-or-skip":
    "Pulsa Enter para comprobar otra vez, s para omitir por ahora, b para volver, q para salir.",
  "setup.paused": "Configuración en pausa. Ejecuta {command} para continuar.",
  "setup.resumed": "Retomado en el paso {step}. Los pasos 1 a {last} están hechos.",
  "setup.no-terminal": "Ejecuta {command} en una terminal o añade --yes.",
  "setup.record.write-failed":
    "No se pudo guardar el progreso de la configuración. Continuando sin guardar.",
  "setup.welcome.language": "Idioma: español. Cámbialo con --lang en.",
  "setup.device.title": "Equipo personal o servidor",
  "setup.device.question": "¿Es tu propio equipo, o un servidor o una máquina virtual?",
  "setup.device.personal": "Equipo personal",
  "setup.device.server": "Servidor o máquina virtual",
  "setup.app-offer.title": "Instala la app para Mac",
  "setup.app-offer.why":
    "La app Browxai ejecuta browxai en segundo plano y te pregunta antes de algunas acciones.",
  "setup.app-offer.open": "Abre Browxai para terminar la configuración.",
  "setup.app-offer.install-confirm": "¿Instalar Browxai con Homebrew?",
  "setup.app-offer.install-failed":
    "La instalación con Homebrew no terminó. Continuando en la línea de comandos.",
  "setup.app-offer.download-confirm": "¿Abrir la página de descarga de Browxai?",
  "setup.app-offer.download": "Abriendo la página de descarga.",
  "setup.app-offer.continue-cli": "Seguir en la línea de comandos",
  "setup.service.title": "Servidor en segundo plano",
  "setup.service.started": "El servidor en segundo plano está en marcha",
  "setup.service.start-confirm": "¿Iniciar el servidor en segundo plano ahora?",
  "setup.service.needs-approval":
    "Permite Browxai en Configuración del Sistema, Ítems de inicio, y pulsa Enter.",
  "setup.command.title": "Comando en tu PATH",
  "setup.command.ok": "browxai funciona en esta terminal",
  "setup.command.paste": "Pega esta línea en esta terminal: {line}",
  "setup.command.profile-offer": "¿Añadirla también al perfil de tu shell?",
  "setup.command.profile-added": "Se añadió la línea de PATH al perfil de tu shell.",
  "setup.command.replace-confirm": "¿Reemplazar la instalación anterior de browxai por esta?",
  "setup.command.shadowed": "Otro browxai tiene prioridad en tu PATH. No se cambió nada.",
  "setup.command.installer-hint":
    "Para una instalación permanente en servidor, inspecciona el instalador oficial de Linux en {url} o consulta {docs}.",
  "setup.browser.title": "Navegador",
  "setup.browser.found": "Chrome está instalado",
  "setup.browser.missing": "Chrome no está instalado",
  "setup.browser.missing-next": "instala Chrome y pulsa Enter",
  "setup.clients.title": "Conecta tus herramientas de IA",
  "setup.clients.pick":
    "Escribe los números de las herramientas que quieres conectar, separados por espacios.",
  "setup.clients.none-found": "Aún no se encontró ninguna herramienta de IA.",
  "setup.clients.write-confirm": "¿Escribir estas entradas?",
  "setup.clients.show-changes": "¿Mostrar los cambios?",
  "setup.clients.connected": "{client} está conectado",
  "setup.consent.title": "Lo que pueden hacer los agentes",
  "setup.consent.defaults":
    "Por defecto, los agentes pueden leer páginas, navegar, hacer clic y escribir, y pedirte ayuda.",
  "setup.consent.confirm": "¿Continuar con estos valores por defecto?",
  "setup.consent.widen": "Para permitir más, consulta la guía de capacidades.",
  "setup.consent.confirmations":
    "Las acciones que necesitan tu confirmación te lo seguirán preguntando aquí.",
  "setup.permissions.title": "Permisos de escritorio",
  "setup.permissions.macos-terminal":
    "Permite tu terminal en Configuración del Sistema, Privacidad y seguridad, para Accesibilidad y Grabación de pantalla.",
  "setup.permissions.macos-app": "La app Browxai conserva estos permisos entre actualizaciones.",
  "setup.check.title": "Comprobación",
  "setup.check.ok": "Todo parece listo.",
  "setup.done.title": "Listo",
  "setup.done.all-set": "Todo listo.",
  "setup.done.almost": "Ya casi está. Queda pendiente:",
  "setup.done.next": "Prueba ahora:",

  "errors.not-running":
    "Browxai aún no está en marcha. Abre Browxai para terminar de configurarlo.",
  "errors.app-not-running":
    "Browxai no está en marcha. Abre Browxai e inicia el servicio en segundo plano. ({code})",
  "errors.bridge.no-daemon":
    "Ningún servidor de browxai respondió. Inicia uno con {command}. ({code})",
  "errors.shell.no-socket":
    "No hay ningún servidor de browxai conectado. Inicia uno con browxai serve --socket <path> y pasa --socket <path>. ({code})",
  "errors.shell.using-app-socket": "Usando el servicio de la app Browxai.",
  "errors.shell.socket-missing":
    "No hay ningún servidor de browxai escuchando allí. Inicia uno con {command}. ({code})",
  "errors.shell.socket-refused":
    "El servidor de browxai dejó de responder allí. Inícialo de nuevo con {command}. ({code})",
  "errors.shell.connect-failed":
    "No se pudo conectar con el servidor de browxai. Ejecuta browxai doctor para revisarlo. ({code})",
  "errors.socket.unsafe":
    "Se rechazó la conexión al servidor de browxai porque su socket no superó la comprobación de seguridad. Ejecuta browxai doctor --verbose para ver los detalles. ({code})",
  "errors.tools.no-socket":
    "No hay ningún servidor conectado, así que se listan todas las herramientas de esta instalación. Pasa --socket <path> para consultar un servidor en marcha.",
  "errors.tools.local-fallback": "Mostrando todas las herramientas de esta instalación.",

  "doctor.path-hidden": "(la ruta aparece con --verbose)",
  "doctor.macos-app.no-daemon":
    "El servicio de Browxai no responde, así que una herramienta de IA configurada con browxai bridge no tiene servidor. Abre Browxai e inicia el servicio, o ejecuta browxai doctor --verbose para ver cómo revisarlo.",
  "doctor.summary.connect":
    "Para añadir browxai a Claude Code: claude mcp add browxai -- {command}",
  "doctor.summary.other-client":
    "Para otro cliente, ejecuta {init} o consulta {url}. Todas las filas: browxai doctor --verbose.",
  "init.entries.short":
    "browxai en tu PATH es esta instalación, así que las entradas lo ejecutan por su nombre. Claude Desktop y Cursor no ven tu PATH, así que sus entradas lo nombran por su ruta completa.",
  "init.entries.launcher":
    "browxai se ejecuta desde un runtime, así que las entradas nombran su lanzador. Inician la versión que indica current y siguen browxai runtime update sin editarlas.",
  "init.entries.npx-cache":
    "El fragmento apunta dentro de la caché de npx, que npm puede borrar. Ejecuta npm install -g browxai y luego browxai init otra vez para que la entrada no cambie.",
  "runtime.install.start": "preparando el runtime",
  "runtime.install.no-npm":
    "Este Node no tiene npm al lado. Instala Node con npm y vuelve a ejecutar esto.",
  "runtime.install.entries":
    "Las entradas de cliente nombran el lanzador del runtime, así que siguen las actualizaciones sin editarlas.",
  "runtime.link.already": "{link} ya ejecuta el lanzador de este runtime",
  "runtime.link.created": "carpeta creada: {dir}",
  "runtime.link.linked": "{link} enlazado al lanzador de este runtime",
  "runtime.link.failed":
    "no se creó el enlace en {link} ({code}). Ejecuta browxai runtime install --verbose para ver la ruta completa del lanzador.",
  "runtime.link.exists":
    "{link} ya existe y no es el enlace de este runtime, así que se dejó como estaba y no se creó ningún enlace. Bórralo y vuelve a ejecutar install --link.",
  "runtime.link.not-on-path":
    "{dir} no está en tu PATH. Añádela para ejecutar browxai por su nombre.",
  "runtime.link.shadowed":
    "otro browxai aparece antes en tu PATH, así que la terminal ejecuta ese. Las entradas de cliente nombran el lanzador por su ruta completa y no se ven afectadas.",
  "detail.install": "Esta instalación: {path}",
  "detail.launcher": "Lanzador: {path}",
  "detail.node": "Node: {path}",
  "detail.runtime": "Carpeta del runtime: {path}",
  "detail.location": "Ubicación: {path}",

  "installer.unsupported":
    "Browxai se instala en Linux para x64 y arm64. Este equipo es de otro tipo.",
  "installer.macos":
    "En macOS, instala la app Browxai o ejecuta brew install --cask kalebteccom/tap/browxai.",
  "installer.ci":
    "Este instalador es para personas en una terminal. En CI, instala el paquete de npm.",
  "installer.already-installed": "browxai {version} ya está instalado.",
  "installer.checksum-mismatch": "La descarga no coincide con su SHA-256. No se instaló nada.",
  "installer.provenance-verified": "Procedencia verificada",
  "installer.provenance-unchecked":
    "No se comprobó la procedencia: no hay ningún verificador instalado. Solo coincidió el SHA-256.",
  "installer.path-line": "Añade esta línea al perfil de tu shell: {line}",
  "installer.step.check": "Comprobar este equipo",
  "installer.step.download": "Descargar browxai {version}",
  "installer.step.verify": "Verificar la descarga",
  "installer.step.install": "Instalar browxai",
  "installer.step.link": "Comando en tu PATH",
  "installer.bad-version": "La versión debe tener el formato 1.2.3.",
  "installer.bad-option": "Opción desconocida: {option}",
  "installer.no-home": "HOME debe ser un directorio absoluto.",
  "installer.home-not-owned": "HOME debe ser un directorio existente que te pertenezca.",
  "installer.root": "No ejecutes este instalador como root. En un contenedor, instala con npm.",
  "installer.unsafe-path":
    "Las rutas de instalación contienen caracteres que el instalador rechaza por seguridad.",
  "installer.install-dir-unsafe":
    "El directorio de instalación o uno de sus padres no te pertenece de forma segura. No se instaló nada.",
  "installer.no-downloader": "Hace falta curl para descargar browxai.",
  "installer.no-sha256-tool":
    "Hace falta sha256sum o shasum para verificar la descarga. No se instaló nada.",
  "installer.download-failed": "No se pudo descargar {name}.",
  "installer.untrusted-host":
    "La descarga redirigió a una dirección no permitida. No se instaló nada.",
  "installer.checksum-ok": "El SHA-256 coincide",
  "installer.checksum-unpinned":
    "Este script no tiene un SHA-256 incrustado. La suma de comprobación viene de la misma página de lanzamiento y no está fijada de forma independiente.",
  "installer.checksum-version-unpinned":
    "Instalando una versión elegida: la suma de comprobación viene de la misma página de lanzamiento y no está fijada de forma independiente.",
  "installer.provenance-unauthenticated":
    "No se comprobó la procedencia: no se pudo confirmar el inicio de sesión en gh. Solo coincidió el SHA-256.",
  "installer.provenance-gh-too-old":
    "gh es demasiado antiguo para comprobar la procedencia. Solo coincidió el SHA-256.",
  "installer.provenance-gh-too-old-stop":
    "gh es demasiado antiguo para comprobar la procedencia y no hay un SHA-256 incrustado. No se instaló nada.",
  "installer.provenance-failed": "Falló la verificación de procedencia. No se instaló nada.",
  "installer.archive-unsafe": "El archivo contiene una ruta insegura. No se instaló nada.",
  "installer.archive-invalid": "No se pudo descomprimir el archivo descargado. No se instaló nada.",
  "installer.node-missing": "browxai necesita Node 22 o posterior. Instala Node 22 primero.",
  "installer.node-library-atomic":
    "El Node incluido necesita libatomic.so.1, que esta máquina no tiene. Instala libatomic1 en Debian o Ubuntu, o libatomic en Fedora o RHEL, y vuelve a ejecutar este instalador. No se instaló nada.",
  "installer.node-library-missing":
    "El Node incluido necesita la biblioteca del sistema {library}, que esta máquina no tiene. Instala el paquete que la ofrece y vuelve a ejecutar este instalador. No se instaló nada.",
  "installer.node-wont-start":
    "El Node incluido no arranca en esta máquina. Necesita un Linux basado en glibc (glibc 2.28 o posterior), así que Alpine no es compatible. No se instaló nada.",
  "installer.existing-non-browxai":
    "Una ruta que browxai necesita ya existe y no fue creada por browxai. No se cambió nada.",
  "installer.installed": "browxai {version} instalado en {dir}",
  "installer.upgraded": "browxai actualizado de {old} a {version} en {dir}",
  "installer.link-ok": "browxai enlazado en {dir}",
  "installer.link-already": "browxai ya está enlazado en {dir}",
  "installer.link-replaced": "Enlace de browxai actualizado en {dir}",
  "installer.link-hash-hint": "Ejecuta hash -r si esta shell guardó en caché el browxai anterior.",
  "installer.link-shadowed": "Ya existe otro browxai en {dir}. No se sobrescribió nada.",
  "installer.link-dir-unsafe":
    "El directorio del enlace del comando no se puede escribir de forma segura. No se instaló nada.",
  "installer.link-failed-installed":
    "Se instaló browxai {version} en {dir}, pero no se pudo crear el enlace del comando.",
  "installer.link-none": "No se encontró ningún directorio seguro y escribible en PATH.",
  "installer.profile-offer": "¿Añadir esta línea a {file}?",
  "installer.profile-added": "Línea de PATH añadida a {file}",
  "installer.dry-run.note": "Simulación: no se descargó ni se escribió nada.",
  "installer.dry-run.plan": "Se instalaría browxai {version} en {dir}",
  "installer.dry-run.upgrade": "Se actualizaría browxai de {old} a {version} en {dir}",
  "installer.dry-run.link": "Se enlazaría browxai en {dir}",
  "installer.dry-run.replace": "Se reemplazaría el enlace de browxai en {dir}",
  "installer.next-step": "Ejecuta {command}",

  "wizard.example.window-title": "Ejemplo de aviso de aprobación",
  "wizard.example.badge": "Ejemplo",
  "wizard.example.note": "Solo es un ejemplo. No se envía ni se guarda nada.",
  "wizard.example.close": "Cerrar ejemplo",
  "wizard.consent.settings-changed":
    "El archivo de ajustes de Browxai cambió mientras revisabas este paso. No se cambió nada. Inténtalo de nuevo.",
  "wizard.consent.cannot-update":
    "No se puede actualizar de forma segura el archivo de ajustes de Browxai. No se cambió nada.",
  "wizard.consent.cannot-check":
    "No se pudieron comprobar los ajustes propuestos de Browxai. No se cambió nada.",
  "wizard.consent.invalid-value":
    "Los ajustes propuestos de Browxai contienen un valor no válido. No se cambió nada.",
  "wizard.consent.cancelled": "No se cambió nada.",
  "wizard.consent.desktop-still-off":
    "Las apps de escritorio siguen desactivadas en Browxai. Revisa tus ajustes guardados e inténtalo de nuevo.",
  "wizard.consent.desktop-still-on":
    "Las apps de escritorio siguen activadas en Browxai. Revisa tus ajustes guardados e inténtalo de nuevo.",
  "wizard.consent.confirm-on.title": "¿Activar apps de escritorio?",
  "wizard.consent.confirm-on.body":
    "Los agentes conectados a Browxai podrán pedir permiso para leer o controlar apps del Mac. Browxai seguirá preguntando antes de abrir una app, y el siguiente paso te guía con Accesibilidad y Grabación de pantalla.",
  "wizard.consent.confirm-on.confirm": "Activar",
  "wizard.consent.confirm-off.title": "¿Desactivar apps de escritorio?",
  "wizard.consent.confirm-off.body":
    "Los agentes conectados a Browxai solo usarán navegadores hasta que vuelvas a activar las apps de escritorio.",
  "wizard.consent.confirm-off.confirm": "Desactivar",
  "wizard.consent.confirm.cancel": "Cancelar",
  "wizard.permissions.restart-unmanaged":
    "Browxai no pudo reiniciar el asistente de escritorio porque se inició fuera de la app. Cierra esa copia e inícialo desde Browxai.",
  "wizard.permissions.stop-failed":
    "No se pudo detener el asistente de escritorio ahora. Inténtalo de nuevo.",
  "wizard.permissions.helper-not-running":
    "El asistente de escritorio aún no está en marcha. Inícialo primero.",
  "wizard.permissions.request-failed": "Error al pedir permiso: {reason}",
  "wizard.permissions.accessibility-allowed": "Accesibilidad permitida",
  "wizard.permissions.accessibility-prompted":
    "Aviso enviado para Accesibilidad. Termina de permitirlo en Ajustes del Sistema.",
  "wizard.permissions.screen-recording-allowed": "Grabación de pantalla permitida",
  "wizard.permissions.screen-recording-prompted":
    "Aviso enviado para Grabación de pantalla. Termina de permitirlo en Ajustes del Sistema.",
  "wizard.command.move-to-applications":
    "Mueve Browxai.app a Aplicaciones antes de instalar la herramienta de línea de comandos.",
  "wizard.command.signed-required":
    "Solo la copia firmada de Browxai.app puede instalar la herramienta de línea de comandos.",
  "wizard.command.untrusted-app-folder":
    "Browxai.app está en una carpeta que otros usuarios pueden cambiar, así que no se instaló.",
  "wizard.command.cannot-install-copy":
    "Esta copia de Browxai.app no puede instalar la herramienta de línea de comandos.",
  "wizard.command.install-failed": "No se pudo instalar la herramienta de línea de comandos.",
  "wizard.command.shadowed":
    "Ya existe otro browxai en esa carpeta, así que Browxai lo dejó igual.",
  "wizard.command.folder-changed":
    "La carpeta de destino cambió durante la instalación. Inténtalo de nuevo.",
  "wizard.command.folder-unsafe":
    "No es seguro escribir en esa carpeta ahora, así que Browxai la dejó igual.",
  "wizard.command.folder-failed":
    "No se pudo instalar la herramienta de línea de comandos en esa carpeta.",
  "wizard.command.installed": "Se instaló browxai {location}.",
  "wizard.command.replaced":
    "Se reemplazó el enlace anterior {location}. Si una terminal abierta usa la copia anterior, ejecuta hash -r.",
  "wizard.command.already-installed": "browxai ya está instalado {location}.",
  "wizard.command.paste-export-hint":
    "Pega la línea export de arriba en Terminal para usarlo ahora mismo.",
  "wizard.command.record-failed":
    "Browxai no pudo actualizar su registro de desinstalación, así que quitarla después podría omitir este enlace.",
  "wizard.command.replace-confirm.title": "¿Reemplazar el enlace anterior?",
  "wizard.command.replace-confirm.body":
    "Browxai puede reemplazar el enlace anterior para que apunte a esta app.",
  "wizard.command.replace-confirm.confirm": "Reemplazar enlace",
  "wizard.command.installing": "Instalando...",

  // App wizard step chrome, badges, navigation, and resume banner (RFC 0024 S16)
  "wizard.window.title": "Configurar Browxai",
  "wizard.loading": "Comprobando Browxai...",
  "wizard.badge.optional": "Opcional",
  "wizard.action.copy": "Copiar",
  "wizard.action.copied": "Copiado al portapapeles",
  "wizard.step.welcome": "Bienvenida",
  "wizard.step.service": "Servicio en segundo plano",
  "wizard.step.clients": "Conecta tu herramienta de IA",
  "wizard.step.consent": "Lo que pueden hacer los agentes",
  "wizard.step.permissions": "Permisos de escritorio",
  "wizard.step.command": "Herramienta de línea de comandos",
  "wizard.step.done": "Listo",
  "wizard.language.system": "Seguir el sistema",
  "wizard.language.english": "English",
  "wizard.language.spanish": "Español",
  "wizard.welcome.title": "Te damos la bienvenida a Browxai",
  "wizard.welcome.summary":
    "Browxai permite que tus herramientas de IA usen un navegador y, con tu permiso, las apps de este Mac.",
  "wizard.welcome.update-card-title": "Búsqueda automática de actualizaciones",
  "wizard.welcome.update-disclosure":
    "Browxai consulta a GitHub una vez al día si existe una versión más reciente y no envía ningún dato sobre ti. Puedes desactivarlo en Ajustes.",
  "wizard.welcome.language-label": "Idioma",
  "wizard.service.card-title": "Servicio de Browxai",
  "wizard.service.status.running": "En marcha",
  "wizard.service.detail.running":
    "El servicio en segundo plano está en marcha y listo para tus herramientas de IA.",
  "wizard.service.status.needs-approval": "Necesita tu aprobación",
  "wizard.service.detail.needs-approval":
    "macOS te pide permitir Browxai en Ítems de inicio para que el servicio en segundo plano pueda iniciarse.",
  "wizard.service.action.open-login-items": "Abrir Ítems de inicio",
  "wizard.service.status.not-responding": "No responde",
  "wizard.service.detail.not-responding":
    "El servicio en segundo plano está en marcha, pero aún no respondió.",
  "wizard.service.action.restart": "Reiniciar",
  "wizard.service.action.restarting": "Reiniciando...",
  "wizard.service.status.not-running": "Detenido",
  "wizard.service.status.starting": "Iniciando...",
  "wizard.service.detail.not-running":
    "Inicia el servicio en segundo plano para que tus herramientas de IA puedan conectarse a Browxai.",
  "wizard.service.action.start": "Iniciar",
  "wizard.service.polling-note": "Comprobando automáticamente hasta que el servicio esté listo.",
  "wizard.clients.intro":
    "Conecta Browxai a una herramienta de IA instalada en este Mac o copia un comando de abajo. Nada cambia hasta que confirmes.",
  "wizard.clients.terminal-commands": "Comandos de terminal",
  "wizard.clients.snippet.run-once": "Ejecuta esto una vez en Terminal.",
  "wizard.consent.defaults-title": "Automatización de navegador (activada por defecto)",
  "wizard.consent.defaults-summary":
    "Por defecto, los agentes pueden leer páginas, navegar, hacer clic y escribir, y pedirte ayuda.",
  "wizard.consent.desktop-title": "Apps de escritorio",
  "wizard.consent.desktop-subtitle":
    "Permite que los agentes lean y controlen las apps del Mac que autorices. Al activarlo te pedirá confirmación y abrirá Permisos de escritorio después.",
  "wizard.consent.approvals-title": "Aprobaciones",
  "wizard.consent.approvals-line-1":
    "Browxai te pregunta antes de que un agente abra una app de escritorio o realice una acción delicada.",
  "wizard.consent.approvals-line-2":
    "Algunas respuestas y ajustes piden Touch ID, Apple Watch o tu contraseña del Mac.",
  "wizard.consent.show-example": "Mostrar un ejemplo",
  "wizard.consent.save-failed": "No se pudo guardar el cambio de ajustes. No se cambió nada.",
  "wizard.example.sample-session": "Asistente de ejemplo",
  "wizard.example.sample-summary": "Abrir Notas para leer tu lista de la reunión",
  "wizard.example.sample-app": "Notas",
  "wizard.permissions.summary":
    'Los avisos de macOS nombran a "Browxai Desktop Helper". Permite cada permiso abajo.',
  "wizard.permissions.helper-note": 'El aviso de macOS nombra a "Browxai Desktop Helper".',
  "wizard.permissions.accessibility": "Accesibilidad",
  "wizard.permissions.screen-recording": "Grabación de pantalla",
  "wizard.permissions.status.helper-not-running": "El asistente no está en marcha",
  "wizard.permissions.action.start-helper": "Iniciar asistente",
  "wizard.permissions.status.allowed": "Permitido",
  "wizard.permissions.status.needs-relaunch": "Necesita reiniciar el asistente",
  "wizard.permissions.relaunch-hint":
    "Permitiste Grabación de pantalla. Reinicia Browxai Desktop Helper para que surta efecto.",
  "wizard.permissions.action.restart-helper": "Reiniciar asistente",
  "wizard.permissions.status.denied": "No permitido",
  "wizard.permissions.action.open-settings": "Abrir Ajustes",
  "wizard.permissions.status.not-asked": "Aún no permitido",
  "wizard.permissions.action.allow": "Permitir",
  "wizard.permissions.action.asking": "Pidiendo...",
  "wizard.permissions.screen-recording-denied-note":
    "Si ya permitiste Grabación de pantalla en Ajustes del Sistema, reinicia Browxai Desktop Helper.",
  "wizard.permissions.polling-note":
    "Esta página se actualiza automáticamente a medida que permites cada permiso.",
  "wizard.command.headline": "Usa browxai en Terminal",
  "wizard.command.status.shadowed": "Otro browxai aparece primero en tu PATH.",
  "wizard.command.status.linked": "browxai funciona en Terminal.",
  "wizard.command.status.not-linked": "Aún no instalado.",
  "wizard.command.action.install": "Instalar",
  "wizard.command.dir.homebrew": "en tu carpeta de Homebrew",
  "wizard.command.dir.personal": "en tu carpeta bin personal",
  "wizard.command.dir.local": "en tu carpeta bin local",
  "wizard.command.dir.path": "en una carpeta de tu PATH",
  "wizard.command.dir.on-path": "en tu PATH",
  "wizard.command.old.app": "una copia anterior de Browxai.app",
  "wizard.command.old.runtime": "el entorno de línea de comandos de Browxai",
  "wizard.command.old.npm": "una instalación de browxai por npm",
  "wizard.command.old.fallback": "otra instalación de browxai",
  "wizard.command.post-replace-hint":
    "Si una terminal abierta sigue usando la copia anterior, ejecuta hash -r.",
  "wizard.command.fallback-path-note": "Esto se aplica a las terminales nuevas.",
  "wizard.command.step.already-linked":
    "browxai está listo para ejecutarse en Terminal ({location}).",
  "wizard.command.step.cask-managed": "Homebrew gestiona el comando browxai en esta instalación.",
  "wizard.command.step.link": "Añade el comando browxai {location}.",
  "wizard.command.step.replace":
    "Reemplaza el enlace de browxai {location} que apunta a {oldInstall}.",
  "wizard.command.step.replace-confirm-body":
    "El enlace de browxai {location} apunta actualmente a {oldInstall}. Browxai puede reemplazarlo para que apunte a esta app. {hint}",
  "wizard.command.step.shadowed-file":
    "Hay otro archivo browxai {location}, así que Browxai lo dejó igual.",
  "wizard.command.step.shadowed-foreign":
    "Hay un enlace browxai de otra herramienta {location}, así que Browxai lo dejó igual.",
  "wizard.command.step.shadowed-unsafe":
    "Hay otro browxai {location} que Browxai no puede cambiar de forma segura.",
  "wizard.command.step.shadowed-detail":
    "Quita o mueve esa entrada antes de instalar la herramienta de línea de comandos.",
  "wizard.command.step.no-safe-dir":
    "Ninguna carpeta de tu PATH es segura para escribir. Instalar coloca browxai en tu carpeta bin personal.",
  "wizard.command.step.no-safe-dir-detail":
    "Pega esta línea en Terminal para usar browxai de inmediato.",
  "wizard.done.title.all-set": "Todo listo",
  "wizard.done.title.almost-there": "Ya casi está",
  "wizard.done.subtitle.all-set": "Browxai está listo para tus herramientas de IA.",
  "wizard.done.subtitle.almost-there":
    "Termina los elementos pendientes de abajo para completar la configuración.",
  "wizard.done.open-item-body": "Termina este paso para completar la configuración.",
  "wizard.done.open-item-action": "Ir a {step}",
  "wizard.done.open-item-fix": "Corregir",
  "wizard.done.review-setup": "Revisar configuración",
  "wizard.done.finish": "Finalizar",
  "wizard.done.close": "Cerrar",
  "wizard.footer.position": "Paso {step} de {total}",
  "wizard.footer.back": "Atrás",
  "wizard.footer.get-started": "Comenzar",
  "wizard.footer.continue": "Continuar",
  "wizard.footer.skip": "Omitir por ahora",
  "wizard.footer.finish-later": "Terminar después",
  "wizard.resume.banner": "Retomado en el paso {step}. Los pasos 1 a {last} están hechos.",

  // First-run state and popover labels (macOS app)
  "first-run.headline": "Termina de configurar Browxai",
  "first-run.status.done": "Hecho",
  "first-run.status.done-in-cli": "Hecho en la línea de comandos",
  "first-run.status.done-in-cli-on": "Hecho en la línea de comandos el {date}",
  "first-run.status.done-in-app": "Hecho en la app Browxai",
  "first-run.status.not-set-up": "Aún sin configurar",
  "first-run.status.skipped": "Omitido por ahora",
  "first-run.status.needs-attention": "Necesita atención",
  "first-run.approvals.before-start": "Aprobaciones: listas al iniciar Browxai",
  "first-run.client.not-added": "Aún sin añadir",
  "first-run.client.not-connected": "Sin conectar",
  "first-run.consent.desktop-on": "Apps de escritorio activadas",
  "first-run.consent.desktop-off": "Apps de escritorio desactivadas",
  "first-run.progress.step": "Terminar configuración (paso {step} de {total})",
  "first-run.progress.plain": "Terminar configuración",
  "first-run.date.day-month": "{day} de {month}",
  "first-run.month.1": "enero",
  "first-run.month.2": "febrero",
  "first-run.month.3": "marzo",
  "first-run.month.4": "abril",
  "first-run.month.5": "mayo",
  "first-run.month.6": "junio",
  "first-run.month.7": "julio",
  "first-run.month.8": "agosto",
  "first-run.month.9": "septiembre",
  "first-run.month.10": "octubre",
  "first-run.month.11": "noviembre",
  "first-run.month.12": "diciembre",

  // Health pane and fix action labels (macOS app)
  "health.finding.fallback.title": "Browxai necesita tu atención",
  "health.finding.fallback.body": "Revisa Detalles para ver el código del hallazgo.",
  "health.overview.finish-setup": "Terminar configuración",
  "health.overview.all-good": "Todo en orden",
  "health.detail.code": "Código: {code}",
  "health.fix.download-app": "Descargar Browxai",
  "health.fix.move-to-applications": "Mover a Aplicaciones",
  "health.fix.install-command-line-tool": "Instalar herramienta de línea de comandos",
  "health.fix.show-command-installs": "Mostrar instalaciones del comando",
  "health.fix.service-turn-on": "Activar",
  "health.fix.open-login-items": "Abrir Ítems de inicio",
  "health.fix.service-start": "Iniciar",
  "health.fix.service-restart": "Reiniciar",
  "health.fix.helper-start": "Iniciar asistente",
  "health.fix.helper-restart": "Reiniciar asistente",
  "health.fix.request-accessibility": "Permitir",
  "health.fix.request-screen-recording": "Permitir",
  "health.fix.app-restart": "Reiniciar Browxai",
  "health.fix.show-other-copy": "Mostrar otra copia",
  "health.fix.open-touch-id-settings": "Abrir Touch ID y contraseña",
  "health.fix.connect-client": "Conecta tu herramienta de IA",
  "health.fix.repair-client-entry": "Reparar entrada",
  "health.fix.use-service-entry": "Usar el servicio de Browxai",
  "health.fix.review-consent": "Revisar lo que pueden hacer los agentes",
  "health.fix.open-advanced": "Abrir Avanzado",
  "health.fix.repair-saved-list": "Reparar",
  "health.fix.open-chrome-download": "Instalar Chrome",
  "health.fix.open-storage": "Abrir Almacenamiento",
  "health.fix.open-desktop-apps": "Añadir una app",
  "health.fix.open-credentials": "Abrir Credenciales",

  "approvals.pane.title": "Aprobaciones",
  "approvals.pane.intro":
    "Elige qué acciones piden tu confirmación antes de que un agente de IA continúe. Desactivar una comprobación permite que los agentes actúen sin preguntar.",
  "approvals.section.hooks": "Comprobaciones de confirmación",
  "approvals.hook.navigate-off-allowlist.title": "Sitios fuera de tu lista permitida",
  "approvals.hook.navigate-off-allowlist.desc":
    "Pregunta antes de navegar a un sitio web que no está en tu lista permitida.",
  "approvals.hook.navigate-off-allowlist.off-risk":
    "Desactivar esto permite a los agentes abrir sitios fuera de tu lista permitida sin preguntar.",
  "approvals.hook.byob-action.title": "Acciones en el navegador conectado",
  "approvals.hook.byob-action.desc":
    "Pregunta antes de actuar en una sesión de navegador conectada, donde puedes tener cuentas abiertas.",
  "approvals.hook.byob-action.off-risk":
    "Desactivar esto permite que las sesiones conectadas actúen sin preguntarte antes.",
  "approvals.hook.native-device-app.title": "Apps del teléfono fuera de tu lista",
  "approvals.hook.native-device-app.desc":
    "Pregunta cuando un agente quiere usar una app del teléfono fuera de tu lista. Al desactivarlo, las apps no listadas se rechazan sin preguntar.",
  "approvals.hook.native-device-app.on-risk":
    "Activar esto cambia las apps no listadas del teléfono de rechazo automático a una solicitud de aprobación.",
  "approvals.hook.native-desktop-app.title": "Apps de Mac que necesitan tu visto bueno",
  "approvals.hook.native-desktop-app.desc":
    "Pregunta cuando un agente quiere usar una app de Mac que no está en tu lista de apps que se abren sin preguntar. Al desactivarlo, esas apps se rechazan sin preguntar.",
  "approvals.hook.native-desktop-app.on-risk":
    "Activar esto cambia las apps de Mac que no están en tu lista de rechazo automático a una solicitud de aprobación.",
  "approvals.hook.native-secret-type.title": "Escribir contraseñas guardadas",
  "approvals.hook.native-secret-type.desc":
    "Pregunta antes de rellenar una contraseña guardada en un campo de tu Mac o teléfono.",
  "approvals.hook.native-secret-type.off-risk":
    "Desactivar esto permite a los agentes rellenar contraseñas guardadas sin preguntarte antes.",
  "approvals.hook.file-download.title": "Descargas de archivos (reservado)",
  "approvals.hook.file-download.desc":
    "Comprobación reservada para descargas de archivos. Activarla o desactivarla no tiene efecto hasta que las herramientas la consulten.",
  "approvals.hook.file-download.off-risk":
    "Desactivar esto quita la comprobación reservada de descargas de archivos de tu configuración guardada.",
  "approvals.hook.file-upload.title": "Subidas de archivos (reservado)",
  "approvals.hook.file-upload.desc":
    "Comprobación reservada para subidas de archivos. Activarla o desactivarla no tiene efecto hasta que las herramientas la consulten.",
  "approvals.hook.file-upload.off-risk":
    "Desactivar esto quita la comprobación reservada de subidas de archivos de tu configuración guardada.",
  "approvals.error.last-hook":
    "Al menos una comprobación de confirmación debe permanecer activa. No se cambió nada.",

  "sites.pane.title": "Sitios",
  "sites.pane.intro":
    "Controla a qué sitios web y esquemas de URL pueden navegar los agentes. Los orígenes bloqueados siempre tienen prioridad sobre los permitidos.",
  "sites.allowed.title": "Orígenes permitidos",
  "sites.allowed.desc":
    "Sitios web que los agentes pueden abrir sin preguntar. Vacío significa que se permite cualquier origen salvo los bloqueados.",
  "sites.allowed.empty":
    "No hay orígenes permitidos. Los agentes pueden visitar cualquier sitio que no esté bloqueado.",
  "sites.allowed.add-button": "Añadir origen...",
  "sites.allowed.add-title": "Añadir origen permitido",
  "sites.allowed.add-body":
    "Introduce un origen con esquema y host, como https://example.com. No se permiten rutas, consultas ni credenciales.",
  "sites.allowed.placeholder": "https://example.com",
  "sites.allowed.widen-risk":
    "Añadir orígenes permitidos permite a los agentes navegar a más sitios web sin preguntar.",
  "sites.allowed.empty-widen-risk":
    "Vaciar la lista de orígenes permitidos quita la restricción, de modo que los agentes pueden navegar a cualquier sitio web que no esté bloqueado.",
  "sites.blocked.title": "Orígenes bloqueados",
  "sites.blocked.desc":
    "Sitios web que los agentes nunca pueden abrir. Los orígenes bloqueados siempre prevalecen sobre los permitidos.",
  "sites.blocked.empty": "No hay orígenes bloqueados.",
  "sites.blocked.add-button": "Bloquear origen...",
  "sites.blocked.add-title": "Añadir origen bloqueado",
  "sites.blocked.add-body":
    "Introduce un origen para bloquear, como https://example.com. No se permiten rutas, consultas ni credenciales.",
  "sites.blocked.widen-risk":
    "Quitar un origen bloqueado permite a los agentes volver a navegar a ese sitio web.",
  "sites.schemes.title": "Esquemas de URL adicionales",
  "sites.schemes.desc":
    "Esquemas de URL adicionales que la navegación puede abrir además de los esquemas web estándar. Esquemas restringidos como file y javascript siguen rechazados.",
  "sites.schemes.empty":
    "No hay esquemas de URL adicionales. Solo se permiten esquemas web estándar.",
  "sites.schemes.add-button": "Añadir esquema...",
  "sites.schemes.add-title": "Añadir esquema de URL adicional",
  "sites.schemes.add-body":
    "Introduce un nombre de esquema de URL en minúsculas, como mailto o custom-app.",
  "sites.schemes.placeholder": "mailto",
  "sites.schemes.widen-risk":
    "Añadir un esquema de URL adicional permite a los agentes abrir enlaces gestionados por apps externas o protocolos.",
  "sites.button.remove": "Quitar",
  "sites.button.add": "Añadir",
  "sites.validation.invalid-origin":
    "Introduce un origen válido como https://example.com sin ruta, consulta, fragmento ni credenciales.",
  "sites.validation.userinfo":
    "Los orígenes no pueden incluir credenciales ni información de usuario.",
  "sites.validation.invalid-scheme":
    "Introduce un esquema en minúsculas que empiece con una letra (letras, dígitos, +, - o .).",
  "sites.validation.gated-scheme": "Ese esquema de URL está restringido y no se puede añadir aquí.",
  "sites.validation.duplicate": "Esa entrada ya está en la lista.",
  "sites.validation.too-many": "Esta lista alcanzó el número máximo de entradas.",

  "diagnostics.pane.title": "Diagnóstico",
  "diagnostics.pane.intro":
    "Gestiona cuánto tiempo se conservan los registros de diagnóstico de sesión y abre el archivo de registro del servicio de Browxai.",
  "diagnostics.retention.title": "Retención de diagnóstico",
  "diagnostics.retention.desc":
    "Días que se conservan las carpetas de sesión JSONL de diagnóstico antes de limpiarlas. Usa 0 para conservar todos los archivos de diagnóstico.",
  "diagnostics.retention.keep-all": "Conservar todo (0 días)",
  "diagnostics.retention.days.one": "{count} día",
  "diagnostics.retention.days.other": "{count} días",
  "diagnostics.retention.change-button": "Cambiar...",
  "diagnostics.retention.prompt-title": "Establecer retención de diagnóstico",
  "diagnostics.retention.prompt-body":
    "Introduce el número de días para conservar las carpetas de diagnóstico de sesión, o 0 para conservar todos los archivos.",
  "diagnostics.retention.placeholder": "30",
  "diagnostics.retention.validation-invalid": "Introduce un número entero de días (0 o mayor).",
  "diagnostics.log.section": "Registro del servicio",
  "diagnostics.log.title": "Archivo de registro del servicio",
  "diagnostics.log.desc":
    "Ruta de solo lectura donde el servicio en segundo plano de Browxai escribe su registro.",
  "diagnostics.log.reveal-button": "Mostrar en Finder",
  "diagnostics.log.copy-button": "Copiar ruta",
  "diagnostics.log.copied": "Ruta del registro del servicio copiada.",
  "diagnostics.log.missing": "El archivo de registro del servicio todavía no se ha creado.",

  "tools.pane.title": "Herramientas",
  "tools.pane.intro":
    "Configura qué herramientas ven los clientes MCP, la validación estricta de esquemas para extract y los complementos habilitados.",
  "tools.section.listing": "Lista de herramientas",
  "tools.profile.title": "Perfil de herramientas",
  "tools.profile.desc":
    "Elige cuántas herramientas se muestran a los clientes MCP. Las herramientas fuera del perfil siguen disponibles por su nombre.",
  "tools.profile.option.full": "Completo (todas las herramientas)",
  "tools.profile.option.core": "Básico (conjunto esencial y catálogo)",
  "tools.profile.option.agy-compact": "Compacto (descripciones breves)",
  "tools.list.title": "Modo de lista de herramientas",
  "tools.list.desc":
    "Elige si se listan solo las herramientas ejecutables o todas las registradas, incluidas las desactivadas.",
  "tools.list.option.enabled": "Solo herramientas habilitadas",
  "tools.list.option.all": "Todas las herramientas registradas",
  "tools.section.behavior": "Comportamiento",
  "tools.extract-strict.title": "Claves estrictas en extract",
  "tools.extract-strict.desc":
    "Convierte las advertencias por claves de origen desconocidas en extract en rechazos.",
  "tools.extract-strict.value.on": "Activado",
  "tools.extract-strict.value.off": "Desactivado",
  "tools.plugins.title": "Complementos habilitados",
  "tools.plugins.desc":
    "Nombres de paquetes npm que la configuración guardada puede cargar al iniciar el servicio. Los complementos ejecutan código dentro del servicio de Browxai.",
  "tools.plugins.empty": "No hay complementos habilitados.",
  "tools.plugins.add-button": "Añadir complemento...",
  "tools.plugins.add-title": "Añadir complemento habilitado",
  "tools.plugins.add-body":
    "Introduce un nombre de paquete npm en minúsculas para permitir al inicio, como @acme/audit o acme-audit. Se rechazan rutas, URL y segmentos de recorrido.",
  "tools.plugins.placeholder": "@acme/audit",
  "tools.plugins.widen-risk":
    "Cada entrada es un paquete npm cuyo código se ejecuta dentro del servicio de Browxai al iniciarse.",
  "tools.plugins.workspace-note.generic":
    "Los complementos declarados en el archivo plugins.json de tu espacio de trabajo también se cargan al iniciar el servicio.",
  "tools.plugins.workspace-note.one":
    "{count} complemento declarado en el archivo plugins.json de tu espacio de trabajo también se carga al iniciar el servicio.",
  "tools.plugins.workspace-note.other":
    "{count} complementos declarados en el archivo plugins.json de tu espacio de trabajo también se cargan al iniciar el servicio.",
  "tools.plugins.inherited-item-tag": "{name} (del entorno de inicio)",
  "tools.plugins.inherited-carried-note":
    "También guarda {items} del entorno de inicio en los ajustes de Browxai.",
  "tools.button.add": "Añadir",
  "tools.button.remove": "Quitar",
  "tools.validation.invalid-plugin":
    "Introduce un nombre de paquete npm válido en minúsculas, como acme-audit o @acme/audit. No se permiten rutas, URL ni segmentos de recorrido.",
  "tools.validation.duplicate": "Ese complemento ya está en la lista.",
  "tools.validation.too-many": "Esta lista alcanzó el número máximo de entradas.",

  "settings-write.source.file": "Ajustes de Browxai",
  "settings-write.source.env": "entorno de inicio",
  "settings-write.source.default": "predeterminado",
  "settings-write.source.label": "Origen: {source}",
  "settings-write.pending-restart": "Reinicio pendiente",
  "settings-write.reset.default": "Restablecer a predeterminado",
  "settings-write.reset.env-applies": "Restablecer (aplica el valor del entorno de inicio)",
  "settings-write.reload": "Recargar",
  "settings-write.readonly.banner":
    "El modo de solo lectura está activo en el entorno de inicio. Los ajustes no se pueden cambiar desde esta ventana.",
  "settings-write.readonly.refused":
    "El modo de solo lectura está activo en el entorno de inicio. No se cambió nada.",
  "settings-write.file-unusable":
    "No se pudo leer ni analizar de forma segura el archivo de ajustes de Browxai. Corrígelo o quítalo antes de editar aquí. No se cambió nada.",
  "settings-write.seal-warning":
    "No se pudo verificar el sello de los ajustes. Guardar un cambio aquí conserva solo entradas verificadas o recién confirmadas.",
  "settings-write.invalid-inherited":
    "El valor del entorno de inicio no es válido ({code}) y no se copió.",
  "settings-write.busy": "Ya hay otro cambio en curso. No se cambió nada.",
  "settings-write.reading": "Browxai todavía está leyendo los ajustes. No se cambió nada.",
  "settings-write.no-change": "No se cambió nada.",
  "settings-write.invalid-proposal":
    "El cambio de ajustes propuesto no es válido ({code}). No se cambió nada.",
  "settings-write.changed-on-disk":
    "El archivo de ajustes de Browxai cambió mientras editabas. No se cambió nada. Recarga e inténtalo de nuevo.",
  "settings-write.auth-required":
    "Se requiere autenticación del propietario antes de guardar este cambio. No se cambió nada.",
  "settings-write.auth.cancelled": "Se canceló la autenticación. No se cambió nada.",
  "settings-write.auth.failed": "La autenticación no tuvo éxito. No se cambió nada.",
  "settings-write.auth.unavailable":
    "Este Mac no pudo pedir Touch ID ni tu contraseña de inicio de sesión. No se cambió nada.",
  "settings-write.sheet.title": "¿Guardar cambios en {setting}?",
  "settings-write.sheet.reset-title": "¿Restablecer {setting}?",
  "settings-write.sheet.before": "Valor actual: {value}",
  "settings-write.sheet.after": "Valor nuevo: {value}",
  "settings-write.sheet.empty-value": "(ninguno)",
  "settings-write.sheet.restart-running":
    "Al guardar se reinicia el servicio de Browxai para aplicar este cambio.",
  "settings-write.sheet.restart-stopped":
    "Los cambios guardados se aplican la próxima vez que inicie el servicio de Browxai.",
  "settings-write.sheet.auth-note":
    "Después de confirmar, macOS pide Touch ID, tu Apple Watch o tu contraseña. No se guarda nada si eso falla.",
  "settings-write.sheet.reset-env-note":
    "Quitar este ajuste del archivo hace que se aplique el valor del entorno de inicio.",
  "settings-write.sheet.confirm": "Guardar",
  "settings-write.sheet.reset-confirm": "Restablecer",
  "settings-write.sheet.cancel": "Cancelar",
  "settings-write.saved-restarted": "Guardado. {restart}",
  "settings-write.saved-after-restart":
    "Guardado. Se aplica después de reiniciar el servicio de Browxai.",
  "settings-write.unusual-format-tag": "Formato inusual",
  "settings-write.unusual-inherited-notice":
    "El valor del entorno de inicio usa un formato inusual ({code}) y no se puede editar aquí de forma segura. Quítalo o corrígelo en tu entorno de inicio.",
  "settings-write.unusual-inherited-refused":
    "El valor del entorno de inicio usa un formato inusual ({code}), así que las ediciones están desactivadas aquí para evitar sobrescribirlo. No se cambió nada.",
  "settings-write.sheet.stripped-unverified.one":
    "Esto también quita {count} ajuste no verificado de otros paneles.",
  "settings-write.sheet.stripped-unverified.other":
    "Esto también quita {count} ajustes no verificados de otros paneles.",
  "settings-write.restart-refused": "Reinicio rechazado (etiqueta de servicio inesperada).",

  // Status bar popover footer (macOS app)
  "popover.footer.version-with-node": "Versión {version} (Node {node})",
  "popover.footer.version": "Versión {version}",
  "popover.footer.open": "Abrir Browxai",
  "popover.footer.quit": "Salir",

  // Windows tray, flyout, and modal prompts (es-ES, tuteo)
  "tray.app-name": "Browxai",
  "tray.status.checking": "Comprobando Browxai...",
  "tray.status.reading": "Leyendo estado",
  "tray.status.running": "En marcha",
  "tray.status.running-subline": "Listo para tus herramientas de IA",
  "tray.status.stopped": "Detenido",
  "tray.status.stopped-subline": "Actívalo para conectar tus herramientas de IA",
  "tray.status.stopped-error": "Detenido (error)",
  "tray.status.stopped-error-subline": "El servicio en segundo plano se cerró de forma inesperada",
  "tray.status.finish-setup": "Termina de configurar Browxai",
  "tray.status.finish-setup-subline":
    "Completa la configuración para conectar tus herramientas de IA",
  "tray.status.unreadable": "No se pudo leer el estado de Browxai",
  "tray.status.unreadable-subline": "Prueba a apagarlo y volver a encenderlo",
  "tray.status.needs-attention": "Browxai necesita tu atención",
  "tray.status.seal-paused": "Los permisos guardados de apps se pausaron",
  "tray.status.helper-unanswered": "El ayudante de escritorio no responde",
  "tray.status.helper-paused": "El ayudante de escritorio está en pausa",
  "tray.status.startup-disabled": "Iniciar al entrar está desactivado en Configuración de Windows",
  "tray.status.review-health": "Abre Browxai para revisar el estado",
  "tray.action.finish-setup": "Termina la configuración (paso {step} de {total})",
  "tray.action.stop": "Detener",
  "tray.action.stopping": "Deteniendo...",
  "tray.action.start-service": "Iniciar servicio",
  "tray.action.stop-service": "Detener servicio",
  "tray.action.stop-helper": "Detener ayudante de escritorio",
  "tray.action.quit-app": "Salir de Browxai",
  "tray.action.open-startup-settings": "Abrir inicio en Configuración",
  "tray.action.open-wizard": "Configurar de nuevo",
  "tray.row.service": "Servicio en segundo plano",
  "tray.row.helper": "Ayudante de escritorio",
  "tray.row.startup": "Iniciar al entrar en Windows",
  "tray.row.detail.running-pid": "En marcha (PID {pid})",
  "tray.row.detail.running-version": "En marcha (v{version})",
  "tray.row.detail.paused": "En pausa",
  "tray.row.detail.off": "Desactivado",
  "tray.row.detail.on": "Activado",
  "tray.row.detail.not-answering": "No responde",
  "tray.row.detail.error": "Error",
  "tray.row.detail.unknown": "Desconocido",
  "tray.row.detail.error-detail": "Error ({detail})",
  "tray.row.detail.unknown-detail": "Desconocido ({detail})",
  "tray.startup.disabled-by-user": "Desactivado en Configuración de inicio de Windows",
  "tray.startup.disabled-by-policy": "Tu administrador desactivó esta opción",
  "tray.startup.enabled-by-policy": "Activado (gestionado por tu administrador)",
  "tray.startup.unavailable": "No disponible en este entorno",
  "tray.startup.unpackaged-on": "Activado (tarea programada al iniciar sesión)",
  "tray.startup.unpackaged-off": "Desactivado (modo sin empaquetar)",
  "tray.startup.scheduler-unavailable": "El Programador de tareas no está disponible",
  "tray.startup.auth-required":
    "Confirma que eres tú con Windows Hello o tu contraseña para activar esto.",
  "tray.startup.invalid-path":
    "Browxai no pudo confirmar la ubicación de la app para activar el inicio al entrar.",
  "tray.startup.opt-in-required":
    "Activa el inicio al entrar desde los ajustes de Browxai para confirmar.",
  "tray.startup.enable-in-settings":
    "Vuelve a activar Browxai en Configuración de inicio de Windows.",
  "tray.feedback.helper-stopped": "Se detuvo el ayudante de escritorio.",
  "tray.feedback.service-start-failed":
    "No se pudo iniciar el servicio de Browxai. Inténtalo de nuevo.",
  "tray.feedback.channel-rejected": "Se bloqueó una conexión en segundo plano por tu seguridad.",
  "tray.feedback.setup-record-corrupt":
    "No se pudo leer tu archivo de configuración guardado. Abre Configurar de nuevo para repararlo.",
  "tray.a11y.service-toggle": "Activar o desactivar el servicio en segundo plano de Browxai",
  "tray.a11y.toggle-on": "Activado",
  "tray.a11y.toggle-off": "Desactivado",
  "windows.prompt.approval-window-title": "Aprobación de Browxai",
  "windows.prompt.waiting-verification": "Esperando Windows Hello o tu contraseña de Windows...",
  "windows.prompt.auth-line": "Windows Hello o tu contraseña de Windows confirman Permitir.",
  "windows.prompt.signer.signed-by": "Firmada por {publisher}",
  "windows.prompt.signer.unsigned": "Sin firma",
  "windows.prompt.signer.revoked": "Se revocó la firma de esta app.",
  "windows.prompt.signer.revocation-incomplete": "No se pudo comprobar la firma por completo",
  "windows.prompt.signer.not-checked": "Firma sin comprobar",
  "windows.prompt.always-high-reach-help":
    "Esto permite de forma permanente que la IA abra {appName} en cada solicitud futura sin preguntar. Verás un aviso cada vez que se use y puedes quitarlo en Ajustes > Apps de escritorio.",
  "windows.prompt.a11y.choices": "Opciones disponibles",
  "windows.prompt.a11y.plain-input": "Tu respuesta",
  "windows.prompt.a11y.secret-input": "Respuesta oculta",
  "windows.toast.pending-title": "Browxai necesita tu decisión",
  "windows.toast.pending-fallback": "Se solicitó aprobación",
  "windows.toast.opened-title": "Browxai abrió una app",
  "windows.toast.opened-body":
    "Un agente de IA abrió {appName} sin preguntar, según tu lista de Apps de escritorio.",

  // Ventana de Ajustes de Windows (W3c1, español internacional con tuteo)
  "windows.settings.window-title": "Ajustes de Browxai",
  "windows.settings.search.placeholder": "Buscar ajustes",
  "windows.settings.search.no-results": "No hay ajustes coincidentes",
  "windows.settings.readonly.title": "Modo de solo lectura",
  "windows.settings.readonly.banner":
    "El modo de solo lectura está activo por {envVar} en tu entorno de inicio. Puedes revisar los ajustes, pero los cambios están desactivados.",
  "windows.settings.pending.summary.one": "{count} cambio sin guardar",
  "windows.settings.pending.summary.other": "{count} cambios sin guardar",
  "windows.settings.button.apply": "Aplicar cambios",
  "windows.settings.button.discard": "Descartar",
  "windows.settings.pane.overview": "Resumen",
  "windows.settings.pane.health": "Salud",
  "windows.settings.pane.capabilities": "Capacidades",
  "windows.settings.pane.desktop-apps": "Apps de escritorio",
  "windows.settings.pane.browser": "Navegador",
  "windows.settings.pane.attach": "Conectar",
  "windows.settings.pane.phones": "Teléfonos",
  "windows.settings.pane.credentials": "Credenciales",
  "windows.settings.pane.storage": "Almacenamiento",
  "windows.settings.pane.diagnostics": "Diagnóstico",
  "windows.settings.pane.tools": "Herramientas",
  "windows.settings.pane.mcp-clients": "Clientes MCP",
  "windows.settings.pane.general": "General",
  "windows.settings.pane.advanced": "Avanzado",
  "windows.settings.unsaved.title": "¿Descartar los cambios sin guardar?",
  "windows.settings.unsaved.body": "Tienes cambios sin guardar. Si continúas, se perderán.",
  "windows.settings.unsaved.confirm": "Descartar cambios",
  "windows.settings.unsaved.stay": "Seguir editando",
  "windows.settings.saved.live": "Guardado. Los cambios ya están activos.",
  "windows.settings.saved.restarted":
    "Guardado. Browxai reinició su servicio en segundo plano para aplicar estos cambios.",
  "windows.settings.saved.restart-needed":
    "Guardado. Inicia o reinicia el servicio en segundo plano de Browxai para aplicar estos cambios.",
  "windows.settings.apply.title": "¿Aplicar cambios en los ajustes?",
  "windows.settings.apply.subtitle.one": "Revisa {count} cambio pendiente antes de guardar.",
  "windows.settings.apply.subtitle.other": "Revisa {count} cambios pendientes antes de guardar.",
  "windows.settings.apply.diff-row": "{before} -> {after}",
  "windows.settings.apply.section-widening": "Cambios que otorgan un acceso más amplio",
  "windows.settings.apply.section-other": "Otros cambios",
  "windows.settings.apply.item-added": "Añadir: {item}",
  "windows.settings.apply.item-removed": "Quitar: {item}",
  "windows.settings.apply.high-reach-tag": "Acceso amplio",
  "windows.settings.apply.owner-auth-note":
    "Windows Hello o tu contraseña de Windows confirmarán este cambio.",
  "windows.settings.apply.restart-daemon":
    "Al guardar se reinicia el servicio en segundo plano de Browxai para aplicar estos cambios.",
  "windows.settings.apply.restart-session":
    "Estos cambios se aplican a nuevas sesiones sin reiniciar el servicio.",
  "windows.settings.apply.auth-reason": "guardar cambios en los ajustes de Browxai",
  "windows.settings.apply.auth-unavailable":
    "Windows Hello y la verificación con contraseña no están disponibles. No se guardó nada.",
  "windows.settings.apply.confirm": "Guardar cambios",
  "windows.settings.widen.allow-app-one":
    "Permite que los agentes de IA abran {appName} sin preguntarte cada vez.",
  "windows.settings.widen.allow-app-many":
    "Permite que los agentes de IA abran {count} apps añadidas sin preguntarte cada vez.",
  "windows.settings.widen.unblock-app-one":
    "Quita {appName} de Apps bloqueadas para que los agentes de IA puedan volver a pedir permiso para abrirla.",
  "windows.settings.widen.unblock-app-many":
    "Quita apps de Apps bloqueadas para que los agentes de IA puedan volver a pedir permiso para abrirlas.",
  "windows.settings.widen.ax-tree":
    "Permite que los agentes de IA lean páginas web mostradas dentro de las apps de escritorio seleccionadas.",
  "windows.settings.widen.approvals":
    "Cambia qué acciones se detienen para pedir tu confirmación antes de continuar.",
  "windows.settings.widen.capabilities":
    "Activa capacidades adicionales para los agentes de IA conectados.",
  "windows.settings.widen.web-security":
    "Desactiva las comprobaciones de mismo origen del navegador, lo que reduce el aislamiento entre sitios web.",
  "windows.settings.widen.sandbox": "Debilita o desactiva el entorno aislado del navegador.",
  "windows.settings.widen.sites":
    "Permite que los agentes de IA accedan a sitios web o esquemas de enlace adicionales.",
  "windows.settings.widen.desktop-limits":
    "Aumenta los límites de automatización del escritorio o acorta la pausa por actividad humana.",
  "windows.settings.widen.generic-setting": "Amplía el acceso controlado por {setting}.",
  "windows.settings.tpm-reset.title": "¿Restablecer la protección de apps guardadas?",
  "windows.settings.tpm-reset.body":
    "Faltan tus archivos de protección de seguridad mientras aún hay claves antiguas almacenadas en este equipo. Al restablecer se borran esas claves antiguas y se limpia tu lista de apps que se abren sin preguntar para que Browxai cree una protección nueva en tu próximo guardado.",
  "windows.settings.tpm-reset.bans-note":
    "Las apps bloqueadas en disco, del entorno de inicio o integradas en Browxai siguen bloqueadas hasta que las vuelvas a guardar.",
  "windows.settings.tpm-reset.auth-note":
    "Windows Hello o tu contraseña de Windows y el aviso de seguridad del sistema confirmarán este restablecimiento.",
  "windows.settings.tpm-reset.auth-reason":
    "restablecer la protección de apps guardadas de Browxai",
  "windows.settings.tpm-reset.confirm": "Restablecer protección",
  "windows.settings.tpm-reset.wait-hint": "Espera un momento antes de confirmar.",
  "windows.settings.tpm-reset.working": "Restableciendo la protección de apps guardadas...",
  "windows.settings.tpm-reset.success":
    "Se restableció la protección de apps guardadas. Tu próximo guardado creará una protección nueva.",
  "windows.settings.tpm-reset.partial":
    "La protección solo se restableció parcialmente. Intenta restablecer de nuevo.",
  "windows.settings.tpm-reset.indeterminate":
    "El restablecimiento agotó el tiempo y pudo cambiar claves de protección. Recarga el estado e inténtalo de nuevo.",
  "windows.settings.tpm-reset.failed":
    "No se pudo restablecer la protección de apps guardadas. Recarga e inténtalo de nuevo.",
  "windows.settings.tpm-reset.not-eligible":
    "No hace falta restablecer ahora mismo. Recarga para comprobar el estado actual.",
  "windows.settings.tpm-reset.banner-title":
    "La protección de apps guardadas necesita recuperación",
  "windows.settings.tpm-reset.banner-body":
    "Faltan los archivos de protección mientras quedan claves antiguas en este equipo. Restablece la protección para volver a guardar permisos.",
  "windows.settings.tpm-reset.open-button": "Restablecer protección...",
  "windows.settings.seal.plain-healthy": "Protegido por el chip de seguridad de tu equipo.",
  "windows.settings.seal.plain-degraded":
    "Usando la protección básica de Windows porque no hay un chip de seguridad de hardware disponible.",
  "windows.settings.seal.plain-needs-reset":
    "La protección de permisos guardados necesita recuperación antes de guardar nuevos permisos.",
  "windows.settings.seal.plain-locked":
    "La protección de permisos guardados está bloqueada en este momento.",
  "windows.settings.seal.plain-unavailable":
    "No se pudo verificar la protección de permisos guardados en este momento.",
  "windows.settings.seal.always-allow-hidden-banner":
    "Guardar apps para abrirlas sin preguntar se oculta en las solicitudes de aprobación hasta que la protección de seguridad de tu equipo esté sana. Aún puedes aprobar solicitudes una por una.",
  "windows.settings.fallback.banner":
    "Browxai no pudo verificar tus ajustes guardados ahora mismo, por lo que la edición está desactivada para evitar sobrescribir tu archivo. Inicia el servicio en segundo plano y recarga.",
  "windows.settings.technical-details": "Detalles técnicos",
  "windows.settings.picker.title-allow": "Añadir app para abrir sin preguntar",
  "windows.settings.picker.title-ban": "Bloquear una app de escritorio",
  "windows.settings.picker.search-placeholder": "Filtrar apps instaladas",
  "windows.settings.picker.loading": "Buscando apps instaladas de Windows...",
  "windows.settings.picker.load-error":
    "No se pudo leer la lista de apps instaladas. Inténtalo de nuevo.",
  "windows.settings.picker.truncated":
    "Mostrando las primeras {count} apps instaladas. Filtra para acotar resultados.",
  "windows.settings.picker.badge-allowed": "Abre sin preguntar",
  "windows.settings.picker.badge-banned": "Bloqueada",
  "windows.settings.picker.badge-high-reach": "Acceso amplio",
  "windows.settings.picker.high-reach-warning":
    "{appName} es {category}. Añadirla aquí permite que los agentes de IA la abran sin preguntar cada vez y da acceso amplio en tu equipo, con un aviso al usarla.",
  "windows.settings.picker.select-confirm": "Seleccionar app",
  "windows.settings.desktop.allow-subtitle":
    "Los agentes de IA pueden abrir estas apps sin preguntar ni pedir Windows Hello. Cualquier otra app que no esté bloqueada sigue permitida y te pide permiso cada vez que un agente intenta abrirla.",
  "windows.settings.desktop.add-allow": "Añadir app...",
  "windows.settings.desktop.revoke-all": "Quitar todas",
  "windows.settings.desktop.add-ban": "Bloquear app...",
  "windows.settings.desktop.builtin-line":
    "Browxai, Configuración de Windows y los diálogos de seguridad de Windows están siempre bloqueados por seguridad.",
  "windows.settings.desktop.unverified-ban-tag": "Sin verificar en disco",
  "windows.settings.desktop.default-app-title": "App de escritorio predeterminada",
  "windows.settings.desktop.default-app-none": "Ninguna seleccionada",
  "windows.settings.desktop.ax-tree-title": "Leer páginas web dentro de apps",
  "windows.settings.desktop.ax-tree-desc":
    "Permite leer páginas web dentro de las apps seleccionadas que se abren sin preguntar.",
  "windows.settings.desktop.behavior-title": "Comportamiento y límites",
  "windows.settings.desktop.quit-on-close": "Cerrar la app abierta al terminar la sesión",
  "windows.settings.desktop.idle-pause": "Pausa por actividad humana (ms)",
  "windows.settings.desktop.limits-expander": "Límites de velocidad y captura",
  "windows.settings.desktop.max-inputs-sec": "Máximo de entradas por segundo",
  "windows.settings.desktop.max-inputs": "Máximo de entradas por sesión",
  "windows.settings.desktop.max-launches": "Máximo de aperturas por sesión",
  "windows.settings.desktop.max-focus": "Máximo de cambios de foco por sesión",
  "windows.settings.desktop.max-nodes": "Máximo de nodos del árbol",
  "windows.settings.desktop.max-snapshot-ms": "Tiempo máximo de captura (ms)",
  "windows.settings.desktop.seal-title": "Protección de permisos guardados",
  "windows.settings.desktop.seal-summary": "Protección: {strength}, control de acceso: {acl}",
  "windows.settings.desktop.out-of-sync":
    "Las listas guardadas aún no se enviaron en vivo. Reinicia el servicio o espera a que se reconecte para aplicarlas.",
  "windows.settings.desktop.persist-warning":
    "Los ajustes se guardaron, pero Windows no pudo restringir los permisos del archivo después. Revisa el acceso de la carpeta y vuelve a guardar.",
  "windows.settings.desktop.rollback-warning":
    "Windows no pudo proteger el archivo guardado, así que Browxai restauró tu copia de seguridad anterior. Revisa los permisos de la carpeta e inténtalo de nuevo.",
  "windows.settings.approvals.desktop-title": "Apps de Windows fuera de tu lista",
  "windows.settings.approvals.desktop-desc":
    "Pregunta cuando un agente quiere usar una app de Windows que no está configurada para abrir sin preguntar. Al desactivarlo, las apps fuera de esa lista se rechazan sin preguntar.",
  "windows.settings.approvals.desktop-on-risk":
    "Activar esto cambia las apps de Windows no listadas de rechazo automático a una solicitud de aprobación.",
  "windows.settings.approvals.secret-desc":
    "Pregunta antes de rellenar una contraseña guardada en un campo de tu PC o teléfono.",
  "windows.settings.approvals.reverse-badge": "Si está activado, pregunta; si no, rechaza",
  "windows.settings.approvals.standard-badge": "Activado pregunta antes de actuar",
  "windows.settings.advanced.intro":
    "Revisa los valores efectivos en ejecución, gestiona los valores del entorno de inicio e importa o exporta ajustes compartibles.",
  "windows.settings.advanced.meta-title": "Archivo de ajustes y estado de protección",
  "windows.settings.advanced.meta-summary":
    "Estado: {status}, versión: {version}, protección: {strength}, control de acceso: {acl}",
  "windows.settings.advanced.meta-path": "Archivo: {path}",
  "windows.settings.advanced.meta-last-write": "Último guardado: {timestamp}",
  "windows.settings.advanced.meta-unavailable":
    "Los datos efectivos aún no están disponibles. Inicia el servicio de Browxai para revisarlos.",
  "windows.settings.advanced.table-title": "Ajustes efectivos",
  "windows.settings.advanced.filter-placeholder": "Filtrar ajustes efectivos",
  "windows.settings.advanced.override-tag": "Anulado por el entorno de inicio",
  "windows.settings.advanced.ps-unset-hint":
    "PowerShell: {command} (reinicia el servicio en segundo plano de Browxai después)",
  "windows.settings.advanced.machine-env-hint":
    "Esta anulación está definida para todo el equipo. Quítala en Propiedades del sistema, Variables de entorno y luego reinicia el servicio en segundo plano de Browxai.",
  "windows.settings.advanced.adopt": "Adoptar",
  "windows.settings.advanced.adopt-all": "Adoptar todo",
  "windows.settings.advanced.adopt-none":
    "No se encontraron valores adoptables del entorno de inicio.",
  "windows.settings.advanced.adopt-staged.one":
    "Se preparó {count} ajuste del entorno de inicio. Revisa y aplica para guardar.",
  "windows.settings.advanced.adopt-staged.other":
    "Se prepararon {count} ajustes del entorno de inicio. Revisa y aplica para guardar.",
  "windows.settings.advanced.transfer-title": "Importar y exportar",
  "windows.settings.advanced.transfer-desc":
    "La exportación omite secretos, entradas privadas y datos de protección del equipo. La importación rechaza claves no exportables y de solo lectura.",
  "windows.settings.advanced.export-button": "Exportar ajustes...",
  "windows.settings.advanced.import-button": "Importar ajustes...",
  "windows.settings.advanced.export-ok":
    "Ajustes exportados a {file}. Se omitieron {count} entradas privadas.",
  "windows.settings.advanced.import-staged":
    "Ajustes cargados desde {file}. Revisa y aplica para guardar.",
  "windows.settings.advanced.value-set": "definido",
  "windows.settings.advanced.value-not-set": "sin definir",
  "windows.settings.err.seal-locked":
    "El almacén de seguridad de tu equipo está bloqueado. Desbloquea Windows e inténtalo de nuevo.",
  "windows.settings.err.seal-unreadable":
    "Browxai no pudo verificar la protección de permisos guardados. Inicia el servicio en segundo plano, recarga e inténtalo de nuevo.",
  "windows.settings.err.seal-degraded":
    "No se pueden guardar apps para abrir sin preguntar mientras la protección básica de Windows está activa. Comprueba el chip de seguridad de tu equipo e inténtalo de nuevo.",
  "windows.settings.err.seal-needs-reset":
    "La protección de permisos guardados necesita recuperación antes de guardar. Usa Restablecer protección e inténtalo de nuevo.",
  "windows.settings.err.seal-stale":
    "Tus ajustes guardados no coinciden con la protección de seguridad de este equipo. Recarga y vuelve a guardar desde Ajustes.",
  "windows.settings.err.user-presence":
    "Windows no confirmó tu presencia en el aviso de seguridad. Inténtalo de nuevo y completa la verificación.",
  "windows.settings.err.security-chip-unavailable":
    "El chip de seguridad de tu equipo no responde en este momento. Recarga e inténtalo más tarde.",
  "windows.settings.err.file-safety":
    "Browxai rechazó leer o reemplazar el archivo porque los permisos o enlaces de la carpeta no superaron la comprobación de seguridad.",
  "windows.settings.err.import-invalid":
    "Ese archivo no es una exportación válida de ajustes de Browxai. Elige un archivo válido e inténtalo de nuevo.",
  "windows.settings.err.import-restricted":
    "Ese archivo incluye ajustes restringidos o privados que no se pueden importar. Quítalos e inténtalo de nuevo.",
  "windows.settings.err.invalid-value":
    "Uno o más valores no son válidos. Revisa los datos e inténtalo de nuevo.",
  "windows.settings.err.export-failed":
    "No se pudo escribir el archivo exportado. Elige otra carpeta donde puedas escribir e inténtalo de nuevo.",
  "windows.settings.err.file-io":
    "No se pudo leer o guardar el archivo de ajustes ahora mismo. Comprueba el acceso al disco e inténtalo de nuevo.",
  "windows.settings.err.generic":
    "Ocurrió un problema al completar esa acción. Recarga e inténtalo de nuevo.",
  "windows.settings.widen.plugins":
    "Carga paquetes de complementos adicionales en el servicio en segundo plano de Browxai.",
  "windows.settings.widen.storage":
    "Cambia la carpeta de espacio de trabajo o de extensiones que Browxai lee y escribe.",
  "windows.settings.widen.credentials":
    "Cambia cómo Browxai accede a contraseñas guardadas, nombres de secretos o resolutores de captcha.",
  "windows.settings.widen.attach":
    "Permite que Browxai se conecte a una sesión de navegador existente o a un WebView de Android.",
  "windows.settings.widen.phones":
    "Permite que Browxai controle más dispositivos Android, apps, enlaces o límites de entrada más altos.",
  "windows.settings.err.mcp-toml-invalid":
    "El archivo de configuración de Codex tiene una sintaxis no válida o no compatible. Corrígelo antes de conectar Browxai.",
  "windows.settings.err.mcp-launcher-invalid":
    "Browxai rechazó escribir la entrada del cliente porque el programa de Browxai debe ser un ejecutable local verificado.",
  "windows.settings.err.config-path-missing":
    "No se pudo localizar la carpeta de configuración de usuario en este equipo.",
  "windows.settings.err.nothing-to-repair":
    "No hay ninguna restricción guardada de capacidades que necesite reparación en tu archivo de configuración.",
  "windows.settings.err.repair-failed":
    "No se pudo actualizar el archivo de configuración de usuario. Revisa el formato del archivo e inténtalo de nuevo.",
  "windows.settings.err.invalid-url":
    "Introduce una URL válida con el esquema y el servidor requeridos.",
  "windows.settings.err.invalid-number":
    "Introduce un número entero válido dentro del rango admitido.",
  "windows.settings.storage.err-overlap-state":
    "La carpeta de espacio de trabajo no puede coincidir ni superponerse con la carpeta de datos de Browxai. Elige una carpeta separada.",
  "windows.settings.storage.err-overlap-profile":
    "La carpeta de espacio de trabajo no puede ser toda tu carpeta de perfil de usuario ni una carpeta superior. Elige una subcarpeta dedicada.",
  "windows.settings.storage.err-invalid-path":
    "Introduce una ruta de carpeta local absoluta sin accesos directos, comodines ni segmentos relativos.",
  "windows.settings.diagnostics.err-log-missing":
    "La carpeta o el archivo de registros de Browxai aún no existe. Inicia primero el servicio.",
  "windows.settings.diagnostics.err-log-refused":
    "Browxai rechazó abrir esa ubicación de registros porque no superó las comprobaciones de seguridad de carpeta.",
  "windows.settings.diagnostics.err-explorer-failed":
    "No se pudo abrir el Explorador de Windows en la carpeta de registros ahora mismo.",
  "windows.settings.tools.err-invalid-plugin":
    "Introduce un nombre de paquete npm válido en minúsculas, como @scope/plugin o nombre-plugin.",
  "windows.settings.general.err-startup-failed":
    "No se pudo actualizar Iniciar con Windows. Revisa Aplicaciones de inicio en Windows e inténtalo de nuevo.",
  "windows.settings.common.save-now": "Guardar ahora",
  "windows.settings.common.add-placeholder": "Escribe un valor para añadir",
  "windows.settings.common.list-empty": "No hay entradas definidas.",
  "windows.settings.common.default-option": "Predeterminado",
  "windows.settings.common.loading": "Cargando...",
  "windows.settings.overview.intro":
    "Consulta el estado en vivo del servicio en segundo plano de Browxai, el asistente de escritorio, el canal de aprobaciones y los cambios pendientes.",
  "windows.settings.overview.service-label": "Servicio en segundo plano",
  "windows.settings.overview.helper-label": "Asistente de escritorio",
  "windows.settings.overview.channel-label": "Canal de aprobaciones",
  "windows.settings.overview.channel-connected": "Conectado y autenticado",
  "windows.settings.overview.channel-waiting": "Esperando conexión del servicio",
  "windows.settings.overview.channel-off": "Inactivo",
  "windows.settings.overview.pending-label": "Cambios pendientes",
  "windows.settings.overview.pending-none": "Sin cambios sin guardar",
  "windows.settings.overview.version-label": "Versión de la app",
  "windows.settings.overview.quick-actions": "Acciones rápidas",
  "windows.settings.overview.open-health": "Abrir Salud",
  "windows.settings.overview.open-desktop": "Abrir Apps de escritorio",
  "windows.settings.health.intro":
    "Revisa las comprobaciones locales de salud de tu equipo y copia un informe sin datos privados para diagnóstico.",
  "windows.settings.health.all-clear": "Todas las comprobaciones locales de salud están bien.",
  "windows.settings.health.fallback-notice":
    "No se pudieron verificar tus ajustes guardados ahora mismo. Inicia el servicio en segundo plano y actualiza antes de confiar en estas comprobaciones.",
  "windows.settings.health.refresh": "Actualizar comprobaciones",
  "windows.settings.health.copy-report": "Copiar informe con datos ocultos",
  "windows.settings.health.copy-note":
    "Los informes con datos ocultos solo incluyen versiones, estados y códigos de comprobación. No incluyen tokens, rutas, sitios ni nombres de apps.",
  "windows.settings.health.copied": "Informe de salud con datos ocultos copiado al portapapeles.",
  "windows.settings.health.severity-blocking": "Bloqueante",
  "windows.settings.health.severity-attention": "Atención",
  "windows.settings.health.severity-info": "Información",
  "windows.settings.health.fix-open-pane": "Abrir {pane}",
  "windows.settings.health.fix-start-service": "Iniciar servicio",
  "windows.settings.capabilities.intro":
    "Elige qué pueden hacer las herramientas de IA conectadas. Las opciones de acceso amplio y de control humano piden confirmación antes de guardar.",
  "windows.settings.capabilities.tier-default": "Activado por defecto",
  "windows.settings.capabilities.tier-standard": "Acceso estándar",
  "windows.settings.capabilities.tier-high-reach": "Acceso amplio",
  "windows.settings.capabilities.tier-human-gate":
    "Alto impacto: activarlo requiere inicio de sesión",
  "windows.settings.cap.read.title": "Leer páginas web",
  "windows.settings.cap.read.desc":
    "Permite a las herramientas de IA leer texto, estructura y capturas de las páginas abiertas.",
  "windows.settings.cap.navigation.title": "Navegar entre páginas",
  "windows.settings.cap.navigation.desc":
    "Permite a las herramientas de IA abrir direcciones, cambiar de pestaña y avanzar o retroceder.",
  "windows.settings.cap.action.title": "Hacer clic, escribir e interactuar",
  "windows.settings.cap.action.desc":
    "Permite a las herramientas de IA pulsar botones, rellenar formularios, desplazarse y escribir en páginas web.",
  "windows.settings.cap.human.title": "Pedirte ayuda",
  "windows.settings.cap.human.desc":
    "Permite a las herramientas de IA pausar y pedirte que completes un inicio de sesión o paso manual.",
  "windows.settings.cap.eval.title": "Ejecutar código en páginas web",
  "windows.settings.cap.eval.desc":
    "Permite ejecutar JavaScript directamente en páginas abiertas, lo que puede leer o cambiar cualquier contenido de esas páginas.",
  "windows.settings.cap.byob-attach.title": "Conectar con tu navegador",
  "windows.settings.cap.byob-attach.desc":
    "Permite a las herramientas de IA conectarse a un navegador o app que ya tienes abiertos, con tus cookies e inicios de sesión reales.",
  "windows.settings.cap.file-io.title": "Descargar y subir archivos",
  "windows.settings.cap.file-io.desc":
    "Permite guardar descargas y subir archivos desde tu carpeta de espacio de trabajo de Browxai.",
  "windows.settings.cap.network-body.title": "Leer contenido de red",
  "windows.settings.cap.network-body.desc":
    "Permite inspeccionar el contenido completo de solicitudes y respuestas web, que puede incluir datos privados de cuentas.",
  "windows.settings.cap.clipboard.title": "Leer y escribir en el portapapeles",
  "windows.settings.cap.clipboard.desc":
    "Permite a las herramientas de IA copiar texto al portapapeles de Windows y leer lo que contiene.",
  "windows.settings.cap.secrets.title": "Usar valores ocultos en sesión",
  "windows.settings.cap.secrets.desc":
    "Permite mantener los secretos registrados fuera de la salida de herramientas y escribir los valores reales en páginas, pero las capturas de pantalla no se ocultan.",
  "windows.settings.cap.extensions.title": "Cargar extensiones del navegador",
  "windows.settings.cap.extensions.desc":
    "Permite iniciar el navegador con extensiones cargadas desde tu carpeta configurada de extensiones.",
  "windows.settings.cap.stealth.title": "Reducir señales de automatización",
  "windows.settings.cap.stealth.desc":
    "Ajusta las opciones de inicio del navegador para reducir las señales habituales de navegador automatizado.",
  "windows.settings.cap.device-emulation.title": "Simular teléfonos y pantallas",
  "windows.settings.cap.device-emulation.desc":
    "Permite simular tamaños de pantalla móvil, gestos táctiles, ubicación e idioma en el navegador.",
  "windows.settings.cap.diagnostics.title": "Grabar registros de diagnóstico",
  "windows.settings.cap.diagnostics.desc":
    "Permite guardar registros detallados de llamadas y notas en tu espacio de trabajo para diagnóstico.",
  "windows.settings.cap.canvas.title": "Inspeccionar dibujos en lienzo",
  "windows.settings.cap.canvas.desc":
    "Permite capturar y comparar gráficos en elementos canvas de páginas web.",
  "windows.settings.cap.replay.title": "Grabar repeticiones de sesiones",
  "windows.settings.cap.replay.desc":
    "Permite grabar y exportar repeticiones interactivas de sesiones del navegador en tu espacio de trabajo.",
  "windows.settings.cap.native-device.title": "Controlar teléfonos conectados",
  "windows.settings.cap.native-device.desc":
    "Permite abrir apps y enviar toques o texto a teléfonos Android conectados a tu equipo.",
  "windows.settings.cap.native-desktop.title": "Controlar apps de Windows",
  "windows.settings.cap.native-desktop.desc":
    "Permite leer ventanas y enviar acciones reales de ratón o teclado a las apps de escritorio que permitas.",
  "windows.settings.cap.self-approval.title": "Aprobar sus propios avisos de confirmación",
  "windows.settings.cap.self-approval.desc":
    "Permite al agente aprobar los avisos de confirmación que detienen sus propias acciones sin esperar tu respuesta.",
  "windows.settings.cap.human-gate-override.title": "Anular políticas de permisos y selectores",
  "windows.settings.cap.human-gate-override.desc":
    "Permite al agente configurar políticas de permisos, selector de archivos y notificaciones para permitir sin preguntarte.",
  "windows.settings.capabilities.repair-title":
    "Lista guardada de capacidades en configuración de usuario",
  "windows.settings.capabilities.repair-desc":
    "Una lista guardada anterior en tu configuración de usuario puede restringir tus capacidades guardadas arriba. Puedes añadir las faltantes desde tus ajustes guardados o quitar la lista guardada.",
  "windows.settings.capabilities.repair-add-missing": "Añadir capacidades faltantes",
  "windows.settings.capabilities.repair-remove-list": "Quitar lista guardada",
  "windows.settings.capabilities.repair-status-none":
    "Ninguna lista guardada de usuario está restringiendo tus ajustes.",
  "windows.settings.capabilities.repair-status-present":
    "La configuración guardada de usuario incluye actualmente {count} capacidades.",
  "windows.settings.capabilities.repair-status-project":
    "También existe una lista de capacidades de proyecto que tiene prioridad para ese proyecto.",
  "windows.settings.capabilities.repair-done":
    "Se actualizó la lista guardada de capacidades en la configuración de usuario.",
  "windows.settings.capabilities.repair-confirm-add-title":
    "¿Añadir capacidades faltantes a tu configuración de usuario?",
  "windows.settings.capabilities.repair-confirm-add-body":
    "Browxai actualizará user.capabilities en {path} para incluir: {items}. Cada servidor que lea ese archivo lo aplicará al volver a iniciarse.",
  "windows.settings.capabilities.repair-confirm-remove-title":
    "¿Quitar la lista guardada de capacidades?",
  "windows.settings.capabilities.repair-confirm-remove-body":
    "Browxai quitará user.capabilities de {path}, lo que restaura: {items}. Cada servidor que lea ese archivo lo aplicará al volver a iniciarse.",
  "windows.settings.capabilities.repair-confirm-remove-empty-body":
    "Browxai quitará user.capabilities de {path}. Cada servidor que lea ese archivo lo aplicará al volver a iniciarse.",
  "windows.settings.capabilities.repair-confirm-auth-note":
    "Como esto restaura una opción de control de aprobación, Windows Hello o tu contraseña de Windows confirmarán este cambio.",
  "windows.settings.capabilities.repair-confirm-button": "Actualizar configuración",
  "windows.settings.capabilities.repair-auth-reason":
    "actualizar los ajustes guardados de capacidades de Browxai",
  "windows.settings.browser.intro":
    "Configura el motor del navegador, canales, opciones de aislamiento, selectores y valores predeterminados por sesión.",
  "windows.settings.browser.core-section": "Motor y opciones de inicio",
  "windows.settings.browser.security-section": "Aislamiento y seguridad del navegador",
  "windows.settings.browser.engine-chromium": "Chromium",
  "windows.settings.browser.engine-firefox": "Firefox",
  "windows.settings.browser.engine-webkit": "WebKit",
  "windows.settings.browser.engine-electron": "App Electron",
  "windows.settings.browser.ff-channel-moz": "Mozilla Firefox",
  "windows.settings.browser.sandbox-auto": "Automático (recomendado)",
  "windows.settings.browser.sandbox-on": "Siempre activado",
  "windows.settings.browser.sandbox-off": "Desactivado (no recomendado)",
  "windows.settings.browser.sandbox-warning":
    "Desactivar el aislamiento de procesos del navegador quita la protección del sistema para páginas web y requiere confirmación con Windows Hello o tu contraseña.",
  "windows.settings.browser.web-security-warning":
    "Desactivar la seguridad web quita las protecciones de mismo origen del navegador y requiere confirmación con Windows Hello o tu contraseña.",
  "windows.settings.browser.test-attrs-desc":
    "Nombres de atributos HTML (como data-testid) preferidos para localizar elementos en páginas.",
  "windows.settings.browser.overlays-desc":
    "Selectores CSS de avisos de cookies o capas flotantes para ocultar durante las capturas.",
  "windows.settings.browser.session-section":
    "Valores predeterminados de sesión (se guardan al instante)",
  "windows.settings.browser.session-note":
    "Se guardan de inmediato para la siguiente sesión del navegador, por separado de los ajustes del servicio arriba. No hace falta reiniciar el servicio.",
  "windows.settings.browser.viewport-width": "Ancho predeterminado de ventana visible (px)",
  "windows.settings.browser.viewport-height": "Alto predeterminado de ventana visible (px)",
  "windows.settings.browser.session-saved":
    "Valor predeterminado de sesión guardado. Se aplica en la siguiente sesión del navegador.",
  "windows.settings.attach.intro":
    "Configura la conexión a una ventana de navegador existente, la reutilización de conexiones y los destinos Android WebView.",
  "windows.settings.attach.cdp-section": "Punto de conexión del navegador",
  "windows.settings.attach.pool-section": "Reutilización de conexiones y tiempos límite",
  "windows.settings.attach.android-section": "Destinos de conexión en Android",
  "windows.settings.attach.claim-risk":
    "Usar pestañas ya abiertas permite a los agentes de IA interactuar con páginas que ya tienes abiertas en ese navegador.",
  "windows.settings.phones.intro":
    "Configura la automatización de dispositivos móviles y los límites de seguridad por sesión.",
  "windows.settings.phones.ios-title": "iPhone y simuladores iOS (solo macOS)",
  "windows.settings.phones.ios-macos-only":
    "La automatización de iPhone y simuladores iOS requiere macOS y Xcode, por lo que las opciones de iOS no están disponibles en Windows.",
  "windows.settings.phones.android-title": "Dispositivos Android (USB o depuración inalámbrica)",
  "windows.settings.phones.android-risk":
    "Añadir dispositivos Android, apps o esquemas de enlace amplía lo que los agentes de IA pueden controlar en teléfonos conectados.",
  "windows.settings.phones.android-allowlist-desc":
    "Números de serie de teléfonos Android físicos permitidos para sesiones de automatización.",
  "windows.settings.phones.android-apps-desc":
    "Nombres de paquete de apps de Android que los agentes de IA pueden abrir o controlar.",
  "windows.settings.phones.android-schemes-desc":
    "Esquemas de enlaces profundos que los agentes de IA pueden abrir en dispositivos Android conectados.",
  "windows.settings.phones.limits-expander": "Límites de seguridad por sesión en Android",
  "windows.settings.credentials.intro":
    "Configura gestores de contraseñas, asignaciones de sitios, resolutores de captcha y nombres de secretos guardados.",
  "windows.settings.credentials.vault-section": "Gestor de contraseñas y sitios",
  "windows.settings.credentials.binaries-section": "Rutas de comandos del proveedor",
  "windows.settings.credentials.captcha-section": "Resolutor de captcha",
  "windows.settings.credentials.secrets-section": "Estado de secretos guardados",
  "windows.settings.credentials.secrets-presence-note":
    "Muestra si tus códigos de autenticación y tu clave de captcha están definidos o sin definir. Los valores secretos nunca se muestran ni se editan aquí.",
  "windows.settings.credentials.native-names-desc":
    "Nombres de secretos guardados que Browxai puede escribir en campos de contraseña cuando se solicite.",
  "windows.settings.credentials.origins-hint":
    "Una entrada por línea como cuenta=https://example.com (separa varios orígenes con espacios).",
  "windows.settings.credentials.origins-placeholder": "cuenta=https://example.com",
  "windows.settings.credentials.masked-risk":
    "Desactivar la entrada oculta permite escribir secretos guardados en campos de texto normales.",
  "windows.settings.credentials.provider-risk":
    "Cambiar el gestor de contraseñas o el resolutor de captcha concede acceso a herramientas externas de credenciales.",
  "windows.settings.credentials.provider-none": "Ninguno",
  "windows.settings.credentials.provider-oathtool": "Oathtool (códigos TOTP)",
  "windows.settings.credentials.provider-1password": "1Password CLI",
  "windows.settings.credentials.provider-bitwarden": "Bitwarden CLI",
  "windows.settings.credentials.provider-lastpass": "LastPass CLI",
  "windows.settings.credentials.captcha-2captcha": "2Captcha",
  "windows.settings.credentials.captcha-capmonster": "CapMonster",
  "windows.settings.credentials.value-unknown": "desconocido (inicia el servicio para comprobar)",
  "windows.settings.credentials.status-format": "{name}: {status}",
  "windows.settings.storage.intro":
    "Elige dónde guarda Browxai los archivos del espacio de trabajo, perfiles de navegador predeterminados y extensiones.",
  "windows.settings.storage.workspace-risk":
    "Cambiar la carpeta de espacio de trabajo cambia qué carpeta local pueden leer y escribir los agentes de IA.",
  "windows.settings.storage.workspace-hint":
    "Debe ser una carpeta local dedicada que no se superponga con los datos de Browxai ni con toda tu carpeta de perfil de usuario.",
  "windows.settings.storage.extensions-risk":
    "Cambiar la carpeta de extensiones carga extensiones del navegador desde otra carpeta local.",
  "windows.settings.storage.profile-hint":
    "Nombre de perfil o ruta absoluta opcional a una carpeta dedicada de perfil de navegador.",
  "windows.settings.storage.err-setting-failed": "{setting}: {reason}",
  "windows.settings.diagnostics.intro":
    "Gestiona la retención de registros y abre la carpeta local de registros de Browxai en el Explorador de Windows.",
  "windows.settings.diagnostics.retention-hint":
    "Días para conservar los registros de diagnóstico, de 0 a 3650 (predeterminado 30; 0 desactiva la limpieza automática).",
  "windows.settings.diagnostics.log-section": "Registros del servicio en segundo plano",
  "windows.settings.diagnostics.log-path-label": "Ubicación de registros: {path}",
  "windows.settings.diagnostics.open-explorer": "Abrir en el Explorador",
  "windows.settings.diagnostics.open-explorer-help":
    "Abre el Explorador de Windows en la carpeta local verificada de registros de Browxai sin ejecutar archivos.",
  "windows.settings.diagnostics.explorer-opened":
    "Se abrieron los registros de Browxai en el Explorador de Windows.",
  "windows.settings.tools.intro":
    "Controla qué herramientas MCP se muestran, el modo de extracción estricta y los complementos npm habilitados.",
  "windows.settings.tools.profile-section": "Exposición de herramientas y extracción",
  "windows.settings.tools.list-all": "Todas las herramientas",
  "windows.settings.tools.list-enabled": "Solo capacidades activadas",
  "windows.settings.tools.profile-full": "Conjunto completo de herramientas",
  "windows.settings.tools.profile-core": "Solo herramientas básicas",
  "windows.settings.tools.profile-agy-compact": "Perfil compacto de Antigravity",
  "windows.settings.tools.plugins-section": "Complementos (nombres de paquetes npm)",
  "windows.settings.tools.plugins-hint":
    "Cada entrada debe ser un nombre de paquete npm, como @scope/plugin o nombre-plugin.",
  "windows.settings.tools.plugins-risk":
    "Añadir complementos carga paquetes npm de terceros en el servicio de Browxai y requiere confirmación con Windows Hello o tu contraseña.",
  "windows.settings.tools.plugins-info-title": "Notas del espacio de trabajo y entorno",
  "windows.settings.tools.plugins-json-readable":
    "Se detectó un archivo plugins.json en el espacio de trabajo con {count} entradas configuradas (solo información).",
  "windows.settings.tools.plugins-json-unreadable":
    "Se detectó un archivo plugins.json en el espacio de trabajo, pero no se pudo leer.",
  "windows.settings.tools.plugins-env-note": "Heredados del entorno de inicio: {items}",
  "windows.settings.mcp.intro":
    "Conecta o quita el puente local de Browxai en tus clientes de IA en Windows. Aquí solo se muestran el estado de conexión, la ruta del archivo de configuración y el perfil recomendado.",
  "windows.settings.mcp.refresh": "Actualizar clientes",
  "windows.settings.mcp.empty": "No se detectaron clientes de IA compatibles en este equipo.",
  "windows.settings.mcp.connect": "Conectar",
  "windows.settings.mcp.update": "Actualizar puente",
  "windows.settings.mcp.remove": "Quitar",
  "windows.settings.mcp.status-connected": "Conectado",
  "windows.settings.mcp.status-not-connected": "Sin conectar",
  "windows.settings.mcp.status-not-installed": "Cliente no detectado",
  "windows.settings.mcp.status-own-server": "Usa servidor independiente (se recomienda actualizar)",
  "windows.settings.mcp.status-different-path": "Apunta a otra ruta de Browxai",
  "windows.settings.mcp.status-disabled": "Desactivado en la configuración del cliente",
  "windows.settings.mcp.status-unreadable": "Archivo de configuración ilegible o dañado",
  "windows.settings.mcp.profile-tip": "Perfil de herramientas recomendado: {profile}",
  "windows.settings.mcp.action-updated": "Se actualizó la configuración de {client}.",
  "windows.settings.mcp.action-removed": "Se quitó Browxai de {client}.",
  "windows.settings.mcp.action-updated-refresh-failed":
    "Se actualizó la configuración de {client}, pero no se pudo actualizar la lista de estados ahora mismo. Pulsa Actualizar clientes para comprobarlo.",
  "windows.settings.mcp.action-removed-refresh-failed":
    "Se quitó Browxai de {client}, pero no se pudo actualizar la lista de estados ahora mismo. Pulsa Actualizar clientes para comprobarlo.",
  "windows.settings.mcp.action-no-change": "No hicieron falta cambios para {client}.",
  "windows.settings.mcp.config-path": "Archivo de configuración: {path}",
  "windows.settings.general.intro":
    "Gestiona el inicio con Windows, el idioma de la interfaz y el estado de la app.",
  "windows.settings.general.startup-title": "Iniciar con Windows",
  "windows.settings.general.startup-desc":
    "Inicia Browxai automáticamente cuando entras en tu cuenta de Windows.",
  "windows.settings.general.startup-readonly-note":
    "Este ajuste controla el inicio con Windows directamente y sigue disponible incluso cuando la configuración de Browxai está en modo de solo lectura.",
  "windows.settings.general.startup-consent-title": "¿Activar Iniciar con Windows?",
  "windows.settings.general.startup-consent-body":
    "Como esta es una copia independiente, Browxai registrará una tarea de inicio de sesión de usuario estándar en el Programador de tareas para tu cuenta. Puedes quitarla aquí en cualquier momento sin permisos de administrador.",
  "windows.settings.general.startup-consent-confirm": "Confirmar y activar",
  "windows.settings.general.startup-open-windows": "Abrir Aplicaciones de inicio en Windows",
  "windows.settings.general.language-title": "Idioma de la interfaz",
  "windows.settings.general.language-desc":
    "Cambia de inmediato el idioma de Ajustes de Browxai para esta sesión.",
  "windows.settings.general.language-en": "Inglés (English)",
  "windows.settings.general.language-es": "Español",
  "windows.settings.general.setup-title": "Configurar de nuevo",
  "windows.settings.general.setup-desc":
    "Repasa la configuración guiada de Browxai para revisar el servicio, las herramientas de IA, las capacidades y la herramienta de línea de comandos.",
  "windows.settings.general.setup-button": "Configurar de nuevo",
  "windows.settings.general.command-title": "Herramienta de línea de comandos",
  "windows.settings.general.command-desc":
    "Gestiona el comando browxai para nuevas ventanas de terminal.",
  "windows.settings.general.updates-title": "Actualizaciones",
  "windows.settings.general.updates-desc":
    "Las instalaciones de Microsoft Store se actualizan automáticamente desde la Store. Las copias independientes mantienen la versión que instalaste.",
  "windows.settings.title.capabilities-enabled": "Capacidades",
  "windows.settings.title.approvals-confirm-required": "Comprobaciones de confirmación",
  "windows.settings.title.sites-allowed-origins": "Sitios permitidos",
  "windows.settings.title.sites-blocked-origins": "Sitios bloqueados",
  "windows.settings.title.sites-extra-schemes": "Esquemas de URL adicionales",
  "windows.settings.title.browser-disable-web-security": "Desactivar seguridad web",
  "windows.settings.title.browser-chromium-sandbox": "Entorno aislado de Chromium",
  "windows.settings.title.tools-plugins": "Complementos activados",
  "windows.settings.title.advanced-config-readonly": "Modo de configuración de solo lectura",
  "windows.settings.title.browser-engine": "Motor de navegador predeterminado",
  "windows.settings.title.browser-channel": "Canal de Chromium",
  "windows.settings.title.browser-firefox-channel": "Canal de Firefox",
  "windows.settings.title.browser-headless": "Sesiones de navegador sin interfaz",
  "windows.settings.title.browser-automation-switch": "Restaurar indicador de automatización",
  "windows.settings.title.browser-test-attributes": "Atributos de ID de prueba",
  "windows.settings.title.browser-hide-overlay-selectors": "Ocultar selectores superpuestos",
  "windows.settings.title.browser-action-timeout-ms": "Tiempo de espera de acción (ms)",
  "windows.settings.title.browser-default-device": "Dispositivo predefinido",
  "windows.settings.title.browser-default-viewport": "Área visible predeterminada",
  "windows.settings.title.tools-extract-strict": "Claves estrictas de extracción",
  "windows.settings.title.tools-tool-list": "Modo de lista de herramientas",
  "windows.settings.title.tools-tool-profile": "Perfil de herramientas",
  "windows.settings.title.storage-workspace": "Carpeta del espacio de trabajo",
  "windows.settings.title.storage-default-profile": "Carpeta de perfil del navegador",
  "windows.settings.title.storage-extensions-dir": "Carpeta de extensiones adicionales",
  "windows.settings.title.diagnostics-retention-days": "Retención de diagnósticos (días)",
  "windows.settings.title.attach-cdp-endpoint": "Punto de conexión del navegador local",
  "windows.settings.title.attach-claim-existing": "Reclamar pestañas existentes al conectar",
  "windows.settings.title.attach-pool-max": "Límite del grupo de conexión",
  "windows.settings.title.attach-lease-ttl-ms": "Tiempo de concesión de conexión (ms)",
  "windows.settings.title.desktop-apps": "Apps que se abren sin preguntar",
  "windows.settings.title.desktop-permaban": "Apps de escritorio bloqueadas",
  "windows.settings.title.desktop-default-app": "App de escritorio predeterminada",
  "windows.settings.title.desktop-ax-tree-apps": "Leer páginas web dentro de apps de escritorio",
  "windows.settings.title.desktop-ax-enhanced-apps": "Apps con modo de accesibilidad mejorado",
  "windows.settings.title.desktop-quit-on-close": "Cerrar app abierta al finalizar",
  "windows.settings.title.desktop-human-idle-ms": "Pausa por actividad humana (ms)",
  "windows.settings.title.desktop-max-inputs-per-second":
    "Máximo de entradas de escritorio por segundo",
  "windows.settings.title.desktop-max-inputs": "Máximo de entradas de escritorio por sesión",
  "windows.settings.title.desktop-max-launches": "Máximo de aperturas de escritorio por sesión",
  "windows.settings.title.desktop-max-focus": "Máximo de cambios de foco por sesión",
  "windows.settings.title.desktop-max-nodes": "Máximo de nodos del árbol de escritorio",
  "windows.settings.title.desktop-max-snapshot-ms": "Tiempo límite de captura de escritorio (ms)",
  "windows.settings.title.phones-ios-target": "Modo de destino iOS",
  "windows.settings.title.phones-ios-device": "Dispositivo iOS",
  "windows.settings.title.phones-ios-app-id": "ID de app iOS",
  "windows.settings.title.phones-ios-app-path": "Ruta de app iOS",
  "windows.settings.title.phones-ios-wda-url": "URL de WebDriverAgent iOS",
  "windows.settings.title.phones-ios-device-allowlist": "Dispositivos iOS permitidos",
  "windows.settings.title.phones-ios-device-apps": "Apps de dispositivo iOS permitidas",
  "windows.settings.title.phones-ios-device-url-schemes":
    "Esquemas de enlace profundo iOS permitidos",
  "windows.settings.title.phones-ios-device-max-installs": "Máximo de instalaciones iOS por sesión",
  "windows.settings.title.phones-ios-device-max-launches": "Máximo de aperturas iOS por sesión",
  "windows.settings.title.phones-ios-device-max-deep-links":
    "Máximo de enlaces profundos iOS por sesión",
  "windows.settings.title.phones-ios-device-max-inputs": "Máximo de entradas iOS por sesión",
  "windows.settings.title.phones-ios-device-max-inputs-per-second":
    "Máximo de entradas iOS por segundo",
  "windows.settings.title.phones-android-app-serial": "Número de serie del dispositivo Android",
  "windows.settings.title.attach-android-serial": "Número de serie de conexión Chrome Android",
  "windows.settings.title.phones-android-device-allowlist": "Dispositivos Android permitidos",
  "windows.settings.title.phones-android-device-apps": "Apps de dispositivo Android permitidas",
  "windows.settings.title.phones-android-app-id": "Paquete de app Android",
  "windows.settings.title.phones-android-device-url-schemes":
    "Esquemas de enlace profundo Android permitidos",
  "windows.settings.title.phones-android-device-max-installs":
    "Máximo de instalaciones Android por sesión",
  "windows.settings.title.phones-android-device-max-launches":
    "Máximo de aperturas Android por sesión",
  "windows.settings.title.phones-android-device-max-deep-links":
    "Máximo de enlaces profundos Android por sesión",
  "windows.settings.title.phones-android-device-max-inputs":
    "Máximo de entradas Android por sesión",
  "windows.settings.title.phones-android-device-max-inputs-per-second":
    "Máximo de entradas Android por segundo",
  "windows.settings.title.attach-android-webview-app": "Paquete WebView de Android",
  "windows.settings.title.attach-android-target-id": "ID de destino Android",
  "windows.settings.title.attach-android-target-url": "URL de destino Android",
  "windows.settings.title.credentials-require-masked-input": "Exigir entrada de contraseña oculta",
  "windows.settings.title.credentials-provider": "Proveedor del gestor de contraseñas",
  "windows.settings.title.credentials-origins": "Sitios de cuentas de credenciales",
  "windows.settings.title.credentials-oathtool-bin": "Ruta del comando oathtool",
  "windows.settings.title.credentials-one-password-bin": "Ruta del comando 1Password",
  "windows.settings.title.credentials-bitwarden-bin": "Ruta del comando Bitwarden",
  "windows.settings.title.credentials-lastpass-bin": "Ruta del comando LastPass",
  "windows.settings.title.credentials-captcha-provider": "Proveedor de captcha",
  "windows.settings.title.credentials-captcha-api-base": "URL base de la API de captcha",
  "windows.settings.title.credentials-captcha-poll-ms": "Intervalo de consulta de captcha (ms)",
  "windows.settings.title.credentials-captcha-timeout-ms": "Tiempo límite de captcha (ms)",
  "windows.settings.title.credentials-native-secret-names": "Nombres de secretos guardados",
  "windows.settings.title.credentials-oathtool-seeds": "Códigos de oathtool",
  "windows.settings.title.credentials-captcha-api-key": "Clave de API de captcha",
  "windows.settings.title.launcher-socket": "Socket del servicio en segundo plano",
  "windows.settings.title.launcher-operator-socket": "Socket del canal de aprobación",
  "windows.settings.title.launcher-operator-token": "Secreto del canal de aprobación",
  "windows.settings.title.trust-desktop-helper-socket":
    "Anulación de socket del ayudante de escritorio",
  "windows.settings.title.trust-desktop-helper-path":
    "Anulación de programa del ayudante de escritorio",
  "windows.settings.title.trust-desktop-helper-dir":
    "Anulación de carpeta del ayudante de escritorio",
  "windows.settings.title.trust-desktop-helper-pipe":
    "Anulación de canalización del ayudante de escritorio",
  "windows.settings.title.trust-desktop-helper-allow-unsigned-peer":
    "Permitir conexión de ayudante de escritorio sin firma",
  "windows.settings.title.trust-android-pinch-dex-path":
    "Anulación del paquete ayudante de Android",

  // Asistente inicial de Windows (es-ES, tuteo)
  "windows.wizard.window-title-review": "Configurar de nuevo",
  "windows.wizard.load-error.title": "No se pudo comprobar Browxai",
  "windows.wizard.load-error.body":
    "Browxai no pudo leer el estado actual de la configuración. Inténtalo de nuevo o cierra esta ventana y ábrela otra vez desde la bandeja.",
  "windows.wizard.load-error.retry": "Intentar de nuevo",
  "windows.wizard.write-error":
    "No se pudo guardar tu progreso de configuración. No se avanzó. Inténtalo de nuevo.",
  "windows.wizard.write-retry": "Reintentar",
  "windows.wizard.record.corrupt-notice":
    "No se pudo leer tu archivo de configuración guardado. Al continuar se guardará una copia de seguridad y se reparará.",
  "windows.wizard.record.newer-version-notice":
    "Tu archivo de configuración fue guardado por una versión más nueva de Browxai y no se sobrescribirá.",
  "windows.wizard.welcome.summary":
    "Browxai permite a tus herramientas de IA usar un navegador y, con tu permiso, las apps de este PC con Windows.",
  "windows.wizard.welcome.updates-title": "Actualizaciones",
  "windows.wizard.welcome.updates-note":
    "Las instalaciones de Microsoft Store reciben actualizaciones automáticamente. Las copias independientes mantienen la versión que instalaste.",
  "windows.wizard.service.startup-note":
    "Opcional: activa Iniciar al entrar en Windows para que Browxai esté listo al abrir tu sesión.",
  "windows.wizard.service.next-disabled-hint":
    "Inicia el servicio en segundo plano para continuar o elige Omitir por ahora.",
  "windows.wizard.clients.intro":
    "Conecta Browxai a una herramienta de IA instalada en este PC. Nada cambia hasta que eliges Conectar.",
  "windows.wizard.clients.status-not-found": "No encontrada",
  "windows.wizard.clients.terminal-fallback-title": "Conectar desde un terminal",
  "windows.wizard.clients.terminal-fallback-body":
    "Si tu herramienta de IA no aparece detectada aquí, instálala primero o ejecuta este comando una vez en PowerShell:",
  "windows.wizard.clients.disabled-readonly":
    "Conectar está desactivado porque la configuración de Browxai está en modo de solo lectura.",
  "windows.wizard.clients.disabled-no-launcher":
    "Conectar no está disponible porque no se encontró el lanzador integrado de browxai en esta copia de Browxai.",
  "windows.wizard.consent.desktop-subtitle":
    "Permite que los agentes pidan leer y controlar las apps de Windows que autorices. Para activarlo, te pediremos Windows Hello o tu contraseña de Windows.",
  "windows.wizard.consent.applies-on-continue": "Tu elección se aplica cuando eliges Continuar.",
  "windows.wizard.consent.approvals-line-2":
    "Algunas respuestas y ajustes te pedirán Windows Hello o tu contraseña de Windows.",
  "windows.wizard.consent.confirm-on-body":
    "Los agentes conectados a Browxai podrán pedir leer o controlar las apps de Windows que autorices. Browxai siempre te preguntará antes de abrir una app.",
  "windows.wizard.consent.auth-reason":
    "confirmar la activación de apps de escritorio en Windows para Browxai",
  "windows.wizard.example.sample-app": "Bloc de notas",
  "windows.wizard.example.sample-session": "Asistente de ejemplo",
  "windows.wizard.example.sample-summary": "Abrir el Bloc de notas para leer tu lista de reunión",
  "windows.wizard.example.title": "¿Dejar que la IA abra {appName}?",
  "windows.wizard.example.identity": "notepad.exe (Firmado por Example Publisher)",
  "windows.wizard.example.body":
    "Solicitado por {session}: {summary}. En una solicitud real, Windows Hello o tu contraseña de Windows confirman Permitir.",
  "windows.wizard.example.feedback-allow":
    "Solo ejemplo: pulsaste Permitir. No se aprobó ninguna solicitud ni se guardó nada.",
  "windows.wizard.example.feedback-deny":
    "Solo ejemplo: pulsaste Rechazar. No se envió ninguna solicitud ni se guardó nada.",
  "windows.wizard.command.headline": "Usa browxai en PowerShell o Símbolo del sistema",
  "windows.wizard.command.status-alias":
    "browxai está listo para ejecutarse en nuevas ventanas de terminal.",
  "windows.wizard.command.status-user-bin":
    "browxai está listo para ejecutarse en nuevas ventanas de terminal desde tu carpeta personal de Browxai.",
  "windows.wizard.command.needs-repair":
    "El comando browxai necesita reparación porque apunta a una copia anterior de Browxai.",
  "windows.wizard.command.can-install":
    "Añade el comando browxai en tu carpeta personal de Browxai para que esté disponible en nuevas ventanas de terminal.",
  "windows.wizard.command.installed":
    "Se instaló browxai en tu carpeta personal de Browxai. Abre una nueva ventana de terminal para usarlo.",
  "windows.wizard.command.repaired":
    "Se reparó el comando browxai para esta copia de Browxai. Abre una nueva ventana de terminal para usarlo.",
  "windows.wizard.command.removed":
    "Se quitó el comando browxai de tu carpeta personal de Browxai.",
  "windows.wizard.command.remove-failed":
    "No se pudo quitar el comando browxai en este momento. Inténtalo de nuevo.",
  "windows.wizard.command.action-repair": "Reparar",
  "windows.wizard.command.action-remove": "Quitar",
  "windows.wizard.command.unavailable":
    "No se encontró el lanzador integrado de browxai en esta copia de Browxai. Reinstala Browxai o revisa tu carpeta de instalación e inténtalo de nuevo.",
  "windows.wizard.command.shadowed-summary":
    "Otro comando browxai ya tiene prioridad en tu terminal, así que Browxai no lo modificó.",
  "windows.wizard.command.rollback-incomplete":
    "No se pudo terminar de actualizar tu lista de comandos de terminal y Browxai no pudo limpiar el archivo del comando. Puede quedar un archivo del comando browxai en tu carpeta personal de Browxai.",
  "windows.wizard.command.remove-partial":
    "Se quitó Browxai de tu lista de comandos de terminal, pero no se pudo borrar el archivo del comando en tu carpeta personal de Browxai. Intenta quitarlo de nuevo.",
  "windows.wizard.command.machine-path-unreadable":
    "No se pudo leer la lista de comandos del sistema, así que Browxai no pudo comprobar si otro comando browxai tiene prioridad.",
  "windows.wizard.command.path-length-warning":
    "Se instaló browxai, pero tu lista combinada de comandos supera los 2048 caracteres. Algunas herramientas antiguas podrían no encontrar los comandos del final.",
  "windows.wizard.command.path-too-long":
    "No se pudo añadir browxai porque tu lista combinada de comandos superaría el límite de 32 767 caracteres de Windows.",

  // updates.*: the Settings pane's Updates section (the check, its notes and its messages).
  "updates.check-button": "Buscar actualizaciones...",
  "updates.open-release-page": "Abrir página de la versión",
  "updates.hint.available": "Actualización disponible: {version}",
  "updates.auto-check.title": "Buscar actualizaciones automáticamente",
  "updates.auto-check.on-detail":
    "Browxai consulta a GitHub una vez al día si existe una versión más reciente. No envía nada sobre ti. Una versión nueva aparece un día después de publicarse, o al instante si pulsas Buscar actualizaciones...",
  "updates.auto-check.off-detail":
    "Browxai no hace ninguna petición de actualización hasta que pulses Buscar actualizaciones...",
  "updates.auto-check.locked-detail":
    "Arregla o elimina el archivo de estado de actualizaciones para cambiar esto.",
  "updates.auto-install.title": "Instalar actualizaciones automáticamente",
  "updates.auto-install.detail":
    "Todavía no está disponible. Esta versión de Browxai puede buscar actualizaciones, pero no instalarlas.",
  "updates.available.detail":
    "Esta versión de Browxai todavía no puede instalar actualizaciones. Descarga la versión {version} desde la página de la versión y sustituye Browxai en Aplicaciones.",
  "updates.available.detail-url":
    "Esta versión de Browxai todavía no puede instalar actualizaciones. Descarga la versión {version} desde {url} y sustituye Browxai en Aplicaciones.",
  "updates.available.released": "Publicada el {date}.",
  "updates.status.checking": "Buscando actualizaciones...",
  "updates.status.available": "Browxai {version} está disponible.",
  "updates.status.downloading": "Descargando {version}...",
  "updates.status.verifying": "Verificando {version}...",
  "updates.status.ready": "{version} está lista para instalar.",
  "updates.status.installing": "Instalando {version}...",
  "updates.last-checked": "Última comprobación: {time}.",
  "updates.status.up-to-date": "Browxai {version} está al día.",
  "updates.status.stale-available":
    "No se ha comprobado desde que Browxai se abrió. La última comprobación ({time}) encontró una versión más reciente.",
  "updates.status.last-failed": "La última comprobación ({time}) no obtuvo respuesta.",
  "updates.status.state-problem":
    "La búsqueda automática está desactivada porque no se pudo usar el archivo de estado de actualizaciones.",
  "updates.status.auto-off": "La búsqueda automática está desactivada. Aún no se ha comprobado.",
  "updates.status.not-checked": "Aún no se ha comprobado. Browxai busca una vez al día.",
  "updates.status.already-ran":
    "Ya se ejecutó en este Mac una versión más reciente que la {version}, así que Browxai no la ofrece otra vez.",
  "updates.status.rate-limited-until":
    "GitHub pidió a Browxai que espere. La próxima comprobación puede hacerse después de {time}.",
  "updates.status.rate-limited": "GitHub pidió a Browxai que espere.",
  "updates.failure.unreachable": "No se pudo conectar con GitHub.",
  "updates.failure.tls": "Se rechazó la conexión segura con GitHub.",
  "updates.failure.redirect": "GitHub envió a Browxai a una dirección que no acepta.",
  "updates.failure.too-large": "La respuesta de GitHub era más grande de lo que Browxai acepta.",
  "updates.failure.sign-in": "GitHub pidió iniciar sesión, algo que Browxai no hace.",
  "updates.failure.mismatch": "La respuesta de GitHub no coincidía con la petición.",
  "updates.failure.server": "GitHub tuvo un problema y no pudo responder.",
  "updates.failure.not-found": "GitHub no encontró la última versión.",
  "updates.failure.refused": "GitHub rechazó la petición.",
  "updates.failure.unexpected": "GitHub dio una respuesta que Browxai no entiende.",
  "updates.failure.network": "Un error de red detuvo la comprobación.",
  "updates.failure.own-version": "Browxai no pudo leer la versión de esta copia.",
  "updates.failure.own-mac": "Browxai no pudo saber qué tipo de Mac es este.",
  "updates.failure.no-download":
    "Se publicó una versión más reciente de Browxai, pero no tiene una descarga para este Mac que Browxai acepte.",
  "updates.failure.unreadable": "No se pudo leer la respuesta de GitHub sobre la última versión.",
  "updates.failure.generic": "La comprobación de actualizaciones no terminó.",
  "updates.advice.connection": "Revisa tu conexión a internet y vuelve a intentarlo.",
  "updates.advice.secure":
    "Revisa cualquier VPN o proxy y la fecha y hora de tu Mac, y vuelve a intentarlo.",
  "updates.advice.retry": "Vuelve a intentarlo en unos minutos.",
  "updates.advice.release-page":
    "Abre la página de la versión para buscar una versión más reciente por tu cuenta.",
  "updates.advice.check-again": "Pulsa Buscar actualizaciones... para ver cómo está ahora.",
  "updates.refusal.busy": "Ya hay una comprobación en curso.",
  "updates.refusal.too-soon":
    "Browxai comprobó hace menos de un minuto. Vuelve a intentarlo después de {time}.",
  "updates.refusal.rate-limited":
    "GitHub pidió a Browxai que espere. Vuelve a intentarlo después de {time}.",
  "updates.toggle.on": "La búsqueda automática de actualizaciones está activada.",
  "updates.toggle.off":
    "La búsqueda automática de actualizaciones está desactivada. Browxai no hace ninguna petición de actualización hasta que busques a mano.",
  "updates.notes.empty": "Esta versión no tiene notas.",
  "updates.notes.unreadable": "Browxai no puede mostrar estas notas.",
  "updates.notes.truncated": "Browxai acortó estas notas.",
  "updates.notes.full-hint": "La página de la versión las tiene todas.",
  "updates.notes.accessibility": "Notas de la versión de Browxai {version}",
  "updates.months": "ene,feb,mar,abr,may,jun,jul,ago,sep,oct,nov,dic",

  "prompt.human.control.region": "Aviso de Browxai",
  "prompt.human.control.brand": "De Browxai. Solo tú puedes responder.",
  "prompt.human.control.title.acknowledge": "Una IA te está esperando",
  "prompt.human.control.title.confirm": "Una IA necesita un sí o un no",
  "prompt.human.control.title.choose": "Una IA necesita que elijas",
  "prompt.human.control.title.input": "Una IA necesita una respuesta",
  "prompt.human.control.button.done": "Hecho",
  "prompt.human.control.button.cancel": "Cancelar",
  "prompt.human.control.button.yes": "Sí",
  "prompt.human.control.button.no": "No",
  "prompt.human.control.button.ok": "Enviar respuesta",
  "prompt.human.control.choice": "Opción",
  "prompt.human.control.field": "Tu respuesta",
  "prompt.human.control.notice.input":
    "Esta página puede ver lo que escribes aquí. No escribas una contraseña.",
  "prompt.human.control.notice.secret":
    "Esta respuesta es secreta, así que aquí no hay campo. En DevTools, elige el contexto de consola {world} y llama a {call}.",
  "prompt.human.control.click-again": "Ese clic no contó. Vuelve a hacer clic.",
  "prompt.human.control.sent": "Enviado.",
  "prompt.human.control.cue": "Frase de control: {cue}",
  "prompt.human.control.inert":
    "Un diálogo de la página bloquea estos botones. Ciérralo o responde en DevTools.",
  "prompt.human.control.button.not-yet": "Todavía no",
  "prompt.human.control.countdown":
    "Se detectó que ya entraste en tu cuenta, se sigue en {seconds} s",

  ...DESKTOP_ES,
};
