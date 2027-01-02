#!/bin/sh
set -eu

# Linux and server installer for browxai (RFC 0024 section 15).
#
# Installs a verified browxai release into ${XDG_DATA_HOME:-$HOME/.local/share}/browxai
# without root/sudo, then links the short `browxai` command using a POSIX shell
# port of the S5 command-link rule (src/setup/command-link.ts, verified against
# all 20 golden cases in test/fixtures/command-link/cases.json). Once the CLI
# exposes a dedicated link subcommand, apply_command_link can delegate to it
# while the shell port remains for --dry-run and golden parity.
#
# This script is for people at a terminal. Agents and CI install via npm.

# ---------------------------------------------------------------------------
# Release parameters (pinned here; never overridden by environment variables).
# Release builds populate DEFAULT_SHA256_X64 and DEFAULT_SHA256_ARM64 with the
# 64-hex SHA-256 digests of the DEFAULT_VERSION Linux artifacts. When non-empty
# for the current architecture on DEFAULT_VERSION, verification pins directly
# to the embedded digest; empty placeholders or --version fall back to .sha256.
# ---------------------------------------------------------------------------
DEFAULT_VERSION="0.28.0"
DEFAULT_SHA256_X64=""
DEFAULT_SHA256_ARM64=""
RELEASE_ORIGIN="https://github.com/kalebteccom/browxai/releases/download"
ARTIFACT_PREFIX="browxai"
ARTIFACT_EXT="tar.gz"
ATTESTATION_REPO="kalebteccom/browxai"
ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/release.yml"

# ---------------------------------------------------------------------------
# Runtime state
# ---------------------------------------------------------------------------
VERSION="$DEFAULT_VERSION"
DRY_RUN=0
VERBOSE=0
LANG_FLAG=""
UI_LANG="en"
UI_MODE="plain"
UI_COLOUR=0
UI_GLYPHS=0
CURRENT_UID=""
HOME_DIR=""
DATA_HOME=""
INSTALL_DIR=""
VERSIONS_DIR=""
CURRENT_LINK=""
INSTALL_BIN_DIR=""
INSTALL_BIN=""
TMP_DIR=""
STAGE_VER_DIR=""
STAT_STYLE=""
ARCH=""
SHA256_TOOL=""

# Decision outputs from decide_command_link_facts
LINK_RESULT=""
LINK_REASON=""
LINK_DIR=""
LINK_OLD_TARGET=""
LINK_ENTRY_VERDICTS=""

# Unit separator (0x1f), tab, and newline for POSIX sh parsing
US=$(printf '\037')
TAB=$(printf '\t')
NL='
'

# ---------------------------------------------------------------------------
# Locale & string catalogs (kept in lockstep with src/i18n/catalog-{en,es}.ts)
# ---------------------------------------------------------------------------
to_lower() {
  printf '%s' "$1" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz'
}

lang_from_tag() {
  _lft_raw=$(to_lower "$1")
  # Trim leading/trailing spaces and tabs
  _lft_raw="${_lft_raw#"${_lft_raw%%[! 	]*}"}"
  _lft_raw="${_lft_raw%"${_lft_raw##*[! 	]}"}"
  _lft_base="${_lft_raw%%[_.\@-]*}"
  if [ "$_lft_base" = "es" ]; then
    printf 'es'
  else
    printf 'en'
  fi
}

resolve_lang() {
  if [ -n "$LANG_FLAG" ]; then
    UI_LANG=$(lang_from_tag "$LANG_FLAG")
    return 0
  fi
  if [ -n "${LC_ALL:-}" ]; then
    UI_LANG=$(lang_from_tag "$LC_ALL")
    return 0
  fi
  if [ -n "${LC_MESSAGES:-}" ]; then
    UI_LANG=$(lang_from_tag "$LC_MESSAGES")
    return 0
  fi
  if [ -n "${LANG:-}" ]; then
    UI_LANG=$(lang_from_tag "$LANG")
    return 0
  fi
  UI_LANG="en"
}

msg_en() {
  case "$1" in
    "ui.status.ok") printf '%s' "ok" ;;
    "ui.status.warn") printf '%s' "warn" ;;
    "ui.status.fail") printf '%s' "fail" ;;
    "ui.next") printf '%s' "next:" ;;
    "installer.unsupported") printf '%s' "Browxai installs on Linux for x64 and arm64. This machine is something else." ;;
    "installer.macos") printf '%s' "On a Mac, install the Browxai app, or run brew install --cask kalebteccom/tap/browxai." ;;
    "installer.ci") printf '%s' "This installer is for people at a terminal. In CI, install the npm package." ;;
    "installer.already-installed") printf '%s' "browxai {version} is already installed." ;;
    "installer.checksum-mismatch") printf '%s' "The download doesn't match its SHA-256. Nothing was installed." ;;
    "installer.provenance-verified") printf '%s' "Provenance verified" ;;
    "installer.provenance-unchecked") printf '%s' "Provenance not checked: no verifier is installed. Only the SHA-256 matched." ;;
    "installer.path-line") printf '%s' "Add this line to your shell profile: {line}" ;;
    "installer.step.check") printf '%s' "Check this machine" ;;
    "installer.step.download") printf '%s' "Download browxai {version}" ;;
    "installer.step.verify") printf '%s' "Verify the download" ;;
    "installer.step.install") printf '%s' "Install browxai" ;;
    "installer.step.link") printf '%s' "Command on your PATH" ;;
    "installer.bad-version") printf '%s' "Version must look like 1.2.3." ;;
    "installer.bad-option") printf '%s' "Unknown option: {option}" ;;
    "installer.no-home") printf '%s' "HOME must be an absolute directory." ;;
    "installer.home-not-owned") printf '%s' "HOME must be an existing directory owned by you." ;;
    "installer.root") printf '%s' "Do not run this installer as root. In a container, install with npm instead." ;;
    "installer.unsafe-path") printf '%s' "Install paths contain characters the installer refuses for safety." ;;
    "installer.install-dir-unsafe") printf '%s' "The install directory or a parent directory is not safely owned by you. Nothing was installed." ;;
    "installer.no-downloader") printf '%s' "Need curl to download browxai." ;;
    "installer.no-sha256-tool") printf '%s' "Need sha256sum or shasum to verify the download. Nothing was installed." ;;
    "installer.download-failed") printf '%s' "Could not download {name}." ;;
    "installer.untrusted-host") printf '%s' "Download redirected to an unlisted address. Nothing was installed." ;;
    "installer.checksum-ok") printf '%s' "SHA-256 matched" ;;
    "installer.checksum-unpinned") printf '%s' "No embedded SHA-256 is set in this script. The checksum comes from the same release page and is not independently pinned." ;;
    "installer.checksum-version-unpinned") printf '%s' "Installing a chosen version: the checksum comes from the same release page and is not independently pinned." ;;
    "installer.provenance-unauthenticated") printf '%s' "Provenance not checked: could not confirm gh sign-in. Only the SHA-256 matched." ;;
    "installer.provenance-gh-too-old") printf '%s' "gh is too old to check provenance. Only the SHA-256 matched." ;;
    "installer.provenance-gh-too-old-stop") printf '%s' "gh is too old to check provenance and no embedded SHA-256 is pinned. Nothing was installed." ;;
    "installer.provenance-failed") printf '%s' "Provenance verification failed. Nothing was installed." ;;
    "installer.archive-unsafe") printf '%s' "The archive holds an unsafe path. Nothing was installed." ;;
    "installer.archive-invalid") printf '%s' "The downloaded archive could not be unpacked. Nothing was installed." ;;
    "installer.node-missing") printf '%s' "browxai needs Node 22 or later. Install Node 22 first." ;;
    "installer.node-library-atomic") printf '%s' "The bundled Node needs libatomic.so.1, which this machine lacks. Install libatomic1 on Debian or Ubuntu, or libatomic on Fedora or RHEL, then run this installer again. Nothing was installed." ;;
    "installer.node-library-missing") printf '%s' "The bundled Node needs the system library {library}, which this machine lacks. Install the package that provides it, then run this installer again. Nothing was installed." ;;
    "installer.node-wont-start") printf '%s' "The bundled Node does not start on this machine. It needs a glibc based Linux (glibc 2.28 or later), so Alpine is not supported. Nothing was installed." ;;
    "installer.existing-non-browxai") printf '%s' "A path browxai needs already exists and was not created by browxai. Nothing was changed." ;;
    "installer.installed") printf '%s' "Installed browxai {version} in {dir}" ;;
    "installer.upgraded") printf '%s' "Upgraded browxai from {old} to {version} in {dir}" ;;
    "installer.link-ok") printf '%s' "Linked browxai in {dir}" ;;
    "installer.link-already") printf '%s' "browxai is already linked in {dir}" ;;
    "installer.link-replaced") printf '%s' "Updated the browxai link in {dir}" ;;
    "installer.link-hash-hint") printf '%s' "Run hash -r if this shell cached the older browxai." ;;
    "installer.link-shadowed") printf '%s' "Another browxai already exists in {dir}. Nothing was overwritten." ;;
    "installer.link-dir-unsafe") printf '%s' "The command link directory is not safely writable. Nothing was installed." ;;
    "installer.link-failed-installed") printf '%s' "Installed browxai {version} in {dir}, but could not create the command link." ;;
    "installer.link-none") printf '%s' "No safe writable directory was found on PATH." ;;
    "installer.profile-offer") printf '%s' "Append this line to {file}?" ;;
    "installer.profile-added") printf '%s' "Added the PATH line to {file}" ;;
    "installer.dry-run.note") printf '%s' "Dry run: nothing was downloaded or written." ;;
    "installer.dry-run.plan") printf '%s' "Would install browxai {version} into {dir}" ;;
    "installer.dry-run.upgrade") printf '%s' "Would upgrade browxai from {old} to {version} in {dir}" ;;
    "installer.dry-run.link") printf '%s' "Would link browxai into {dir}" ;;
    "installer.dry-run.replace") printf '%s' "Would replace the existing browxai link in {dir}" ;;
    "installer.next-step") printf '%s' "Run {command}" ;;
    *) printf '%s' "$1" ;;
  esac
}

msg_es() {
  case "$1" in
    "ui.status.ok") printf '%s' "ok" ;;
    "ui.status.warn") printf '%s' "aviso" ;;
    "ui.status.fail") printf '%s' "error" ;;
    "ui.next") printf '%s' "luego:" ;;
    "installer.unsupported") printf '%s' "Browxai se instala en Linux para x64 y arm64. Este equipo es de otro tipo." ;;
    "installer.macos") printf '%s' "En macOS, instala la app Browxai o ejecuta brew install --cask kalebteccom/tap/browxai." ;;
    "installer.ci") printf '%s' "Este instalador es para personas en una terminal. En CI, instala el paquete de npm." ;;
    "installer.already-installed") printf '%s' "browxai {version} ya está instalado." ;;
    "installer.checksum-mismatch") printf '%s' "La descarga no coincide con su SHA-256. No se instaló nada." ;;
    "installer.provenance-verified") printf '%s' "Procedencia verificada" ;;
    "installer.provenance-unchecked") printf '%s' "No se comprobó la procedencia: no hay ningún verificador instalado. Solo coincidió el SHA-256." ;;
    "installer.path-line") printf '%s' "Añade esta línea al perfil de tu shell: {line}" ;;
    "installer.step.check") printf '%s' "Comprobar este equipo" ;;
    "installer.step.download") printf '%s' "Descargar browxai {version}" ;;
    "installer.step.verify") printf '%s' "Verificar la descarga" ;;
    "installer.step.install") printf '%s' "Instalar browxai" ;;
    "installer.step.link") printf '%s' "Comando en tu PATH" ;;
    "installer.bad-version") printf '%s' "La versión debe tener el formato 1.2.3." ;;
    "installer.bad-option") printf '%s' "Opción desconocida: {option}" ;;
    "installer.no-home") printf '%s' "HOME debe ser un directorio absoluto." ;;
    "installer.home-not-owned") printf '%s' "HOME debe ser un directorio existente que te pertenezca." ;;
    "installer.root") printf '%s' "No ejecutes este instalador como root. En un contenedor, instala con npm." ;;
    "installer.unsafe-path") printf '%s' "Las rutas de instalación contienen caracteres que el instalador rechaza por seguridad." ;;
    "installer.install-dir-unsafe") printf '%s' "El directorio de instalación o uno de sus padres no te pertenece de forma segura. No se instaló nada." ;;
    "installer.no-downloader") printf '%s' "Hace falta curl para descargar browxai." ;;
    "installer.no-sha256-tool") printf '%s' "Hace falta sha256sum o shasum para verificar la descarga. No se instaló nada." ;;
    "installer.download-failed") printf '%s' "No se pudo descargar {name}." ;;
    "installer.untrusted-host") printf '%s' "La descarga redirigió a una dirección no permitida. No se instaló nada." ;;
    "installer.checksum-ok") printf '%s' "El SHA-256 coincide" ;;
    "installer.checksum-unpinned") printf '%s' "Este script no tiene un SHA-256 incrustado. La suma de comprobación viene de la misma página de lanzamiento y no está fijada de forma independiente." ;;
    "installer.checksum-version-unpinned") printf '%s' "Instalando una versión elegida: la suma de comprobación viene de la misma página de lanzamiento y no está fijada de forma independiente." ;;
    "installer.provenance-unauthenticated") printf '%s' "No se comprobó la procedencia: no se pudo confirmar el inicio de sesión en gh. Solo coincidió el SHA-256." ;;
    "installer.provenance-gh-too-old") printf '%s' "gh es demasiado antiguo para comprobar la procedencia. Solo coincidió el SHA-256." ;;
    "installer.provenance-gh-too-old-stop") printf '%s' "gh es demasiado antiguo para comprobar la procedencia y no hay un SHA-256 incrustado. No se instaló nada." ;;
    "installer.provenance-failed") printf '%s' "Falló la verificación de procedencia. No se instaló nada." ;;
    "installer.archive-unsafe") printf '%s' "El archivo contiene una ruta insegura. No se instaló nada." ;;
    "installer.archive-invalid") printf '%s' "No se pudo descomprimir el archivo descargado. No se instaló nada." ;;
    "installer.node-missing") printf '%s' "browxai necesita Node 22 o posterior. Instala Node 22 primero." ;;
    "installer.node-library-atomic") printf '%s' "El Node incluido necesita libatomic.so.1, que esta máquina no tiene. Instala libatomic1 en Debian o Ubuntu, o libatomic en Fedora o RHEL, y vuelve a ejecutar este instalador. No se instaló nada." ;;
    "installer.node-library-missing") printf '%s' "El Node incluido necesita la biblioteca del sistema {library}, que esta máquina no tiene. Instala el paquete que la ofrece y vuelve a ejecutar este instalador. No se instaló nada." ;;
    "installer.node-wont-start") printf '%s' "El Node incluido no arranca en esta máquina. Necesita un Linux basado en glibc (glibc 2.28 o posterior), así que Alpine no es compatible. No se instaló nada." ;;
    "installer.existing-non-browxai") printf '%s' "Una ruta que browxai necesita ya existe y no fue creada por browxai. No se cambió nada." ;;
    "installer.installed") printf '%s' "browxai {version} instalado en {dir}" ;;
    "installer.upgraded") printf '%s' "browxai actualizado de {old} a {version} en {dir}" ;;
    "installer.link-ok") printf '%s' "browxai enlazado en {dir}" ;;
    "installer.link-already") printf '%s' "browxai ya está enlazado en {dir}" ;;
    "installer.link-replaced") printf '%s' "Enlace de browxai actualizado en {dir}" ;;
    "installer.link-hash-hint") printf '%s' "Ejecuta hash -r si esta shell guardó en caché el browxai anterior." ;;
    "installer.link-shadowed") printf '%s' "Ya existe otro browxai en {dir}. No se sobrescribió nada." ;;
    "installer.link-dir-unsafe") printf '%s' "El directorio del enlace del comando no se puede escribir de forma segura. No se instaló nada." ;;
    "installer.link-failed-installed") printf '%s' "Se instaló browxai {version} en {dir}, pero no se pudo crear el enlace del comando." ;;
    "installer.link-none") printf '%s' "No se encontró ningún directorio seguro y escribible en PATH." ;;
    "installer.profile-offer") printf '%s' "¿Añadir esta línea a {file}?" ;;
    "installer.profile-added") printf '%s' "Línea de PATH añadida a {file}" ;;
    "installer.dry-run.note") printf '%s' "Simulación: no se descargó ni se escribió nada." ;;
    "installer.dry-run.plan") printf '%s' "Se instalaría browxai {version} en {dir}" ;;
    "installer.dry-run.upgrade") printf '%s' "Se actualizaría browxai de {old} a {version} en {dir}" ;;
    "installer.dry-run.link") printf '%s' "Se enlazaría browxai en {dir}" ;;
    "installer.dry-run.replace") printf '%s' "Se reemplazaría el enlace de browxai en {dir}" ;;
    "installer.next-step") printf '%s' "Ejecuta {command}" ;;
    *) msg_en "$1" ;;
  esac
}

msg() {
  if [ "$UI_LANG" = "es" ]; then
    msg_es "$1"
  else
    msg_en "$1"
  fi
}

replace_all() {
  _ra_str="$1"
  _ra_needle="$2"
  _ra_repl="$3"
  _ra_res=""
  while :; do
    case "$_ra_str" in
      *"$_ra_needle"*)
        _ra_res="${_ra_res}${_ra_str%%"$_ra_needle"*}${_ra_repl}"
        _ra_str="${_ra_str#*"$_ra_needle"}"
        ;;
      *)
        _ra_res="${_ra_res}${_ra_str}"
        break
        ;;
    esac
  done
  printf '%s' "$_ra_res"
}

# ---------------------------------------------------------------------------
# Output layer in the S2 voice (no Node dependency)
# ---------------------------------------------------------------------------
init_ui() {
  _iu_fc_set=0
  _iu_fc_on=0
  if [ -n "${FORCE_COLOR+x}" ]; then
    _iu_fc_set=1
    _iu_fc_val=$(to_lower "${FORCE_COLOR}")
    _iu_fc_val="${_iu_fc_val#"${_iu_fc_val%%[! 	]*}"}"
    _iu_fc_val="${_iu_fc_val%"${_iu_fc_val##*[! 	]}"}"
    if [ "$_iu_fc_val" != "0" ] && [ "$_iu_fc_val" != "false" ]; then
      _iu_fc_on=1
    fi
  fi

  _iu_nc=0
  if [ -n "${NO_COLOR+x}" ]; then
    _iu_nc=1
  fi

  if [ -t 1 ] && [ "${TERM:-}" != "dumb" ]; then
    UI_MODE="tty"
  elif [ "$_iu_fc_set" -eq 1 ] && [ "$_iu_fc_on" -eq 1 ] && [ "$_iu_nc" -eq 0 ]; then
    UI_MODE="tty"
  else
    UI_MODE="plain"
  fi

  UI_COLOUR=0
  if [ "$UI_MODE" = "tty" ] && [ "$_iu_nc" -eq 0 ]; then
    if [ "$_iu_fc_set" -eq 0 ] || [ "$_iu_fc_on" -eq 1 ]; then
      UI_COLOUR=1
    fi
  fi

  UI_GLYPHS=0
  if [ "$UI_MODE" = "tty" ]; then
    _iu_loc="${LC_ALL:-}"
    [ -z "$_iu_loc" ] && _iu_loc="${LC_CTYPE:-}"
    [ -z "$_iu_loc" ] && _iu_loc="${LANG:-}"
    _iu_loc_lc=$(to_lower "$_iu_loc")
    case "$_iu_loc_lc" in
      *utf-8*|*utf8*) UI_GLYPHS=1 ;;
    esac
  fi
}

tildify() {
  _td_text="$1"
  if [ -z "$HOME_DIR" ] || [ "${#HOME_DIR}" -lt 2 ]; then
    printf '%s' "$_td_text"
    return 0
  fi
  _td_out=""
  _td_rest="$_td_text"
  while :; do
    case "$_td_rest" in
      *"$HOME_DIR"*)
        _td_before="${_td_rest%%"$HOME_DIR"*}"
        _td_after="${_td_rest#*"$HOME_DIR"}"
        case "$_td_after" in
          ""|/*|\"*|\'*|\)*|,*|:*|\;*|' '*)
            _td_out="${_td_out}${_td_before}~"
            ;;
          *)
            _td_out="${_td_out}${_td_before}${HOME_DIR}"
            ;;
        esac
        _td_rest="$_td_after"
        ;;
      *)
        _td_out="${_td_out}${_td_rest}"
        break
        ;;
    esac
  done
  printf '%s' "$_td_out"
}

paint() {
  _pt_code="$1"
  _pt_text="$2"
  if [ "$UI_COLOUR" -eq 1 ]; then
    printf '\033[%sm%s\033[0m' "$_pt_code" "$_pt_text"
  else
    printf '%s' "$_pt_text"
  fi
}

ui_step() {
  _us_idx="$1"
  _us_total="$2"
  _us_title=$(tildify "$3")
  if [ "$UI_MODE" = "tty" ]; then
    printf '%s %s\n' "$(paint "2" "[${_us_idx}/${_us_total}]")" "$(paint "1" "$_us_title")"
  else
    printf '[%s/%s] %s\n' "$_us_idx" "$_us_total" "$_us_title"
  fi
}

ui_status() {
  _ust_kind="$1"
  _ust_text=$(tildify "$2")
  _ust_next="${3:-}"
  case "$_ust_kind" in
    ok)
      _ust_word=$(msg "ui.status.ok")
      _ust_glyph="✓"
      _ust_col="32"
      ;;
    warn)
      _ust_word=$(msg "ui.status.warn")
      _ust_glyph="⚠"
      _ust_col="33"
      ;;
    *)
      _ust_word=$(msg "ui.status.fail")
      _ust_glyph="✗"
      _ust_col="31"
      ;;
  esac
  if [ "$UI_MODE" = "tty" ]; then
    if [ "$UI_GLYPHS" -eq 1 ]; then
      _ust_mark=$(paint "$_ust_col" "$_ust_glyph")
    else
      _ust_mark=$(paint "$_ust_col" "$_ust_word")
    fi
    printf '      %s %s\n' "$_ust_mark" "$_ust_text"
    if [ -n "$_ust_next" ]; then
      _ust_next_t=$(tildify "$_ust_next")
      printf '        %s\n' "$(paint "2" "$(msg "ui.next") ${_ust_next_t}")"
    fi
  else
    if [ -n "$_ust_next" ]; then
      _ust_next_t=$(tildify "$_ust_next")
      printf '      %s %s; %s %s\n' "$_ust_word" "$_ust_text" "$(msg "ui.next")" "$_ust_next_t"
    else
      printf '      %s %s\n' "$_ust_word" "$_ust_text"
    fi
  fi
}

ui_note() {
  printf '      %s\n' "$(tildify "$1")"
}

ui_detail() {
  if [ "$VERBOSE" -eq 1 ]; then
    _ud_t=$(tildify "$1")
    if [ "$UI_MODE" = "tty" ]; then
      printf '        %s\n' "$(paint "2" "$_ud_t")"
    else
      printf '        %s\n' "$_ud_t"
    fi
  fi
}

# ---------------------------------------------------------------------------
# Validation & environment helpers
# ---------------------------------------------------------------------------
is_valid_version() {
  case "$1" in
    ""|*[!0-9.]*|.*|*.|*..*) return 1 ;;
  esac
  _iv_rest="${1#*.}"
  case "$_iv_rest" in
    *.*.*) return 1 ;;
    *.*) return 0 ;;
    *) return 1 ;;
  esac
}

has_shell_metachars() {
  case "$1" in
    *"\""*|*"\$"*|*"\`"*|*"\\"*|*";"*|*"|"*|*"&"*|*"<"*|*">"*|*":"*|*"$NL"*|*"$TAB"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

resolve_home() {
  _rh_h="${HOME:-}"
  case "$_rh_h" in
    /*)
      _rh_h="${_rh_h%/}"
      if [ -z "$_rh_h" ]; then
        return 1
      fi
      HOME_DIR="$_rh_h"
      return 0
      ;;
    *) return 1 ;;
  esac
}

check_home_ownership() {
  if [ ! -d "$HOME_DIR" ]; then
    return 1
  fi
  _cho_real=$({ cd -P -- "$HOME_DIR" 2>/dev/null && pwd -P; } || true)
  if [ -z "$_cho_real" ]; then
    return 1
  fi
  _cho_info=$(lstat_uid_mode "$_cho_real" || true)
  if [ -z "$_cho_info" ]; then
    return 1
  fi
  _cho_uid="${_cho_info%% *}"
  [ "$_cho_uid" = "$CURRENT_UID" ]
}

resolve_data_home() {
  # Ignore empty, relative, root, or parent-traversing XDG_DATA_HOME values.
  # Shell metacharacters are refused earlier by main() before calling this.
  _rdh_xdg="${XDG_DATA_HOME:-}"
  case "$_rdh_xdg" in
    /*)
      case "$_rdh_xdg" in
        */..|*/../*) ;;
        *)
          _rdh_xdg="${_rdh_xdg%/}"
          if [ -n "$_rdh_xdg" ]; then
            printf '%s' "$_rdh_xdg"
            return 0
          fi
          ;;
      esac
      ;;
  esac
  printf '%s/.local/share' "$HOME_DIR"
}

detect_stat_style() {
  if stat -c '%u %a' / >/dev/null 2>&1; then
    STAT_STYLE="gnu"
  else
    STAT_STYLE="bsd"
  fi
}

lstat_uid_mode() {
  if [ "$STAT_STYLE" = "gnu" ]; then
    stat -c '%u %a' "$1" 2>/dev/null
  else
    stat -f '%u %Lp' "$1" 2>/dev/null
  fi
}

octal_mode() {
  _om_m="$1"
  while [ "${#_om_m}" -gt 1 ]; do
    case "$_om_m" in
      0*) _om_m="${_om_m#0}" ;;
      *) break ;;
    esac
  done
  printf '0%s' "$_om_m"
}

# ---------------------------------------------------------------------------
# Cleanup trap for private temporary directory
# ---------------------------------------------------------------------------
cleanup_tmp() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  TMP_DIR=""
  if [ -n "${STAGE_VER_DIR:-}" ] && [ -e "$STAGE_VER_DIR" ]; then
    rm -rf "$STAGE_VER_DIR"
  fi
  STAGE_VER_DIR=""
}

create_tmp_dir() {
  umask 077
  _ctd_base="${TMPDIR:-/tmp}"
  _ctd_base="${_ctd_base%/}"
  [ -z "$_ctd_base" ] && _ctd_base="/tmp"
  TMP_DIR=$(mktemp -d "${_ctd_base}/browxai-install.XXXXXX")
  trap 'cleanup_tmp' EXIT
  trap 'cleanup_tmp; exit 129' HUP
  trap 'cleanup_tmp; exit 130' INT
  trap 'cleanup_tmp; exit 143' TERM
}

# ---------------------------------------------------------------------------
# HTTPS-only downloads & pinned host verification (RFC 0024 section 15.2 #1)
# ---------------------------------------------------------------------------
is_allowed_host() {
  case "$1" in
    browxai.com|\
    www.browxai.com|\
    github.com|\
    objects.githubusercontent.com|\
    release-assets.githubusercontent.com|\
    github-releases.githubusercontent.com)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

check_effective_url() {
  _ceu_url="$1"
  case "$_ceu_url" in
    https://*) ;;
    *) return 1 ;;
  esac
  _ceu_rest="${_ceu_url#https://}"
  _ceu_auth="${_ceu_rest%%[/?#]*}"
  if [ -z "$_ceu_auth" ]; then
    return 1
  fi
  # Reject userinfo (user@host) or whitespace in authority.
  case "$_ceu_auth" in
    *@*|*' '*|*"$(printf '\t')"*) return 1 ;;
  esac
  _ceu_host="$_ceu_auth"
  case "$_ceu_host" in
    *:443) _ceu_host="${_ceu_host%:443}" ;;
    *:*) return 1 ;;
  esac
  _ceu_host=$(to_lower "$_ceu_host")
  is_allowed_host "$_ceu_host"
}

require_curl() {
  command -v curl >/dev/null 2>&1
}

curl_tls_flag() {
  if curl --help tls 2>/dev/null | grep -q -- '--tlsv1\.3' \
    || curl --help all 2>/dev/null | grep -q -- '--tlsv1\.3'; then
    printf '%s\n' '--tlsv1.3'
  else
    printf '%s\n' '--tlsv1.2'
  fi
}

download_file() {
  _dl_url="$1"
  _dl_dest="$2"
  _dl_name="$3"
  _dl_err="${TMP_DIR}/dl.err"
  : >"$_dl_err"
  _dl_tls="$(curl_tls_flag)"

  _dl_eff=""
  if ! _dl_eff=$(
    curl --proto '=https' --proto-redir '=https' "$_dl_tls" \
      --fail --silent --show-error --location \
      --connect-timeout 15 --max-time 300 \
      --output "$_dl_dest" --write-out '%{url_effective}' \
      "$_dl_url" 2>"$_dl_err"
  ); then
    rm -f "$_dl_dest"
    ui_status fail "$(replace_all "$(msg "installer.download-failed")" "{name}" "$_dl_name")"
    if [ -s "$_dl_err" ]; then
      ui_detail "$(cat "$_dl_err")"
    fi
    return 1
  fi
  ui_detail "url: ${_dl_eff}"
  if ! check_effective_url "$_dl_eff"; then
    rm -f "$_dl_dest"
    ui_status fail "$(msg "installer.untrusted-host")"
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Verification: SHA-256 and release provenance (RFC 0024 section 15.2 #3)
# ---------------------------------------------------------------------------
detect_sha256_tool() {
  if command -v sha256sum >/dev/null 2>&1; then
    SHA256_TOOL="sha256sum"
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    SHA256_TOOL="shasum"
    return 0
  fi
  return 1
}

compute_sha256() {
  if [ "$SHA256_TOOL" = "sha256sum" ]; then
    sha256sum "$1" | awk '{print tolower($1)}'
  else
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  fi
}

is_valid_sha256_hex() {
  case "$1" in
    *[!0-9a-f]*) return 1 ;;
  esac
  [ "${#1}" -eq 64 ]
}

parse_expected_sha256() {
  _pes_raw=$(awk 'NF > 0 { print tolower($1); exit }' "$1" 2>/dev/null || true)
  if ! is_valid_sha256_hex "$_pes_raw"; then
    return 1
  fi
  printf '%s' "$_pes_raw"
}

# Returns the embedded 64-hex SHA-256 for DEFAULT_VERSION on the active arch,
# or empty string when falling back to the release .sha256 file. Fails closed
# (exit 1) if a non-empty embedded constant is malformed.
embedded_sha256_for_target() {
  if [ "$VERSION" != "$DEFAULT_VERSION" ]; then
    return 0
  fi
  _es_val=""
  if [ "$ARCH" = "x64" ]; then
    _es_val="$DEFAULT_SHA256_X64"
  elif [ "$ARCH" = "arm64" ]; then
    _es_val="$DEFAULT_SHA256_ARM64"
  fi
  if [ -z "$_es_val" ]; then
    return 0
  fi
  _es_lc=$(to_lower "$_es_val")
  if ! is_valid_sha256_hex "$_es_lc"; then
    return 1
  fi
  printf '%s' "$_es_lc"
  return 0
}

verify_download() {
  _vd_art="$1"
  _vd_sha_file="$2"
  _vd_embedded="$3"

  if ! detect_sha256_tool; then
    rm -f "$_vd_art"
    [ -n "$_vd_sha_file" ] && rm -f "$_vd_sha_file"
    ui_status fail "$(msg "installer.no-sha256-tool")"
    return 1
  fi

  _vd_expected=""
  if [ -n "$_vd_embedded" ]; then
    _vd_expected="$_vd_embedded"
  else
    if ! _vd_expected=$(parse_expected_sha256 "$_vd_sha_file"); then
      rm -f "$_vd_art" "$_vd_sha_file"
      ui_status fail "$(msg "installer.checksum-mismatch")"
      return 1
    fi
  fi

  _vd_actual=$(compute_sha256 "$_vd_art")
  ui_detail "sha256 expected: ${_vd_expected}"
  ui_detail "sha256 actual:   ${_vd_actual}"

  if [ "$_vd_actual" != "$_vd_expected" ]; then
    rm -f "$_vd_art"
    [ -n "$_vd_sha_file" ] && rm -f "$_vd_sha_file"
    ui_status fail "$(msg "installer.checksum-mismatch")"
    return 1
  fi
  ui_status ok "$(msg "installer.checksum-ok")"

  if [ -z "$_vd_embedded" ]; then
    if [ "$VERSION" != "$DEFAULT_VERSION" ]; then
      ui_status warn "$(msg "installer.checksum-version-unpinned")"
    else
      ui_status warn "$(msg "installer.checksum-unpinned")"
    fi
  fi

  if command -v gh >/dev/null 2>&1; then
    if ! gh attestation verify --help 2>/dev/null | grep -q -- --source-ref; then
      if [ -n "$_vd_embedded" ]; then
        ui_status warn "$(msg "installer.provenance-gh-too-old")"
        return 0
      fi
      rm -f "$_vd_art"
      [ -n "$_vd_sha_file" ] && rm -f "$_vd_sha_file"
      ui_status fail "$(msg "installer.provenance-gh-too-old-stop")"
      return 1
    fi
    _vd_auth_log="${TMP_DIR}/gh-auth.log"
    if ! gh auth status --hostname github.com >"$_vd_auth_log" 2>&1; then
      ui_status warn "$(msg "installer.provenance-unauthenticated")"
      if [ -s "$_vd_auth_log" ]; then
        ui_detail "$(cat "$_vd_auth_log")"
      fi
      return 0
    fi
    _vd_att_log="${TMP_DIR}/att.log"
    if gh attestation verify "$_vd_art" \
      --repo "$ATTESTATION_REPO" \
      --signer-workflow "$ATTESTATION_WORKFLOW" \
      --source-ref "refs/tags/v${VERSION}" >"$_vd_att_log" 2>&1; then
      ui_status ok "$(msg "installer.provenance-verified")"
      if [ -s "$_vd_att_log" ]; then
        ui_detail "$(cat "$_vd_att_log")"
      fi
    else
      rm -f "$_vd_art"
      [ -n "$_vd_sha_file" ] && rm -f "$_vd_sha_file"
      ui_status fail "$(msg "installer.provenance-failed")"
      if [ -s "$_vd_att_log" ]; then
        ui_detail "$(cat "$_vd_att_log")"
      fi
      return 1
    fi
  else
    ui_status warn "$(msg "installer.provenance-unchecked")"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Safe archive inspection and extraction (RFC 0024 section 15.2 #8)
# ---------------------------------------------------------------------------
is_unsafe_archive_path() {
  case "$1" in
    ""|/*|..|../*|*/..|*/../*) return 0 ;;
    *) return 1 ;;
  esac
}

verify_and_extract_archive() {
  _vea_art="$1"
  _vea_stage="$2"
  _vea_list="${TMP_DIR}/tar.list"
  _vea_vlist="${TMP_DIR}/tar.vlist"
  _vea_err="${TMP_DIR}/tar.err"

  if ! tar -tzf "$_vea_art" >"$_vea_list" 2>"$_vea_err"; then
    ui_status fail "$(msg "installer.archive-invalid")"
    if [ -s "$_vea_err" ]; then
      ui_detail "$(cat "$_vea_err")"
    fi
    return 1
  fi

  if [ ! -s "$_vea_list" ]; then
    ui_status fail "$(msg "installer.archive-invalid")"
    return 1
  fi

  while IFS= read -r _vea_entry; do
    if is_unsafe_archive_path "$_vea_entry"; then
      ui_status fail "$(msg "installer.archive-unsafe")"
      ui_detail "rejected archive entry: ${_vea_entry}"
      return 1
    fi
  done <"$_vea_list"

  # Fail closed on verbose listing: require line-count parity with tar -tzf
  # (blocks raw newline injection in symlink targets), reject " link to "
  # hardlink displays, hardlinks (h), devices (b/c), FIFOs (p), and unsafe
  # or ambiguous symlinks.
  if ! tar -tvzf "$_vea_art" >"$_vea_vlist" 2>"$_vea_err"; then
    ui_status fail "$(msg "installer.archive-invalid")"
    if [ -s "$_vea_err" ]; then
      ui_detail "$(cat "$_vea_err")"
    fi
    return 1
  fi

  _vea_nlist=$(wc -l <"$_vea_list" | tr -d '[:space:]')
  _vea_nvlist=$(wc -l <"$_vea_vlist" | tr -d '[:space:]')
  if [ "$_vea_nlist" != "$_vea_nvlist" ]; then
    ui_status fail "$(msg "installer.archive-unsafe")"
    ui_detail "tar listing line-count mismatch: ${_vea_nlist} vs ${_vea_nvlist}"
    return 1
  fi

  while IFS= read -r _vea_vline; do
    case "$_vea_vline" in
      *" link to "*)
        ui_status fail "$(msg "installer.archive-unsafe")"
        ui_detail "rejected archive hardlink entry: ${_vea_vline}"
        return 1
        ;;
      -*|d*)
        ;;
      l*)
        # Reject ambiguous symlink lines containing multiple " -> " delimiters
        # or missing " -> ", and reject absolute or .. symlink targets.
        case "$_vea_vline" in
          *" -> "*" -> "*)
            ui_status fail "$(msg "installer.archive-unsafe")"
            ui_detail "rejected ambiguous archive symlink"
            return 1
            ;;
          *" -> "*)
            _vea_ltarget="${_vea_vline#* -> }"
            if is_unsafe_archive_path "$_vea_ltarget"; then
              ui_status fail "$(msg "installer.archive-unsafe")"
              ui_detail "rejected archive symlink target: ${_vea_ltarget}"
              return 1
            fi
            ;;
          *)
            ui_status fail "$(msg "installer.archive-unsafe")"
            ui_detail "rejected malformed archive symlink"
            return 1
            ;;
        esac
        ;;
      *)
        # Reject hardlinks (h), devices (b/c), FIFOs (p), and any other type.
        ui_status fail "$(msg "installer.archive-unsafe")"
        ui_detail "rejected archive entry type: ${_vea_vline}"
        return 1
        ;;
    esac
  done <"$_vea_vlist"

  mkdir -p "$_vea_stage"
  _vea_tar_ver=$(tar --version 2>/dev/null || true)
  case "$_vea_tar_ver" in
    *GNU*|*bsdtar*)
      if ! tar --no-same-owner --no-same-permissions -xzf "$_vea_art" \
        -C "$_vea_stage" >"${TMP_DIR}/tar.out" 2>"$_vea_err"; then
        ui_status fail "$(msg "installer.archive-invalid")"
        if [ -s "$_vea_err" ]; then
          ui_detail "$(cat "$_vea_err")"
        fi
        return 1
      fi
      ;;
    *)
      if ! tar -o -xzf "$_vea_art" -C "$_vea_stage" >"${TMP_DIR}/tar.out" 2>"$_vea_err"; then
        ui_status fail "$(msg "installer.archive-invalid")"
        if [ -s "$_vea_err" ]; then
          ui_detail "$(cat "$_vea_err")"
        fi
        return 1
      fi
      ;;
  esac
  return 0
}

find_payload_root() {
  _fpr_stage="$1"
  if [ -e "${_fpr_stage}/bin/browxai" ]; then
    printf '%s' "$_fpr_stage"
    return 0
  fi
  _fpr_found=""
  _fpr_count=0
  for _fpr_item in "$_fpr_stage"/*; do
    if [ -d "$_fpr_item" ]; then
      _fpr_count=$((_fpr_count + 1))
      _fpr_found="$_fpr_item"
    fi
  done
  if [ "$_fpr_count" -eq 1 ] && [ -e "${_fpr_found}/bin/browxai" ]; then
    printf '%s' "$_fpr_found"
    return 0
  fi
  return 1
}

# Runs the bundled node with --version from the staged version directory, before
# `current` moves. A node that cannot start (a system library the image lacks, a
# musl host) fails the install with a plain message and the staged directory goes.
# Returns 0 when there is no bundled node or it starts.
verify_bundled_node() {
  _vbn_dir="$1"
  _vbn_node="${_vbn_dir}/node/bin/node"
  [ -x "$_vbn_node" ] || _vbn_node="${_vbn_dir}/bin/node"
  [ -x "$_vbn_node" ] || return 0
  _vbn_err="${TMP_DIR}/node-check.err"
  if "$_vbn_node" --version </dev/null >/dev/null 2>"$_vbn_err"; then
    return 0
  fi
  # musl and other hosts print a loader error that names no library; the shared
  # library form is "error while loading shared libraries: <lib>: cannot open ...".
  _vbn_lib=$(sed -n 's/.*error while loading shared libraries: \([^: ]*\):.*/\1/p' "$_vbn_err" | sed -n '1p')
  case "$_vbn_lib" in
    *[!A-Za-z0-9._+-]*) _vbn_lib="" ;;
  esac
  case "$_vbn_lib" in
    libatomic.so*)
      ui_status fail "$(msg "installer.node-library-atomic")"
      ;;
    ?*)
      ui_status fail "$(replace_all "$(msg "installer.node-library-missing")" "{library}" "$_vbn_lib")"
      ;;
    *)
      ui_status fail "$(msg "installer.node-wont-start")"
      ;;
  esac
  if [ -s "$_vbn_err" ]; then
    ui_note "$(sed -n '1,3p' "$_vbn_err")"
  fi
  return 1
}

check_node_if_needed() {
  _cn_root="$1"
  # If the artifact bundles its own node binary, system Node is not required.
  if [ -x "${_cn_root}/node/bin/node" ] || [ -x "${_cn_root}/bin/node" ]; then
    return 0
  fi
  # Only require system Node 22+ when the artifact ships JS CLI output without
  # a bundled Node runtime.
  if [ ! -f "${_cn_root}/dist/cli.js" ]; then
    return 0
  fi
  if ! command -v node >/dev/null 2>&1; then
    ui_status fail "$(msg "installer.node-missing")"
    return 1
  fi
  _cn_ver=$(node -v 2>/dev/null || true)
  _cn_major="${_cn_ver#v}"
  _cn_major="${_cn_major%%.*}"
  case "$_cn_major" in
    ""|*[!0-9]*)
      ui_status fail "$(msg "installer.node-missing")"
      return 1
      ;;
  esac
  if [ "$_cn_major" -lt 22 ]; then
    ui_status fail "$(msg "installer.node-missing")"
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# S5 command-link rule (POSIX shell port of src/setup/command-link.ts)
#
# Kept strictly equivalent to decideCommandLink() in src/setup/command-link.ts
# and tested against all 20 golden cases in test/fixtures/command-link/cases.json.
# ---------------------------------------------------------------------------
path_within() {
  _pw_path="$1"
  _pw_root="$2"
  if [ -z "$_pw_root" ]; then
    return 1
  fi
  if [ "$_pw_root" = "/" ]; then
    return 0
  fi
  case "$_pw_path" in
    "$_pw_root"|"$_pw_root"/*) return 0 ;;
    *) return 1 ;;
  esac
}

is_temp_root() {
  _itr_dir="$1"
  if path_within "$_itr_dir" "/tmp" \
    || path_within "$_itr_dir" "/private/tmp" \
    || path_within "$_itr_dir" "/var/folders" \
    || path_within "$_itr_dir" "/private/var/folders"; then
    return 0
  fi
  return 1
}

is_browxai_link_target() {
  _iblt_target="$1"
  # A target with a . or .. segment is never ours: the shape match below reads
  # the text only. Matches isBrowxaiLinkTarget() in src/setup/command-link.ts.
  case "$_iblt_target" in
    */../*|*/..|*/./*) return 1 ;;
  esac
  case "$_iblt_target" in
    *.app/Contents/Resources/bin/browxai) return 0 ;;
    */.browxai-runtime/bin/browxai) return 0 ;;
    */node_modules/browxai/dist/cli.js) return 0 ;;
  esac
  if [ -n "${INSTALL_DIR:-}" ]; then
    case "$_iblt_target" in
      "${INSTALL_DIR}/bin/browxai"|\
      "${INSTALL_DIR}/current/bin/browxai"|\
      "${INSTALL_DIR}"/versions/*/bin/browxai)
        return 0
        ;;
    esac
  fi
  return 1
}

# Pure eligibility check matching entryEligibility() in src/setup/command-link.ts.
# Args: entry exists(0|1) is_dir(0|1) resolved owner(user|root|other)
#       mode_octal writable(0|1) anc_writable(0|1) bundle workspace
entry_eligibility() {
  _el_entry="$1"
  _el_exists="$2"
  _el_is_dir="$3"
  _el_resolved="$4"
  _el_owner="$5"
  _el_mode=$(octal_mode "$6")
  _el_writable="$7"
  _el_anc_writable="$8"
  _el_bundle="$9"
  shift 9
  _el_workspace="$1"

  if [ -z "$_el_entry" ]; then
    printf 'empty-entry'
    return 0
  fi
  case "$_el_entry" in
    /*) ;;
    *)
      printf 'relative-entry'
      return 0
      ;;
  esac
  if [ "$_el_exists" != "1" ]; then
    printf 'missing'
    return 0
  fi
  if [ "$_el_is_dir" != "1" ]; then
    printf 'not-directory'
    return 0
  fi
  if is_temp_root "$_el_resolved"; then
    printf 'temp-directory'
    return 0
  fi
  if [ -n "$_el_bundle" ] && path_within "$_el_resolved" "$_el_bundle"; then
    printf 'app-bundle'
    return 0
  fi
  if [ -n "$_el_workspace" ] && path_within "$_el_resolved" "$_el_workspace"; then
    printf 'workspace'
    return 0
  fi
  if [ "$_el_owner" = "other" ]; then
    printf 'other-owner'
    return 0
  fi
  if [ $((_el_mode & 002)) -ne 0 ]; then
    printf 'world-writable'
    return 0
  fi
  if [ $((_el_mode & 020)) -ne 0 ]; then
    printf 'group-writable'
    return 0
  fi
  if [ "$_el_anc_writable" = "1" ]; then
    printf 'ancestor-writable'
    return 0
  fi
  if [ "$_el_writable" != "1" ]; then
    printf 'not-writable'
    return 0
  fi
  printf 'eligible'
}

# Pure decision function matching decideCommandLink() in src/setup/command-link.ts.
# Args: home workspace bundle cask_managed(0|1)
# Stdin: one US-delimited record per PATH entry:
#   entry US exists US is_dir US resolved US owner US mode US writable
#   US anc_writable US brew_bin US cmd_kind US cmd_target US cmd_target_exists US cmd_target_kind
# Sets globals: LINK_RESULT, LINK_REASON, LINK_DIR, LINK_OLD_TARGET, LINK_ENTRY_VERDICTS
decide_command_link_facts() {
  _dcl_home="$1"
  _dcl_workspace="$2"
  _dcl_bundle="$3"
  _dcl_cask="$4"

  LINK_RESULT=""
  LINK_REASON=""
  LINK_DIR=""
  LINK_OLD_TARGET=""
  LINK_ENTRY_VERDICTS=""

  _dcl_first_result=""
  _dcl_first_reason=""
  _dcl_first_dir=""
  _dcl_first_old=""

  _dcl_pick_home=""
  _dcl_pick_other=""
  _dcl_pick_brew=""

  while IFS="$US" read -r \
    _dcl_entry _dcl_exists _dcl_is_dir _dcl_resolved \
    _dcl_owner _dcl_mode _dcl_writable _dcl_anc \
    _dcl_brew _dcl_cmd_kind _dcl_cmd_target _dcl_cmd_texists _dcl_cmd_tkind; do

    _dcl_verdict=$(entry_eligibility \
      "$_dcl_entry" "$_dcl_exists" "$_dcl_is_dir" "$_dcl_resolved" \
      "$_dcl_owner" "$_dcl_mode" "$_dcl_writable" "$_dcl_anc" \
      "$_dcl_bundle" "$_dcl_workspace")

    if [ -z "$LINK_ENTRY_VERDICTS" ]; then
      LINK_ENTRY_VERDICTS="$_dcl_verdict"
    else
      LINK_ENTRY_VERDICTS="${LINK_ENTRY_VERDICTS}${NL}${_dcl_verdict}"
    fi

    # Step 1: first searched existing directory holding a browxai command settles it.
    if [ -z "$_dcl_first_result" ]; then
      case "$_dcl_entry" in
        /*)
          if [ "$_dcl_exists" = "1" ] && [ "$_dcl_is_dir" = "1" ] && [ "$_dcl_cmd_kind" != "none" ]; then
            if [ "$_dcl_cmd_kind" = "file" ]; then
              _dcl_first_result="shadowed"
              _dcl_first_reason="shadowed-by-file"
              _dcl_first_dir="$_dcl_resolved"
            elif [ "$_dcl_cmd_tkind" = "this" ]; then
              _dcl_first_result="alreadyLinked"
              _dcl_first_reason="already-linked"
              _dcl_first_dir="$_dcl_resolved"
            elif [ "$_dcl_cmd_tkind" = "foreign" ]; then
              _dcl_first_result="shadowed"
              _dcl_first_reason="shadowed-by-foreign-link"
              _dcl_first_dir="$_dcl_resolved"
            elif [ "$_dcl_verdict" != "eligible" ]; then
              _dcl_first_result="shadowed"
              _dcl_first_reason="shadowed-in-unsafe-directory"
              _dcl_first_dir="$_dcl_resolved"
            else
              _dcl_first_result="replace"
              _dcl_first_reason="replace-browxai"
              _dcl_first_dir="$_dcl_resolved"
              _dcl_first_old="$_dcl_cmd_target"
            fi
          fi
          ;;
      esac
    fi

    # Step 3 candidates: home user dirs first, other non-Homebrew next, Homebrew last.
    if [ "$_dcl_verdict" = "eligible" ]; then
      if [ -z "$_dcl_pick_home" ] \
        && [ "$_dcl_owner" = "user" ] \
        && [ "$_dcl_brew" != "1" ] \
        && path_within "$_dcl_resolved" "$_dcl_home"; then
        _dcl_pick_home="$_dcl_resolved"
      elif [ -z "$_dcl_pick_other" ] && [ "$_dcl_brew" != "1" ]; then
        _dcl_pick_other="$_dcl_resolved"
      elif [ -z "$_dcl_pick_brew" ]; then
        _dcl_pick_brew="$_dcl_resolved"
      fi
    fi
  done

  if [ -n "$_dcl_first_result" ]; then
    LINK_RESULT="$_dcl_first_result"
    LINK_REASON="$_dcl_first_reason"
    LINK_DIR="$_dcl_first_dir"
    LINK_OLD_TARGET="$_dcl_first_old"
    return 0
  fi

  if [ "$_dcl_cask" = "1" ]; then
    LINK_RESULT="caskManaged"
    LINK_REASON="cask-managed"
    return 0
  fi

  if [ -n "$_dcl_pick_home" ]; then
    LINK_RESULT="link"
    LINK_REASON="link-home-directory"
    LINK_DIR="$_dcl_pick_home"
    return 0
  fi

  if [ -n "$_dcl_pick_other" ]; then
    LINK_RESULT="link"
    LINK_REASON="link-path-directory"
    LINK_DIR="$_dcl_pick_other"
    return 0
  fi

  if [ -n "$_dcl_pick_brew" ]; then
    LINK_RESULT="link"
    LINK_REASON="link-homebrew-directory"
    LINK_DIR="$_dcl_pick_brew"
    return 0
  fi

  LINK_RESULT="noSafeDirectory"
  LINK_REASON="no-safe-directory"
  return 0
}

# ---------------------------------------------------------------------------
# Filesystem probe for real PATH entries
# ---------------------------------------------------------------------------
is_ancestor_writable_by_other() {
  _iaw_dir="$1"
  _iaw_me="$2"
  _iaw_child="$_iaw_dir"
  _iaw_cur="${_iaw_dir%/*}"
  [ -z "$_iaw_cur" ] && _iaw_cur="/"

  while :; do
    _iaw_info=$(lstat_uid_mode "$_iaw_cur" || true)
    if [ -z "$_iaw_info" ]; then
      return 0
    fi
    _iaw_uid="${_iaw_info%% *}"
    _iaw_mode=$(octal_mode "${_iaw_info#* }")
    if [ "$_iaw_uid" != "$_iaw_me" ] && [ "$_iaw_uid" != "0" ]; then
      return 0
    fi
    if [ $((_iaw_mode & 022)) -ne 0 ]; then
      if [ $((_iaw_mode & 01000)) -eq 0 ]; then
        return 0
      fi
      _iaw_cinfo=$(lstat_uid_mode "$_iaw_child" || true)
      if [ -z "$_iaw_cinfo" ]; then
        return 0
      fi
      _iaw_cuid="${_iaw_cinfo%% *}"
      if [ "$_iaw_cuid" != "$_iaw_me" ] && [ "$_iaw_cuid" != "0" ]; then
        return 0
      fi
    fi
    if [ "$_iaw_cur" = "/" ]; then
      break
    fi
    _iaw_child="$_iaw_cur"
    _iaw_cur="${_iaw_cur%/*}"
    [ -z "$_iaw_cur" ] && _iaw_cur="/"
  done
  return 1
}

is_homebrew_bin() {
  case "$1" in
    /opt/homebrew/bin|/usr/local/Homebrew/bin|/home/linuxbrew/.linuxbrew/bin) return 0 ;;
  esac
  if [ -n "${HOMEBREW_PREFIX:-}" ] && [ "$1" = "${HOMEBREW_PREFIX%/}/bin" ]; then
    return 0
  fi
  return 1
}

resolve_abs_target() {
  _rat_dir="$1"
  _rat_raw="$2"
  case "$_rat_raw" in
    /*) printf '%s' "$_rat_raw" ;;
    *)
      _rat_parent=$(dirname "$_rat_raw")
      _rat_base=$(basename "$_rat_raw")
      if _rat_abs_dir=$(cd -P -- "${_rat_dir}/${_rat_parent}" 2>/dev/null && pwd -P); then
        printf '%s/%s' "$_rat_abs_dir" "$_rat_base"
      else
        printf '%s/%s' "$_rat_dir" "$_rat_raw"
      fi
      ;;
  esac
}

probe_one_entry() {
  _pe_entry="$1"
  _pe_me="$2"
  _pe_exists=0
  _pe_is_dir=0
  _pe_resolved="$_pe_entry"
  _pe_owner="other"
  _pe_mode="0755"
  _pe_writable=0
  _pe_anc=0
  _pe_brew=0
  _pe_cmd_kind="none"
  _pe_cmd_target=""
  _pe_cmd_texists=0
  _pe_cmd_tkind=""

  if [ -n "$_pe_entry" ]; then
    case "$_pe_entry" in
      /*)
        if [ -e "$_pe_entry" ]; then
          _pe_exists=1
        fi
        if [ -d "$_pe_entry" ]; then
          _pe_is_dir=1
          _pe_resolved=$(cd -P -- "$_pe_entry" 2>/dev/null && pwd -P || printf '%s' "$_pe_entry")
          _pe_info=$(lstat_uid_mode "$_pe_resolved" || true)
          if [ -n "$_pe_info" ]; then
            _pe_uid="${_pe_info%% *}"
            _pe_mode=$(octal_mode "${_pe_info#* }")
            if [ "$_pe_uid" = "$_pe_me" ]; then
              _pe_owner="user"
            elif [ "$_pe_uid" = "0" ]; then
              _pe_owner="root"
            else
              _pe_owner="other"
            fi
          fi
          if [ -w "$_pe_resolved" ]; then
            _pe_writable=1
          fi
          if is_ancestor_writable_by_other "$_pe_resolved" "$_pe_me"; then
            _pe_anc=1
          fi
          if is_homebrew_bin "$_pe_resolved"; then
            _pe_brew=1
          fi

          _pe_cmd_path="${_pe_resolved}/browxai"
          if [ -L "$_pe_cmd_path" ]; then
            _pe_cmd_kind="link"
            _pe_raw_t=$(readlink "$_pe_cmd_path" 2>/dev/null || true)
            _pe_cmd_target=$(resolve_abs_target "$_pe_resolved" "$_pe_raw_t")
            if [ -e "$_pe_cmd_path" ]; then
              _pe_cmd_texists=1
            fi
            _pe_real_t="$_pe_cmd_target"
            if [ "$_pe_cmd_texists" -eq 1 ]; then
              _pe_tdir=$({ cd -P -- "$(dirname "$_pe_cmd_target")" 2>/dev/null && pwd -P; } || true)
              if [ -n "$_pe_tdir" ]; then
                _pe_real_t="${_pe_tdir}/$(basename "$_pe_cmd_target")"
              fi
            fi
            _pe_real_inst="$INSTALL_BIN"
            if [ -e "$INSTALL_BIN" ]; then
              _pe_idir=$({ cd -P -- "$(dirname "$INSTALL_BIN")" 2>/dev/null && pwd -P; } || true)
              if [ -n "$_pe_idir" ]; then
                _pe_real_inst="${_pe_idir}/$(basename "$INSTALL_BIN")"
              fi
            fi
            if [ "$_pe_cmd_target" = "$INSTALL_BIN" ] || [ "$_pe_real_t" = "$_pe_real_inst" ]; then
              _pe_cmd_tkind="this"
            elif is_browxai_link_target "$_pe_cmd_target" || is_browxai_link_target "$_pe_real_t"; then
              _pe_cmd_tkind="browxai"
            else
              _pe_cmd_tkind="foreign"
            fi
          elif [ -e "$_pe_cmd_path" ]; then
            _pe_cmd_kind="file"
          fi
        fi
        ;;
    esac
  fi

  printf '%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s\n' \
    "$_pe_entry" "$US" "$_pe_exists" "$US" "$_pe_is_dir" "$US" "$_pe_resolved" "$US" \
    "$_pe_owner" "$US" "$_pe_mode" "$US" "$_pe_writable" "$US" "$_pe_anc" "$US" \
    "$_pe_brew" "$US" "$_pe_cmd_kind" "$US" "$_pe_cmd_target" "$US" \
    "$_pe_cmd_texists" "$US" "$_pe_cmd_tkind"
}

probe_and_decide_link() {
  _pad_me="${CURRENT_UID:-$(id -u)}"
  _pad_home_real=$(cd -P -- "$HOME_DIR" 2>/dev/null && pwd -P || printf '%s' "$HOME_DIR")
  _pad_ws=""
  if [ -n "${BROWX_WORKSPACE:-}" ] && [ -d "${BROWX_WORKSPACE}" ]; then
    _pad_ws=$({ cd -P -- "$BROWX_WORKSPACE" 2>/dev/null && pwd -P; } || true)
  fi

  _pad_records=""
  _pad_has_rec=0
  _pad_rem="${PATH:-}"
  if [ -n "$_pad_rem" ]; then
    while :; do
      case "$_pad_rem" in
        *:*)
          _pad_entry="${_pad_rem%%:*}"
          _pad_rem="${_pad_rem#*:}"
          _pad_rec=$(probe_one_entry "$_pad_entry" "$_pad_me")
          if [ "$_pad_has_rec" -eq 0 ]; then
            _pad_records="$_pad_rec"
            _pad_has_rec=1
          else
            _pad_records="${_pad_records}${NL}${_pad_rec}"
          fi
          ;;
        *)
          _pad_rec=$(probe_one_entry "$_pad_rem" "$_pad_me")
          if [ "$_pad_has_rec" -eq 0 ]; then
            _pad_records="$_pad_rec"
            _pad_has_rec=1
          else
            _pad_records="${_pad_records}${NL}${_pad_rec}"
          fi
          break
          ;;
      esac
    done
  fi

  if [ "$_pad_has_rec" -eq 0 ]; then
    decide_command_link_facts "$_pad_home_real" "$_pad_ws" "" "0" </dev/null
  else
    decide_command_link_facts "$_pad_home_real" "$_pad_ws" "" "0" <<EOF
$_pad_records
EOF
  fi
  ui_detail "link decision: ${LINK_RESULT} (${LINK_REASON})"
  if [ -n "$LINK_OLD_TARGET" ]; then
    ui_detail "existing link target: ${LINK_OLD_TARGET}"
  fi
  if [ -n "$LINK_ENTRY_VERDICTS" ]; then
    ui_detail "path verdicts: $(printf '%s' "$LINK_ENTRY_VERDICTS" | tr '\n' ',')"
  fi
}

# ---------------------------------------------------------------------------
# Atomic link operations & safe install directory checks
# ---------------------------------------------------------------------------
atomic_replace_link() {
  _arl_target="$1"
  _arl_dest="$2"
  _arl_parent=$(dirname "$_arl_dest")
  _arl_base=$(basename "$_arl_dest")
  _arl_tmp="${_arl_parent}/.${_arl_base}.tmp.$$"
  rm -f "$_arl_tmp"
  ln -s "$_arl_target" "$_arl_tmp"
  if mv -fT "$_arl_tmp" "$_arl_dest" 2>/dev/null; then
    return 0
  fi
  if mv -fh "$_arl_tmp" "$_arl_dest" 2>/dev/null; then
    return 0
  fi
  rm -f "$_arl_tmp"
  ln -sfn "$_arl_target" "$_arl_dest"
}

verify_dir_owned_and_safe() {
  _vdo_dir="$1"
  if [ ! -d "$_vdo_dir" ]; then
    return 1
  fi
  _vdo_real=$({ cd -P -- "$_vdo_dir" 2>/dev/null && pwd -P; } || true)
  if [ -z "$_vdo_real" ]; then
    return 1
  fi
  _vdo_info=$(lstat_uid_mode "$_vdo_real" || true)
  if [ -z "$_vdo_info" ]; then
    return 1
  fi
  _vdo_uid="${_vdo_info%% *}"
  _vdo_mode=$(octal_mode "${_vdo_info#* }")
  if [ "$_vdo_uid" != "$CURRENT_UID" ]; then
    return 1
  fi
  if [ $((_vdo_mode & 022)) -ne 0 ]; then
    return 1
  fi
  if is_ancestor_writable_by_other "$_vdo_real" "$CURRENT_UID"; then
    return 1
  fi
  return 0
}

check_install_tree_safety() {
  if [ -e "$DATA_HOME" ] || [ -L "$DATA_HOME" ]; then
    if ! verify_dir_owned_and_safe "$DATA_HOME"; then
      return 1
    fi
  else
    _cits_anc="$DATA_HOME"
    while [ ! -e "$_cits_anc" ] && [ ! -L "$_cits_anc" ]; do
      _cits_next="${_cits_anc%/*}"
      [ -z "$_cits_next" ] && _cits_next="/"
      if [ "$_cits_next" = "$_cits_anc" ]; then
        break
      fi
      _cits_anc="$_cits_next"
    done
    if ! verify_dir_owned_and_safe "$_cits_anc"; then
      return 1
    fi
  fi
  if [ -d "$INSTALL_DIR" ]; then
    if ! verify_dir_owned_and_safe "$INSTALL_DIR"; then
      return 1
    fi
  fi
  return 0
}

check_install_paths_safe() {
  if [ -L "$INSTALL_DIR" ] || { [ -e "$INSTALL_DIR" ] && [ ! -d "$INSTALL_DIR" ]; }; then
    return 1
  fi
  if [ -d "$INSTALL_DIR" ]; then
    # An existing non-empty directory must look like a browxai install.
    _cips_nonempty=$(ls -A "$INSTALL_DIR" 2>/dev/null || true)
    if [ -n "$_cips_nonempty" ] \
      && [ ! -f "${INSTALL_DIR}/.browxai-managed" ] \
      && [ ! -L "$CURRENT_LINK" ]; then
      return 1
    fi
  fi
  if [ -e "$CURRENT_LINK" ] && [ ! -L "$CURRENT_LINK" ]; then
    return 1
  fi
  if [ -e "$INSTALL_BIN" ] && [ ! -L "$INSTALL_BIN" ]; then
    return 1
  fi
  return 0
}

installed_version_dir() {
  if [ ! -L "$CURRENT_LINK" ]; then
    return 1
  fi
  _ivd_target=$(readlink "$CURRENT_LINK" 2>/dev/null || true)
  _ivd_base=$(basename "$_ivd_target")
  case "$_ivd_base" in
    ""|.|..|*/*) return 1 ;;
  esac
  _ivd_path="${VERSIONS_DIR}/${_ivd_base}"
  if [ -d "$_ivd_path" ] && [ ! -L "$_ivd_path" ]; then
    printf '%s' "$_ivd_path"
    return 0
  fi
  return 1
}

installed_version() {
  _iv_dir=""
  if ! _iv_dir=$(installed_version_dir); then
    return 1
  fi
  if [ -f "${_iv_dir}/.version" ]; then
    _iv_v=$(head -n 1 "${_iv_dir}/.version" 2>/dev/null | tr -d '\r' || true)
    if is_valid_version "$_iv_v"; then
      printf '%s' "$_iv_v"
      return 0
    fi
  fi
  _iv_base=$(basename "$_iv_dir")
  if is_valid_version "$_iv_base"; then
    printf '%s' "$_iv_base"
    return 0
  fi
  return 1
}

export_path_line() {
  case "$INSTALL_BIN_DIR" in
    "$HOME_DIR"/*)
      _epl_rel="${INSTALL_BIN_DIR#"$HOME_DIR"/}"
      printf "export PATH=\"\$HOME/%s:\$PATH\"" "$_epl_rel"
      ;;
    *)
      printf "export PATH=\"%s:\$PATH\"" "$INSTALL_BIN_DIR"
      ;;
  esac
}

shell_profile_path() {
  _spp_sh=$(basename "${SHELL:-sh}")
  case "$_spp_sh" in
    zsh) printf '%s/.zshrc' "$HOME_DIR" ;;
    bash)
      if [ -f "${HOME_DIR}/.bashrc" ]; then
        printf '%s/.bashrc' "$HOME_DIR"
      else
        printf '%s/.profile' "$HOME_DIR"
      fi
      ;;
    *) printf '%s/.profile' "$HOME_DIR" ;;
  esac
}

offer_profile_append() {
  _opa_line="$1"
  # Only offer to edit a shell profile in an interactive terminal, after an
  # explicit yes showing both the file and the exact line.
  if [ ! -t 0 ] || [ ! -t 1 ]; then
    return 0
  fi
  _opa_file=$(shell_profile_path)
  if [ -f "$_opa_file" ] && grep -Fq "$_opa_line" "$_opa_file" 2>/dev/null; then
    return 0
  fi
  _opa_prompt=$(replace_all "$(msg "installer.profile-offer")" "{file}" "$(tildify "$_opa_file")")
  ui_note "$_opa_line"
  printf '      %s [y/N] ' "$_opa_prompt"
  if ! IFS= read -r _opa_ans; then
    return 0
  fi
  _opa_lc=$(to_lower "$_opa_ans")
  case "$_opa_lc" in
    y|yes|s|si|sí)
      printf '\n%s\n' "$_opa_line" >>"$_opa_file"
      ui_status ok "$(replace_all "$(msg "installer.profile-added")" "{file}" "$_opa_file")"
      ;;
  esac
}

# Re-check directory safety right before writing a link in PATH.
verify_link_dir_for_write() {
  _vld_dir="$1"
  _vld_me="${CURRENT_UID:-$(id -u)}"
  if [ ! -d "$_vld_dir" ] || [ -L "$_vld_dir" ]; then
    return 1
  fi
  _vld_info=$(lstat_uid_mode "$_vld_dir" || true)
  if [ -z "$_vld_info" ]; then
    return 1
  fi
  _vld_uid="${_vld_info%% *}"
  _vld_mode=$(octal_mode "${_vld_info#* }")
  if [ "$_vld_uid" != "$_vld_me" ] && [ "$_vld_uid" != "0" ]; then
    return 1
  fi
  if [ $((_vld_mode & 022)) -ne 0 ]; then
    return 1
  fi
  if is_ancestor_writable_by_other "$_vld_dir" "$_vld_me"; then
    return 1
  fi
  if [ ! -w "$_vld_dir" ]; then
    return 1
  fi
  return 0
}

report_link_failed_after_install() {
  _rlf_msg=$(replace_all "$(msg "installer.link-failed-installed")" "{version}" "$VERSION")
  _rlf_msg=$(replace_all "$_rlf_msg" "{dir}" "$INSTALL_DIR")
  ui_status fail "$_rlf_msg"
  ui_note "$(replace_all "$(msg "installer.path-line")" "{line}" "$(export_path_line)")"
}

apply_command_link() {
  probe_and_decide_link
  case "$LINK_RESULT" in
    alreadyLinked)
      ui_status ok "$(replace_all "$(msg "installer.link-already")" "{dir}" "$LINK_DIR")"
      return 0
      ;;
    link)
      if ! verify_link_dir_for_write "$LINK_DIR"; then
        report_link_failed_after_install
        return 1
      fi
      _acl_dest="${LINK_DIR}/browxai"
      if [ -e "$_acl_dest" ] || [ -L "$_acl_dest" ]; then
        ui_status fail "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
        report_link_failed_after_install
        return 1
      fi
      ln -s "$INSTALL_BIN" "$_acl_dest"
      ui_status ok "$(replace_all "$(msg "installer.link-ok")" "{dir}" "$LINK_DIR")"
      return 0
      ;;
    replace)
      if ! verify_link_dir_for_write "$LINK_DIR"; then
        report_link_failed_after_install
        return 1
      fi
      _acl_dest="${LINK_DIR}/browxai"
      if [ ! -L "$_acl_dest" ]; then
        ui_status fail "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
        report_link_failed_after_install
        return 1
      fi
      _acl_cur=$(resolve_abs_target "$LINK_DIR" "$(readlink "$_acl_dest" 2>/dev/null || true)")
      if ! is_browxai_link_target "$_acl_cur"; then
        ui_status fail "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
        report_link_failed_after_install
        return 1
      fi
      atomic_replace_link "$INSTALL_BIN" "$_acl_dest"
      ui_status ok "$(replace_all "$(msg "installer.link-replaced")" "{dir}" "$LINK_DIR")"
      ui_note "$(msg "installer.link-hash-hint")"
      return 0
      ;;
    shadowed)
      ui_status fail "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
      report_link_failed_after_install
      return 1
      ;;
    *)
      _acl_line=$(export_path_line)
      ui_status warn "$(msg "installer.link-none")"
      ui_note "$(replace_all "$(msg "installer.path-line")" "{line}" "$_acl_line")"
      offer_profile_append "$_acl_line"
      return 0
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Argument parsing & usage
# ---------------------------------------------------------------------------
print_usage() {
  cat <<EOF
Usage: sh install.sh [--version X.Y.Z] [--dry-run] [--lang en|es] [--verbose]
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        shift
        if [ "$#" -eq 0 ]; then
          VERSION=""
        else
          VERSION="$1"
          shift
        fi
        ;;
      --version=*)
        VERSION="${1#--version=}"
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --lang)
        shift
        if [ "$#" -eq 0 ]; then
          LANG_FLAG=""
        else
          LANG_FLAG="$1"
          shift
        fi
        ;;
      --lang=*)
        LANG_FLAG="${1#--lang=}"
        shift
        ;;
      --verbose)
        VERBOSE=1
        shift
        ;;
      -h|--help)
        print_usage
        exit 0
        ;;
      *)
        resolve_lang
        init_ui
        ui_status fail "$(replace_all "$(msg "installer.bad-option")" "{option}" "$1")"
        exit 1
        ;;
    esac
  done
}

# ---------------------------------------------------------------------------
# Main workflow
# ---------------------------------------------------------------------------
main() {
  parse_args "$@"
  resolve_lang
  init_ui
  detect_stat_style

  # Strict --version check (^[0-9]+\.[0-9]+\.[0-9]+$)
  if ! is_valid_version "$VERSION"; then
    ui_status fail "$(msg "installer.bad-version")"
    exit 1
  fi

  # Refuse in CI (RFC 0024 section 15.2 #7 & 15.3)
  if [ -n "${CI:-}" ]; then
    ui_status fail "$(msg "installer.ci")"
    exit 1
  fi

  # Check OS and architecture (Linux x64 / arm64 only)
  _m_os=$(uname -s 2>/dev/null || printf 'unknown')
  _m_arch=$(uname -m 2>/dev/null || printf 'unknown')
  if [ "$_m_os" = "Darwin" ]; then
    ui_status fail "$(msg "installer.macos")"
    exit 1
  fi
  if [ "$_m_os" != "Linux" ]; then
    ui_status fail "$(msg "installer.unsupported")"
    exit 1
  fi
  case "$_m_arch" in
    x86_64|amd64) ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *)
      ui_status fail "$(msg "installer.unsupported")"
      exit 1
      ;;
  esac

  # Refuse root / sudo (RFC 0024 section 15.2 #4)
  CURRENT_UID=$(id -u 2>/dev/null || printf '0')
  if [ "$CURRENT_UID" = "0" ]; then
    ui_status fail "$(msg "installer.root")"
    exit 1
  fi

  if ! resolve_home; then
    ui_status fail "$(msg "installer.no-home")"
    exit 1
  fi

  if has_shell_metachars "$HOME_DIR"; then
    ui_status fail "$(msg "installer.unsafe-path")"
    exit 1
  fi

  if ! check_home_ownership; then
    ui_status fail "$(msg "installer.home-not-owned")"
    exit 1
  fi

  if [ -n "${XDG_DATA_HOME:-}" ] && has_shell_metachars "${XDG_DATA_HOME}"; then
    ui_status fail "$(msg "installer.unsafe-path")"
    exit 1
  fi

  DATA_HOME=$(resolve_data_home)
  INSTALL_DIR="${DATA_HOME}/browxai"
  VERSIONS_DIR="${INSTALL_DIR}/versions"
  CURRENT_LINK="${INSTALL_DIR}/current"
  INSTALL_BIN_DIR="${INSTALL_DIR}/bin"
  INSTALL_BIN="${INSTALL_BIN_DIR}/browxai"

  if ! check_install_tree_safety; then
    ui_status fail "$(msg "installer.install-dir-unsafe")"
    exit 1
  fi

  if ! check_install_paths_safe; then
    ui_status fail "$(msg "installer.existing-non-browxai")"
    exit 1
  fi

  _m_prev_ver=""
  _m_prev_dir=""
  if _m_prev_dir=$(installed_version_dir); then
    if _m_prev_ver=$(installed_version); then
      :
    else
      _m_prev_ver=""
    fi
  else
    _m_prev_dir=""
  fi

  # --dry-run: print every planned step with zero downloads and zero writes.
  if [ "$DRY_RUN" -eq 1 ]; then
    ui_step 1 3 "$(msg "installer.step.check")"
    ui_status ok "Linux ${ARCH}, browxai ${VERSION}"
    ui_step 2 3 "$(msg "installer.step.install")"
    if [ "$_m_prev_ver" = "$VERSION" ] && [ -L "$INSTALL_BIN" ]; then
      ui_status ok "$(replace_all "$(msg "installer.already-installed")" "{version}" "$VERSION")"
    elif [ -n "$_m_prev_ver" ]; then
      _m_msg=$(replace_all "$(msg "installer.dry-run.upgrade")" "{old}" "$_m_prev_ver")
      _m_msg=$(replace_all "$_m_msg" "{version}" "$VERSION")
      _m_msg=$(replace_all "$_m_msg" "{dir}" "$INSTALL_DIR")
      ui_status ok "$_m_msg"
    else
      _m_msg=$(replace_all "$(msg "installer.dry-run.plan")" "{version}" "$VERSION")
      _m_msg=$(replace_all "$_m_msg" "{dir}" "$INSTALL_DIR")
      ui_status ok "$_m_msg"
    fi
    ui_step 3 3 "$(msg "installer.step.link")"
    probe_and_decide_link
    case "$LINK_RESULT" in
      alreadyLinked)
        ui_status ok "$(replace_all "$(msg "installer.link-already")" "{dir}" "$LINK_DIR")"
        ;;
      link)
        ui_status ok "$(replace_all "$(msg "installer.dry-run.link")" "{dir}" "$LINK_DIR")"
        ;;
      replace)
        ui_status ok "$(replace_all "$(msg "installer.dry-run.replace")" "{dir}" "$LINK_DIR")"
        ;;
      shadowed)
        ui_status warn "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
        ;;
      *)
        ui_status warn "$(msg "installer.link-none")"
        ui_note "$(replace_all "$(msg "installer.path-line")" "{line}" "$(export_path_line)")"
        ;;
    esac
    ui_note "$(msg "installer.dry-run.note")"
    exit 0
  fi

  ui_step 1 5 "$(msg "installer.step.check")"

  # Check command link first so a shadowing file/foreign link or an unwritable
  # link directory always stops before downloading or installing anything.
  probe_and_decide_link
  if [ "$LINK_RESULT" = "shadowed" ]; then
    ui_status fail "$(replace_all "$(msg "installer.link-shadowed")" "{dir}" "$LINK_DIR")"
    exit 1
  fi
  if [ "$LINK_RESULT" = "link" ] || [ "$LINK_RESULT" = "replace" ]; then
    if ! verify_link_dir_for_write "$LINK_DIR"; then
      ui_status fail "$(msg "installer.link-dir-unsafe")"
      exit 1
    fi
  fi

  # Idempotent re-run of the same version changes nothing.
  if [ "$_m_prev_ver" = "$VERSION" ] && [ -L "$INSTALL_BIN" ]; then
    ui_status ok "$(replace_all "$(msg "installer.already-installed")" "{version}" "$VERSION")"
    exit 0
  fi

  if ! require_curl; then
    ui_status fail "$(msg "installer.no-downloader")"
    exit 1
  fi
  ui_status ok "Linux ${ARCH}"

  _m_embedded_sha=""
  if ! _m_embedded_sha=$(embedded_sha256_for_target); then
    ui_status fail "$(msg "installer.checksum-mismatch")"
    exit 1
  fi

  create_tmp_dir

  _m_art_name="${ARTIFACT_PREFIX}-${VERSION}-linux-${ARCH}.${ARTIFACT_EXT}"
  _m_sha_name="${_m_art_name}.sha256"
  _m_art_url="${RELEASE_ORIGIN}/v${VERSION}/${_m_art_name}"
  _m_sha_url="${RELEASE_ORIGIN}/v${VERSION}/${_m_sha_name}"
  _m_art_file="${TMP_DIR}/${_m_art_name}"
  _m_sha_file=""

  ui_step 2 5 "$(replace_all "$(msg "installer.step.download")" "{version}" "$VERSION")"
  if [ -z "$_m_embedded_sha" ]; then
    _m_sha_file="${TMP_DIR}/${_m_sha_name}"
    download_file "$_m_sha_url" "$_m_sha_file" "$_m_sha_name"
  fi
  download_file "$_m_art_url" "$_m_art_file" "$_m_art_name"
  ui_status ok "$_m_art_name"

  ui_step 3 5 "$(msg "installer.step.verify")"
  verify_download "$_m_art_file" "$_m_sha_file" "$_m_embedded_sha"

  ui_step 4 5 "$(msg "installer.step.install")"
  _m_stage="${TMP_DIR}/stage"
  verify_and_extract_archive "$_m_art_file" "$_m_stage"

  _m_payload=""
  if ! _m_payload=$(find_payload_root "$_m_stage"); then
    ui_status fail "$(msg "installer.archive-invalid")"
    exit 1
  fi

  check_node_if_needed "$_m_payload"

  mkdir -p "$VERSIONS_DIR" "$INSTALL_BIN_DIR"
  chmod 755 "$INSTALL_DIR" "$VERSIONS_DIR" "$INSTALL_BIN_DIR"

  # Stage into a trap-tracked directory and switch current atomically before
  # deleting any replaced version directory so current never dangles.
  STAGE_VER_DIR="${VERSIONS_DIR}/.${VERSION}.tmp.$$"
  rm -rf "$STAGE_VER_DIR"
  cp -R "$_m_payload" "$STAGE_VER_DIR"
  if [ -f "${STAGE_VER_DIR}/bin/browxai" ]; then
    chmod 755 "${STAGE_VER_DIR}/bin/browxai"
  fi
  printf '%s\n' "$VERSION" >"${STAGE_VER_DIR}/.version"
  chmod 644 "${STAGE_VER_DIR}/.version"

  # The bundled node must start here before anything points at it. A failure
  # removes the staged copy and any directory this run made, and leaves a
  # previous install as it was.
  if ! verify_bundled_node "$STAGE_VER_DIR"; then
    rm -rf "$STAGE_VER_DIR"
    STAGE_VER_DIR=""
    rmdir "$INSTALL_BIN_DIR" "$VERSIONS_DIR" "$INSTALL_DIR" 2>/dev/null || true
    exit 1
  fi

  _m_ver_dir_name="${VERSION}"
  if [ -e "${VERSIONS_DIR}/${_m_ver_dir_name}" ] || [ -L "${VERSIONS_DIR}/${_m_ver_dir_name}" ]; then
    _m_ver_dir_name="${VERSION}.$$"
  fi
  _m_target_ver_dir="${VERSIONS_DIR}/${_m_ver_dir_name}"
  mv "$STAGE_VER_DIR" "$_m_target_ver_dir"
  STAGE_VER_DIR="$_m_target_ver_dir"
  chmod 755 "$_m_target_ver_dir"

  : >"${INSTALL_DIR}/.browxai-managed"
  chmod 644 "${INSTALL_DIR}/.browxai-managed"

  atomic_replace_link "versions/${_m_ver_dir_name}" "$CURRENT_LINK"
  STAGE_VER_DIR=""
  atomic_replace_link "../current/bin/browxai" "$INSTALL_BIN"

  if [ -n "$_m_prev_dir" ] && [ "$_m_prev_dir" != "$_m_target_ver_dir" ]; then
    rm -rf "${_m_prev_dir:?}"
  fi

  if [ -n "$_m_prev_ver" ] && [ "$_m_prev_ver" != "$VERSION" ]; then
    _m_done=$(replace_all "$(msg "installer.upgraded")" "{old}" "$_m_prev_ver")
    _m_done=$(replace_all "$_m_done" "{version}" "$VERSION")
    _m_done=$(replace_all "$_m_done" "{dir}" "$INSTALL_DIR")
    ui_status ok "$_m_done"
  else
    _m_done=$(replace_all "$(msg "installer.installed")" "{version}" "$VERSION")
    _m_done=$(replace_all "$_m_done" "{dir}" "$INSTALL_DIR")
    ui_status ok "$_m_done"
  fi

  ui_step 5 5 "$(msg "installer.step.link")"
  apply_command_link

  ui_note "$(replace_all "$(msg "installer.next-step")" "{command}" "browxai doctor")"
}

main "$@"
