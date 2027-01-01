// Spanish (es-ES, neutral tuteo) desktop app permission prompt, Settings,
// notice, and agent refusal copy (RFC 0025 section 5). Spread into ES in
// catalog-es.ts; DesktopMessageKey enforces exact key parity with
// catalog-desktop-en.ts.

import type { DesktopMessageKey } from "./catalog-desktop-en.js";

export const DESKTOP_ES: Readonly<Record<DesktopMessageKey, string>> = {
  // 1. Desktop App Permission Prompts
  "prompt.desktop.ask.open.title": "¿Permitir usar {appName}?",
  "prompt.desktop.ask.launch.title": "¿Permitir abrir {appName}?",
  "prompt.desktop.ask.open.body": "Una IA quiere usar {appName}.",
  "prompt.desktop.ask.launch.body": "Una IA quiere abrir {appName}.",
  "prompt.desktop.signer.apple": "Hecha por Apple.",
  "prompt.desktop.signer.identifiedDeveloper": "De {developerName}.",
  "prompt.desktop.signer.unsigned": "App sin firma (desarrollador sin verificar).",
  "prompt.desktop.actionLine.open": "Acción: clic, escribir y leer ventanas.",
  "prompt.desktop.actionLine.launch": "Acción: abrir esta app.",
  "prompt.desktop.risk.browser":
    "{appName} es un navegador. La IA puede ver páginas y tus cuentas abiertas.",
  "prompt.desktop.risk.terminal":
    "{appName} es una terminal. La IA puede ejecutar comandos y acceder a cualquier archivo.",
  "prompt.desktop.risk.scriptEditor":
    "{appName} ejecuta automatizaciones. La IA puede escribir y ejecutar scripts como tú.",
  "prompt.desktop.risk.passwordManager":
    "{appName} guarda secretos. La IA podría ver tus contraseñas y claves privadas.",
  "prompt.desktop.risk.systemTool":
    "{appName} es una app del sistema. La IA puede ver actividad o cambiar ajustes del equipo.",
  "prompt.desktop.risk.installer":
    "{appName} gestiona software. La IA puede instalar, actualizar o quitar apps.",
  "prompt.desktop.risk.remoteAccess":
    "{appName} conecta con otros equipos. La IA podría controlarlos.",
  "prompt.desktop.risk.security":
    "{appName} es una app de seguridad. La IA puede ver registros o cambiar cuentas.",
  "prompt.desktop.risk.fileManager":
    "{appName} accede a tus archivos. La IA puede abrir, mover o borrarlos.",
  "prompt.desktop.risk.unsigned":
    "{appName} no está firmada. Permítela solo si confías en su fuente.",
  "prompt.desktop.risk.unknown":
    "{appName} tiene acceso amplio. La IA podría acceder a datos fuera de esta app.",
  "prompt.desktop.risk.axTree": "También puede leer y usar páginas web en {appName}.",
  "prompt.desktop.risk.backgroundInput": "Puede actuar en {appName} en segundo plano.",
  "prompt.agentNameLine": 'Etiqueta del agente (sin verificar): "{agentName}"',
  "prompt.authLine": "Touch ID, Apple Watch o contraseña confirman Permitir.",
  "prompt.desktop.always.label": "No preguntar por {appName}",
  "prompt.desktop.always.help":
    "Añade {appName} a la lista sin preguntar. Quítala en {settingsPlace}.",
  "prompt.desktop.always.helpHighReach":
    "La IA abre {appName} sin preguntar y lo avisa. Quítala en {settingsPlace}.",
  "prompt.button.deny": "Rechazar",
  "prompt.button.allow": "Permitir",
  "prompt.desktop.authReason.once.open": "usar {appName} una vez",
  "prompt.desktop.authReason.once.launch": "abrir {appName} una vez",
  "prompt.desktop.authReason.always": "no preguntar por {appName}",
  "prompt.appNameFallback": "una app sin nombre",
  "prompt.desktop.category.browser": "un navegador web",
  "prompt.desktop.category.terminal": "una terminal",
  "prompt.desktop.category.scriptEditor": "una app de scripts",
  "prompt.desktop.category.passwordManager": "un gestor de claves",
  "prompt.desktop.category.systemTool": "una app del sistema",
  "prompt.desktop.category.installer": "un instalador",
  "prompt.desktop.category.remoteAccess": "una app de acceso remoto",
  "prompt.desktop.category.security": "una app de seguridad",
  "prompt.desktop.category.fileManager": "un gestor de archivos",
  "prompt.desktop.category.unsigned": "una app sin firma",
  "prompt.desktop.category.unknown": "una app de acceso amplio",

  // 2. Other Confirmation, Scope & Human Prompts
  "prompt.scope.navigate_off_allowlist.title": "¿Abrir un sitio web fuera de los permitidos?",
  "prompt.scope.navigate_off_allowlist.lead":
    "Un agente de IA quiere visitar un sitio web que no está en tus sitios permitidos.",
  "prompt.scope.byob_action.title": "¿Permitir una acción en tu navegador?",
  "prompt.scope.byob_action.lead":
    "Un agente de IA quiere actuar en tu navegador conectado, donde puedes tener cuentas abiertas.",
  "prompt.scope.native_device_app.title": "¿Permitir una app en tu teléfono?",
  "prompt.scope.native_device_app.lead":
    "Un agente de IA quiere abrir o instalar una app en tu teléfono conectado.",
  "prompt.scope.native_desktop_app.title": "¿Permitir una app de escritorio?",
  "prompt.scope.native_desktop_app.lead": "Un agente de IA quiere usar una app en tu Mac.",
  "prompt.scope.native_secret_type.title": "¿Permitir escribir una contraseña guardada?",
  "prompt.scope.native_secret_type.lead":
    "Un agente de IA quiere escribir una contraseña guardada. No se muestra aquí.",
  "prompt.scope.permission.title": "¿Permitir un permiso del sitio web?",
  "prompt.scope.permission.lead": "Un sitio web está pidiendo un permiso del navegador.",
  "prompt.scope.notification.title": "¿Permitir notificaciones del sitio web?",
  "prompt.scope.notification.lead": "Un sitio web quiere mostrar notificaciones.",
  "prompt.scope.other.title": "¿Permitir esta acción de IA?",
  "prompt.scope.other.lead": "Browxai pausó esta acción hasta que elijas Permitir o Rechazar.",
  "prompt.scope.authReason.native_desktop_app": "dejar que una IA abra una app de escritorio",
  "prompt.scope.authReason.native_device_app": "dejar que una IA abra una app en tu teléfono",
  "prompt.scope.authReason.native_secret_type": "dejar que una IA escriba una contraseña guardada",
  "prompt.scope.authReason.fallback": "dejar continuar a un agente de IA",
  "prompt.generic.onceOnly": "Permitir aplica solo a esta solicitud.",
  "prompt.generic.truncated": "Parte del texto se acortó para que quepa aquí.",
  "prompt.generic.requestLine": 'Solicitud (sin verificar): "{summary}"',
  "prompt.generic.toolLine": "Acción solicitada: {tool}",
  "prompt.generic.checkLine": "Control de seguridad: {check}",
  "prompt.generic.appPhoneLine": "App en tu teléfono: {appName}",
  "prompt.generic.appLine": "App: {appName}",
  "prompt.generic.categoryLine": "Tipo de app: {category}",
  "prompt.generic.emptyValue": "(ninguno)",
  "prompt.human.acknowledge.title": "Un agente de IA te está esperando",
  "prompt.human.acknowledge.lead":
    "Completa el paso de abajo y haz clic en OK. Haz clic en Detener para cancelar.",
  "prompt.human.confirm.title": "Un agente de IA hace una pregunta de sí o no",
  "prompt.human.confirm.lead": "Tu respuesta se enviará al agente. Pulsa Escape para cancelar.",
  "prompt.human.choose.title": "Un agente de IA te pide elegir una opción",
  "prompt.human.choose.lead": "Tu elección se enviará al agente. Haz clic en Cancelar para omitir.",
  "prompt.human.choose.placeholder": "Elige una opción",
  "prompt.human.input.title": "Un agente de IA te pide escribir una respuesta",
  "prompt.human.input.lead":
    "Lo que escribas se enviará al agente. Haz clic en Cancelar para omitir.",
  "prompt.human.input.secretHint": "El texto se oculta mientras escribes.",
  "prompt.human.messageLine": 'Mensaje del agente (sin verificar): "{message}"',
  "prompt.human.choicesHeading": "Opciones del agente (sin verificar):",
  "prompt.human.emptyChoice": "(vacío)",
  "prompt.human.omittedChoices.one": "No se mostró {count} opción más.",
  "prompt.human.omittedChoices.other": "No se mostraron {count} opciones más.",
  "prompt.human.button.ok": "OK",
  "prompt.human.button.abort": "Detener",
  "prompt.human.button.no": "No",
  "prompt.human.button.yes": "Sí",
  "prompt.human.button.cancel": "Cancelar",
  "prompt.human.button.choose": "Elegir",
  "prompt.human.inputTooLong":
    "Tu respuesta superó los {max} caracteres, así que se canceló la pregunta.",
  "prompt.human.abandon.expired": "Se agotó el tiempo para responder la pregunta de un agente.",
  "prompt.human.abandon.cancelled": "Un agente canceló su pregunta.",
  "prompt.human.abandon.detected":
    "Se detectó que ya entraste en tu cuenta, así que se cerró la pregunta del agente.",
  "prompt.human.abandon.disconnected":
    "La pregunta de un agente se cerró porque Browxai se desconectó.",
  "prompt.auth.noun.open": "apertura de la app",
  "prompt.auth.noun.launch": "apertura de la app",
  "prompt.auth.noun.request": "solicitud",
  "prompt.auth.cancelled": "Cancelaste la verificación, así que se rechazó la {noun}.",
  "prompt.auth.failed": "La verificación falló, así que se rechazó la {noun}.",
  "prompt.auth.unavailable":
    "Tu Mac no pudo comprobar Touch ID ni tu contraseña, así que se rechazó la {noun}.",
  "prompt.abandon.expired": "Se agotó el tiempo de una solicitud y fue rechazada.",
  "prompt.abandon.cancelled": "El agente canceló una solicitud de permiso.",
  "prompt.abandon.disconnected": "Una solicitud de permiso se cerró porque Browxai se desconectó.",

  // 3. Settings: Apps that open without asking, Blocked apps, Feature & Web Page Reading Sheets
  "settings.desktopApps.settingsPlace": "Ajustes > Apps de escritorio",
  "settings.desktopApps.allow.title": "Apps que se abren sin preguntar",
  "settings.desktopApps.allow.subtitle":
    "Los agentes abren estas apps sin preguntar y sin pedir Touch ID.",
  "settings.desktopApps.allow.rule":
    "Las demás apps también están permitidas, pero Browxai te pregunta antes. Las bloqueadas siguen bloqueadas.",
  "settings.desktopApps.allow.empty":
    "Aún no hay apps aquí. Browxai te pregunta antes de que un agente abra cualquier app. Añade una de confianza para evitarlo.",
  "settings.desktopApps.allow.riskTag": "Acceso amplio: {riskClass}",
  "settings.desktopApps.allow.stillAsksTag": "Sigue preguntando cada vez",
  "settings.desktopApps.allow.envTag": "Del entorno",
  "settings.desktopApps.allow.lastUsed": "Último uso: {date}",
  "settings.desktopApps.allow.lastUsedNever": "Sin uso todavía",
  "settings.desktopApps.allow.conflictTag": "Siempre bloqueada",
  "settings.desktopApps.allow.needsVerifyTag": "Pregunta hasta verificar",
  "settings.desktopApps.allow.add.title": "¿No preguntar por {appName}?",
  "settings.desktopApps.allow.add.body":
    "Los agentes abrirán {appName} sin preguntar. Las demás apps siguen preguntando.",
  "settings.desktopApps.allow.add.bodyHighReach":
    "{appName} es {riskClass}. Los agentes la abrirán sin preguntar.",
  "settings.desktopApps.allow.add.riskLine":
    "Los agentes pueden controlarla y leer lo que muestra su pantalla, lo que puede llegar a otras apps y cuentas abiertas.",
  "settings.desktopApps.allow.add.staysLine":
    "Sigue en la lista hasta que la quites. Cada uso muestra un aviso y queda registrado.",
  "settings.desktopApps.allow.add.conflictNote":
    "{appName} está bloqueada, así que seguirá bloqueada hasta que la desbloquees.",
  "settings.desktopApps.allow.add.authNote":
    "A continuación, confirma con Touch ID, tu Apple Watch o tu contraseña del Mac.",
  "settings.desktopApps.allow.add.cancel": "Cancelar",
  "settings.desktopApps.allow.add.confirm": "Añadir a la lista",
  "settings.desktopApps.allow.remove.title": "¿Quitar {appName}?",
  "settings.desktopApps.allow.remove.body":
    "Browxai preguntará antes de que un agente vuelva a abrir {appName}.",
  "settings.desktopApps.allow.remove.envStillActive":
    "{appName} también viene del entorno, así que esa regla seguirá activa.",
  "settings.desktopApps.allow.remove.cancel": "Cancelar",
  "settings.desktopApps.allow.remove.confirm": "Quitar",
  "settings.desktopApps.allow.revokeAll.title": "¿Quitar todas las apps de esta lista?",
  "settings.desktopApps.allow.revokeAll.body.one":
    "Esto quita {count} app de la lista. Browxai preguntará antes de que un agente la abra de nuevo.",
  "settings.desktopApps.allow.revokeAll.body.other":
    "Esto quita {count} apps de la lista. Browxai preguntará antes de que un agente las abra de nuevo.",
  "settings.desktopApps.allow.revokeAll.cancel": "Cancelar",
  "settings.desktopApps.allow.revokeAll.confirm": "Quitar todas",
  "settings.desktopApps.default.tag": "Predeterminada",
  "settings.desktopApps.default.title": "¿Usar {appName} por defecto?",
  "settings.desktopApps.default.body": "Si un agente no indica una app, Browxai abre {appName}.",
  "settings.desktopApps.default.restart":
    "Browxai guarda esto y reinicia su servicio, lo que cierra todo lo que los agentes tengan abierto.",
  "settings.desktopApps.default.button": "Usar por defecto",
  "settings.desktopApps.default.confirm": "Usar por defecto",
  "settings.desktopApps.default.confirmRestart": "Usar por defecto y reiniciar",
  "settings.desktopApps.default.cancel": "Cancelar",
  "settings.desktopApps.ban.title": "Apps bloqueadas",
  "settings.desktopApps.ban.subtitle":
    "Los agentes de IA nunca pueden abrir estas apps y Browxai no te preguntará.",
  "settings.desktopApps.ban.empty":
    "Aún no hay apps bloqueadas. Añade cualquier app que no quieras que use la IA.",
  "settings.desktopApps.ban.envTag": "Del entorno",
  "settings.desktopApps.ban.builtInLine":
    "Browxai, Configuración del Sistema y pantallas de seguridad siempre están bloqueados.",
  "settings.desktopApps.ban.add.title": "¿Bloquear {appName}?",
  "settings.desktopApps.ban.add.body":
    "Los agentes de IA no podrán abrir {appName} y Browxai no te preguntará por ella.",
  "settings.desktopApps.ban.add.overridesAllow":
    "{appName} se abre sin preguntar hoy. Bloquearla gana de inmediato.",
  "settings.desktopApps.ban.add.cancel": "Cancelar",
  "settings.desktopApps.ban.add.confirm": "Bloquear app",
  "settings.desktopApps.ban.remove.title": "¿Desbloquear {appName}?",
  "settings.desktopApps.ban.remove.body":
    "Los agentes de IA podrán pedir usar {appName} de nuevo. Browxai te preguntará antes.",
  "settings.desktopApps.ban.remove.authNote":
    "A continuación, confirma con Touch ID, tu Apple Watch o tu contraseña del Mac.",
  "settings.desktopApps.ban.remove.cancel": "Cancelar",
  "settings.desktopApps.ban.remove.confirm": "Desbloquear",
  "settings.desktopApps.authReason.allowAdd": "no preguntar por {appName}",
  "settings.desktopApps.authReason.banRemove": "desbloquear {appName}",
  "settings.desktopApps.authReason.confirmMigrated": "confirmar {appName}",
  "settings.desktopApps.sealBroken.title": "Se pausaron los permisos guardados",
  "settings.desktopApps.sealBroken.body":
    "Browxai no pudo verificar tu lista de apps que se abren sin preguntar. Las apps bloqueadas siguen activas.",
  "settings.desktopApps.sealBroken.button": "Revisar",
  "settings.desktopApps.liveLater":
    "Guardado. Este cambio se aplicará la próxima vez que se inicie Browxai.",
  "settings.desktopApps.blockNotLive":
    "El servicio de Browxai en ejecución aún no ha recibido este bloqueo. Se aplicará cuando el servicio vuelva a conectarse o a iniciarse.",
  "settings.desktopApps.searchPlaceholder": "Buscar",
  "settings.desktopApps.searchNoMatches": "No hay apps coincidentes.",
  "settings.desktopApps.saved": "Guardado.",
  "settings.desktopApps.reading":
    "Browxai aún está leyendo los permisos de apps. No se cambió nada.",
  "settings.desktopApps.applyFailed":
    "No se pudo aplicar ese cambio de app. Recarga e inténtalo de nuevo.",
  "settings.desktopApps.authRequired": "Se necesita verificación antes de guardar este cambio.",
  "settings.desktopApps.signerReverifyFailed":
    "No se pudo verificar la firma de {appName}. No se guardó nada.",
  "settings.desktopApps.pickerEmpty": "No se encontraron apps instaladas elegibles.",
  "settings.desktopApps.refused.unsigned":
    "Browxai solo puede añadir apps con una firma de desarrollador verificada. No se cambió nada.",
  "settings.desktopApps.refused.duplicate": "Esa app ya está en la lista. No se cambió nada.",
  "settings.desktopApps.refused.devTool":
    "Las herramientas de desarrollo siguen preguntando cada vez, así que no se puede añadir. No se cambió nada.",
  "settings.desktopApps.refused.builtIn":
    "Browxai bloquea siempre esa app por seguridad, así que no se puede añadir.",
  "settings.desktopApps.refused.full": "La lista está llena. Quita antes alguna app.",
  "settings.desktopApps.refused.fileUnusable":
    "El archivo de ajustes no se puede usar ahora mismo. No se cambió nada.",
  "settings.capability.turnOn.title": "¿Activar {featureName}?",
  "settings.capability.turnOff.title": "¿Desactivar {featureName}?",
  "settings.capability.tier.default":
    "Activado por defecto. Desactivarlo limita lo que pueden hacer los agentes de IA.",
  "settings.capability.tier.standard":
    "Desactivado por defecto. Los agentes ganan estas funciones dentro de Browxai.",
  "settings.capability.tier.highReach":
    "Acceso amplio. Cualquier agente conectado puede usarlo. Desactívalo al terminar.",
  "settings.capability.tier.humanGate":
    "Esto omite una confirmación que normalmente te pregunta antes.",
  "settings.capability.saveRestart.none":
    "Browxai guardará este ajuste y se reiniciará en segundo plano.",
  "settings.capability.saveRestart.active.one":
    "Browxai guardará este ajuste y se reiniciará. Se cerrará {count} tarea activa.",
  "settings.capability.saveRestart.active.other":
    "Browxai guardará este ajuste y se reiniciará. Se cerrarán {count} tareas activas.",
  "settings.capability.authNote":
    "Luego, macOS pedirá Touch ID, tu Apple Watch o tu contraseña del Mac.",
  "settings.capability.authReason": "activar {featureNames} en Ajustes",
  "settings.capability.auth.cancelled":
    "Cancelaste la verificación, así que {featureNames} sigue igual.",
  "settings.capability.auth.failed": "La verificación falló, así que {featureNames} sigue igual.",
  "settings.capability.auth.unavailable":
    "Touch ID y contraseña no están disponibles, así que {featureNames} sigue igual.",
  "settings.capability.button.cancel": "Cancelar",
  "settings.capability.button.turnOnRestart": "Activar y reiniciar",
  "settings.capability.button.turnOffRestart": "Desactivar y reiniciar",
  "settings.axTree.row.label": "Leer páginas web",
  "settings.axTree.row.onHint":
    "Los agentes de IA pueden leer las páginas web abiertas en {appName}.",
  "settings.axTree.sheet.title": "¿Leer webs en {appName}?",
  "settings.axTree.sheet.offTitle": "¿Dejar de leer {appName}?",
  "settings.axTree.sheet.reach":
    "La IA podrá leer y actuar en cualquier web abierta en {appName} sin avisos extra.",
  "settings.axTree.sheet.caveat":
    "Mientras esté activo, otras apps con Accesibilidad podrán leer {appName}.",
  "settings.axTree.sheet.passwordNote":
    "Los campos de contraseña solo se ocultan si {appName} los marca como tales.",
  "settings.axTree.sheet.learnMore": "Qué comparte esto",
  "settings.axTree.authReason": "leer webs en {appName}",
  "settings.axTree.disabled.notRunning":
    "El control de apps de escritorio no está en marcha ahora.",
  "settings.axTree.disabled.unsupported":
    "Esta versión de Browxai no permite leer páginas web dentro de apps de escritorio.",
  "settings.axTree.button.turnOn": "Activar",
  "settings.axTree.button.turnOff": "Desactivar",
  "settings.axTree.inherited.replaced":
    "Tu archivo de ajustes reemplaza la lista de lectura web del entorno de inicio.",
  "settings.axTree.inherited.passedThrough":
    "Leer páginas web está configurado por el entorno de inicio para {apps} (solo lectura).",

  // 4. Passive Notices
  "prompt.desktop.persistFailed":
    "Se permitió {appName} una vez, pero no se guardó. Pedirá de nuevo.",
  "prompt.desktop.persistSaved": "{appName} ahora se abre sin preguntar.",
  "prompt.desktop.alwaysUsed": "Un agente de IA abrió {appName} sin preguntar (está en tu lista).",
  "prompt.desktop.alwaysUsed.action": "Abrir Ajustes",

  // 5. Agent-Visible Refusal & Warning Text
  "agent.desktop.needsPerson":
    '"{identity}" requiere aprobación en vivo ({code}). Abre la app Browxai para aprobarla o configúrala en el ajuste de entorno de apps de escritorio.',
  "agent.desktop.self":
    '"{identity}" es el propio Browxai, así que se rechazó {verb} ({code}). Los agentes nunca pueden controlar las ventanas de Browxai.',
  "agent.desktop.highReach":
    '"{identity}" requiere tu aprobación directa antes de que un agente pueda usarla ({code}).',
  "agent.desktop.notAllowlisted":
    "Esa app de escritorio no está en la lista de apps de escritorio permitidas o la lista está vacía ({code}). Añádela y reinicia.",
  "agent.desktop.permabanned":
    '"{identity}" está en la lista de apps bloqueadas, así que se rechazó {verb} sin preguntar ({code}).',
  "agent.desktop.persistFailed":
    '"{identity}" se abrió para esta solicitud, pero no se pudo añadir a las apps que se abren sin preguntar. La próxima vez volverá a preguntar.',
  "agent.desktop.promptBusy":
    'Ya hay otra solicitud de permiso de app esperando respuesta ({code}). Espera a que termine antes de pedir "{identity}".',
  "agent.desktop.cooldown":
    'Las solicitudes para "{identity}" están en pausa durante {minutes} minutos tras tres rechazos recientes ({code}).',
  "agent.desktop.noTarget":
    "Hay varias apps de escritorio en la lista y no hay una app por defecto configurada ({code}). Indica qué app abrir o configura una por defecto.",
};
